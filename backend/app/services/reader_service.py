from __future__ import annotations

import re
import statistics
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any

import pymupdf as fitz

# ---------- Bounded Thread-Safe Caches ----------

_CACHE_LOCK = threading.Lock()
_CROP_CACHE: OrderedDict[tuple[Any, ...], bytes] = OrderedDict()
_ANCHOR_CACHE: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
_TOC_CACHE: OrderedDict[tuple[Any, ...], list[dict[str, Any]]] = OrderedDict()

_MAX_CROP_CACHE = 80
_MAX_ANCHOR_CACHE = 24
_MAX_TOC_CACHE = 32

_VALID_XREF_KINDS = {"fig", "table", "eq", "sec", "ref", "thm", "other"}

_ANNOTATION_RGB: dict[str, tuple[float, float, float]] = {
    "amber": (0.91, 0.79, 0.48),
    "sage": (0.61, 0.75, 0.62),
    "rose": (0.86, 0.63, 0.56),
}


def _file_sig(pdf_path: Path) -> tuple[str, int, int]:
    st = pdf_path.stat()
    return (str(pdf_path.resolve()), int(st.st_mtime_ns), int(st.st_size))


def _lru_put(cache: OrderedDict[Any, Any], key: Any, val: Any, max_size: int) -> None:
    cache[key] = val
    cache.move_to_end(key)
    while len(cache) > max_size:
        cache.popitem(last=False)


def resolve_paper_pdf_path(paper: dict[str, Any] | None, pdf_dir: Path) -> Path | None:
    if not paper:
        return None
    raw_fp = paper.get("filePath")
    if not raw_fp:
        return None
    cand = Path(str(raw_fp))
    if cand.is_file():
        return cand
    migrated = pdf_dir / cand.name
    if migrated.is_file():
        return migrated
    return None


# ---------- TOC Extraction (Native Bookmarks + Font/Heading Fallback) ----------

_NUMBERED_HEADING_RE = re.compile(
    r"^(?:(\d+(?:\.\d+){0,2})\.?\s+([A-Z\u4e00-\u9fff].{1,90})|([A-Z](?:\.\d+)*)\.?\s+([A-Z].{2,80}))$"
)
_KNOWN_TOP_HEADINGS = {
    "abstract",
    "introduction",
    "related work",
    "background",
    "methodology",
    "method",
    "approach",
    "experiments",
    "experiment",
    "experimental setup",
    "evaluation",
    "results",
    "discussion",
    "conclusion",
    "conclusions",
    "limitations",
    "acknowledgments",
    "acknowledgements",
    "references",
    "bibliography",
    "appendix",
    "supplementary material",
    "摘要",
    "引言",
    "相关工作",
    "方法",
    "实验",
    "结果与分析",
    "讨论",
    "结论",
    "参考文献",
    "附录",
}


def extract_pdf_toc(pdf_path: Path) -> list[dict[str, Any]]:
    sig = _file_sig(pdf_path)
    with _CACHE_LOCK:
        cached = _TOC_CACHE.get(sig)
        if cached is not None:
            _TOC_CACHE.move_to_end(sig)
            return cached

    items: list[dict[str, Any]] = []
    with fitz.open(str(pdf_path)) as doc:
        page_count = max(1, len(doc))
        raw_toc = doc.get_toc(simple=True)
        if raw_toc:
            for idx, entry in enumerate(raw_toc):
                if len(entry) < 3:
                    continue
                lvl = max(1, min(4, int(entry[0] or 1)))
                title = re.sub(r"\s+", " ", str(entry[1] or "")).strip()
                pnum = max(1, min(page_count, int(entry[2] or 1)))
                if not title:
                    continue
                items.append(
                    {
                        "id": f"toc-{idx + 1}",
                        "level": lvl,
                        "title": title[:140],
                        "pageNum": pnum,
                        "source": "bookmark",
                    }
                )
        else:
            # Heuristic fallback using body median font size + heading pattern
            sample_sizes: list[float] = []
            page_lines: list[tuple[int, str, float, bool]] = []
            scan_limit = min(page_count, 80)
            for p_idx in range(scan_limit):
                page = doc[p_idx]
                p_dict = page.get_text("dict")
                for block in p_dict.get("blocks", []):
                    if block.get("type") != 0:
                        continue
                    for line in block.get("lines", []):
                        spans = line.get("spans") or []
                        txt = "".join(str(s.get("text") or "") for s in spans)
                        clean_txt = re.sub(r"\s+", " ", txt).strip()
                        if not clean_txt:
                            continue
                        sizes = [
                            float(s.get("size") or 0.0)
                            for s in spans
                            if str(s.get("text") or "").strip()
                        ]
                        if not sizes:
                            continue
                        avg_size = sum(sizes) / len(sizes)
                        is_bold = any(bool(int(s.get("flags") or 0) & 16) for s in spans)
                        if p_idx < 12 and 6.5 <= avg_size <= 16.0 and len(clean_txt) >= 18:
                            sample_sizes.append(avg_size)
                        if len(clean_txt) <= 95:
                            page_lines.append((p_idx + 1, clean_txt, avg_size, is_bold))

            body_size = statistics.median(sample_sizes) if sample_sizes else 10.0
            seen_titles: set[tuple[int, str]] = set()
            for pnum, line_txt, fsize, is_bold in page_lines:
                lower = line_txt.lower().rstrip(":.")
                matched_level: int | None = None
                if lower in _KNOWN_TOP_HEADINGS and (
                    is_bold or fsize >= body_size * 0.98
                ):
                    matched_level = 1
                else:
                    m = _NUMBERED_HEADING_RE.match(line_txt)
                    if m and (is_bold or fsize >= body_size * 1.08):
                        # Reject obvious table/figure captions or dates
                        if not re.match(
                            r"^(?:fig|figure|table|tab|alg|theorem|lemma|step)\b",
                            lower,
                        ):
                            num_part = m.group(1) or m.group(3) or "1"
                            dot_count = num_part.count(".")
                            matched_level = min(3, 1 + dot_count)

                if matched_level is None:
                    continue
                dedup_key = (pnum, line_txt.lower())
                if dedup_key in seen_titles:
                    continue
                seen_titles.add(dedup_key)
                items.append(
                    {
                        "id": f"toc-{len(items) + 1}",
                        "level": matched_level,
                        "title": line_txt[:120],
                        "pageNum": pnum,
                        "source": "heuristic",
                    }
                )
                if len(items) >= 120:
                    break

    with _CACHE_LOCK:
        _lru_put(_TOC_CACHE, sig, items, _MAX_TOC_CACHE)
    return items


# ---------- Cross-Reference Anchors & Extraction (ZERO AI) ----------

_REF_SECTION_RE = re.compile(r"(?im)^\s*(?:\d+\.?\s*)?(references|bibliography|参考文献)\s*$")
_CAPTION_FIG_RE = re.compile(r"^\s*(?:Figure|Fig\.?)\s*(\d+[a-zA-Z]?)\s*[:.\s]")
_CAPTION_TAB_RE = re.compile(r"^\s*(?:Table|Tab\.?)\s*(\d+[a-zA-Z]?)\s*[:.\s]")
_CAPTION_THM_RE = re.compile(
    r"^\s*(?:Theorem|Lemma|Proposition|Corollary|Algorithm|Definition)\s*(\d+(?:\.\d+)?)\s*[:.\s]"
)
_REF_ENTRY_RE = re.compile(r"^\s*\[(\d{1,3})\]\s+(.+)$")
_EQ_NUM_RIGHT_RE = re.compile(r"\((\d+(?:\.\d+)?)\)\s*$")

_MENTION_FIG_RE = re.compile(r"\b(?:Figures?|Figs?\.?)\s+(\d+[a-zA-Z]?)\b")
_MENTION_TAB_RE = re.compile(r"\b(?:Tables?|Tabs?\.?)\s+(\d+[a-zA-Z]?)\b")
_MENTION_EQ_RE = re.compile(r"\b(?:Equations?|Eqs?\.?)\s*\(?(\d+(?:\.\d+)?)\)?")
_MENTION_SEC_RE = re.compile(r"\b(?:Sections?|Secs?\.?|§)\s*(\d+(?:\.\d+)*)\b")
_MENTION_THM_RE = re.compile(
    r"\b(?:Theorem|Lemma|Proposition|Algorithm|Definition)\s+(\d+(?:\.\d+)?)\b"
)
_MENTION_REF_RE = re.compile(r"\[(\d{1,3}(?:\s*,\s*\d{1,3}){0,4})\]")

_PREFIX_BEFORE_RE = re.compile(
    r"(Figures?|Figs?\.?|Tables?|Tabs?\.?|Equations?|Eqs?\.?|Sections?|Secs?\.?|Chapters?|Appendix|Theorems?|Thms?\.?|Lemmas?|Props?\.?|Propositions?|Algorithms?|Definitions?|图|表|公式|式)\s*$",
    re.IGNORECASE,
)


def _classify_label_kind(text: str, target_page: int, ref_start_page: int | None) -> str:
    low = text.strip().lower()
    if re.search(r"^(?:figs?\.?|figures?|图)", low):
        return "fig"
    if re.search(r"^(?:tabs?\.?|tables?|表)", low):
        return "table"
    if re.search(r"^(?:eqs?\.?|equations?|公式|式)", low) or re.match(r"^\(\d+(?:\.\d+)?\)$", low):
        return "eq"
    if re.search(r"^(?:secs?\.?|sections?|chapters?|appendix|§)", low):
        return "sec"
    if re.search(
        r"^(?:thms?\.?|theorems?|lemmas?|props?\.?|propositions?|algorithms?|definitions?|corollar)",
        low,
    ):
        return "thm"
    if re.match(r"^\[\d{1,3}(?:\s*,\s*\d{1,3})*\]$", low):
        return "ref"
    if ref_start_page is not None and target_page >= ref_start_page and re.match(r"^\d{1,3}$", low):
        return "ref"
    if re.search(r"\b(fig|figure)\b", low):
        return "fig"
    if re.search(r"\b(tab|table)\b", low):
        return "table"
    if re.search(r"\b(eq|equation)\b", low):
        return "eq"
    if re.search(r"\b(sec|section|appendix)\b", low):
        return "sec"
    return "other"


def _get_doc_anchors(doc: fitz.Document, sig: tuple[str, int, int]) -> dict[str, Any]:
    with _CACHE_LOCK:
        cached = _ANCHOR_CACHE.get(sig)
        if cached is not None:
            _ANCHOR_CACHE.move_to_end(sig)
            return cached

    anchors: dict[str, dict[str, tuple[int, float]]] = {
        "fig": {},
        "table": {},
        "eq": {},
        "thm": {},
        "sec": {},
        "ref": {},
    }
    ref_snippets: dict[str, str] = {}
    ref_start_page: int | None = None
    page_count = len(doc)

    for p_idx in range(page_count):
        page = doc[p_idx]
        p_rect = page.rect
        w = max(1.0, float(p_rect.width))
        h = max(1.0, float(p_rect.height))
        p_num = p_idx + 1

        blocks = page.get_text("blocks")
        # Sort top-to-bottom cleanly
        sorted_blocks = sorted(blocks, key=lambda b: (round(b[1], 1), round(b[0], 1)))

        in_ref_on_page = ref_start_page is not None and p_num >= ref_start_page
        active_ref_num: str | None = None
        active_ref_lines: list[str] = []

        def _flush_ref() -> None:
            nonlocal active_ref_num, active_ref_lines
            if active_ref_num and active_ref_lines:
                joined = re.sub(r"\s+", " ", " ".join(active_ref_lines)).strip()
                ref_snippets.setdefault(active_ref_num, joined[:280])
            active_ref_num = None
            active_ref_lines = []

        for blk in sorted_blocks:
            if len(blk) < 5 or (len(blk) >= 7 and blk[6] != 0):
                continue
            bx0, by0, bx1, by1, btext = float(blk[0]), float(blk[1]), float(blk[2]), float(blk[3]), str(blk[4] or "")
            ny = max(0.0, min(1.0, by0 / h))
            lines = [re.sub(r"\s+", " ", ln).strip() for ln in btext.splitlines() if ln.strip()]
            for line in lines:
                if _REF_SECTION_RE.match(line) and p_num >= max(1, int(page_count * 0.35)):
                    if ref_start_page is None:
                        ref_start_page = p_num
                    in_ref_on_page = True
                    continue

                if in_ref_on_page:
                    m_ref = _REF_ENTRY_RE.match(line)
                    if m_ref:
                        _flush_ref()
                        r_num = m_ref.group(1)
                        anchors["ref"].setdefault(r_num, (p_num, ny))
                        active_ref_num = r_num
                        active_ref_lines = [m_ref.group(2)]
                        continue
                    elif active_ref_num and len(active_ref_lines) < 3:
                        active_ref_lines.append(line)
                        continue
                    elif active_ref_num:
                        _flush_ref()

                m_fig = _CAPTION_FIG_RE.match(line)
                if m_fig:
                    anchors["fig"].setdefault(m_fig.group(1), (p_num, ny))
                m_tab = _CAPTION_TAB_RE.match(line)
                if m_tab:
                    anchors["table"].setdefault(m_tab.group(1), (p_num, ny))
                m_thm = _CAPTION_THM_RE.match(line)
                if m_thm:
                    anchors["thm"].setdefault(m_thm.group(1), (p_num, ny))
                m_sec = re.match(r"^\s*(\d+(?:\.\d+){0,2})\.?\s+[A-Z\u4e00-\u9fff].{1,75}$", line)
                if m_sec and not in_ref_on_page:
                    anchors["sec"].setdefault(m_sec.group(1), (p_num, ny))

                # Right-margin equation numbers like "(4)"
                if bx1 > w * 0.72 and len(line) <= 28:
                    m_eq = _EQ_NUM_RIGHT_RE.search(line)
                    if m_eq:
                        anchors["eq"].setdefault(m_eq.group(1), (p_num, ny))

        _flush_ref()

    bundle = {
        "anchors": anchors,
        "refSnippets": ref_snippets,
        "refStartPage": ref_start_page,
    }
    with _CACHE_LOCK:
        _lru_put(_ANCHOR_CACHE, sig, bundle, _MAX_ANCHOR_CACHE)
    return bundle


def _match_library_paper(
    ref_snippet: str, library_index: list[dict[str, Any]], current_paper_id: str | None
) -> tuple[str | None, str | None]:
    if not ref_snippet or not library_index:
        return None, None
    low_snip = ref_snippet.lower()
    norm_snip = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", low_snip).strip()

    for p in library_index:
        pid = p.get("id")
        if not pid or pid == current_paper_id:
            continue
        arxiv_id = str(p.get("arxivId") or "").strip().lower()
        if arxiv_id and len(arxiv_id) >= 7 and arxiv_id in low_snip:
            return pid, str(p.get("title") or "")
        doi = str(p.get("doi") or "").strip().lower()
        if doi and len(doi) >= 8 and doi in low_snip:
            return pid, str(p.get("title") or "")
        title = str(p.get("title") or "").strip()
        norm_title = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", title.lower()).strip()
        if len(norm_title) >= 18 and norm_title in norm_snip:
            return pid, title

    return None, None


def _rects_overlap(a: list[float], b: list[float]) -> bool:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    ix0 = max(ax0, bx0)
    iy0 = max(ay0, by0)
    ix1 = min(ax1, bx1)
    iy1 = min(ay1, by1)
    if ix1 <= ix0 or iy1 <= iy0:
        return False
    inter = (ix1 - ix0) * (iy1 - iy0)
    area_a = max(1e-9, (ax1 - ax0) * (ay1 - ay0))
    area_b = max(1e-9, (bx1 - bx0) * (by1 - by0))
    return inter / min(area_a, area_b) > 0.35


def extract_page_xrefs(
    pdf_path: Path,
    page_num: int,
    library_index: list[dict[str, Any]],
    current_paper_id: str | None = None,
) -> list[dict[str, Any]]:
    sig = _file_sig(pdf_path)
    out: list[dict[str, Any]] = []

    with fitz.open(str(pdf_path)) as doc:
        page_count = len(doc)
        if page_count <= 0:
            return []
        safe_page = max(1, min(page_count, int(page_num)))
        page = doc[safe_page - 1]
        p_rect = page.rect
        pw = max(1.0, float(p_rect.width))
        ph = max(1.0, float(p_rect.height))

        bundle = _get_doc_anchors(doc, sig)
        anchors: dict[str, dict[str, tuple[int, float]]] = bundle["anchors"]
        ref_snippets: dict[str, str] = bundle["refSnippets"]
        ref_start_page: int | None = bundle["refStartPage"]

        words = page.get_text("words")  # (x0, y0, x1, y1, word, block_no, line_no, word_no)

        # Priority 1: Native PDF internal links (LINK_GOTO)
        for lnk in page.get_links():
            if lnk.get("kind") != fitz.LINK_GOTO:
                continue
            target_idx = lnk.get("page")
            if target_idx is None or not (0 <= int(target_idx) < page_count):
                continue
            target_page = int(target_idx) + 1
            src = fitz.Rect(lnk["from"])
            if src.width < 2.5 or src.height < 2.5 or src.width > pw * 0.45:
                continue

            # Grab inner text and optional immediate prefix on the same line (e.g. "Fig. " before "2")
            inner_words = [
                w for w in words
                if w[2] >= src.x0 - 1.5 and w[0] <= src.x1 + 1.5 and w[3] >= src.y0 - 2.0 and w[1] <= src.y1 + 2.0
            ]
            inner_words.sort(key=lambda w: w[0])
            inner_text = " ".join(str(w[4]) for w in inner_words).strip()

            merged_rect = fitz.Rect(src)
            prefix_label = ""
            if inner_text and len(inner_text) <= 14:
                left_cands = [
                    w for w in words
                    if 0 <= src.x0 - w[2] <= 42.0
                    and abs(((w[1] + w[3]) * 0.5) - ((src.y0 + src.y1) * 0.5)) <= max(4.0, src.height * 0.55)
                    and w[0] < src.x0
                ]
                left_cands.sort(key=lambda w: w[0])
                left_txt = " ".join(str(w[4]) for w in left_cands[-2:]).strip()
                m_pref = _PREFIX_BEFORE_RE.search(left_txt)
                if m_pref:
                    prefix_label = m_pref.group(1)
                    # Find closest prefix word on the left to expand clickable region comfortably
                    for w in reversed(left_cands):
                        if str(w[4]).lower().startswith(prefix_label.split()[0].lower()[:3]):
                            merged_rect.x0 = min(merged_rect.x0, float(w[0]))
                            break

            label = f"{prefix_label} {inner_text}".strip() if prefix_label else inner_text
            if not label:
                label = f"P.{target_page}"

            target_page_rect = doc[target_page - 1].rect
            target_h = max(1.0, float(target_page_rect.height))
            to_pt = lnk.get("to")
            if to_pt is not None and hasattr(to_pt, "y"):
                raw_y = float(to_pt.y)
                # Guard inverted/negative out-of-range y
                target_ny = max(0.0, min(1.0, raw_y / target_h))
            else:
                target_ny = 0.14

            src_ny = max(0.0, min(1.0, merged_rect.y0 / ph))
            if target_page == safe_page and abs(target_ny - src_ny) < 0.065:
                continue

            kind = _classify_label_kind(label, target_page, ref_start_page)
            ref_snip = ""
            matched_id: str | None = None
            matched_title: str | None = None
            if kind == "ref":
                num_m = re.search(r"(\d{1,3})", label)
                if num_m and num_m.group(1) in ref_snippets:
                    ref_snip = ref_snippets[num_m.group(1)]
                else:
                    # Extract snippet right around target coordinate on target page
                    tp = doc[target_page - 1]
                    clip_r = fitz.Rect(
                        0,
                        max(0.0, target_ny * target_h - 6),
                        tp.rect.width,
                        min(target_h, target_ny * target_h + 48),
                    )
                    ref_snip = re.sub(r"\s+", " ", tp.get_textbox(clip_r) or "").strip()[:280]
                matched_id, matched_title = _match_library_paper(
                    ref_snip, library_index, current_paper_id
                )

            norm_rect = [
                round(max(0.0, min(1.0, merged_rect.x0 / pw)), 5),
                round(max(0.0, min(1.0, merged_rect.y0 / ph)), 5),
                round(max(0.0, min(1.0, merged_rect.x1 / pw)), 5),
                round(max(0.0, min(1.0, merged_rect.y1 / ph)), 5),
            ]
            out.append(
                {
                    "id": f"xr-{safe_page}-{len(out) + 1}",
                    "pageNum": safe_page,
                    "rect": norm_rect,
                    "label": label[:48],
                    "kind": kind,
                    "targetPage": target_page,
                    "targetNy": round(target_ny, 4),
                    "source": "link",
                    "refSnippet": ref_snip,
                    "matchedPaperId": matched_id,
                    "matchedPaperTitle": matched_title,
                }
            )
            if len(out) >= 160:
                return out

        # Priority 2: Deterministic Regex Anchor Fallback (when PDF lacks hyperref links or partial links)
        page_text = page.get_text("text") or ""

        def _add_regex_hits(pattern: re.Pattern[str], kind_name: str, is_ref: bool = False) -> None:
            for m in pattern.finditer(page_text):
                if len(out) >= 160:
                    return
                raw_key = m.group(1).strip()
                key = raw_key
                if is_ref:
                    key = re.split(r"[,;]", raw_key)[0].strip()
                target = anchors.get(kind_name, {}).get(key)
                if not target:
                    continue
                t_page, t_ny = target
                mention_str = m.group(0).strip()
                # Avoid linking inside caption heading itself on the target page
                rects = page.search_for(mention_str)
                for r in rects[:4]:
                    norm_rect = [
                        round(max(0.0, min(1.0, r.x0 / pw)), 5),
                        round(max(0.0, min(1.0, r.y0 / ph)), 5),
                        round(max(0.0, min(1.0, r.x1 / pw)), 5),
                        round(max(0.0, min(1.0, r.y1 / ph)), 5),
                    ]
                    if t_page == safe_page and abs(t_ny - norm_rect[1]) < 0.065:
                        continue
                    if any(_rects_overlap(norm_rect, existing["rect"]) for existing in out):
                        continue
                    ref_snip = ref_snippets.get(key, "") if is_ref else ""
                    matched_id, matched_title = (
                        _match_library_paper(ref_snip, library_index, current_paper_id)
                        if is_ref
                        else (None, None)
                    )
                    out.append(
                        {
                            "id": f"xr-{safe_page}-{len(out) + 1}",
                            "pageNum": safe_page,
                            "rect": norm_rect,
                            "label": mention_str[:48],
                            "kind": kind_name,
                            "targetPage": t_page,
                            "targetNy": round(t_ny, 4),
                            "source": "regex",
                            "refSnippet": ref_snip,
                            "matchedPaperId": matched_id,
                            "matchedPaperTitle": matched_title,
                        }
                    )
                    if len(out) >= 160:
                        return

        _add_regex_hits(_MENTION_FIG_RE, "fig")
        _add_regex_hits(_MENTION_TAB_RE, "table")
        _add_regex_hits(_MENTION_EQ_RE, "eq")
        _add_regex_hits(_MENTION_SEC_RE, "sec")
        _add_regex_hits(_MENTION_THM_RE, "thm")
        _add_regex_hits(_MENTION_REF_RE, "ref", is_ref=True)

    return out


# ---------- On-Demand High-DPI Crop PNG Rendering ----------

def render_xref_preview_png(
    pdf_path: Path,
    target_page: int,
    target_ny: float,
    kind: str,
) -> bytes:
    clean_kind = kind if kind in _VALID_XREF_KINDS else "other"
    clamped_ny = max(0.0, min(1.0, float(target_ny)))
    sig = _file_sig(pdf_path)

    with fitz.open(str(pdf_path)) as doc:
        page_count = max(1, len(doc))
        safe_page = max(1, min(page_count, int(target_page)))
        cache_key = (*sig, safe_page, round(clamped_ny, 3), clean_kind)
        with _CACHE_LOCK:
            cached = _CROP_CACHE.get(cache_key)
            if cached is not None:
                _CROP_CACHE.move_to_end(cache_key)
                return cached

        page = doc[safe_page - 1]
        r = page.rect
        w = max(1.0, float(r.width))
        h = max(1.0, float(r.height))
        cy = clamped_ny * h

        # Inspect nearby text at target_ny to orient figure/table crop cleanly
        probe_rect = fitz.Rect(0, max(0.0, cy - 12), w, min(h, cy + 28))
        probe_txt = (page.get_textbox(probe_rect) or "").strip().lower()

        if clean_kind == "fig":
            if re.match(r"^(?:fig|figure|图)", probe_txt):
                above_f, below_f = 0.36, 0.11
            else:
                above_f, below_f = 0.04, 0.38
        elif clean_kind == "table":
            if re.match(r"^(?:tab|table|表)", probe_txt):
                above_f, below_f = 0.04, 0.34
            else:
                above_f, below_f = 0.18, 0.24
        elif clean_kind == "eq":
            above_f, below_f = 0.055, 0.075
        elif clean_kind == "ref":
            above_f, below_f = 0.02, 0.11
        elif clean_kind == "thm":
            above_f, below_f = 0.03, 0.24
        elif clean_kind == "sec":
            above_f, below_f = 0.03, 0.25
        else:
            above_f, below_f = 0.05, 0.24

        y0 = max(float(r.y0), cy - above_f * h)
        y1 = min(float(r.y1), cy + below_f * h)
        if y1 - y0 < min(64.0, h * 0.2):
            y1 = min(float(r.y1), y0 + min(140.0, h * 0.3))
        if y1 - y0 < min(64.0, h * 0.2):
            y0 = max(float(r.y0), y1 - min(140.0, h * 0.3))

        x0 = max(float(r.x0), float(r.x0) + w * 0.03)
        x1 = min(float(r.x1), float(r.x1) - w * 0.03)
        clip = fitz.Rect(x0, y0, max(x0 + 40.0, x1), max(y0 + 30.0, y1)) & page.rect
        pix = page.get_pixmap(clip=clip, dpi=160, alpha=False)
        png_bytes = pix.tobytes("png")

    with _CACHE_LOCK:
        _lru_put(_CROP_CACHE, cache_key, png_bytes, _MAX_CROP_CACHE)
    return png_bytes


# ---------- In-Paper Ctrl+F Search ----------

def search_paper_pdf(
    pdf_path: Path, query: str, max_hits: int = 150, *, start_page: int = 1, offset: int = 0,
    snippets: bool = True,
) -> dict[str, Any]:
    """Resume at a one-based page and a zero-based match within that page."""
    q = query.strip()
    if not q:
        return {"hits": [], "nextCursor": None}
    hits: list[dict[str, Any]] = []

    with fitz.open(str(pdf_path)) as doc:
        for p_idx in range(start_page - 1, len(doc)):
            page = doc[p_idx]
            pw = max(1.0, float(page.rect.width))
            ph = max(1.0, float(page.rect.height))
            # Search and snippet extraction share one text layout per page.
            layout = page.get_textpage(flags=fitz.TEXTFLAGS_SEARCH)
            found = page.search_for(q, textpage=layout)
            lines: dict[tuple[float, float], str] = {}
            rotation = page.rotation_matrix
            first = offset if p_idx == start_page - 1 else 0
            for idx_in_page in range(first, len(found)):
                if len(hits) >= max_hits:
                    return {"hits": hits, "nextCursor": {"page": p_idx + 1, "offset": idx_in_page}}
                raw = found[idx_in_page]
                line = (raw.y0, raw.y1)
                if snippets and line not in lines:
                    clip = fitz.Rect(0, raw.y0 - 2, page.cropbox.width, raw.y1 + 2)
                    lines[line] = re.sub(r"\s+", " ", page.get_textbox(clip, textpage=layout) or "").strip()
                snip = lines.get(line, "")
                # PyMuPDF returns unrotated text coordinates. PDF.js displays the rotated page.
                r = raw * rotation
                if len(snip) > 120:
                    idx = snip.lower().find(q.lower())
                    if idx >= 0:
                        s = max(0, idx - 35)
                        e = min(len(snip), idx + len(q) + 65)
                        snip = ("…" if s > 0 else "") + snip[s:e] + ("…" if e < len(snip) else "")
                    else:
                        snip = snip[:120] + "…"
                hits.append(
                    {
                        "id": f"hit-{p_idx + 1}-{idx_in_page + 1}",
                        "pageNum": p_idx + 1,
                        "rect": [
                            round(max(0.0, min(1.0, r.x0 / pw)), 5),
                            round(max(0.0, min(1.0, r.y0 / ph)), 5),
                            round(max(0.0, min(1.0, r.x1 / pw)), 5),
                            round(max(0.0, min(1.0, r.y1 / ph)), 5),
                        ],
                        "snippet": snip,
                    }
                )
    return {"hits": hits, "nextCursor": None}


# ---------- Mathematical Notation Tracker (ZERO AI — Author Definition Sentences) ----------

_STOP_SYMBOLS = {
    "a", "an", "the", "it", "is", "in", "on", "at", "to", "of", "by", "or",
    "as", "be", "we", "he", "she", "if", "no", "so", "do", "up", "us", "my",
    "this", "that", "here", "thus", "then", "also", "each", "both", "such",
    "all", "one", "two", "are", "was", "were", "has", "have", "can", "may",
    "i", "e", "s", "eg", "ie", "et", "al", "which", "who", "what", "when",
}

_LATIN_SYM = r"(?:[ˆ˜¯]?[A-Za-z](?:_[A-Za-z0-9\{\}]+|\^[A-Za-z0-9\{\}]+|\'[A-Za-z0-9]*|\s*\([·\.]\)\s*[A-Za-z0-9]?|×[A-Za-z])?|[A-Z]{2,4})"
_MATH_SYM = r"[α-ωΑ-ΩλμσθφψωΔΣΠΩ⊙⊕⊗∇∂ℓ]"
_SYM_CORE = rf"(?:{_LATIN_SYM}|{_MATH_SYM})"

_CLAUSE_VERB = r"(?:denotes?|represents?|stands?\s+for|refers?\s+to|measures?|indicates?|specifies?|controls?|is\s+(?:the|a|an)|are\s+(?:the|defined))"
_WHERE_SENT_RE = re.compile(r"^\s*(?:where|in\s+which|here)\b", re.IGNORECASE)
_CLAUSE_DEF_RE = re.compile(
    rf"(?:^|[,;]\s*|\band\s+|\bwhere\s+|\blet\s+)(?:({_LATIN_SYM})\s+|({_MATH_SYM})\s*)(?:\s*[∈=~]\s*[^\s,;]+)?{_CLAUSE_VERB}\s+([^.;\n]{{4,140}}?)(?=\s*(?:[,;]\s*(?:and\s+)?{_SYM_CORE}\s*{_CLAUSE_VERB}|\s+\band\s+{_SYM_CORE}\s*{_CLAUSE_VERB}|[.;]|$))",
    re.IGNORECASE,
)
_LET_DEF_RE = re.compile(
    rf"\blet\s+({_SYM_CORE})(?:\s*[∈=~]\s*[^\s,;]+)?\s+(?:be|denote|represent)\s+([^.;\n]{{5,140}})",
    re.IGNORECASE,
)
_DENOTE_BY_RE = re.compile(
    rf"\b(?:we\s+)?denote\s+(?:the\s+)?([^,.;\n]{{6,90}}?)\s+(?:by|as)\s+({_SYM_CORE})(?=[,.;\s])",
    re.IGNORECASE,
)
_ZH_NOTATION_RE = re.compile(
    rf"其中\s*({_SYM_CORE})\s*(?:表示|代表|为|是指|定义为)\s*([^。；，\n]{{4,80}})"
)


def _is_plausible_symbol(sym: str) -> bool:
    clean = re.sub(r"\s+", " ", sym).strip()
    if not clean or len(clean) > 24:
        return False
    low = clean.lower()
    if low in _STOP_SYMBOLS:
        return False
    # Reject lowercase normal English words of length 2+ without math decoration
    if re.fullmatch(r"[a-z]{2,}", clean):
        return False
    return True


def _clean_definition_clause(defn: str) -> str:
    # Stop definition before sibling sub-clauses like ", and C is ..." or ", φ represents ..."
    cut = re.split(r"\s*,\s*(?:and\s+)?(?=[ˆ˜¯]?[A-Za-zα-ωΑ-Ω⊙⊕⊗]\s+(?:is|are|denotes?|represents?))", defn, maxsplit=1)[0]
    cut = re.split(r"\s+\band\s+(?=[ˆ˜¯]?[A-Za-zα-ωΑ-Ω]\s+(?:is|are|denotes?|represents?))", cut, maxsplit=1)[0]
    return re.sub(r"\s+", " ", cut).strip(" ,;.")


def _is_plausible_definition(defn: str) -> bool:
    clean = re.sub(r"\s+", " ", defn).strip()
    if len(clean) < 5 or "http://" in clean or "https://" in clean:
        return False
    letters = re.findall(r"[A-Za-z\u4e00-\u9fff]", clean)
    return len(letters) >= 3


def extract_paper_notations(pdf_path: Path, max_items: int = 45) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    seen_symbols: set[str] = set()

    def _try_add(sym: str, raw_def: str, page_num: int, sent: str) -> bool:
        clean_sym = re.sub(r"\s+", " ", sym).strip()
        defn = _clean_definition_clause(raw_def)
        if not _is_plausible_symbol(clean_sym) or not _is_plausible_definition(defn):
            return False
        if clean_sym in seen_symbols:
            return False
        seen_symbols.add(clean_sym)
        results.append(
            {
                "symbol": clean_sym,
                "definition": defn[:240],
                "pageNum": page_num,
                "sourceSentence": sent[:280],
            }
        )
        return len(results) >= max_items

    with fitz.open(str(pdf_path)) as doc:
        page_count = len(doc)
        for p_idx in range(page_count):
            page = doc[p_idx]
            p_num = p_idx + 1
            raw_text = page.get_text("text") or ""

            # Stop once bibliography section begins on latter half of paper
            if p_num >= max(2, int(page_count * 0.4)):
                ref_m = _REF_SECTION_RE.search(raw_text)
                if ref_m:
                    raw_text = raw_text[: ref_m.start()]
                    if ref_m.start() < 120:
                        break

            clean_text = re.sub(r"([A-Za-z])-\s*\n\s*([a-z])", r"\1\2", raw_text)
            clean_text = re.sub(r"-\s+([a-z]{2,})", r"\1", clean_text)
            clean_text = re.sub(r"\s+", " ", clean_text).strip()
            sentences = re.split(r"(?<=[.!?。；;])\s+", clean_text)

            for sent in sentences:
                s = sent.strip()
                if len(s) < 12 or len(s) > 460:
                    continue

                if _WHERE_SENT_RE.search(s) or "denote" in s.lower() or "represent" in s.lower():
                    for m in _CLAUSE_DEF_RE.finditer(s):
                        sym = (m.group(1) or m.group(2) or "").strip()
                        if _try_add(sym, m.group(3), p_num, s):
                            return results

                for m in _LET_DEF_RE.finditer(s):
                    if _try_add(m.group(1), m.group(2), p_num, s):
                        return results

                for m in _DENOTE_BY_RE.finditer(s):
                    if _try_add(m.group(2), m.group(1), p_num, s):
                        return results

                for m in _ZH_NOTATION_RE.finditer(s):
                    if _try_add(m.group(1), m.group(2), p_num, s):
                        return results
    return results


# ---------- Annotated PDF Temporary Copy Builder (Read-Only on Original) ----------

def build_annotated_pdf_bytes(
    pdf_path: Path, annotations: list[dict[str, Any]]
) -> bytes:
    with fitz.open(str(pdf_path)) as doc:
        page_count = len(doc)
        for ann in annotations:
            pnum = int(ann.get("pageNum") or 1)
            if not (1 <= pnum <= page_count):
                continue
            page = doc[pnum - 1]
            pw = float(page.rect.width)
            ph = float(page.rect.height)
            color_key = str(ann.get("color") or "amber")
            rgb = _ANNOTATION_RGB.get(color_key, _ANNOTATION_RGB["amber"])
            note_txt = str(ann.get("note") or "").strip()
            rects_raw = ann.get("rects") or []

            fitz_rects: list[fitz.Rect] = []
            for r in rects_raw:
                if not isinstance(r, (list, tuple)) or len(r) != 4:
                    continue
                x0, y0, x1, y1 = (
                    max(0.0, min(1.0, float(r[0]))) * pw,
                    max(0.0, min(1.0, float(r[1]))) * ph,
                    max(0.0, min(1.0, float(r[2]))) * pw,
                    max(0.0, min(1.0, float(r[3]))) * ph,
                )
                if x1 - x0 <= 1.0 or y1 - y0 <= 1.0:
                    continue
                rect = fitz.Rect(x0, y0, x1, y1) & page.rect
                if not rect.is_empty:
                    fitz_rects.append(rect)

            if not fitz_rects:
                continue
            if color_key == "none":
                if note_txt:
                    page.add_text_annot(fitz_rects[0].top_left, note_txt)
                continue
            annot = page.add_highlight_annot(fitz_rects)
            annot.set_colors(stroke=rgb)
            annot.set_opacity(0.42)
            if note_txt:
                annot.set_info(title="PaperLens", content=note_txt)
            annot.update()

        return doc.tobytes(deflate=True)
