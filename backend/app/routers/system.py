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
import sys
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
        "secretEncryption": secret_store.get_encryption_backend(),
        "platform": sys.platform,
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
        stamp = datetime.now().strftime("%Y%m%d_%H%M")
        suffix = "_nokeys" if stripKeys else ""
        zip_name = f"PaperLens_backup_{stamp}{suffix}.zip"
        zip_path = tmp_dir / zip_name
        from ..services.backup_service import create_backup
        create_backup(zip_path, strip_keys=stripKeys, include_pdfs=True, trigger="manual")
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
    return dict(db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode)),
                secretsNeedReauth=restore.reauth())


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



@router.get("/api/settings/shortcuts")
def read_shortcuts():
    with db.get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key='shortcuts'").fetchone()
        return json.loads(row[0]) if row else None


@router.put("/api/settings/shortcuts")
def save_shortcuts(bindings: dict[str, list[str]]):
    if len(bindings) > 32 or any(len(k) > 64 or len(v) > 2 or any(len(combo) > 64 for combo in v)
                                 for k, v in bindings.items()):
        raise HTTPException(422, "Invalid shortcut configuration")
    with db.get_conn() as conn:
        conn.execute("INSERT OR REPLACE INTO app_settings(key,value) VALUES('shortcuts',?)",
                     (json.dumps(bindings),))
    return bindings


from ..services import backup_service as backups, restore_service as restore, datadir_service as dirs


def checked(fn,*args,**kwargs):
    try:
        return fn(*args,**kwargs)
    except Exception as exc:
        raise HTTPException(400,str(exc) or "Invalid request") from exc


@router.get("/api/settings/ui-prefs")
def prefs():
    return dict(prefs=backups.setting("ui_prefs",{}), result=backups.setting("restore_last_result"),
                secrets=restore.reauth(), enabled=backups.config()["enabled"])


@router.put("/api/settings/ui-prefs")
def write_prefs(payload: dict[str,str]):
    return backups.save("ui_prefs",{k:v for k,v in payload.items() if k.startswith("pl_")})


def _same_volume(path_a: Path, path_b: Path) -> bool:
    if os.name == "nt":
        return path_a.drive.lower() == path_b.drive.lower()

    def _dev_of(path: Path) -> int | None:
        cur = path
        while True:
            try:
                return os.stat(cur).st_dev
            except OSError:
                parent = cur.parent
                if parent == cur:
                    return None
                cur = parent

    dev_a = _dev_of(path_a)
    dev_b = _dev_of(path_b)
    return dev_a is not None and dev_b is not None and dev_a == dev_b


@router.get("/api/system/backup/config")
def get_backup():
    cfg = backups.config()
    return dict(cfg,undo=bool(restore.history()),sameDrive=_same_volume(backups.directory(cfg),db.DB_PATH),
                size=db.DB_PATH.stat().st_size+sum(p.stat().st_size for p in dirs.files(db.DB_PATH.parent.resolve(),True)))


@router.put("/api/system/backup/config")
def set_backup(payload: dict):
    cfg = backups.config()
    for k in backups.defaults:
        if not k.startswith("last") and k in payload:
            cfg[k]=payload[k]
    if not (type(cfg["keep"]) is int and 1<=cfg["keep"]<=365 and cfg["intervalHours"] in (24,168)
            and all(type(cfg[k]) is bool for k in ("enabled","includePdfs","stripKeys"))
            and backups.directory(cfg).is_absolute()):
        raise HTTPException(400,"Invalid configuration")
    backups.save("backup_config",cfg)
    return get_backup()


@router.post("/api/system/backup/run")
def run_backup():
    return checked(backups.run)


@router.get("/api/system/backup/list")
def list_backup():
    return [str(p) for p in backups.archives()]


@router.post("/api/system/restore/inspect")
def inspect_backup(payload:dict):
    return checked(restore.inspect,Path(payload.get("path","")))


@router.post("/api/system/restore/stage")
def stage_backup(payload:dict):
    return checked(restore.stage,payload.get("token"))


@router.post("/api/system/restore/undo")
def undo_backup():
    return checked(restore.stage,undo=True)


@router.post("/api/system/datadir/check")
def check_dir(payload:dict):
    return checked(dirs.check,**payload)


@router.post("/api/system/datadir/migrate")
def migrate_dir(payload:dict):
    return checked(dirs.start,**payload)


@router.get("/api/system/datadir/migrate/status")
def migration_status():
    return dict(dirs.status)


@router.post("/api/system/datadir/migrate/cancel")
def cancel_migration():
    dirs.cancel.set()
    return {"ok":True}
