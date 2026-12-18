"""Shared data contract. Only the term-pack handler ships in this release."""
from __future__ import annotations

import re
import uuid
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

from .. import db

APP_VERSION = "1.8.2"
ExtensionType = Literal["term-pack", "plugin", "theme", "prompt-pack", "reading-template", "matrix-template"]


class ExtensionHandler(Protocol):
    kind: ExtensionType

    def validate(self, raw: dict, *, trusted: bool = False) -> dict: ...
    def install(self, data: dict, **options: Any) -> dict: ...


def strings(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or any(not isinstance(i, str) for i in value):
        raise ValueError("分类、标签、语言和别名须为字符串数组")
    return list(dict.fromkeys(i.strip() for i in value if i.strip()))


def record(value: Any) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("元数据字段须为对象")
    return value


def safe_link(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    parsed = urlsplit(value.strip())
    if parsed.scheme not in ("https", "http") or not parsed.hostname or parsed.username:
        return ""
    return value.strip()


def identifier(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[\w.-][\w. -]{0,159}", value.strip()):
        raise ValueError("无效的术语包或词条 ID")
    if value.strip() in (".", "..", "all", "personal"):
        raise ValueError("不可使用保留 ID")
    return value.strip()


def version_number(value: str) -> tuple[int, ...]:
    if not re.fullmatch(r"\d{1,6}\.\d{1,6}\.\d{1,6}", value):
        raise ValueError("最低兼容版本须为 x.y.z")
    return tuple(map(int, value.split(".")))


def normalize_manifest(raw: dict) -> dict:
    if raw.get("type", "term-pack") != "term-pack":
        raise ValueError("当前仅支持数据型术语包，不支持其他扩展")
    schema = raw.get("schemaVersion", 1)
    if isinstance(schema, bool) or str(schema) not in ("1", "2"):
        raise ValueError("不支持此术语包格式版本")
    if any(k in raw for k in ("main", "entrypoint", "scripts", "permissions")):
        raise ValueError("术语包不可包含可执行入口或权限声明")
    name = raw.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("术语包缺少 name 字段")
    if str(schema) == "2":
        if schema != 2 or not raw.get("id") or not str(raw.get("version") or "").strip() or raw.get("type") != "term-pack":
            raise ValueError("V2 术语包需要 type、id 和 version")
        if not isinstance(raw.get("publisher", {}), dict):
            raise ValueError("V2 publisher 必须为对象")
    pack_id = identifier(raw.get("id") or f"pack-custom-{uuid.uuid4().hex[:12]}")
    compatibility = record(raw.get("compatibility"))
    minimum = compatibility.get("minAppVersion")
    if minimum is not None and version_number(str(minimum)) > version_number(APP_VERSION):
        raise ValueError(f"请先升级到 PaperLens {minimum} 或更高版本")
    publisher = raw.get("publisher")
    publisher = {"name": publisher} if isinstance(publisher, str) else record(publisher)
    categories = strings(raw.get("categories")) or [str(raw.get("category") or "general")]
    licensing = record(raw.get("licensing"))
    for field in ("license", "identifier", "attribution", "copyrightHolder", "licenseUrl"):
        if field in licensing and not isinstance(licensing[field], str):
            raise ValueError(f"licensing.{field} 必须为字符串")
    declared = db.declared_license(licensing.get("license") or licensing.get("identifier") or raw.get("license"))
    if raw.get("license") and db.declared_license(raw["license"]) != declared:
        raise ValueError("授权声明不一致，请检查 license 和 licensing")
    distribution = record(raw.get("distribution"))
    access = distribution.get("access", "free")
    if access not in ("free", "private"):
        raise ValueError("当前版本不支持此获取方式")
    return {
        "schemaVersion": int(schema), "type": "term-pack", "id": pack_id,
        "name": name.strip(), "nameEn": str(raw.get("nameEn") or ""),
        "version": str(raw.get("version") or "1.0.0"), "categories": categories,
        "category": categories[0], "domain": str(raw.get("domain") or categories[-1]),
        "description": str(raw.get("description") or ""),
        "author": str(raw.get("author") or publisher.get("name") or ""),
        "publisher": {k: str(publisher[k]) for k in ("id", "name") if publisher.get(k)},
        "tags": strings(raw.get("tags")), "languages": strings(raw.get("languages")),
        "level": str(raw.get("level") or ""), "compatibility": compatibility,
        "license": declared, "legacyLicense": str(raw.get("legacyLicense") or ""),
        "licensing": {**licensing, "license": declared, "licenseUrl": safe_link(licensing.get("licenseUrl"))},
        "updatedAtSource": str(raw.get("updatedAt") or raw.get("updatedAtSource") or ""),
        "distribution": {"access": access},
    }


def _has_unsafe_nested_quantifier(pattern: str) -> bool:
    """Reject obvious catastrophic-backtracking regex shapes (ReDoS guard)."""
    in_class = False
    escaped = False
    group_has_quant: list[bool] = []
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if ch == "\\":
            escaped = True
            i += 1
            continue
        if in_class:
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class = True
            i += 1
            continue
        if ch == "(":
            group_has_quant.append(False)
            i += 1
            continue
        if ch == ")":
            inner_q = group_has_quant.pop() if group_has_quant else False
            j = i + 1
            if j < n and pattern[j] in ("+", "*", "?", "{"):
                if inner_q:
                    return True
                if group_has_quant:
                    group_has_quant[-1] = True
            elif inner_q and group_has_quant:
                group_has_quant[-1] = True
            i += 1
            continue
        if ch in ("+", "*", "{"):
            if group_has_quant:
                group_has_quant[-1] = True
        i += 1
    return False


def normalize_matching(value: Any) -> dict[str, Any]:
    raw = record(value)
    if not raw:
        return {}
    result: dict[str, Any] = {}
    for flag in ("caseSensitive", "strictAcronym", "wholeWord"):
        if flag in raw:
            if not isinstance(raw[flag], bool):
                raise ValueError(f"matching.{flag} 必须为布尔值")
            result[flag] = raw[flag]
    if "minLength" in raw and raw["minLength"] is not None:
        ml = raw["minLength"]
        if isinstance(ml, bool) or not isinstance(ml, int) or ml < 1 or ml > 32:
            raise ValueError("matching.minLength 须为 1-32 的整数")
        result["minLength"] = ml
    for arr_key in ("sections", "excludeSections", "excludePatterns"):
        if arr_key in raw and raw[arr_key] is not None:
            items = strings(raw[arr_key])
            if arr_key in ("sections", "excludeSections"):
                if len(items) > 20:
                    raise ValueError(f"matching.{arr_key} 最多 20 项")
                if any(len(s) > 64 for s in items):
                    raise ValueError(f"matching.{arr_key} 单项不可超过 64 字符")
            if arr_key == "excludePatterns":
                if len(items) > 10:
                    raise ValueError("matching.excludePatterns 最多 10 条")
                for pat in items:
                    if len(pat) > 120:
                        raise ValueError("matching.excludePatterns 单条不可超过 120 字符")
                    if _has_unsafe_nested_quantifier(pat):
                        raise ValueError(f"matching.excludePatterns 不支持嵌套量词：{pat}")
                    try:
                        re.compile(pat)
                    except re.error as exc:
                        raise ValueError(f"matching.excludePatterns 正则无效：{pat}") from exc
            if items:
                result[arr_key] = items
    return result


def normalize_entry(item: dict, pack: dict, trusted: bool) -> dict:
    en, brief = item.get("termEn"), item.get("briefDef")
    if not isinstance(en, str) or not en.strip() or not isinstance(brief, str) or not brief.strip():
        raise ValueError("需要非空 termEn 和 briefDef")
    if pack["schemaVersion"] == 2:
        if any(not isinstance(item[k], str) for k in ("termZh", "detailDef", "formula") if k in item):
            raise ValueError("译名、释义和公式必须为字符串")
    sources = item.get("sources", [])
    if not isinstance(sources, list) or any(not isinstance(s, dict) for s in sources):
        raise ValueError("sources 必须为来源对象数组")
    for source in sources:
        if any(not isinstance(source[k], str) for k in ("title", "name", "doi", "license", "url") if k in source):
            raise ValueError("来源名称、标识和链接必须为字符串")
    sources = [{**s, "url": safe_link(s.get("url"))} for s in sources]
    primary = sources[0] if sources else {}
    verification = record(item.get("verification"))
    ai = item.get("isAiGenerated") is True or verification.get("status") == "ai_draft"
    verified = trusted and not ai and (item.get("verified") is True or verification.get("status") == "reviewed")
    result = {
        "termEn": en.strip(), "aliases": strings(item.get("aliases")),
        "termZh": str(item.get("termZh") or "").strip() or en.strip(),
        "briefDef": brief.strip(), "detailDef": str(item.get("detailDef") or "").strip(),
        "domain": str(item.get("domain") or pack["domain"]),
        "sourceRights": db.source_rights(item, pack), "userEdited": item.get("userEdited") is True,
        "sourceName": str(item.get("sourceName") or primary.get("title") or primary.get("name") or ""),
        "sourceUrl": safe_link(item.get("sourceUrl") or primary.get("url")),
        "verified": verified, "isAiGenerated": ai,
        "sources": sources, "verification": verification,
        "formula": str(item.get("formula") or ""), "relatedTerms": strings(item.get("relatedTerms")),
        "matching": normalize_matching(item.get("matching")),
    }
    if item.get("id") or pack["schemaVersion"] == 2:
        result["id"] = identifier(item.get("id"))
    return result


class TermPackHandler:
    kind: ExtensionType = "term-pack"

    def validate(self, raw: dict, *, trusted: bool = False) -> dict:
        if not isinstance(raw, dict):
            raise ValueError("术语包顶层须为 JSON 对象")
        if str(raw.get("schemaVersion")) == "2" and any(
                k in raw and not isinstance(raw[k], str) for k in ("name", "version", "license")):
            raise ValueError("名称、版本和许可必须为字符串")
        if (str(raw.get("id", "")).startswith(("pack-export-personal-", "pack-export-all-"))
                and raw.get("license") == "CC BY-SA 4.0" and raw.get("author") == "PaperLens User"):
            raw = {**raw, "license": db.NO_LICENSE, "legacyLicense": raw["license"]}
        pack = normalize_manifest(raw)
        items = raw.get("terms")
        if not isinstance(items, list) or not items:
            raise ValueError("术语包缺少非空 terms 数组")
        terms, invalid = [], []
        ids = set()
        for index, item in enumerate(items, start=1):
            try:
                term = normalize_entry(record(item), pack, trusted)
            except ValueError as exc:
                if pack["schemaVersion"] == 2 or trusted:
                    raise ValueError(f"第 {index} 条无效：{exc}") from exc
                invalid.append(index)
                continue
            if "id" in term:
                if term["id"] in ids:
                    raise ValueError(f"重复的词条 ID：{term['id']}")
                ids.add(term["id"])
            terms.append(term)
        if not terms:
            raise ValueError("无有效词条，每条至少需要 termEn 和 briefDef")
        return {**pack, "terms": terms, "invalidRows": invalid}

    def install(self, data: dict, **options: Any) -> dict:
        return db.install_term_pack(data, **options)


TERM_PACK = TermPackHandler()
