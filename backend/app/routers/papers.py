"""Papers search, deduplication, batch mutations, PDF/arXiv import, and formula notes."""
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


# ---------- Papers Search, Batch, Deduplication & Import ----------

@router.get("/api/papers/search")
def search_papers(q: str = "", limit: int = 80):
    return {"hits": db.search_papers_fts(q, limit=min(200, max(1, limit)))}


@router.get("/api/papers/duplicates")
def list_duplicate_papers():
    return {"groups": db.find_duplicate_groups()}


@router.post("/api/papers/merge")
def merge_duplicate_papers(req: MergePapersReq, request: Request, termsMode: str | None = None):
    try:
        merged = db.merge_papers(req.keepPaperId, req.dropPaperIds)
        return {"paper": merged, "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode))}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/papers/batch")
def batch_papers(req: BatchPapersReq, request: Request, termsMode: str | None = None):
    res = db.batch_update_papers(
        req.paperIds,
        req.action,
        {
            "collectionIds": req.collectionIds,
            "collectionId": req.collectionId,
            "sourceCollectionId": req.sourceCollectionId,
            "tags": req.tags,
            "readStatus": req.readStatus,
            "snapshots": req.snapshots,
        },
    )
    return {**res, "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode))}


@router.post("/api/papers/trash/empty")
def clear_trash(request: Request, termsMode: str | None = None):
    purged = db.empty_trash()
    return {"purgedCount": purged, "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode))}


@router.post("/api/papers/import-folder")
async def import_folder(req: ImportFolderReq, request: Request, termsMode: str | None = None):
    root_dir = Path(req.folderPath.strip().strip('"'))
    if not root_dir.is_dir():
        raise HTTPException(status_code=400, detail=f"文件夹不存在：{req.folderPath}")

    pdf_files = sorted(root_dir.rglob("*.pdf"))
    if not pdf_files:
        raise HTTPException(status_code=400, detail="所选文件夹及子文件夹中未找到 PDF 文件")

    base_parent = (
        None
        if (not req.parentCollectionId or req.parentCollectionId in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-trash"))
        else req.parentCollectionId
    )
    root_col = None
    if req.preserveStructure:
        root_col = db.ensure_collection_path([root_dir.name], root_parent_id=base_parent)

    imported_count = 0
    skipped_count = 0
    failed_count = 0
    errors: list[str] = []

    for pdf_src in pdf_files[:200]:
        try:
            raw_bytes = pdf_src.read_bytes()
            if not raw_bytes.startswith(b"%PDF"):
                failed_count += 1
                errors.append(f"{pdf_src.name}: 非有效 PDF")
                continue

            target_col_id = base_parent or ""
            if req.preserveStructure and root_col:
                rel_parts = list(pdf_src.relative_to(root_dir).parent.parts)
                if rel_parts:
                    leaf = db.ensure_collection_path(rel_parts, root_parent_id=root_col["id"])
                    target_col_id = leaf["id"]
                else:
                    target_col_id = root_col["id"]

            paper_id = f"paper-{uuid.uuid4().hex[:12]}"
            safe_stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", pdf_src.stem)[:48] or "paper"
            dest_path = PDF_DIR / f"{paper_id}_{safe_stem}.pdf"
            dest_path.write_bytes(raw_bytes)

            res = await _main._ingest_pdf_with_options(
                paper_id=paper_id,
                pdf_path=dest_path,
                local_file_name=pdf_src.name,
                collection_id=target_col_id,
                auto_enrich=True,
                on_duplicate=req.onDuplicate,
                auto_classify=(not req.preserveStructure and req.autoClassify),
                classify_mode=req.classifyMode,
            )
            if res.get("duplicateSkipped"):
                skipped_count += 1
            else:
                imported_count += 1
        except Exception as exc:
            failed_count += 1
            errors.append(f"{pdf_src.name}: {exc}")

    if db.get_ingest_config().get("autoIndexOnImport", True):
        pending_after_import = db.list_unindexed_paper_ids(limit=200)
        if pending_after_import:
            index_queue.index_queue.enqueue_many(pending_after_import)

    return {
        "importedCount": imported_count,
        "skippedCount": skipped_count,
        "failedCount": failed_count,
        "errors": errors[:10],
        "bootstrap": db.get_bootstrap_data(terms_mode=_main._request_terms_mode(request, termsMode)),
    }


@router.post("/api/papers/upload")
async def upload_paper(
    file: UploadFile = File(...),
    collectionId: str = Form(""),
    autoClassify: bool = Form(False),
    classifyMode: str = Form("prefer_existing_or_create"),
    onDuplicate: str = Form("keep"),
    autoEnrich: bool = Form(True),
):
    filename = file.filename or "paper.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="请上传 .pdf 格式的论文文件")

    paper_id = f"paper-{uuid.uuid4().hex[:12]}"
    safe_stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", Path(filename).stem)[:48] or "paper"
    dest_path = PDF_DIR / f"{paper_id}_{safe_stem}.pdf"

    raw_bytes = await file.read()
    if not raw_bytes.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="文件内容不是有效的 PDF 文档")
    dest_path.write_bytes(raw_bytes)

    try:
        return await _main._ingest_pdf_with_options(
            paper_id=paper_id,
            pdf_path=dest_path,
            local_file_name=filename,
            collection_id=collectionId,
            auto_enrich=autoEnrich,
            on_duplicate=onDuplicate,
            auto_classify=autoClassify,
            classify_mode=classifyMode,
        )
    except Exception as exc:
        if dest_path.exists():
            dest_path.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"解析 PDF 失败：{exc}") from exc


@router.post("/api/papers/arxiv")
async def import_arxiv(req: ArxivImportReq):
    try:
        arxiv_id = arxiv_service.extract_arxiv_id(req.arxivInput)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if req.onDuplicate in ("skip", "merge"):
        dup, reason = db.find_duplicate_paper(arxiv_id=arxiv_id)
        if dup:
            if req.onDuplicate == "merge" and req.collectionId and req.collectionId not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-trash"):
                next_cids = list(dup.get("collectionIds") or [])
                if req.collectionId not in next_cids:
                    next_cids.append(req.collectionId)
                dup = db.update_paper(dup["id"], {"collectionIds": next_cids}) or dup
                return {**dup, "duplicateMerged": True, "duplicateReason": reason}
            return {**dup, "duplicateSkipped": True, "duplicateReason": reason}

    paper_id = f"paper-arxiv-{uuid.uuid4().hex[:10]}"
    safe_id = re.sub(r"[^a-zA-Z0-9._-]+", "_", arxiv_id)
    dest_path = PDF_DIR / f"{paper_id}_{safe_id}.pdf"

    try:
        meta = await arxiv_service.fetch_arxiv_paper(arxiv_id, dest_path)
        return await _main._ingest_pdf_with_options(
            paper_id=paper_id,
            pdf_path=dest_path,
            local_file_name=f"{safe_id}.pdf",
            collection_id=req.collectionId,
            meta_override=meta,
            auto_enrich=False,
            on_duplicate="keep",
            auto_classify=req.autoClassify,
            classify_mode=req.classifyMode,
        )
    except Exception as exc:
        if dest_path.exists():
            dest_path.unlink(missing_ok=True)
        raise HTTPException(status_code=502, detail=f"拉取 arXiv 论文失败：{exc}") from exc


@router.get("/api/papers/{paper_id}")
def get_paper_detail(paper_id: str):
    paper = db.get_paper(paper_id, lightweight=False)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    return paper


@router.patch("/api/papers/{paper_id}")
def patch_paper(paper_id: str, req: PaperPatchReq):
    updated = db.update_paper(paper_id, req.model_dump(exclude_none=True))
    if not updated:
        raise HTTPException(status_code=404, detail="论文不存在")
    return updated


@router.delete("/api/papers/{paper_id}")
def remove_paper(paper_id: str, permanent: bool = False):
    try:
        if permanent:
            if not db.delete_paper(paper_id, permanent=True):
                raise HTTPException(status_code=404, detail="论文不存在")
            return {"ok": True, "permanent": True}

        res = db.batch_update_papers([paper_id], "soft_delete", {})
        if res.get("skippedLockedCount"):
            raise HTTPException(status_code=400, detail="该论文已锁定防误删，请先解锁后再删除")
        if res["affected"] == 0:
            raise HTTPException(status_code=404, detail="论文不存在")
        return {"ok": True, "permanent": False, "undoSnapshots": res["undoSnapshots"]}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/papers/{paper_id}/restore")
def restore_paper(paper_id: str):
    restored = db.restore_papers([paper_id])
    if not restored:
        raise HTTPException(status_code=404, detail="回收站中未找到该论文")
    return {"ok": True, "paper": db.get_paper(paper_id)}


@router.post("/api/papers/{paper_id}/enrich")
async def enrich_existing_paper(paper_id: str):
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    enriched = await metadata_service.enrich_paper_metadata(
        filename=paper.get("localFileName") or paper.get("title") or "",
        first_page_text=(paper.get("fullTextClean") or "")[:4500],
        explicit_arxiv_id=paper.get("arxivId"),
        explicit_doi=paper.get("doi"),
    )
    if not enriched:
        raise HTTPException(
            status_code=404,
            detail="未能从文件名或首页识别出可联网补全的 arXiv ID / DOI",
        )
    merged_tags = list(dict.fromkeys(list(paper.get("tags") or []) + list(enriched.get("tags") or [])))
    updated = db.update_paper(
        paper_id,
        {
            "title": enriched.get("title"),
            "shortTitle": enriched.get("shortTitle"),
            "authors": enriched.get("authors"),
            "year": enriched.get("year"),
            "venue": enriched.get("venue"),
            "arxivId": enriched.get("arxivId"),
            "doi": enriched.get("doi"),
            "abstractText": enriched.get("abstractText") or paper.get("abstractText") or "",
            "bibtex": enriched.get("bibtex"),
            "tags": merged_tags,
        },
    )
    return {"paper": updated, "enrichedFrom": enriched.get("enrichedFrom")}


@router.get("/api/papers/{paper_id}/pdf")
async def get_paper_pdf(paper_id: str):
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")

    pdf_path = Path(paper["filePath"]) if paper.get("filePath") else None
    if pdf_path and not pdf_path.exists():
        migrated_cand = PDF_DIR / pdf_path.name
        if migrated_cand.exists():
            pdf_path = migrated_cand
    if not pdf_path or not pdf_path.exists():
        zot_pdf_key = paper.get("zoteroPdfKey")
        if zot_pdf_key:
            cfg = db.get_zotero_config()
            local_cand = zotero_service._find_local_storage_pdf(
                str(zot_pdf_key), cfg.get("dataDir")
            )
            if local_cand and local_cand.exists():
                pdf_path = local_cand
                db.attach_pdf_to_paper(paper_id, str(pdf_path), pdf_path.name)
            elif cfg.get("userId") and cfg.get("apiKey"):
                safe_key = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(zot_pdf_key))
                dest_path = PDF_DIR / f"{paper_id}_{safe_key}.pdf"
                try:
                    await zotero_service.download_web_api_pdf(
                        user_id=cfg["userId"],
                        api_key=cfg["apiKey"],
                        attachment_key=str(zot_pdf_key),
                        dest_path=dest_path,
                        library_type=cfg.get("libraryType") or "users",
                    )
                    pdf_path = dest_path
                    db.attach_pdf_to_paper(
                        paper_id,
                        str(dest_path),
                        paper.get("localFileName") or f"{safe_key}.pdf",
                    )
                except Exception as exc:
                    raise HTTPException(
                        status_code=502, detail=f"从 Zotero 云端按需获取 PDF 失败：{exc}"
                    ) from exc

    if not pdf_path or not pdf_path.exists():
        raise HTTPException(
            status_code=404,
            detail="未找到该论文的本地 PDF 文件，可直接拖入 PDF 绑定到该条目",
        )
    return FileResponse(
        path=pdf_path,
        media_type="application/pdf",
        filename=paper.get("localFileName") or f"{paper_id}.pdf",
    )


@router.post("/api/papers/{paper_id}/attach-pdf")
async def attach_paper_pdf(paper_id: str, file: UploadFile = File(...)):
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    filename = file.filename or "paper.pdf"
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="请上传 .pdf 格式的论文文件")
    raw_bytes = await file.read()
    if not raw_bytes.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="文件内容不是有效的 PDF 文档")

    safe_stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", Path(filename).stem)[:48] or "paper"
    dest_path = PDF_DIR / f"{paper_id}_{safe_stem}.pdf"
    dest_path.write_bytes(raw_bytes)
    db.attach_pdf_to_paper(paper_id, str(dest_path), filename)
    ingest_cfg = db.get_ingest_config()
    if ingest_cfg.get("autoIndexOnImport", True):
        updated, _ = _main._ensure_paper_indexed(paper_id)
    else:
        updated = db.get_paper(paper_id)
    if ingest_cfg.get("autoSummaryOnImport", False):
        index_queue.summary_queue.enqueue_many([paper_id])
    result = updated or db.get_paper(paper_id)
    if isinstance(result, dict):
        result["autoSummaryQueued"] = bool(ingest_cfg.get("autoSummaryOnImport", False))
    return result


@router.get("/api/papers/{paper_id}/terms")
def get_paper_terms(paper_id: str, page: int | None = None):
    paper, just_indexed = _main._ensure_paper_indexed(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    res = db.get_paper_term_occurrences(paper_id, page_num=page)
    with db.get_conn() as conn:
        state = term_store.get_catalog_state_in_conn(conn)
    # Group polysemous homographs occupying the exact same (pageNum, bboxes) span
    sense_groups: dict[tuple[Any, ...], list[str]] = {}
    for occ in res.get("occurrences") or []:
        sig = (occ.get("pageNum"), json.dumps(occ.get("bboxes") or []))
        sense_groups.setdefault(sig, [])
        if occ.get("termId") and occ["termId"] not in sense_groups[sig]:
            sense_groups[sig].append(occ["termId"])
    for occ in res.get("occurrences") or []:
        sig = (occ.get("pageNum"), json.dumps(occ.get("bboxes") or []))
        occ["senseIds"] = sense_groups.get(sig, [occ.get("termId")])
    res["justIndexed"] = just_indexed
    res["pageCount"] = paper.get("pageCount")
    res["termsRevision"] = state["termsRevision"]
    res["scopeRevision"] = state["scopeRevision"]
    res["indexStatus"] = "indexed" if res.get("termsIndexed", True) else "pending"
    res["termsIndexed"] = paper.get("termsIndexed", True)
    return res


@router.get("/api/papers/{paper_id}/formulas")
def list_paper_formulas(paper_id: str):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_formula_notes(paper_id)


def _note_conflict_response(exc: db.NoteConflictError) -> JSONResponse:
    return JSONResponse(
        status_code=409,
        content={
            "detail": str(exc) or "笔记已存在或版本已更新",
            "code": "note_conflict",
            "kind": getattr(exc, "kind", ""),
            "existing": getattr(exc, "existing", None),
        },
    )


def _annotate_formula_terms(paper_id: str, terms: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """把公式分析抽出的术语关联到论文已有的术语笔记 / 术语库（按索引按需查，不全量加载）。"""
    try:
        existing_notes = db.list_paper_notes(paper_id, kind="term")
    except Exception:
        existing_notes = []
    out: list[dict[str, Any]] = []
    for t in terms or []:
        if not isinstance(t, dict):
            continue
        name = str(t.get("name") or "").strip()
        if not name:
            continue
        nl = name.lower()
        matched = None
        for n in existing_notes:
            label = str(n.get("sourceLabel") or "").strip()
            ll = label.lower()
            if not ll:
                continue
            if ll == nl or (len(nl) >= 2 and (nl in ll or ll in nl)):
                matched = n
                break
        item: dict[str, Any] = {
            "name": name,
            "meaning": str(t.get("meaning") or ""),
            "noteId": matched["id"] if matched else None,
        }
        try:
            hits = term_store.search_terms(q=name, paper_id=paper_id, limit=3)["items"]
        except Exception:
            hits = []
        for rec in hits:
            if (rec.get("termEn") or "").strip().lower() == nl or (rec.get("termZh") or "").strip() == name:
                item["termId"] = rec["id"]
                item["termEn"] = rec.get("termEn") or ""
                item["termZh"] = rec.get("termZh") or ""
                item["glossary"] = rec.get("briefDef") or ""
                break
        out.append(item)
    return out


@router.post("/api/papers/{paper_id}/formulas/analyze")
async def analyze_paper_formula(paper_id: str, req: FormulaAnalyzeReq):
    """公式/图表结构化分析（不落库；由前端确认后经 POST /formulas 保存，可带 sourceKey）。"""
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    if not req.imageBase64 and not (req.fallbackText or "").strip():
        raise HTTPException(status_code=400, detail="缺少框选图片或文字")
    try:
        _main._ensure_paper_indexed(paper_id)
    except Exception:
        pass
    try:
        data = await llm_router.analyze_formula(
            req.imageBase64,
            req.fallbackText,
            paper_id,
            req.pageNum,
            context_excerpt=req.contextExcerpt,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"公式分析失败：{exc}") from exc
    data["terms"] = _annotate_formula_terms(paper_id, data.get("terms") or [])
    return data


@router.post("/api/papers/{paper_id}/formulas")
def create_paper_formula(paper_id: str, req: FormulaNoteCreateReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    payload = req.model_dump(exclude={"force"})
    try:
        return db.create_formula_note(paper_id, payload, force=req.force)
    except db.NoteConflictError as exc:
        return _note_conflict_response(exc)


@router.delete("/api/papers/{paper_id}/formulas/{note_id}")
def delete_paper_formula(paper_id: str, note_id: str):
    if not db.delete_formula_note(paper_id, note_id):
        raise HTTPException(status_code=404, detail="公式笔记不存在")
    return {"ok": True}


