from __future__ import annotations

from .llm_call import chat_create
import json
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncGenerator, Callable, Awaitable
from xml.sax.saxutils import escape as xml_escape, quoteattr as xml_quoteattr

import pymupdf as fitz

from .. import db, mindmap_repo
from ..config import PDF_DIR
from . import llm_router, matrix_service, reader_service

VALID_KINDS = {"root", "problem", "method", "formula", "experiment", "limitation", "section", "note"}
VALID_PROVENANCES = {"skeleton", "ai", "user", "note"}
VALID_READ_STATES = {"unread", "read", "question"}
MAX_MINDMAP_NODES = 300

_PILLAR_META: dict[str, dict[str, str]] = {
    "problem": {"zh": "研究问题与动机", "en": "Problem & Motivation"},
    "method": {"zh": "核心方法与架构", "en": "Core Method & Architecture"},
    "formula": {"zh": "关键公式与机制", "en": "Key Formulas & Mechanisms"},
    "experiment": {"zh": "实验与核心结果", "en": "Experiments & Key Results"},
    "limitation": {"zh": "局限与未来方向", "en": "Limitations & Future Work"},
}


def _clean_text(val: Any, max_len: int = 400) -> str:
    txt = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+", " ", str(val or ""))
    txt = re.sub(r"\s+", " ", txt).strip()
    if len(txt) > max_len:
        return matrix_service._truncate_clean(txt, max_len)
    return txt


def _clean_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(float(val))
        return n if n >= 1 else None
    except (ValueError, TypeError):
        return None


def _clean_evidence(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    pnum = _clean_int(raw.get("pageNum"))
    quote = _clean_text(raw.get("quote"), 450)
    if pnum is None and not quote:
        return None
    ny_raw = raw.get("ny")
    ny_val: float | None = None
    if ny_raw is not None:
        try:
            ny_f = float(ny_raw)
            if 0.0 <= ny_f <= 1.0:
                ny_val = round(ny_f, 4)
        except (ValueError, TypeError):
            ny_val = None
    return {
        "pageNum": pnum or 1,
        "quote": quote,
        "verified": bool(raw.get("verified", False)),
        "ny": ny_val,
    }


def _clean_attached_refs(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        rtype = str(item.get("type") or "").strip()
        rid = str(item.get("id") or "").strip()
        if rtype not in {"annotation", "formula", "stored_note", "bookmark"} or not rid:
            continue
        key = (rtype, rid)
        if key in seen:
            continue
        seen.add(key)
        out.append(
            {
                "type": rtype,
                "id": rid,
                "label": _clean_text(item.get("label"), 120) or rid,
                "pageNum": _clean_int(item.get("pageNum")),
            }
        )
    return out[:24]


def _make_node(
    node_id: str,
    *,
    parent_id: str | None,
    order: int,
    title: str,
    summary: str = "",
    kind: str = "section",
    provenance: str = "skeleton",
    user_locked: bool = False,
    collapsed: bool = False,
    read_state: str = "unread",
    page_start: int | None = None,
    page_end: int | None = None,
    evidence: dict[str, Any] | None = None,
    attached_refs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    k = kind if kind in VALID_KINDS else "section"
    prov = provenance if provenance in VALID_PROVENANCES else "skeleton"
    rs = read_state if read_state in VALID_READ_STATES else "unread"
    p0 = _clean_int(page_start)
    p1 = _clean_int(page_end)
    if p0 is not None and p1 is not None and p1 < p0:
        p1 = p0
    return {
        "id": node_id,
        "parentId": parent_id,
        "order": int(order),
        "title": _clean_text(title, 180) or "Untitled",
        "summary": _clean_text(summary, 600),
        "kind": k,
        "provenance": prov,
        "userLocked": bool(user_locked),
        "collapsed": bool(collapsed),
        "readState": rs,
        "pageStart": p0,
        "pageEnd": p1 if p1 is not None else p0,
        "evidence": _clean_evidence(evidence),
        "attachedRefs": _clean_attached_refs(attached_refs),
    }


def normalize_tree(raw_tree: dict[str, Any] | None, fallback_title: str = "Paper") -> dict[str, Any]:
    """Ensure acyclic tree, contiguous child ordering, node cap, and bottom-up page span propagation."""
    tree = raw_tree if isinstance(raw_tree, dict) else {}
    raw_nodes = tree.get("nodes") if isinstance(tree.get("nodes"), dict) else {}
    root_id = str(tree.get("rootId") or "n_root").strip() or "n_root"

    clean_nodes: dict[str, dict[str, Any]] = {}
    for raw_id, raw_n in raw_nodes.items():
        if not isinstance(raw_n, dict):
            continue
        nid = str(raw_n.get("id") or raw_id).strip()
        if not nid:
            continue
        pid = raw_n.get("parentId")
        pid_str = str(pid).strip() if pid is not None and str(pid).strip() else None
        if pid_str == nid:
            pid_str = root_id if nid != root_id else None
        clean_nodes[nid] = _make_node(
            nid,
            parent_id=pid_str,
            order=int(raw_n.get("order") or 0),
            title=raw_n.get("title") or fallback_title,
            summary=raw_n.get("summary") or "",
            kind=str(raw_n.get("kind") or ("root" if nid == root_id else "section")),
            provenance=str(raw_n.get("provenance") or "skeleton"),
            user_locked=bool(raw_n.get("userLocked", False)),
            collapsed=bool(raw_n.get("collapsed", False)),
            read_state=str(raw_n.get("readState") or "unread"),
            page_start=raw_n.get("pageStart"),
            page_end=raw_n.get("pageEnd"),
            evidence=raw_n.get("evidence"),
            attached_refs=raw_n.get("attachedRefs"),
        )

    if root_id not in clean_nodes:
        clean_nodes[root_id] = _make_node(
            root_id,
            parent_id=None,
            order=0,
            title=fallback_title,
            kind="root",
            provenance="skeleton",
        )
    else:
        clean_nodes[root_id]["parentId"] = None
        clean_nodes[root_id]["kind"] = "root"

    # Break any cycles or dangling parents by re-attaching to root_id
    for nid, node in clean_nodes.items():
        if nid == root_id:
            continue
        pid = node["parentId"]
        if not pid or pid not in clean_nodes:
            node["parentId"] = root_id
            continue
        seen = {nid}
        cur: str | None = pid
        broken = False
        while cur is not None:
            if cur in seen:
                broken = True
                break
            seen.add(cur)
            if cur == root_id:
                break
            cur = clean_nodes[cur]["parentId"] if cur in clean_nodes else None
        if broken or cur != root_id:
            node["parentId"] = root_id

    # Build children adjacency and apply BFS cap of MAX_MINDMAP_NODES
    children_map: dict[str, list[str]] = {nid: [] for nid in clean_nodes}
    for nid, node in clean_nodes.items():
        pid = node["parentId"]
        if pid and pid in children_map and nid != root_id:
            children_map[pid].append(nid)
    for pid in children_map:
        children_map[pid].sort(key=lambda cid: (clean_nodes[cid]["order"], cid))

    kept_ids: list[str] = []
    queue: list[str] = [root_id]
    while queue and len(kept_ids) < MAX_MINDMAP_NODES:
        cur = queue.pop(0)
        if cur in clean_nodes:
            kept_ids.append(cur)
            queue.extend(children_map.get(cur, []))

    kept_set = set(kept_ids)
    final_nodes: dict[str, dict[str, Any]] = {}
    final_children: dict[str, list[str]] = {nid: [] for nid in kept_ids}
    for nid in kept_ids:
        n = dict(clean_nodes[nid])
        if nid != root_id and n["parentId"] not in kept_set:
            n["parentId"] = root_id
        final_nodes[nid] = n
        if nid != root_id and n["parentId"]:
            final_children[n["parentId"]].append(nid)

    # Contiguous integer order per parent
    for pid, cids in final_children.items():
        cids.sort(key=lambda cid: (final_nodes[cid]["order"], cid))
        for idx, cid in enumerate(cids):
            final_nodes[cid]["order"] = idx

    # Propagate [pageStart, pageEnd] bottom-up so branches highlight accurately on PDF scroll
    def _propagate_pages(nid: str) -> tuple[int | None, int | None]:
        node = final_nodes[nid]
        starts: list[int] = []
        ends: list[int] = []
        if node["pageStart"] is not None:
            starts.append(int(node["pageStart"]))
        if node["pageEnd"] is not None:
            ends.append(int(node["pageEnd"]))
        ev = node.get("evidence")
        if isinstance(ev, dict) and _clean_int(ev.get("pageNum")):
            p = int(ev["pageNum"])
            starts.append(p)
            ends.append(p)
        for ref in node.get("attachedRefs") or []:
            rp = _clean_int(ref.get("pageNum"))
            if rp:
                starts.append(rp)
                ends.append(rp)
        for cid in final_children.get(nid, []):
            cs, ce = _propagate_pages(cid)
            if cs is not None:
                starts.append(cs)
            if ce is not None:
                ends.append(ce)
        if starts and ends:
            p0 = min(starts)
            p1 = max(ends)
            node["pageStart"] = p0
            node["pageEnd"] = max(p0, p1)
            return p0, node["pageEnd"]
        return None, None

    _propagate_pages(root_id)
    return {"rootId": root_id, "nodes": final_nodes}


# ---------- Grounded Quote Verification & Vertical Coordinate Lookup ----------


def _locate_quote_ny_on_page(page: fitz.Page, quote: str) -> float | None:
    """Locate normalized vertical coordinate (0.0-0.95) for a quote on a PyMuPDF page."""
    ph = max(float(page.rect.height), 1.0)
    clean_q = re.sub(r"\s+", " ", (quote or "")).strip()
    if len(clean_q) < 6:
        return None

    words = clean_q.split()
    probes: list[str] = []
    if len(clean_q) <= 80:
        probes.append(clean_q)
    if len(words) >= 6:
        probes.append(" ".join(words[:6]))
        if len(words) >= 10:
            probes.append(" ".join(words[2:8]))
    elif len(words) >= 3:
        probes.append(" ".join(words[:3]))
    if len(clean_q) >= 16:
        probes.append(clean_q[:28])

    for probe in probes:
        if len(probe.strip()) < 6:
            continue
        try:
            rects = page.search_for(probe)
            if rects:
                y0 = float(rects[0].y0)
                return round(max(0.0, min(0.95, y0 / ph)), 4)
        except Exception:
            pass

    # Fallback: normalized word-window scan across page words
    norm_tokens = matrix_service._norm_for_match(clean_q).split()
    if len(norm_tokens) >= 4:
        target_seq = norm_tokens[:4]
        try:
            page_words = page.get_text("words") or []
            norm_words: list[tuple[str, float]] = []
            for w in page_words:
                tok = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", str(w[4]).lower())
                if tok:
                    norm_words.append((tok, float(w[1])))
            n = len(target_seq)
            for i in range(0, max(0, len(norm_words) - n + 1)):
                if [norm_words[i + j][0] for j in range(n)] == target_seq:
                    return round(max(0.0, min(0.95, norm_words[i][1] / ph)), 4)
        except Exception:
            pass
    return None


def verify_and_locate_nodes(
    tree: dict[str, Any],
    paper: dict[str, Any],
    pdf_path: Path | None,
) -> tuple[dict[str, Any], dict[str, int]]:
    """Verify node quotes against real PDF pages, snap page numbers, and resolve vertical ny."""
    pages = matrix_service.read_pdf_pages_text(paper, pdf_path)
    total_nodes = 0
    verified_nodes = 0
    unverified_nodes = 0

    doc: fitz.Document | None = None
    if pdf_path and pdf_path.is_file():
        try:
            doc = fitz.open(str(pdf_path))
        except Exception:
            doc = None

    try:
        nodes = tree.get("nodes") or {}
        for nid, node in nodes.items():
            if nid == tree.get("rootId"):
                continue
            ev = node.get("evidence")
            if not isinstance(ev, dict):
                continue
            total_nodes += 1
            quote = str(ev.get("quote") or "").strip()
            claimed_page = _clean_int(ev.get("pageNum"))
            if quote and pages:
                matched_page, ok = matrix_service.verify_quote_in_pages(quote, claimed_page, pages)
                if matched_page is not None:
                    ev["pageNum"] = matched_page
                ev["verified"] = bool(ok)
                if ok:
                    verified_nodes += 1
                    if doc is not None and matched_page and 1 <= matched_page <= len(doc):
                        if ev.get("ny") is None:
                            ev["ny"] = _locate_quote_ny_on_page(doc[matched_page - 1], quote)
                else:
                    unverified_nodes += 1
            else:
                ev["verified"] = False
                unverified_nodes += 1

            if ev.get("pageNum") and node.get("pageStart") is None:
                node["pageStart"] = ev["pageNum"]
                node["pageEnd"] = ev["pageNum"]
    finally:
        if doc is not None:
            doc.close()

    normalized = normalize_tree(tree, fallback_title=str(paper.get("shortTitle") or paper.get("title") or "Paper"))
    return normalized, {
        "totalEvidenceNodes": total_nodes,
        "verifiedNodes": verified_nodes,
        "unverifiedNodes": unverified_nodes,
    }


# ---------- Zero-AI Deterministic Skeleton Builders ----------


def _extract_toc_with_fallback(paper: dict[str, Any], pdf_path: Path | None) -> list[dict[str, Any]]:
    if pdf_path and pdf_path.is_file():
        try:
            items = reader_service.extract_pdf_toc(pdf_path)
            if items:
                return items
        except Exception:
            pass

    demo_pages = paper.get("demoPages") or []
    if demo_pages:
        items: list[dict[str, Any]] = []
        for dp in demo_pages:
            pnum = int(dp.get("pageNum") or 1)
            for blk in list(dp.get("leftCol") or []) + list(dp.get("rightCol") or []):
                heading = _clean_text(blk.get("heading"), 120)
                if not heading:
                    continue
                lvl = 2 if re.match(r"^\d+\.\d+", heading) else 1
                items.append(
                    {
                        "id": f"toc-{len(items) + 1}",
                        "level": lvl,
                        "title": heading,
                        "pageNum": pnum,
                        "source": "demo",
                    }
                )
        if items:
            return items

    sections = paper.get("sections") or []
    out: list[dict[str, Any]] = []
    for idx, sec in enumerate(sections):
        h = _clean_text(sec.get("heading"), 120)
        if h:
            out.append({"id": f"sec-{idx + 1}", "level": 1, "title": h, "pageNum": 1, "source": "section"})
    return out


def _filter_non_ref_toc(toc_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    filtered = [
        item
        for item in toc_items
        if not re.match(
            r"^(?:\d+\.?\s*)?(?:references|bibliography|acknowledg(?:e)?ments|参考文献|致谢)\b",
            str(item.get("title") or "").strip(),
            re.IGNORECASE,
        )
    ]
    return filtered if len(filtered) >= 2 else toc_items


def _split_sentences_compact(text: str, limit: int = 4) -> list[str]:
    clean = _clean_text(text, 1200)
    if not clean:
        return []
    parts = [p.strip() for p in re.split(r"(?<=[。！？；;])\s+|(?<=\.)\s+(?=[A-Z\u4e00-\u9fff])", clean) if p.strip()]
    if not parts:
        return [clean]
    return [matrix_service._truncate_clean(p, 150) for p in parts[:limit] if len(p) >= 6]


def _concise_heading_from_sentence(sent: str, max_len: int = 34) -> tuple[str, str]:
    """Derive a clean non-duplicated heading + optional summary without splitting inside $...$."""
    clean = _clean_text(sent, 300)
    if len(clean) <= max_len:
        return clean, ""

    # Prefer natural clause boundaries (comma/semicolon/colon) outside math spans
    in_math = False
    best_cut = -1
    i = 0
    while i < len(clean) and i <= max_len + 12:
        ch = clean[i]
        if ch == "\\" and i + 1 < len(clean):
            i += 2
            continue
        if ch == "$":
            in_math = not in_math
        elif not in_math and i >= 12 and ch in ("，", "；", "：", ",", ";", ":"):
            best_cut = i
            if i >= 18:
                break
        i += 1

    if best_cut > 0:
        heading = clean[:best_cut].strip(" ，；：,;:-—")
        rest = clean[best_cut + 1 :].strip(" ，；：,;:-—")
        if heading:
            return heading, rest or ""

    # Fallback: truncate before any math span that straddles max_len
    trimmed = matrix_service._truncate_clean(clean, max_len)
    return trimmed, clean


def _classify_heading_to_pillar(heading: str) -> str:
    low = heading.lower()
    if any(k in low for k in ("abstract", "intro", "motivation", "problem", "background", "related", "摘要", "引言", "背景")):
        return "problem"
    if any(k in low for k in ("limit", "discuss", "conclu", "future", "broader", "局限", "讨论", "结论", "展望")):
        return "limitation"
    if any(k in low for k in ("exper", "eval", "result", "ablat", "bench", "metric", "实验", "结果", "消融")):
        return "experiment"
    if any(k in low for k in ("proof", "theorem", "lemma", "math", "formula", "equation", "complexity", "分析", "定理", "推导")):
        return "formula"
    return "method"


def _gather_paper_assets(paper_id: str) -> dict[str, list[dict[str, Any]]]:
    return {
        "annotations": db.list_paper_annotations(paper_id),
        "formulas": db.list_formula_notes(paper_id),
        "storedNotes": db.list_paper_notes(paper_id),
        "bookmarks": db.list_page_bookmarks(paper_id),
    }


def _asset_to_ref(kind: str, item: dict[str, Any]) -> dict[str, Any]:
    if kind == "annotation":
        note_txt = _clean_text(item.get("note") or item.get("quote"), 48)
        return {
            "type": "annotation",
            "id": str(item["id"]),
            "label": note_txt or f"高亮 P.{item.get('pageNum', 1)}",
            "pageNum": _clean_int(item.get("pageNum")),
        }
    if kind == "formula":
        lbl = _clean_text(item.get("latex") or item.get("explanation"), 48)
        return {
            "type": "formula",
            "id": str(item["id"]),
            "label": lbl or f"公式 P.{item.get('pageNum', 1)}",
            "pageNum": _clean_int(item.get("pageNum")),
        }
    if kind == "stored_note":
        anchor = item.get("anchor") if isinstance(item.get("anchor"), dict) else {}
        pnum = _clean_int(anchor.get("pageNum")) if anchor.get("source") == "pdf" else None
        return {
            "type": "stored_note",
            "id": str(item["id"]),
            "label": _clean_text(item.get("sourceLabel") or item.get("content"), 48),
            "pageNum": pnum,
        }
    return {
        "type": "bookmark",
        "id": str(item["id"]),
        "label": _clean_text(item.get("label"), 48) or f"书签 P.{item.get('pageNum', 1)}",
        "pageNum": _clean_int(item.get("pageNum")),
    }


def build_zero_ai_skeleton(
    paper_id: str,
    template_id: str = "logic",
    *,
    lang: str = "zh-CN",
) -> dict[str, Any]:
    """Build deterministic zero-AI mind map skeleton in <200ms."""
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise ValueError("论文不存在")

    tid = template_id if template_id in mindmap_repo.VALID_TEMPLATES else "logic"
    is_en = lang == "en"
    pdf_path = reader_service.resolve_paper_pdf_path(paper, PDF_DIR)
    toc_items = _filter_non_ref_toc(_extract_toc_with_fallback(paper, pdf_path))
    assets = _gather_paper_assets(paper_id)
    page_count = max(1, int(paper.get("pageCount") or 1))
    summary = paper.get("summary") or {}
    root_title = _clean_text(paper.get("shortTitle") or paper.get("title"), 110)

    nodes: dict[str, dict[str, Any]] = {}
    root_id = "n_root"
    nodes[root_id] = _make_node(
        root_id,
        parent_id=None,
        order=0,
        title=root_title,
        summary=_clean_text(summary.get("oneLiner") or paper.get("abstractText") or paper.get("venue") or "", 280),
        kind="root",
        provenance="skeleton",
        page_start=1,
        page_end=page_count,
    )

    if tid == "logic":
        pillar_keys = ("problem", "method", "formula", "experiment", "limitation")
        pillar_ids: dict[str, str] = {}
        for idx, pk in enumerate(pillar_keys):
            pid = f"n_pillar_{pk}"
            pillar_ids[pk] = pid
            nodes[pid] = _make_node(
                pid,
                parent_id=root_id,
                order=idx,
                title=_PILLAR_META[pk]["en" if is_en else "zh"],
                kind=pk,
                provenance="skeleton",
            )

        summary_map = {
            "problem": str(summary.get("problem") or ""),
            "method": str(summary.get("method") or ""),
            "experiment": str(summary.get("results") or ""),
            "limitation": str(summary.get("limitations") or ""),
        }
        for pk, txt in summary_map.items():
            for c_idx, sent in enumerate(_split_sentences_compact(txt, limit=3)):
                cid = f"n_sum_{pk}_{c_idx}"
                heading, detail = _concise_heading_from_sentence(sent)
                nodes[cid] = _make_node(
                    cid,
                    parent_id=pillar_ids[pk],
                    order=c_idx,
                    title=heading,
                    summary=detail,
                    kind=pk,
                    provenance="skeleton",
                )

        # Link saved formula notes directly under formula pillar
        for f_idx, fn in enumerate(assets["formulas"][:8]):
            fid = f"n_fn_{fn['id']}"
            latex_line = _clean_text(fn.get("latex"), 72)
            title_txt = f"${latex_line}$" if latex_line and "$" not in latex_line else (latex_line or f"Formula P.{fn.get('pageNum', 1)}")
            nodes[fid] = _make_node(
                fid,
                parent_id=pillar_ids["formula"],
                order=f_idx,
                title=title_txt,
                summary=_clean_text(fn.get("explanation"), 220),
                kind="formula",
                provenance="note",
                page_start=_clean_int(fn.get("pageNum")),
                page_end=_clean_int(fn.get("pageNum")),
                evidence={"pageNum": _clean_int(fn.get("pageNum")) or 1, "quote": "", "verified": False},
                attached_refs=[_asset_to_ref("formula", fn)],
            )

        # Supplement empty pillars with TOC section hints
        for t_idx, item in enumerate(toc_items[:24]):
            pk = _classify_heading_to_pillar(item["title"])
            existing_children = [n for n in nodes.values() if n["parentId"] == pillar_ids[pk]]
            if len(existing_children) >= 4:
                continue
            tid_node = f"n_toc_{t_idx}"
            pnum = _clean_int(item.get("pageNum")) or 1
            nodes[tid_node] = _make_node(
                tid_node,
                parent_id=pillar_ids[pk],
                order=len(existing_children),
                title=_clean_text(item["title"], 90),
                kind=pk,
                provenance="skeleton",
                page_start=pnum,
                page_end=pnum,
                evidence={"pageNum": pnum, "quote": "", "verified": True, "ny": None},
            )

    elif tid == "toc":
        # Compute page spans between consecutive TOC headings
        enriched: list[dict[str, Any]] = []
        for idx, item in enumerate(toc_items):
            pstart = _clean_int(item.get("pageNum")) or 1
            pend = page_count
            if idx + 1 < len(toc_items):
                next_p = _clean_int(toc_items[idx + 1].get("pageNum")) or pstart
                pend = max(pstart, next_p if next_p == pstart else next_p - 1)
            enriched.append({**item, "pageStart": pstart, "pageEnd": pend})

        stack: list[tuple[int, str]] = [(0, root_id)]
        toc_node_ids: list[str] = []
        for idx, item in enumerate(enriched):
            lvl = max(1, min(4, int(item.get("level") or 1)))
            while len(stack) > 1 and stack[-1][0] >= lvl:
                stack.pop()
            parent_id = stack[-1][1]
            nid = f"n_toc_{idx + 1}"
            sibling_cnt = sum(1 for n in nodes.values() if n["parentId"] == parent_id)
            pstart = item["pageStart"]
            nodes[nid] = _make_node(
                nid,
                parent_id=parent_id,
                order=sibling_cnt,
                title=_clean_text(item["title"], 100),
                kind="section",
                provenance="skeleton",
                page_start=pstart,
                page_end=item["pageEnd"],
                evidence={"pageNum": pstart, "quote": "", "verified": True, "ny": None},
            )
            stack.append((lvl, nid))
            toc_node_ids.append(nid)

        if not toc_node_ids:
            for pnum in range(1, min(page_count, 12) + 1):
                nid = f"n_pg_{pnum}"
                nodes[nid] = _make_node(
                    nid,
                    parent_id=root_id,
                    order=pnum - 1,
                    title=f"Page {pnum}" if is_en else f"第 {pnum} 页",
                    kind="section",
                    provenance="skeleton",
                    page_start=pnum,
                    page_end=pnum,
                    evidence={"pageNum": pnum, "quote": "", "verified": True},
                )

        # Link paper assets to deepest TOC node whose page span covers them
        def _attach_to_matching_toc(pnum: int | None, ref: dict[str, Any]) -> None:
            if not pnum:
                return
            candidates = [
                n for n in nodes.values()
                if n["id"] != root_id and n["pageStart"] and n["pageEnd"] and n["pageStart"] <= pnum <= n["pageEnd"]
            ]
            if not candidates:
                return
            target = candidates[-1]
            target["attachedRefs"] = _clean_attached_refs([*(target.get("attachedRefs") or []), ref])

        for ann in assets["annotations"]:
            _attach_to_matching_toc(_clean_int(ann.get("pageNum")), _asset_to_ref("annotation", ann))
        for fn in assets["formulas"]:
            _attach_to_matching_toc(_clean_int(fn.get("pageNum")), _asset_to_ref("formula", fn))
        for bm in assets["bookmarks"]:
            _attach_to_matching_toc(_clean_int(bm.get("pageNum")), _asset_to_ref("bookmark", bm))

    else:
        # 'notes' template: gather highlights, annotations, formula cards, stored notes & bookmarks
        grouped_items: list[tuple[int, str, str, str, dict[str, Any], dict[str, Any] | None]] = []
        for ann in assets["annotations"]:
            pnum = _clean_int(ann.get("pageNum")) or 1
            rects = ann.get("anchorRects") or ann.get("rects") or []
            ny = round(float(rects[0][1]), 4) if rects and isinstance(rects[0], list) and len(rects[0]) >= 2 else None
            title = _clean_text(ann.get("note") or ann.get("quote"), 72) or (f"Highlight P.{pnum}" if is_en else f"高亮 P.{pnum}")
            summ = _clean_text(ann.get("quote"), 240) if ann.get("note") else ""
            grouped_items.append(
                (pnum, "annotation", title, summ, _asset_to_ref("annotation", ann), {"pageNum": pnum, "quote": _clean_text(ann.get("quote"), 200), "verified": True, "ny": ny})
            )
        for fn in assets["formulas"]:
            pnum = _clean_int(fn.get("pageNum")) or 1
            latex_txt = _clean_text(fn.get("latex"), 72)
            title = f"${latex_txt}$" if latex_txt and "$" not in latex_txt else (latex_txt or f"Formula P.{pnum}")
            grouped_items.append(
                (pnum, "formula", title, _clean_text(fn.get("explanation"), 240), _asset_to_ref("formula", fn), {"pageNum": pnum, "quote": "", "verified": False, "ny": None})
            )
        for sn in assets["storedNotes"]:
            anchor = sn.get("anchor") if isinstance(sn.get("anchor"), dict) else {}
            pnum = (_clean_int(anchor.get("pageNum")) if anchor.get("source") == "pdf" else None) or 1
            title = _clean_text(sn.get("sourceLabel"), 72) or ("Translation / Note" if is_en else "精读笔记")
            grouped_items.append(
                (pnum, "note", title, _clean_text(sn.get("content"), 240), _asset_to_ref("stored_note", sn), {"pageNum": pnum, "quote": _clean_text(anchor.get("quote"), 200), "verified": bool(anchor.get("source") == "pdf"), "ny": None})
            )
        for bm in assets["bookmarks"]:
            pnum = _clean_int(bm.get("pageNum")) or 1
            title = _clean_text(bm.get("label"), 72) or (f"Bookmarked Page {pnum}" if is_en else f"关键页 P.{pnum}")
            grouped_items.append(
                (pnum, "note", title, "", _asset_to_ref("bookmark", bm), {"pageNum": pnum, "quote": "", "verified": True, "ny": 0.05})
            )

        if not grouped_items:
            nodes["n_empty_notes"] = _make_node(
                "n_empty_notes",
                parent_id=root_id,
                order=0,
                title="No highlights or notes yet" if is_en else "暂未记录批注、公式或笔记",
                summary="Highlight text in the PDF, snip formulas with Alt+Q, or attach notes from the right panel." if is_en else "在左侧 PDF 划选高亮/批注、按 Alt+Q 框选公式或保存译文后，可在此自动聚拢成复习导图。",
                kind="note",
                provenance="skeleton",
            )
        else:
            grouped_items.sort(key=lambda x: x[0])
            page_groups: dict[int, str] = {}
            for idx, (pnum, k, title, summ, ref, ev) in enumerate(grouped_items):
                if pnum not in page_groups:
                    gid = f"n_note_pg_{pnum}"
                    page_groups[pnum] = gid
                    nodes[gid] = _make_node(
                        gid,
                        parent_id=root_id,
                        order=len(page_groups) - 1,
                        title=f"Page {pnum}" if is_en else f"第 {pnum} 页笔记",
                        kind="section",
                        provenance="skeleton",
                        page_start=pnum,
                        page_end=pnum,
                        evidence={"pageNum": pnum, "quote": "", "verified": True, "ny": 0.02},
                    )
                parent_gid = page_groups[pnum]
                cid = f"n_note_item_{idx}"
                sib_cnt = sum(1 for n in nodes.values() if n["parentId"] == parent_gid)
                nodes[cid] = _make_node(
                    cid,
                    parent_id=parent_gid,
                    order=sib_cnt,
                    title=title,
                    summary=summ,
                    kind="formula" if k == "formula" else "note",
                    provenance="note",
                    user_locked=True,
                    page_start=pnum,
                    page_end=pnum,
                    evidence=ev,
                    attached_refs=[ref],
                )

    return normalize_tree({"rootId": root_id, "nodes": nodes}, fallback_title=root_title)


# ---------- Page-Aware Section Chunking & Grounded AI Generation ----------


_INLINE_REF_START_RE = re.compile(
    r"(?i)(?:^|\s)(?:\d+\.?\s*)?(?:references|bibliography|参考文献)\s+(?=\[1\]|\[\d+\]\s+[A-Z]|1\.\s+[A-Z])"
)


def _strip_reference_pages(pages: list[tuple[int, str]]) -> list[tuple[int, str]]:
    total = len(pages)
    if total == 0:
        return []
    out: list[tuple[int, str]] = []
    cutoff_page = max(2, int(total * 0.4))
    stopped = False
    for pnum, txt in pages:
        if stopped:
            continue
        body = txt
        if total >= 3 and pnum >= cutoff_page:
            m = matrix_service._REF_HEADING_RE.search(body) or _INLINE_REF_START_RE.search(body)
            if m:
                before = body[: m.start()].strip()
                if before:
                    out.append((pnum, before))
                stopped = True
                continue
        if body.strip():
            out.append((pnum, body.strip()))
    return out or pages


def _trim_chunk_cleanly(text: str, budget: int) -> str:
    if len(text) <= budget:
        return text
    head = text[:budget]
    for sep in ("\n\n", "。", ". ", "\n", " "):
        idx = head.rfind(sep)
        if idx >= int(budget * 0.6):
            safe = matrix_service._trim_unbalanced_inline_math(head[: idx + (0 if sep == "\n\n" else len(sep))])
            return safe.strip()
    return matrix_service._trim_unbalanced_inline_math(head).strip()


def build_mindmap_chunks(
    paper: dict[str, Any],
    pdf_path: Path | None,
    *,
    is_cloud: bool,
    focus_page_range: tuple[int, int] | None = None,
) -> list[dict[str, Any]]:
    """Build page-tagged, formula-safe context chunks without arbitrary tail truncation."""
    raw_pages = matrix_service.read_pdf_pages_text(paper, pdf_path)
    pages = _strip_reference_pages(raw_pages)
    if not pages:
        return []

    if focus_page_range is not None:
        p0, p1 = focus_page_range
        lo = max(1, p0 - 1)
        hi = p1 + 1
        focused = [(p, t) for p, t in pages if lo <= p <= hi]
        if focused:
            pages = focused

    toc_items = _filter_non_ref_toc(_extract_toc_with_fallback(paper, pdf_path))
    top_toc = [item for item in toc_items if int(item.get("level") or 1) == 1]

    # Single-pass full context for typical papers on cloud routes (prefix-cache friendly)
    full_tagged = "\n\n".join(f"[PAGE {p}]\n{t}" for p, t in pages)
    if is_cloud and len(full_tagged) <= 92000:
        return [
            {
                "title": "Full Paper",
                "pageStart": pages[0][0],
                "pageEnd": pages[-1][0],
                "text": full_tagged,
            }
        ]

    # Group pages by top-level TOC sections (or 2-page windows when TOC absent)
    raw_chunks: list[dict[str, Any]] = []
    if len(top_toc) >= 2 and focus_page_range is None:
        page_dict = dict(pages)
        for idx, item in enumerate(top_toc):
            ps = max(pages[0][0], _clean_int(item.get("pageNum")) or pages[0][0])
            pe = (
                max(ps, (_clean_int(top_toc[idx + 1].get("pageNum")) or pages[-1][0]) - 1)
                if idx + 1 < len(top_toc)
                else pages[-1][0]
            )
            seg_pages = [(p, page_dict[p]) for p in range(ps, pe + 1) if p in page_dict]
            if not seg_pages:
                continue
            txt = "\n\n".join(f"[PAGE {p}]\n{t}" for p, t in seg_pages)
            raw_chunks.append({"title": item["title"], "pageStart": seg_pages[0][0], "pageEnd": seg_pages[-1][0], "text": txt})
    else:
        step = 2 if not is_cloud else 4
        for i in range(0, len(pages), step):
            grp = pages[i : i + step]
            txt = "\n\n".join(f"[PAGE {p}]\n{t}" for p, t in grp)
            raw_chunks.append(
                {
                    "title": f"Pages {grp[0][0]}–{grp[-1][0]}",
                    "pageStart": grp[0][0],
                    "pageEnd": grp[-1][0],
                    "text": txt,
                }
            )

    if not raw_chunks:
        raw_chunks = [
            {
                "title": "Full Paper",
                "pageStart": pages[0][0],
                "pageEnd": pages[-1][0],
                "text": _trim_chunk_cleanly(full_tagged, 42000 if is_cloud else 6500),
            }
        ]

    # Coalesce adjacent chunks to stay within chunk count caps (<=7 local, <=4 cloud)
    max_chunks = 4 if is_cloud else 7
    per_chunk_budget = 42000 if is_cloud else 6500
    while len(raw_chunks) > max_chunks:
        # Merge the smallest adjacent pair
        best_idx = 0
        best_len = len(raw_chunks[0]["text"]) + len(raw_chunks[1]["text"])
        for i in range(1, len(raw_chunks) - 1):
            pair_len = len(raw_chunks[i]["text"]) + len(raw_chunks[i + 1]["text"])
            if pair_len < best_len:
                best_len = pair_len
                best_idx = i
        a = raw_chunks[best_idx]
        b = raw_chunks[best_idx + 1]
        merged = {
            "title": f"{a['title']} / {b['title']}"[:90],
            "pageStart": min(a["pageStart"], b["pageStart"]),
            "pageEnd": max(a["pageEnd"], b["pageEnd"]),
            "text": f"{a['text']}\n\n{b['text']}",
        }
        raw_chunks[best_idx : best_idx + 2] = [merged]

    for c in raw_chunks:
        c["text"] = _trim_chunk_cleanly(c["text"], per_chunk_budget)
    return raw_chunks


async def _call_json_llm(
    provider, paper_id,
    client: Any,
    model_name: str,
    temperature: float,
    system_prompt: str,
    user_prompt: str,
    is_cloud: bool,
) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "model": model_name,
        "temperature": temperature,
        "max_tokens": 2600,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }
    if is_cloud:
        kwargs["response_format"] = {"type": "json_object"}

    try:
        resp = await chat_create(client, task_key='mindmap', provider=provider, paper_id=paper_id, **kwargs)
    except Exception as exc:
        # Some OpenAI-compatible gateways reject response_format
        if "response_format" in kwargs and "response_format" in str(exc).lower():
            kwargs.pop("response_format", None)
            resp = await chat_create(client, task_key='mindmap', provider=provider, paper_id=paper_id, **kwargs)
        else:
            raise

    raw = resp.choices[0].message.content or ""
    try:
        return llm_router._extract_json_object(raw)
    except ValueError:
        repair_messages = [
            {"role": "system", "content": "Convert the content below into one strictly valid JSON object only, preserving all keys and values."},
            {"role": "user", "content": raw[:12000]},
        ]
        repair_kwargs: dict[str, Any] = {
            "model": model_name,
            "temperature": 0.0,
            "max_tokens": 2600,
            "messages": repair_messages,
        }
        if is_cloud:
            repair_kwargs["response_format"] = {"type": "json_object"}
        resp2 = await chat_create(client, task_key='mindmap', provider=provider, paper_id=paper_id, **repair_kwargs)
        return llm_router._extract_json_object(resp2.choices[0].message.content or "")


def _is_preserved_user_node(node: dict[str, Any]) -> bool:
    return bool(
        node.get("userLocked")
        or node.get("provenance") in {"user", "note"}
        or (node.get("attachedRefs") or [])
    )


def merge_preserving_user_edits(
    old_tree: dict[str, Any] | None,
    new_tree: dict[str, Any],
    *,
    is_en: bool = False,
) -> tuple[dict[str, Any], int]:
    """Keep user-edited, locked, and note-attached nodes when regenerating AI branches."""
    if not old_tree or not isinstance(old_tree.get("nodes"), dict):
        return new_tree, 0

    old_nodes: dict[str, dict[str, Any]] = old_tree["nodes"]
    old_root = str(old_tree.get("rootId") or "n_root")
    new_nodes: dict[str, dict[str, Any]] = {k: dict(v) for k, v in (new_tree.get("nodes") or {}).items()}
    new_root = str(new_tree.get("rootId") or "n_root")

    # Preserve root custom summary/lock if user edited root
    if old_root in old_nodes and old_nodes[old_root].get("userLocked") and new_root in new_nodes:
        new_nodes[new_root]["title"] = old_nodes[old_root]["title"]
        new_nodes[new_root]["summary"] = old_nodes[old_root]["summary"]
        new_nodes[new_root]["userLocked"] = True

    preserved_ids = {
        nid for nid, n in old_nodes.items()
        if nid != old_root and _is_preserved_user_node(n)
    }
    if not preserved_ids:
        return normalize_tree({"rootId": new_root, "nodes": new_nodes}), 0

    # Also keep ancestors of preserved nodes only if needed, or find best matching parent in new_tree
    def _find_matching_parent(old_parent_id: str | None, old_kind: str) -> str:
        if old_parent_id and old_parent_id in new_nodes:
            return old_parent_id
        if old_parent_id and old_parent_id in old_nodes:
            p_title = old_nodes[old_parent_id]["title"].strip().lower()
            for candidate in new_nodes.values():
                if candidate["title"].strip().lower() == p_title:
                    return candidate["id"]
        for candidate in new_nodes.values():
            if candidate["parentId"] == new_root and candidate["kind"] == old_kind:
                return candidate["id"]
        return ""

    preserved_bucket_id = "n_preserved_user_branch"
    created_bucket = False
    preserved_count = 0
    remapped_ids: dict[str, str] = {}

    def _old_depth(nid: str) -> int:
        d = 0
        cur: str | None = nid
        seen: set[str] = set()
        while cur and cur != old_root and cur in old_nodes and cur not in seen:
            seen.add(cur)
            cur = old_nodes[cur].get("parentId")
            d += 1
        return d

    # Topological parent-before-child ordering so nested user subtrees stay linked
    ordered_preserved = sorted(
        [old_nodes[nid] for nid in preserved_ids],
        key=lambda n: (_old_depth(n["id"]), int(n.get("order") or 0), n["id"]),
    )
    for item in ordered_preserved:
        old_nid = item["id"]
        nid = old_nid
        if nid in new_nodes:
            # Replace AI collision with locked node unless ID was a structural pillar
            if nid.startswith("n_pillar_"):
                new_nodes[nid]["title"] = item["title"]
                new_nodes[nid]["summary"] = item["summary"]
                new_nodes[nid]["userLocked"] = True
                new_nodes[nid]["attachedRefs"] = _clean_attached_refs(
                    [*(new_nodes[nid].get("attachedRefs") or []), *(item.get("attachedRefs") or [])]
                )
                remapped_ids[old_nid] = nid
                preserved_count += 1
                continue
            nid = f"{nid}_usr_{uuid.uuid4().hex[:4]}"

        remapped_ids[old_nid] = nid
        copy_node = dict(item)
        copy_node["id"] = nid
        old_pid = item.get("parentId")
        mapped_pid = remapped_ids.get(old_pid, old_pid) if old_pid else None
        if mapped_pid and mapped_pid in new_nodes:
            copy_node["parentId"] = mapped_pid
        else:
            target_pid = _find_matching_parent(old_pid, item.get("kind", "note"))
            if target_pid:
                copy_node["parentId"] = target_pid
            else:
                if not created_bucket:
                    new_nodes[preserved_bucket_id] = _make_node(
                        preserved_bucket_id,
                        parent_id=new_root,
                        order=999,
                        title="Preserved Notes & Edits" if is_en else "已保留的手工与笔记分支",
                        kind="note",
                        provenance="user",
                        user_locked=True,
                    )
                    created_bucket = True
                copy_node["parentId"] = preserved_bucket_id
        new_nodes[nid] = copy_node
        preserved_count += 1

    merged_tree = normalize_tree({"rootId": new_root, "nodes": new_nodes})
    return merged_tree, preserved_count


def _ingest_ai_nodes(
    tree: dict[str, Any],
    items: list[dict[str, Any]],
    *,
    template_id: str,
    focus_node_id: str | None = None,
) -> dict[str, Any]:
    nodes = {k: dict(v) for k, v in (tree.get("nodes") or {}).items()}
    root_id = str(tree.get("rootId") or "n_root")

    if focus_node_id and focus_node_id in nodes:
        parent_default = focus_node_id
        default_kind = nodes[focus_node_id].get("kind") or "section"
        for idx, raw in enumerate(items[:8]):
            if not isinstance(raw, dict):
                continue
            title = _clean_text(raw.get("title"), 90)
            if not title:
                continue
            nid = f"n_ai_{uuid.uuid4().hex[:8]}"
            pnum = _clean_int(raw.get("pageNum"))
            quote = _clean_text(raw.get("quote"), 320)
            nodes[nid] = _make_node(
                nid,
                parent_id=parent_default,
                order=100 + idx,
                title=title,
                summary=_clean_text(raw.get("summary"), 360),
                kind=str(raw.get("kind") or default_kind),
                provenance="ai",
                page_start=pnum,
                page_end=pnum,
                evidence={"pageNum": pnum or 1, "quote": quote, "verified": False} if (pnum or quote) else None,
            )
        return normalize_tree({"rootId": root_id, "nodes": nodes})

    # Full template ingestion: replace non-locked AI/skeleton leaves under matching pillars/sections
    def _find_pillar_or_section(item_kind: str, sec_hint: str = "") -> str:
        if template_id == "logic":
            pk = item_kind if item_kind in _PILLAR_META else "method"
            pid = f"n_pillar_{pk}"
            if pid in nodes:
                return pid
        if sec_hint:
            low_h = sec_hint.lower()
            for n in nodes.values():
                if n["id"] != root_id and low_h in n["title"].lower():
                    return n["id"]
        for n in nodes.values():
            if n["parentId"] == root_id:
                return n["id"]
        return root_id

    for idx, raw in enumerate(items[:40]):
        if not isinstance(raw, dict):
            continue
        title = _clean_text(raw.get("title"), 90)
        if not title:
            continue
        kind = str(raw.get("kind") or "method").strip().lower()
        if kind not in VALID_KINDS or kind == "root":
            kind = "method"
        parent_id = _find_pillar_or_section(kind, _clean_text(raw.get("sectionTitle"), 80))
        nid = f"n_ai_{uuid.uuid4().hex[:8]}"
        pnum = _clean_int(raw.get("pageNum"))
        quote = _clean_text(raw.get("quote"), 320)
        nodes[nid] = _make_node(
            nid,
            parent_id=parent_id,
            order=100 + idx,
            title=title,
            summary=_clean_text(raw.get("summary"), 360),
            kind=kind,
            provenance="ai",
            page_start=pnum,
            page_end=pnum,
            evidence={"pageNum": pnum or 1, "quote": quote, "verified": False} if (pnum or quote) else None,
        )
        # Optional nested children array (1 level deeper)
        sub_items = raw.get("children")
        if isinstance(sub_items, list):
            for c_idx, child in enumerate(sub_items[:5]):
                if not isinstance(child, dict):
                    continue
                ctitle = _clean_text(child.get("title"), 90)
                if not ctitle:
                    continue
                cid = f"n_ai_{uuid.uuid4().hex[:8]}"
                cp = _clean_int(child.get("pageNum")) or pnum
                cq = _clean_text(child.get("quote"), 320)
                nodes[cid] = _make_node(
                    cid,
                    parent_id=nid,
                    order=c_idx,
                    title=ctitle,
                    summary=_clean_text(child.get("summary"), 320),
                    kind=str(child.get("kind") or kind),
                    provenance="ai",
                    page_start=cp,
                    page_end=cp,
                    evidence={"pageNum": cp or 1, "quote": cq, "verified": False} if (cp or cq) else None,
                )

    return normalize_tree({"rootId": root_id, "nodes": nodes})


def _strip_unlocked_skeleton_leaves(tree: dict[str, Any], template_id: str) -> dict[str, Any]:
    """Keep root + pillars (for logic) or TOC headers (for toc) while clearing placeholder skeleton leaves before AI fill."""
    root_id = str(tree.get("rootId") or "n_root")
    nodes = tree.get("nodes") or {}
    kept: dict[str, dict[str, Any]] = {}
    for nid, n in nodes.items():
        if nid == root_id or _is_preserved_user_node(n):
            kept[nid] = dict(n)
        elif template_id == "logic" and nid.startswith("n_pillar_"):
            kept[nid] = dict(n)
        elif template_id == "toc" and n.get("provenance") == "skeleton":
            kept[nid] = dict(n)
    return normalize_tree({"rootId": root_id, "nodes": kept})


async def stream_generate_mindmap(
    paper_id: str,
    *,
    template_id: str = "logic",
    lang: str = "zh-CN",
    focus_node_id: str | None = None,
    preserve_locked: bool = True,
    is_disconnected: Callable[[], Awaitable[bool]] | None = None,
) -> AsyncGenerator[dict[str, Any], None]:
    """Two-stage grounded mind map generator emitting SSE progress events."""
    paper = db.get_paper_internal(paper_id)
    if not paper:
        yield {"type": "error", "message": "论文不存在", "retryable": False}
        return

    tid = template_id if template_id in mindmap_repo.VALID_TEMPLATES else "logic"
    is_en = lang == "en"
    route, provider, is_cloud = llm_router._resolve_route("mindmap")
    client = llm_router._make_client(provider)
    model_name = str(route.get("modelName") or "AI")
    model_label = f"{provider['name']} / {model_name}"
    pdf_path = reader_service.resolve_paper_pdf_path(paper, PDF_DIR)
    paper_hash = str(paper.get("fileHash") or "")
    paper_title = _clean_text(paper.get("shortTitle") or paper.get("title"), 120)

    existing = mindmap_repo.get_mindmap(paper_id, tid)
    skeleton_tree = build_zero_ai_skeleton(paper_id, tid, lang=lang)
    base_old_tree = existing["tree"] if (existing and preserve_locked) else None

    if not focus_node_id:
        working_tree = _strip_unlocked_skeleton_leaves(skeleton_tree, tid)
        skeleton_map = mindmap_repo.upsert_mindmap(
            paper_id,
            tid,
            title=paper_title,
            tree=skeleton_tree,
            source_file_hash=paper_hash,
            model_used="",
            gen_status="generating",
            snapshot_reason="pre_ai_regen" if existing else None,
        )
        yield {"type": "skeleton", "mindmap": skeleton_map}
    else:
        working_tree = existing["tree"] if existing else skeleton_tree
        if focus_node_id not in (working_tree.get("nodes") or {}):
            yield {"type": "error", "message": "目标分支节点不存在", "retryable": False}
            return

    focus_range: tuple[int, int] | None = None
    focus_node = (working_tree.get("nodes") or {}).get(focus_node_id) if focus_node_id else None
    if focus_node:
        p0 = _clean_int(focus_node.get("pageStart")) or 1
        p1 = _clean_int(focus_node.get("pageEnd")) or p0
        focus_range = (p0, max(p0, p1))

    chunks = build_mindmap_chunks(paper, pdf_path, is_cloud=is_cloud, focus_page_range=focus_range)
    if not chunks:
        yield {"type": "error", "message": "当前论文缺少可解析的正文文本", "retryable": False}
        return

    yield {
        "type": "stage",
        "message": "Analyzing paper structure with page grounding…" if is_en else f"正在用 {model_name} 分段提炼可溯源思维导图…",
        "progress": 0.1,
    }

    if is_en:
        lang_rule = "Use English at all depths, translating source headings as needed. Write concise node titles (<= 8 words) and 1-sentence summaries in academic English. Inline math may use $...$."
    else:
        lang_rule = "所有层级的节点（含子节点和分支扩展）都要将英文段落标题意译为中文，禁止直接复制英文标题。title 必须使用简明简体中文（不超过 18 字），summary 用 1 句精炼中文概括要点（可保留专业缩写与 $...$ 行内公式）。"

    sys_prompt = (
        "You are a rigorous scientific paper analyst building a grounded mind map.\n"
        "Strict anti-hallucination rules:\n"
        "1. Only extract facts directly stated in the given [PAGE N] text.\n"
        "2. Every node MUST include integer `pageNum` (from [PAGE N]) and a verbatim `quote` substring (12-200 chars copied directly from that page's text).\n"
        "3. Never fabricate metrics, datasets, or page numbers.\n"
        f"4. {lang_rule}\n"
        "5. Return ONE valid JSON object only."
    )

    total_chunks = len(chunks)
    warnings: list[str] = []

    for idx, chunk in enumerate(chunks):
        if is_disconnected and await is_disconnected():
            return

        if focus_node:
            user_prompt = (
                f"Paper Title: {paper_title}\n"
                f"Target Branch to Expand: \"{focus_node['title']}\" ({focus_node.get('summary', '')})\n"
                "Extract 3 to 5 deeper, non-redundant grounded child nodes explaining mechanisms, equations, or findings under this branch.\n"
                'JSON schema: {"nodes": [{"title": "...", "summary": "...", "kind": "problem|method|formula|experiment|limitation", "pageNum": 3, "quote": "verbatim excerpt"}]}\n\n'
                f"Excerpt ({chunk['title']}):\n{chunk['text']}"
            )
        else:
            user_prompt = (
                f"Paper Title: {paper_title}\n"
                f"Section Range: {chunk['title']} (Pages {chunk['pageStart']}-{chunk['pageEnd']})\n"
                f"Template Mode: {tid}\n"
                "Extract the key logical nodes from this excerpt (3 to 8 top nodes, each optionally with 1-3 nested children).\n"
                'JSON schema: {"nodes": [{"title": "...", "summary": "...", "kind": "problem|method|formula|experiment|limitation", "sectionTitle": "optional matching section", "pageNum": 3, "quote": "verbatim excerpt", "children": [{"title": "...", "summary": "...", "kind": "method", "pageNum": 3, "quote": "verbatim excerpt"}]}]}\n\n'
                f"Excerpt:\n{chunk['text']}"
            )

        try:
            parsed = await _call_json_llm(
                provider, paper_id,
                client,
                model_name,
                float(route.get("temperature") or 0.15),
                sys_prompt,
                user_prompt,
                is_cloud=is_cloud,
            )
            extracted = parsed.get("nodes") if isinstance(parsed, dict) else []
            if isinstance(extracted, list) and extracted:
                working_tree = _ingest_ai_nodes(
                    working_tree,
                    extracted,
                    template_id=tid,
                    focus_node_id=focus_node_id,
                )
                working_tree, _ = verify_and_locate_nodes(working_tree, paper, pdf_path)
        except Exception as exc:
            warnings.append(f"{chunk['title']}: {exc}")

        if idx + 1 < total_chunks:
            interim = mindmap_repo.upsert_mindmap(
                paper_id,
                tid,
                title=paper_title,
                tree=working_tree,
                source_file_hash=paper_hash,
                model_used=model_label,
                gen_status="generating",
            )
            yield {
                "type": "branch_ready",
                "sectionTitle": chunk["title"],
                "doneChunks": idx + 1,
                "totalChunks": total_chunks,
                "mindmap": interim,
            }

    if is_disconnected and await is_disconnected():
        return

    preserved_count = 0
    if not focus_node_id:
        # If every chunk failed and no AI nodes were produced, fall back gracefully to zero-AI skeleton
        has_ai = any(n.get("provenance") == "ai" for n in (working_tree.get("nodes") or {}).values())
        if not has_ai:
            working_tree = skeleton_tree
            if warnings:
                yield {
                    "type": "error",
                    "message": f"AI 抽取未返回有效节点，已保留零 AI 骨架（{warnings[0]}）",
                    "retryable": True,
                }
                mindmap_repo.upsert_mindmap(
                    paper_id,
                    tid,
                    title=paper_title,
                    tree=skeleton_tree,
                    source_file_hash=paper_hash,
                    model_used="",
                    gen_status="skeleton",
                )
                return

        if base_old_tree is not None:
            working_tree, preserved_count = merge_preserving_user_edits(base_old_tree, working_tree, is_en=is_en)

    verified_tree, stats = verify_and_locate_nodes(working_tree, paper, pdf_path)
    saved = mindmap_repo.upsert_mindmap(
        paper_id,
        tid,
        title=paper_title,
        tree=verified_tree,
        source_file_hash=paper_hash,
        model_used=model_label,
        gen_status="ready",
    )
    yield {
        "type": "done",
        "mindmap": saved,
        "warnings": warnings,
        "stats": {
            "totalNodes": len(verified_tree.get("nodes") or {}),
            "verifiedNodes": stats["verifiedNodes"],
            "unverifiedNodes": stats["unverifiedNodes"],
            "preservedUserNodes": preserved_count,
        },
    }


# ---------- Exporters (Markdown / FreeMind .mm / OPML / JSON) ----------


def _children_index(tree: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    nodes = tree.get("nodes") or {}
    idx: dict[str, list[dict[str, Any]]] = {nid: [] for nid in nodes}
    for nid, n in nodes.items():
        pid = n.get("parentId")
        if pid and pid in idx:
            idx[pid].append(n)
    for pid in idx:
        idx[pid].sort(key=lambda x: (int(x.get("order") or 0), x["id"]))
    return idx


def export_mindmap(
    mindmap: dict[str, Any],
    paper: dict[str, Any],
    fmt: str,
) -> tuple[bytes, str, str]:
    """Export mindmap to md | mm | opml | json. Returns (content_bytes, media_type, ext)."""
    tree = mindmap.get("tree") or {"rootId": "n_root", "nodes": {}}
    root_id = str(tree.get("rootId") or "n_root")
    nodes = tree.get("nodes") or {}
    children_map = _children_index(tree)
    root = nodes.get(root_id)
    paper_title = str(paper.get("title") or mindmap.get("title") or "MindMap")

    if fmt == "json":
        payload = {
            "exportedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "paper": {
                "id": paper.get("id"),
                "title": paper.get("title"),
                "authors": paper.get("authors") or [],
                "year": paper.get("year"),
                "venue": paper.get("venue"),
                "arxivId": paper.get("arxivId"),
                "doi": paper.get("doi"),
            },
            "mindmap": mindmap,
        }
        return json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"), "application/json; charset=utf-8", "json"

    if fmt == "md":
        lines: list[str] = [f"# {root['title'] if root else paper_title}", ""]
        if root and root.get("summary"):
            lines.append(f"> {root['summary']}")
            lines.append("")

        def _walk_md(nid: str, depth: int) -> None:
            for child in children_map.get(nid, []):
                indent = "  " * depth
                ev = child.get("evidence") if isinstance(child.get("evidence"), dict) else None
                page_tag = ""
                if ev and ev.get("pageNum"):
                    mark = "" if ev.get("verified") else " · 待核验"
                    page_tag = f" `[P.{ev['pageNum']}{mark}]`"
                elif child.get("pageStart"):
                    p0, p1 = child["pageStart"], child.get("pageEnd") or child["pageStart"]
                    page_tag = f" `[P.{p0}]`" if p0 == p1 else f" `[P.{p0}-{p1}]`"
                lines.append(f"{indent}- **{child['title']}**{page_tag}")
                if child.get("summary"):
                    lines.append(f"{indent}  - {child['summary']}")
                if ev and ev.get("quote"):
                    lines.append(f"{indent}  > {ev['quote']}")
                refs = child.get("attachedRefs") or []
                if refs:
                    ref_txt = " / ".join(r.get("label") or r["id"] for r in refs)
                    lines.append(f"{indent}  - 关联笔记: {ref_txt}")
                _walk_md(child["id"], depth + 1)

        if root:
            _walk_md(root_id, 0)
        return "\n".join(lines).encode("utf-8"), "text/markdown; charset=utf-8", "md"

    if fmt == "mm":
        xml_lines: list[str] = ['<?xml version="1.0" encoding="UTF-8"?>', '<map version="1.0.1">']

        def _walk_mm(nid: str, level: int) -> None:
            n = nodes.get(nid)
            if not n:
                return
            pad = "  " * level
            ev = n.get("evidence") if isinstance(n.get("evidence"), dict) else None
            label = n["title"]
            if ev and ev.get("pageNum"):
                label = f"{label} [P.{ev['pageNum']}]"
            pos_attr = ""
            if level == 2:
                siblings = children_map.get(n.get("parentId") or root_id, [])
                half = max(1, (len(siblings) + 1) // 2)
                pos_attr = ' POSITION="right"' if int(n.get("order") or 0) < half else ' POSITION="left"'
            xml_lines.append(f"{pad}<node TEXT={xml_quoteattr(label)}{pos_attr}>")
            note_parts = [p for p in [n.get("summary") or "", f"Quote: {ev['quote']}" if ev and ev.get("quote") else ""] if p]
            if note_parts:
                note_html = "<br/>".join(xml_escape(p) for p in note_parts)
                xml_lines.append(
                    f'{pad}  <richcontent TYPE="NOTE"><html><body><p>{note_html}</p></body></html></richcontent>'
                )
            for c in children_map.get(nid, []):
                _walk_mm(c["id"], level + 1)
            xml_lines.append(f"{pad}</node>")

        if root:
            _walk_mm(root_id, 1)
        xml_lines.append("</map>")
        return "\n".join(xml_lines).encode("utf-8"), "application/xml; charset=utf-8", "mm"

    # opml
    opml_lines: list[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<opml version="2.0">',
        f"  <head><title>{xml_escape(root['title'] if root else paper_title)}</title></head>",
        "  <body>",
    ]

    def _walk_opml(nid: str, level: int) -> None:
        n = nodes.get(nid)
        if not n:
            return
        pad = "  " * level
        ev = n.get("evidence") if isinstance(n.get("evidence"), dict) else None
        text_val = n["title"] + (f" [P.{ev['pageNum']}]" if ev and ev.get("pageNum") else "")
        note_parts = [p for p in [n.get("summary") or "", ev.get("quote") if ev else ""] if p]
        note_attr = f" _note={xml_quoteattr(' | '.join(note_parts))}" if note_parts else ""
        kids = children_map.get(nid, [])
        if kids:
            opml_lines.append(f"{pad}<outline text={xml_quoteattr(text_val)}{note_attr}>")
            for c in kids:
                _walk_opml(c["id"], level + 1)
            opml_lines.append(f"{pad}</outline>")
        else:
            opml_lines.append(f"{pad}<outline text={xml_quoteattr(text_val)}{note_attr} />")

    if root:
        _walk_opml(root_id, 2)
    opml_lines.extend(["  </body>", "</opml>"])
    return "\n".join(opml_lines).encode("utf-8"), "text/x-opml; charset=utf-8", "opml"
