"""Static offline catalog and opt-in signed remote catalog. No startup requests."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
from datetime import datetime
from pathlib import Path
from urllib.parse import urljoin

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .. import builtin_packs, db
from ..services import net_utils
from .manifest import identifier, normalize_manifest, strings

BUNDLED = json.loads(Path(__file__).with_name("catalog.json").read_text("utf-8"))
OFFICIAL_ID = "official"
CACHE_KEY = "signed_term_catalog_v2"


def bundled_pack(pack_id: str) -> dict:
    meta = next((p for p in BUNDLED["packs"] if p["id"] == pack_id), None)
    pack = builtin_packs.get_builtin_pack(pack_id)
    if not meta or not pack:
        raise ValueError("未找到内置术语包")
    raw = json.dumps(pack, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    if hashlib.sha256(raw).hexdigest() != meta["sha256"]:
        raise ValueError("内置术语包完整性检查失败")
    return {**pack, **meta, "languages": ["en", "zh-CN"]}


def verify_signature(data: bytes, signature: str) -> None:
    try:
        key = base64.b64decode(os.environ.get("PAPERLENS_CATALOG_KEY", ""), validate=True)
        Ed25519PublicKey.from_public_bytes(key).verify(base64.b64decode(signature, validate=True), data)
    except (ValueError, TypeError, InvalidSignature) as exc:
        raise ValueError("官方目录或术语包签名无效") from exc


def validate_digest(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch("[a-fA-F0-9]{64}", value):
        raise ValueError("无效的 SHA-256 摘要")
    return value.lower()


def parse_signed_index(envelope: dict, url: str) -> dict:
    if not isinstance(envelope, dict) or not envelope.get("payload"):
        raise ValueError("缺少签名目录")
    payload = base64.b64decode(envelope["payload"], validate=True)
    verify_signature(payload, envelope.get("signature", ""))
    raw = json.loads(payload)
    if not isinstance(raw, dict) or raw.get("schemaVersion") != 2 or not isinstance(raw.get("packs"), list):
        raise ValueError("不支持的官方目录格式")
    categories = {item["id"]: item for item in BUNDLED["categories"]}
    for item in raw.get("categories", []):
        cid = identifier(item["id"])
        categories[cid] = {"id": cid, "name": str(item["name"]), "nameEn": str(item.get("nameEn") or ""),
                           "parentId": item.get("parentId")}
    for cid in categories:
        seen = set()
        while cid:
            if cid in seen or cid not in categories:
                raise ValueError("学科目录存在循环或缺少父分类")
            seen.add(cid)
            cid = categories[cid].get("parentId")
    items = {}
    urls = set()
    for entry in raw["packs"]:
        if not isinstance(entry, dict):
            raise ValueError("官方索引中存在无效项目")
        if entry.get("type", "term-pack") != "term-pack":
            continue
        meta = normalize_manifest(entry)
        if not entry.get("id") or not entry.get("version") or meta["id"] in items:
            raise ValueError("官方目录缺少 ID、版本或有重复 ID")
        if not isinstance(entry.get("signature"), str) or not entry.get("signature") or not entry.get("downloadUrl"):
            raise ValueError("官方资源缺少签名或地址")
        download_url = net_utils.validate_http_url(urljoin(url, entry["downloadUrl"]))
        if download_url in urls:
            raise ValueError("官方目录含重复的下载链接")
        urls.add(download_url)
        items[meta["id"]] = {
            **meta, "downloadUrl": download_url,
            "sourceType": "official", "registryId": OFFICIAL_ID,
            "sha256": validate_digest(entry.get("sha256")), "signature": entry["signature"],
            "termCount": int(entry["termCount"]),
        }
    return {"categories": list(categories.values()), "packs": list(items.values())}


async def official_catalog(refresh: bool = False) -> dict:
    url = os.environ.get("PAPERLENS_CATALOG_URL", "").strip()
    fallback = {"categories": BUNDLED["categories"], "packs": [], "configured": bool(url), "error": ""}
    if not url:
        return fallback
    if not os.environ.get("PAPERLENS_CATALOG_KEY"):
        return {**fallback, "error": "未配置官方目录公钥"}
    if refresh:
        try:
            async with net_utils.make_async_client(timeout=8.0) as client:
                envelope = await net_utils.fetch_json_limited(client, url)
            result = parse_signed_index(envelope, url)
            result["fetchedAt"] = datetime.now().strftime("%Y-%m-%d %H:%M")
            with db.get_conn() as conn:
                conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
                             (CACHE_KEY, json.dumps({"url": url, "envelope": envelope, "fetchedAt": result["fetchedAt"]})))
            return {**fallback, **result}
        except Exception as exc:
            fallback["error"] = f"官方源刷新失败，保留已有目录：{exc}"
    with db.get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key=?", (CACHE_KEY,)).fetchone()
    if row:
        try:
            cache = json.loads(row["value"])
            if cache["url"] == url:
                return {**fallback, **parse_signed_index(cache["envelope"], url), "fetchedAt": cache.get("fetchedAt")}
        except (ValueError, TypeError, KeyError, AttributeError):
            fallback["error"] = "缓存的官方目录校验失败"
    return fallback


def subscription_items(data, reg: dict) -> list[dict]:
    rows = data.get("packs") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise ValueError("索引缺少 packs 数组")
    items = []
    for raw in rows:
        if not isinstance(raw, dict) or not raw.get("name") or not raw.get("downloadUrl"):
            continue
        if raw.get("type", "term-pack") != "term-pack":
            continue
        url = net_utils.validate_http_url(urljoin(reg["url"], raw["downloadUrl"]))
        item_id = identifier(raw.get("id") or "pack-reg-" + hashlib.sha256(url.encode()).hexdigest()[:16])
        categories = strings(raw.get("categories")) or [str(raw.get("category") or "general")]
        licensing = raw.get("licensing") or {}
        items.append({
            "id": item_id, "name": str(raw["name"]), "nameEn": str(raw.get("nameEn") or ""),
            "category": categories[0], "categories": categories, "tags": strings(raw.get("tags")),
            "domain": str(raw.get("domain") or categories[-1]),
            "version": str(raw.get("version") or "1.0.0"),
            "author": str(raw.get("author") or reg["name"]),
            "license": db.declared_license(licensing.get("license") or raw.get("license")),
            "description": str(raw.get("description") or ""),
            "termCount": int(raw.get("termCount") or 0), "downloadUrl": url,
            "registryId": reg["id"], "registryName": reg["name"],
            "sha256": validate_digest(raw["sha256"]) if "sha256" in raw else None,
        })
    if rows and not items:
        raise ValueError("订阅源没有可识别的术语包")
    return items
