from __future__ import annotations

import asyncio
import hashlib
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

from . import builtin_packs, db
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
    try:
        llm_router._resolve_route("summary")
    except Exception:
        return
    try:
        asyncio.run(llm_router.generate_structured_summary(paper_id))
    except Exception as exc:
        print(f"[auto-summary] skipped/failed for {paper_id}: {exc}", flush=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init_db()
    index_queue.index_queue.start(_bg_index_worker)
    index_queue.summary_queue.start(_bg_summary_worker)
    if db.get_ingest_config().get("autoIndexOnImport", True):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    try:
        yield
    finally:
        index_queue.summary_queue.stop()
        index_queue.index_queue.stop()


app = FastAPI(title="PaperLens API", version=APP_VERSION, lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^https?://(127\.0\.0\.1|localhost)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    p = request.url.path
    if p.startswith("/api/settings") or p.startswith("/api/zotero") or p == "/api/bootstrap":
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.include_router(mindmap_router)


# ---------- Pydantic Request Models ----------

class CollectionCreateReq(BaseModel):
    name: str
    parentId: str | None = None


class CollectionPatchReq(BaseModel):
    name: str | None = None
    parentId: str | None = None
    sortOrder: int | None = None


class ArxivImportReq(BaseModel):
    arxivInput: str
    collectionId: str = ""
    autoClassify: bool = False
    classifyMode: str = "prefer_existing_or_create"
    onDuplicate: str = "keep"


class PaperPatchReq(BaseModel):
    readStatus: str | None = None
    collectionId: str | None = None
    collectionIds: list[str] | None = None
    collectionLocked: bool | None = None
    isPinned: bool | None = None
    deleteLocked: bool | None = None
    isKeyPaper: bool | None = None
    isToRead: bool | None = None
    lastReadPage: int | None = None
    title: str | None = None
    shortTitle: str | None = None
    venue: str | None = None
    year: int | None = None
    doi: str | None = None
    arxivId: str | None = None
    abstractText: str | None = None
    bibtex: str | None = None
    tags: list[str] | None = None
    authors: list[str] | None = None


class BatchPapersReq(BaseModel):
    paperIds: list[str] = []
    action: Literal[
        "move",
        "add_collections",
        "remove_collection",
        "add_tags",
        "set_status",
        "pin",
        "unpin",
        "lock_delete",
        "unlock_delete",
        "mark_key",
        "unmark_key",
        "mark_to_read",
        "unmark_to_read",
        "soft_delete",
        "restore",
        "hard_delete",
        "restore_snapshots",
    ]
    collectionIds: list[str] | None = None
    collectionId: str | None = None
    sourceCollectionId: str | None = None
    tags: list[str] | None = None
    readStatus: str | None = None
    snapshots: list[dict[str, Any]] | None = None


class ImportFolderReq(BaseModel):
    folderPath: str
    preserveStructure: bool = True
    parentCollectionId: str | None = None
    autoClassify: bool = False
    classifyMode: str = "prefer_existing_or_create"
    onDuplicate: str = "skip"


class MergePapersReq(BaseModel):
    keepPaperId: str
    dropPaperIds: list[str]


class RuleCreateReq(BaseModel):
    name: str
    pattern: str
    matchFields: list[str] = ["title", "abstract", "tags", "venue"]
    isRegex: bool = False
    collectionIds: list[str] = []
    addTags: list[str] = []
    priority: int = 100
    enabled: bool = True


class RulePatchReq(BaseModel):
    name: str | None = None
    pattern: str | None = None
    matchFields: list[str] | None = None
    isRegex: bool | None = None
    collectionIds: list[str] | None = None
    addTags: list[str] | None = None
    priority: int | None = None
    enabled: bool | None = None


class RuleTestReq(BaseModel):
    pattern: str
    matchFields: list[str] = ["title", "abstract", "tags", "venue"]
    isRegex: bool = False


class PageBookmarkUpsertReq(BaseModel):
    pageNum: int
    label: str = ""


class ClassifyPreviewReq(BaseModel):
    paperIds: list[str]
    mode: Literal["prefer_existing_or_create", "existing_only"] = "prefer_existing_or_create"
    useAi: bool = True
    includeTags: bool = True
    skipOrganized: bool = True


class ClassifyApplyReq(BaseModel):
    decisions: list[dict[str, Any]]
    approvedNewFolders: list[str] | None = None
    applyTags: bool = True
    preserveExistingFolders: bool = True


class SavedFilterCreateReq(BaseModel):
    name: str
    filter: dict[str, Any]


class TermCreateReq(BaseModel):
    termEn: str
    aliases: list[str] = []
    termZh: str
    briefDef: str
    detailDef: str = ""
    domain: str = "AI / LLM"
    origin: str = "l1"
    packId: str | None = None
    sourceName: str = ""
    sourceUrl: str = ""
    verified: bool = True
    isAiGenerated: bool = False
    ignored: bool = False


class TermPatchReq(BaseModel):
    termZh: str | None = None
    briefDef: str | None = None
    detailDef: str | None = None
    domain: str | None = None
    sourceName: str | None = None
    sourceUrl: str | None = None
    verified: bool | None = None
    ignored: bool | None = None


class TermImportReq(BaseModel):
    entries: list[dict[str, Any]]


class TermLookupReq(BaseModel):
    query: str
    paperId: str | None = None
    contextSnippet: str | None = None
    allowAi: bool = True


class TermPackPatchReq(BaseModel):
    enabled: bool | None = None
    boundCollectionIds: list[str] | None = None


class FolderPackPreviewReq(BaseModel):
    collectionId: str | None = None
    includeSubfolders: bool = True
    domainHint: str = "AI / LLM"
    maxTerms: int = 25
    useOnlineLookup: bool = True


class FolderAiDraftReq(BaseModel):
    items: list[dict[str, Any]]
    domainHint: str = "AI / LLM"


class RegistryCreateReq(BaseModel):
    name: str = ""
    url: str


class NetworkConfigPatchReq(BaseModel):
    mode: Literal["auto", "direct", "custom"] | None = None
    proxyUrl: str | None = None


class IngestConfigPatchReq(BaseModel):
    autoSummaryOnImport: bool | None = None
    autoIndexOnImport: bool | None = None


class TranslationTurn(BaseModel):
    question: str
    answer: str


class AiTextReq(BaseModel):
    translation: str | None = None
    history: list[TranslationTurn] = Field(default_factory=list)
    text: str
    paperId: str | None = None
    contextSnippet: str | None = None
    question: str | None = None
    source: str | None = None
    targetLang: str | None = None
    forceRefresh: bool = False
    pageNum: int | None = None
    anchor: dict[str, Any] | None = None


class TermFollowupReq(BaseModel):
    termEn: str
    termZh: str = ""
    paperId: str | None = None
    contextNote: str | None = None
    question: str | None = None
    history: list[dict[str, str]] = []
    pageNum: int | None = None
    anchor: dict[str, Any] | None = None


class FormulaSymbolsReq(BaseModel):
    # 设计文档契约：paperId + pageNum，以及 imageBase64 / latex / fallbackText 至少一项。
    # `text` 为旧版纯文本调用方保留（等价于 fallbackText）。
    paperId: str | None = None
    pageNum: int | None = None
    imageBase64: str | None = None
    latex: str | None = None
    fallbackText: str | None = None
    text: str | None = None
    contextSnippet: str | None = None


class VisionFormulaReq(BaseModel):
    imageBase64: str | None = None
    fallbackText: str | None = None
    paperId: str | None = None
    pageNum: int | None = None
    contextExcerpt: str | None = None


class FormulaNoteCreateReq(BaseModel):
    id: str | None = None
    sourceKey: str | None = None
    pageNum: int = 1
    imageDataUrl: str | None = None
    latex: str = ""
    explanation: str = ""
    modelUsed: str = ""
    anchor: dict[str, Any] | None = None
    symbols: list[Any] = []
    force: bool = False


class FormulaAnalyzeReq(BaseModel):
    imageBase64: str | None = None
    fallbackText: str | None = None
    paperId: str | None = None
    pageNum: int | None = None
    contextExcerpt: str | None = None


class NoteCreateReq(BaseModel):
    id: str | None = None
    kind: Literal["term", "translation"]
    sourceKey: str
    sourceLabel: str = ""
    anchor: dict[str, Any] | None = None
    question: str = ""
    content: str = ""
    symbols: list[Any] = []
    modelUsed: str = ""
    force: bool = False


class NoteUpdateReq(BaseModel):
    sourceKey: str | None = None
    sourceLabel: str | None = None
    anchor: dict[str, Any] | None = None
    question: str | None = None
    content: str | None = None
    symbols: list[Any] | None = None
    modelUsed: str | None = None
    expectedUpdatedAt: str | None = None
    force: bool = False


class NoteSyncReq(BaseModel):
    items: list[dict[str, Any]] = []
    force: bool = False


class NoteConflictResolveReq(BaseModel):
    resolution: Literal["keep_local", "accept_remote"] = "keep_local"


class AnnotationCreateReq(BaseModel):
    pageNum: int = 1
    color: Literal["amber", "sage", "rose"] = "amber"
    quote: str = ""
    note: str = ""
    rects: list[list[float]] = []


class HighlightReq(AnnotationCreateReq):
    color: Literal["amber", "sage", "rose", "none"]


class AnnotationPatchReq(BaseModel):
    color: Literal["amber", "sage", "rose"] | None = None
    note: str | None = None


class NotationCreateReq(BaseModel):
    symbol: str
    definition: str
    pageNum: int = 1
    sourceSentence: str = ""


class NotationPatchReq(BaseModel):
    symbol: str | None = None
    definition: str | None = None
    pageNum: int | None = None
    sourceSentence: str | None = None


class MatrixColumnReq(BaseModel):
    id: str | None = None
    key: str = ""
    label: str
    prompt: str = ""


class MatrixCreateReq(BaseModel):
    name: str = ""
    collectionId: str | None = None
    presetId: str = "general"
    columns: list[MatrixColumnReq] | None = None
    paperIds: list[str] = []


class MatrixPatchReq(BaseModel):
    name: str | None = None
    presetId: str | None = None
    columns: list[MatrixColumnReq] | None = None
    paperIds: list[str] | None = None


class MatrixCellPatchReq(BaseModel):
    paperId: str
    columnId: str
    value: str | None = None
    pageNum: int | None = None
    quote: str | None = None
    verified: bool | None = None


class MatrixExtractReq(BaseModel):
    mode: Literal["offline", "ai"] = "offline"
    paperIds: list[str] | None = None
    force: bool = False
    overwriteManual: bool = False
    language: str = "zh-CN"


class ProviderCustomHeaderReq(BaseModel):
    key: str = ""
    value: str = ""


class ProviderUpdateReq(BaseModel):
    id: str | None = None
    name: str
    type: str
    baseUrl: str
    apiKey: str = ""
    clearApiKey: bool = False
    supportsPrefixCache: bool = False
    models: list[str] = []
    # None = leave stored custom headers untouched; [] = clear all.
    customHeaders: list[ProviderCustomHeaderReq] | None = None
    status: str = "connected"


class RouteUpdateReq(BaseModel):
    providerId: str
    modelName: str
    temperature: float | None = None


class ProbeOllamaReq(BaseModel):
    baseUrl: str = "http://127.0.0.1:11434/v1"


class ProbeLocalReq(BaseModel):
    providerId: str | None = None
    baseUrl: str = "http://127.0.0.1:8080/v1"


class ProbeProviderReq(BaseModel):
    providerId: str | None = None
    baseUrl: str
    apiKey: str | None = None
    type: str | None = None
    persist: bool = True
    # Draft rows from the UI. None = probe with the saved headers of providerId.
    customHeaders: list[ProviderCustomHeaderReq] | None = None


class ZoteroConfigReq(BaseModel):
    dataDir: str | None = None
    userId: str | None = None
    apiKey: str | None = None
    clearApiKey: bool = False
    libraryType: str | None = None
    localApiPort: int | None = None
    autoSyncOnStartup: bool | None = None


class ZoteroSyncReq(BaseModel):
    mode: Literal["auto", "local", "local_api", "web"] = "auto"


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
                added_set = set(added_ids)
                added_terms = [
                    t
                    for t in db.list_terms()
                    if t["id"] in added_set and not t.get("ignored")
                ]
                new_occurrences, _ = (
                    term_matcher.match_pdf_pages(
                        pages_words, added_terms, paper.get("termContexts")
                    )
                    if added_terms
                    else ([], [])
                )
                db.patch_paper_occurrences_for_terms(
                    paper_id, target_ids, new_occurrences
                )
                return db.get_paper_internal(paper_id), True

        parsed = pdf_parser.parse_pdf_file(pdf_path, fallback_title=paper["title"])
        all_terms = db.list_terms()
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
        all_terms = db.list_terms()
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


# ---------- Endpoints ----------

@app.get("/api/health")
def health():
    return {"status": "ok", "app": "PaperLens"}


@app.get("/api/system/info")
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


@app.get("/api/system/index-status")
def system_index_status():
    return {
        **index_queue.index_queue.get_status(),
        "summaryQueue": index_queue.summary_queue.get_status(),
    }


@app.get("/api/system/backup")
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


@app.get("/api/bootstrap")
def bootstrap():
    return db.get_bootstrap_data()


@app.post("/api/collections")
def create_collection(req: CollectionCreateReq):
    name = req.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="文件夹名称不能为空")
    col_id = f"col-{uuid.uuid4().hex[:10]}"
    try:
        return db.create_collection(col_id, name, req.parentId)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.patch("/api/collections/{col_id}")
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


@app.delete("/api/collections/{col_id}")
def delete_collection(col_id: str):
    db.delete_collection(col_id)
    return {"ok": True, "bootstrap": db.get_bootstrap_data()}


# ---------- Papers Search, Batch, Deduplication & Import ----------

@app.get("/api/papers/search")
def search_papers(q: str = "", limit: int = 80):
    return {"hits": db.search_papers_fts(q, limit=min(200, max(1, limit)))}


@app.get("/api/papers/duplicates")
def list_duplicate_papers():
    return {"groups": db.find_duplicate_groups()}


@app.post("/api/papers/merge")
def merge_duplicate_papers(req: MergePapersReq):
    try:
        merged = db.merge_papers(req.keepPaperId, req.dropPaperIds)
        return {"paper": merged, "bootstrap": db.get_bootstrap_data()}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/papers/batch")
def batch_papers(req: BatchPapersReq):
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
    return {**res, "bootstrap": db.get_bootstrap_data()}


@app.post("/api/papers/trash/empty")
def clear_trash():
    purged = db.empty_trash()
    return {"purgedCount": purged, "bootstrap": db.get_bootstrap_data()}


@app.post("/api/papers/import-folder")
async def import_folder(req: ImportFolderReq):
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

            res = await _ingest_pdf_with_options(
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
        "bootstrap": db.get_bootstrap_data(),
    }


@app.post("/api/papers/upload")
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
        return await _ingest_pdf_with_options(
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


@app.post("/api/papers/arxiv")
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
        return await _ingest_pdf_with_options(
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


@app.get("/api/papers/{paper_id}")
def get_paper_detail(paper_id: str):
    paper = db.get_paper(paper_id, lightweight=False)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    return paper


@app.patch("/api/papers/{paper_id}")
def patch_paper(paper_id: str, req: PaperPatchReq):
    updated = db.update_paper(paper_id, req.model_dump(exclude_none=True))
    if not updated:
        raise HTTPException(status_code=404, detail="论文不存在")
    return updated


@app.delete("/api/papers/{paper_id}")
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


@app.post("/api/papers/{paper_id}/restore")
def restore_paper(paper_id: str):
    restored = db.restore_papers([paper_id])
    if not restored:
        raise HTTPException(status_code=404, detail="回收站中未找到该论文")
    return {"ok": True, "paper": db.get_paper(paper_id)}


@app.post("/api/papers/{paper_id}/enrich")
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


@app.get("/api/papers/{paper_id}/pdf")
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


@app.post("/api/papers/{paper_id}/attach-pdf")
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
        updated, _ = _ensure_paper_indexed(paper_id)
    else:
        updated = db.get_paper(paper_id)
    if ingest_cfg.get("autoSummaryOnImport", False):
        index_queue.summary_queue.enqueue_many([paper_id])
    result = updated or db.get_paper(paper_id)
    if isinstance(result, dict):
        result["autoSummaryQueued"] = bool(ingest_cfg.get("autoSummaryOnImport", False))
    return result


@app.get("/api/papers/{paper_id}/terms")
def get_paper_terms(paper_id: str, page: int | None = None):
    paper, just_indexed = _ensure_paper_indexed(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    res = db.get_paper_term_occurrences(paper_id, page_num=page)
    res["justIndexed"] = just_indexed
    res["pageCount"] = paper.get("pageCount")
    res["termsIndexed"] = paper.get("termsIndexed", True)
    return res


@app.get("/api/papers/{paper_id}/formulas")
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
    """把公式分析抽出的术语关联到论文已有的术语笔记 / 术语库。"""
    try:
        existing_notes = db.list_paper_notes(paper_id, kind="term")
    except Exception:
        existing_notes = []
    try:
        terms_by_id = {t["id"]: t for t in db.list_terms()}
    except Exception:
        terms_by_id = {}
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
        for tid, rec in terms_by_id.items():
            if (rec.get("termEn") or "").strip().lower() == nl or (rec.get("termZh") or "").strip() == name:
                item["termId"] = tid
                item["termEn"] = rec.get("termEn") or ""
                item["termZh"] = rec.get("termZh") or ""
                item["glossary"] = rec.get("briefDef") or ""
                break
        out.append(item)
    return out


@app.post("/api/papers/{paper_id}/formulas/analyze")
async def analyze_paper_formula(paper_id: str, req: FormulaAnalyzeReq):
    """公式/图表结构化分析（不落库；由前端确认后经 POST /formulas 保存，可带 sourceKey）。"""
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    if not req.imageBase64 and not (req.fallbackText or "").strip():
        raise HTTPException(status_code=400, detail="缺少框选图片或文字")
    try:
        _ensure_paper_indexed(paper_id)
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


@app.post("/api/papers/{paper_id}/formulas")
def create_paper_formula(paper_id: str, req: FormulaNoteCreateReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    payload = req.model_dump(exclude={"force"})
    try:
        return db.create_formula_note(paper_id, payload, force=req.force)
    except db.NoteConflictError as exc:
        return _note_conflict_response(exc)


@app.delete("/api/papers/{paper_id}/formulas/{note_id}")
def delete_paper_formula(paper_id: str, note_id: str):
    if not db.delete_formula_note(paper_id, note_id):
        raise HTTPException(status_code=404, detail="公式笔记不存在")
    return {"ok": True}


# ---- 通用学习笔记（term / translation）：增删改、历史、回收站与冲突 ----


@app.get("/api/papers/{paper_id}/notes")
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


@app.post("/api/papers/{paper_id}/notes")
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


@app.get("/api/papers/{paper_id}/notes/revisions")
def list_note_revisions_endpoint(paper_id: str, noteId: str | None = None, limit: int = 100):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_note_revisions(paper_id, noteId, limit)


@app.get("/api/papers/{paper_id}/notes/tombstones")
def list_note_tombstones_endpoint(paper_id: str):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_note_tombstones(paper_id)


@app.get("/api/papers/{paper_id}/notes/conflicts")
def list_note_conflicts_endpoint(paper_id: str, includeResolved: bool = False):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_note_conflicts(paper_id, include_resolved=includeResolved)


@app.post("/api/papers/{paper_id}/notes/conflicts/{conflict_id}/resolve")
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


@app.post("/api/papers/{paper_id}/notes/sync")
def sync_paper_notes_endpoint(paper_id: str, req: NoteSyncReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.sync_paper_notes(paper_id, req.items, force=req.force)


@app.get("/api/papers/{paper_id}/notes/{note_id}")
def get_paper_note_endpoint(paper_id: str, note_id: str):
    note = db.get_paper_note(paper_id, note_id)
    if note is None:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return note


@app.patch("/api/papers/{paper_id}/notes/{note_id}")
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


@app.delete("/api/papers/{paper_id}/notes/{note_id}")
def delete_paper_note_endpoint(paper_id: str, note_id: str):
    if not db.delete_paper_note(paper_id, note_id):
        raise HTTPException(status_code=404, detail="笔记不存在或不可删除")
    return {"ok": True, "noteId": note_id}


@app.post("/api/papers/{paper_id}/notes/{note_id}/restore")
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


@app.get("/api/papers/{paper_id}/bookmarks")
def list_paper_bookmarks(paper_id: str):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return db.list_page_bookmarks(paper_id)


@app.put("/api/papers/{paper_id}/bookmarks")
def upsert_paper_bookmark(paper_id: str, req: PageBookmarkUpsertReq):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    if req.pageNum < 1:
        raise HTTPException(status_code=400, detail="页码必须大于等于 1")
    return db.upsert_page_bookmark(paper_id, req.pageNum, req.label)


@app.delete("/api/papers/{paper_id}/bookmarks/{page_num}")
def remove_paper_bookmark(paper_id: str, page_num: int):
    if not db.get_paper(paper_id):
        raise HTTPException(status_code=404, detail="论文不存在")
    return {"ok": db.delete_page_bookmark(paper_id, page_num)}


@app.get("/api/terms")
def get_terms():
    return db.list_terms()


@app.post("/api/terms")
def create_term(req: TermCreateReq):
    saved = db.upsert_term(req.model_dump())
    if db.enqueue_incremental_reindex(added_term_ids=[saved["id"]]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return saved


@app.put("/api/terms/{term_id}")
def update_term(term_id: str, req: TermCreateReq):
    updated = db.update_term_by_id(term_id, req.model_dump())
    if not updated:
        raise HTTPException(status_code=404, detail="术语不存在")
    if db.enqueue_incremental_reindex(added_term_ids=[updated["id"]]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return updated


@app.patch("/api/terms/{term_id}")
def patch_term_endpoint(term_id: str, req: TermPatchReq):
    payload = req.model_dump(exclude_unset=True)
    updated = db.patch_term(term_id, payload)
    if not updated:
        raise HTTPException(status_code=404, detail="术语不存在")
    if payload.get("ignored") is False:
        if db.enqueue_incremental_reindex(added_term_ids=[term_id]):
            pending = db.list_unindexed_paper_ids(limit=2000)
            if pending:
                index_queue.index_queue.enqueue_many(pending)
    return updated


@app.delete("/api/terms/{term_id}/override")
def reset_term_override_endpoint(term_id: str):
    reset = db.reset_term_override(term_id)
    if not reset:
        raise HTTPException(status_code=404, detail="术语不存在")
    if db.enqueue_incremental_reindex(added_term_ids=[term_id]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return reset


@app.delete("/api/terms/{term_id}")
def remove_term(term_id: str):
    if not db.delete_term(term_id):
        raise HTTPException(status_code=404, detail="术语不存在")
    return {"ok": True}


@app.post("/api/terms/import")
def import_terms(req: TermImportReq):
    inserted = db.import_terms_bulk(req.entries)
    if inserted and db.enqueue_incremental_reindex(added_term_ids=[t["id"] for t in inserted]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return {"inserted": inserted, "count": len(inserted)}


@app.post("/api/terms/lookup")
async def lookup_term(req: TermLookupReq):
    query = req.query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="查询术语不能为空")

    if req.paperId:
        _ensure_paper_indexed(req.paperId)

    # 1. L1: Local SQLite glossary (polysemy-aware)
    senses = db.find_terms_by_text(query, paper_id=req.paperId)
    if senses:
        l1_hit = senses[0]
        ctx = None
        if req.paperId:
            paper = db.get_paper(req.paperId)
            if paper:
                ctx = (paper.get("termContexts") or {}).get(l1_hit["id"])
        return {"term": l1_hit, "senses": senses, "contextNote": ctx, "layer": "l1"}

    # 2. Built-in curated authoritative packs (ZERO AI)
    builtin_hit = builtin_packs.find_builtin_term(query)
    if builtin_hit:
        bterm, bpack = builtin_hit
        saved = db.upsert_term(
            {
                **bterm,
                "origin": "l1",
                "sourceName": bterm.get("sourceName") or bpack["name"],
                "verified": True,
                "isAiGenerated": False,
            }
        )
        return {"term": saved, "contextNote": None, "layer": "l1"}

    # 3. Online authoritative sources (Wikipedia EN/ZH + Wikidata + EBI OLS, ZERO AI)
    l2_hit = await term_pack_service.lookup_authoritative_term(query)
    if l2_hit:
        saved = db.upsert_term(l2_hit)
        return {"term": saved, "contextNote": None, "layer": "l2"}

    if not req.allowAi:
        raise HTTPException(status_code=404, detail="未在本地或权威开放词库中找到该术语")

    # 4. L3: Opt-in / fallback LLM contextual draft
    try:
        l3_res = await llm_router.lookup_term_l3(query, req.paperId, req.contextSnippet)
        return {**l3_res, "layer": "l3"}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"模型查询术语失败：{exc}") from exc


@app.post("/api/ai/summary/{paper_id}")
async def generate_summary(paper_id: str):
    _ensure_paper_indexed(paper_id)
    try:
        updated_paper = await llm_router.generate_structured_summary(paper_id)
        return updated_paper
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"生成中文导读失败：{exc}") from exc


def _save_term_note(req: TermFollowupReq, answer: str, meta: dict[str, Any]) -> dict[str, Any] | None:
    """把术语讲解 / 追问回答保存为 term 笔记（默认讲解与每个问题的回答各占一条来源）。"""
    if not req.paperId or not (answer or "").strip():
        return None
    en = (req.termEn or "").strip()
    zh = (req.termZh or "").strip()
    if not en and not zh:
        return None
    q = (req.question or "").strip()
    source_key = f"term:{(en or zh).lower()}"
    if q:
        source_key += ":q:" + hashlib.sha1(q.encode("utf-8")).hexdigest()[:10]
    label = " · ".join(p for p in (en, zh) if p)
    anchor: dict[str, Any] = {
        "termEn": en,
        "termZh": zh,
        "source": meta.get("source") or "term",
        "degraded": bool(meta.get("degraded")),
    }
    if isinstance(req.anchor, dict):
        anchor.update(req.anchor)
    if req.pageNum:
        anchor.setdefault("pageNum", req.pageNum)
    payload = {
        "kind": "term",
        "sourceKey": source_key,
        "sourceLabel": label,
        "anchor": anchor,
        "question": q,
        "content": answer.strip(),
        "modelUsed": str(meta.get("model") or ""),
        "symbols": [],
    }
    try:
        existing = db.list_paper_notes(req.paperId, kind="term", source_key=source_key)
        return db.create_paper_note(req.paperId, payload, force=bool(existing))
    except Exception:
        return None


@app.post("/api/ai/translate")
async def ai_translate(req: AiTextReq):
    if req.paperId:
        _ensure_paper_indexed(req.paperId)

    async def event_gen():
        try:
            async for ev in llm_router.stream_translate_events(
                req.text,
                req.paperId,
                target_lang=req.targetLang or "zh-CN",
                context_excerpt=req.contextSnippet,
                force_refresh=bool(req.forceRefresh),
            ):
                if ev.get("type") == "meta":
                    yield _sse_event({"meta": ev.get("meta") or {}})
                elif ev.get("type") == "delta":
                    yield _sse_event({"delta": ev["text"]})
            yield _sse_event({"done": True})
        except Exception as exc:
            yield _sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/api/ai/explain")
async def ai_explain(req: AiTextReq):
    if req.paperId and not (req.translation and req.question):
        _ensure_paper_indexed(req.paperId)

    async def event_gen():
        try:
            async for delta in llm_router.stream_explain(
                req.text,
                req.paperId,
                req.contextSnippet,
                question=req.question,
                source=req.source,
                translation=req.translation,
                history=[(t.question, t.answer) for t in req.history[-3:]],
            ):
                yield _sse_event({"delta": delta})
            yield _sse_event({"done": True})
        except Exception as exc:
            yield _sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/api/ai/formula-symbols")
async def ai_formula_symbols(req: FormulaSymbolsReq):
    """按需拆解 PDF 选区或框选截图中的非平凡符号含义（不落库，由前端确认后保存）。

    有截图走 vision_formula，纯文本走 explain；结构化解析失败时返回可读解释与空符号数组。
    """
    has_image = bool((req.imageBase64 or "").strip())
    has_latex = bool((req.latex or "").strip())
    has_text = bool((req.fallbackText or req.text or "").strip())
    if not (has_image or has_latex or has_text):
        raise HTTPException(
            status_code=422,
            detail="缺少待解释的内容：imageBase64、latex、fallbackText 至少提供一项",
        )
    if req.pageNum is not None and req.pageNum < 1:
        raise HTTPException(status_code=422, detail="pageNum 必须为正整数")
    try:
        return await llm_router.explain_formula_symbols(
            text=req.text,
            paper_id=req.paperId,
            page_num=req.pageNum,
            context_excerpt=req.contextSnippet,
            image_base64=req.imageBase64,
            latex=req.latex,
            fallback_text=req.fallbackText,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"符号解释失败：{exc}") from exc


@app.post("/api/ai/term-followup")
async def ai_term_followup(req: TermFollowupReq):
    if req.paperId:
        _ensure_paper_indexed(req.paperId)

    async def event_gen():
        meta: dict[str, Any] = {}
        parts: list[str] = []
        try:
            async for ev in llm_router.stream_term_followup_events(
                req.termEn,
                req.termZh,
                req.paperId,
                context_note=req.contextNote,
                question=req.question,
                history=req.history or None,
            ):
                if ev.get("type") == "meta":
                    meta = ev.get("meta") or {}
                    yield _sse_event({"meta": meta})
                elif ev.get("type") == "delta":
                    parts.append(ev["text"])
                    yield _sse_event({"delta": ev["text"]})
            full = "".join(parts).strip()
            if req.paperId and full:
                note = _save_term_note(req, full, meta)
                if note is not None:
                    yield _sse_event({"note": note})
            yield _sse_event({"done": True})
        except Exception as exc:
            yield _sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/api/ai/vision-formula")
async def ai_vision_formula(req: VisionFormulaReq):
    async def event_gen():
        try:
            async for delta in llm_router.stream_vision_formula(
                req.imageBase64, req.fallbackText, req.paperId, req.pageNum
            ):
                yield _sse_event({"delta": delta})
            yield _sse_event({"done": True})
        except Exception as exc:
            yield _sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.get("/api/settings/translation-cache")
def get_settings_translation_cache():
    """翻译缓存条数（只读）。"""
    return db.translation_cache_stats()


@app.delete("/api/settings/translation-cache")
def delete_settings_translation_cache():
    """清空翻译缓存（只删缓存，不删除翻译笔记）。"""
    return {"deleted": db.clear_translation_cache()}


@app.get("/api/translation-cache/stats")
def get_translation_cache_stats():
    """兼容旧路径：返回 {count}。"""
    return db.translation_cache_stats()


@app.delete("/api/translation-cache")
def delete_translation_cache():
    """兼容旧路径：返回 deleted（同时保留 removed 字段）。"""
    deleted = db.clear_translation_cache()
    return {"ok": True, "deleted": deleted, "removed": deleted}


@app.put("/api/settings/providers/{provider_id}")
def update_provider(provider_id: str, req: ProviderUpdateReq):
    payload = req.model_dump(exclude={"clearApiKey"})
    payload["id"] = provider_id
    try:
        saved = db.save_provider(payload, clear_api_key=req.clearApiKey)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return db.redact_provider(saved)


@app.post("/api/settings/providers")
def create_provider(req: ProviderUpdateReq):
    payload = req.model_dump(exclude={"clearApiKey"})
    payload["id"] = payload.get("id") or f"prov-{int(datetime.now().timestamp() * 1000)}"
    try:
        saved = db.save_provider(payload, clear_api_key=req.clearApiKey)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return db.redact_provider(saved)


@app.delete("/api/settings/providers/{provider_id}")
def delete_provider(provider_id: str):
    try:
        result = db.delete_provider(provider_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not result["deleted"]:
        raise HTTPException(status_code=404, detail="未找到对应的模型端点")
    return result


@app.put("/api/settings/routes/{task_key}")
def update_route(task_key: str, req: RouteUpdateReq):
    updated = db.update_task_route(task_key, req.providerId, req.modelName, req.temperature)
    if not updated:
        raise HTTPException(status_code=404, detail="未找到该环节路由配置")
    return updated


async def _probe_and_persist_local(
    base_url: str,
    *,
    provider_id: str | None = None,
    default_type: str = "local",
    label: str = "本地",
) -> dict[str, Any]:
    prov = db.get_provider(provider_id) if provider_id else None
    prov_type = str(prov["type"]) if prov else default_type
    api_key = str(prov.get("apiKey") or "") if prov else ""
    custom = dict(prov.get("customHeadersPlain") or {}) if prov else {}
    try:
        models = await llm_router.probe_local_models(
            base_url,
            api_key=api_key,
            prov_type=prov_type,
            custom_headers=custom,
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"未检测到本机 {label} 服务：{exc}") from exc

    saved_prov = None
    if prov:
        clean_url = base_url.strip().rstrip("/")
        if clean_url:
            prov["baseUrl"] = clean_url
        if models:
            prov["models"] = models
        prov["status"] = "local-ready"
        saved_prov = db.redact_provider(db.save_provider(prov))
    return {"models": models, "online": True, "provider": saved_prov}


@app.post("/api/settings/probe-ollama")
async def probe_ollama(req: ProbeOllamaReq):
    return await _probe_and_persist_local(
        req.baseUrl,
        provider_id="prov-ollama",
        default_type="ollama",
        label="Ollama",
    )


@app.post("/api/settings/probe-local")
async def probe_local(req: ProbeLocalReq):
    return await _probe_and_persist_local(
        req.baseUrl,
        provider_id=req.providerId,
        default_type="local",
        label="OpenAI / llama.cpp",
    )


def _resolve_probe_key(prov: dict[str, Any] | None, draft_key: str | None) -> tuple[str, bool]:
    """Return (plaintext_key, has_unsaved_draft). Ignores masked placeholders."""
    d = (draft_key or "").strip()
    if d and not secret_store.is_masked_placeholder(d):
        return d, True
    if prov:
        return secret_store.decrypt_secret(str(prov.get("apiKey") or "")), False
    return "", False


async def _probe_and_persist_provider(req: ProbeProviderReq) -> dict[str, Any]:
    prov = db.get_provider(req.providerId) if req.providerId else None
    prov_type = str(prov["type"]) if prov else (req.type or "cloud").strip().lower() or "cloud"
    key, has_draft = _resolve_probe_key(prov, req.apiKey)
    incoming_headers = (
        [h.model_dump() for h in req.customHeaders] if req.customHeaders is not None else None
    )
    existing_plain_headers = dict(prov.get("customHeadersPlain") or {}) if prov else {}
    try:
        if incoming_headers is None:
            probe_headers = dict(existing_plain_headers)
        else:
            probe_headers = custom_headers.resolve_plain_headers(
                existing_plain_headers, incoming_headers
            )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    secrets_to_redact = [s for s in [key, *probe_headers.values()] if s]
    try:
        models = await llm_router.probe_provider_models(
            req.baseUrl,
            api_key=key,
            prov_type=prov_type,
            custom_headers=probe_headers,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail=secret_store.redact_secret_text(str(exc), secrets_to_redact or None),
        ) from exc
    except Exception as exc:
        status_code = 503 if net_utils.is_transport_error(exc) else 502
        safe_msg = secret_store.redact_secret_text(str(exc), secrets_to_redact or None)
        raise HTTPException(status_code=status_code, detail=f"获取模型列表失败：{safe_msg}") from exc

    saved_prov = None
    if prov and req.persist:
        clean_url = req.baseUrl.strip().rstrip("/")
        if clean_url:
            prov["baseUrl"] = clean_url
        if models:
            prov["models"] = models
        if has_draft:
            prov["apiKey"] = key
        else:
            # Leave blank so db.save_provider preserves existing stored/encrypted apiKey intact
            prov["apiKey"] = ""
        if incoming_headers is not None:
            prov["customHeaders"] = incoming_headers
        if prov_type in db.LOCAL_PROVIDER_TYPES:
            prov["status"] = "local-ready"
        try:
            saved_prov = db.redact_provider(db.save_provider(prov))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"models": models, "online": True, "provider": saved_prov}


@app.post("/api/settings/probe-provider")
async def probe_provider(req: ProbeProviderReq):
    return await _probe_and_persist_provider(req)


# ---------- Zotero Hybrid Sync & Manual Note Pushback ----------

@app.get("/api/zotero/config")
async def get_zotero_config():
    cfg = db.get_zotero_config(include_secret=True)
    probe = await zotero_service.probe_zotero(cfg)
    return {"config": db.redact_zotero_config(cfg), "probe": probe}


@app.put("/api/zotero/config")
async def update_zotero_config(req: ZoteroConfigReq):
    patch = req.model_dump(exclude_none=True, exclude={"clearApiKey"})
    cfg = db.save_zotero_config(patch, clear_api_key=req.clearApiKey)
    probe = await zotero_service.probe_zotero(cfg)
    return {"config": db.redact_zotero_config(cfg), "probe": probe}


@app.post("/api/zotero/probe")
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


@app.post("/api/zotero/sync")
async def sync_zotero(req: ZoteroSyncReq | None = None):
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
        "bootstrap": db.get_bootstrap_data(),
    }


@app.post("/api/zotero/push-note/{paper_id}")
async def push_note_to_zotero(paper_id: str):
    paper = db.get_paper(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")

    cfg = db.get_zotero_config()
    all_terms = {t["id"]: t for t in db.list_terms()}
    key_terms = [
        all_terms[tid]
        for tid in (paper.get("summary") or {}).get("keyTermIds", [])
        if tid in all_terms
    ]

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

@app.get("/api/classify/rules")
def list_rules():
    return {"rules": db.list_classification_rules()}


@app.post("/api/classify/rules")
def create_rule(req: RuleCreateReq):
    if not req.pattern.strip():
        raise HTTPException(status_code=400, detail="规则匹配关键词不能为空")
    return db.create_classification_rule(req.model_dump())


@app.put("/api/classify/rules/{rule_id}")
def update_rule(rule_id: str, req: RulePatchReq):
    updated = db.update_classification_rule(rule_id, req.model_dump(exclude_none=True))
    if not updated:
        raise HTTPException(status_code=404, detail="规则不存在")
    return updated


@app.delete("/api/classify/rules/{rule_id}")
def remove_rule(rule_id: str):
    if not db.delete_classification_rule(rule_id):
        raise HTTPException(status_code=404, detail="规则不存在")
    return {"ok": True}


@app.post("/api/classify/rules/test")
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
    boot = db.get_bootstrap_data()
    for p in boot["papers"]:
        res = classifier_service.match_rules_for_paper(p, [pseudo_rule], {"__test__"})
        if res["collectionIds"]:
            matched_ids.append(p["id"])
    return {"matchedPaperIds": matched_ids, "count": len(matched_ids)}


@app.post("/api/classify/preview")
async def preview_classify(req: ClassifyPreviewReq):
    return await classifier_service.preview_classification(
        req.paperIds,
        mode=req.mode,
        use_ai=req.useAi,
        include_tags=req.includeTags,
        skip_already_organized=req.skipOrganized,
    )


@app.post("/api/classify/apply")
def apply_classify(req: ClassifyApplyReq):
    return classifier_service.apply_classification(
        req.decisions,
        approved_new_folders=req.approvedNewFolders,
        apply_tags=req.applyTags,
        preserve_existing_folders=req.preserveExistingFolders,
        lock_zotero=True,
    )


@app.get("/api/filters")
def get_saved_filters():
    return {"filters": db.list_saved_filters()}


@app.post("/api/filters")
def add_saved_filter(req: SavedFilterCreateReq):
    return db.create_saved_filter(req.name, req.filter)


@app.delete("/api/filters/{filter_id}")
def remove_saved_filter(filter_id: str):
    if not db.delete_saved_filter(filter_id):
        raise HTTPException(status_code=404, detail="筛选视图不存在")
    return {"ok": True}


# ---------- Term Pack Market (Phase 1 + 2 + 3) & Network Settings ----------

app.include_router(market_router)


@app.patch("/api/term-packs/{pack_id}")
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


@app.delete("/api/term-packs/{pack_id}")
def uninstall_term_pack_endpoint(pack_id: str):
    res = db.uninstall_term_pack(pack_id)
    if not res:
        raise HTTPException(status_code=404, detail="术语包不存在")
    pending_tp = db.list_unindexed_paper_ids(limit=200)
    if pending_tp:
        index_queue.index_queue.enqueue_many(pending_tp)
    return {**res, "bootstrap": db.get_bootstrap_data()}


@app.get("/api/term-packs/{pack_id}/export")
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


@app.post("/api/term-packs/preview-folder")
async def preview_folder_pack_endpoint(req: FolderPackPreviewReq):
    return await term_pack_service.preview_folder_pack(
        req.collectionId,
        include_subfolders=req.includeSubfolders,
        domain_hint=req.domainHint,
        max_terms=req.maxTerms,
        use_online_lookup=req.useOnlineLookup,
    )


@app.post("/api/term-packs/ai-draft")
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


@app.get("/api/term-packs/registries")
def list_registries_endpoint():
    return {"registries": db.list_term_registries()}


@app.post("/api/term-packs/registries")
async def add_registry_endpoint(req: RegistryCreateReq):
    try:
        safe_url = net_utils.validate_http_url(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    reg = db.create_term_registry(req.name, safe_url)
    refreshed = await term_pack_service.refresh_registry(reg)
    return {"registry": refreshed}


@app.delete("/api/term-packs/registries/{reg_id}")
def delete_registry_endpoint(reg_id: str):
    if not db.delete_term_registry(reg_id):
        raise HTTPException(status_code=404, detail="订阅源不存在")
    return {"ok": True}


@app.post("/api/term-packs/registries/{reg_id}/refresh")
async def refresh_registry_endpoint(reg_id: str):
    regs = [r for r in db.list_term_registries() if r["id"] == reg_id]
    if not regs:
        raise HTTPException(status_code=404, detail="订阅源不存在")
    refreshed = await term_pack_service.refresh_registry(regs[0])
    return {"registry": refreshed}


@app.get("/api/settings/network")
def get_network_settings_endpoint():
    cfg = db.get_network_config()
    eff, mode, detected = net_utils.resolve_effective_proxy()
    return {
        **cfg,
        "mode": mode,
        "effectiveProxy": eff,
        "detectedSystemProxy": detected,
    }


@app.put("/api/settings/network")
def save_network_settings_endpoint(req: NetworkConfigPatchReq):
    cfg = db.save_network_config(req.model_dump(exclude_unset=True))
    eff, mode, detected = net_utils.resolve_effective_proxy()
    return {
        **cfg,
        "mode": mode,
        "effectiveProxy": eff,
        "detectedSystemProxy": detected,
    }


@app.get("/api/settings/ingest-prefs")
def get_ingest_settings_endpoint():
    return db.get_ingest_config()


@app.put("/api/settings/ingest-prefs")
def save_ingest_settings_endpoint(req: IngestConfigPatchReq):
    return db.save_ingest_config(req.model_dump(exclude_unset=True))


# ---------- Reader Intelligence: TOC, Xrefs, Crop, Find, Annotations & Notations ----------


def _require_paper_and_pdf(paper_id: str, *, require_pdf: bool = True) -> tuple[dict[str, Any], Path | None]:
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    pdf_path = _resolve_local_pdf_path(paper)
    if require_pdf and not pdf_path:
        raise HTTPException(status_code=404, detail="未找到该论文的本地 PDF 文件")
    return paper, pdf_path


@app.get("/api/papers/{paper_id}/toc")
def get_paper_toc_endpoint(paper_id: str):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not pdf_path:
        return {"items": []}
    return {"items": reader_service.extract_pdf_toc(pdf_path)}


@app.get("/api/papers/{paper_id}/xrefs")
def get_paper_xrefs_endpoint(paper_id: str, page: int = 1):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not pdf_path:
        return {"items": []}
    lib_index = db.list_papers_match_index()
    items = reader_service.extract_page_xrefs(
        pdf_path, page, lib_index, current_paper_id=paper_id
    )
    return {"items": items}


@app.get("/api/papers/{paper_id}/crop")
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


@app.get("/api/papers/{paper_id}/find")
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


@app.get("/api/papers/{paper_id}/annotations")
def list_annotations_endpoint(paper_id: str):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    return {"items": db.list_paper_annotations(paper_id)}


@app.post("/api/papers/{paper_id}/annotations")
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


@app.put("/api/papers/{paper_id}/annotations/highlight")
def set_highlight_endpoint(paper_id: str, req: HighlightReq):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    result = db.create_paper_annotation(
        paper_id, page_num=req.pageNum, color=req.color,
        quote=req.quote, note=req.note, rects=req.rects,
    )
    return {"items": db.list_paper_annotations(paper_id), "id": result.get("id")}


@app.patch("/api/papers/{paper_id}/annotations/{ann_id}")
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


@app.delete("/api/papers/{paper_id}/annotations/{ann_id}")
def delete_annotation_endpoint(paper_id: str, ann_id: str):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    if not db.delete_paper_annotation(paper_id, ann_id):
        raise HTTPException(status_code=404, detail="高亮批注不存在")
    return {"ok": True}


@app.get("/api/papers/{paper_id}/export-annotated-pdf")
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


@app.get("/api/papers/{paper_id}/notations")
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


@app.post("/api/papers/{paper_id}/notations/refresh")
def refresh_notations_endpoint(paper_id: str):
    _paper, pdf_path = _require_paper_and_pdf(paper_id, require_pdf=False)
    if not pdf_path:
        return {"items": db.list_paper_notations(paper_id)}
    extracted = reader_service.extract_paper_notations(pdf_path)
    items = db.replace_auto_notations(paper_id, extracted)
    return {"items": items}


@app.post("/api/papers/{paper_id}/notations")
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


@app.patch("/api/papers/{paper_id}/notations/{not_id}")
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


@app.delete("/api/papers/{paper_id}/notations/{not_id}")
def delete_notation_endpoint(paper_id: str, not_id: str):
    _require_paper_and_pdf(paper_id, require_pdf=False)
    if not db.delete_paper_notation(paper_id, not_id):
        raise HTTPException(status_code=404, detail="符号条目不存在")
    return {"ok": True}


# ---------- Literature Comparison Matrices (#5) ----------


@app.get("/api/matrices/presets")
def list_matrix_presets_endpoint():
    return {"presets": matrix_service.MATRIX_PRESETS}


@app.get("/api/matrices")
def list_matrices_endpoint(collectionId: str | None = None):
    return {"items": db.list_matrices(collection_id=collectionId)}


@app.post("/api/matrices")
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


@app.get("/api/matrices/{matrix_id}")
def get_matrix_endpoint(matrix_id: str):
    mat = db.get_matrix(matrix_id)
    if not mat:
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    return mat


@app.patch("/api/matrices/{matrix_id}")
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


@app.delete("/api/matrices/{matrix_id}")
def delete_matrix_endpoint(matrix_id: str):
    if not db.delete_matrix(matrix_id):
        raise HTTPException(status_code=404, detail="对比矩阵不存在")
    return {"ok": True}


@app.patch("/api/matrices/{matrix_id}/cells")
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


@app.post("/api/matrices/{matrix_id}/extract")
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
        yield _sse_event({"type": "start", "totalPapers": total})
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
                yield _sse_event(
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
                yield _sse_event(
                    {
                        "type": "paper_error",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "error": "论文不存在",
                    }
                )
                continue
            pdf_path = _resolve_local_pdf_path(paper)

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
                yield _sse_event(
                    {
                        "type": "paper_done",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "cells": saved_cells,
                    }
                )
            except Exception as exc:
                yield _sse_event(
                    {
                        "type": "paper_error",
                        "paperId": pid,
                        "index": idx,
                        "total": total,
                        "error": secret_store.redact_secret_text(str(exc)),
                    }
                )

        yield _sse_event({"type": "done", "matrix": db.get_matrix(matrix_id)})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.get("/api/matrices/{matrix_id}/export")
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
