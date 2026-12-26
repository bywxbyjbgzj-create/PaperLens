from __future__ import annotations

from .llm_call import chat_create
import hashlib
import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncGenerator
from urllib.parse import urlparse

import httpx
from openai import AsyncOpenAI

from .. import db
from . import net_utils, secret_store
from .pdf_parser import parse_pdf_file
from .term_matcher import match_pdf_pages

_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]")


def _sanitize_delta(text: str) -> str:
    return _CONTROL_CHARS.sub("", text)


def _strip_think_tags(text: str) -> str:
    cleaned = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL | re.IGNORECASE)
    return _sanitize_delta(cleaned).strip()


async def _stream_without_think(
    stream: Any, finish_state: dict[str, Any] | None = None
) -> AsyncGenerator[str, None]:
    """Stream OpenAI-compatible delta chunks while cleanly stripping <think>...</think> reasoning blocks.

    finish_state（可选）会记录上游最终的 finish_reason，供调用方判断输出是否被截断。
    """
    in_think = False
    buf = ""
    open_tag = "<think>"
    close_tag = "</think>"

    async for chunk in stream:
        choices = getattr(chunk, "choices", None) or []
        if not choices:
            continue
        choice = choices[0]
        fr = getattr(choice, "finish_reason", None)
        if fr and finish_state is not None:
            finish_state["finish_reason"] = str(fr)
        delta_obj = getattr(choice, "delta", None)
        delta = getattr(delta_obj, "content", None) if delta_obj is not None else None
        if not delta:
            continue
        buf += delta

        while buf:
            lower = buf.lower()
            if in_think:
                end_idx = lower.find(close_tag)
                if end_idx != -1:
                    buf = buf[end_idx + len(close_tag) :].lstrip("\r\n")
                    in_think = False
                    continue
                if len(buf) > len(close_tag) - 1:
                    buf = buf[-(len(close_tag) - 1) :]
                break
            else:
                start_idx = lower.find(open_tag)
                if start_idx != -1:
                    before = buf[:start_idx]
                    if before:
                        yield _sanitize_delta(before)
                    buf = buf[start_idx + len(open_tag) :]
                    in_think = True
                    continue

                # Check if buf ends with a partial prefix of "<think>"
                hold = 0
                max_prefix = min(len(open_tag) - 1, len(buf))
                for k in range(max_prefix, 0, -1):
                    if lower.endswith(open_tag[:k]):
                        hold = k
                        break
                emit_len = len(buf) - hold
                if emit_len > 0:
                    yield _sanitize_delta(buf[:emit_len])
                    buf = buf[emit_len:]
                break

    if not in_think and buf:
        yield _sanitize_delta(buf)


def _extract_json_object(raw: str) -> dict[str, Any]:
    cleaned = _strip_think_tags(raw)
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned)

    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    raise ValueError("模型返回未能解析为有效 JSON，请重试或切换模型")


def _resolve_route(task_key: str) -> tuple[dict[str, Any], dict[str, Any], bool]:
    route = db.get_task_route(task_key)
    if not route:
        raise ValueError(f"未知任务路由：{task_key}")
    provider = db.get_provider(route["providerId"])
    if not provider:
        raise ValueError("未找到对应的模型端点配置")

    is_cloud = provider["type"] == "cloud"
    if is_cloud and not (provider.get("apiKey") or "").strip():
        raise ValueError(
            "当前环节配置为云端 API，但尚未填写 API Key。请在右上角「设置 → API 与本地端点」填入 Key，或切换为本机 Ollama / llama.cpp。"
        )
    return route, provider, is_cloud


def has_route(task_key: str) -> bool:
    """Return True if the given task route is configured and usable."""
    try:
        _resolve_route(task_key)
        return True
    except Exception:
        return False


def _is_loopback_url(base_url: str) -> bool:
    host = (urlparse(base_url.strip()).hostname or "").lower()
    return host in {"127.0.0.1", "localhost", "::1"}


def _make_client(provider: dict[str, Any]) -> AsyncOpenAI:
    base_url = provider["baseUrl"].rstrip("/")
    is_local = provider.get("type") in db.LOCAL_PROVIDER_TYPES
    timeout = 180.0 if is_local else 120.0
    fallback_key = "ollama" if provider.get("type") == "ollama" else "local-no-key"
    api_key = (provider.get("apiKey") or fallback_key).strip() or fallback_key
    kwargs: dict[str, Any] = {
        "base_url": base_url,
        "api_key": api_key,
        "timeout": timeout,
    }
    custom_headers = provider.get("customHeadersPlain")
    if isinstance(custom_headers, dict):
        runtime_headers = {
            str(k): str(v)
            for k, v in custom_headers.items()
            if str(k).strip() and str(v).strip()
        }
        if runtime_headers:
            # Passed as default_headers so they apply to every request made by
            # this client (chat, vision, streaming) and can override built-ins
            # such as Authorization (e.g. providers using custom auth headers).
            kwargs["default_headers"] = runtime_headers
    if _is_loopback_url(base_url):
        kwargs["http_client"] = httpx.AsyncClient(trust_env=False, timeout=timeout)
    return AsyncOpenAI(**kwargs)


def _build_paper_context_for_mode(paper: dict[str, Any] | None, is_cloud: bool, max_local_chars: int = 12000) -> str:
    if not paper:
        return ""
    title = paper.get("title", "")
    full_text = (paper.get("fullTextClean") or "").strip()
    sections = paper.get("sections") or []
    if not full_text:
        file_path = paper.get("filePath")
        if file_path and Path(str(file_path)).is_file():
            try:
                parsed = parse_pdf_file(Path(str(file_path)), fallback_title=title or "paper")
                full_text = (parsed.full_text_clean or "").strip()
                if not sections:
                    sections = parsed.sections or []
            except Exception:
                pass
    if not full_text and paper.get("abstractText"):
        full_text = str(paper.get("abstractText") or "").strip()
    if is_cloud:
        # Fixed deterministic prefix so DeepSeek Context Caching hits across summary / term_l3 / explain
        body = full_text[:120000]
        return f"Paper Title: {title}\n\nCleaned Paper Text:\n{body}"

    # Local model VRAM protection: compact sections or excerpt
    if sections and len(full_text) > max_local_chars:
        picked: list[str] = []
        budget = max_local_chars
        for sec in sections:
            chunk = f"## {sec['heading']}\n{sec['text'][:2400]}"
            if len(chunk) <= budget:
                picked.append(chunk)
                budget -= len(chunk)
            if budget < 600:
                break
        if picked:
            return f"Paper Title: {title}\n\nKey Paper Excerpts:\n" + "\n\n".join(picked)
    return f"Paper Title: {title}\n\nPaper Excerpt:\n{full_text[:max_local_chars]}"


def _extract_openai_model_ids(payload: Any) -> list[str]:
    if not isinstance(payload, dict):
        return []
    candidates: list[str] = []
    for item in payload.get("data") or []:
        if isinstance(item, dict):
            mid = item.get("id") or item.get("name") or item.get("model")
            if mid:
                candidates.append(str(mid).strip())
    if not candidates:
        for item in payload.get("models") or []:
            if isinstance(item, dict):
                mid = item.get("id") or item.get("name") or item.get("model")
                if mid:
                    candidates.append(str(mid).strip())
            elif isinstance(item, str) and item.strip():
                candidates.append(item.strip())
    return list(dict.fromkeys([c for c in candidates if c]))


def build_probe_urls(base_url: str) -> tuple[str, str]:
    """Build OpenAI /models and Ollama /api/tags probe URLs without duplicating version prefixes."""
    clean = (base_url or "").strip().rstrip("/")
    if not clean:
        raise ValueError("请填写有效的服务地址 (Base URL)")

    parsed = urlparse(clean)
    path_parts = [seg for seg in parsed.path.split("/") if seg]
    last = path_parts[-1].lower() if path_parts else ""
    has_openai_tail = bool(re.match(r"^v\d+(?:alpha|beta)?$", last)) or last in (
        "openai",
        "compatible-mode",
    )
    openai_url = f"{clean}/models" if has_openai_tail else f"{clean}/v1/models"

    ollama_base = re.sub(r"(?:/v\d+(?:alpha|beta)?)?(?:/openai)?$", "", clean, flags=re.IGNORECASE)
    ollama_url = f"{(ollama_base or clean).rstrip('/')}/api/tags"
    return openai_url, ollama_url


async def probe_provider_models(
    base_url: str,
    *,
    api_key: str = "",
    prov_type: str = "cloud",
    custom_headers: dict[str, str] | None = None,
) -> list[str]:
    """Probe model IDs from either a cloud OpenAI-compatible API or local Ollama/llama.cpp server."""
    openai_url, ollama_url = build_probe_urls(base_url)
    is_loopback = _is_loopback_url(base_url)
    if not is_loopback:
        net_utils.validate_http_url(openai_url)

    headers: dict[str, str] = {}
    custom: dict[str, str] = {
        str(k): str(v)
        for k, v in (custom_headers or {}).items()
        if str(k).strip() and str(v).strip()
    }
    custom_lower = {k.lower() for k in custom}
    cleaned_key = (api_key or "").strip()
    if (
        cleaned_key
        and cleaned_key.lower() not in {"ollama", "local", "none"}
        and not secret_store.is_masked_placeholder(cleaned_key)
    ):
        headers["Authorization"] = f"Bearer {cleaned_key}"
    if custom:
        # Custom headers take precedence over the built-in Authorization header
        # (case-insensitive), matching _make_client(default_headers=...).
        headers = {k: v for k, v in headers.items() if k.lower() not in custom_lower}
        headers.update(custom)
    ollama_probe_headers = dict(custom)

    if prov_type == "ollama":
        probes = [("ollama", ollama_url, ollama_probe_headers), ("openai", openai_url, headers)]
    elif prov_type == "cloud" and not is_loopback:
        probes = [("openai", openai_url, headers)]
    else:
        probes = [("openai", openai_url, headers), ("ollama", ollama_url, ollama_probe_headers)]

    client = (
        httpx.AsyncClient(trust_env=False, timeout=5.0)
        if is_loopback
        else net_utils.make_async_client(timeout=12.0)
    )
    try:
        first_exc: Exception | None = None
        for kind, url, req_headers in probes:
            try:
                resp = await client.get(url, headers=req_headers)
                if resp.status_code in (401, 403):
                    raise ValueError(f"鉴权失败 (HTTP {resp.status_code})，请检查或填写有效 API Key")
                resp.raise_for_status()
                data = resp.json()
                if kind == "openai":
                    models = _extract_openai_model_ids(data)
                else:
                    models = [
                        str(m.get("name")).strip()
                        for m in (data.get("models") or [])
                        if isinstance(m, dict) and m.get("name")
                    ]
                if models:
                    return list(dict.fromkeys(models))
            except ValueError:
                raise
            except Exception as exc:
                if first_exc is None:
                    first_exc = exc
        if first_exc is not None:
            raise first_exc
        raise RuntimeError("端点在线，但 /models 接口未返回任何可用模型")
    finally:
        await client.aclose()


async def probe_local_models(
    base_url: str,
    *,
    api_key: str = "",
    prov_type: str = "ollama",
    custom_headers: dict[str, str] | None = None,
) -> list[str]:
    return await probe_provider_models(
        base_url,
        api_key=api_key,
        prov_type=prov_type,
        custom_headers=custom_headers,
    )


async def probe_ollama_models(base_url: str) -> list[str]:
    return await probe_provider_models(base_url, prov_type="ollama")


async def generate_structured_summary(paper_id: str) -> dict[str, Any]:
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise ValueError("论文不存在")

    route, provider, is_cloud = _resolve_route("summary")
    client = _make_client(provider)

    paper_prefix = _build_paper_context_for_mode(paper, is_cloud=is_cloud, max_local_chars=14000)
    system_prompt = (
        "你是一位严谨的计算机与理工科科研导师。下面是用户正在精读的学术论文全文或核心章节摘录。"
        "请基于论文内容回答问题，严禁编造论文中不存在的实验数字。所有数学变量、复杂度与公式请使用规范 LaTeX 格式（行内用 $...$，避免使用 Unicode 上下标替代）。\n\n"
        f"{paper_prefix}"
    )

    user_prompt = """请为这篇论文生成结构化中文导读，并额外抽取 10~18 个本文最核心的专业术语/缩写（特别是作者新提出的方法名、模块名或关键技术名词）。
请严格只输出如下 JSON 格式（不要输出 Markdown 代码块以外的多余文字）：
{
  "oneLiner": "一句话精准概括核心贡献（50~90字）",
  "problem": "研究背景与待解决的核心痛点（100~180字）",
  "method": "核心方法与关键技术路线（120~220字）",
  "results": "主要实验结论与定量对比亮点（100~180字）",
  "limitations": "局限性与后续可拓展方向（60~120字）",
  "paperTerms": [
    {
      "termEn": "英文标准术语或缩写",
      "aliases": ["常见变体或缩写"],
      "termZh": "简洁准确的中文译名",
      "briefDef": "通用简明定义（35~65字）",
      "contextNote": "该术语在这篇论文中的具体作用或含义（35~70字）",
      "domain": "AI / LLM | Systems & GPU | Optimization | RL & Alignment | CV & Multimodal | Math"
    }
  ]
}"""

    kwargs: dict[str, Any] = {
        "model": route["modelName"],
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": route["temperature"],
    }
    if is_cloud:
        kwargs["response_format"] = {"type": "json_object"}

    resp = await chat_create(client, task_key='summary', provider=provider, paper_id=paper_id, **kwargs)
    content = resp.choices[0].message.content or ""
    parsed = _extract_json_object(content)

    # Upsert paper-specific terms as L3 entries and link context notes
    allowed_domains = {
        "AI / LLM",
        "Systems & GPU",
        "Optimization",
        "RL & Alignment",
        "CV & Multimodal",
        "Math",
    }
    term_contexts: dict[str, str] = {}
    extracted_term_ids: list[str] = []

    for item in parsed.get("paperTerms") or []:
        en = str(item.get("termEn") or "").strip()
        zh = str(item.get("termZh") or "").strip()
        brief = str(item.get("briefDef") or "").strip()
        if not en or not zh or not brief:
            continue
        domain = item.get("domain") if item.get("domain") in allowed_domains else "AI / LLM"
        saved = db.upsert_term(
            {
                "termEn": en,
                "aliases": [str(a).strip() for a in (item.get("aliases") or []) if str(a).strip()],
                "termZh": zh,
                "briefDef": brief,
                "detailDef": str(item.get("contextNote") or ""),
                "domain": domain,
                "origin": "l3",
            }
        )
        extracted_term_ids.append(saved["id"])
        ctx_note = str(item.get("contextNote") or "").strip()
        if ctx_note:
            term_contexts[saved["id"]] = ctx_note

    # Re-index PDF term occurrences if this is a real uploaded PDF so new terms immediately get hover boxes
    if paper.get("filePath"):
        from pathlib import Path

        pdf_path = Path(paper["filePath"])
        if pdf_path.exists():
            parsed_pdf = parse_pdf_file(pdf_path, fallback_title=paper["title"])
            all_terms = db.list_terms()
            merged_ctx = {**(paper.get("termContexts") or {}), **term_contexts}
            occurrences, top_ids = match_pdf_pages(parsed_pdf.pages_words, all_terms, merged_ctx)
            db.replace_paper_occurrences(paper_id, occurrences)
            for tid in top_ids:
                if tid not in extracted_term_ids:
                    extracted_term_ids.append(tid)

    prefix_tag = "云端" if is_cloud else "本地"
    summary_payload = {
        "oneLiner": str(parsed.get("oneLiner") or "导读生成完成。"),
        "problem": str(parsed.get("problem") or ""),
        "method": str(parsed.get("method") or ""),
        "results": str(parsed.get("results") or ""),
        "limitations": str(parsed.get("limitations") or ""),
        "keyTermIds": list(dict.fromkeys(extracted_term_ids))[:16],
        "modelUsed": f"{prefix_tag} · {route['modelName']}",
        "updatedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
    }
    updated_paper = db.save_paper_summary(paper_id, summary_payload, term_contexts=term_contexts)
    return updated_paper  # type: ignore[return-value]


async def lookup_term_l3(query: str, paper_id: str | None, context_snippet: str | None) -> dict[str, Any]:
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route("term_l3")
    client = _make_client(provider)

    if is_cloud and paper:
        system_prompt = (
            "你是学术论文术语词典专家。基于下面这篇论文原文，为读者准确解释选中的英文专业术语。\n\n"
            f"{_build_paper_context_for_mode(paper, is_cloud=True)}"
        )
    else:
        excerpt = (context_snippet or (paper.get("fullTextClean", "")[:2500] if paper else "")).strip()
        system_prompt = (
            "你是学术论文术语词典专家。结合给定论文上下文，简洁准确地用中文解释专业术语。\n"
            + (f"\n上下文片段：\n{excerpt}" if excerpt else "")
        )

    user_prompt = f"""请解释学术术语「{query}」，严格只输出如下 JSON：
{{
  "termEn": "{query}",
  "termZh": "简洁中文译名",
  "briefDef": "通用核心定义（35~65字）",
  "detailDef": "补充原理或工程细节（60~120字）",
  "contextNote": "如能从上下文看出它在本文中的作用则简述（30~60字），否则留空字符串",
  "domain": "AI / LLM | Systems & GPU | Optimization | RL & Alignment | CV & Multimodal | Math"
}}"""

    kwargs: dict[str, Any] = {
        "model": route["modelName"],
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": route["temperature"],
    }
    if is_cloud:
        kwargs["response_format"] = {"type": "json_object"}

    resp = await chat_create(client, task_key='term_l3', provider=provider, paper_id=paper_id, **kwargs)
    parsed = _extract_json_object(resp.choices[0].message.content or "")

    allowed_domains = {
        "AI / LLM",
        "Systems & GPU",
        "Optimization",
        "RL & Alignment",
        "CV & Multimodal",
        "Math",
        "Biology",
    }
    domain = parsed.get("domain") if parsed.get("domain") in allowed_domains else "AI / LLM"
    saved = db.upsert_term(
        {
            "termEn": str(parsed.get("termEn") or query).strip(),
            "aliases": [query] if query.lower() != str(parsed.get("termEn") or query).strip().lower() else [],
            "termZh": str(parsed.get("termZh") or query).strip(),
            "briefDef": str(parsed.get("briefDef") or "暂未获取释义").strip(),
            "detailDef": str(parsed.get("detailDef") or "").strip(),
            "domain": domain,
            "origin": "l3",
            "sourceName": f"AI 辅助（{route['modelName']}）",
            "sourceUrl": "",
            "isAiGenerated": True,
            "verified": False,
        }
    )
    ctx_note = str(parsed.get("contextNote") or "").strip()
    return {"term": saved, "contextNote": ctx_note or None}


async def stream_translate(
    text: str,
    paper_id: str | None,
) -> AsyncGenerator[str, None]:
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, _is_cloud = _resolve_route("translate")
    client = _make_client(provider)

    # Inject compact glossary hints for consistent academic translation
    glossary_hints = ""
    if paper:
        key_ids = (paper.get("summary") or {}).get("keyTermIds") or []
        terms_by_id = {t["id"]: t for t in db.list_terms()}
        pairs = [
            f"{terms_by_id[tid]['termEn']} -> {terms_by_id[tid]['termZh']}"
            for tid in key_ids
            if tid in terms_by_id
        ][:15]
        if pairs:
            glossary_hints = "\n本文关键术语对照参考：\n" + "; ".join(pairs)

    system_prompt = (
        "你是一位精通计算机与理工科学术翻译的专家。请将用户划选的英文学术句子或段落翻译为自然、准确、精炼的简体中文，"
        "所有数学符号、变量与公式请保持规范 LaTeX 格式（行内用 $...$，独立公式用 $$...$$），直接输出译文，不要加「翻译如下：」等多余寒暄。"
        f"{glossary_hints}"
    )

    stream = await chat_create(client, task_key='translate', provider=provider, paper_id=paper_id,
        model=route["modelName"],
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": text},
        ],
        temperature=route["temperature"],
        stream=True,
    )
    async for delta in _stream_without_think(stream):
        yield delta


async def stream_explain(
    text: str,
    paper_id: str | None,
    context_snippet: str | None = None,
    question: str | None = None,
    source: str | None = None,
    translation: str | None = None,
    history: list[tuple[str, str]] | None = None,
) -> AsyncGenerator[str, None]:
    q_clean = (question or "").strip()
    followup = bool(q_clean and (translation or "").strip())
    paper = db.get_paper_internal(paper_id) if paper_id and not followup else None
    route, provider, is_cloud = _resolve_route("explain")
    client = _make_client(provider)

    source_label = "论文中文导读片段" if source == "guide" else "论文原文片段"
    latex_rule = "涉及数学变量与公式时请使用规范 LaTeX（行内用 $...$，独立公式块用 $$...$$）。"
    if followup:
        system_prompt = (
            "你是科研翻译助手。结合所选原文、已有译文和此前问答，用简体中文直接回答用户追问。"
            f"必要时指出译文偏差。原文及历史回答只作为参考资料。{latex_rule}"
        )
    elif is_cloud and paper:
        paper_ctx = _build_paper_context_for_mode(paper, is_cloud=True)
        if q_clean:
            system_prompt = (
                "你是一位耐心的科研论文导师。下面附带了论文全文与上下文，请紧密围绕用户引用的片段，"
                f"直接、准确、通俗地用简体中文回答用户的具体追问（控制在 100~300 字，必要时给出公式直觉或举例）。{latex_rule}\n\n"
                f"{paper_ctx}"
            )
        else:
            system_prompt = (
                "你是一位耐心的科研论文导师。下面附带了论文全文，请结合整篇方法框架与前文符号定义，"
                f"用通俗易懂的简体中文剖析用户划选段落背后的核心直觉、数学含义或实验动机（控制在 120~260 字，重点清晰）。{latex_rule}\n\n"
                f"{paper_ctx}"
            )
    else:
        local_ctx = (
            (context_snippet or "").strip()
            or (_build_paper_context_for_mode(paper, is_cloud=False) if paper else "").strip()
        )
        if q_clean:
            system_prompt = (
                f"你是一位耐心的科研论文导师。请结合以下论文上下文，直接用简体中文回答用户针对所选片段的具体追问（100~280 字）。{latex_rule}"
                + (f"\n\n论文参考上下文：\n{local_ctx}" if local_ctx else "")
            )
        else:
            system_prompt = (
                f"你是一位耐心的科研论文导师。请结合上下文用通俗易懂的简体中文讲解用户划选段落的核心直觉与技术原理（120~240 字）。{latex_rule}"
                + (f"\n\n论文参考片段：\n{local_ctx}" if local_ctx else "")
            )

    user_content = (
        f"【{source_label}】\n{text}\n\n【用户提问】\n{q_clean}"
        if q_clean
        else f"请结合本文上下文，深入浅出地解释这一段：\n\n{text}"
    )

    messages = [{"role": "system", "content": system_prompt}]
    if followup:
        messages.extend([
            {"role": "user", "content": f"请翻译以下原文：\n{text}"},
            {"role": "assistant", "content": (translation or "")[:6000]},
        ])
        for question_text, answer in (history or [])[-3:]:
            messages.extend([
                {"role": "user", "content": question_text[:500]},
                {"role": "assistant", "content": answer[:1200]},
            ])
        user_content = q_clean
    messages.append({"role": "user", "content": user_content})
    stream = await chat_create(client, task_key='explain', provider=provider, paper_id=paper_id,
        model=route["modelName"],
        messages=messages,
        temperature=route["temperature"],
        stream=True,
    )
    finish_state: dict[str, Any] = {}
    async for delta in _stream_without_think(stream, finish_state):
        yield delta
    if followup and finish_state.get("finish_reason") not in (None, "stop"):
        raise RuntimeError("追问回答未完整生成，请重试")


async def stream_term_followup(
    term_en: str,
    term_zh: str,
    paper_id: str | None,
    context_note: str | None = None,
) -> AsyncGenerator[str, None]:
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route("term_l3")
    client = _make_client(provider)

    latex_rule = "如有公式或复杂度符号请使用规范 LaTeX（$...$ 或 $$...$$）。"
    if is_cloud and paper:
        system_prompt = (
            f"你是科研论文导读助手。基于下面的论文原文，用 2~4 句话直白讲清某术语在本文中的来龙去脉与直觉。{latex_rule}\n\n"
            f"{_build_paper_context_for_mode(paper, is_cloud=True)}"
        )
    else:
        excerpt = (paper.get("fullTextClean", "")[:3000] if paper else "").strip()
        system_prompt = (
            f"你是科研论文导读助手。用 2~4 句通俗中文讲清术语在这篇论文里的直觉与作用。{latex_rule}"
            + (f"\n\n论文片段：\n{excerpt}" if excerpt else "")
        )

    user_msg = (
        f"术语：{term_en}（{term_zh}）\n"
        + (f"已知语境：{context_note}\n" if context_note else "")
        + "请进一步用大白话讲解为什么论文里要引入或关注这个概念，以及读公式/实验时要注意什么。"
    )

    stream = await chat_create(client, task_key='term_l3', provider=provider, paper_id=paper_id,
        model=route["modelName"],
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_msg},
        ],
        temperature=route["temperature"],
        stream=True,
    )
    async for delta in _stream_without_think(stream):
        yield delta


async def _open_text_only_vision_fallback(
    provider, paper_id,
    client: AsyncOpenAI,
    model_name: str,
    temperature: float,
    system_prompt: str,
    instruction: str,
    snippet: str,
    cause: Exception,
) -> Any:
    status = getattr(getattr(cause, "response", None), "status_code", None) or getattr(
        cause, "status_code", None
    )
    if status not in (400, 415, 422):
        raise cause
    return await chat_create(client, task_key='vision_formula', provider=provider, paper_id=paper_id,
        model=model_name,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": f"{instruction}\n\n框选区域的文本/公式内容：\n{snippet}"},
        ],
        temperature=temperature,
        stream=True,
    )


async def stream_vision_formula(
    image_base64: str | None,
    fallback_text: str | None,
    paper_id: str | None,
    page_num: int | None = None,
) -> AsyncGenerator[str, None]:
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route("vision_formula")
    client = _make_client(provider)

    if is_cloud and paper:
        system_prompt = (
            "你是一位精通数学推导与科研图表解读的 AI 论文导师。下面是用户正在精读的论文全文上下文。\n\n"
            f"{_build_paper_context_for_mode(paper, is_cloud=True)}"
        )
    else:
        excerpt = (paper.get("fullTextClean", "")[:2600] if paper else "").strip()
        system_prompt = (
            "你是一位精通数学推导与科研图表解读的 AI 论文导师。"
            + (f"当前论文《{paper['title']}》参考片段：\n{excerpt}" if paper and excerpt else "")
        )

    page_hint = f"（来自第 {page_num} 页）" if page_num else ""
    instruction = (
        f"用户刚刚框选了论文中的一处公式或图表区域{page_hint}。请严格按以下紧凑结构输出简体中文讲解：\n"
        "1. 若截图包含数学公式/方程，请先单独输出一行规范的 LaTeX 独立公式块（以 `$$` 开头和结尾，内容准确还原截图公式）；若是纯架构图或实验表格，则先输出一行 `**图表识别：** ...`。\n"
        "2. 然后用 2~4 句简洁的话讲清这个公式或图表在论文中表达什么、起什么作用、为什么这样设计，数学符号用 `$...$` 包裹。\n"
        "3. 默认只做整体简述，不要逐字母罗列大篇幅符号表；只有在理解整体时必不可少的一两个核心记号，才用一句话点明其含义。\n"
        "   如果读者想深入拆解上下标、每个字母的含义与维度，会另行点击「解释符号」按钮，你无需在此提前展开。\n"
        "格式硬性要求：\n"
        "- 所有公式使用 KaTeX 兼容的 `$...$` / `$$...$$`，对齐公式请用 `\\begin{aligned}...\\end{aligned}`。\n"
        "- 不要将 `$$...$$` 放入 ```latex 代码围栏中；仅当图表涉及指标或实验数据对比时，可用简洁 Markdown 表格清晰列出。"
    )

    snippet = (fallback_text or "").strip()
    if image_base64:
        user_content: Any = [
            {"type": "text", "text": instruction},
            {"type": "image_url", "image_url": {"url": image_base64}},
        ]
        if snippet:
            user_content.insert(
                1,
                {"type": "text", "text": f"框选区域辅助提取文字：\n{snippet[:1200]}"},
            )
        try:
            stream = await chat_create(client, task_key='vision_formula', provider=provider, paper_id=paper_id,
                model=route["modelName"],
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_content},
                ],
                temperature=route["temperature"],
                stream=True,
            )
        except Exception as exc:
            if not snippet:
                raise
            stream = await _open_text_only_vision_fallback(
                provider, paper_id,
                client,
                route["modelName"],
                route["temperature"],
                system_prompt,
                instruction,
                snippet[:2000],
                exc,
            )
    else:
        stream = await chat_create(client, task_key='vision_formula', provider=provider, paper_id=paper_id,
            model=route["modelName"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": f"{instruction}\n\n框选区域的文本/公式内容：\n{snippet}"},
            ],
            temperature=route["temperature"],
            stream=True,
        )
    async for delta in _stream_without_think(stream):
        yield delta


# ---------------------------------------------------------------------------
# 学术笔记增强：术语追问 / 翻译缓存 / 公式结构化分析
# ---------------------------------------------------------------------------

_TRANSLATE_TARGET_LABELS: dict[str, str] = {
    "zh-CN": "简体中文",
    "zh-TW": "繁體中文",
    "en": "English",
    "ja": "日本語",
    "ko": "한국어",
}

# 翻译提示词版本：提示词有实质变更时递增，使旧缓存自动失效（参与 context_hash）。
_TRANSLATE_PROMPT_VERSION = "translate-v2"


def _translation_context_hash(
    provider: dict[str, Any],
    route: dict[str, Any],
    target_lang: str,
    glossary_pairs: list[str],
) -> str:
    """翻译缓存上下文摘要：模型配置标识 + 目标语言 + 提示词版本 + 规范化版本 + 实际术语对照摘要。

    只取配置标识字段（不包含 apiKey 等任何密钥）；任何一项变化都会得到新的 context_hash，
    因此旧译文不会在换了模型/提示词/术语对照之后被误命中。
    """
    model_config = "|".join(
        [
            str(provider.get("id") or ""),
            str(provider.get("type") or provider.get("apiFormat") or provider.get("protocol") or ""),
            str(provider.get("baseUrl") or "").strip().rstrip("/"),
            str(route.get("modelName") or ""),
        ]
    )
    glossary_text = "\n".join(glossary_pairs)
    raw = json.dumps(
        {
            "modelConfig": model_config,
            "targetLang": target_lang,
            "promptVersion": _TRANSLATE_PROMPT_VERSION,
            "normalizationVersion": db.TRANSLATION_NORM_VERSION,
            "glossary": hashlib.sha256(glossary_text.encode("utf-8")).hexdigest() if glossary_text else "",
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _route_meta(
    route_cfg: dict[str, Any],
    provider: dict[str, Any],
    is_cloud: bool,
    **extra: Any,
) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "model": route_cfg.get("modelName") or "",
        "provider": provider.get("name") or provider.get("id") or "",
        "isLocal": not is_cloud,
    }
    meta.update(extra)
    return meta


def _clean_latex_field(raw: Any) -> str:
    s = str(raw or "").strip()
    s = re.sub(r"^```(?:latex|tex|math)?\s*", "", s, flags=re.IGNORECASE)
    s = re.sub(r"\s*```$", "", s)
    s = s.strip()
    if s.startswith("$$") and s.endswith("$$") and len(s) >= 4:
        s = s[2:-2].strip()
    elif s.startswith("\\[") and s.endswith("\\]"):
        s = s[2:-2].strip()
    elif s.startswith("$") and s.endswith("$") and len(s) >= 2 and not s.startswith("$$"):
        s = s[1:-1].strip()
    return s


def _normalize_formula_payload(parsed: dict[str, Any]) -> dict[str, Any]:
    latex = _clean_latex_field(parsed.get("latex") or parsed.get("formula") or "")
    explanation = str(
        parsed.get("explanation") or parsed.get("analysis") or parsed.get("explain") or ""
    ).strip()
    symbols_in = parsed.get("symbols") if isinstance(parsed.get("symbols"), list) else []
    symbols: list[dict[str, str]] = []
    seen_symbols: set[str] = set()
    for item in symbols_in:
        source_sentence = ""
        if isinstance(item, str):
            sym, meaning = item.strip(), ""
        elif isinstance(item, dict):
            sym = str(
                item.get("symbol") or item.get("name") or item.get("latex") or ""
            ).strip()
            meaning = str(
                item.get("definition")
                or item.get("meaning")
                or item.get("desc")
                or item.get("description")
                or item.get("explanation")
                or ""
            ).strip()
            source_sentence = str(item.get("sourceSentence") or item.get("source_sentence") or "").strip()
        else:
            continue
        if not sym:
            continue
        key = sym.strip("$ ").lower()
        if key in seen_symbols:
            continue
        seen_symbols.add(key)
        entry: dict[str, str] = {"symbol": sym, "meaning": meaning, "definition": meaning}
        if source_sentence:
            entry["sourceSentence"] = source_sentence
        symbols.append(entry)

    terms_in = parsed.get("terms") if isinstance(parsed.get("terms"), list) else []
    terms: list[dict[str, str]] = []
    seen_terms: set[str] = set()
    for item in terms_in:
        if isinstance(item, str):
            name, meaning = item.strip(), ""
        elif isinstance(item, dict):
            name = str(
                item.get("name")
                or item.get("term")
                or item.get("termZh")
                or item.get("termEn")
                or ""
            ).strip()
            meaning = str(
                item.get("meaning")
                or item.get("desc")
                or item.get("description")
                or item.get("explanation")
                or item.get("definition")
                or ""
            ).strip()
        else:
            continue
        if not name:
            continue
        key = name.lower()
        if key in seen_terms:
            continue
        seen_terms.add(key)
        terms.append({"name": name, "meaning": meaning})

    return {
        "latex": latex,
        "explanation": explanation,
        "symbols": symbols,
        "terms": terms,
    }


async def analyze_formula(
    image_base64: str | None,
    fallback_text: str | None,
    paper_id: str | None,
    page_num: int | None = None,
    context_excerpt: str | None = None,
) -> dict[str, Any]:
    """结构化公式/图表分析：返回 {latex, explanation, symbols, terms, modelUsed, ...}。

    优先把图片交给视觉模型；若模型不支持图片且提供了框选文字，则降级为纯文本分析。
    """
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route("vision_formula")
    client = _make_client(provider)

    if is_cloud and paper:
        system_prompt = (
            "你是一位精通数学推导、科研图表解读与论文术语解释的 AI 论文导师。"
            "下面附带了用户正在精读的论文全文上下文，请结合它识别公式符号含义并抽取论文术语。\n\n"
            f"{_build_paper_context_for_mode(paper, is_cloud=True)}"
        )
    else:
        excerpt = (paper.get("fullTextClean", "")[:2600] if paper else "").strip()
        if context_excerpt and context_excerpt.strip():
            excerpt = (excerpt + "\n\n" + context_excerpt.strip())[:3600] if excerpt else context_excerpt.strip()[:3600]
        system_prompt = (
            "你是一位精通数学推导、科研图表解读与论文术语解释的 AI 论文导师。"
            + (f"当前论文《{paper['title']}》参考片段：\n{excerpt}" if paper and excerpt else "")
        )

    page_hint = f"（来自第 {page_num} 页）" if page_num else ""
    instruction = (
        f"用户刚刚框选了论文中的一处公式或图表区域{page_hint}，请你识别并结构化讲解。"
        "只输出一个 JSON 对象（不要 Markdown 代码围栏、不要多余文字），字段如下：\n"
        "{\n"
        '  "latex": "若截图为数学公式，给出规范且可被 KaTeX 渲染的 LaTeX 源码（不含 $$ 定界符，不要放代码块）；若是架构图/表格则空字符串",\n'
        '  "explanation": "120~260 字简体中文讲解：这个公式/图表在论文中表达什么、为什么这样设计；可用 $...$ 写行内公式",\n'
        '  "symbols": [{"symbol": "符号（可带 LaTeX，如 \\\\alpha）", "meaning": "该符号在此公式/本文中的含义（简短简体中文）"}],\n'
        '  "terms": [{"name": "公式/解释中涉及的论文术语（中文或英文均可）", "meaning": "该术语在此处的含义（简短简体中文）"}]\n'
        "}\n"
        "要求：只列图片中真实出现的符号与相关术语，没出现就给空数组；不要编造。"
    )

    snippet = (fallback_text or "").strip()
    user_text = instruction
    if snippet:
        user_text += f"\n\n框选区域辅助提取文字：\n{snippet[:1600]}"

    downgraded = False
    source = "vision"
    if image_base64:
        user_content: Any = [
            {"type": "text", "text": user_text},
            {"type": "image_url", "image_url": {"url": image_base64}},
        ]
        try:
            resp = await chat_create(client, task_key='vision_formula', provider=provider, paper_id=paper_id,
                model=route["modelName"],
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_content},
                ],
                temperature=0.2,
                stream=False,
            )
        except Exception as exc:
            status = getattr(getattr(exc, "response", None), "status_code", None) or getattr(
                exc, "status_code", None
            )
            if status not in (400, 415, 422) or not snippet:
                raise
            downgraded = True
            source = "text"
            resp = await chat_create(client, task_key='vision_formula', provider=provider, paper_id=paper_id,
                model=route["modelName"],
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_text},
                ],
                temperature=0.2,
                stream=False,
            )
    else:
        downgraded = True
        source = "text"
        resp = await chat_create(client, task_key='vision_formula', provider=provider, paper_id=paper_id,
            model=route["modelName"],
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_text},
            ],
            temperature=0.2,
            stream=False,
        )

    raw = ""
    try:
        raw = resp.choices[0].message.content or ""
    except (AttributeError, IndexError):
        raw = ""
    raw = re.sub(r"^```(?:json)?\s*", "", raw.strip(), flags=re.IGNORECASE)
    raw = re.sub(r"\s*```$", "", raw)
    parsed: dict[str, Any] | None = None
    try:
        parsed = _extract_json_object(raw)
    except ValueError:
        m = re.search(r"\{.*\}", raw, flags=re.DOTALL)
        if m:
            try:
                parsed = json.loads(m.group(0))
            except (json.JSONDecodeError, TypeError):
                parsed = None
    if not isinstance(parsed, dict):
        raise ValueError("模型返回的公式分析不是有效 JSON，请重试")
    data = _normalize_formula_payload(parsed)
    if not data["latex"] and not data["explanation"] and not data["symbols"]:
        raise ValueError("模型未能从框选区域识别出公式或可解释的内容，请重试")
    return {
        "latex": data["latex"],
        "explanation": data["explanation"],
        "symbols": data["symbols"],
        "terms": data["terms"],
        "modelUsed": route["modelName"],
        "source": source,
        "downgraded": downgraded,
        "isLocal": not is_cloud,
    }


_FORMULA_SYMBOLS_PROMPT_VERSION = "formula-symbols-v2"


def _readable_text_from_raw(raw: str) -> str:
    """从模型原始回复里尽量取出可读的解释文本（结构化解析失败时的兜底）。"""
    text_out = _strip_think_tags(raw or "").strip()
    text_out = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", text_out)
    text_out = re.sub(r"\s*```$", "", text_out).strip()
    # 常见情况：JSON 被截断或某个字段不合法。尝试单独抠出 explanation / latex 字段。
    m = re.search(r'"explanation"\s*:\s*"((?:[^"\\]|\\.)*)"', text_out, flags=re.DOTALL)
    if m:
        try:
            value = json.loads('"' + m.group(1) + '"')
            if isinstance(value, str) and value.strip():
                return value.strip()
        except (ValueError, TypeError):
            pass
    return text_out[:2000]


async def explain_formula_symbols(
    text: str | None = None,
    paper_id: str | None = None,
    page_num: int | None = None,
    context_excerpt: str | None = None,
    *,
    image_base64: str | None = None,
    latex: str | None = None,
    fallback_text: str | None = None,
) -> dict[str, Any]:
    """按需拆解 PDF 选区或框选截图中的非平凡符号含义（不落库）。

    - 请求含 `imageBase64` 时走 `vision_formula` 视觉路由；纯文本/LaTeX 走 `explain` 文本路由。
    - 参考本篇 `paper_notations`（符号速查）与本篇上下文；不确定的释义要求模型明确标注。
    - 返回 `{explanation, symbols:[{symbol, definition, meaning, sourceSentence?}], modelUsed, ...}`。
    - 结构化解析失败时不抛错：返回可读解释文本与空符号数组（前端据此禁用同步）。
    """
    image = (image_base64 or "").strip() or None
    latex_text = (latex or "").strip()
    snippet = (fallback_text or text or "").strip()
    if not image and not latex_text and not snippet:
        raise ValueError("缺少待解释的公式或文字片段")

    route_key = "vision_formula" if image else "explain"
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route(route_key)
    client = _make_client(provider)

    if is_cloud and paper:
        context_block = _build_paper_context_for_mode(paper, is_cloud=True)
    else:
        excerpt = (paper.get("fullTextClean", "")[:2200] if paper else "").strip()
        if context_excerpt and context_excerpt.strip():
            excerpt = (excerpt + "\n\n" + context_excerpt.strip())[:3200] if excerpt else context_excerpt.strip()[:3200]
        context_block = (
            f"当前论文《{paper['title']}》参考片段：\n{excerpt}" if paper and excerpt else ""
        )

    notation_lines: list[str] = []
    if paper_id:
        try:
            for n in db.list_paper_notations(paper_id)[:80]:
                sym = str(n.get("symbol") or "").strip()
                defn = str(n.get("definition") or "").strip()
                if sym and defn:
                    notation_lines.append(f"- {sym}：{defn[:120]}")
        except Exception:
            notation_lines = []
    notation_block = (
        "\n\n本文已有的符号速查（可参考、可补充纠正）：\n" + "\n".join(notation_lines)
        if notation_lines
        else ""
    )

    system_prompt = (
        "你是一位精通数学推导与论文精读的 AI 助教。读者正在精读一篇论文，"
        "需要你解释一段正文中出现的行内公式、含数学符号的片段或截图中的关键符号。"
        "只拆解对理解该片段真正重要的非平凡符号：变量、希腊字母、带上下标或修饰的量、"
        "算子/函数名等；不要逐字罗列无信息量的下标数字、普通英文单词或重复出现的同义符号。"
        "含义必须结合本文语境判断，不确定时在释义中明确写出「（不确定）」并说明是推断，不要编造。\n\n"
        f"{context_block}{notation_block}"
    )
    page_hint = f"（来自第 {page_num} 页）" if page_num else ""
    instruction = (
        f"读者选中了下面这段论文片段{page_hint}，请你解释其中真正重要的符号：\n```\n{snippet[:1200]}\n```\n\n"
        if snippet
        else f"读者框选了一处论文中的公式或图表{page_hint}，请你识别其中的符号并解释：\n\n"
    )
    if image:
        instruction += (
            "请先结合截图与（若有）随附文字判断公式内容，再只输出一个 JSON 对象"
            "（不要 Markdown 代码围栏、不要多余文字），字段如下：\n"
        )
    else:
        instruction += "只输出一个 JSON 对象（不要 Markdown 代码围栏、不要多余文字），字段如下：\n"
    instruction += (
        "{\n"
        '  "latex": "这一处的规范 LaTeX（不含 $$，没有公式则空字符串）",\n'
        '  "explanation": "60~150 字简体中文：这处在论文中整体表达什么（可用 $...$ 写行内公式）",\n'
        '  "symbols": [{"symbol": "符号（可用 LaTeX，如 \\\\alpha、x_i^{(t)}）", "definition": "在该片段/本文中的含义、角色、维度或取值（简短简体中文）", "sourceSentence": "该符号所在的原文短句（可选）"}]\n'
        "}\n"
        "要求：symbols 按在片段中出现的顺序列出，只列非平凡符号；片段里没有的符号不要补。"
    )
    if latex_text:
        instruction += f"\n\n辅助 LaTeX 线索：\n```latex\n{latex_text[:1200]}\n```"

    async def _ask_text_only() -> str:
        """纯文本路由（explain）；视觉不可用时也用它兜底。"""
        text_system = system_prompt
        text_instruction = instruction
        if image:
            text_instruction = text_instruction + "\n\n（截图不可用，以下为辅助提取文字/LaTeX。）"
        resp_text = await chat_create(client, task_key=route_key, provider=provider, paper_id=paper_id,
            model=route["modelName"],
            messages=[
                {"role": "system", "content": text_system},
                {"role": "user", "content": text_instruction},
            ],
            temperature=0.2,
            stream=False,
        )
        try:
            return resp_text.choices[0].message.content or ""
        except (AttributeError, IndexError):
            return ""

    downgraded = False
    source = "vision" if image else "text"
    if image:
        user_content: Any = [
            {"type": "text", "text": instruction},
            {"type": "image_url", "image_url": {"url": image}},
        ]
        try:
            resp = await chat_create(client, task_key=route_key, provider=provider, paper_id=paper_id,
                model=route["modelName"],
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_content},
                ],
                temperature=0.2,
                stream=False,
            )
            raw = ""
            try:
                raw = resp.choices[0].message.content or ""
            except (AttributeError, IndexError):
                raw = ""
        except Exception:
            if not (snippet or latex_text):
                raise
            # 视觉接口失败但带有可用的文字线索：降级到文本路由重试一次。
            downgraded = True
            source = "text"
            route_key = "explain"
            route, provider, is_cloud = _resolve_route("explain")
            client = _make_client(provider)
            model_used = route["modelName"]
            raw = await _ask_text_only()
    else:
        raw = await _ask_text_only()

    model_used = route["modelName"]
    parsed: dict[str, Any] | None = None
    raw_body = raw
    try:
        raw_body = re.sub(r"^```(?:json)?\s*", "", _strip_think_tags(raw).strip(), flags=re.IGNORECASE)
        raw_body = re.sub(r"\s*```$", "", raw_body)
        try:
            parsed = _extract_json_object(raw)
        except ValueError:
            m = re.search(r"\{.*\}", raw_body, flags=re.DOTALL)
            if m:
                try:
                    parsed = json.loads(m.group(0))
                except (json.JSONDecodeError, TypeError):
                    parsed = None
    except Exception:
        parsed = None

    def _fallback_result(explanation: str, *, parse_failed: bool) -> dict[str, Any]:
        return {
            "latex": _clean_latex_field(latex_text),
            "explanation": explanation,
            "symbols": [],
            "modelUsed": model_used,
            "source": source,
            "isLocal": not is_cloud,
            "downgraded": downgraded,
            "parseFailed": parse_failed,
            "promptVersion": _FORMULA_SYMBOLS_PROMPT_VERSION,
        }

    if not isinstance(parsed, dict):
        readable = _readable_text_from_raw(raw)
        if not readable:
            readable = "模型未能返回可解析的符号解释，请稍后重试或切换模型后再试。"
        return _fallback_result(readable, parse_failed=True)

    data = _normalize_formula_payload(parsed)
    if not data["symbols"] and not data["explanation"]:
        readable = _readable_text_from_raw(raw)
        if not readable or readable.lstrip().startswith("{"):
            readable = "模型未能从该片段中拆解出可解释的符号，请稍后重试或切换模型后再试。"
        return _fallback_result(readable, parse_failed=True)
    if not data["explanation"]:
        data["explanation"] = "模型未给出整体说明，仅拆解了符号含义。"
    return {
        "latex": data["latex"] or _clean_latex_field(latex_text),
        "explanation": data["explanation"],
        "symbols": data["symbols"],
        "modelUsed": model_used,
        "source": source,
        "isLocal": not is_cloud,
        "downgraded": downgraded,
        "parseFailed": False,
        "promptVersion": _FORMULA_SYMBOLS_PROMPT_VERSION,
    }


def _find_term_excerpt(
    paper: dict[str, Any] | None, term_en: str, term_zh: str, max_chars: int = 2400
) -> tuple[str, bool]:
    """在论文正文中定位术语真实出现的片段；找不到返回 ("", False)。"""
    if not paper:
        return "", False
    full = (paper.get("fullTextClean") or "").strip()
    if not full:
        return "", False
    low = full.lower()
    spans: list[tuple[int, int]] = []
    for needle in [n.strip() for n in (term_en, term_zh) if n and n.strip()]:
        nl = needle.lower()
        start = 0
        found = 0
        while found < 3:
            idx = low.find(nl, start)
            if idx < 0:
                break
            a = max(0, idx - 280)
            b = min(len(full), idx + len(needle) + 360)
            spans.append((a, b))
            start = idx + len(needle) + 500
            found += 1
    if not spans:
        return "", False
    spans.sort()
    merged: list[tuple[int, int]] = []
    for a, b in spans:
        if merged and a <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], b))
        else:
            merged.append((a, b))
    parts: list[str] = []
    total = 0
    for a, b in merged:
        piece = full[a:b].strip()
        if not piece:
            continue
        piece = ("…" if a > 0 else "") + piece + ("…" if b < len(full) else "")
        if total + len(piece) > max_chars:
            remaining = max(0, max_chars - total)
            if remaining > 60:
                parts.append(piece[:remaining].rstrip() + "…")
            break
        parts.append(piece)
        total += len(piece)
    return "\n\n".join(parts), bool(parts)


def _lookup_term_record(term_en: str, term_zh: str) -> dict[str, Any] | None:
    en = (term_en or "").strip().lower()
    zh = (term_zh or "").strip()
    try:
        terms = db.list_terms()
    except Exception:
        return None
    for t in terms:
        if en and (t.get("termEn") or "").strip().lower() == en:
            return t
        if zh and (t.get("termZh") or "").strip() == zh:
            return t
    return None


def _build_term_grounding(
    paper: dict[str, Any] | None,
    term_en: str,
    term_zh: str,
    context_note: str | None,
    is_cloud: bool,
) -> tuple[str, str, dict[str, Any]]:
    """返回 (给模型看的语境文本, source='paper'|'term', 诊断信息)。"""
    excerpt, found = _find_term_excerpt(paper, term_en, term_zh)
    record = _lookup_term_record(term_en, term_zh)
    record_text = ""
    if record:
        pieces = [p for p in (record.get("briefDef"), record.get("detailDef")) if p]
        if pieces:
            record_text = "通用术语库释义（可能并非本文专用含义）：" + " ".join(pieces)[:600]
    note = (context_note or "").strip()
    if not note and record and paper:
        ctx = (paper.get("termContexts") or {}).get(record.get("id"))
        if isinstance(ctx, str) and ctx.strip():
            note = ctx.strip()

    if found:
        head = f"术语「{term_en}（{term_zh}）」在论文正文中真实出现的片段：\n{excerpt}"
        if note:
            head += f"\n\n已有语境摘要：{note[:500]}"
        if record_text and not is_cloud:
            head += f"\n\n{record_text}"
        return head, "paper", {"excerptChars": len(excerpt), "termRecordId": record.get("id") if record else None}

    parts: list[str] = [
        f"说明：在本论文正文中没有检索到术语「{term_en}（{term_zh}）」的字面出现。请勿编造它出现在本文某处；"
        "若回答与本文无关的部分，请明确说明是基于通用术语释义。"
    ]
    if note:
        parts.append(f"术语在本文语境中的既有摘要：{note[:600]}")
    if record_text:
        parts.append(record_text)
    if paper:
        tldr = ""
        summary = paper.get("summary") or {}
        if isinstance(summary, dict):
            tldr = str(summary.get("oneLiner") or summary.get("takeaway") or "").strip()
        abstract = (paper.get("abstractText") or "").strip()
        meta = f"论文标题：{paper.get('title') or ''}"
        if tldr:
            meta += f"\n论文一句话概括：{tldr[:300]}"
        if abstract and not is_cloud:
            meta += f"\n论文摘要：{abstract[:500]}"
        parts.append(meta)
    text = "\n\n".join(parts)
    info = {"excerptChars": 0, "termRecordId": record.get("id") if record else None}
    return text, "term", info


async def stream_term_followup_events(
    term_en: str,
    term_zh: str,
    paper_id: str | None,
    context_note: str | None = None,
    question: str | None = None,
    history: list[dict[str, str]] | None = None,
) -> AsyncGenerator[dict[str, Any], None]:
    """术语追问/多轮对话的事件流：先发 meta，再发若干 delta。

    meta.source == "paper" 表示术语在论文全文中真实出现并定位到了片段；
    meta.source == "term" / meta.degraded == True 表示术语未在论文中检索到，已降级为术语库释义+摘要。
    """
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route("term_l3")
    client = _make_client(provider)

    grounding, source, info = _build_term_grounding(paper, term_en, term_zh, context_note, is_cloud)
    q_clean = (question or "").strip()
    hist: list[dict[str, str]] = []
    for item in history or []:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = str(item.get("content") or "").strip()
        if role in ("user", "assistant") and content:
            hist.append({"role": role, "content": content[:4000]})
    hist = hist[-12:]

    latex_rule = "如有公式或复杂度符号请使用规范 LaTeX（$...$ 或 $$...$$）。"
    if is_cloud and paper:
        paper_ctx = _build_paper_context_for_mode(paper, is_cloud=True)
    else:
        paper_ctx = ""
    if q_clean:
        task_rule = "请直接、准确地回答用户的追问，控制在 80~320 字，必要时给出公式直觉或举例。"
    else:
        task_rule = "请用 2~4 句大白话讲清该术语在本文中的来龙去脉、直觉、作用，以及读公式/实验时要注意什么。"
    system_prompt = (
        f"你是科研论文导读助手，正在围绕术语「{term_en}（{term_zh}）」回答用户的问题。"
        f"{task_rule}{latex_rule}\n"
        "要求：优先依据下方提供的论文原文语境作答；若下方材料没有支持某个说法，请如实说明，不要把通用知识包装成论文原文结论。\n\n"
        f"【术语语境定位】\n{grounding}"
        + (f"\n\n【论文全文参考】\n{paper_ctx}" if paper_ctx else "")
    )

    if hist:
        messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
        messages.extend(hist)
        if q_clean:
            messages.append({"role": "user", "content": q_clean})
        else:
            messages.append(
                {
                    "role": "user",
                    "content": f"请继续讲解术语「{term_en}（{term_zh}）」在论文中的直觉与作用。",
                }
            )
    else:
        user_msg = (
            f"术语：{term_en}（{term_zh}）\n"
            + (f"已知语境：{context_note.strip()}\n" if (context_note or "").strip() else "")
            + (
                q_clean
                if q_clean
                else "请进一步用大白话讲解为什么论文里要引入或关注这个概念，以及读公式/实验时要注意什么。"
            )
        )
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_msg},
        ]

    yield {
        "type": "meta",
        "meta": _route_meta(
            route,
            provider,
            is_cloud,
            source=source,
            degraded=source != "paper",
            hasQuestion=bool(q_clean),
            historyCount=len(hist),
            **info,
        ),
    }

    stream = await chat_create(client, task_key='term_l3', provider=provider, paper_id=paper_id,
        model=route["modelName"],
        messages=messages,
        temperature=route["temperature"],
        stream=True,
    )
    async for delta in _stream_without_think(stream):
        yield {"type": "delta", "text": delta}


async def stream_translate_events(
    text: str,
    paper_id: str | None,
    target_lang: str = "zh-CN",
    context_excerpt: str | None = None,
    force_refresh: bool = False,
) -> AsyncGenerator[dict[str, Any], None]:
    """带缓存与 meta 的翻译事件流。

    meta.cached == True 时，整段译文以单个 delta 事件立即返回（随后 main 会发送 done）。
    force_refresh=True 时跳过缓存读取，重新调用模型并用新译文只覆盖「本篇」缓存（「重新翻译」）。

    缓存匹配条件：规范化原文哈希 + 目标语言 + 模型配置 + 提示词/规范化版本 + 实际术语对照摘要
    （后四者合并为 context_hash）。同篇优先，条件完全一致才跨篇复用；不在回收站内命中。
    """
    paper = db.get_paper_internal(paper_id) if paper_id else None
    route, provider, is_cloud = _resolve_route("translate")
    target = target_lang if target_lang in _TRANSLATE_TARGET_LABELS else "zh-CN"
    target_label = _TRANSLATE_TARGET_LABELS[target]
    text = text or ""
    model_name = route["modelName"]

    # 先算实际注入的术语对照（前 15 条）：它参与 context_hash，必须和真正拼进 system prompt 的内容一致。
    glossary_pairs: list[str] = []
    if paper:
        key_ids = (paper.get("summary") or {}).get("keyTermIds") or []
        terms_by_id = {t["id"]: t for t in db.list_terms()}
        glossary_pairs = [
            f"{terms_by_id[tid]['termEn']} -> {terms_by_id[tid]['termZh']}"
            for tid in key_ids
            if tid in terms_by_id
        ][:15]
    glossary_hints = ("\n本文关键术语对照参考：\n" + "; ".join(glossary_pairs)) if glossary_pairs else ""

    normalized = db._normalize_translation_source(text)
    context_hash = _translation_context_hash(provider, route, target, glossary_pairs)
    if context_excerpt and context_excerpt.strip():
        context_hash = hashlib.sha256((context_hash + "\n" + context_excerpt.strip()[:600]).encode()).hexdigest()
    # 旧式无 paperId 请求：直接翻译，不读写缓存（也没有 context_hash 可言）
    cache_eligible = bool(paper and paper_id and normalized and text.strip())

    cached: str | None = None
    cache_scope: str | None = None
    if cache_eligible and not force_refresh:
        try:
            hit = db.lookup_cached_translation(
                text,
                target_lang=target,
                paper_id=paper_id,
                context_hash=context_hash,
                model_used=model_name,
            )
        except Exception:
            hit = None
        if hit:
            cached, cache_scope = hit
    if cached:
        yield {
            "type": "meta",
            "meta": _route_meta(
                route, provider, is_cloud, cached=True, modelUsed=model_name, targetLang=target,
                cacheHit=True, cacheScope=cache_scope or "paper", route="translate",
            ),
        }
        yield {"type": "delta", "text": cached}
        return

    client = _make_client(provider)

    lang_rule = (
        "请将用户划选的英文学术句子或段落翻译为自然、准确、精炼的简体中文。"
        if target == "zh-CN"
        else f"请将用户划选的学术句子或段落翻译为自然、准确、精炼的{target_label}。"
    )
    system_prompt = (
        f"你是一位精通计算机与理工科学术翻译的专家。{lang_rule}"
        "所有数学符号、变量与公式请保持规范 LaTeX 格式（行内用 $...$，独立公式用 $$...$$），"
        f"直接输出译文，不要加「翻译如下：」等多余寒暄。{glossary_hints}"
    )
    user_prompt = text
    if context_excerpt and context_excerpt.strip():
        user_prompt = (
            f"【上下文（仅帮助消歧，不要翻译）】\n{context_excerpt.strip()[:600]}\n\n"
            f"【待翻译文本】\n{text}"
        )

    yield {
        "type": "meta",
        "meta": _route_meta(
            route, provider, is_cloud, cached=False, modelUsed=model_name, targetLang=target,
            cacheHit=False, cacheScope=None, route="translate",
        ),
    }
    stream = await chat_create(client, task_key='translate', provider=provider, paper_id=paper_id,
        model=model_name,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        temperature=route["temperature"],
        stream=True,
    )
    finish_state: dict[str, Any] = {}
    collected: list[str] = []
    async for delta in _stream_without_think(stream, finish_state):
        collected.append(delta)
        yield {"type": "delta", "text": delta}
    finish_reason = finish_state.get("finish_reason")
    # 上游未正常结束（截断 / 内容过滤等）：不写缓存、不覆盖旧译文，让调用方发 error 而不是 done。
    if finish_reason == "length":
        raise RuntimeError("模型输出被截断（finish_reason=length），本次译文未保存")
    if finish_reason not in (None, "stop"):
        raise RuntimeError(f"上游未正常结束（finish_reason={finish_reason}），本次译文未保存")
    full = "".join(collected).strip()
    # 仅当上游确认成功（流正常结束且 finish_reason 为 stop/未提供）且译文非空，才写入/更新本篇缓存。
    if full and cache_eligible and finish_reason in (None, "stop"):
        try:
            db.put_cached_translation(
                text,
                full,
                model_name,
                target,
                paper_id=paper_id,
                context_hash=context_hash,
                model_used=model_name,
                normalized_text=normalized,
            )
        except Exception:
            pass
