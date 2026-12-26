"""Row serializers, secret redaction, and FTS5 sync helpers."""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import sqlite3
import uuid
import zlib
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .. import db as _db
from .. import term_store
from ..config import DB_PATH, PDF_DIR
from ..seed_data import (
    INITIAL_COLLECTIONS,
    INITIAL_DEMO_PAPERS,
    INITIAL_PROVIDERS,
    INITIAL_TASK_ROUTES,
    SEED_TERMS,
)
from ..services import custom_headers, secret_store


# ---------- Row Serializers ----------

def _row_to_collection(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "parentId": row["parent_id"],
        "name": row["name"],
        "source": row["source"],
        "externalKey": row["external_key"],
        "sortOrder": row["sort_order"] if "sort_order" in row.keys() else 0,
    }


def _load_term_relations_in_conn(
    conn: sqlite3.Connection, term_ids: list[str] | None = None
) -> tuple[dict[str, list[str]], set[str]]:
    pack_map: dict[str, list[str]] = {}
    override_set: set[str] = set()
    if term_ids is None:
        for r in conn.execute("SELECT pack_id, term_id FROM term_pack_entries ORDER BY rowid ASC").fetchall():
            pack_map.setdefault(r["term_id"], []).append(r["pack_id"])
        for r in conn.execute("SELECT term_id FROM term_overrides").fetchall():
            override_set.add(r["term_id"])
    elif term_ids:
        placeholders = ",".join("?" for _ in term_ids)
        for r in conn.execute(
            f"SELECT pack_id, term_id FROM term_pack_entries WHERE term_id IN ({placeholders}) ORDER BY rowid ASC",
            tuple(term_ids),
        ).fetchall():
            pack_map.setdefault(r["term_id"], []).append(r["pack_id"])
        for r in conn.execute(
            f"SELECT term_id FROM term_overrides WHERE term_id IN ({placeholders})",
            tuple(term_ids),
        ).fetchall():
            override_set.add(r["term_id"])
    return pack_map, override_set


def _list_terms_in_conn(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    pack_map, override_set = _db._load_term_relations_in_conn(conn)
    return [
        _db._row_to_term(
            r,
            pack_ids=pack_map.get(r["id"]),
            has_override=r["id"] in override_set,
        )
        for r in conn.execute("SELECT * FROM terms ORDER BY rowid DESC")
    ]


def _is_term_user_edited_in_conn(conn: sqlite3.Connection, term_row: sqlite3.Row) -> bool:
    tkeys = term_row.keys()
    if "user_edited" in tkeys and bool(term_row["user_edited"]):
        return True
    ov = conn.execute(
        """
        SELECT 1 FROM term_overrides
        WHERE term_id = ?
          AND (
              term_en IS NOT NULL OR term_zh IS NOT NULL OR aliases_json IS NOT NULL
              OR brief_def IS NOT NULL OR detail_def IS NOT NULL OR domain IS NOT NULL
              OR source_name IS NOT NULL OR source_url IS NOT NULL
          )
        """,
        (term_row["id"],),
    ).fetchone()
    return bool(ov)


def _row_to_term(
    row: sqlite3.Row,
    *,
    include_metadata: bool = False,
    pack_ids: list[str] | None = None,
    has_override: bool | None = None,
) -> dict[str, Any]:
    keys = row.keys()
    raw_entry_json = row["entry_json"] if "entry_json" in keys else "{}"
    try:
        entry_meta = json.loads(raw_entry_json or "{}")
        if not isinstance(entry_meta, dict):
            entry_meta = {}
    except Exception:
        entry_meta = {}
    primary_pack_id = row["pack_id"] if "pack_id" in keys else None
    resolved_pack_ids = (
        list(dict.fromkeys(p for p in pack_ids if p))
        if pack_ids is not None
        else ([primary_pack_id] if primary_pack_id else [])
    )
    if primary_pack_id and primary_pack_id not in resolved_pack_ids:
        resolved_pack_ids.insert(0, primary_pack_id)
    user_edited = bool(row["user_edited"]) if "user_edited" in keys else False
    override_flag = bool(has_override) if has_override is not None else user_edited
    term_en = row["term_en"]
    term_zh = row["term_zh"]
    brief_def = row["brief_def"]
    prov = entry_meta.get("provenance") if isinstance(entry_meta.get("provenance"), dict) else None
    if "hasTranslation" in entry_meta:
        has_translation = bool(entry_meta["hasTranslation"])
    elif prov and isinstance(prov.get("translation"), dict):
        has_translation = prov["translation"].get("method") != "none" and bool(str(term_zh or "").strip())
    else:
        has_translation = bool(str(term_zh or "").strip() and str(term_zh).strip().casefold() != str(term_en).strip().casefold())
    has_definition = bool(entry_meta["hasDefinition"]) if "hasDefinition" in entry_meta else bool(str(brief_def or "").strip())
    out = {
        "id": row["id"],
        "termEn": term_en,
        "aliases": json.loads(row["aliases_json"] or "[]"),
        "termZh": term_zh,
        "briefDef": brief_def,
        "detailDef": row["detail_def"],
        "domain": row["domain"],
        "origin": row["origin"],
        **({"entryMetadata": entry_meta} if include_metadata else {}),
        "matching": entry_meta.get("matching") if isinstance(entry_meta.get("matching"), dict) else {},
        "formula": str(entry_meta.get("formula") or ""),
        "relatedTerms": list(entry_meta.get("relatedTerms") or []) if isinstance(entry_meta.get("relatedTerms"), list) else [],
        "sources": list(entry_meta.get("sources") or []) if isinstance(entry_meta.get("sources"), list) else [],
        "sourceRights": json.loads(row["source_rights"]) if "source_rights" in keys else {},
        "hasTranslation": has_translation,
        "hasDefinition": has_definition,
        "packId": primary_pack_id,
        "packIds": resolved_pack_ids,
        "sourceName": (row["source_name"] or "") if "source_name" in keys else "",
        "sourceUrl": (row["source_url"] or "") if "source_url" in keys else "",
        "verified": bool(row["verified"]) if "verified" in keys else True,
        "isAiGenerated": bool(row["is_ai_generated"]) if "is_ai_generated" in keys else False,
        "ignored": bool(row["ignored"]) if "ignored" in keys else False,
        "userEdited": user_edited,
        "hasPersonalOverride": override_flag,
        "updatedAt": row["updated_at"],
    }
    if isinstance(entry_meta.get("entryLevel"), str):
        out["entryLevel"] = entry_meta["entryLevel"]
    if isinstance(entry_meta.get("conceptId"), str):
        out["conceptId"] = entry_meta["conceptId"]
    if prov:
        out["provenance"] = prov
    return out


def _row_to_term_pack(row: sqlite3.Row) -> dict[str, Any]:
    return {
        **(json.loads(row["manifest_json"]) if "manifest_json" in row.keys() else {}),
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "domain": row["domain"],
        "version": row["version"],
        "author": row["author"],
        "description": row["description"],
        "sourceType": row["source_type"],
        "sourceUrl": row["source_url"],
        "registryId": row["registry_id"],
        "license": row["license"],
        "legacyLicense": row["legacy_license"],
        "enabled": bool(row["enabled"]),
        "boundCollectionIds": json.loads(row["bound_collection_ids_json"] or "[]"),
        "termCount": row["term_count"],
        "installedAt": row["installed_at"],
        "updatedAt": row["updated_at"],
    }


def _row_to_term_registry(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "url": row["url"],
        "enabled": bool(row["enabled"]),
        "lastFetchedAt": row["last_fetched_at"],
        "lastError": row["last_error"] or "",
        "cachedPacks": json.loads(row["cached_index_json"] or "[]"),
        "createdAt": row["created_at"],
    }


LOCAL_PROVIDER_TYPES = ("ollama", "local")
BUILTIN_PROVIDER_IDS = ("prov-deepseek", "prov-ollama")


def _is_local_provider_type(ptype: str | None) -> bool:
    return (ptype or "").strip().lower() in _db.LOCAL_PROVIDER_TYPES


def _row_to_provider(row: sqlite3.Row, *, include_secret: bool = True) -> dict[str, Any]:
    raw_stored = str(row["api_key"] or "")
    plain = secret_store.decrypt_secret(raw_stored)
    ptype = row["type"]
    has_key = True if _db._is_local_provider_type(ptype) else bool(plain.strip())
    try:
        raw_headers = str(row["custom_headers_json"] or "[]")
    except (IndexError, KeyError):
        raw_headers = "[]"
    public_headers, plain_headers = custom_headers.to_public_headers(
        custom_headers.parse_stored_headers(raw_headers)
    )
    out: dict[str, Any] = {
        "id": row["id"],
        "name": row["name"],
        "type": ptype,
        "baseUrl": row["base_url"],
        "apiKey": plain if include_secret else "",
        "hasApiKey": has_key,
        "apiKeyMasked": secret_store.mask_secret(plain),
        "keyEncrypted": secret_store.is_encrypted_value(raw_stored),
        "supportsPrefixCache": bool(row["supports_prefix_cache"]),
        "models": json.loads(row["models_json"] or "[]"),
        "customHeaders": public_headers,
        "status": row["status"],
    }
    if include_secret:
        # Internal-only plaintext map used by llm_router / probing. Stripped by redact_provider().
        out["customHeadersPlain"] = plain_headers
    return out


def redact_provider(prov: dict[str, Any]) -> dict[str, Any]:
    out = dict(prov)
    out.pop("customHeadersPlain", None)
    raw = str(out.get("apiKey") or "")
    if "hasApiKey" not in out:
        out["hasApiKey"] = True if _db._is_local_provider_type(out.get("type")) else bool(raw.strip())
    if "apiKeyMasked" not in out:
        out["apiKeyMasked"] = secret_store.mask_secret(raw)
    out["apiKey"] = ""
    return out


def redact_zotero_config(cfg: dict[str, Any]) -> dict[str, Any]:
    out = dict(cfg)
    raw = str(out.get("apiKey") or "")
    if "hasApiKey" not in out:
        out["hasApiKey"] = bool(raw.strip())
    if "apiKeyMasked" not in out:
        out["apiKeyMasked"] = secret_store.mask_secret(raw)
    out["apiKey"] = ""
    return out


def _migrate_plaintext_secrets_in_conn(conn: sqlite3.Connection) -> None:
    """Encrypt legacy plaintext API keys at rest when OS secret encryption is available."""
    if not secret_store.is_encryption_supported():
        return
    rows = conn.execute("SELECT id, type, api_key FROM model_providers").fetchall()
    for r in rows:
        raw = str(r["api_key"] or "").strip()
        if (
            not raw
            or r["type"] == "ollama"
            or (_db._is_local_provider_type(r["type"]) and raw.lower() in {"ollama", "local", "none"})
            or secret_store.is_encrypted_value(raw)
        ):
            continue
        enc = secret_store.encrypt_secret(raw)
        if enc != raw:
            conn.execute(
                "UPDATE model_providers SET api_key = ? WHERE id = ?",
                (enc, r["id"]),
            )
    zrow = conn.execute(
        "SELECT value FROM app_settings WHERE key = 'zotero_config'"
    ).fetchone()
    if zrow:
        try:
            zdata = json.loads(zrow["value"] or "{}")
        except json.JSONDecodeError:
            zdata = {}
        zraw = str(zdata.get("apiKey") or "").strip()
        if zraw and not secret_store.is_encrypted_value(zraw):
            zenc = secret_store.encrypt_secret(zraw)
            if zenc != zraw:
                zdata["apiKey"] = zenc
                conn.execute(
                    "UPDATE app_settings SET value = ? WHERE key = 'zotero_config'",
                    (json.dumps(zdata, ensure_ascii=False),),
                )


def _row_to_route(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "taskKey": row["task_key"],
        "label": row["label"],
        "description": row["description"],
        "providerId": row["provider_id"],
        "modelName": row["model_name"],
        "temperature": row["temperature"],
    }


def _row_to_formula_note(row: sqlite3.Row, include_image: bool = True) -> dict[str, Any]:
    keys = row.keys()
    anchor: dict[str, Any] = {}
    symbols: list[Any] = []
    try:
        anchor = json.loads(row["anchor_json"] or "{}") if "anchor_json" in keys else {}
    except (ValueError, TypeError):
        anchor = {}
    try:
        symbols = json.loads(row["symbols_json"] or "[]") if "symbols_json" in keys else []
    except (ValueError, TypeError):
        symbols = []
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "pageNum": row["page_num"],
        "imageDataUrl": row["image_data_url"] if include_image else None,
        "latex": row["latex"],
        "explanation": row["explanation"],
        "modelUsed": row["model_used"],
        "createdAt": row["created_at"],
        "sourceKey": (row["source_key"] or f"formula:{row['id']}") if "source_key" in keys else f"formula:{row['id']}",
        "anchor": anchor if isinstance(anchor, dict) else {},
        "symbols": symbols if isinstance(symbols, list) else [],
        "updatedAt": ((row["updated_at"] if "updated_at" in keys else "") or row["created_at"]),
    }


def _row_to_rule(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "pattern": row["pattern"],
        "matchFields": [f.strip() for f in str(row["match_fields"] or "").split(",") if f.strip()],
        "isRegex": bool(row["is_regex"]),
        "collectionIds": json.loads(row["collection_ids_json"] or "[]"),
        "addTags": json.loads(row["add_tags_json"] or "[]"),
        "priority": row["priority"],
        "enabled": bool(row["enabled"]),
        "createdAt": row["created_at"],
    }


def _row_to_saved_filter(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "filter": json.loads(row["filter_json"] or "{}"),
        "createdAt": row["created_at"],
    }


def _row_to_paper(
    row: sqlite3.Row,
    summary_row: sqlite3.Row | None,
    formula_notes: list[dict[str, Any]] | None = None,
    collection_ids: list[str] | None = None,
    lightweight: bool = False,
    page_bookmark_count: int = 0,
) -> dict[str, Any]:
    summary = (
        {
            "oneLiner": summary_row["one_liner"],
            "problem": summary_row["problem"],
            "method": summary_row["method"],
            "results": summary_row["results"],
            "limitations": summary_row["limitations"],
            "keyTermIds": json.loads(summary_row["key_term_ids_json"] or "[]"),
            "modelUsed": summary_row["model_used"],
            "updatedAt": summary_row["updated_at"],
        }
        if summary_row
        else {
            "oneLiner": "暂未生成中文导读。",
            "problem": "",
            "method": "",
            "results": "",
            "limitations": "",
            "keyTermIds": [],
            "modelUsed": "未生成",
            "updatedAt": _db._now_ts(),
        }
    )

    cids = list(dict.fromkeys(c for c in (collection_ids or []) if c and c != "col-all"))
    if collection_ids is None:
        legacy_cid = str(row["collection_id"] or "").strip()
        if legacy_cid and legacy_cid != "col-all":
            cids = [legacy_cid]

    notes_list = formula_notes if formula_notes is not None else []
    has_demo = bool(row["demo_pages_json"] and row["demo_pages_json"] != "null")

    result: dict[str, Any] = {
        "id": row["id"],
        "title": row["title"],
        "shortTitle": row["short_title"],
        "authors": json.loads(row["authors_json"] or "[]"),
        "year": row["year"],
        "venue": row["venue"],
        "arxivId": row["arxiv_id"],
        "doi": row["doi"],
        "bibtex": row["bibtex"],
        "collectionId": cids[0] if cids else "",
        "collectionIds": cids,
        "collectionLocked": bool(row["collection_locked"]) if "collection_locked" in row.keys() else False,
        "isPinned": bool(row["is_pinned"]) if "is_pinned" in row.keys() else False,
        "deleteLocked": bool(row["delete_locked"]) if "delete_locked" in row.keys() else False,
        "isKeyPaper": bool(row["is_key_paper"]) if "is_key_paper" in row.keys() else False,
        "isToRead": bool(row["is_to_read"]) if "is_to_read" in row.keys() else False,
        "pageBookmarkCount": int(page_bookmark_count or 0),
        "deletedAt": row["deleted_at"] if "deleted_at" in row.keys() else None,
        "tags": json.loads(row["tags_json"] or "[]"),
        "readStatus": row["read_status"],
        "pageCount": row["page_count"],
        "lastReadPage": row["last_read_page"],
        "addedAt": row["added_at"],
        "localFileName": row["local_file_name"],
        "termContexts": json.loads(row["term_contexts_json"] or "{}"),
        "summary": summary,
        "formulaNotes": notes_list,
        "formulaCount": len(notes_list),
        "hasDemoPages": has_demo,
        "source": row["source"],
        "externalKey": row["external_key"],
        "termsIndexed": bool(row["terms_indexed"]) if "terms_indexed" in row.keys() else True,
        "abstractText": (row["abstract_text"] or "") if "abstract_text" in row.keys() else "",
        "zoteroNoteKey": row["zotero_note_key"] if "zotero_note_key" in row.keys() else None,
    }
    has_zot_pdf = bool(row["zotero_pdf_key"]) if "zotero_pdf_key" in row.keys() else False
    if row["file_path"] or has_zot_pdf:
        result["pdfUrl"] = f"/api/papers/{row['id']}/pdf"
    if not lightweight and has_demo:
        demo = json.loads(row["demo_pages_json"])
        if demo is not None:
            result["demoPages"] = demo
    return result


# ---------- FTS5 & Internal Helpers ----------

def _sync_paper_fts_in_conn(conn: sqlite3.Connection, paper_id: str) -> None:
    conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (paper_id,))
    row = conn.execute(
        "SELECT id, title, authors_json, abstract_text, full_text_clean, deleted_at FROM papers WHERE id = ?",
        (paper_id,),
    ).fetchone()
    if not row or row["deleted_at"] is not None:
        return
    srow = conn.execute(
        "SELECT one_liner, problem, method, results, limitations FROM paper_summaries WHERE paper_id = ?",
        (paper_id,),
    ).fetchone()
    authors_str = " ".join(json.loads(row["authors_json"] or "[]"))
    summary_text = ""
    if srow:
        summary_text = " ".join(
            str(srow[k] or "") for k in ("one_liner", "problem", "method", "results", "limitations")
        )
    conn.execute(
        """
        INSERT INTO papers_fts (paper_id, title, authors, abstract_text, summary_text, full_text)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            paper_id,
            str(row["title"] or ""),
            authors_str,
            str(row["abstract_text"] or ""),
            summary_text,
            str(row["full_text_clean"] or "")[:200000],
        ),
    )


def _get_zotero_deleted_keys_in_conn(conn: sqlite3.Connection) -> set[str]:
    row = conn.execute(
        "SELECT value FROM app_settings WHERE key = 'zotero_deleted_keys'"
    ).fetchone()
    if not row or not row["value"]:
        return set()
    try:
        data = json.loads(row["value"])
        return {str(k).strip() for k in data if str(k).strip()} if isinstance(data, list) else set()
    except json.JSONDecodeError:
        return set()


def _record_zotero_deleted_keys_in_conn(conn: sqlite3.Connection, keys: list[str]) -> None:
    clean = [str(k).strip() for k in keys if str(k).strip()]
    if not clean:
        return
    merged = sorted(_db._get_zotero_deleted_keys_in_conn(conn) | set(clean))
    conn.execute(
        """
        INSERT INTO app_settings (key, value) VALUES ('zotero_deleted_keys', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (json.dumps(merged, ensure_ascii=False),),
    )


def _hard_delete_paper_in_conn(
    conn: sqlite3.Connection,
    paper_id: str,
    *,
    record_zotero_tombstone: bool = True,
) -> bool:
    row = conn.execute(
        "SELECT file_path, source, external_key FROM papers WHERE id = ?", (paper_id,)
    ).fetchone()
    if not row:
        return False
    file_path = row["file_path"]
    source = row["source"]
    ext_key = str(row["external_key"] or "").strip() if "external_key" in row.keys() else ""
    if record_zotero_tombstone and source == "zotero" and ext_key:
        _db._record_zotero_deleted_keys_in_conn(conn, [ext_key])
    conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (paper_id,))
    for _table in ("notes_fts", "paper_note_revisions", "note_tombstones", "note_conflicts"):
        try:
            conn.execute(f"DELETE FROM {_table} WHERE paper_id = ?", (paper_id,))
        except sqlite3.OperationalError:
            pass
    # 永久删除论文时一并清掉它的翻译缓存（回收站阶段保留，恢复后可继续用；查询时已排除回收站论文）
    try:
        conn.execute("DELETE FROM translation_cache WHERE paper_id = ?", (paper_id,))
    except sqlite3.OperationalError:
        pass
    conn.execute("DELETE FROM papers WHERE id = ?", (paper_id,))
    # Safety: never delete original files inside the user's Zotero library directory
    if file_path and source != "zotero":
        still_used = conn.execute(
            "SELECT 1 FROM papers WHERE file_path = ? LIMIT 1", (file_path,)
        ).fetchone()
        if not still_used:
            p = Path(file_path)
            try:
                is_managed = p.resolve().is_relative_to(_db.PDF_DIR.resolve())
            except OSError:
                is_managed = False
            if is_managed and p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass
    return True


def _load_collection_map_in_conn(conn: sqlite3.Connection) -> dict[str, list[str]]:
    res: dict[str, list[str]] = {}
    for r in conn.execute(
        "SELECT paper_id, collection_id FROM paper_collections ORDER BY added_at ASC, rowid ASC"
    ).fetchall():
        res.setdefault(r["paper_id"], []).append(r["collection_id"])
    return res


def _set_paper_collections_in_conn(
    conn: sqlite3.Connection,
    paper_id: str,
    collection_ids: list[str],
    *,
    lock_zotero: bool = True,
) -> list[str]:
    valid_existing = {
        r["id"]
        for r in conn.execute("SELECT id FROM collections WHERE id != 'col-all'").fetchall()
    }
    clean_ids = list(
        dict.fromkeys(
            cid for cid in collection_ids if cid and cid in valid_existing
        )
    )
    conn.execute("DELETE FROM paper_collections WHERE paper_id = ?", (paper_id,))
    now_d = _db._now_date()
    for cid in clean_ids:
        conn.execute(
            "INSERT OR IGNORE INTO paper_collections (paper_id, collection_id, added_at) VALUES (?, ?, ?)",
            (paper_id, cid, now_d),
        )
    primary_cid = clean_ids[0] if clean_ids else ""
    if lock_zotero:
        conn.execute(
            """
            UPDATE papers
            SET collection_id = ?,
                collection_locked = CASE WHEN source = 'zotero' THEN 1 ELSE collection_locked END
            WHERE id = ?
            """,
            (primary_cid, paper_id),
        )
    else:
        conn.execute(
            "UPDATE papers SET collection_id = ? WHERE id = ?",
            (primary_cid, paper_id),
        )
    return clean_ids


