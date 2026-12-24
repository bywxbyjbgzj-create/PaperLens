"""CSV inspection and column-mapped V2 term-pack builder (local, zero AI)."""
from __future__ import annotations

import csv
import hashlib
import io
import re
from typing import Any

from .manifest import APP_VERSION, normalize_matching, safe_link

MAX_CSV_BYTES = 5 * 1024 * 1024
MAX_CSV_ROWS = 5000

FIELD_ALIASES: dict[str, tuple[str, ...]] = {
    "termEn": ("termen", "term_en", "term", "english", "word", "name", "en", "英文", "英文原词", "术语"),
    "termZh": ("termzh", "term_zh", "zh", "chinese", "translation", "cn", "中文", "中文译名", "译名"),
    "aliases": ("aliases", "alias", "synonyms", "alt", "abbr", "别名", "同义词", "缩写"),
    "briefDef": ("briefdef", "brief_def", "brief", "definition", "def", "summary", "desc", "description", "简明定义", "定义", "释义"),
    "detailDef": ("detaildef", "detail_def", "detail", "notes", "explanation", "详细释义", "详述", "备注"),
    "domain": ("domain", "field", "category", "subject", "领域", "学科"),
    "formula": ("formula", "latex", "equation", "公式"),
    "relatedTerms": ("relatedterms", "related_terms", "related", "关联词", "相关术语"),
    "sourceName": ("sourcename", "source_name", "source", "reference", "ref", "出处", "来源"),
    "sourceUrl": ("sourceurl", "source_url", "url", "link", "链接"),
    "caseSensitive": ("casesensitive", "case_sensitive", "区分大小写"),
    "strictAcronym": ("strictacronym", "strict_acronym", "strict", "严格缩写"),
    "wholeWord": ("wholeword", "whole_word", "全词匹配"),
    "sections": ("sections", "section", "scope", "作用域", "章节"),
    "excludeSections": ("excludesections", "exclude_sections", "排除章节"),
}

_TRUE_TOKENS = {"1", "true", "yes", "y", "on", "是"}
_FALSE_TOKENS = {"0", "false", "no", "n", "off", "否"}


def _clean_csv_text(csv_text: str) -> str:
    if not isinstance(csv_text, str):
        raise ValueError("CSV 内容须为文本")
    raw_bytes = csv_text.encode("utf-8", errors="replace")
    if len(raw_bytes) > MAX_CSV_BYTES:
        raise ValueError("CSV 文件超过 5 MiB 上限")
    cleaned = csv_text.lstrip("\ufeff")
    if not cleaned.strip():
        raise ValueError("CSV 文件为空")
    return cleaned


def _detect_delimiter(text: str, explicit: str | None = None) -> str:
    if explicit in (",", "\t", ";"):
        return explicit
    sample = "\n".join(text.splitlines()[:8])
    counts = {d: sample.count(d) for d in (",", "\t", ";")}
    best = max(counts.items(), key=lambda item: item[1])
    return best[0] if best[1] > 0 else ","


def _parse_rows(csv_text: str, delimiter: str | None = None) -> tuple[list[str], list[list[str]], str]:
    cleaned = _clean_csv_text(csv_text)
    delim = _detect_delimiter(cleaned, delimiter)
    reader = csv.reader(io.StringIO(cleaned), delimiter=delim)
    rows = [row for row in reader if any(cell.strip() for cell in row)]
    if len(rows) < 2:
        raise ValueError("CSV 至少需要表头和一条数据行")
    headers = [h.strip() for h in rows[0]]
    if not any(headers):
        raise ValueError("CSV 表头不能为空")
    data_rows = rows[1:]
    if len(data_rows) > MAX_CSV_ROWS:
        raise ValueError(f"CSV 数据行超过 {MAX_CSV_ROWS} 行上限")
    return headers, data_rows, delim


def _norm_header(name: str) -> str:
    return re.sub(r"[\s\-_/]+", "", name.strip().lower())


def suggest_mapping(headers: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    used_headers: set[str] = set()
    norm_to_header = {_norm_header(h): h for h in headers if h.strip()}
    for target, aliases in FIELD_ALIASES.items():
        for alias in aliases:
            candidate = norm_to_header.get(_norm_header(alias))
            if candidate and candidate not in used_headers:
                mapping[target] = candidate
                used_headers.add(candidate)
                break
    return mapping


def inspect_csv(csv_text: str, *, filename: str = "", delimiter: str | None = None) -> dict[str, Any]:
    headers, data_rows, delim = _parse_rows(csv_text, delimiter=delimiter)
    suggested = suggest_mapping(headers)
    sample_rows = [
        [row[idx].strip() if idx < len(row) else "" for idx in range(len(headers))]
        for row in data_rows[:8]
    ]
    stem = re.sub(r"\.(csv|tsv|txt)$", "", (filename or "").strip(), flags=re.IGNORECASE)
    return {
        "headers": headers,
        "delimiter": delim,
        "totalRows": len(data_rows),
        "sampleRows": sample_rows,
        "suggestedMapping": suggested,
        "suggestedPackName": stem or "CSV 导入术语包",
    }


def _split_list(value: str, sep: str) -> list[str]:
    if not value.strip():
        return []
    parts = [p.strip() for p in value.split(sep)]
    return list(dict.fromkeys(p for p in parts if p))


def _parse_bool(value: str) -> bool | None:
    low = value.strip().lower()
    if low in _TRUE_TOKENS:
        return True
    if low in _FALSE_TOKENS:
        return False
    return None


def build_pack_from_csv(
    csv_text: str,
    mapping: dict[str, str],
    *,
    pack_meta: dict[str, Any] | None = None,
    delimiter: str | None = None,
    alias_delimiter: str = "|",
    import_mode: str = "standard",
) -> tuple[dict[str, Any], list[int]]:
    if import_mode not in ("standard", "bilingual_basic"):
        raise ValueError("不支持的 CSV 导入模式")
    headers, data_rows, _ = _parse_rows(csv_text, delimiter=delimiter)
    header_index: dict[str, int] = {}
    for idx, h in enumerate(headers):
        if h and h not in header_index:
            header_index[h] = idx

    required_fields = (
        (("termEn", "英文原词"), ("termZh", "中文译名"))
        if import_mode == "bilingual_basic"
        else (("termEn", "英文原词"), ("briefDef", "简明释义"))
    )
    for req_field, label in required_fields:
        col_name = str(mapping.get(req_field) or "").strip()
        if not col_name or col_name not in header_index:
            raise ValueError(f"请先映射必填列：{label} ({req_field})")

    meta = pack_meta or {}
    pack_name = str(meta.get("name") or "").strip() or "CSV 导入术语包"
    pack_version = str(meta.get("version") or "").strip() or "1.0.0"
    pack_domain = str(meta.get("domain") or "").strip() or "AI / LLM"
    pack_author = str(meta.get("author") or "").strip()
    pack_desc = str(meta.get("description") or "").strip() or f"由 CSV 映射导入（共 {len(data_rows)} 行）"
    pack_license = str(meta.get("license") or "").strip() or "NOASSERTION"
    raw_id = str(meta.get("id") or "").strip()
    if not raw_id:
        digest = hashlib.sha256(csv_text.lstrip("\ufeff").encode("utf-8")).hexdigest()[:12]
        raw_id = f"csv-{digest}"
    sep = alias_delimiter if alias_delimiter in ("|", ";", ",") else "|"

    def cell(row: list[str], field: str) -> str:
        col = str(mapping.get(field) or "").strip()
        idx = header_index.get(col)
        if idx is None or idx >= len(row):
            return ""
        return row[idx].strip()

    terms: list[dict[str, Any]] = []
    invalid_rows: list[int] = []
    sense_counts: dict[tuple[str, str], int] = {}
    for row_num, row in enumerate(data_rows, start=2):
        en = cell(row, "termEn")
        raw_zh = cell(row, "termZh")
        brief = cell(row, "briefDef")
        if import_mode == "bilingual_basic":
            if not en or not raw_zh:
                invalid_rows.append(row_num)
                continue
            term_zh = raw_zh
        else:
            if not en or not brief:
                invalid_rows.append(row_num)
                continue
            term_zh = raw_zh or en
        aliases = _split_list(cell(row, "aliases"), sep)
        detail = cell(row, "detailDef")
        domain = cell(row, "domain") or pack_domain
        formula = cell(row, "formula")
        related = _split_list(cell(row, "relatedTerms"), sep)
        src_name = cell(row, "sourceName")
        src_url = safe_link(cell(row, "sourceUrl"))

        raw_matching: dict[str, Any] = {}
        for bool_field in ("caseSensitive", "strictAcronym", "wholeWord"):
            bval = _parse_bool(cell(row, bool_field))
            if bval is not None:
                raw_matching[bool_field] = bval
        secs = _split_list(cell(row, "sections"), sep)
        if secs:
            raw_matching["sections"] = secs
        ex_secs = _split_list(cell(row, "excludeSections"), sep)
        if ex_secs:
            raw_matching["excludeSections"] = ex_secs
        matching = normalize_matching(raw_matching) if raw_matching else {}

        if import_mode == "bilingual_basic":
            norm_en = re.sub(r"\s+", " ", en).strip().casefold()
            norm_dom = re.sub(r"[^\w]+", "-", domain.strip().lower()).strip("-") or "general"
            skey = (norm_dom, norm_en)
            sense_idx = sense_counts.get(skey, 0)
            sense_counts[skey] = sense_idx + 1
            key_material = f"{raw_id}|{norm_dom}|{norm_en}|{sense_idx}"
            stable_hash = hashlib.sha256(key_material.encode("utf-8")).hexdigest()[:12]
            entry_id = f"csv-{norm_dom[:24]}-{stable_hash}"
        else:
            entry_id = f"csv-{row_num}"

        entry: dict[str, Any] = {
            "id": entry_id,
            "termEn": en,
            "termZh": term_zh,
            "aliases": aliases,
            "detailDef": detail,
            "domain": domain,
        }
        if import_mode == "bilingual_basic":
            entry["entryLevel"] = "basic"
            if brief:
                entry["briefDef"] = brief
            entry["provenance"] = {
                "translation": {"method": "source", "review": "unreviewed", **({"sourceRef": 0} if src_url or src_name else {})},
                "definition": {"method": "source" if brief else "none", "review": "unreviewed"},
            }
        else:
            entry["briefDef"] = brief
        if formula:
            entry["formula"] = formula
        if related:
            entry["relatedTerms"] = related
        if src_name:
            entry["sourceName"] = src_name
        if src_url:
            entry["sourceUrl"] = src_url
            entry["sources"] = [{"title": src_name or en, "url": src_url}]
        elif src_name and import_mode == "bilingual_basic":
            entry["sources"] = [{"title": src_name}]
        if matching:
            entry["matching"] = matching
        terms.append(entry)

    if not terms:
        msg = (
            "CSV 中没有有效词条（双语基础模式每条需要英文原词与中文译名）"
            if import_mode == "bilingual_basic"
            else "CSV 中没有有效词条（每条至少需要英文原词与简明释义）"
        )
        raise ValueError(msg)

    pack_payload: dict[str, Any] = {
        "schemaVersion": 2,
        "type": "term-pack",
        "id": raw_id,
        "name": pack_name,
        "version": pack_version,
        "domain": pack_domain,
        "categories": meta.get("categories") or [pack_domain],
        "description": pack_desc,
        "author": pack_author,
        "compatibility": {"minAppVersion": APP_VERSION},
        "distribution": {"access": "private"},
        "licensing": {"license": pack_license},
        "terms": terms,
    }
    return pack_payload, invalid_rows
