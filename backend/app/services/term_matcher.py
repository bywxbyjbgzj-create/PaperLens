"""v1.9.8 Multi-pattern Aho-Corasick term matcher with legacy regex fallback & offset mapping."""
from __future__ import annotations

import os
import re
from collections import Counter, deque
from dataclasses import dataclass
from typing import Any

from .pdf_parser import WordBox

_SECTION_ALIASES: dict[str, str] = {
    "header": "header",
    "abstract": "abstract",
    "摘要": "abstract",
    "intro": "introduction",
    "introduction": "introduction",
    "引言": "introduction",
    "绪论": "introduction",
    "related": "related_work",
    "related work": "related_work",
    "related_work": "related_work",
    "相关工作": "related_work",
    "background": "background",
    "背景": "background",
    "method": "method",
    "methods": "method",
    "methodology": "method",
    "proposed method": "method",
    "approach": "method",
    "model": "method",
    "方法": "method",
    "experiment": "experiments",
    "experiments": "experiments",
    "evaluation": "experiments",
    "实验": "experiments",
    "result": "results",
    "results": "results",
    "results and discussion": "results",
    "结果": "results",
    "discussion": "discussion",
    "讨论": "discussion",
    "conclusion": "conclusion",
    "conclusions": "conclusion",
    "summary": "conclusion",
    "结论": "conclusion",
    "limitation": "limitations",
    "limitations": "limitations",
    "局限": "limitations",
    "appendix": "appendix",
    "附录": "appendix",
    "reference": "references",
    "references": "references",
    "bibliography": "references",
    "acknowledgment": "references",
    "acknowledgments": "references",
    "acknowledgement": "references",
    "acknowledgements": "references",
    "参考文献": "references",
    "致谢": "references",
}

_SECTION_HEADING_RE = re.compile(
    r"^\s*(?:(?:\d+(?:\.\d+)*|[IVX]+)\.?\s+)?"
    r"(abstract|introduction|related\s+work|background|methodology|methods?|proposed\s+method|"
    r"approach|model|experiments?|evaluation|results?(?:\s+and\s+discussion)?|discussion|"
    r"conclusions?|summary|limitations?|appendix|references|bibliography|acknowledg(?:e)?ments?|"
    r"摘要|引言|绪论|相关工作|背景|方法|实验|结果|讨论|结论|局限|附录|参考文献|致谢)\b",
    re.IGNORECASE,
)


def _normalize_section_name(name: str) -> str:
    cleaned = re.sub(r"[\s_\-]+", " ", str(name or "").strip().lower())
    return _SECTION_ALIASES.get(cleaned, cleaned.replace(" ", "_"))


def infer_page_line_sections(pages_words: list[list[WordBox]]) -> list[dict[tuple[int, int], str]]:
    """Track canonical paper section names across lines and pages without LLM calls."""
    current = "header"
    result: list[dict[tuple[int, int], str]] = []
    for words in pages_words:
        page_map: dict[tuple[int, int], str] = {}
        if not words:
            result.append(page_map)
            continue
        lines: list[tuple[tuple[int, int], list[WordBox]]] = []
        for w in words:
            key = (w.block_no, w.line_no)
            if not lines or lines[-1][0] != key:
                lines.append((key, [w]))
            else:
                lines[-1][1].append(w)
        for key, line_words in lines:
            line_text = " ".join(w.text for w in line_words).strip()
            if (
                len(line_words) <= 7
                and len(line_text) <= 64
                and not line_text.endswith((",", ";"))
            ):
                m = _SECTION_HEADING_RE.match(line_text)
                if m:
                    current = _normalize_section_name(m.group(1))
            page_map[key] = current
        result.append(page_map)
    return result


@dataclass(frozen=True)
class _CandidateSpec:
    phrase: str
    term: dict[str, Any]
    is_alias: bool
    is_auto_form: bool
    case_sensitive: bool
    strict_acronym: bool
    whole_word: bool
    sections: frozenset[str]
    exclude_sections: frozenset[str]
    exclude_res: tuple[re.Pattern[str], ...]


def _extract_matching_rule(term: dict[str, Any]) -> dict[str, Any]:
    direct = term.get("matching")
    if isinstance(direct, dict) and direct:
        return direct
    meta = term.get("entryMetadata")
    if isinstance(meta, dict) and isinstance(meta.get("matching"), dict):
        return meta["matching"]
    return {}


def _is_word_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch == "_"


# Keep offsets identical to the extracted PDF text, including non-breaking spaces.
_PDF_CHARS = str.maketrans("\u2010\u2011\u00a0\u202f", "--  ")


def match_text(text: str) -> str:
    return text.translate(_PDF_CHARS)


def normalize_with_offsets(text: str) -> tuple[str, list[int], list[int]]:
    """Normalize typography & line-wrap hyphenation while retaining exact original char ranges.

    Returns (normalized_str, norm_to_orig_start, norm_to_orig_end).
    """
    if not text:
        return "", [], []
    n = len(text)
    out_chars: list[str] = []
    starts: list[int] = []
    ends: list[int] = []
    i = 0
    while i < n:
        ch = text[i]
        # Skip soft hyphens while mapping surrounding characters faithfully
        if ch == "\u00ad":
            i += 1
            continue
        # Handle PDF line-wrap hyphenation joined by a single space: "algo- rithm" only when flanked by letters
        if ch in ("-", "\u2010", "\u2011") and i + 2 < n and text[i + 1] == "\n":
            prev_is_alpha = i > 0 and text[i - 1].isalpha()
            next_is_alpha = text[i + 2].isalpha()
            if prev_is_alpha and next_is_alpha:
                i += 2
                continue
        mapped = _PDF_CHARS.get(ord(ch))
        out_ch = chr(mapped) if mapped is not None else ch
        out_chars.append(out_ch)
        starts.append(i)
        ends.append(i + 1)
        i += 1
    return "".join(out_chars), starts, ends


def english_forms(text: str) -> list[str]:
    """Conservative spelling variants, without modifying stored terms."""
    text = match_text(text.strip())
    forms = [text]
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9 -]{1,119}", text):
        return forms
    last = re.split(r"[- ]", text)[-1]
    if re.fullmatch("[A-Z]{2,8}", last):
        forms.append(text + "s")
    elif len(last) >= 3 and not re.search(r"(?:s|ing|tional|ism|data|ware|ed)$", last.lower()):
        if re.search("[^aeiou]y$", last.lower()):
            forms.append(text[:-1] + "ies")
        else:
            forms.append(text + ("es" if re.search("(ch|sh|x|z)$", last.lower()) else "s"))
    return list(dict.fromkeys(v for form in forms for v in (form, form.replace("-", " "), form.replace(" ", "-"))))


class _AhoAutomaton:
    """Compact pure-Python Aho-Corasick automaton (zero native dependencies)."""

    __slots__ = ("_goto", "_fail", "_out", "_case_sensitive")

    def __init__(self, patterns: list[str], *, case_sensitive: bool) -> None:
        self._case_sensitive = case_sensitive
        goto: list[dict[str, int]] = [{}]
        out: list[list[str]] = [[]]
        for pat in patterns:
            key = pat if case_sensitive else pat.lower()
            if not key:
                continue
            state = 0
            for ch in key:
                nxt = goto[state].get(ch)
                if nxt is None:
                    nxt = len(goto)
                    goto[state][ch] = nxt
                    goto.append({})
                    out.append([])
                state = nxt
            if key not in out[state]:
                out[state].append(key)

        fail = [0] * len(goto)
        queue: deque[int] = deque()
        for ch, nxt in goto[0].items():
            fail[nxt] = 0
            queue.append(nxt)
        while queue:
            r = queue.popleft()
            for ch, s in goto[r].items():
                queue.append(s)
                f = fail[r]
                while f != 0 and ch not in goto[f]:
                    f = fail[f]
                fail[s] = goto[f].get(ch, 0)
                if out[fail[s]]:
                    out[s] = out[s] + out[fail[s]]

        self._goto = goto
        self._fail = fail
        self._out = out

    def iter_hits(self, text: str) -> list[tuple[int, int, str]]:
        """Return list of (start, end, matched_key)."""
        scan = text if self._case_sensitive else text.lower()
        goto = self._goto
        fail = self._fail
        out = self._out
        hits: list[tuple[int, int, str]] = []
        state = 0
        for idx, ch in enumerate(scan):
            while state != 0 and ch not in goto[state]:
                state = fail[state]
            state = goto[state].get(ch, 0)
            if out[state]:
                end = idx + 1
                for key in out[state]:
                    hits.append((end - len(key), end, key))
        return hits


def _compile_bucket_regex(phrases: list[str], *, whole_word: bool, case_sensitive: bool) -> re.Pattern[str] | None:
    if not phrases:
        return None
    unique = sorted(set(phrases), key=len, reverse=True)
    escaped = "|".join(re.escape(p) for p in unique)
    flags = 0 if case_sensitive else re.IGNORECASE
    if whole_word:
        return re.compile(rf"(?<![A-Za-z0-9_])({escaped})(?![A-Za-z0-9_])", flags)
    return re.compile(rf"({escaped})", flags)


def build_term_matcher(terms: list[dict[str, Any]]) -> tuple[re.Pattern[str] | None, dict[str, dict[str, Any]]]:
    lookup: dict[str, dict[str, Any]] = {}
    phrases: list[str] = []

    for term in terms:
        if term.get("ignored"):
            continue
        candidates = [term["termEn"], *(term.get("aliases") or [])]
        for raw in candidates:
            cleaned = str(raw).strip()
            if len(cleaned) < 2:
                continue
            key = cleaned.lower()
            if key not in lookup:
                lookup[key] = term
                phrases.append(cleaned)

    if not phrases:
        return None, lookup

    phrases.sort(key=len, reverse=True)
    escaped = "|".join(re.escape(p) for p in phrases)
    pattern = re.compile(rf"(?<![A-Za-z0-9_])({escaped})(?![A-Za-z0-9_])", re.IGNORECASE)
    return pattern, lookup


class AdvancedTermMatcher:
    """Compiled V2 matcher supporting Aho-Corasick (default) or legacy regex fallback.

    Supports strict acronyms, case sensitivity, exclusions, section scoping, and polysemy grouping.
    """

    def __init__(self, terms: list[dict[str, Any]], *, engine: str | None = None) -> None:
        chosen_engine = (engine or os.environ.get("PAPERLENS_MATCHER_ENGINE", "aho")).strip().lower()
        self._engine = "legacy" if chosen_engine == "legacy" else "aho"
        self._has_terms = False

        buckets: dict[tuple[bool, bool], list[str]] = {
            (True, True): [],
            (False, True): [],
            (True, False): [],
            (False, False): [],
        }
        maps: dict[tuple[bool, bool], dict[str, list[_CandidateSpec]]] = {
            (True, True): {},
            (False, True): {},
            (True, False): {},
            (False, False): {},
        }

        for term in terms:
            if term.get("ignored"):
                continue
            rule = _extract_matching_rule(term)
            base_cs = bool(rule.get("caseSensitive"))
            strict_acr = bool(rule.get("strictAcronym"))
            whole_word = rule.get("wholeWord", True) is not False
            min_len = int(rule.get("minLength") or 2)
            min_len = max(1, min(32, min_len))
            sections = frozenset(
                _normalize_section_name(s) for s in (rule.get("sections") or []) if str(s).strip()
            )
            exclude_sections = frozenset(
                _normalize_section_name(s) for s in (rule.get("excludeSections") or []) if str(s).strip()
            )
            exclude_res: list[re.Pattern[str]] = []
            for pat in rule.get("excludePatterns") or []:
                try:
                    exclude_res.append(re.compile(str(pat), 0 if base_cs else re.IGNORECASE))
                except re.error:
                    continue
            ex_tuple = tuple(exclude_res)

            raw_entries: list[tuple[str, bool]] = [(str(term.get("termEn") or ""), False)]
            raw_entries.extend((str(a), True) for a in (term.get("aliases") or []))

            expanded: list[tuple[str, bool, bool]] = []
            for raw_val, is_alias in raw_entries:
                for i, form in enumerate(english_forms(raw_val)):
                    expanded.append((form, is_alias, i > 0))

            for raw_text, is_alias, is_auto_form in expanded:
                cleaned = raw_text.strip()
                if len(cleaned) < min_len:
                    continue
                is_acr_token = (not is_alias) or (" " not in cleaned and any(ch.isupper() for ch in cleaned))
                cand_cs = base_cs or (strict_acr and is_acr_token)
                cand_ww = whole_word or strict_acr
                bkey = (cand_cs, cand_ww)
                lkey = cleaned if cand_cs else cleaned.lower()
                spec = _CandidateSpec(
                    phrase=cleaned,
                    term=term,
                    is_alias=is_alias,
                    is_auto_form=is_auto_form,
                    case_sensitive=cand_cs,
                    strict_acronym=strict_acr,
                    whole_word=cand_ww,
                    sections=sections,
                    exclude_sections=exclude_sections,
                    exclude_res=ex_tuple,
                )
                bmap = maps[bkey]
                if lkey not in bmap:
                    bmap[lkey] = []
                    buckets[bkey].append(cleaned)
                bmap[lkey].append(spec)

        self._compiled_regex: list[tuple[bool, re.Pattern[str], dict[str, list[_CandidateSpec]]]] = []
        self._aho_groups: list[tuple[bool, _AhoAutomaton, dict[str, list[_CandidateSpec]]]] = []

        if self._engine == "legacy":
            for (cs, ww), phrase_list in buckets.items():
                rx = _compile_bucket_regex(phrase_list, whole_word=ww, case_sensitive=cs)
                if rx is not None:
                    self._compiled_regex.append((cs, rx, maps[(cs, ww)]))
            self._has_terms = bool(self._compiled_regex)
        else:
            for cs in (True, False):
                merged_map: dict[str, list[_CandidateSpec]] = {}
                merged_phrases: list[str] = []
                for ww in (True, False):
                    for lkey, specs in maps[(cs, ww)].items():
                        if lkey not in merged_map:
                            merged_map[lkey] = []
                            merged_phrases.append(specs[0].phrase)
                        merged_map[lkey].extend(specs)
                if merged_phrases:
                    self._aho_groups.append((cs, _AhoAutomaton(merged_phrases, case_sensitive=cs), merged_map))
            self._has_terms = bool(self._aho_groups)

    @property
    def empty(self) -> bool:
        return not self._has_terms

    @property
    def engine(self) -> str:
        return self._engine

    def find_matches(
        self,
        page_str: str,
        spans: list[tuple[int, int, WordBox]],
        line_sections: dict[tuple[int, int], str],
        *,
        preferred_domain: str | None = None,
    ) -> list[tuple[int, int, str, list[WordBox], list[_CandidateSpec]]]:
        if not self._has_terms or not page_str:
            return []

        normalized, orig_starts, orig_ends = normalize_with_offsets(page_str)
        nlen = len(normalized)
        raw_by_span: dict[tuple[int, int], list[_CandidateSpec]] = {}

        if self._engine == "legacy":
            for cs, rx, lookup in self._compiled_regex:
                for m in rx.finditer(normalized):
                    ns, ne = m.start(), m.end()
                    surface = m.group(0)
                    cands = lookup.get(surface if cs else surface.lower())
                    if not cands:
                        continue
                    orig_s = orig_starts[ns]
                    orig_e = orig_ends[ne - 1]
                    raw_by_span.setdefault((orig_s, orig_e), []).extend(cands)
        else:
            for cs, automaton, lookup in self._aho_groups:
                for ns, ne, key in automaton.iter_hits(normalized):
                    cands = lookup.get(key)
                    if not cands:
                        continue
                    left_word = ns > 0 and _is_word_char(normalized[ns - 1])
                    right_word = ne < nlen and _is_word_char(normalized[ne])
                    orig_s = orig_starts[ns]
                    orig_e = orig_ends[ne - 1]
                    for spec in cands:
                        if spec.whole_word and (left_word or right_word):
                            continue
                        raw_by_span.setdefault((orig_s, orig_e), []).append(spec)

        if not raw_by_span:
            return []

        sorted_spans = sorted(raw_by_span.keys(), key=lambda se: (se[0], -(se[1] - se[0])))
        accepted: list[tuple[int, int, str, list[WordBox], list[_CandidateSpec]]] = []
        cursor = 0

        for m_start, m_end in sorted_spans:
            if m_start < cursor:
                continue
            candidates = raw_by_span[(m_start, m_end)]
            hit_words = [wb for s, e, wb in spans if not (e <= m_start or s >= m_end)]
            if not hit_words:
                continue

            first_wb = hit_words[0]
            span_sec = line_sections.get((first_wb.block_no, first_wb.line_no), "unknown")
            win_start = max(0, m_start - 48)
            win_end = min(len(page_str), m_end + 48)
            ctx_window = page_str[win_start:win_end]
            rel_start = m_start - win_start
            rel_end = m_end - win_start
            surface = page_str[m_start:m_end]
            norm_surface = match_text(surface)

            surviving: list[_CandidateSpec] = []
            seen_tids: set[str] = set()
            # Deterministic priority: exact termEn < alias < auto-form; personal edit; active domain; stable ID
            ordered_cands = sorted(
                candidates,
                key=lambda c: (
                    2 if c.is_auto_form else (1 if c.is_alias else 0),
                    0 if c.term.get("userEdited") else 1,
                    0 if (preferred_domain and c.term.get("domain") == preferred_domain) else 1,
                    c.term["id"],
                ),
            )
            for spec in ordered_cands:
                tid = spec.term["id"]
                if tid in seen_tids:
                    continue
                if spec.case_sensitive and norm_surface != spec.phrase and surface != spec.phrase:
                    continue
                if spec.sections:
                    # Unknown section must NOT falsely satisfy section-restricted rule
                    if span_sec == "unknown" or span_sec not in spec.sections:
                        continue
                if spec.exclude_sections and span_sec in spec.exclude_sections:
                    continue
                if spec.exclude_res and any(
                    not (exm.end() <= rel_start or exm.start() >= rel_end)
                    for ex_rx in spec.exclude_res
                    for exm in ex_rx.finditer(ctx_window)
                ):
                    continue
                seen_tids.add(tid)
                surviving.append(spec)

            if not surviving:
                continue

            cursor = m_end
            accepted.append((m_start, m_end, surface, hit_words, surviving))

        return accepted


def _merge_line_bboxes(words: list[WordBox]) -> list[list[float]]:
    if not words:
        return []
    groups: list[list[WordBox]] = []
    for w in words:
        if not groups:
            groups.append([w])
            continue
        prev = groups[-1][-1]
        same_line = (
            (w.block_no == prev.block_no and w.line_no == prev.line_no)
            or abs(w.ny0 - prev.ny0) < 0.012
        )
        if same_line and w.nx0 >= prev.nx0 - 0.03:
            groups[-1].append(w)
        else:
            groups.append([w])

    bboxes: list[list[float]] = []
    for grp in groups:
        nx0 = round(min(w.nx0 for w in grp), 5)
        ny0 = round(min(w.ny0 for w in grp), 5)
        nx1 = round(max(w.nx1 for w in grp), 5)
        ny1 = round(max(w.ny1 for w in grp), 5)
        bboxes.append([nx0, ny0, nx1, ny1])
    return bboxes


def match_pdf_pages(
    pages_words: list[list[WordBox]],
    terms: list[dict[str, Any]],
    term_contexts: dict[str, str] | None = None,
    *,
    engine: str | None = None,
    preferred_domain: str | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    matcher = AdvancedTermMatcher(terms, engine=engine)
    if matcher.empty:
        return [], []

    page_sections = infer_page_line_sections(pages_words)
    term_contexts = term_contexts or {}
    occurrences: list[dict[str, Any]] = []
    freq: Counter[str] = Counter()

    for page_idx, words in enumerate(pages_words, start=1):
        if not words:
            continue

        parts: list[str] = []
        spans: list[tuple[int, int, WordBox]] = []
        cursor = 0
        for w in words:
            if parts:
                parts.append(" ")
                cursor += 1
            start = cursor
            parts.append(w.text)
            cursor += len(w.text)
            spans.append((start, cursor, w))

        page_str = "".join(parts)
        line_secs = page_sections[page_idx - 1] if page_idx - 1 < len(page_sections) else {}
        for _ms, _me, surface, hit_words, specs in matcher.find_matches(
            page_str, spans, line_secs, preferred_domain=preferred_domain
        ):
            bboxes = _merge_line_bboxes(hit_words)
            if not bboxes:
                continue
            for spec in specs:
                tid = spec.term["id"]
                freq[tid] += 1
                occurrences.append(
                    {
                        "pageNum": page_idx,
                        "termId": tid,
                        "surfaceText": surface,
                        "contextNote": term_contexts.get(tid),
                        "bboxes": bboxes,
                    }
                )

    top_term_ids = [tid for tid, _ in freq.most_common(14)]
    return occurrences, top_term_ids


async def lookup_wikipedia_l2(query: str) -> dict[str, Any] | None:
    from .term_pack_service import lookup_authoritative_term

    return await lookup_authoritative_term(query)
