"""Glossary terms CRUD and personal term overrides."""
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


# ---------- Terms CRUD ----------

def list_terms() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return _db._list_terms_in_conn(conn)


def find_terms_by_text(query: str, paper_id: str | None = None) -> list[dict[str, Any]]:
    q = query.strip().lower()
    if not q:
        return []
    with _db.get_conn() as conn:
        terms = _db._list_terms_in_conn(conn)
        matches = [
            t
            for t in terms
            if not t.get("ignored")
            and (t["termEn"].lower() == q or any(a.lower() == q for a in t["aliases"]))
        ]
        if not matches:
            return []
        if not paper_id:
            matches.sort(key=lambda t: (0 if t["termEn"].lower() == q else 1, 0 if t.get("userEdited") else 1, t["id"]))
            return matches

        paper_cids = {
            r["collection_id"]
            for r in conn.execute(
                "SELECT collection_id FROM paper_collections WHERE paper_id = ?", (paper_id,)
            ).fetchall()
        }
        if not paper_cids:
            prow = conn.execute("SELECT collection_id FROM papers WHERE id = ?", (paper_id,)).fetchone()
            if prow and prow["collection_id"]:
                paper_cids = {prow["collection_id"]}

        pack_state: dict[str, tuple[bool, set[str]]] = {}
        for pr in conn.execute("SELECT id, enabled, bound_collection_ids_json FROM term_packs").fetchall():
            raw_bound = json.loads(pr["bound_collection_ids_json"] or "[]")
            expanded = _db._expand_collection_ids_in_conn(conn, raw_bound) if raw_bound else set()
            pack_state[pr["id"]] = (bool(pr["enabled"]), expanded)

        ranked: list[tuple[tuple[int, int, int, int, str], dict[str, Any]]] = []
        for t in matches:
            pids = t.get("packIds") or ([t["packId"]] if t.get("packId") else [])
            is_personal = 1 if (not pids or t.get("userEdited") or t.get("hasPersonalOverride")) else 0
            has_bound = 0
            has_global = 0
            if pids:
                active = False
                for pid in pids:
                    if pid not in pack_state:
                        active = True
                        has_global = 1
                        continue
                    en, bset = pack_state[pid]
                    if not en:
                        continue
                    if not bset:
                        active = True
                        has_global = 1
                    elif paper_cids & bset:
                        active = True
                        has_bound = 1
                if not active:
                    continue
            exact_en = 1 if t["termEn"].lower() == q else 0
            ranked.append(((-is_personal, -has_bound, -has_global, -exact_en, t["id"]), t))
        ranked.sort(key=lambda pair: pair[0])
        return [pair[1] for pair in ranked]


def find_term_by_text(query: str) -> dict[str, Any] | None:
    senses = _db.find_terms_by_text(query)
    return senses[0] if senses else None


def _upsert_term_override_in_conn(
    conn: sqlite3.Connection,
    term_id: str,
    fields: dict[str, Any],
    *,
    now_d: str,
) -> None:
    existing = conn.execute("SELECT * FROM term_overrides WHERE term_id = ?", (term_id,)).fetchone()
    merged = {
        "term_en": fields["term_en"] if "term_en" in fields else (existing["term_en"] if existing else None),
        "term_zh": fields["term_zh"] if "term_zh" in fields else (existing["term_zh"] if existing else None),
        "aliases_json": fields["aliases_json"] if "aliases_json" in fields else (existing["aliases_json"] if existing else None),
        "brief_def": fields["brief_def"] if "brief_def" in fields else (existing["brief_def"] if existing else None),
        "detail_def": fields["detail_def"] if "detail_def" in fields else (existing["detail_def"] if existing else None),
        "domain": fields["domain"] if "domain" in fields else (existing["domain"] if existing else None),
        "source_name": fields["source_name"] if "source_name" in fields else (existing["source_name"] if existing else None),
        "source_url": fields["source_url"] if "source_url" in fields else (existing["source_url"] if existing else None),
        "verified": fields["verified"] if "verified" in fields else (existing["verified"] if existing else None),
        "ignored": fields["ignored"] if "ignored" in fields else (existing["ignored"] if existing else None),
    }
    conn.execute(
        """
        INSERT INTO term_overrides (
            term_id, term_en, term_zh, aliases_json, brief_def, detail_def,
            domain, source_name, source_url, verified, ignored, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(term_id) DO UPDATE SET
            term_en = excluded.term_en,
            term_zh = excluded.term_zh,
            aliases_json = excluded.aliases_json,
            brief_def = excluded.brief_def,
            detail_def = excluded.detail_def,
            domain = excluded.domain,
            source_name = excluded.source_name,
            source_url = excluded.source_url,
            verified = excluded.verified,
            ignored = excluded.ignored,
            updated_at = excluded.updated_at
        """,
        (
            term_id,
            merged["term_en"],
            merged["term_zh"],
            merged["aliases_json"],
            merged["brief_def"],
            merged["detail_def"],
            merged["domain"],
            merged["source_name"],
            merged["source_url"],
            merged["verified"],
            merged["ignored"],
            now_d,
        ),
    )


def upsert_term(entry: dict[str, Any]) -> dict[str, Any]:
    with _db.get_conn() as conn:
        existing = conn.execute(
            "SELECT * FROM terms WHERE LOWER(term_en) = LOWER(?) OR id = ?",
            (entry["termEn"], entry.get("id", "")),
        ).fetchone()

        now_d = _db._now_date()
        if existing:
            keys = existing.keys()
            merged_aliases = list(
                dict.fromkeys(
                    json.loads(existing["aliases_json"] or "[]") + entry.get("aliases", [])
                )
            )
            term_id = existing["id"]
            pack_id = entry.get("packId") if "packId" in entry else (existing["pack_id"] if "pack_id" in keys else None)
            source_name = (
                entry.get("sourceName")
                if entry.get("sourceName")
                else (existing["source_name"] if "source_name" in keys else "")
            )
            source_url = (
                entry.get("sourceUrl")
                if entry.get("sourceUrl")
                else (existing["source_url"] if "source_url" in keys else "")
            )
            verified = (
                (1 if entry["verified"] else 0)
                if "verified" in entry
                else (existing["verified"] if "verified" in keys else 1)
            )
            is_ai = (
                (1 if entry["isAiGenerated"] else 0)
                if "isAiGenerated" in entry
                else (existing["is_ai_generated"] if "is_ai_generated" in keys else 0)
            )
            ignored = (
                (1 if entry["ignored"] else 0)
                if "ignored" in entry
                else (existing["ignored"] if "ignored" in keys else 0)
            )
            user_edited = (
                (1 if entry["userEdited"] else 0)
                if "userEdited" in entry
                else (existing["user_edited"] if "user_edited" in keys else 0)
            )
            conn.execute(
                """
                UPDATE terms SET
                    term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?,
                    detail_def = ?, domain = ?, origin = ?, pack_id = ?,
                    source_name = ?, source_url = ?, verified = ?, is_ai_generated = ?,
                    ignored = ?, user_edited = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    entry.get("termEn") or existing["term_en"],
                    json.dumps(merged_aliases, ensure_ascii=False),
                    entry.get("termZh") or existing["term_zh"],
                    entry.get("briefDef") or existing["brief_def"],
                    entry.get("detailDef") if entry.get("detailDef") is not None else existing["detail_def"],
                    entry.get("domain") or existing["domain"],
                    entry.get("origin") or existing["origin"],
                    pack_id,
                    source_name,
                    source_url,
                    verified,
                    is_ai,
                    ignored,
                    user_edited,
                    now_d,
                    term_id,
                ),
            )
        else:
            term_id = entry.get("id") or f"term-{uuid.uuid4().hex[:12]}"
            is_ai = 1 if entry.get("isAiGenerated", entry.get("origin") == "l3") else 0
            verified = 1 if entry.get("verified", not bool(is_ai)) else 0
            conn.execute(
                """
                INSERT INTO terms (
                    id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin,
                    pack_id, source_name, source_url, verified, is_ai_generated, ignored, user_edited, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    term_id,
                    entry["termEn"],
                    json.dumps(entry.get("aliases", []), ensure_ascii=False),
                    entry["termZh"],
                    entry["briefDef"],
                    entry.get("detailDef", ""),
                    entry.get("domain", "AI / LLM"),
                    entry.get("origin", "l1"),
                    entry.get("packId"),
                    str(entry.get("sourceName") or ""),
                    str(entry.get("sourceUrl") or ""),
                    verified,
                    is_ai,
                    1 if entry.get("ignored") else 0,
                    1 if entry.get("userEdited") else 0,
                    now_d,
                ),
            )
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if any(k in entry for k in ("matching", "formula", "relatedTerms", "sources", "entryLevel", "conceptId", "provenance", "hasTranslation", "hasDefinition")):
            cur_meta = json.loads((row["entry_json"] if "entry_json" in row.keys() else "{}") or "{}")
            if not isinstance(cur_meta, dict):
                cur_meta = {}
            for k in ("matching", "formula", "relatedTerms", "sources", "entryLevel", "conceptId", "provenance", "hasTranslation", "hasDefinition"):
                if k in entry and entry[k] is not None:
                    cur_meta[k] = entry[k]
            conn.execute(
                "UPDATE terms SET entry_json = ? WHERE id = ?",
                (json.dumps(cur_meta, ensure_ascii=False), term_id),
            )
            row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        term_store.sync_terms_search_batch_in_conn(conn, [term_id])
        term_store.bump_revision_in_conn(conn, "termsRevision")
        pack_map, override_set = _db._load_term_relations_in_conn(conn, [term_id])
        return _db._row_to_term(row, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def update_term_by_id(
    term_id: str,
    entry: dict[str, Any],
    *,
    mark_user_edited: bool = True,
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not row:
            return None
        keys = row.keys()
        user_edited = 1 if mark_user_edited else (row["user_edited"] if "user_edited" in keys else 0)
        verified = (
            (1 if entry["verified"] else 0)
            if "verified" in entry
            else (1 if mark_user_edited else (row["verified"] if "verified" in keys else 1))
        )
        conn.execute(
            """
            UPDATE terms SET
                term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?,
                detail_def = ?, domain = ?, origin = ?, source_name = ?, source_url = ?,
                verified = ?, is_ai_generated = ?, ignored = ?, user_edited = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                entry.get("termEn", row["term_en"]),
                json.dumps(entry.get("aliases", json.loads(row["aliases_json"] or "[]")), ensure_ascii=False),
                entry.get("termZh", row["term_zh"]),
                entry.get("briefDef", row["brief_def"]),
                entry.get("detailDef", row["detail_def"]),
                entry.get("domain", row["domain"]),
                entry.get("origin", row["origin"]),
                entry.get("sourceName", row["source_name"] if "source_name" in keys else ""),
                entry.get("sourceUrl", row["source_url"] if "source_url" in keys else ""),
                verified,
                (1 if entry["isAiGenerated"] else 0)
                if "isAiGenerated" in entry
                else (row["is_ai_generated"] if "is_ai_generated" in keys else 0),
                (1 if entry["ignored"] else 0)
                if "ignored" in entry
                else (row["ignored"] if "ignored" in keys else 0),
                user_edited,
                _db._now_date(),
                term_id,
            ),
        )
        updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if mark_user_edited:
            # Invalidate ONLY the edited field's provenance review status; keep upstream sources intact.
            try:
                cur_meta = json.loads((updated["entry_json"] if "entry_json" in keys else "{}") or "{}")
                if not isinstance(cur_meta, dict):
                    cur_meta = {}
            except Exception:
                cur_meta = {}
            prov = cur_meta.get("provenance") if isinstance(cur_meta.get("provenance"), dict) else {}
            meta_dirty = False
            if "termZh" in entry and entry["termZh"] != row["term_zh"]:
                prov["translation"] = {"method": "human", "review": "unreviewed"}
                cur_meta["hasTranslation"] = bool(str(entry["termZh"] or "").strip())
                meta_dirty = True
            if "briefDef" in entry and entry["briefDef"] != row["brief_def"]:
                prov["definition"] = {"method": "human" if str(entry["briefDef"] or "").strip() else "none", "review": "unreviewed"}
                cur_meta["hasDefinition"] = bool(str(entry["briefDef"] or "").strip())
                meta_dirty = True
            if meta_dirty:
                cur_meta["provenance"] = prov
                conn.execute("UPDATE terms SET entry_json = ? WHERE id = ?", (json.dumps(cur_meta, ensure_ascii=False), term_id))
                updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
            _db._upsert_term_override_in_conn(
                conn,
                term_id,
                {
                    "term_en": updated["term_en"],
                    "term_zh": updated["term_zh"],
                    "aliases_json": updated["aliases_json"],
                    "brief_def": updated["brief_def"],
                    "detail_def": updated["detail_def"],
                    "domain": updated["domain"],
                    "source_name": updated["source_name"],
                    "source_url": updated["source_url"],
                    "verified": updated["verified"],
                    "ignored": updated["ignored"],
                },
                now_d=_db._now_date(),
            )
        term_store.sync_terms_search_batch_in_conn(conn, [term_id])
        term_store.bump_revision_in_conn(conn, "termsRevision")
        pack_map, override_set = _db._load_term_relations_in_conn(conn, [term_id])
        return _db._row_to_term(updated, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def patch_term(term_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not row:
            return None
        keys = row.keys()
        ignored = (
            (1 if patch["ignored"] else 0)
            if "ignored" in patch and patch["ignored"] is not None
            else (row["ignored"] if "ignored" in keys else 0)
        )
        content_changed = any(
            k in patch and patch[k] is not None
            for k in ("termZh", "briefDef", "detailDef", "sourceName", "sourceUrl", "domain", "verified")
        )
        verified = (
            (1 if patch["verified"] else 0)
            if "verified" in patch and patch["verified"] is not None
            else (row["verified"] if "verified" in keys else 1)
        )
        user_edited = 1 if content_changed else (row["user_edited"] if "user_edited" in keys else 0)
        now_d = _db._now_date()
        conn.execute(
            """
            UPDATE terms SET
                term_zh = ?, brief_def = ?, detail_def = ?, domain = ?,
                source_name = ?, source_url = ?, verified = ?, ignored = ?,
                user_edited = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                patch.get("termZh") if patch.get("termZh") is not None else row["term_zh"],
                patch.get("briefDef") if patch.get("briefDef") is not None else row["brief_def"],
                patch.get("detailDef") if patch.get("detailDef") is not None else row["detail_def"],
                patch.get("domain") if patch.get("domain") is not None else row["domain"],
                patch.get("sourceName")
                if patch.get("sourceName") is not None
                else (row["source_name"] if "source_name" in keys else ""),
                patch.get("sourceUrl")
                if patch.get("sourceUrl") is not None
                else (row["source_url"] if "source_url" in keys else ""),
                verified,
                ignored,
                user_edited,
                now_d,
                term_id,
            ),
        )
        updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if content_changed:
            try:
                cur_meta = json.loads((updated["entry_json"] if "entry_json" in keys else "{}") or "{}")
                if not isinstance(cur_meta, dict):
                    cur_meta = {}
            except Exception:
                cur_meta = {}
            prov = cur_meta.get("provenance") if isinstance(cur_meta.get("provenance"), dict) else {}
            meta_dirty = False
            if patch.get("termZh") is not None and patch["termZh"] != row["term_zh"]:
                prov["translation"] = {"method": "human", "review": "unreviewed"}
                cur_meta["hasTranslation"] = bool(str(patch["termZh"]).strip())
                meta_dirty = True
            if patch.get("briefDef") is not None and patch["briefDef"] != row["brief_def"]:
                prov["definition"] = {"method": "human" if str(patch["briefDef"]).strip() else "none", "review": "unreviewed"}
                cur_meta["hasDefinition"] = bool(str(patch["briefDef"]).strip())
                meta_dirty = True
            if meta_dirty:
                cur_meta["provenance"] = prov
                conn.execute("UPDATE terms SET entry_json = ? WHERE id = ?", (json.dumps(cur_meta, ensure_ascii=False), term_id))
                updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
            ov_fields: dict[str, Any] = {}
            if patch.get("termZh") is not None:
                ov_fields["term_zh"] = updated["term_zh"]
            if patch.get("briefDef") is not None:
                ov_fields["brief_def"] = updated["brief_def"]
            if patch.get("detailDef") is not None:
                ov_fields["detail_def"] = updated["detail_def"]
            if patch.get("domain") is not None:
                ov_fields["domain"] = updated["domain"]
            if patch.get("sourceName") is not None:
                ov_fields["source_name"] = updated["source_name"]
            if patch.get("sourceUrl") is not None:
                ov_fields["source_url"] = updated["source_url"]
            if patch.get("verified") is not None:
                ov_fields["verified"] = updated["verified"]
            if patch.get("ignored") is not None:
                ov_fields["ignored"] = updated["ignored"]
            _db._upsert_term_override_in_conn(conn, term_id, ov_fields, now_d=now_d)
        elif patch.get("ignored") is not None:
            has_ov = conn.execute("SELECT 1 FROM term_overrides WHERE term_id = ?", (term_id,)).fetchone()
            if has_ov:
                conn.execute(
                    "UPDATE term_overrides SET ignored = ?, updated_at = ? WHERE term_id = ?",
                    (ignored, now_d, term_id),
                )
        term_store.sync_terms_search_batch_in_conn(conn, [term_id])
        term_store.bump_revision_in_conn(conn, "termsRevision")
        pack_map, override_set = _db._load_term_relations_in_conn(conn, [term_id])
        return _db._row_to_term(updated, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def reset_term_override(term_id: str) -> dict[str, Any] | None:
    """Drop personal overlay on a term and restore base definition from its owning pack."""
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not row:
            return None
        conn.execute("DELETE FROM term_overrides WHERE term_id = ?", (term_id,))
        primary_pid = row["pack_id"]
        base = None
        if primary_pid:
            base = conn.execute(
                "SELECT * FROM term_pack_entries WHERE pack_id = ? AND term_id = ?",
                (primary_pid, term_id),
            ).fetchone()
        if not base:
            base = conn.execute(
                "SELECT * FROM term_pack_entries WHERE term_id = ? ORDER BY rowid ASC LIMIT 1",
                (term_id,),
            ).fetchone()
        now_d = _db._now_date()
        if base and base["base_term_en"]:
            conn.execute(
                """
                UPDATE terms SET
                    term_en = ?, term_zh = ?, aliases_json = ?, brief_def = ?, detail_def = ?,
                    domain = ?, source_name = ?, source_url = ?, verified = ?, is_ai_generated = ?,
                    entry_json = ?, source_rights = ?, ignored = 0, user_edited = 0, updated_at = ?
                WHERE id = ?
                """,
                (
                    base["base_term_en"],
                    base["base_term_zh"],
                    base["base_aliases_json"],
                    base["base_brief_def"],
                    base["base_detail_def"],
                    base["base_domain"],
                    base["base_source_name"],
                    base["base_source_url"],
                    base["base_verified"],
                    base["base_is_ai_generated"],
                    base["entry_json"],
                    base["source_rights"],
                    now_d,
                    term_id,
                ),
            )
        else:
            conn.execute(
                "UPDATE terms SET ignored = 0, user_edited = 0, updated_at = ? WHERE id = ?",
                (now_d, term_id),
            )
        updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        term_store.sync_terms_search_batch_in_conn(conn, [term_id])
        term_store.bump_revision_in_conn(conn, "termsRevision")
        pack_map, override_set = _db._load_term_relations_in_conn(conn, [term_id])
        return _db._row_to_term(updated, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def delete_term(term_id: str) -> bool:
    with _db.get_conn() as conn:
        packs = [
            r["pack_id"]
            for r in conn.execute("SELECT pack_id FROM term_pack_entries WHERE term_id = ?", (term_id,)).fetchall()
        ]
        cur = conn.execute("DELETE FROM terms WHERE id = ?", (term_id,))
        conn.execute("DELETE FROM paper_term_occurrences WHERE term_id = ?", (term_id,))
        term_store.delete_term_search_in_conn(conn, [term_id])
        if cur.rowcount > 0:
            term_store.bump_revision_in_conn(conn, "termsRevision")
        for pid in packs:
            conn.execute(
                "UPDATE term_packs SET term_count = (SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?) WHERE id = ?",
                (pid, pid),
            )
        return cur.rowcount > 0


def import_terms_bulk(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    existing_en = {t["termEn"].lower() for t in _db.list_terms()}
    inserted: list[dict[str, Any]] = []
    for idx, entry in enumerate(entries):
        en = str(entry.get("termEn", "")).strip()
        zh = str(entry.get("termZh", "")).strip()
        if not en or not zh or en.lower() in existing_en:
            continue
        existing_en.add(en.lower())
        created = _db.upsert_term(
            {
                "id": f"term-imp-{int(datetime.now().timestamp() * 1000)}-{idx}",
                "termEn": en,
                "aliases": entry.get("aliases", []),
                "termZh": zh,
                "briefDef": entry.get("briefDef", ""),
                "detailDef": entry.get("detailDef", ""),
                "domain": entry.get("domain", "AI / LLM"),
                "origin": "l1",
            }
        )
        inserted.append(created)
    return inserted


