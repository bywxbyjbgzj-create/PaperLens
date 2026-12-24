"""Terminology CRUD/search, AI streaming tasks, translation cache, and provider probing."""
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


@router.get("/api/terms")
def get_terms():
    return db.list_terms()


@router.get("/api/terms/search")
def search_terms_endpoint(
    q: str = "",
    paperId: str | None = None,
    packId: str | None = None,
    category: str | None = None,
    domain: str | None = None,
    origin: str | None = None,
    status: str | None = None,
    locale: str | None = None,
    cursor: str | None = None,
    limit: int = 25,
):
    return term_store.search_terms(
        q=q,
        paper_id=paperId,
        pack_id=packId,
        category=category,
        domain=domain,
        origin=origin,
        status=status,
        locale=locale,
        cursor=cursor,
        limit=limit,
    )


@router.post("/api/terms/batch")
def batch_terms_endpoint(req: TermBatchReq):
    if len(req.ids) > 100:
        raise HTTPException(status_code=413, detail="单次批量查询最多 100 个词条 ID")
    return term_store.get_terms_batch(req.ids, paper_id=req.paperId)


@router.patch("/api/terms/{term_id}/learning")
def patch_term_learning_endpoint(term_id: str, req: TermLearningReq):
    res = term_store.set_term_learning_state(
        term_id,
        favorited=req.favorited,
        mastered=req.mastered,
    )
    if not res:
        raise HTTPException(status_code=404, detail="术语不存在")
    return res


@router.post("/api/terms")
def create_term(req: TermCreateReq):
    saved = db.upsert_term(req.model_dump())
    if db.enqueue_incremental_reindex(added_term_ids=[saved["id"]]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return saved


@router.put("/api/terms/{term_id}")
def update_term(term_id: str, req: TermCreateReq):
    updated = db.update_term_by_id(term_id, req.model_dump())
    if not updated:
        raise HTTPException(status_code=404, detail="术语不存在")
    if db.enqueue_incremental_reindex(added_term_ids=[updated["id"]]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return updated


@router.patch("/api/terms/{term_id}")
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


@router.delete("/api/terms/{term_id}/override")
def reset_term_override_endpoint(term_id: str):
    reset = db.reset_term_override(term_id)
    if not reset:
        raise HTTPException(status_code=404, detail="术语不存在")
    if db.enqueue_incremental_reindex(added_term_ids=[term_id]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return reset


@router.delete("/api/terms/{term_id}")
def remove_term(term_id: str):
    if not db.delete_term(term_id):
        raise HTTPException(status_code=404, detail="术语不存在")
    return {"ok": True}


@router.post("/api/terms/import")
def import_terms(req: TermImportReq):
    inserted = db.import_terms_bulk(req.entries)
    if inserted and db.enqueue_incremental_reindex(added_term_ids=[t["id"] for t in inserted]):
        pending = db.list_unindexed_paper_ids(limit=2000)
        if pending:
            index_queue.index_queue.enqueue_many(pending)
    return {"inserted": inserted, "count": len(inserted)}


@router.post("/api/terms/lookup")
async def lookup_term(req: TermLookupReq):
    query = req.query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="查询术语不能为空")

    if req.paperId:
        _main._ensure_paper_indexed(req.paperId)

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


@router.post("/api/ai/summary/{paper_id}")
async def generate_summary(paper_id: str):
    _main._ensure_paper_indexed(paper_id)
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


@router.post("/api/ai/translate")
async def ai_translate(req: AiTextReq):
    if req.paperId:
        _main._ensure_paper_indexed(req.paperId)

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
                    yield _main._sse_event({"meta": ev.get("meta") or {}})
                elif ev.get("type") == "delta":
                    yield _main._sse_event({"delta": ev["text"]})
            yield _main._sse_event({"done": True})
        except Exception as exc:
            yield _main._sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.post("/api/ai/explain")
async def ai_explain(req: AiTextReq):
    if req.paperId and not (req.translation and req.question):
        _main._ensure_paper_indexed(req.paperId)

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
                yield _main._sse_event({"delta": delta})
            yield _main._sse_event({"done": True})
        except Exception as exc:
            yield _main._sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.post("/api/ai/formula-symbols")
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


@router.post("/api/ai/term-followup")
async def ai_term_followup(req: TermFollowupReq):
    if req.paperId:
        _main._ensure_paper_indexed(req.paperId)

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
                    yield _main._sse_event({"meta": meta})
                elif ev.get("type") == "delta":
                    parts.append(ev["text"])
                    yield _main._sse_event({"delta": ev["text"]})
            full = "".join(parts).strip()
            if req.paperId and full:
                note = _save_term_note(req, full, meta)
                if note is not None:
                    yield _main._sse_event({"note": note})
            yield _main._sse_event({"done": True})
        except Exception as exc:
            yield _main._sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.post("/api/ai/vision-formula")
async def ai_vision_formula(req: VisionFormulaReq):
    async def event_gen():
        try:
            async for delta in llm_router.stream_vision_formula(
                req.imageBase64, req.fallbackText, req.paperId, req.pageNum
            ):
                yield _main._sse_event({"delta": delta})
            yield _main._sse_event({"done": True})
        except Exception as exc:
            yield _main._sse_event({"error": secret_store.redact_secret_text(str(exc))})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.get("/api/settings/translation-cache")
def get_settings_translation_cache():
    """翻译缓存条数（只读）。"""
    return db.translation_cache_stats()


@router.delete("/api/settings/translation-cache")
def delete_settings_translation_cache():
    """清空翻译缓存（只删缓存，不删除翻译笔记）。"""
    return {"deleted": db.clear_translation_cache()}


@router.get("/api/translation-cache/stats")
def get_translation_cache_stats():
    """兼容旧路径：返回 {count}。"""
    return db.translation_cache_stats()


@router.delete("/api/translation-cache")
def delete_translation_cache():
    """兼容旧路径：返回 deleted（同时保留 removed 字段）。"""
    deleted = db.clear_translation_cache()
    return {"ok": True, "deleted": deleted, "removed": deleted}


@router.put("/api/settings/providers/{provider_id}")
def update_provider(provider_id: str, req: ProviderUpdateReq):
    payload = req.model_dump(exclude={"clearApiKey"})
    payload["id"] = provider_id
    try:
        saved = db.save_provider(payload, clear_api_key=req.clearApiKey)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return db.redact_provider(saved)


@router.post("/api/settings/providers")
def create_provider(req: ProviderUpdateReq):
    payload = req.model_dump(exclude={"clearApiKey"})
    payload["id"] = payload.get("id") or f"prov-{int(datetime.now().timestamp() * 1000)}"
    try:
        saved = db.save_provider(payload, clear_api_key=req.clearApiKey)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return db.redact_provider(saved)


@router.delete("/api/settings/providers/{provider_id}")
def delete_provider(provider_id: str):
    try:
        result = db.delete_provider(provider_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not result["deleted"]:
        raise HTTPException(status_code=404, detail="未找到对应的模型端点")
    return result


@router.put("/api/settings/routes/{task_key}")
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


@router.post("/api/settings/probe-ollama")
async def probe_ollama(req: ProbeOllamaReq):
    return await _probe_and_persist_local(
        req.baseUrl,
        provider_id="prov-ollama",
        default_type="ollama",
        label="Ollama",
    )


@router.post("/api/settings/probe-local")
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


@router.post("/api/settings/probe-provider")
async def probe_provider(req: ProbeProviderReq):
    return await _probe_and_persist_provider(req)


