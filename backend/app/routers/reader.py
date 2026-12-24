"""Reader intelligence: TOC, cross-references, cropping, search, annotations, and notations."""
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


# ---------- Reader Intelligence: TOC, Xrefs, Crop, Find, Annotations & Notations ----------


def _require_paper_and_pdf(paper_id: str, *, require_pdf: bool = True) -> tuple[dict[str, Any], Path | None]:
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    pdf_path = _main._resolve_local_pdf_path(paper)
    if require_pdf and not pdf_path:
        raise HTTPException(status_code=404, detail="未找到该论文的本地 PDF 文件")
    return paper, pdf_path


@router.get("/api/papers/{paper_id}/toc")
def get_paper_toc_endpoint(paper_id: str):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not pdf_path:
        return {"items": []}
    return {"items": reader_service.extract_pdf_toc(pdf_path)}


@router.get("/api/papers/{paper_id}/xrefs")
def get_paper_xrefs_endpoint(paper_id: str, page: int = 1):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not pdf_path:
        return {"items": []}
    lib_index = db.list_papers_match_index()
    items = reader_service.extract_page_xrefs(
        pdf_path, page, lib_index, current_paper_id=paper_id
    )
    return {"items": items}


@router.get("/api/papers/{paper_id}/crop")
def get_paper_crop_endpoint(
    paper_id: str,
    page: int = 1,
    ny: float = 0.2,
    kind: str = "other",
):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=True)
    assert pdf_path is not None
    png_bytes = reader_service.render_xref_preview_png(pdf_path, page, ny, kind)
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=300"},
    )


@router.get("/api/papers/{paper_id}/find")
def find_in_paper_endpoint(
    paper_id: str, q: str = "", maxHits: int = 150, startPage: int = 1, offset: int = 0,
    snippets: bool = True,
):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=bool(q.strip()))
    if not q.strip():
        return {"query": q, "hits": [], "nextCursor": None}
    if startPage < 1 or offset < 0:
        raise HTTPException(status_code=422, detail="Invalid search cursor")
    capped = max(1, min(300, int(maxHits)))
    return {
        "query": q,
        **reader_service.search_paper_pdf(
            pdf_path, q, max_hits=capped, start_page=startPage, offset=offset, snippets=snippets,
        ),
    }


@router.get("/api/papers/{paper_id}/annotations")
def list_annotations_endpoint(paper_id: str):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    return {"items": db.list_paper_annotations(paper_id)}


@router.post("/api/papers/{paper_id}/annotations")
def create_annotation_endpoint(paper_id: str, req: AnnotationCreateReq):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    return db.create_paper_annotation(
        paper_id,
        page_num=req.pageNum,
        color=req.color,
        quote=req.quote,
        note=req.note,
        rects=req.rects,
    )


@router.put("/api/papers/{paper_id}/annotations/highlight")
def set_highlight_endpoint(paper_id: str, req: HighlightReq):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    result = db.create_paper_annotation(
        paper_id, page_num=req.pageNum, color=req.color,
        quote=req.quote, note=req.note, rects=req.rects,
    )
    return {"items": db.list_paper_annotations(paper_id), "id": result.get("id")}


@router.patch("/api/papers/{paper_id}/annotations/{ann_id}")
def patch_annotation_endpoint(paper_id: str, ann_id: str, req: AnnotationPatchReq):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    fields = req.model_fields_set
    updated = db.update_paper_annotation(
        paper_id,
        ann_id,
        color=req.color if "color" in fields else None,
        note=req.note if "note" in fields else None,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="高亮批注不存在")
    return updated


@router.delete("/api/papers/{paper_id}/annotations/{ann_id}")
def delete_annotation_endpoint(paper_id: str, ann_id: str):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    if not db.delete_paper_annotation(paper_id, ann_id):
        raise HTTPException(status_code=404, detail="高亮批注不存在")
    return {"ok": True}


@router.get("/api/papers/{paper_id}/export-annotated-pdf")
def export_annotated_pdf_endpoint(paper_id: str):
    paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=True)
    assert pdf_path is not None
    annotations = db.list_paper_annotations(paper_id)
    pdf_bytes = reader_service.build_annotated_pdf_bytes(pdf_path, annotations)
    raw_title = str(paper.get("shortTitle") or paper.get("title") or paper_id)
    safe_stem = re.sub(r'[\\/:*?"<>|]+', "_", raw_title).strip()[:64] or paper_id
    out_name = f"{safe_stem}_annotated.pdf"
    encoded_name = quote(out_name)
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"attachment; filename=\"annotated.pdf\"; filename*=UTF-8''{encoded_name}"
        },
    )


@router.get("/api/papers/{paper_id}/notations")
def list_notations_endpoint(paper_id: str):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not db.is_paper_notations_extracted(paper_id) and pdf_path:
        extracted = reader_service.extract_paper_notations(pdf_path)
        items = db.replace_auto_notations(paper_id, extracted)
        return {"items": items, "extracted": True}
    return {
        "items": db.list_paper_notations(paper_id),
        "extracted": db.is_paper_notations_extracted(paper_id),
    }


@router.post("/api/papers/{paper_id}/notations/refresh")
def refresh_notations_endpoint(paper_id: str):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not pdf_path:
        return {"items": db.list_paper_notations(paper_id)}
    extracted = reader_service.extract_paper_notations(pdf_path)
    items = db.replace_auto_notations(paper_id, extracted)
    return {"items": items}


@router.post("/api/papers/{paper_id}/notations")
def create_notation_endpoint(paper_id: str, req: NotationCreateReq):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    try:
        return db.create_paper_notation(
            paper_id,
            symbol=req.symbol,
            definition=req.definition,
            page_num=req.pageNum,
            source_sentence=req.sourceSentence,
            is_manual=True,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.patch("/api/papers/{paper_id}/notations/{not_id}")
def patch_notation_endpoint(paper_id: str, not_id: str, req: NotationPatchReq):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    fields = req.model_fields_set
    try:
        updated = db.update_paper_notation(
            paper_id,
            not_id,
            symbol=req.symbol if "symbol" in fields else None,
            definition=req.definition if "definition" in fields else None,
            page_num=req.pageNum if "pageNum" in fields else None,
            source_sentence=req.sourceSentence if "sourceSentence" in fields else None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not updated:
        raise HTTPException(status_code=404, detail="符号条目不存在")
    return updated


@router.delete("/api/papers/{paper_id}/notations/{not_id}")
def delete_notation_endpoint(paper_id: str, not_id: str):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    if not db.delete_paper_notation(paper_id, not_id):
        raise HTTPException(status_code=404, detail="符号条目不存在")
    return {"ok": True}


