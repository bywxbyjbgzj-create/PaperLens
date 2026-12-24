"""Static offline catalog and opt-in signed remote catalog (v1.9.0 + market198 dual-view).

Zero network requests on startup, market open, or paper analysis.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urljoin

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .. import builtin_packs, db, term_store
from ..services import net_utils
from . import pack_cache
from .manifest import APP_VERSION, identifier, normalize_manifest, strings, version_number

BUNDLED = json.loads(Path(__file__).with_name("catalog.json").read_text("utf-8"))
OFFICIAL_ID = "official"
CACHE_KEY = "signed_term_catalog_v2"
EXT_CACHE_KEY_PREFIX = "signed_market198_ext_"
MARKET_FORMAT_VERSION = 1

_SAFE_PACK_PATH_RE = re.compile(r"^packs/[A-Za-z0-9._-]+-[a-f0-9]{64}\.json$")


def _key_fingerprint(key_b64: str | None = None) -> str:
    raw = (key_b64 if key_b64 is not None else os.environ.get("PAPERLENS_CATALOG_KEY", "")).strip()
    if not raw:
        return ""
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _ext_cache_key(url: str, key_fp: str) -> str:
    sig = hashlib.sha256(f"{url}|{key_fp}|v{MARKET_FORMAT_VERSION}".encode("utf-8")).hexdigest()[:16]
    return f"{EXT_CACHE_KEY_PREFIX}{sig}"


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


def _validate_categories(raw_cats: list[Any], base: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    categories = dict(base)
    for item in raw_cats or []:
        cid = identifier(item["id"])
        categories[cid] = {
            "id": cid,
            "name": str(item["name"]),
            "nameEn": str(item.get("nameEn") or ""),
            "parentId": item.get("parentId"),
        }
    for cid in categories:
        seen = set()
        cur = cid
        while cur:
            if cur in seen or cur not in categories:
                raise ValueError("学科目录存在循环或缺少父分类")
            seen.add(cur)
            cur = categories[cur].get("parentId")
    return categories


def _validate_safe_rel_path(rel_url: Any) -> str:
    if not isinstance(rel_url, str) or not _SAFE_PACK_PATH_RE.fullmatch(rel_url.strip()):
        raise ValueError(f"不安全的官方资源路径：{rel_url}")
    return rel_url.strip()


def parse_signed_index(envelope: dict, url: str) -> dict:
    if not isinstance(envelope, dict) or not envelope.get("payload"):
        raise ValueError("缺少签名目录")
    payload = base64.b64decode(envelope["payload"], validate=True)
    verify_signature(payload, envelope.get("signature", ""))
    raw = json.loads(payload)
    if not isinstance(raw, dict) or raw.get("schemaVersion") != 2 or not isinstance(raw.get("packs"), list):
        raise ValueError("不支持的官方目录格式")
    base_cats = {item["id"]: item for item in BUNDLED["categories"]}
    categories = _validate_categories(raw.get("categories", []), base_cats)
    items: dict[str, dict[str, Any]] = {}
    urls: set[str] = set()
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
            **meta,
            "downloadUrl": download_url,
            "sourceType": "official",
            "registryId": OFFICIAL_ID,
            "sha256": validate_digest(entry.get("sha256")),
            "signature": entry["signature"],
            "termCount": int(entry["termCount"]),
        }

    market198_desc: dict[str, Any] | None = None
    raw_ext = raw.get("market198")
    if raw_ext is not None:
        if not isinstance(raw_ext, dict):
            raise ValueError("market198 扩展描述符无效")
        if raw_ext.get("kind") != "catalog-extension":
            raise ValueError("market198 资源类型无效")
        if raw_ext.get("formatVersion") != MARKET_FORMAT_VERSION:
            raise ValueError("不支持的 market198 格式版本")
        rel = _validate_safe_rel_path(raw_ext.get("downloadUrl"))
        ext_sha = validate_digest(raw_ext.get("sha256"))
        ext_sig = raw_ext.get("signature")
        if not isinstance(ext_sig, str) or not ext_sig:
            raise ValueError("market198 扩展目录缺少签名")
        size_bytes = int(raw_ext.get("sizeBytes") or 0)
        if size_bytes < 0 or size_bytes > net_utils.MAX_REMOTE_BYTES:
            raise ValueError("market198 扩展目录大小超出限制")
        market198_desc = {
            "kind": "catalog-extension",
            "formatVersion": MARKET_FORMAT_VERSION,
            "generation": str(raw_ext.get("generation") or ""),
            "downloadUrl": net_utils.validate_http_url(urljoin(url, rel)),
            "relativePath": rel,
            "sha256": ext_sha,
            "signature": ext_sig,
            "sizeBytes": size_bytes,
        }

    return {
        "categories": list(categories.values()),
        "packs": list(items.values()),
        "market198": market198_desc,
    }


def parse_market_extension(
    raw_bytes: bytes,
    descriptor: dict[str, Any],
    base_url: str,
    base_categories: list[dict[str, Any]],
) -> dict[str, Any]:
    if len(raw_bytes) > net_utils.MAX_REMOTE_BYTES:
        raise ValueError("扩展目录超出 5 MiB 上限")
    expected_size = int(descriptor.get("sizeBytes") or 0)
    if expected_size and len(raw_bytes) != expected_size:
        raise ValueError("扩展目录字节长度与签名描述符不一致")
    digest = hashlib.sha256(raw_bytes).hexdigest()
    if digest != validate_digest(descriptor.get("sha256")):
        raise ValueError("扩展目录 SHA-256 摘要不匹配")
    verify_signature(raw_bytes, descriptor.get("signature", ""))

    raw = json.loads(raw_bytes)
    if not isinstance(raw, dict) or raw.get("kind") != "catalog-extension":
        raise ValueError("扩展目录类型不合法")
    if raw.get("formatVersion") != MARKET_FORMAT_VERSION:
        raise ValueError("不支持的扩展目录格式版本")
    generation = str(raw.get("generation") or "")
    if descriptor.get("generation") and generation != descriptor["generation"]:
        raise ValueError("扩展目录代际与根目录指针不一致")

    base_map = {item["id"]: item for item in base_categories}
    categories = _validate_categories(raw.get("categories", []), base_map)

    packs: dict[str, dict[str, Any]] = {}
    urls: set[str] = set()
    for entry in raw.get("packs") or []:
        if not isinstance(entry, dict) or entry.get("kind", "term-pack") != "term-pack":
            raise ValueError("扩展目录 packs 含非术语包资源")
        pid = identifier(entry.get("id"))
        ver = str(entry.get("version") or "").strip()
        if not ver or pid in packs:
            raise ValueError(f"扩展目录存在缺少版本或重复的 ID：{pid}")
        rel = _validate_safe_rel_path(entry.get("downloadUrl"))
        dl_url = net_utils.validate_http_url(urljoin(base_url, rel))
        if dl_url in urls:
            raise ValueError("扩展目录含重复的下载链接")
        urls.add(dl_url)
        sig = entry.get("signature")
        if not isinstance(sig, str) or not sig:
            raise ValueError(f"扩展包缺少签名：{pid}")
        sha = validate_digest(entry.get("sha256"))
        size_b = int(entry.get("sizeBytes") or 0)

        compat = entry.get("compatibility") if isinstance(entry.get("compatibility"), dict) else {}
        min_app = compat.get("minAppVersion")
        requires_upgrade = False
        if min_app:
            try:
                requires_upgrade = version_number(str(min_app)) > version_number(APP_VERSION)
            except ValueError as exc:
                raise ValueError(f"扩展包最低版本格式无效：{pid}") from exc

        if requires_upgrade:
            meta = {
                "schemaVersion": int(entry.get("schemaVersion") or 2),
                "type": "term-pack",
                "id": pid,
                "name": str(entry.get("name") or pid),
                "nameEn": str(entry.get("nameEn") or ""),
                "version": ver,
                "categories": strings(entry.get("categories")) or [str(entry.get("category") or "general")],
                "category": (strings(entry.get("categories")) or [str(entry.get("category") or "general")])[0],
                "domain": str(entry.get("domain") or "general"),
                "description": str(entry.get("description") or ""),
                "author": str(entry.get("author") or ""),
                "license": db.declared_license((entry.get("licensing") or {}).get("license") or entry.get("license")),
                "licensing": entry.get("licensing") if isinstance(entry.get("licensing"), dict) else {},
                "compatibility": compat,
                "quality": entry.get("quality") if isinstance(entry.get("quality"), dict) else {},
                "requiresUpgrade": True,
            }
        else:
            meta = {**normalize_manifest(entry), "requiresUpgrade": False}

        packs[pid] = {
            **meta,
            "kind": "term-pack",
            "groupId": str(entry.get("groupId") or ""),
            "downloadUrl": dl_url,
            "relativePath": rel,
            "sourceType": "official",
            "registryId": OFFICIAL_ID,
            "sha256": sha,
            "signature": sig,
            "sizeBytes": size_b,
            "termCount": int(entry.get("termCount") or 0),
            "generation": generation,
        }

    indexes: list[dict[str, Any]] = []
    idx_ids: set[str] = set()
    for ientry in raw.get("indexes") or []:
        if not isinstance(ientry, dict) or ientry.get("kind") != "recommendation-index":
            raise ValueError("扩展目录 indexes 含非法资源")
        iid = identifier(ientry.get("id"))
        if iid in idx_ids:
            raise ValueError(f"重复的推荐索引 ID：{iid}")
        idx_ids.add(iid)
        rel = _validate_safe_rel_path(ientry.get("downloadUrl"))
        sig = ientry.get("signature")
        if not isinstance(sig, str) or not sig:
            raise ValueError(f"推荐索引缺少签名：{iid}")
        indexes.append({
            "kind": "recommendation-index",
            "id": iid,
            "groupId": str(ientry.get("groupId") or ""),
            "category": str(ientry.get("category") or ""),
            "packRefs": list(ientry.get("packRefs") or []),
            "entryCount": int(ientry.get("entryCount") or 0),
            "sizeBytes": int(ientry.get("sizeBytes") or 0),
            "sha256": validate_digest(ientry.get("sha256")),
            "signature": sig,
            "downloadUrl": net_utils.validate_http_url(urljoin(base_url, rel)),
            "generation": generation,
        })

    groups = [
        g for g in (raw.get("groups") or [])
        if isinstance(g, dict) and g.get("id") and isinstance(g.get("packIds"), list)
    ]

    return {
        "generation": generation,
        "categories": list(categories.values()),
        "packs": list(packs.values()),
        "groups": groups,
        "indexes": indexes,
    }


def _load_cached_extension(url: str, key_fp: str, base_categories: list[dict[str, Any]]) -> dict[str, Any] | None:
    ckey = _ext_cache_key(url, key_fp)
    with db.get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key=?", (ckey,)).fetchone()
    if not row:
        return None
    try:
        cached = json.loads(row["value"])
        if cached.get("url") != url or cached.get("keyFp") != key_fp:
            return None
        raw_bytes = base64.b64decode(cached["rawB64"], validate=True)
        return parse_market_extension(raw_bytes, cached["descriptor"], url, base_categories)
    except Exception:
        return None


def _save_cached_extension(url: str, key_fp: str, descriptor: dict[str, Any], raw_bytes: bytes) -> None:
    ckey = _ext_cache_key(url, key_fp)
    with db.get_conn() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
            (
                ckey,
                json.dumps({
                    "url": url,
                    "keyFp": key_fp,
                    "descriptor": descriptor,
                    "rawB64": base64.b64encode(raw_bytes).decode("ascii"),
                }),
            ),
        )
        term_store.set_state_value_in_conn(conn, "catalogGeneration", descriptor.get("generation", ""))


def _merge_legacy_and_ext(base: dict[str, Any], ext: dict[str, Any] | None, warnings: list[str]) -> dict[str, Any]:
    if not ext:
        return {
            **base,
            "groups": [],
            "indexes": [],
            "generation": "",
            "warnings": warnings,
        }
    seen_ids: dict[str, dict[str, Any]] = {p["id"]: p for p in base["packs"]}
    for p in ext["packs"]:
        # Extension packs use distinct namespace; never silently overwrite legacy pack with mismatched content
        if p["id"] in seen_ids and seen_ids[p["id"]].get("sha256") != p.get("sha256"):
            warnings.append(f"忽略冲突的扩展包 ID：{p['id']}")
            continue
        seen_ids[p["id"]] = p
    return {
        **base,
        "categories": ext["categories"],
        "packs": list(seen_ids.values()),
        "groups": ext["groups"],
        "indexes": ext["indexes"],
        "generation": ext["generation"],
        "warnings": warnings,
    }


def _compute_index_status(indexes: list[dict[str, Any]], generation: str, url: str, key_fp: str) -> dict[str, Any]:
    if not indexes:
        return {"status": "unsynced", "totalIndexes": 0, "syncedIndexes": 0, "staleIndexes": 0, "totalBytes": 0}
    assets = term_store.list_index_assets(source_url=url, key_fp=key_fp)
    by_id = {a["assetId"]: a for a in assets}
    cached_digests = pack_cache.cached_index_digests()
    synced = 0
    stale = 0
    total_bytes = sum(int(i.get("sizeBytes") or 0) for i in indexes)
    for idx in indexes:
        a = by_id.get(idx["id"])
        if a and a["sha256"] == idx["sha256"] and a["generation"] == generation and idx["sha256"] in cached_digests:
            synced += 1
        elif a and a["sha256"] in cached_digests:
            stale += 1
    if synced == len(indexes):
        status = "synced"
    elif synced > 0:
        status = "partial"
    elif stale > 0:
        status = "stale"
    else:
        status = "unsynced"
    return {
        "status": status,
        "totalIndexes": len(indexes),
        "syncedIndexes": synced,
        "staleIndexes": stale,
        "totalBytes": total_bytes,
    }


async def official_catalog(refresh: bool = False) -> dict:
    url = os.environ.get("PAPERLENS_CATALOG_URL", "").strip()
    key_b64 = os.environ.get("PAPERLENS_CATALOG_KEY", "").strip()
    key_fp = _key_fingerprint(key_b64)
    fallback = {
        "categories": BUNDLED["categories"],
        "packs": [],
        "groups": [],
        "indexes": [],
        "generation": "",
        "configured": bool(url),
        "error": "",
        "warnings": [],
        "indexStatus": {"status": "unsynced", "totalIndexes": 0, "syncedIndexes": 0, "staleIndexes": 0, "totalBytes": 0},
    }
    if not url:
        return fallback
    if not key_b64:
        return {**fallback, "error": "未配置官方目录公钥"}

    warnings: list[str] = []
    if refresh:
        try:
            async with net_utils.make_async_client(timeout=8.0) as client:
                envelope = await net_utils.fetch_json_limited(client, url, block_private=True, official=True)
                parsed = parse_signed_index(envelope, url)
                ext_result: dict[str, Any] | None = None
                ext_desc = parsed.get("market198")
                if ext_desc:
                    try:
                        ext_bytes = await net_utils.fetch_bytes_limited(
                            client, ext_desc["downloadUrl"], block_private=True, official=True
                        )
                        ext_result = parse_market_extension(ext_bytes, ext_desc, url, parsed["categories"])
                        _save_cached_extension(url, key_fp, ext_desc, ext_bytes)
                    except Exception as ext_exc:
                        warnings.append(f"扩展目录刷新失败，已回退到上次有效代：{ext_exc}")
                        ext_result = _load_cached_extension(url, key_fp, parsed["categories"])
                parsed["fetchedAt"] = datetime.now().strftime("%Y-%m-%d %H:%M")
                with db.get_conn() as conn:
                    conn.execute(
                        "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
                        (CACHE_KEY, json.dumps({"url": url, "keyFp": key_fp, "envelope": envelope, "fetchedAt": parsed["fetchedAt"]})),
                    )
                merged = _merge_legacy_and_ext(parsed, ext_result, warnings)
                merged["indexStatus"] = _compute_index_status(merged["indexes"], merged["generation"], url, key_fp)
                return {**fallback, **merged}
        except Exception as exc:
            fallback["error"] = f"官方源刷新失败，保留已有目录：{exc}"

    with db.get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key=?", (CACHE_KEY,)).fetchone()
    if row:
        try:
            cache = json.loads(row["value"])
            # Accept legacy cache without keyFp only if URL matches (and signature re-verifies!)
            if cache["url"] == url and cache.get("keyFp", key_fp) == key_fp:
                parsed = parse_signed_index(cache["envelope"], url)
                ext_result = _load_cached_extension(url, key_fp, parsed["categories"]) if parsed.get("market198") else None
                if parsed.get("market198") and ext_result is None:
                    warnings.append("扩展目录尚未缓存，请刷新目录")
                merged = _merge_legacy_and_ext(parsed, ext_result, warnings)
                merged["fetchedAt"] = cache.get("fetchedAt")
                merged["indexStatus"] = _compute_index_status(merged["indexes"], merged["generation"], url, key_fp)
                return {**fallback, **merged}
        except (ValueError, TypeError, KeyError, AttributeError):
            fallback["error"] = "缓存的官方目录校验失败"
    return fallback


def _verified_index(raw: bytes, idx: dict, packs: dict[str, dict]) -> dict:
    """Check both signed index layouts against the active signed pack descriptors."""
    if len(raw) != int(idx.get("sizeBytes") or len(raw)):
        raise ValueError("索引字节长度不匹配")
    if hashlib.sha256(raw).hexdigest() != idx["sha256"]:
        raise ValueError("索引摘要不匹配")
    verify_signature(raw, idx["signature"])
    obj = json.loads(raw)
    if not isinstance(obj, dict) or obj.get("kind") != "recommendation-index" or obj.get("formatVersion") != 1:
        raise ValueError("索引资源类型或版本非法")
    fields = ("packId", "packVersion", "packSha256")
    refs = obj.get("packRefs")
    if "packRefs" not in obj or any(k in obj for k in fields):
        single = [{k: obj.get(k) for k in fields}]
        if "packRefs" in obj and refs != single:
            raise ValueError("索引绑定声明冲突")
        refs = single
    if not refs or refs != idx.get("packRefs"):
        raise ValueError("索引绑定的词包身份不一致")
    for ref in refs:
        pack = packs.get(ref["packId"])
        if (not pack or ref.get("packVersion") != pack["version"]
                or ref.get("packSha256") != pack["sha256"]
                or pack.get("groupId") != idx["groupId"]
                or idx["category"] not in pack.get("categories", [])):
            raise ValueError("索引与当前目录词包不匹配")
    entries = obj.get("entries")
    if (obj.get("groupId", idx["groupId"]) != idx["groupId"]
            or obj.get("category") != idx["category"] or not isinstance(entries, list)
            or len(entries) != idx["entryCount"]
            or any(not isinstance(e, dict) or e.get("category", idx["category"]) != idx["category"]
                   for e in entries)):
        raise ValueError("索引分类、分组或数量不一致")
    return {**obj, "packRefs": refs}


async def sync_recommendation_indexes(
    group_ids: list[str] | None = None,
    *,
    progress_cb: Callable[[int, int, str], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Explicit opt-in download & verification of lightweight recommendation indexes."""
    url = os.environ.get("PAPERLENS_CATALOG_URL", "").strip()
    key_fp = _key_fingerprint()
    cat = await official_catalog(refresh=False)
    packs = {p["id"]: p for p in cat.get("packs", [])}
    indexes = cat.get("indexes") or []
    generation = cat.get("generation") or ""
    if group_ids:
        wanted = set(group_ids)
        indexes = [i for i in indexes if i.get("groupId") in wanted]
    if not indexes:
        return {"synced": 0, "skipped": 0, "failed": [], "generation": generation, "cancelled": False}

    synced = 0
    skipped = 0
    failed: list[dict[str, str]] = []
    cancelled = False
    total = len(indexes)

    async with net_utils.make_async_client(timeout=12.0) as client:
        for i, idx in enumerate(indexes, start=1):
            if cancel_check and cancel_check():
                cancelled = True
                break
            iid = idx["id"]
            if progress_cb:
                progress_cb(i - 1, total, iid)
            existing_bytes = pack_cache.read_index(idx["sha256"])
            if existing_bytes is not None:
                try:
                    _verified_index(existing_bytes, idx, packs)
                    ok, fpath = pack_cache.store_index(existing_bytes)
                    term_store.upsert_index_asset({
                        "assetId": iid,
                        "sourceUrl": url,
                        "keyFp": key_fp,
                        "generation": generation,
                        "groupId": idx["groupId"],
                        "packId": (idx["packRefs"][0]["packId"] if idx.get("packRefs") else ""),
                        "packVersion": (idx["packRefs"][0]["packVersion"] if idx.get("packRefs") else ""),
                        "packSha256": (idx["packRefs"][0]["packSha256"] if idx.get("packRefs") else ""),
                        "sha256": idx["sha256"],
                        "sizeBytes": len(existing_bytes),
                        "filePath": fpath,
                        "status": "synced",
                    })
                    skipped += 1
                    continue
                except ValueError:
                    pass
            try:
                raw = await net_utils.fetch_bytes_limited(client, idx["downloadUrl"], block_private=True, official=True)
                _verified_index(raw, idx, packs)
                ok, fpath = pack_cache.store_index(raw)
                if not ok:
                    raise ValueError("磁盘空间不足，无法缓存推荐索引")
                term_store.upsert_index_asset({
                    "assetId": iid,
                    "sourceUrl": url,
                    "keyFp": key_fp,
                    "generation": generation,
                    "groupId": idx["groupId"],
                    "packId": (idx["packRefs"][0]["packId"] if idx.get("packRefs") else ""),
                    "packVersion": (idx["packRefs"][0]["packVersion"] if idx.get("packRefs") else ""),
                    "packSha256": (idx["packRefs"][0]["packSha256"] if idx.get("packRefs") else ""),
                    "sha256": idx["sha256"],
                    "sizeBytes": len(raw),
                    "filePath": fpath,
                    "status": "synced",
                })
                synced += 1
            except Exception as exc:
                failed.append({"id": iid, "error": str(exc)})
            if progress_cb:
                progress_cb(i, total, iid)

    return {
        "synced": synced,
        "skipped": skipped,
        "failed": failed,
        "generation": generation,
        "cancelled": cancelled,
    }


def load_verified_index_packs(official: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    """Read ONLY verified cached recommendation indexes matching the current catalog generation (zero network)."""
    out: dict[str, list[dict[str, Any]]] = {}
    generation = official.get("generation") or ""
    if not generation:
        return out
    for idx in official.get("indexes") or []:
        if idx.get("generation") != generation:
            continue
        raw = pack_cache.read_index(idx["sha256"])
        if raw is None:
            continue
        try:
            obj = _verified_index(raw, idx, {p["id"]: p for p in official.get("packs", [])})
            pack_refs = obj.get("packRefs") or []
            # Attribute lightweight entries to their primary shard or group pack IDs
            target_pid = pack_refs[0]["packId"] if pack_refs else idx["groupId"]
            entries = []
            for e in obj.get("entries") or []:
                en = str(e.get("termEn") or "").strip()
                if not en:
                    continue
                entries.append({
                    "id": e.get("entryId") or "",
                    "conceptId": e.get("conceptId") or "",
                    "termEn": en,
                    "termZh": "",
                    "aliases": list(e.get("aliases") or []),
                    "matching": e.get("matching") if isinstance(e.get("matching"), dict) else {},
                    "hasTranslation": bool(e.get("hasZh")),
                    "hasDefinition": bool(e.get("hasBriefDef", e.get("hasDef"))),
                    "isLightweightIndex": True,
                })
            if entries:
                out.setdefault(target_pid, []).extend(entries)
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
    return out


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
            "id": item_id,
            "name": str(raw["name"]),
            "nameEn": str(raw.get("nameEn") or ""),
            "category": categories[0],
            "categories": categories,
            "tags": strings(raw.get("tags")),
            "domain": str(raw.get("domain") or categories[-1]),
            "version": str(raw.get("version") or "1.0.0"),
            "author": str(raw.get("author") or reg["name"]),
            "license": db.declared_license(licensing.get("license") or raw.get("license")),
            "description": str(raw.get("description") or ""),
            "termCount": int(raw.get("termCount") or 0),
            "downloadUrl": url,
            "registryId": reg["id"],
            "registryName": reg["name"],
            "sha256": validate_digest(raw["sha256"]) if "sha256" in raw else None,
        })
    if rows and not items:
        raise ValueError("订阅源没有可识别的术语包")
    return items
