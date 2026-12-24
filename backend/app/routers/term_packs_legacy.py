"""Term pack management, custom folder packs, registries, and network/ingest settings."""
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


@router.patch("/api/term-packs/{pack_id}")
def patch_term_pack_endpoint(pack_id: str, req: TermPackPatchReq):
    updated = db.update_term_pack(
        pack_id,
        enabled=req.enabled,
        bound_collection_ids=req.boundCollectionIds,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="术语包不存在")
    pending_tp = db.list_unindexed_paper_ids(limit=200)
    if pending_tp:
        index_queue.index_queue.enqueue_many(pending_tp)
    return {"pack": updated, "termPacks": db.list_term_packs()}


@router.delete("/api/term-packs/{pack_id}")
def uninstall_term_pack_endpoint(pack_id: str, request: Request, termsMode: str | None = None):
    res = db.uninstall_term_pack(pack_id)
    if not res:
        raise HTTPException(status_code=404, detail="术语包不存在")
    pending_tp = db.list_unindexed_paper_ids(limit=200)
    if pending_tp:
        index_queue.index_queue.enqueue_many(pending_tp)
    return {**res, "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode))}


@router.get("/api/term-packs/{pack_id}/export")
def export_term_pack_endpoint(pack_id: str, domain: str | None = None):
    exported = db.export_term_pack(pack_id, domain=domain)
    if not exported:
        raise HTTPException(status_code=404, detail="未找到可导出的术语包")
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", exported["id"])[:48] or "termpack"
    content = json.dumps(exported, ensure_ascii=False, indent=2).encode("utf-8")
    return StreamingResponse(
        iter([content]),
        media_type="application/json; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}.paperlens-pack.json"'
        },
    )


@router.post("/api/term-packs/preview-folder")
async def preview_folder_pack_endpoint(req: FolderPackPreviewReq):
    return await term_pack_service.preview_folder_pack(
        req.collectionId,
        include_subfolders=req.includeSubfolders,
        domain_hint=req.domainHint,
        max_terms=req.maxTerms,
        use_online_lookup=req.useOnlineLookup,
    )


@router.post("/api/term-packs/ai-draft")
async def generate_folder_ai_draft_endpoint(req: FolderAiDraftReq):
    try:
        drafts = await term_pack_service.generate_ai_drafts(
            req.items, domain_hint=req.domainHint
        )
        return {"items": drafts}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"AI 草拟术语失败：{exc}") from exc


@router.get("/api/term-packs/registries")
def list_registries_endpoint():
    return {"registries": db.list_term_registries()}


@router.post("/api/term-packs/registries")
async def add_registry_endpoint(req: RegistryCreateReq):
    try:
        safe_url = net_utils.validate_http_url(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    reg = db.create_term_registry(req.name, safe_url)
    refreshed = await term_pack_service.refresh_registry(reg)
    return {"registry": refreshed}


@router.delete("/api/term-packs/registries/{reg_id}")
def delete_registry_endpoint(reg_id: str):
    if not db.delete_term_registry(reg_id):
        raise HTTPException(status_code=404, detail="订阅源不存在")
    return {"ok": True}


@router.post("/api/term-packs/registries/{reg_id}/refresh")
async def refresh_registry_endpoint(reg_id: str):
    regs = [r for r in db.list_term_registries() if r["id"] == reg_id]
    if not regs:
        raise HTTPException(status_code=404, detail="订阅源不存在")
    refreshed = await term_pack_service.refresh_registry(regs[0])
    return {"registry": refreshed}


@router.get("/api/settings/network")
def get_network_settings_endpoint():
    cfg = db.get_network_config()
    eff, mode, detected = net_utils.resolve_effective_proxy()
    return {
        **cfg,
        "mode": mode,
        "effectiveProxy": eff,
        "detectedSystemProxy": detected,
    }


@router.put("/api/settings/network")
def save_network_settings_endpoint(req: NetworkConfigPatchReq):
    cfg = db.save_network_config(req.model_dump(exclude_unset=True))
    eff, mode, detected = net_utils.resolve_effective_proxy()
    return {
        **cfg,
        "mode": mode,
        "effectiveProxy": eff,
        "detectedSystemProxy": detected,
    }


@router.get("/api/settings/ingest-prefs")
def get_ingest_settings_endpoint():
    return db.get_ingest_config()


@router.put("/api/settings/ingest-prefs")
def save_ingest_settings_endpoint(req: IngestConfigPatchReq):
    return db.save_ingest_config(req.model_dump(exclude_unset=True))


