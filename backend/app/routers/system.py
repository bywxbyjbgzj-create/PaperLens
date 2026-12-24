"""Health, system diagnostics, backup archive, bootstrap, and collections endpoints."""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import tempfile
import uuid
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

from .. import builtin_packs, db, main as _main, term_store
from ..config import DATA_DIR, DB_PATH, PDF_DIR, STATIC_DIR
from ..extensions.manifest import APP_VERSION
from ..schemas import *
from ..services import (
    arxiv_service,
    classifier_service,
    custom_headers,
    index_queue,
    llm_router,
    matrix_service,
    metadata_service,
    net_utils,
    pdf_parser,
    reader_service,
    secret_store,
    term_matcher,
    term_pack_service,
    zotero_service,
)

router = APIRouter()


# ---------- Endpoints ----------

@router.get("/api/health")
def health():
    return {"status": "ok", "app": "PaperLens"}


@router.get("/api/system/info")
def system_info():
    static_source = (
        "override" if os.environ.get("PAPERLENS_STATIC_SOURCE") == "override" else "builtin"
    )
    override_built_at = os.environ.get("PAPERLENS_OVERRIDE_BUILT_AT") or None
    return {
        "version": APP_VERSION,
        "apiVersion": APP_VERSION,
        "dataDir": str(DATA_DIR),
        "dbPath": str(DB_PATH),
        "pdfDir": str(PDF_DIR),
        "staticSource": static_source,
        "overrideBuiltAt": override_built_at,
        "secretEncryption": "dpapi" if secret_store.is_dpapi_supported() else "none",
    }


@router.get("/api/system/index-status")
def system_index_status():
    return {
        **index_queue.index_queue.get_status(),
        "summaryQueue": index_queue.summary_queue.get_status(),
    }


@router.get("/api/system/backup")
def backup_data(stripKeys: bool = False):
    tmp_dir = Path(tempfile.mkdtemp(prefix="paperlens_backup_"))
    try:
        db_snap = tmp_dir / "paperlens.db"
        src = sqlite3.connect(DB_PATH)
        dst = sqlite3.connect(db_snap)
        try:
            src.backup(dst)
            if stripKeys:
                dst.execute(
                    "UPDATE model_providers SET api_key = '', status = 'unconfigured' WHERE type = 'cloud'"
                )
                dst.execute(
                    "UPDATE model_providers SET api_key = '', status = CASE WHEN status = 'connected' THEN 'local-ready' ELSE status END WHERE type IN ('ollama', 'local')"
                )
                # Also strip custom secret headers from a shared "no keys" backup.
                dst.execute("UPDATE model_providers SET custom_headers_json = '[]'")
                zrow = dst.execute(
                    "SELECT value FROM app_settings WHERE key = 'zotero_config'"
                ).fetchone()
                if zrow and zrow[0]:
                    try:
                        zdata = json.loads(zrow[0])
                        zdata["apiKey"] = ""
                        dst.execute(
                            "UPDATE app_settings SET value = ? WHERE key = 'zotero_config'",
                            (json.dumps(zdata, ensure_ascii=False),),
                        )
                    except json.JSONDecodeError:
                        pass
                dst.commit()
        finally:
            dst.close()
            src.close()

        stamp = datetime.now().strftime("%Y%m%d_%H%M")
        suffix = "_nokeys" if stripKeys else ""
        zip_name = f"PaperLens_backup_{stamp}{suffix}.zip"
        zip_path = tmp_dir / zip_name
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.write(db_snap, arcname="paperlens.db")
            if PDF_DIR.is_dir():
                for pdf_file in PDF_DIR.rglob("*"):
                    if pdf_file.is_file():
                        zf.write(
                            pdf_file,
                            arcname=f"pdfs/{pdf_file.relative_to(PDF_DIR).as_posix()}",
                        )
        return FileResponse(
            path=zip_path,
            media_type="application/zip",
            filename=zip_name,
            background=BackgroundTask(shutil.rmtree, tmp_dir, True),
        )
    except Exception as exc:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise HTTPException(status_code=500, detail=f"生成数据备份失败：{exc}") from exc


@router.get("/api/bootstrap")
def bootstrap(request: Request, termsMode: str | None = None):
    return db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode))


@router.post("/api/collections")
def create_collection(req: CollectionCreateReq):
    name = req.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="文件夹名称不能为空")
    col_id = f"col-{uuid.uuid4().hex[:10]}"
    try:
        return db.create_collection(col_id, name, req.parentId)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.patch("/api/collections/{col_id}")
def patch_collection(col_id: str, req: CollectionPatchReq):
    fields = req.model_fields_set
    kwargs: dict[str, Any] = {}
    if "name" in fields and req.name is not None:
        kwargs["name"] = req.name
    if "parentId" in fields:
        kwargs["parent_id"] = req.parentId
    if "sortOrder" in fields and req.sortOrder is not None:
        kwargs["sort_order"] = req.sortOrder
    try:
        updated = db.update_collection(col_id, **kwargs)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not updated:
        raise HTTPException(status_code=404, detail="文件夹不存在")
    return updated


@router.delete("/api/collections/{col_id}")
def delete_collection(col_id: str, request: Request, termsMode: str | None = None):
    db.delete_collection(col_id)
    return {"ok": True, "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode))}


