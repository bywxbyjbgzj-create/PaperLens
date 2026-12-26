from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import mimetypes
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from . import builtin_packs, db, term_store
from .config import DATA_DIR, DB_PATH, PDF_DIR, STATIC_DIR
from .routers.market import router as market_router
from .extensions.manifest import APP_VERSION
from .routers.mindmap_router import router as mindmap_router
from .services import (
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

# Ensure modern web MIME types on Windows regardless of registry quirks
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("font/woff", ".woff")
mimetypes.add_type("image/svg+xml", ".svg")


def _bg_index_worker(paper_id: str) -> None:
    _ensure_paper_indexed(paper_id)


def _bg_summary_worker(paper_id: str) -> None:
    paper = db.get_paper_internal(paper_id)
    if not paper or paper.get("deletedAt"):
        return
    if not db.get_ingest_config().get("autoSummaryOnImport", False):
        return
    model_used = str((paper.get("summary") or {}).get("modelUsed") or "")
    if model_used and "待生成 AI 导读" not in model_used and "纯前端离线直读" not in model_used:
        return
    if not llm_router.has_route("summary"):
        return
    try:
        asyncio.run(llm_router.generate_structured_summary(paper_id))
    except Exception as exc:
        print(f"[auto-summary] skipped/failed for {paper_id}: {exc}", flush=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    import asyncio
    from .services import restore_service, backup_service
    restore_service.startup()
    restore_service.reauth()
    timer = asyncio.create_task(backup_service.schedule())
    term_store.mark_stale_jobs_interrupted()
    index_queue.index_queue.start(_bg_index_worker)
    index_queue.summary_queue.start(_bg_summary_worker)
    if db.get_ingest_config().get("autoIndexOnImport", True):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    try:
        yield
    finally:
        timer.cancel()
        index_queue.summary_queue.stop()
        index_queue.index_queue.stop()


app = FastAPI(title="PaperLens API", version=APP_VERSION, lifespan=lifespan)

def _build_cors_origins() -> list[str]:
    if os.environ.get("PAPERLENS_AUTH_TOKEN", "").strip():
        port = os.environ.get("PAPERLENS_PORT", "").strip()
        if port.isdigit():
            return [f"http://127.0.0.1:{port}", f"http://localhost:{port}"]
        return []
    origins = [
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:4173",
        "http://localhost:4173",
    ]
    extra = os.environ.get("PAPERLENS_ALLOWED_ORIGINS", "")
    for item in extra.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned and cleaned not in origins:
            origins.append(cleaned)
    return origins


def _is_allowed_origin(origin: str, request: Request) -> bool:
    norm = origin.strip().rstrip("/").lower()
    if not norm:
        return False
    req_origin = f"{request.url.scheme}://{request.url.netloc}".rstrip("/").lower()
    if norm == req_origin:
        return True
    port = request.url.port
    if port is not None:
        return norm in {f"http://127.0.0.1:{port}", f"http://localhost:{port}"}
    return False


# Middleware order (Starlette wraps last-added outermost):
# CORSMiddleware -> _security_headers_middleware -> _auth_middleware -> router
@app.middleware("http")
async def _auth_middleware(request: Request, call_next):
    from .services.backup_service import maintenance
    expected = os.environ.get("PAPERLENS_AUTH_TOKEN", "").strip()
    method = request.method.upper()
    path = request.url.path
    if expected and method != "OPTIONS" and path.startswith("/api/") and not (path == "/api/health" and method in ("GET", "HEAD")):
        if method in ("POST", "PUT", "PATCH", "DELETE"):
            origin = request.headers.get("origin")
            if origin is not None and not _is_allowed_origin(origin, request):
                return JSONResponse({"detail": "Forbidden origin"}, status_code=403)

        expected_bytes = expected.encode("utf-8")
        candidates: list[str] = []
        header_tok = request.headers.get("x-paperlens-token")
        if header_tok:
            candidates.append(header_tok.strip())
        auth_header = request.headers.get("authorization") or ""
        if auth_header.lower().startswith("bearer "):
            candidates.append(auth_header[7:].strip())
        cookie_tok = request.cookies.get("paperlens_token")
        if cookie_tok:
            candidates.append(cookie_tok.strip())

        if not any(hmac.compare_digest(c.encode("utf-8"), expected_bytes) for c in candidates if c):
            return JSONResponse({"detail": "Unauthorized"}, status_code=401)
    if maintenance.is_set() and method not in ("GET", "HEAD", "OPTIONS") and path != "/api/system/datadir/migrate/cancel":
        return JSONResponse({"detail": "正在迁移数据目录 / Migration in progress"}, 503)
    return await call_next(request)


@app.middleware("http")
async def _security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    p = request.url.path
    if p == "/" or p.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=_build_cors_origins(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-PaperLens-Token", "X-PaperLens-Terms-Mode"],
)


def _request_terms_mode(request: Request, query_mode: str | None = None) -> str:
    raw = (query_mode or request.headers.get("x-paperlens-terms-mode") or "full").strip().lower()
    return "summary" if raw == "summary" else "full"



from .schemas import *  # noqa: F401,F403 - preserve backward-compatible schema imports
from .routers import (
    usage as usage_routes,
    matrices as matrices_routes,
    notes as notes_routes,
    papers as papers_routes,
    reader as reader_routes,
    system as system_routes,
    term_packs_legacy as term_packs_legacy_routes,
    terms_ai as terms_ai_routes,
    zotero_classify as zotero_classify_routes,
)

_index_locks_guard = threading.Lock()
_index_locks: dict[str, threading.Lock] = {}


def _get_paper_index_lock(paper_id: str) -> threading.Lock:
    with _index_locks_guard:
        lock = _index_locks.get(paper_id)
        if lock is None:
            lock = threading.Lock()
            _index_locks[paper_id] = lock
        return lock


def _resolve_local_pdf_path(paper: dict[str, Any]) -> Path | None:
    pdf_path = reader_service.resolve_paper_pdf_path(paper, PDF_DIR)
    if pdf_path:
        return pdf_path
    zot_pdf_key = paper.get("zoteroPdfKey")
    if zot_pdf_key:
        cfg = db.get_zotero_config()
        local_cand = zotero_service._find_local_storage_pdf(
            str(zot_pdf_key), cfg.get("dataDir")
        )
        if local_cand and local_cand.exists():
            db.attach_pdf_to_paper(paper["id"], str(local_cand), local_cand.name)
            return local_cand
    return None


def _ensure_paper_indexed(paper_id: str) -> tuple[dict[str, Any] | None, bool]:
    """Lazily parse PDF & build L1/L3 term bounding boxes on first real open."""
    lock = _get_paper_index_lock(paper_id)
    with lock:
        paper = db.get_paper_internal(paper_id)
        if not paper:
            return None, False
        if paper.get("termsIndexed", True):
            return paper, False
        pdf_path = _resolve_local_pdf_path(paper)
        if not pdf_path:
            return paper, False

        task = db.get_paper_reindex_task(paper_id)
        if task and task["mode"] == "incremental":
            cached = db.load_paper_word_cache(
                paper_id, expected_file_hash=paper.get("fileHash") or None
            )
            if cached is not None:
                pages_words = [
                    [
                        pdf_parser.WordBox(
                            text=str(w[0]),
                            nx0=float(w[1]),
                            ny0=float(w[2]),
                            nx1=float(w[3]),
                            ny1=float(w[4]),
                            block_no=int(w[5]),
                            line_no=int(w[6]),
                        )
                        for w in page
                    ]
                    for page in cached[1]
                ]
                added_ids = list(task["addedTermIds"])
                removed_ids = list(task["removedTermIds"])
                target_ids = list(dict.fromkeys(added_ids + removed_ids))
                # Rescan from word cache using scoped active terms so shadowing/unshadowing stays 100% consistent with full index
                scoped_terms = term_store.list_scoped_matcher_terms(paper_id)
                new_occurrences, top_term_ids = (
                    term_matcher.match_pdf_pages(
                        pages_words, scoped_terms, paper.get("termContexts")
                    )
                    if scoped_terms
                    else ([], [])
                )
                db.replace_paper_occurrences(paper_id, new_occurrences)
                db.clear_paper_reindex_task(paper_id)
                db.mark_paper_indexed(
                    paper_id,
                    page_count=max(1, len(pages_words)),
                    file_hash=paper.get("fileHash") or "",
                    full_text_clean=paper.get("fullTextClean") or "",
                    sections=paper.get("sections") or [],
                    key_term_ids=top_term_ids,
                )
                return db.get_paper_internal(paper_id), True

        parsed = pdf_parser.parse_pdf_file(pdf_path, fallback_title=paper["title"])
        all_terms = term_store.list_scoped_matcher_terms(paper_id)
        occurrences, top_term_ids = term_matcher.match_pdf_pages(
            parsed.pages_words, all_terms, paper.get("termContexts")
        )
        db.save_paper_word_cache(paper_id, parsed.file_hash, parsed.pages_words)
        db.replace_paper_occurrences(paper_id, occurrences)
        db.clear_paper_reindex_task(paper_id)
        updated = db.mark_paper_indexed(
            paper_id,
            page_count=max(1, parsed.page_count),
            file_hash=parsed.file_hash,
            full_text_clean=parsed.full_text_clean,
            sections=parsed.sections,
            key_term_ids=top_term_ids,
        )
        return updated or db.get_paper_internal(paper_id), True


# ---------- Helpers ----------

def _sse_event(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _build_local_bibtex(paper_id: str, title: str, authors: list[str], year: int) -> str:
    key = re.sub(r"[^a-zA-Z0-9_]", "_", paper_id)
    author_str = " and ".join(authors) if authors else "Unknown"
    return (
        f"@misc{{{key},\n"
        f"  title = {{{title}}},\n"
        f"  author = {{{author_str}}},\n"
        f"  year = {{{year}}}\n"
        f"}}"
    )


def _index_pdf_into_db(
    *,
    paper_id: str,
    pdf_path: Path,
    local_file_name: str,
    collection_id: str,
    meta_override: dict[str, Any] | None = None,
    parsed_cache: pdf_parser.ParsedPdf | None = None,
    auto_index: bool = True,
) -> dict[str, Any]:
    parsed = parsed_cache or pdf_parser.parse_pdf_file(
        pdf_path, fallback_title=Path(local_file_name).stem
    )
    meta = meta_override or {}
    title = meta.get("title") or parsed.title
    short_title = meta.get("shortTitle") or (title[:68] + ("…" if len(title) > 68 else ""))
    authors = meta.get("authors") or parsed.authors
    year = int(meta.get("year") or datetime.now().year)
    venue = meta.get("venue") or "Local PDF"
    arxiv_id = meta.get("arxivId")
    doi = meta.get("doi")
    abstract_text = str(meta.get("abstractText") or "")
    bibtex = meta.get("bibtex") or _build_local_bibtex(paper_id, title, authors, year)
    tags = meta.get("tags") or ["本地PDF"]
    target_cids = (
        [collection_id]
        if collection_id and collection_id not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-trash")
        else []
    )

    if auto_index:
        all_terms = term_store.list_scoped_matcher_terms(None)
        occurrences, top_term_ids = term_matcher.match_pdf_pages(parsed.pages_words, all_terms)
        stored_text = parsed.full_text_clean
        stored_sections = parsed.sections
    else:
        occurrences, top_term_ids = [], []
        stored_text = ""
        stored_sections = []

    paper = db.create_paper_record(
        paper_id=paper_id,
        title=title,
        short_title=short_title,
        authors=authors,
        year=year,
        venue=venue,
        arxiv_id=arxiv_id,
        doi=doi,
        bibtex=bibtex,
        collection_ids=target_cids,
        tags=tags,
        page_count=max(1, parsed.page_count),
        file_path=str(pdf_path),
        local_file_name=local_file_name,
        file_hash=parsed.file_hash,
        full_text_clean=stored_text,
        sections=stored_sections,
        key_term_ids=top_term_ids,
        abstract_text=abstract_text,
        terms_indexed=auto_index,
    )
    db.replace_paper_occurrences(paper_id, occurrences)
    if auto_index:
        db.save_paper_word_cache(paper_id, parsed.file_hash, parsed.pages_words)
    return paper


async def _ingest_pdf_with_options(
    *,
    paper_id: str,
    pdf_path: Path,
    local_file_name: str,
    collection_id: str,
    meta_override: dict[str, Any] | None = None,
    auto_enrich: bool = True,
    on_duplicate: str = "keep",
    auto_classify: bool = False,
    classify_mode: str = "prefer_existing_or_create",
) -> dict[str, Any]:
    parsed = pdf_parser.parse_pdf_file(pdf_path, fallback_title=Path(local_file_name).stem)
    meta = dict(meta_override or {})

    if not meta_override and auto_enrich:
        enriched = await metadata_service.enrich_paper_metadata(
            filename=local_file_name,
            first_page_text=parsed.full_text_clean[:4500],
        )
        if enriched:
            meta.update(enriched)

    cand_title = meta.get("title") or parsed.title
    cand_arxiv = meta.get("arxivId")
    cand_doi = meta.get("doi")

    if on_duplicate in ("skip", "merge"):
        dup, reason = db.find_duplicate_paper(
            file_hash=parsed.file_hash,
            arxiv_id=cand_arxiv,
            doi=cand_doi,
            title=cand_title,
        )
        if dup:
            if pdf_path.exists():
                pdf_path.unlink(missing_ok=True)
            if on_duplicate == "merge":
                next_cids = list(dup.get("collectionIds") or [])
                if collection_id and collection_id not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-trash") and collection_id not in next_cids:
                    next_cids.append(collection_id)
                next_tags = list(dict.fromkeys(list(dup.get("tags") or []) + list(meta.get("tags") or [])))
                dup = db.update_paper(dup["id"], {"collectionIds": next_cids, "tags": next_tags}) or dup
                return {**dup, "duplicateMerged": True, "duplicateReason": reason}
            return {**dup, "duplicateSkipped": True, "duplicateReason": reason}

    ingest_cfg = db.get_ingest_config()
    auto_index = bool(ingest_cfg.get("autoIndexOnImport", True))
    auto_summary = bool(ingest_cfg.get("autoSummaryOnImport", False))

    paper = _index_pdf_into_db(
        paper_id=paper_id,
        pdf_path=pdf_path,
        local_file_name=local_file_name,
        collection_id=collection_id,
        meta_override=meta,
        parsed_cache=parsed,
        auto_index=auto_index,
    )
    if auto_classify:
        c_res = await classifier_service.auto_classify_single_paper(
            paper["id"], mode=classify_mode
        )
        if c_res.get("paper"):
            paper = c_res["paper"]
        paper["autoClassifyInfo"] = {
            "classified": c_res.get("classified", False),
            "folderPaths": c_res.get("folderPaths", []),
            "notice": c_res.get("notice"),
        }
    if auto_summary:
        index_queue.summary_queue.enqueue_many([paper["id"]])
    paper["autoSummaryQueued"] = auto_summary
    return paper



# ---------- Domain Routers (preserving exact route precedence) ----------
app.include_router(mindmap_router)

app.include_router(usage_routes.router)
app.include_router(system_routes.router)
app.include_router(papers_routes.router)
app.include_router(notes_routes.router)
app.include_router(terms_ai_routes.router)
app.include_router(zotero_classify_routes.router)
app.include_router(market_router)
app.include_router(term_packs_legacy_routes.router)
app.include_router(reader_routes.router)
app.include_router(matrices_routes.router)

# ---------- Bundled Frontend Static Hosting (Desktop Mode) ----------

if STATIC_DIR.is_dir() and (STATIC_DIR / "index.html").is_file():
    _assets_dir = STATIC_DIR / "assets"
    if _assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(_assets_dir)), name="assets")
    _pdfjs_dir = STATIC_DIR / "pdfjs"
    if _pdfjs_dir.is_dir():
        app.mount("/pdfjs", StaticFiles(directory=str(_pdfjs_dir)), name="pdfjs")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="API endpoint not found")
        if full_path:
            candidate = (STATIC_DIR / full_path).resolve()
            try:
                is_inside = candidate.is_relative_to(STATIC_DIR.resolve())
            except OSError:
                is_inside = False
            if is_inside and candidate.is_file():
                return FileResponse(candidate)
        return FileResponse(STATIC_DIR / "index.html", media_type="text/html")
