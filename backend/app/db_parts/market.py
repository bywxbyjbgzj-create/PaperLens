"""Term Pack Market v2, word cache, incremental reindex queue, and registries."""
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


# ---------- Term Packs, Registries & Network Config ----------

DEFAULT_INGEST_CONFIG: dict[str, Any] = {
    "autoSummaryOnImport": False,
    "autoIndexOnImport": True,
}


def get_ingest_config() -> dict[str, Any]:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'ingest_config'"
        ).fetchone()
        if not row:
            return dict(_db.DEFAULT_INGEST_CONFIG)
        try:
            parsed = json.loads(row["value"])
        except json.JSONDecodeError:
            parsed = {}
        merged = dict(_db.DEFAULT_INGEST_CONFIG)
        for k in _db.DEFAULT_INGEST_CONFIG:
            if k in parsed:
                merged[k] = bool(parsed[k])
        return merged


def save_ingest_config(patch: dict[str, Any]) -> dict[str, Any]:
    current = _db.get_ingest_config()
    for k in _db.DEFAULT_INGEST_CONFIG:
        if k in patch and patch[k] is not None:
            current[k] = bool(patch[k])
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES ('ingest_config', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(current, ensure_ascii=False),),
        )
    return current


DEFAULT_NETWORK_CONFIG: dict[str, Any] = {
    "mode": "auto",
    "proxyUrl": "",
}


def get_network_config() -> dict[str, Any]:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'network_config'"
        ).fetchone()
        if not row:
            return dict(_db.DEFAULT_NETWORK_CONFIG)
        try:
            parsed = json.loads(row["value"])
        except json.JSONDecodeError:
            parsed = {}
        merged = dict(_db.DEFAULT_NETWORK_CONFIG)
        merged.update({k: v for k, v in parsed.items() if k in _db.DEFAULT_NETWORK_CONFIG})
        return merged


def save_network_config(patch: dict[str, Any]) -> dict[str, Any]:
    current = _db.get_network_config()
    if "mode" in patch and patch["mode"] in ("auto", "direct", "custom"):
        current["mode"] = patch["mode"]
    if "proxyUrl" in patch and patch["proxyUrl"] is not None:
        current["proxyUrl"] = str(patch["proxyUrl"]).strip()
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES ('network_config', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(current, ensure_ascii=False),),
        )
    return current


def save_paper_word_cache(paper_id: str, file_hash: str, pages_words: list[list[Any]]) -> None:
    packed_pages: list[list[list[Any]]] = []
    for page in pages_words:
        packed_page: list[list[Any]] = []
        for w in page:
            if hasattr(w, "text"):
                packed_page.append([
                    w.text,
                    round(float(w.nx0), 5),
                    round(float(w.ny0), 5),
                    round(float(w.nx1), 5),
                    round(float(w.ny1), 5),
                    int(w.block_no),
                    int(w.line_no),
                ])
            else:
                packed_page.append(list(w))
        packed_pages.append(packed_page)
    blob = zlib.compress(json.dumps(packed_pages, ensure_ascii=False).encode("utf-8"), level=6)
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO paper_word_cache (paper_id, file_hash, pages_words_blob, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET
                file_hash = excluded.file_hash,
                pages_words_blob = excluded.pages_words_blob,
                updated_at = excluded.updated_at
            """,
            (paper_id, str(file_hash or ""), sqlite3.Binary(blob), _db._now_ts()),
        )


def load_paper_word_cache(
    paper_id: str, expected_file_hash: str | None = None
) -> tuple[str, list[list[Any]]] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT file_hash, pages_words_blob FROM paper_word_cache WHERE paper_id = ?",
            (paper_id,),
        ).fetchone()
        if not row:
            return None
        cached_hash = str(row["file_hash"] or "")
        if expected_file_hash and cached_hash != expected_file_hash:
            return None
        try:
            raw = zlib.decompress(bytes(row["pages_words_blob"])).decode("utf-8")
            pages = json.loads(raw)
            if not isinstance(pages, list):
                return None
            return cached_hash, pages
        except Exception:
            return None


def _target_paper_ids_in_conn(
    conn: sqlite3.Connection, collection_ids: list[str] | None = None
) -> list[str]:
    if collection_ids:
        expanded = _db._expand_collection_ids_in_conn(conn, collection_ids)
        if not expanded:
            return []
        placeholders = ",".join("?" for _ in expanded)
        rows = conn.execute(
            f"""
            SELECT id FROM papers
            WHERE deleted_at IS NULL
              AND (file_path IS NOT NULL OR zotero_pdf_key IS NOT NULL)
              AND (
                  collection_id IN ({placeholders})
                  OR id IN (SELECT paper_id FROM paper_collections WHERE collection_id IN ({placeholders}))
              )
            """,
            tuple(expanded) + tuple(expanded),
        ).fetchall()
        return [r["id"] for r in rows]
    rows = conn.execute(
        """
        SELECT id FROM papers
        WHERE deleted_at IS NULL
          AND (file_path IS NOT NULL OR zotero_pdf_key IS NOT NULL)
        """
    ).fetchall()
    return [r["id"] for r in rows]


def enqueue_incremental_reindex(
    *,
    collection_ids: list[str] | None = None,
    added_term_ids: list[str] | None = None,
    removed_term_ids: list[str] | None = None,
    mode: str = "incremental",
) -> int:
    add_ids = list(dict.fromkeys(str(x) for x in (added_term_ids or []) if x))
    rem_ids = list(dict.fromkeys(str(x) for x in (removed_term_ids or []) if x))
    if mode != "full" and not add_ids and not rem_ids:
        return 0
    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        paper_ids = _db._target_paper_ids_in_conn(conn, collection_ids)
        if not paper_ids:
            return 0
        existing_tasks = {
            r["paper_id"]: r
            for r in conn.execute("SELECT * FROM paper_reindex_queue").fetchall()
        }
        for pid in paper_ids:
            prev = existing_tasks.get(pid)
            next_mode = "full" if (mode == "full" or (prev and prev["mode"] == "full")) else "incremental"
            prev_add = json.loads(prev["added_term_ids_json"] or "[]") if prev else []
            prev_rem = json.loads(prev["removed_term_ids_json"] or "[]") if prev else []
            merged_add = list(dict.fromkeys(prev_add + add_ids))
            merged_rem = list(dict.fromkeys(prev_rem + rem_ids))
            conn.execute(
                """
                INSERT INTO paper_reindex_queue (
                    paper_id, mode, added_term_ids_json, removed_term_ids_json, updated_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(paper_id) DO UPDATE SET
                    mode = excluded.mode,
                    added_term_ids_json = excluded.added_term_ids_json,
                    removed_term_ids_json = excluded.removed_term_ids_json,
                    updated_at = excluded.updated_at
                """,
                (
                    pid,
                    next_mode,
                    json.dumps(merged_add, ensure_ascii=False),
                    json.dumps(merged_rem, ensure_ascii=False),
                    now_t,
                ),
            )
        placeholders = ",".join("?" for _ in paper_ids)
        conn.execute(
            f"UPDATE papers SET terms_indexed = 0 WHERE id IN ({placeholders})",
            tuple(paper_ids),
        )
        return len(paper_ids)


def get_paper_reindex_task(paper_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if not row:
            return None
        return {
            "paperId": row["paper_id"],
            "mode": row["mode"],
            "addedTermIds": json.loads(row["added_term_ids_json"] or "[]"),
            "removedTermIds": json.loads(row["removed_term_ids_json"] or "[]"),
            "updatedAt": row["updated_at"],
        }


def clear_paper_reindex_task(paper_id: str) -> None:
    with _db.get_conn() as conn:
        conn.execute("DELETE FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,))


def patch_paper_occurrences_for_terms(
    paper_id: str,
    target_term_ids: list[str],
    new_occurrences: list[dict[str, Any]],
) -> list[str]:
    clean_targets = list(dict.fromkeys(str(t) for t in target_term_ids if t))
    with _db.get_conn() as conn:
        if clean_targets:
            placeholders = ",".join("?" for _ in clean_targets)
            conn.execute(
                f"DELETE FROM paper_term_occurrences WHERE paper_id = ? AND term_id IN ({placeholders})",
                (paper_id, *clean_targets),
            )
        if new_occurrences:
            conn.executemany(
                """
                INSERT INTO paper_term_occurrences (paper_id, page_num, term_id, surface_text, context_note, bboxes_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        paper_id,
                        occ["pageNum"],
                        occ["termId"],
                        occ["surfaceText"],
                        occ.get("contextNote"),
                        json.dumps(occ["bboxes"], ensure_ascii=False),
                    )
                    for occ in new_occurrences
                ],
            )
        top_rows = conn.execute(
            """
            SELECT term_id, COUNT(*) AS cnt
            FROM paper_term_occurrences
            WHERE paper_id = ?
            GROUP BY term_id
            ORDER BY cnt DESC, term_id ASC
            LIMIT 14
            """,
            (paper_id,),
        ).fetchall()
        top_term_ids = [r["term_id"] for r in top_rows]
        conn.execute("UPDATE papers SET terms_indexed = 1 WHERE id = ?", (paper_id,))
        conn.execute("DELETE FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,))
        srow = conn.execute(
            "SELECT model_used FROM paper_summaries WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if srow and str(srow["model_used"] or "").startswith(
            ("Zotero 已同步", "待按需建立关键词", "本地 L1 词库已索引")
        ):
            conn.execute(
                "UPDATE paper_summaries SET key_term_ids_json = ? WHERE paper_id = ?",
                (json.dumps(top_term_ids, ensure_ascii=False), paper_id),
            )
    return top_term_ids


def mark_papers_need_reindex(collection_ids: list[str] | None = None) -> int:
    return _db.enqueue_incremental_reindex(collection_ids=collection_ids, mode="full")


def list_term_packs() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [
            _db._row_to_term_pack(r)
            for r in conn.execute("SELECT * FROM term_packs ORDER BY installed_at DESC, rowid DESC")
        ]


def get_term_pack(pack_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        return _db._row_to_term_pack(row) if row else None


_MAX_PACK_SNAPSHOTS = 10


def _entry_key_for_raw(raw: dict[str, Any]) -> str:
    return str(raw.get("id") or "").strip() or str(raw.get("termEn") or "").strip().lower()


def _upsert_pack_entry_in_conn(
    conn: sqlite3.Connection,
    *,
    pack_id: str,
    term_id: str,
    entry_key: str,
    source_version: str,
    entry_meta: dict[str, Any],
    rights: dict[str, Any],
    en: str,
    zh: str,
    aliases: list[str],
    brief: str,
    detail: str,
    domain: str,
    src_name: str,
    src_url: str,
    verified: int,
    is_ai: int,
    now_t: str,
    now_d: str,
) -> None:
    conn.execute(
        """
        INSERT INTO term_pack_entries (
            pack_id, term_id, entry_key, source_version, entry_json, source_rights,
            base_term_en, base_term_zh, base_aliases_json, base_brief_def, base_detail_def,
            base_domain, base_source_name, base_source_url, base_verified, base_is_ai_generated,
            added_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pack_id, term_id) DO UPDATE SET
            entry_key = excluded.entry_key,
            source_version = excluded.source_version,
            entry_json = excluded.entry_json,
            source_rights = excluded.source_rights,
            base_term_en = excluded.base_term_en,
            base_term_zh = excluded.base_term_zh,
            base_aliases_json = excluded.base_aliases_json,
            base_brief_def = excluded.base_brief_def,
            base_detail_def = excluded.base_detail_def,
            base_domain = excluded.base_domain,
            base_source_name = excluded.base_source_name,
            base_source_url = excluded.base_source_url,
            base_verified = excluded.base_verified,
            base_is_ai_generated = excluded.base_is_ai_generated,
            updated_at = excluded.updated_at
        """,
        (
            pack_id,
            term_id,
            entry_key,
            source_version,
            json.dumps(entry_meta, ensure_ascii=False),
            json.dumps(rights, ensure_ascii=False),
            en,
            zh,
            json.dumps(aliases, ensure_ascii=False),
            brief,
            detail,
            domain,
            src_name,
            src_url,
            verified,
            is_ai,
            now_t,
            now_d,
        ),
    )


def _snapshot_pack_in_conn(conn: sqlite3.Connection, pack_id: str, reason: str = "install") -> str | None:
    prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
    if not prow:
        return None
    erows = conn.execute(
        """
        SELECT tpe.*, t.term_en AS cur_en, t.term_zh AS cur_zh, t.aliases_json AS cur_aliases,
               t.brief_def AS cur_brief, t.detail_def AS cur_detail, t.domain AS cur_domain,
               t.source_name AS cur_src_name, t.source_url AS cur_src_url,
               t.verified AS cur_verified, t.is_ai_generated AS cur_ai,
               t.entry_json AS cur_entry_json, t.source_rights AS cur_source_rights
        FROM term_pack_entries tpe
        JOIN terms t ON t.id = tpe.term_id
        WHERE tpe.pack_id = ?
        ORDER BY tpe.rowid ASC
        """,
        (pack_id,),
    ).fetchall()
    entries_payload: list[dict[str, Any]] = []
    for r in erows:
        base_en = r["base_term_en"] or r["cur_en"]
        entries_payload.append(
            {
                "termId": r["term_id"],
                "entryKey": r["entry_key"] or base_en.strip().lower(),
                "termEn": base_en,
                "termZh": r["base_term_zh"] or r["cur_zh"],
                "aliases": json.loads((r["base_aliases_json"] if r["base_term_en"] else r["cur_aliases"]) or "[]"),
                "briefDef": r["base_brief_def"] if r["base_term_en"] else r["cur_brief"],
                "detailDef": r["base_detail_def"] if r["base_term_en"] else (r["cur_detail"] or ""),
                "domain": r["base_domain"] or r["cur_domain"],
                "sourceName": r["base_source_name"] if r["base_term_en"] else (r["cur_src_name"] or ""),
                "sourceUrl": r["base_source_url"] if r["base_term_en"] else (r["cur_src_url"] or ""),
                "verified": bool(r["base_verified"] if r["base_term_en"] else r["cur_verified"]),
                "isAiGenerated": bool(r["base_is_ai_generated"] if r["base_term_en"] else r["cur_ai"]),
                "entryMetadata": json.loads((r["entry_json"] if r["base_term_en"] else r["cur_entry_json"]) or "{}"),
                "sourceRights": json.loads((r["source_rights"] if r["base_term_en"] else r["cur_source_rights"]) or "{}"),
            }
        )
    pack_meta = _db._row_to_term_pack(prow)
    snap_id = f"psnap-{uuid.uuid4().hex[:12]}"
    created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:23]
    conn.execute(
        """
        INSERT INTO term_pack_snapshots (
            id, pack_id, version, reason, manifest_json, entries_json,
            bound_collection_ids_json, term_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            snap_id,
            pack_id,
            pack_meta["version"],
            reason,
            json.dumps(pack_meta, ensure_ascii=False),
            json.dumps(entries_payload, ensure_ascii=False),
            prow["bound_collection_ids_json"] or "[]",
            len(entries_payload),
            created_at,
        ),
    )
    conn.execute(
        """
        DELETE FROM term_pack_snapshots
        WHERE pack_id = ?
          AND id NOT IN (
              SELECT id FROM term_pack_snapshots
              WHERE pack_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?
          )
        """,
        (pack_id, pack_id, _db._MAX_PACK_SNAPSHOTS),
    )
    return snap_id


def list_term_pack_snapshots(pack_id: str) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT id, pack_id, version, reason, bound_collection_ids_json, term_count, created_at
            FROM term_pack_snapshots
            WHERE pack_id = ?
            ORDER BY created_at DESC, rowid DESC
            """,
            (pack_id,),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "packId": r["pack_id"],
                "version": r["version"],
                "reason": r["reason"],
                "boundCollectionIds": json.loads(r["bound_collection_ids_json"] or "[]"),
                "termCount": int(r["term_count"] or 0),
                "createdAt": r["created_at"],
            }
            for r in rows
        ]


def compute_pack_diff(pack_id: str, incoming_pack: dict[str, Any]) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not prow:
            return None
        erows = conn.execute(
            """
            SELECT tpe.*, t.term_en AS cur_en, t.term_zh AS cur_zh, t.aliases_json AS cur_aliases,
                   t.brief_def AS cur_brief, t.detail_def AS cur_detail, t.domain AS cur_domain,
                   t.entry_json AS cur_entry_json, t.user_edited AS cur_user_edited,
                   EXISTS(SELECT 1 FROM term_overrides ov WHERE ov.term_id = t.id) AS has_ov
            FROM term_pack_entries tpe
            JOIN terms t ON t.id = tpe.term_id
            WHERE tpe.pack_id = ?
            ORDER BY tpe.rowid ASC
            """,
            (pack_id,),
        ).fetchall()

        by_key: dict[str, sqlite3.Row] = {}
        by_en: dict[str, sqlite3.Row] = {}
        for er in erows:
            base_en = str(er["base_term_en"] or er["cur_en"] or "").strip()
            key = str(er["entry_key"] or base_en.lower()).strip()
            if key:
                by_key[key] = er
            if base_en:
                by_en[base_en.lower()] = er

        added: list[dict[str, Any]] = []
        updated: list[dict[str, Any]] = []
        unchanged_count = 0
        matched_term_ids: set[str] = set()

        for idx, raw in enumerate(incoming_pack.get("terms") or []):
            en = str(raw.get("termEn") or "").strip()
            zh = str(raw.get("termZh") or "").strip() or en
            brief = str(raw.get("briefDef") or "").strip()
            detail = str(raw.get("detailDef") or "").strip()
            aliases = [str(a).strip() for a in (raw.get("aliases") or []) if str(a).strip()]
            formula = str(raw.get("formula") or "")
            matching = raw.get("matching") if isinstance(raw.get("matching"), dict) else {}
            ekey = _db._entry_key_for_raw(raw)
            has_explicit_id = bool(str(raw.get("id") or "").strip())

            prev = by_key.get(ekey) if has_explicit_id else (by_key.get(ekey) or by_en.get(en.lower()))
            if not prev:
                added.append({
                    "index": idx,
                    "entryKey": ekey,
                    "termEn": en,
                    "termZh": zh,
                    "briefDef": brief,
                })
                continue

            matched_term_ids.add(prev["term_id"])
            old_en = str(prev["base_term_en"] or prev["cur_en"] or "").strip()
            old_zh = str(prev["base_term_zh"] or prev["cur_zh"] or "").strip()
            old_brief = str((prev["base_brief_def"] if prev["base_term_en"] else prev["cur_brief"]) or "").strip()
            old_detail = str(prev["base_detail_def"] if prev["base_term_en"] else (prev["cur_detail"] or "")).strip()
            old_aliases = json.loads((prev["base_aliases_json"] if prev["base_term_en"] else prev["cur_aliases"]) or "[]")
            old_meta = json.loads((prev["entry_json"] if prev["base_term_en"] else prev["cur_entry_json"]) or "{}")
            old_formula = str(old_meta.get("formula") or "")
            old_matching = old_meta.get("matching") if isinstance(old_meta.get("matching"), dict) else {}

            changed_fields: list[str] = []
            if old_en != en:
                changed_fields.append("termEn")
            if old_zh != zh:
                changed_fields.append("termZh")
            if old_brief != brief:
                changed_fields.append("briefDef")
            if old_detail != detail:
                changed_fields.append("detailDef")
            if old_aliases != aliases:
                changed_fields.append("aliases")
            if old_formula != formula:
                changed_fields.append("formula")
            if old_matching != matching:
                changed_fields.append("matching")
            if old_meta.get("entryLevel") != raw.get("entryLevel") and (old_meta.get("entryLevel") or raw.get("entryLevel")):
                changed_fields.append("entryLevel")
            if old_meta.get("provenance") != raw.get("provenance") and (old_meta.get("provenance") or raw.get("provenance")):
                changed_fields.append("provenance")

            if changed_fields:
                updated.append({
                    "index": idx,
                    "entryKey": ekey,
                    "termId": prev["term_id"],
                    "termEn": en,
                    "changedFields": changed_fields,
                    "hasPersonalOverride": bool(prev["cur_user_edited"] or prev["has_ov"]),
                    "before": {
                        "termEn": old_en,
                        "termZh": old_zh,
                        "briefDef": old_brief,
                        "aliases": old_aliases,
                    },
                    "after": {
                        "termEn": en,
                        "termZh": zh,
                        "briefDef": brief,
                        "aliases": aliases,
                    },
                })
            else:
                unchanged_count += 1

        removed: list[dict[str, Any]] = []
        for er in erows:
            if er["term_id"] in matched_term_ids:
                continue
            removed.append({
                "entryKey": er["entry_key"] or str(er["cur_en"] or "").lower(),
                "termId": er["term_id"],
                "termEn": er["base_term_en"] or er["cur_en"],
                "termZh": er["base_term_zh"] or er["cur_zh"],
                "briefDef": er["base_brief_def"] or er["cur_brief"],
                "hasPersonalOverride": bool(er["cur_user_edited"] or er["has_ov"]),
            })

        return {
            "installedVersion": str(prow["version"] or ""),
            "incomingVersion": str(incoming_pack.get("version") or ""),
            "added": added,
            "updated": updated,
            "removed": removed,
            "unchangedCount": unchanged_count,
        }


def install_term_pack(
    pack_data: dict[str, Any],
    *,
    source_type: str = "builtin",
    source_url: str = "",
    registry_id: str | None = None,
    conflict_mode: str = "keep_local",
    bound_collection_ids: list[str] | None = None,
    sync_removed: bool = False,
    expected_revision: int | None = None,
) -> dict[str, Any]:
    pack_id = str(pack_data.get("id") or f"pack-{uuid.uuid4().hex[:10]}").strip()
    now_t = _db._now_ts()
    now_d = _db._now_date()
    incoming_terms = pack_data.get("terms") or []
    pack_version = str(pack_data.get("version") or "1.0.0")

    added_count = 0
    updated_count = 0
    skipped_count = 0
    removed_count = 0
    preserved_count = 0
    changed_term_ids: set[str] = set()
    removed_term_ids: set[str] = set()
    snapshot_id: str | None = None
    manifest = {
        k: pack_data[k]
        for k in (
            "schemaVersion", "type", "nameEn", "categories", "tags", "publisher", "languages",
            "level", "licensing", "distribution", "compatibility", "integrity", "updatedAtSource",
            "quality", "shard",
        )
        if k in pack_data
    }

    with _db.get_conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if expected_revision is not None:
            current = term_store.get_catalog_state_in_conn(conn)["termsRevision"]
            if current != expected_revision:
                raise ValueError("术语库已更改，请重新预览")
        existing_pack = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if existing_pack:
            previous = existing_pack["source_type"]
            trusted = {"builtin", "official"}
            if (previous in trusted) != (source_type in trusted):
                raise ValueError("术语包 ID 与已有来源冲突，请改用其他 ID")
            if previous == "remote_url" and (source_type != previous or
                    (existing_pack["registry_id"] or existing_pack["source_url"]) != (registry_id or source_url)):
                raise ValueError("该 ID 已属于另一订阅源")
            if previous in {"local_file", "folder_gen"} and source_type == "remote_url":
                raise ValueError("该 ID 已属于本地术语包")
            snapshot_id = _db._snapshot_pack_in_conn(conn, pack_id, "before_update")

        resolved_bound = (
            list(bound_collection_ids)
            if bound_collection_ids is not None
            else (json.loads(existing_pack["bound_collection_ids_json"] or "[]") if existing_pack else [])
        )
        installed_at = existing_pack["installed_at"] if existing_pack else now_t

        conn.execute(
            """
            INSERT INTO term_packs (
                id, name, category, domain, version, author, description,
                source_type, source_url, registry_id, license, legacy_license, enabled,
                bound_collection_ids_json, term_count, installed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                domain = excluded.domain,
                version = excluded.version,
                author = excluded.author,
                description = excluded.description,
                source_type = excluded.source_type,
                source_url = excluded.source_url,
                registry_id = excluded.registry_id,
                license = excluded.license,
                legacy_license = excluded.legacy_license,
                bound_collection_ids_json = excluded.bound_collection_ids_json,
                updated_at = excluded.updated_at
            """,
            (
                pack_id,
                str(pack_data.get("name") or pack_id),
                str(pack_data.get("category") or "AI"),
                str(pack_data.get("domain") or "AI / LLM"),
                pack_version,
                str(pack_data.get("author") or ""),
                str(pack_data.get("description") or ""),
                source_type,
                source_url or str(pack_data.get("sourceUrl") or ""),
                registry_id,
                _db.declared_license(pack_data.get("license")),
                str(pack_data.get("legacyLicense") or ""),
                existing_pack["enabled"] if existing_pack else 1,
                json.dumps(resolved_bound, ensure_ascii=False),
                len(incoming_terms),
                installed_at,
                now_t,
            ),
        )

        existing_entries = conn.execute(
            "SELECT * FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchall()
        pack_by_key: dict[str, sqlite3.Row] = {}
        pack_by_en: dict[str, sqlite3.Row] = {}
        for er in existing_entries:
            if er["entry_key"]:
                pack_by_key[er["entry_key"]] = er
            if er["base_term_en"]:
                pack_by_en[er["base_term_en"].strip().lower()] = er

        seen_pack_term_ids: set[str] = set()
        displaced_packs: set[str] = set()
        for raw in incoming_terms:
            en = str(raw.get("termEn") or "").strip()
            zh = str(raw.get("termZh") or "").strip()
            brief = str(raw.get("briefDef") or "").strip()
            if not en or not (zh or brief):
                continue
            zh = zh or en
            aliases = [str(a).strip() for a in (raw.get("aliases") or []) if str(a).strip()]
            detail = str(raw.get("detailDef") or "")
            domain = str(raw.get("domain") or pack_data.get("domain") or "AI / LLM")
            src_name = str(raw.get("sourceName") or pack_data.get("name") or "")
            src_url = str(raw.get("sourceUrl") or "")
            is_ai = 1 if raw.get("isAiGenerated") else 0
            verified = 1 if raw.get("verified", not bool(is_ai)) else 0
            ekey = _db._entry_key_for_raw(raw)
            has_explicit_id = bool(str(raw.get("id") or "").strip())
            entry_meta = {
                k: raw[k]
                for k in (
                    "id", "conceptId", "entryLevel", "provenance", "hasTranslation", "hasDefinition",
                    "sources", "formula", "relatedTerms", "verification", "matching",
                )
                if k in raw
            }
            rights = _db.source_rights(raw, pack_data)

            same_entry = pack_by_key.get(ekey) if has_explicit_id else (pack_by_key.get(ekey) or pack_by_en.get(en.lower()))
            same_term = (
                conn.execute("SELECT * FROM terms WHERE id = ?", (same_entry["term_id"],)).fetchone()
                if same_entry
                else None
            )

            if same_term:
                tid = same_term["id"]
                seen_pack_term_ids.add(tid)
                ex_edited = _db._is_term_user_edited_in_conn(conn, same_term)
                if conflict_mode == "overwrite_all":
                    conn.execute("DELETE FROM term_overrides WHERE term_id = ?", (tid,))
                    conn.execute(
                        """
                        UPDATE terms SET
                            term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                            domain = ?, origin = 'l1', pack_id = ?, source_name = ?, source_url = ?,
                            verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                            user_edited = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            en,
                            json.dumps(aliases, ensure_ascii=False),
                            zh,
                            brief,
                            detail,
                            domain,
                            pack_id,
                            src_name,
                            src_url,
                            verified,
                            is_ai,
                            json.dumps(entry_meta, ensure_ascii=False),
                            json.dumps(rights, ensure_ascii=False),
                            int(bool(raw.get("userEdited"))),
                            now_d,
                            tid,
                        ),
                    )
                    _db._upsert_pack_entry_in_conn(
                        conn,
                        pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                        entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                        brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                        verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                    )
                    updated_count += 1
                    changed_term_ids.add(tid)
                elif conflict_mode == "overwrite_pack_only":
                    if ex_edited:
                        # Update upstream snapshot base on pack entry, keep user's personal overlay untouched.
                        _db._upsert_pack_entry_in_conn(
                            conn,
                            pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                            entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                            brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                            verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                        )
                        skipped_count += 1
                    else:
                        conn.execute(
                            """
                            UPDATE terms SET
                                term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                                domain = ?, origin = 'l1', pack_id = ?, source_name = ?, source_url = ?,
                                verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                                user_edited = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (
                                en,
                                json.dumps(aliases, ensure_ascii=False),
                                zh,
                                brief,
                                detail,
                                domain,
                                pack_id,
                                src_name,
                                src_url,
                                verified,
                                is_ai,
                                json.dumps(entry_meta, ensure_ascii=False),
                                json.dumps(rights, ensure_ascii=False),
                                int(bool(raw.get("userEdited"))),
                                now_d,
                                tid,
                            ),
                        )
                        _db._upsert_pack_entry_in_conn(
                            conn,
                            pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                            entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                            brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                            verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                        )
                        updated_count += 1
                        changed_term_ids.add(tid)
                else:
                    # keep_local / coexist on same pack entry: preserve existing row, allow legacy license clarification.
                    if (
                        not ex_edited
                        and json.loads(same_term["source_rights"] or "{}").get("legacyLicense")
                        and _db.declared_license(pack_data.get("license")) != _db.NO_LICENSE
                        and (
                            same_term["term_zh"],
                            same_term["brief_def"],
                            same_term["detail_def"],
                            same_term["source_url"],
                        )
                        == (zh, brief, detail, src_url)
                    ):
                        conn.execute(
                            "UPDATE terms SET source_rights = ? WHERE id = ?",
                            (json.dumps(rights, ensure_ascii=False), tid),
                        )
                    skipped_count += 1
                continue

            other_matches = conn.execute(
                "SELECT * FROM terms WHERE LOWER(term_en) = LOWER(?) ORDER BY rowid ASC",
                (en,),
            ).fetchall()

            if other_matches and conflict_mode in ("keep_local", "overwrite_pack_only"):
                skipped_count += 1
                continue

            if other_matches and conflict_mode == "overwrite_all":
                existing_term = other_matches[0]
                tid = existing_term["id"]
                ex_pack = existing_term["pack_id"]
                other_pids = [
                    r["pack_id"]
                    for r in conn.execute(
                        "SELECT pack_id FROM term_pack_entries WHERE term_id = ? AND pack_id != ?",
                        (tid, pack_id),
                    ).fetchall()
                ]
                if ex_pack and ex_pack != pack_id and ex_pack not in other_pids:
                    other_pids.append(ex_pack)
                for opid in other_pids:
                    displaced_packs.add(opid)
                if other_pids:
                    conn.execute(
                        "DELETE FROM term_pack_entries WHERE term_id = ? AND pack_id != ?",
                        (tid, pack_id),
                    )
                conn.execute("DELETE FROM term_overrides WHERE term_id = ?", (tid,))
                merged_aliases = list(
                    dict.fromkeys(json.loads(existing_term["aliases_json"] or "[]") + aliases)
                )
                conn.execute(
                    """
                    UPDATE terms SET
                        term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                        domain = ?, origin = 'l1', pack_id = ?, source_name = ?, source_url = ?,
                        verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                        user_edited = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        en,
                        json.dumps(merged_aliases, ensure_ascii=False),
                        zh,
                        brief,
                        detail,
                        domain,
                        pack_id,
                        src_name,
                        src_url,
                        verified,
                        is_ai,
                        json.dumps(entry_meta, ensure_ascii=False),
                        json.dumps(rights, ensure_ascii=False),
                        int(bool(raw.get("userEdited"))),
                        now_d,
                        tid,
                    ),
                )
                _db._upsert_pack_entry_in_conn(
                    conn,
                    pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                    entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=merged_aliases,
                    brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                    verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                )
                updated_count += 1
                seen_pack_term_ids.add(tid)
                changed_term_ids.add(tid)
                continue

            # Brand new term OR coexist mode creating an independent sense row
            tid = f"term-pk-{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO terms (
                    id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin,
                    pack_id, source_name, source_url, verified, is_ai_generated, ignored,
                    entry_json, source_rights, user_edited, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'l1', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
                """,
                (
                    tid,
                    en,
                    json.dumps(aliases, ensure_ascii=False),
                    zh,
                    brief,
                    detail,
                    domain,
                    pack_id,
                    src_name,
                    src_url,
                    verified,
                    is_ai,
                    json.dumps(entry_meta, ensure_ascii=False),
                    json.dumps(rights, ensure_ascii=False),
                    int(bool(raw.get("userEdited"))),
                    now_d,
                ),
            )
            _db._upsert_pack_entry_in_conn(
                conn,
                pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
            )
            added_count += 1
            seen_pack_term_ids.add(tid)
            changed_term_ids.add(tid)

        if sync_removed and existing_pack:
            for er in existing_entries:
                old_tid = er["term_id"]
                if old_tid in seen_pack_term_ids:
                    continue
                conn.execute(
                    "DELETE FROM term_pack_entries WHERE pack_id = ? AND term_id = ?",
                    (pack_id, old_tid),
                )
                rem_owner = conn.execute(
                    "SELECT pack_id FROM term_pack_entries WHERE term_id = ? ORDER BY added_at ASC LIMIT 1",
                    (old_tid,),
                ).fetchone()
                old_trow = conn.execute("SELECT * FROM terms WHERE id = ?", (old_tid,)).fetchone()
                if rem_owner:
                    if old_trow and old_trow["pack_id"] == pack_id:
                        conn.execute(
                            "UPDATE terms SET pack_id = ? WHERE id = ?",
                            (rem_owner["pack_id"], old_tid),
                        )
                elif old_trow and _db._is_term_user_edited_in_conn(conn, old_trow):
                    conn.execute("UPDATE terms SET pack_id = NULL WHERE id = ?", (old_tid,))
                    preserved_count += 1
                else:
                    conn.execute("DELETE FROM paper_term_occurrences WHERE term_id = ?", (old_tid,))
                    conn.execute("DELETE FROM terms WHERE id = ?", (old_tid,))
                    removed_count += 1
                    removed_term_ids.add(old_tid)

        for old_id in displaced_packs:
            conn.execute(
                "UPDATE term_packs SET term_count = (SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?) WHERE id = ?",
                (old_id, old_id),
            )
        actual_count = conn.execute(
            "SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchone()[0]

        if existing_pack is None and actual_count == 0:
            conn.execute("DELETE FROM term_packs WHERE id = ?", (pack_id,))
            return {
                "pack": {
                    **manifest,
                    "id": pack_id,
                    "name": str(pack_data.get("name") or pack_id),
                    "category": str(pack_data.get("category") or "AI"),
                    "domain": str(pack_data.get("domain") or "AI / LLM"),
                    "version": pack_version,
                    "author": str(pack_data.get("author") or ""),
                    "description": str(pack_data.get("description") or ""),
                    "sourceType": source_type,
                    "sourceUrl": source_url or str(pack_data.get("sourceUrl") or ""),
                    "registryId": registry_id,
                    "license": _db.declared_license(pack_data.get("license")),
                    "legacyLicense": str(pack_data.get("legacyLicense") or ""),
                    "enabled": False,
                    "boundCollectionIds": resolved_bound,
                    "termCount": 0,
                    "installedAt": "",
                    "updatedAt": now_t,
                },
                "installed": False,
                "reason": "all_skipped",
                "addedCount": 0,
                "updatedCount": 0,
                "skippedCount": skipped_count,
                "removedCount": 0,
                "preservedCount": 0,
                "snapshotId": None,
            }

        conn.execute(
            "UPDATE term_packs SET manifest_json = ?, term_count = ? WHERE id = ?",
            (json.dumps(manifest, ensure_ascii=False), actual_count, pack_id),
        )
        if existing_pack is None:
            snapshot_id = _db._snapshot_pack_in_conn(conn, pack_id, "install")
        if changed_term_ids:
            term_store.sync_terms_search_batch_in_conn(conn, list(changed_term_ids))
        if removed_term_ids:
            term_store.delete_term_search_in_conn(conn, list(removed_term_ids))
        if changed_term_ids or removed_term_ids:
            term_store.bump_revision_in_conn(conn, "termsRevision")
        if bound_collection_ids is not None or existing_pack is None:
            term_store.bump_revision_in_conn(conn, "scopeRevision")
        pack_row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        pack_obj = _db._row_to_term_pack(pack_row)
        committed_revision = term_store.get_catalog_state_in_conn(conn)["termsRevision"]

    if changed_term_ids or removed_term_ids:
        _db.enqueue_incremental_reindex(
            collection_ids=resolved_bound if resolved_bound else None,
            added_term_ids=list(changed_term_ids),
            removed_term_ids=list(removed_term_ids),
        )

    return {
        "pack": pack_obj,
        "installed": True,
        "addedCount": added_count,
        "updatedCount": updated_count,
        "skippedCount": skipped_count,
        "removedCount": removed_count,
        "preservedCount": preserved_count,
        "snapshotId": snapshot_id,
        "termsRevision": committed_revision,
    }


def rollback_term_pack(pack_id: str, snapshot_id: str) -> dict[str, Any]:
    now_t = _db._now_ts()
    now_d = _db._now_date()
    added_count = 0
    updated_count = 0
    removed_count = 0
    preserved_count = 0
    changed_term_ids: set[str] = set()
    removed_term_ids: set[str] = set()

    with _db.get_conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not prow:
            raise ValueError("术语包不存在")
        snap = conn.execute(
            "SELECT * FROM term_pack_snapshots WHERE id = ? AND pack_id = ?",
            (snapshot_id, pack_id),
        ).fetchone()
        if not snap:
            raise ValueError("找不到指定历史快照")

        pre_snap_id = _db._snapshot_pack_in_conn(conn, pack_id, "before_rollback")
        snap_manifest = json.loads(snap["manifest_json"] or "{}")
        snap_entries = json.loads(snap["entries_json"] or "[]")
        snap_bound = json.loads(snap["bound_collection_ids_json"] or "[]")
        snap_version = str(snap["version"] or snap_manifest.get("version") or "1.0.0")

        inner_manifest = {
            k: snap_manifest[k]
            for k in (
                "schemaVersion", "type", "nameEn", "categories", "tags", "publisher", "languages",
                "level", "licensing", "distribution", "compatibility", "integrity", "updatedAtSource",
                "quality", "shard",
            )
            if k in snap_manifest
        }
        conn.execute(
            """
            UPDATE term_packs SET
                name = ?, category = ?, domain = ?, version = ?, author = ?, description = ?,
                license = ?, legacy_license = ?, bound_collection_ids_json = ?,
                manifest_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                str(snap_manifest.get("name") or prow["name"]),
                str(snap_manifest.get("category") or prow["category"]),
                str(snap_manifest.get("domain") or prow["domain"]),
                snap_version,
                str(snap_manifest.get("author") or prow["author"]),
                str(snap_manifest.get("description") or ""),
                _db.declared_license(snap_manifest.get("license")),
                str(snap_manifest.get("legacyLicense") or ""),
                json.dumps(snap_bound, ensure_ascii=False),
                json.dumps(inner_manifest, ensure_ascii=False),
                now_t,
                pack_id,
            ),
        )

        existing_entries = conn.execute(
            "SELECT * FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchall()
        by_key = {er["entry_key"]: er for er in existing_entries if er["entry_key"]}

        restored_ids: set[str] = set()
        for item in snap_entries:
            en = str(item.get("termEn") or "").strip()
            zh = str(item.get("termZh") or "").strip()
            brief = str(item.get("briefDef") or "").strip()
            if not en or not (zh or brief):
                continue
            zh = zh or en
            detail = str(item.get("detailDef") or "")
            aliases = list(item.get("aliases") or [])
            domain = str(item.get("domain") or prow["domain"])
            src_name = str(item.get("sourceName") or "")
            src_url = str(item.get("sourceUrl") or "")
            verified = 1 if item.get("verified", True) else 0
            is_ai = 1 if item.get("isAiGenerated") else 0
            entry_meta = item.get("entryMetadata") or {}
            rights = item.get("sourceRights") or {}
            ekey = str(item.get("entryKey") or "").strip() or en.lower()

            target_tid = str(item.get("termId") or "").strip()
            existing_row = (
                conn.execute("SELECT * FROM terms WHERE id = ?", (target_tid,)).fetchone()
                if target_tid
                else None
            )
            if not existing_row and ekey in by_key:
                existing_row = conn.execute(
                    "SELECT * FROM terms WHERE id = ?", (by_key[ekey]["term_id"],)
                ).fetchone()

            if existing_row:
                tid = existing_row["id"]
                restored_ids.add(tid)
                _db._upsert_pack_entry_in_conn(
                    conn,
                    pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=snap_version,
                    entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                    brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                    verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                )
                if _db._is_term_user_edited_in_conn(conn, existing_row):
                    if not existing_row["pack_id"]:
                        conn.execute("UPDATE terms SET pack_id = ? WHERE id = ?", (pack_id, tid))
                    preserved_count += 1
                else:
                    other_owner = conn.execute(
                        "SELECT 1 FROM term_pack_entries WHERE term_id = ? AND pack_id != ?",
                        (tid, pack_id),
                    ).fetchone()
                    next_pack_id = (
                        existing_row["pack_id"]
                        if (other_owner and existing_row["pack_id"] and existing_row["pack_id"] != pack_id)
                        else pack_id
                    )
                    conn.execute(
                        """
                        UPDATE terms SET
                            term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                            domain = ?, pack_id = ?, source_name = ?, source_url = ?,
                            verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                            user_edited = 0, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            en,
                            json.dumps(aliases, ensure_ascii=False),
                            zh,
                            brief,
                            detail,
                            domain,
                            next_pack_id,
                            src_name,
                            src_url,
                            verified,
                            is_ai,
                            json.dumps(entry_meta, ensure_ascii=False),
                            json.dumps(rights, ensure_ascii=False),
                            now_d,
                            tid,
                        ),
                    )
                    updated_count += 1
                    changed_term_ids.add(tid)
            else:
                tid = target_tid or f"term-pk-{uuid.uuid4().hex[:10]}"
                restored_ids.add(tid)
                conn.execute(
                    """
                    INSERT INTO terms (
                        id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin,
                        pack_id, source_name, source_url, verified, is_ai_generated, ignored,
                        entry_json, source_rights, user_edited, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'l1', ?, ?, ?, ?, ?, 0, ?, ?, 0, ?)
                    """,
                    (
                        tid,
                        en,
                        json.dumps(aliases, ensure_ascii=False),
                        zh,
                        brief,
                        detail,
                        domain,
                        pack_id,
                        src_name,
                        src_url,
                        verified,
                        is_ai,
                        json.dumps(entry_meta, ensure_ascii=False),
                        json.dumps(rights, ensure_ascii=False),
                        now_d,
                    ),
                )
                _db._upsert_pack_entry_in_conn(
                    conn,
                    pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=snap_version,
                    entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                    brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                    verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                )
                added_count += 1
                changed_term_ids.add(tid)

        for er in existing_entries:
            old_tid = er["term_id"]
            if old_tid in restored_ids:
                continue
            conn.execute(
                "DELETE FROM term_pack_entries WHERE pack_id = ? AND term_id = ?",
                (pack_id, old_tid),
            )
            rem_owner = conn.execute(
                "SELECT pack_id FROM term_pack_entries WHERE term_id = ? ORDER BY added_at ASC LIMIT 1",
                (old_tid,),
            ).fetchone()
            old_trow = conn.execute("SELECT * FROM terms WHERE id = ?", (old_tid,)).fetchone()
            if rem_owner:
                if old_trow and old_trow["pack_id"] == pack_id:
                    conn.execute(
                        "UPDATE terms SET pack_id = ? WHERE id = ?",
                        (rem_owner["pack_id"], old_tid),
                    )
            elif old_trow and _db._is_term_user_edited_in_conn(conn, old_trow):
                conn.execute("UPDATE terms SET pack_id = NULL WHERE id = ?", (old_tid,))
                preserved_count += 1
            else:
                conn.execute("DELETE FROM paper_term_occurrences WHERE term_id = ?", (old_tid,))
                conn.execute("DELETE FROM terms WHERE id = ?", (old_tid,))
                removed_count += 1
                removed_term_ids.add(old_tid)

        actual_count = conn.execute(
            "SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchone()[0]
        conn.execute("UPDATE term_packs SET term_count = ? WHERE id = ?", (actual_count, pack_id))
        if changed_term_ids:
            term_store.sync_terms_search_batch_in_conn(conn, list(changed_term_ids))
        if removed_term_ids:
            term_store.delete_term_search_in_conn(conn, list(removed_term_ids))
        if changed_term_ids or removed_term_ids:
            term_store.bump_revision_in_conn(conn, "termsRevision")
        term_store.bump_revision_in_conn(conn, "scopeRevision")
        pack_obj = _db._row_to_term_pack(
            conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        )

    if changed_term_ids or removed_term_ids:
        _db.enqueue_incremental_reindex(
            collection_ids=snap_bound if snap_bound else None,
            added_term_ids=list(changed_term_ids),
            removed_term_ids=list(removed_term_ids),
        )

    return {
        "pack": pack_obj,
        "restoredVersion": snap_version,
        "addedCount": added_count,
        "updatedCount": updated_count,
        "removedCount": removed_count,
        "preservedCount": preserved_count,
        "snapshotId": pre_snap_id,
    }


def update_term_pack(
    pack_id: str,
    *,
    enabled: bool | None = None,
    bound_collection_ids: list[str] | None = None,
) -> dict[str, Any] | None:
    pack_term_ids: list[str] = []
    need_reindex_cols: list[str] | None = None
    should_enqueue = False

    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not row:
            return None
        prev_enabled = bool(row["enabled"])
        prev_bound = json.loads(row["bound_collection_ids_json"] or "[]")
        next_enabled = (1 if enabled else 0) if enabled is not None else row["enabled"]
        next_bound_list = (
            list(bound_collection_ids)
            if bound_collection_ids is not None
            else prev_bound
        )
        next_bound = json.dumps(next_bound_list, ensure_ascii=False)
        conn.execute(
            "UPDATE term_packs SET enabled = ?, bound_collection_ids_json = ?, updated_at = ? WHERE id = ?",
            (next_enabled, next_bound, _db._now_ts(), pack_id),
        )
        if bool(next_enabled) != prev_enabled or next_bound_list != prev_bound:
            term_store.bump_revision_in_conn(conn, "scopeRevision")
        updated = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if bool(next_enabled) and (not prev_enabled or next_bound_list != prev_bound):
            pack_term_ids = [
                r["term_id"]
                for r in conn.execute(
                    "SELECT term_id FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
                ).fetchall()
            ]
            if not pack_term_ids:
                pack_term_ids = [
                    r["id"]
                    for r in conn.execute(
                        "SELECT id FROM terms WHERE pack_id = ?", (pack_id,)
                    ).fetchall()
                ]
            if pack_term_ids:
                should_enqueue = True
                need_reindex_cols = next_bound_list if next_bound_list else None
        result = _db._row_to_term_pack(updated)

    if should_enqueue:
        _db.enqueue_incremental_reindex(
            collection_ids=need_reindex_cols,
            added_term_ids=pack_term_ids,
        )
    return result


def uninstall_term_pack(pack_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not row:
            return None
        member_ids = [
            r["term_id"]
            for r in conn.execute(
                """
                SELECT term_id FROM term_pack_entries WHERE pack_id = ?
                UNION
                SELECT id AS term_id FROM terms WHERE pack_id = ?
                """,
                (pack_id, pack_id),
            ).fetchall()
        ]
        conn.execute("DELETE FROM term_pack_entries WHERE pack_id = ?", (pack_id,))
        conn.execute("DELETE FROM term_pack_snapshots WHERE pack_id = ?", (pack_id,))

        preserved_count = 0
        to_delete: list[str] = []
        for tid in member_ids:
            rem = conn.execute(
                "SELECT pack_id FROM term_pack_entries WHERE term_id = ? ORDER BY added_at ASC LIMIT 1",
                (tid,),
            ).fetchone()
            trow = conn.execute("SELECT * FROM terms WHERE id = ?", (tid,)).fetchone()
            if not trow:
                continue
            if rem:
                if trow["pack_id"] == pack_id:
                    conn.execute("UPDATE terms SET pack_id = ? WHERE id = ?", (rem["pack_id"], tid))
            elif _db._is_term_user_edited_in_conn(conn, trow):
                conn.execute("UPDATE terms SET pack_id = NULL WHERE id = ?", (tid,))
                preserved_count += 1
            else:
                to_delete.append(tid)

        if to_delete:
            term_store.delete_term_search_in_conn(conn, to_delete)
            for i in range(0, len(to_delete), 400):
                chunk = to_delete[i : i + 400]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(
                    f"DELETE FROM term_overrides WHERE term_id IN ({placeholders})",
                    tuple(chunk),
                )
                conn.execute(
                    f"DELETE FROM paper_term_occurrences WHERE term_id IN ({placeholders})",
                    tuple(chunk),
                )
                conn.execute(
                    f"DELETE FROM terms WHERE id IN ({placeholders})",
                    tuple(chunk),
                )
            term_store.bump_revision_in_conn(conn, "termsRevision")
        conn.execute("DELETE FROM term_packs WHERE id = ?", (pack_id,))
        term_store.bump_revision_in_conn(conn, "scopeRevision")
        return {
            "ok": True,
            "removedCount": len(to_delete),
            "preservedCount": preserved_count,
        }


def export_term_pack(pack_id: str, domain: str | None = None) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        if pack_id in ("personal", "all"):
            sql = "SELECT * FROM terms WHERE ignored = 0"
            params: list[Any] = []
            if pack_id == "personal":
                sql += " AND (pack_id IS NULL OR user_edited = 1 OR id IN (SELECT term_id FROM term_overrides))"
            if domain and domain != "all":
                sql += " AND domain = ?"
                params.append(domain)
            sql += " ORDER BY rowid DESC"
            raw_rows = conn.execute(sql, tuple(params)).fetchall()
            pack_map, override_set = _db._load_term_relations_in_conn(conn, [r["id"] for r in raw_rows])
            trows = [
                _db._row_to_term(
                    r,
                    include_metadata=True,
                    pack_ids=pack_map.get(r["id"]),
                    has_override=r["id"] in override_set,
                )
                for r in raw_rows
            ]
            name = "个人术语库导出" if pack_id == "personal" else "全库术语包导出"
            if domain and domain != "all":
                name = f"{name} · {domain}"
            return {
                "schemaVersion": 1,
                "id": f"pack-export-{pack_id}-{uuid.uuid4().hex[:6]}",
                "name": name,
                "category": "Biology" if domain == "Biology" else ("Math" if domain == "Math" else "AI"),
                "domain": domain if domain and domain != "all" else "AI / LLM",
                "version": "1.0.0",
                "author": "PaperLens User",
                "license": _db.NO_LICENSE,
                "rightsNotice": "No new license granted. Check each source and its original terms before sharing.",
                "description": f"从 PaperLens 导出的标准术语包（共 {len(trows)} 条词条）",
                "terms": [
                    {
                        **{k: v for k, v in t["entryMetadata"].items() if k not in ("id", "hasTranslation", "hasDefinition")},
                        "termEn": t["termEn"],
                        "aliases": t["aliases"],
                        "termZh": t["termZh"],
                        **(
                            {}
                            if (t["entryMetadata"].get("entryLevel") == "basic" and not str(t["briefDef"] or "").strip())
                            else {"briefDef": t["briefDef"]}
                        ),
                        "detailDef": t["detailDef"],
                        "domain": t["domain"],
                        "sourceRights": t["sourceRights"] or {"license": _db.NO_LICENSE},
                        "userEdited": t["userEdited"],
                        "sourceName": t.get("sourceName") or "PaperLens 本地库",
                        "sourceUrl": t.get("sourceUrl") or "",
                        "verified": bool(t.get("verified", True)),
                        "isAiGenerated": bool(t.get("isAiGenerated", False)),
                    }
                    for t in trows
                ],
            }

        prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not prow:
            return None
        pack = _db._row_to_term_pack(prow)
        member_rows = conn.execute(
            """
            SELECT t.* FROM terms t
            JOIN term_pack_entries tpe ON tpe.term_id = t.id
            WHERE tpe.pack_id = ?
            ORDER BY tpe.rowid ASC
            """,
            (pack_id,),
        ).fetchall()
        if not member_rows:
            member_rows = conn.execute(
                "SELECT * FROM terms WHERE pack_id = ? ORDER BY rowid ASC", (pack_id,)
            ).fetchall()
        pack_map, override_set = _db._load_term_relations_in_conn(conn, [r["id"] for r in member_rows])
        trows = [
            _db._row_to_term(
                r,
                include_metadata=True,
                pack_ids=pack_map.get(r["id"]),
                has_override=r["id"] in override_set,
            )
            for r in member_rows
        ]
        # Older installations may have retained V1 rows without IDs after a V2 re-import.
        if pack.get("schemaVersion") == 2:
            seen = set()
            for term in trows:
                entry = term["entryMetadata"]
                if not entry.get("id") or entry["id"] in seen:
                    entry["id"] = "legacy-" + hashlib.sha256(term["id"].encode()).hexdigest()
                seen.add(entry["id"])
        mixed = any(
            t["userEdited"] or t["hasPersonalOverride"] or t["sourceRights"].get("license") != pack["license"]
            for t in trows
        )
        return {
            **{k: v for k, v in json.loads(prow["manifest_json"]).items() if k != "integrity"},
            "schemaVersion": pack.get("schemaVersion", 1),
            "licensing": {**pack.get("licensing", {}), "license": _db.NO_LICENSE if mixed else pack["license"]},
            "id": pack["id"],
            "name": pack["name"],
            "category": pack["category"],
            "domain": pack["domain"],
            "version": pack["version"],
            "author": pack["author"],
            "license": _db.NO_LICENSE if mixed else pack["license"],
            **({"originalPackLicense": pack["license"]} if mixed else {}),
            **({"legacyLicense": pack["legacyLicense"]} if pack["legacyLicense"] else {}),
            "description": pack["description"],
            "terms": [
                {
                    **{
                        k: v
                        for k, v in t["entryMetadata"].items()
                        if k not in ("hasTranslation", "hasDefinition")
                    },
                    "termEn": t["termEn"],
                    "aliases": t["aliases"],
                    "termZh": t["termZh"],
                    **(
                        {}
                        if (t["entryMetadata"].get("entryLevel") == "basic" and not str(t["briefDef"] or "").strip())
                        else {"briefDef": t["briefDef"]}
                    ),
                    "detailDef": t["detailDef"],
                    "domain": t["domain"],
                    "sourceRights": t["sourceRights"],
                    "userEdited": t["userEdited"],
                    "sourceName": t.get("sourceName") or pack["name"],
                    "sourceUrl": t.get("sourceUrl") or "",
                    "verified": bool(t.get("verified", True)),
                    "isAiGenerated": bool(t.get("isAiGenerated", False)),
                }
                for t in trows
            ],
        }


def list_term_registries() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [
            _db._row_to_term_registry(r)
            for r in conn.execute("SELECT * FROM term_registries ORDER BY rowid ASC")
        ]


def create_term_registry(name: str, url: str) -> dict[str, Any]:
    rid = f"reg-{uuid.uuid4().hex[:10]}"
    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        existing = conn.execute("SELECT * FROM term_registries WHERE url = ?", (url,)).fetchone()
        if existing:
            conn.execute(
                "UPDATE term_registries SET name = ?, enabled = 1 WHERE id = ?",
                (name.strip() or existing["name"], existing["id"]),
            )
            row = conn.execute("SELECT * FROM term_registries WHERE id = ?", (existing["id"],)).fetchone()
            return _db._row_to_term_registry(row)
        conn.execute(
            """
            INSERT INTO term_registries (id, name, url, enabled, cached_index_json, created_at)
            VALUES (?, ?, ?, 1, '[]', ?)
            """,
            (rid, name.strip() or url, url.strip(), now_t),
        )
        row = conn.execute("SELECT * FROM term_registries WHERE id = ?", (rid,)).fetchone()
        return _db._row_to_term_registry(row)


def delete_term_registry(reg_id: str) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute("DELETE FROM term_registries WHERE id = ?", (reg_id,))
        return cur.rowcount > 0


def save_term_registry_cache(
    reg_id: str,
    packs: list[dict[str, Any]] | None = None,
    *,
    fetched_at: str | None = None,
    error: str = "",
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM term_registries WHERE id = ?", (reg_id,)).fetchone()
        if not row:
            return None
        next_json = (
            json.dumps(packs, ensure_ascii=False)
            if packs is not None
            else row["cached_index_json"]
        )
        next_fetched = fetched_at if fetched_at is not None else row["last_fetched_at"]
        conn.execute(
            """
            UPDATE term_registries SET
                cached_index_json = ?,
                last_fetched_at = ?,
                last_error = ?
            WHERE id = ?
            """,
            (next_json, next_fetched, error, reg_id),
        )
        updated = conn.execute("SELECT * FROM term_registries WHERE id = ?", (reg_id,)).fetchone()
        return _db._row_to_term_registry(updated)


