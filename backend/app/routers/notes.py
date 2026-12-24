"""Unified learning notes, revisions, conflicts, page bookmarks, and per-paper glossary."""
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
from .papers import _note_conflict_response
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


# ---- 通用学习笔记（term / translation）：增删改、历史、回收站与冲突 ----


@router.get("/api/papers/{paper_id}/notes")
def list_paper_notes_endpoint(paper_id: str, kind: str | None = None):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    notes = db.list_paper_notes(paper_id, kind=kind)
    return {
        # `items` is the handoff contract name; `notes` kept for older callers.
        "items": notes,
        "notes": notes,
        "tombstones": db.list_note_tombstones(paper_id),
        "conflicts": db.list_note_conflicts(paper_id),
    }


@router.post("/api/papers/{paper_id}/notes")
def create_paper_note_endpoint(paper_id: str, req: NoteCreateReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    payload = req.model_dump(exclude={"force"})
    try:
        return db.create_paper_note(paper_id, payload, force=req.force)
    except db.NoteConflictError as exc:
        return _note_conflict_response(exc)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/papers/{paper_id}/notes/revisions")
def list_note_revisions_endpoint(paper_id: str, noteId: str | None = None, limit: int = 100):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_note_revisions(paper_id, noteId, limit)


@router.get("/api/papers/{paper_id}/notes/tombstones")
def list_note_tombstones_endpoint(paper_id: str):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_note_tombstones(paper_id)


@router.get("/api/papers/{paper_id}/notes/conflicts")
def list_note_conflicts_endpoint(paper_id: str, includeResolved: bool = False):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_note_conflicts(paper_id, include_resolved=includeResolved)


@router.post("/api/papers/{paper_id}/notes/conflicts/{conflict_id}/resolve")
def resolve_note_conflict_endpoint(paper_id: str, conflict_id: int, req: NoteConflictResolveReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    try:
        res = db.resolve_note_conflict(paper_id, conflict_id, req.resolution)
    except db.NoteConflictError as exc:
        return _note_conflict_response(exc)
    if res is None:
        raise HTTPException(status_code=404, detail="冲突记录不存在")
    return res


@router.post("/api/papers/{paper_id}/notes/sync")
def sync_paper_notes_endpoint(paper_id: str, req: NoteSyncReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.sync_paper_notes(paper_id, req.items, force=req.force)


@router.get("/api/papers/{paper_id}/notes/{note_id}")
def get_paper_note_endpoint(paper_id: str, note_id: str):
    note = db.get_paper_note(paper_id, note_id)
    if note is None:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return note


@router.patch("/api/papers/{paper_id}/notes/{note_id}")
def update_paper_note_endpoint(paper_id: str, note_id: str, req: NoteUpdateReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    patch = req.model_dump(exclude_unset=True, exclude={"expectedUpdatedAt", "force"})
    try:
        note = db.update_paper_note(
            paper_id,
            note_id,
            patch,
            expected_updated_at=req.expectedUpdatedAt,
            force=req.force,
        )
    except db.NoteConflictError as exc:
        return _note_conflict_response(exc)
    if note is None:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return note


@router.delete("/api/papers/{paper_id}/notes/{note_id}")
def delete_paper_note_endpoint(paper_id: str, note_id: str):
    if not db.delete_paper_note(paper_id, note_id):
        raise HTTPException(status_code=404, detail="笔记不存在或不可删除")
    return {"ok": True, "noteId": note_id}


@router.post("/api/papers/{paper_id}/notes/{note_id}/restore")
def restore_paper_note_endpoint(paper_id: str, note_id: str):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    try:
        note = db.restore_note(paper_id, note_id)
    except db.NoteConflictError as exc:
        return _note_conflict_response(exc)
    if note is None:
        raise HTTPException(status_code=404, detail="该笔记没有可恢复的删除记录")
    return note


@router.get("/api/papers/{paper_id}/bookmarks")
def list_paper_bookmarks(paper_id: str):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_page_bookmarks(paper_id)


@router.put("/api/papers/{paper_id}/bookmarks")
def upsert_paper_bookmark(paper_id: str, req: PageBookmarkUpsertReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    if req.pageNum < 1:
        raise HTTPException(status_code=400, detail="页码必须大于等于 1")
    return db.upsert_page_bookmark(paper_id, req.pageNum, req.label)


@router.delete("/api/papers/{paper_id}/bookmarks/{page_num}")
def remove_paper_bookmark(paper_id: str, page_num: int):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return {"ok": db.delete_page_bookmark(paper_id, page_num)}


@router.get("/api/papers/{paper_id}/glossary")
def get_paper_glossary_endpoint(
    paper_id: str,
    sort: str = "freq",
    status: str = "all",
    cursor: str | None = None,
    limit: int = 25,
):
    res = term_store.list_paper_glossary(
        paper_id,
        sort=sort,
        status=status,
        cursor=cursor,
        limit=limit,
    )
    if res is None:
        raise HTTPException(status_code=404, detail="论文不存在")
    return res


