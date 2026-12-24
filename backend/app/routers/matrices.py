"""Literature comparison matrices CRUD, AI/offline extraction, and Markdown/CSV export."""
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


# ---------- Literature Comparison Matrices (#5) ----------


@router.get("/api/matrices/presets")
def list_matrix_presets_endpoint():
    return {"presets": matrix_service.MATRIX_PRESETS}


@router.get("/api/matrices")
def list_matrices_endpoint(collectionId: str | None = None):
    return {"items": db.list_matrices(collection_id=collectionId)}


@router.post("/api/matrices")
def create_matrix_endpoint(req: MatrixCreateReq):
    preset = matrix_service.get_preset(req.presetId)
    cols = (
        [c.model_dump() for c in req.columns]
        if req.columns is not None
        else preset["columns"]
    )
    name = req.name.strip() or f"{preset['name']}对比表"
    return db.create_matrix(
        name=name,
        collection_id=req.collectionId,
        preset_id=preset["id"],
        columns=cols,
        paper_ids=req.paperIds,
    )


@router.get("/api/matrices/{matrix_id}")
def get_matrix_endpoint(matrix_id: str):
    mat = db.get_matrix(matrix_id)
    if not mat:
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    return mat


@router.patch("/api/matrices/{matrix_id}")
def patch_matrix_endpoint(matrix_id: str, req: MatrixPatchReq):
    fields = req.model_fields_set
    updated = db.update_matrix(
        matrix_id,
        name=req.name if "name" in fields else None,
        preset_id=req.presetId if "presetId" in fields else None,
        columns=[c.model_dump() for c in req.columns]
        if ("columns" in fields and req.columns is not None)
        else None,
        paper_ids=req.paperIds if ("paperIds" in fields and req.paperIds is not None) else None,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    return updated


@router.delete("/api/matrices/{matrix_id}")
def delete_matrix_endpoint(matrix_id: str):
    if not db.delete_matrix(matrix_id):
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    return {"ok": True}


@router.patch("/api/matrices/{matrix_id}/cells")
def patch_matrix_cell_endpoint(matrix_id: str, req: MatrixCellPatchReq):
    mat = db.get_matrix(matrix_id)
    if not mat:
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    existing = db.get_matrix_cells_map(matrix_id).get((req.paperId, req.columnId))
    fields = req.model_fields_set

    if fields <= {"paperId", "columnId", "verified"} and existing:
        next_verified = bool(req.verified) if req.verified is not None else existing["verified"]
        next_src = existing["source"]
        if next_src in ("ai_verified", "ai_unverified"):
            next_src = "ai_verified" if next_verified else "ai_unverified"
        return db.upsert_matrix_cell(
            matrix_id,
            req.paperId,
            req.columnId,
            value=existing["value"],
            page_num=existing["pageNum"],
            quote=existing["quote"],
            source=next_src,
            verified=next_verified,
            model_used=existing["modelUsed"],
        )

    next_val = req.value if "value" in fields and req.value is not None else (existing["value"] if existing else "—")
    next_page = req.pageNum if "pageNum" in fields else (existing["pageNum"] if existing else None)
    next_quote = req.quote if "quote" in fields and req.quote is not None else (existing["quote"] if existing else "")
    next_ver = bool(req.verified) if "verified" in fields and req.verified is not None else True
    return db.upsert_matrix_cell(
        matrix_id,
        req.paperId,
        req.columnId,
        value=next_val,
        page_num=next_page,
        quote=next_quote,
        source="manual",
        verified=next_ver,
        model_used="manual",
    )


@router.post("/api/matrices/{matrix_id}/extract")
async def extract_matrix_endpoint(matrix_id: str, req: MatrixExtractReq):
    mat = db.get_matrix(matrix_id)
    if not mat:
        raise HTTPException(status_code=404, detail="对比矩阵不存在")

    if req.mode == "ai":
        try:
            llm_router._resolve_route("summary")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    columns: list[dict[str, Any]] = mat.get("columns") or []
    all_pids: list[str] = mat.get("paperIds") or []
    target_pids = (
        [pid for pid in req.paperIds if pid in set(all_pids)]
        if req.paperIds
        else all_pids
    )
    existing_map = db.get_matrix_cells_map(matrix_id)

    async def event_gen():
        total = len(target_pids)
        yield _main._sse_event({"type": "start", "totalPapers": total})
        for idx, pid in enumerate(target_pids, start=1):
            needed_cols: list[dict[str, Any]] = []
            for col in columns:
                prev = existing_map.get((pid, col["id"]))
                if prev and prev["source"] == "manual" and not req.overwriteManual:
                    continue
                is_upgradeable_offline = (
                    req.mode == "ai" and prev and prev["source"] == "offline"
                )
                if (
                    prev
                    and prev["source"] != "empty"
                    and prev["value"] != "—"
                    and not req.force
                    and not is_upgradeable_offline
                ):
                    continue
                needed_cols.append(col)

            if not needed_cols:
                yield _main._sse_event(
                    {
                        "type": "paper_done",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "cells": [],
                    }
                )
                continue

            paper = db.get_paper_internal(pid)
            if not paper:
                yield _main._sse_event(
                    {
                        "type": "paper_error",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "error": "论文不存在",
                    }
                )
                continue
            pdf_path = _main._resolve_local_pdf_path(paper)

            try:
                if req.mode == "ai":
                    extracted = await matrix_service.extract_paper_cells_ai(
                        paper, needed_cols, pdf_path, language=req.language
                    )
                else:
                    extracted = matrix_service.extract_paper_cells_offline(
                        paper, needed_cols, pdf_path
                    )
                saved_cells: list[dict[str, Any]] = []
                for item in extracted:
                    saved = db.upsert_matrix_cell(
                        matrix_id,
                        pid,
                        item["columnId"],
                        value=item["value"],
                        page_num=item.get("pageNum"),
                        quote=item.get("quote") or "",
                        source=item["source"],
                        verified=bool(item.get("verified")),
                        model_used=item.get("modelUsed") or "",
                    )
                    saved_cells.append(saved)
                yield _main._sse_event(
                    {
                        "type": "paper_done",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "cells": saved_cells,
                    }
                )
            except Exception as exc:
                yield _main._sse_event(
                    {
                        "type": "paper_error",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "error": secret_store.redact_secret_text(str(exc)),
                    }
                )

        yield _main._sse_event({"type": "done", "matrix": db.get_matrix(matrix_id)})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.get("/api/matrices/{matrix_id}/export")
def export_matrix_endpoint(matrix_id: str, format: Literal["md", "csv"] = "md"):
    mat = db.get_matrix(matrix_id)
    if not mat:
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", str(mat["name"])).strip()[:56] or "matrix"
    if format == "csv":
        data = matrix_service.build_matrix_csv_bytes(mat)
        enc_name = quote(f"{safe_stem}.csv")
        return Response(
            content=data,
            media_type="text/csv; charset=utf-8",
            headers={
                "Content-Disposition": f"attachment; filename=\"matrix.csv\"; filename*=UTF-8''{enc_name}"
            },
        )
    md_text = matrix_service.build_matrix_markdown(mat)
    enc_name = quote(f"{safe_stem}.md")
    return Response(
        content=md_text.encode("utf-8"),
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": f"attachment; filename=\"matrix.md\"; filename*=UTF-8''{enc_name}"
        },
    )


