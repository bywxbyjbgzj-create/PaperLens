from __future__ import annotations

from .llm_call import chat_create
import asyncio
import hashlib
import json
import re
from collections import Counter
from datetime import datetime
from typing import Any
from urllib.parse import quote

import httpx

from .. import builtin_packs, db
from ..extensions import catalog, pack_cache
from ..extensions.manifest import TERM_PACK
from . import llm_router, net_utils

_STOP_ABBR = {
    "CVPR", "ICCV", "ECCV", "NEURIPS", "NIPS", "ICML", "ICLR", "AAAI", "IJCAI",
    "ACL", "EMNLP", "NAACL", "SIGGRAPH", "IEEE", "ACM", "TPAMI", "TIP", "JMLR",
    "PDF", "URL", "HTTP", "HTTPS", "HTML", "JSON", "XML", "CSV", "SQL", "API",
    "CPU", "GPU", "TPU", "RAM", "ROM", "SSD", "RGB", "HSV", "YUV", "YUV420",
    "FIG", "EQ", "TAB", "SEC", "APP", "REF", "VOL", "NO", "PP", "ET", "AL",
    "USA", "UK", "CN", "MIT", "CMU", "ETH", "NYU", "UCLA", "UCB", "II", "III",
    "IV", "VI", "VII", "VIII", "IX", "XI", "DNA", "RNA",  # DNA/RNA handled separately if explicit
}

_STOP_PHRASES = {
    "proposed method", "experimental results", "ablation study", "related work",
    "future work", "baseline methods", "state of the art", "state-of-the-art",
    "training set", "test set", "validation set", "ground truth", "loss function",
    "neural network", "neural networks", "deep learning", "machine learning",
    "our method", "this paper", "previous methods", "existing methods",
    "table", "figure", "section", "appendix", "introduction", "conclusion",
    "acknowledgments", "references", "et al", "computer vision", "natural language",
}

_ACRONYM_DEF_RE = re.compile(
    r"\b([A-Z][A-Za-z0-9\-]+(?:\s+(?:of|and|for|in|to|the|[A-Za-z][A-Za-z0-9\-]+)){1,6})\s*\(([A-Za-z][A-Za-z0-9\-]{2,14})\)"
)

_TECH_PHRASE_RE = re.compile(
    r"\b([A-Z][a-z]+(?:[- ][A-Z][a-z]+){1,3}|[A-Za-z]+-(?:seq|Net|Former|GAN|VAE|Cas\d+)|[A-Z]{2,}[A-Za-z0-9\-]{1,10})\b"
)


class _NetCircuitError(RuntimeError):
    """Raised internally when a transport failure occurs during online lookup."""


def _abbr_matches_full(full_name: str, abbr: str) -> bool:
    clean_abbr = re.sub(r"[^A-Za-z0-9]", "", abbr).upper()
    if len(clean_abbr) < 2 or clean_abbr.isdigit():
        return False
    words = [w for w in re.split(r"[\s\-]+", full_name) if w]
    if len(words) < 2:
        return False
    # Check sequential letter match against words in full_name
    joined = "".join(w.upper() for w in words)
    pos = 0
    matched = 0
    for ch in clean_abbr:
        idx = joined.find(ch, pos)
        if idx != -1:
            matched += 1
            pos = idx + 1
    return matched >= max(2, len(clean_abbr) - 1)


def _extract_sentence(text: str, start: int, end: int) -> str:
    left = max(0, text.rfind(".", max(0, start - 220), start) + 1)
    right_dot = text.find(".", end, min(len(text), end + 220))
    right = right_dot + 1 if right_dot != -1 else min(len(text), end + 180)
    snippet = re.sub(r"\s+", " ", text[left:right]).strip()
    return snippet[:280]


def _trim_sentences(text: str, max_sentences: int = 2, max_chars: int = 240) -> str:
    cleaned = re.sub(r"\s+", " ", text).strip()
    parts = re.split(r"(?<=[.!?。！？])\s*", cleaned)
    chosen = " ".join(p for p in parts[:max_sentences] if p).strip() or cleaned
    return chosen[:max_chars]


async def _fetch_wikidata_zh(
    client: httpx.AsyncClient, qid: str
) -> tuple[str | None, str | None, str | None, list[str]]:
    url = (
        "https://www.wikidata.org/w/api.php"
        f"?action=wbgetentities&ids={quote(qid)}&languages=zh-hans|zh-cn|zh|en"
        "&props=labels|descriptions|aliases|sitelinks&format=json"
    )
    resp = await client.get(url)
    if resp.status_code != 200:
        return None, None, None, []
    entities = (resp.json().get("entities") or {}).get(qid) or {}
    labels = entities.get("labels") or {}
    descs = entities.get("descriptions") or {}
    aliases_obj = entities.get("aliases") or {}
    sitelinks = entities.get("sitelinks") or {}

    zh_label = None
    zh_desc = None
    for lang in ("zh-hans", "zh-cn", "zh"):
        if not zh_label and lang in labels:
            zh_label = labels[lang].get("value")
        if not zh_desc and lang in descs:
            zh_desc = descs[lang].get("value")

    alias_vals: list[str] = []
    for lang in ("en", "zh-hans", "zh"):
        for item in aliases_obj.get(lang) or []:
            v = str(item.get("value") or "").strip()
            if v and len(v) >= 2 and v not in alias_vals:
                alias_vals.append(v)

    zhwiki_title = (sitelinks.get("zhwiki") or {}).get("title")
    return zh_label, zh_desc, zhwiki_title, alias_vals[:5]


async def lookup_authoritative_term_with_status(
    query: str,
    domain_hint: str = "",
    client: httpx.AsyncClient | None = None,
) -> tuple[dict[str, Any] | None, bool]:
    """
    Authoritative-only online lookup (Wikipedia EN/ZH + Wikidata + EBI OLS).
    Returns (term_dict_or_none, had_transport_error). Never calls any LLM.
    """
    cleaned = query.strip()
    if not cleaned:
        return None, False

    own_client = client is None
    active_client = client or net_utils.make_async_client(timeout=4.5)
    try:
        slug = quote(cleaned.replace(" ", "_"), safe="")
        en_url = f"https://en.wikipedia.org/api/rest_v1/page/summary/{slug}"
        try:
            resp = await active_client.get(en_url)
        except Exception as exc:
            if net_utils.is_transport_error(exc):
                return None, True
            return None, False

        if resp.status_code == 200:
            data = resp.json()
            if data.get("type") != "disambiguation":
                en_extract = (data.get("extract") or "").strip()
                en_title = str(data.get("title") or cleaned).strip()
                canonical_url = (
                    ((data.get("content_urls") or {}).get("desktop") or {}).get("page")
                    or f"https://en.wikipedia.org/wiki/{quote(en_title.replace(' ', '_'))}"
                )
                qid = str(data.get("wikibase_item") or "").strip()

                zh_label: str | None = None
                zh_desc: str | None = None
                zhwiki_title: str | None = None
                extra_aliases: list[str] = []
                if qid:
                    try:
                        zh_label, zh_desc, zhwiki_title, extra_aliases = await _fetch_wikidata_zh(
                            active_client, qid
                        )
                    except Exception:
                        pass

                zh_extract = ""
                if zhwiki_title:
                    try:
                        zh_slug = quote(zhwiki_title.replace(" ", "_"), safe="")
                        zh_resp = await active_client.get(
                            f"https://zh.wikipedia.org/api/rest_v1/page/summary/{zh_slug}"
                        )
                        if zh_resp.status_code == 200:
                            zdata = zh_resp.json()
                            if zdata.get("type") != "disambiguation":
                                zh_extract = str(zdata.get("extract") or "").strip()
                    except Exception:
                        pass

                aliases = [a for a in ([cleaned] + extra_aliases) if a.lower() != en_title.lower()]
                aliases = list(dict.fromkeys(aliases))[:5]

                if zh_extract and len(zh_extract) >= 16:
                    brief = _trim_sentences(zh_extract, max_sentences=2, max_chars=240)
                    detail = zh_extract[:700]
                    canonical_url = f"https://zh.wikipedia.org/wiki/{zh_slug}"
                    src_name = "Wikipedia 中文 / Wikidata"
                elif en_extract and len(en_extract) >= 20:
                    prefix = f"{zh_desc}。" if zh_desc else ""
                    brief = (prefix + _trim_sentences(en_extract, max_sentences=2, max_chars=220))[:240]
                    detail = en_extract[:700]
                    src_name = "Wikipedia EN / Wikidata"
                else:
                    brief = ""
                    detail = ""
                    src_name = "Wikipedia"

                if brief:
                    return (
                        {
                            "termEn": en_title,
                            "aliases": aliases,
                            "termZh": zh_label or f"{en_title}（Wikipedia）",
                            "briefDef": brief,
                            "detailDef": detail,
                            "domain": domain_hint or "AI / LLM",
                            "origin": "l2",
                            "sourceName": src_name,
                            "sourceUrl": canonical_url,
                            "verified": True,
                            "isAiGenerated": False,
                        },
                        False,
                    )

        # Biology fallback: EMBL-EBI Ontology Lookup Service (OLS4)
        if domain_hint == "Biology":
            ols_url = (
                "https://www.ebi.ac.uk/ols4/api/search"
                f"?q={quote(cleaned)}&exact=true&ontology=go,uberon,cl,mondo,chebi,so&rows=3"
            )
            try:
                oresp = await active_client.get(ols_url)
                if oresp.status_code == 200:
                    docs = ((oresp.json().get("response") or {}).get("docs") or [])
                    for doc in docs:
                        descs = doc.get("description") or []
                        if not descs:
                            continue
                        label = str(doc.get("label") or cleaned).strip()
                        desc_text = str(descs[0] or "").strip()
                        ont = str(doc.get("ontology_prefix") or "OLS").upper()
                        iri = str(doc.get("iri") or "")
                        if len(desc_text) >= 15:
                            return (
                                {
                                    "termEn": label,
                                    "aliases": [cleaned] if cleaned.lower() != label.lower() else [],
                                    "termZh": label,
                                    "briefDef": _trim_sentences(desc_text, 2, 240),
                                    "detailDef": desc_text[:700],
                                    "domain": "Biology",
                                    "origin": "l2",
                                    "sourceName": f"EMBL-EBI OLS ({ont})",
                                    "sourceUrl": iri,
                                    "verified": True,
                                    "isAiGenerated": False,
                                },
                                False,
                            )
            except Exception as exc:
                if net_utils.is_transport_error(exc):
                    return None, True

        return None, False
    finally:
        if own_client:
            await active_client.aclose()


async def lookup_authoritative_term(
    query: str,
    domain_hint: str = "",
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any] | None:
    term, _ = await lookup_authoritative_term_with_status(query, domain_hint=domain_hint, client=client)
    return term


def _collect_folder_papers(collection_id: str | None, include_subfolders: bool) -> list[dict[str, Any]]:
    boot = db.get_bootstrap_data()
    cols = boot["collections"]
    papers_meta = boot["papers"]

    allowed_cols: set[str] | None = None
    if collection_id and collection_id not in ("col-all", "all", "col-trash"):
        if collection_id == "col-inbox":
            filtered_meta = [p for p in papers_meta if not (p.get("collectionIds") or [])]
        else:
            allowed_cols = {collection_id}
            if include_subfolders:
                children_map: dict[str | None, list[str]] = {}
                for c in cols:
                    children_map.setdefault(c.get("parentId"), []).append(c["id"])
                stack = [collection_id]
                while stack:
                    curr = stack.pop()
                    for ch in children_map.get(curr, []):
                        if ch not in allowed_cols:
                            allowed_cols.add(ch)
                            stack.append(ch)
            filtered_meta = [
                p for p in papers_meta if set(p.get("collectionIds") or []) & allowed_cols
            ]
    else:
        filtered_meta = list(papers_meta)

    full_papers: list[dict[str, Any]] = []
    for meta in filtered_meta:
        full = db.get_paper_internal(meta["id"])
        if full:
            full_papers.append(full)
    return full_papers


def _extract_candidates_from_papers(
    papers: list[dict[str, Any]],
    max_terms: int = 25,
) -> list[dict[str, Any]]:
    counts: Counter[str] = Counter()
    best_info: dict[str, dict[str, Any]] = {}

    for paper in papers:
        p_title = paper.get("shortTitle") or paper.get("title") or "当前文献"
        title_abs = f"{paper.get('title') or ''}. {paper.get('abstractText') or ''}".strip()
        full_text = (paper.get("fullTextClean") or "").strip()
        combined = f"{title_abs}\n{full_text[:60000]}"

        # 1. Explicit author definitions: Full Name (ABBR)
        for m in _ACRONYM_DEF_RE.finditer(combined):
            full_name = re.sub(r"\s+", " ", m.group(1)).strip()
            abbr = m.group(2).strip()
            if abbr.upper() in _STOP_ABBR or len(abbr) < 2:
                continue
            if not _abbr_matches_full(full_name, abbr):
                continue
            key = abbr.lower()
            counts[key] += 4
            if key not in best_info:
                best_info[key] = {
                    "termEn": abbr,
                    "fullName": full_name,
                    "aliases": [full_name],
                    "paperTitle": p_title,
                    "contextSnippet": _extract_sentence(combined, m.start(), m.end()),
                }

        # 2. Multi-word / technical capitalized terms
        for m in _TECH_PHRASE_RE.finditer(combined):
            phrase = re.sub(r"\s+", " ", m.group(1)).strip()
            low = phrase.lower()
            if (
                len(phrase) < 3
                or low in _STOP_PHRASES
                or phrase.upper() in _STOP_ABBR
                or phrase.isdigit()
            ):
                continue
            if phrase.isupper() and len(phrase) <= 2:
                continue
            key = low
            counts[key] += 2 if phrase in title_abs else 1
            if key not in best_info:
                best_info[key] = {
                    "termEn": phrase,
                    "fullName": "",
                    "aliases": [],
                    "paperTitle": p_title,
                    "contextSnippet": _extract_sentence(combined, m.start(), m.end()),
                }

    ordered = [
        {**best_info[key], "frequency": freq}
        for key, freq in counts.most_common(max_terms * 3)
        if key in best_info
    ]

    # Deduplicate when both ABBR and Full Name (or partial prefix of Full Name) appear separately
    seen_lower: set[str] = set()
    seen_full_phrases: list[str] = []
    final_list: list[dict[str, Any]] = []
    for item in ordered:
        low = item["termEn"].lower()
        if low in seen_lower:
            continue
        if " " in low and any(low in fp for fp in seen_full_phrases):
            continue
        seen_lower.add(low)
        for a in item.get("aliases") or []:
            al = a.lower()
            seen_lower.add(al)
            if " " in al:
                seen_full_phrases.append(al)
        if " " in low:
            seen_full_phrases.append(low)
        final_list.append(item)
        if len(final_list) >= max_terms:
            break

    return final_list


async def preview_folder_pack(
    collection_id: str | None = None,
    *,
    include_subfolders: bool = True,
    domain_hint: str = "AI / LLM",
    max_terms: int = 25,
    use_online_lookup: bool = True,
) -> dict[str, Any]:
    papers = _collect_folder_papers(collection_id, include_subfolders)
    unindexed_count = sum(1 for p in papers if not (p.get("fullTextClean") or "").strip())

    col_name = "全部文献"
    if collection_id and collection_id not in ("col-all", "all"):
        if collection_id == "col-inbox":
            col_name = "待整理文献"
        else:
            for c in db.list_collections():
                if c["id"] == collection_id:
                    col_name = c["name"]
                    break

    candidates = _extract_candidates_from_papers(papers, max_terms=max(5, min(60, max_terms)))

    items: list[dict[str, Any]] = []
    need_online: list[dict[str, Any]] = []

    for idx, cand in enumerate(candidates):
        term_en = cand["termEn"]
        full_name = cand.get("fullName") or ""

        # Tier 1: Existing SQLite L1/L2/L3 term
        existing = db.find_term_by_text(term_en) or (db.find_term_by_text(full_name) if full_name else None)
        if existing:
            items.append(
                {
                    "tempId": f"cand-{idx}",
                    "termEn": existing["termEn"],
                    "aliases": existing.get("aliases") or cand.get("aliases") or [],
                    "termZh": existing["termZh"],
                    "briefDef": existing["briefDef"],
                    "detailDef": existing.get("detailDef") or "",
                    "domain": existing.get("domain") or domain_hint,
                    "sourceRights": existing.get("sourceRights") or {},
                    "sourceName": existing.get("sourceName") or "本地术语库",
                    "sourceUrl": existing.get("sourceUrl") or "",
                    "verified": bool(existing.get("verified", True)),
                    "isAiGenerated": bool(existing.get("isAiGenerated", False)),
                    "resolution": "existing_l1",
                    "frequency": cand["frequency"],
                    "paperTitle": cand["paperTitle"],
                    "contextSnippet": cand["contextSnippet"],
                    "selected": False,
                }
            )
            continue

        # Tier 2: Uninstalled built-in curated authoritative pack
        builtin_hit = builtin_packs.find_builtin_term(term_en) or (
            builtin_packs.find_builtin_term(full_name) if full_name else None
        )
        if builtin_hit:
            bterm, bpack = builtin_hit
            items.append(
                {
                    "tempId": f"cand-{idx}",
                    "termEn": bterm["termEn"],
                    "aliases": bterm.get("aliases") or [],
                    "termZh": bterm["termZh"],
                    "briefDef": bterm["briefDef"],
                    "detailDef": bterm.get("detailDef") or "",
                    "domain": bterm.get("domain") or domain_hint,
                    "sourceRights": db.source_rights(bterm, bpack),
                    "sourceName": bterm.get("sourceName") or bpack["name"],
                    "sourceUrl": bterm.get("sourceUrl") or "",
                    "verified": True,
                    "isAiGenerated": False,
                    "resolution": "builtin_pack",
                    "frequency": cand["frequency"],
                    "paperTitle": cand["paperTitle"],
                    "contextSnippet": cand["contextSnippet"],
                    "selected": True,
                }
            )
            continue

        item_stub = {
            "tempId": f"cand-{idx}",
            "termEn": term_en,
            "fullName": full_name,
            "aliases": cand.get("aliases") or [],
            "termZh": "",
            "briefDef": "",
            "detailDef": "",
            "domain": domain_hint,
            "sourceName": "",
            "sourceUrl": "",
            "verified": False,
            "isAiGenerated": False,
            "resolution": "unresolved",
            "frequency": cand["frequency"],
            "paperTitle": cand["paperTitle"],
            "contextSnippet": cand["contextSnippet"],
            "selected": False,
        }
        items.append(item_stub)
        if use_online_lookup:
            need_online.append(item_stub)

    network_status = "disabled" if not use_online_lookup else "online"
    network_notice = ""
    consecutive_errors = 0

    # Tier 3: Online authoritative sources (Wikipedia EN/ZH + Wikidata + EBI OLS) with circuit breaker
    if use_online_lookup and need_online:
        async with net_utils.make_async_client(timeout=4.0) as client:
            for item in need_online:
                if consecutive_errors >= 3:
                    network_status = "offline"
                    network_notice = "连续网络超时（可能未开启代理），已自动降级为离线提取；未命中词可直接保留原文定义或手动补充。"
                    break
                query_target = item["fullName"] or item["termEn"]
                hit, had_err = await lookup_authoritative_term_with_status(
                    query_target, domain_hint=domain_hint, client=client
                )
                if not hit and item["fullName"] and item["fullName"] != item["termEn"]:
                    hit2, had_err2 = await lookup_authoritative_term_with_status(
                        item["termEn"], domain_hint=domain_hint, client=client
                    )
                    hit = hit2
                    had_err = had_err or had_err2

                if had_err:
                    consecutive_errors += 1
                else:
                    consecutive_errors = 0

                if hit:
                    merged_aliases = list(
                        dict.fromkeys([*(item.get("aliases") or []), *(hit.get("aliases") or [])])
                    )
                    if hit["termEn"].lower() != item["termEn"].lower() and item["termEn"] not in merged_aliases:
                        merged_aliases.insert(0, item["termEn"])
                    item["termEn"] = hit["termEn"]
                    item["aliases"] = merged_aliases[:5]
                    item["termZh"] = hit["termZh"]
                    item["briefDef"] = hit["briefDef"]
                    item["detailDef"] = hit["detailDef"]
                    item["sourceName"] = hit["sourceName"]
                    item["sourceUrl"] = hit["sourceUrl"]
                    item["verified"] = True
                    item["isAiGenerated"] = False
                    item["resolution"] = "authoritative_web"
                    item["selected"] = True

    # Tier 4: Author explicit definition from paper text (ZERO AI)
    for item in items:
        if item["resolution"] == "unresolved" and item.get("fullName"):
            full_name = item["fullName"]
            item["termZh"] = full_name
            item["briefDef"] = f"论文原文定义：{full_name}（{item['termEn']}）。"
            item["detailDef"] = item.get("contextSnippet") or ""
            item["sourceName"] = f"论文原文（{item['paperTitle']}）"
            item["sourceUrl"] = ""
            item["verified"] = True
            item["isAiGenerated"] = False
            item["resolution"] = "paper_definition"
            item["selected"] = True
        item.pop("fullName", None)

    return {
        "items": items,
        "paperCount": len(papers),
        "unindexedPaperCount": unindexed_count,
        "networkStatus": network_status,
        "networkNotice": network_notice,
        "suggestedPackName": f"{col_name} · 专业术语包",
    }


async def generate_ai_drafts(
    items: list[dict[str, Any]],
    *,
    domain_hint: str = "AI / LLM",
) -> list[dict[str, Any]]:
    """Explicit opt-in only: generates clearly marked unverified AI drafts for unresolved terms."""
    batch = [x for x in items if str(x.get("termEn") or "").strip()][:15]
    if not batch:
        return []

    route, provider, is_cloud = llm_router._resolve_route("term_l3")
    client = llm_router._make_client(provider)

    prompt_rows = [
        {
            "termEn": str(x.get("termEn") or "").strip(),
            "context": str(x.get("contextSnippet") or "")[:200],
        }
        for x in batch
    ]
    user_prompt = (
        f"请为以下学术论文中的专业术语草拟中文词条（领域参考：{domain_hint}）。\n"
        "严格要求：若不确定含义请简述其在给定上下文中的字面角色，禁止编造虚假出处。严格只输出 JSON：\n"
        '{"terms": [{"termEn": "...", "termZh": "简洁中文译名", "briefDef": "30-60字核心定义", "detailDef": "40-90字补充说明"}]}\n\n'
        f"术语列表：\n{json.dumps(prompt_rows, ensure_ascii=False)}"
    )

    kwargs: dict[str, Any] = {
        "model": route["modelName"],
        "messages": [
            {"role": "system", "content": "你是严谨的双语学术词典编辑，仅输出合法 JSON。"},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": route["temperature"],
    }
    if is_cloud:
        kwargs["response_format"] = {"type": "json_object"}

    resp = await chat_create(client, task_key='term_l3', provider=provider, paper_id=None, **kwargs)
    parsed = llm_router._extract_json_object(resp.choices[0].message.content or "")
    raw_terms = parsed.get("terms") or []
    by_en = {str(t.get("termEn") or "").strip().lower(): t for t in raw_terms if t.get("termEn")}

    drafted: list[dict[str, Any]] = []
    for orig in batch:
        key = str(orig.get("termEn") or "").strip().lower()
        gen = by_en.get(key)
        if not gen:
            continue
        drafted.append(
            {
                "tempId": orig.get("tempId") or key,
                "termEn": orig["termEn"],
                "aliases": orig.get("aliases") or [],
                "termZh": str(gen.get("termZh") or orig["termEn"]).strip(),
                "briefDef": str(gen.get("briefDef") or "").strip(),
                "detailDef": str(gen.get("detailDef") or "").strip(),
                "domain": orig.get("domain") or domain_hint,
                "sourceName": f"AI 草稿（待核验 · {route['modelName']}）",
                "sourceUrl": "",
                "verified": False,
                "isAiGenerated": True,
                "resolution": "ai_draft",
                "selected": True,
            }
        )
    return drafted


def validate_pack_payload(raw: Any) -> dict[str, Any]:
    return TERM_PACK.validate(raw)


async def refresh_registry(reg: dict[str, Any]) -> dict[str, Any]:
    reg_url = net_utils.validate_http_url(reg["url"])
    try:
        async with net_utils.make_async_client(timeout=5.0) as client:
            data = await net_utils.fetch_json_limited(client, reg_url, block_private=True)
        normalized = catalog.subscription_items(data, reg)
    except Exception as exc:
        err_msg = (
            "无法连接订阅源（若未开启代理可先使用内置离线包或上次缓存）"
            if net_utils.is_transport_error(exc)
            else f"订阅源读取失败：{exc}"
        )
        updated = db.save_term_registry_cache(reg["id"], packs=None, error=err_msg)
        return updated or reg

    fetched_ts = datetime.now().strftime("%Y-%m-%d %H:%M")
    updated = db.save_term_registry_cache(
        reg["id"],
        packs=normalized,
        fetched_at=fetched_ts,
        error="",
    )
    return updated or reg


async def fetch_remote_pack(url: str, entry: dict | None = None, *, official: bool = False) -> dict:
    safe_url = net_utils.validate_http_url(url)
    data = pack_cache.read(entry["sha256"]) if official and entry and entry.get("sha256") else None
    from_cache = data is not None
    if data is None:
        async with net_utils.make_async_client(timeout=8.0) as client:
            data = await net_utils.fetch_bytes_limited(client, safe_url, block_private=True, official=official)
    digest = hashlib.sha256(data).hexdigest()
    if entry and entry.get("sha256") and digest != entry["sha256"]:
        raise ValueError("文件摘要不匹配，请刷新目录后重试")
    if official:
        if not entry or not entry.get("sha256"):
            raise ValueError("官方术语包缺少摘要")
        catalog.verify_signature(data, entry["signature"])
    raw = json.loads(data)
    validated = TERM_PACK.validate(raw, trusted=official)
    if official and (any(validated[k] != entry[k] for k in ("id", "version", "license"))
                     or len(validated["terms"]) != entry["termCount"]):
        raise ValueError("官方术语包与签名目录不一致")
    validated["sourceUrl"] = safe_url
    validated["integrity"] = {"sha256": digest, "signed": official}
    if official:
        for field in ("author", "description", "nameEn"):
            if not validated.get(field):
                validated[field] = entry.get(field, "")
        validated["integrity"].update(fromCache=from_cache, cached=from_cache or pack_cache.store(data))
    return validated
