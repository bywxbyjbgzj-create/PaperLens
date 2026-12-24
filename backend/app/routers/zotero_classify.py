"""Zotero hybrid sync/note pushback, classification rules, auto-classify, and saved filters."""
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


# ---------- Zotero Hybrid Sync & Manual Note Pushback ----------

@router.get("/api/zotero/config")
async def get_zotero_config():
    cfg = db.get_zotero_config(include_secret=True)
    probe = await zotero_service.probe_zotero(cfg)
    return {"config": db.redact_zotero_config(cfg), "probe": probe}


@router.put("/api/zotero/config")
async def update_zotero_config(req: ZoteroConfigReq):
    patch = req.model_dump(exclude_none=True, exclude={"clearApiKey"})
    cfg = db.save_zotero_config(patch, clear_api_key=req.clearApiKey)
    probe = await zotero_service.probe_zotero(cfg)
    return {"config": db.redact_zotero_config(cfg), "probe": probe}


@router.post("/api/zotero/probe")
async def probe_zotero(req: ZoteroConfigReq | None = None):
    cfg = db.get_zotero_config(include_secret=True)
    if req is not None:
        merged = dict(cfg)
        raw_patch = req.model_dump(exclude_none=True, exclude={"clearApiKey"})
        for k, v in raw_patch.items():
            if k == "apiKey":
                sv = str(v).strip()
                if req.clearApiKey:
                    merged["apiKey"] = ""
                elif sv and not secret_store.is_masked_placeholder(sv):
                    merged["apiKey"] = sv
            else:
                merged[k] = v
        if req.clearApiKey:
            merged["apiKey"] = ""
    else:
        merged = cfg
    probe = await zotero_service.probe_zotero(merged)
    return {"config": db.redact_zotero_config(merged), "probe": probe}


@router.post("/api/zotero/sync")
async def sync_zotero(request: Request, req: ZoteroSyncReq | None = None, termsMode: str | None = None):
    cfg = db.get_zotero_config()
    mode = req.mode if req else "auto"

    zot_cols: list[dict[str, Any]] = []
    zot_items: list[dict[str, Any]] = []
    used_mode = mode

    try:
        if mode == "local":
            zot_cols, zot_items = zotero_service.read_local_sqlite(cfg["dataDir"])
        elif mode == "local_api":
            zot_cols, zot_items = await zotero_service.read_local_api(
                int(cfg.get("localApiPort") or 23119), cfg.get("dataDir")
            )
        elif mode == "web":
            zot_cols, zot_items = await zotero_service.read_web_api(
                cfg.get("userId", ""),
                cfg.get("apiKey", ""),
                cfg.get("libraryType") or "users",
                cfg.get("dataDir"),
            )
        else:
            probe = await zotero_service.probe_zotero(cfg)
            if probe["sqliteFound"]:
                used_mode = "local"
                zot_cols, zot_items = zotero_service.read_local_sqlite(cfg["dataDir"])
            elif probe["localApiOnline"]:
                used_mode = "local_api"
                zot_cols, zot_items = await zotero_service.read_local_api(
                    int(cfg.get("localApiPort") or 23119), cfg.get("dataDir")
                )
            elif probe["webApiOnline"]:
                used_mode = "web"
                zot_cols, zot_items = await zotero_service.read_web_api(
                    cfg.get("userId", ""),
                    cfg.get("apiKey", ""),
                    cfg.get("libraryType") or "users",
                    cfg.get("dataDir"),
                )
            else:
                raise HTTPException(status_code=400, detail=probe["hint"])
    except HTTPException:
        raise
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"同步 Zotero 失败：{secret_store.redact_secret_text(str(exc), [cfg.get('apiKey', '')])}",
        ) from exc

    col_map = db.upsert_zotero_collections(zot_cols)
    created_count = 0
    updated_count = 0
    pdf_linked_count = 0
    new_zot_pdf_ids: list[str] = []

    for item in zot_items:
        ckeys = list(item.get("collectionKeys") or [])
        cids = [col_map[k] for k in ckeys if k in col_map]
        item["collectionIds"] = cids or ["col-zotero-root"]
        item["collectionId"] = item["collectionIds"][0]
        upserted, is_new = db.upsert_zotero_paper(item)
        if upserted is None:
            continue
        if is_new:
            created_count += 1
            if item.get("filePath"):
                new_zot_pdf_ids.append(upserted["id"])
        else:
            updated_count += 1
        if item.get("filePath") or item.get("zoteroPdfKey"):
            pdf_linked_count += 1

    mode_label = (
        "本地目录快照"
        if used_mode == "local"
        else "Zotero 本地端口"
        if used_mode == "local_api"
        else "Zotero 云端 API"
    )
    now_ts = datetime.now().strftime("%Y-%m-%d %H:%M")
    summary_text = (
        f"{mode_label}：新增 {created_count} 篇，更新 {updated_count} 篇"
        f"（{len(zot_cols)} 个分类，{pdf_linked_count} 篇含 PDF；打开原文时按需建立术语索引）"
    )
    saved_cfg = db.save_zotero_config(
        {"lastSyncAt": now_ts, "lastSyncSummary": summary_text}
    )
    ingest_cfg = db.get_ingest_config()
    if ingest_cfg.get("autoIndexOnImport", True):
        pending_zot = db.list_unindexed_paper_ids(limit=200)
        if pending_zot:
            index_queue.index_queue.enqueue_many(pending_zot)
    if ingest_cfg.get("autoSummaryOnImport", False) and new_zot_pdf_ids:
        index_queue.summary_queue.enqueue_many(new_zot_pdf_ids)

    return {
        "createdCount": created_count,
        "updatedCount": updated_count,
        "totalSynced": len(zot_items),
        "collectionsCount": len(zot_cols),
        "pdfLinkedCount": pdf_linked_count,
        "syncSource": used_mode,
        "summaryText": summary_text,
        "config": db.redact_zotero_config(saved_cfg),
        "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode)),
    }


@router.post("/api/zotero/push-note/{paper_id}")
async def push_note_to_zotero(paper_id: str):
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")

    cfg = db.get_zotero_config()
    key_term_ids = (paper.get("summary") or {}).get("keyTermIds", [])
    key_terms = term_store.get_terms_batch(key_term_ids)["items"] if key_term_ids else []

    annotations = db.list_paper_annotations(paper_id)

    try:
        res = await zotero_service.push_paper_notes_to_zotero(
            paper=paper,
            key_terms=key_terms,
            config=cfg,
            annotations=annotations,
            notes=db.list_paper_notes(paper_id),
        )
        db.update_paper_zotero_note_key(paper_id, res["noteKey"])
        res["paper"] = db.get_paper(paper_id)
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"回写笔记到 Zotero 失败：{exc}") from exc


# ---------- Classification Rules, Auto-Classify & Saved Filters ----------

@router.get("/api/classify/rules")
def list_rules():
    return {"rules": db.list_classification_rules()}


@router.post("/api/classify/rules")
def create_rule(req: RuleCreateReq):
    if not req.pattern.strip():
        raise HTTPException(status_code=400, detail="规则匹配关键词不能为空")
    return db.create_classification_rule(req.model_dump())


@router.put("/api/classify/rules/{rule_id}")
def update_rule(rule_id: str, req: RulePatchReq):
    updated = db.update_classification_rule(rule_id, req.model_dump(exclude_none=True))
    if not updated:
        raise HTTPException(status_code=404, detail="规则不存在")
    return updated


@router.delete("/api/classify/rules/{rule_id}")
def remove_rule(rule_id: str):
    if not db.delete_classification_rule(rule_id):
        raise HTTPException(status_code=404, detail="规则不存在")
    return {"ok": True}


@router.post("/api/classify/rules/test")
def test_rule(req: RuleTestReq):
    if not req.pattern.strip():
        return {"matchedPaperIds": [], "count": 0}
    pseudo_rule = {
        "name": "test",
        "pattern": req.pattern,
        "matchFields": req.matchFields,
        "isRegex": req.isRegex,
        "collectionIds": ["__test__"],
        "addTags": [],
        "enabled": True,
    }
    matched_ids: list[str] = []
    boot = db.get_bootstrap_data(terms_mode="summary")
    for p in boot["papers"]:
        res = classifier_service.match_rules_for_paper(p, [pseudo_rule], {"__test__"})
        if res["collectionIds"]:
            matched_ids.append(p["id"])
    return {"matchedPaperIds": matched_ids, "count": len(matched_ids)}


@router.post("/api/classify/preview")
async def preview_classify(req: ClassifyPreviewReq):
    return await classifier_service.preview_classification(
        req.paperIds,
        mode=req.mode,
        use_ai=req.useAi,
        include_tags=req.includeTags,
        skip_already_organized=req.skipOrganized,
    )


@router.post("/api/classify/apply")
def apply_classify(req: ClassifyApplyReq):
    return classifier_service.apply_classification(
        req.decisions,
        approved_new_folders=req.approvedNewFolders,
        apply_tags=req.applyTags,
        preserve_existing_folders=req.preserveExistingFolders,
        lock_zotero=True,
    )


@router.get("/api/filters")
def get_saved_filters():
    return {"filters": db.list_saved_filters()}


@router.post("/api/filters")
def add_saved_filter(req: SavedFilterCreateReq):
    return db.create_saved_filter(req.name, req.filter)


@router.delete("/api/filters/{filter_id}")
def remove_saved_filter(filter_id: str):
    if not db.delete_saved_filter(filter_id):
        raise HTTPException(status_code=404, detail="筛选视图不存在")
    return {"ok": True}


