"""v1.9.8 SQLite indexing, cursor-paginated search, learning state, index assets & job persistence."""
from __future__ import annotations

import base64
import json
import re
import sqlite3
import uuid
from datetime import datetime
from typing import Any

_SPACE_RE = re.compile(r"\s+")
_CHUNK_SIZE = 400
_MAX_QUERY_LEN = 200
_MAX_LIMIT = 100
_DEFAULT_LIMIT = 25

MATCHER_REVISION = "2"
SCHEMA_REVISION = "1.9.8"


def _now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def normalize_search_key(value: str, *, case_sensitive: bool = False) -> str:
    cleaned = _SPACE_RE.sub(" ", str(value or "").strip())
    return cleaned if case_sensitive else cleaned.casefold()


def ensure_v198_tables_exist(conn: sqlite3.Connection) -> bool:
    """Return True if all v1.9.8 tables already existed before calling init."""
    required = {
        "term_search_keys",
        "terms_fts",
        "term_catalog_state",
        "term_index_assets",
        "term_jobs",
        "term_learning_state",
    }
    existing = {
        r["name"]
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    return required <= existing


def init_v198_schema(conn: sqlite3.Connection) -> None:
    """Create v1.9.8 tables without executescript() so outer BEGIN IMMEDIATE rollback stays atomic."""
    statements = (
        """
        CREATE TABLE IF NOT EXISTS term_search_keys (
            term_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            raw_value TEXT NOT NULL,
            normalized_key TEXT NOT NULL,
            case_sensitive INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY (term_id) REFERENCES terms(id) ON DELETE CASCADE
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_tsk_norm_key ON term_search_keys(normalized_key, kind)",
        "CREATE INDEX IF NOT EXISTS idx_tsk_term_id ON term_search_keys(term_id)",
        "CREATE INDEX IF NOT EXISTS idx_terms_updated_id ON terms(updated_at DESC, id ASC)",
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS terms_fts USING fts5(
            term_id UNINDEXED,
            term_en,
            term_zh,
            aliases,
            region_labels,
            brief_def,
            tokenize='unicode61'
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS term_catalog_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS term_index_assets (
            asset_id TEXT PRIMARY KEY,
            source_url TEXT NOT NULL DEFAULT '',
            key_fp TEXT NOT NULL DEFAULT '',
            generation TEXT NOT NULL DEFAULT '',
            group_id TEXT NOT NULL DEFAULT '',
            pack_id TEXT NOT NULL DEFAULT '',
            pack_version TEXT NOT NULL DEFAULT '',
            pack_sha256 TEXT NOT NULL DEFAULT '',
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL DEFAULT 0,
            file_path TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'synced',
            updated_at TEXT NOT NULL
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_tia_gen_group ON term_index_assets(generation, group_id)",
        "CREATE INDEX IF NOT EXISTS idx_tia_pack ON term_index_assets(pack_id, pack_version)",
        """
        CREATE TABLE IF NOT EXISTS term_jobs (
            id TEXT PRIMARY KEY,
            action TEXT NOT NULL,
            status TEXT NOT NULL,
            phase TEXT NOT NULL DEFAULT 'queued',
            total INTEGER NOT NULL DEFAULT 0,
            completed INTEGER NOT NULL DEFAULT 0,
            failed INTEGER NOT NULL DEFAULT 0,
            checkpoint_json TEXT NOT NULL DEFAULT '{}',
            result_json TEXT NOT NULL DEFAULT '{}',
            error TEXT NOT NULL DEFAULT '',
            idempotency_key TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_tj_status ON term_jobs(status, updated_at DESC)",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_tj_idem ON term_jobs(idempotency_key) WHERE idempotency_key IS NOT NULL",
        """
        CREATE TABLE IF NOT EXISTS term_learning_state (
            term_id TEXT PRIMARY KEY,
            favorited INTEGER NOT NULL DEFAULT 0,
            mastered INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (term_id) REFERENCES terms(id) ON DELETE CASCADE
        )
        """,
    )
    for stmt in statements:
        conn.execute(stmt)

    defaults = {
        "schemaRevision": SCHEMA_REVISION,
        "termsRevision": "1",
        "scopeRevision": "1",
        "catalogGeneration": "",
        "matcherRevision": MATCHER_REVISION,
    }
    for k, v in defaults.items():
        conn.execute(
            "INSERT OR IGNORE INTO term_catalog_state (key, value) VALUES (?, ?)",
            (k, v),
        )


def get_catalog_state_in_conn(conn: sqlite3.Connection) -> dict[str, Any]:
    rows = conn.execute("SELECT key, value FROM term_catalog_state").fetchall()
    data = {r["key"]: r["value"] for r in rows}
    return {
        "schemaRevision": data.get("schemaRevision", SCHEMA_REVISION),
        "termsRevision": int(data.get("termsRevision", "1") or "1"),
        "scopeRevision": int(data.get("scopeRevision", "1") or "1"),
        "catalogGeneration": data.get("catalogGeneration", ""),
        "matcherRevision": data.get("matcherRevision", MATCHER_REVISION),
    }


def get_state_value_in_conn(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    row = conn.execute("SELECT value FROM term_catalog_state WHERE key = ?", (key,)).fetchone()
    return str(row["value"]) if row else default


def set_state_value_in_conn(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO term_catalog_state (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def bump_revision_in_conn(conn: sqlite3.Connection, key: str) -> int:
    row = conn.execute("SELECT value FROM term_catalog_state WHERE key = ?", (key,)).fetchone()
    next_val = (int(row["value"]) if row and str(row["value"]).isdigit() else 0) + 1
    set_state_value_in_conn(conn, key, str(next_val))
    return next_val


def _extract_region_labels(entry_meta: dict[str, Any]) -> list[str]:
    prov = entry_meta.get("provenance")
    if not isinstance(prov, dict):
        return []
    rlabels = prov.get("regionLabels")
    if not isinstance(rlabels, list):
        return []
    out: list[str] = []
    for item in rlabels:
        if isinstance(item, dict) and isinstance(item.get("text"), str) and item["text"].strip():
            out.append(item["text"].strip())
    return out


def _build_search_key_rows(row: sqlite3.Row) -> tuple[list[tuple[str, str, str, str, int]], tuple[str, str, str, str, str, str]]:
    tid = row["id"]
    en = str(row["term_en"] or "").strip()
    zh = str(row["term_zh"] or "").strip()
    brief = str(row["brief_def"] or "").strip()
    try:
        aliases = json.loads(row["aliases_json"] or "[]")
        if not isinstance(aliases, list):
            aliases = []
    except Exception:
        aliases = []
    try:
        entry_meta = json.loads((row["entry_json"] if "entry_json" in row.keys() else "{}") or "{}")
        if not isinstance(entry_meta, dict):
            entry_meta = {}
    except Exception:
        entry_meta = {}

    matching = entry_meta.get("matching") if isinstance(entry_meta.get("matching"), dict) else {}
    case_sens = 1 if matching.get("caseSensitive") else 0
    region_labels = _extract_region_labels(entry_meta)

    key_rows: list[tuple[str, str, str, str, int]] = []
    seen: set[tuple[str, str]] = set()

    def add_key(kind: str, raw: str, cs: int = 0) -> None:
        raw_clean = str(raw or "").strip()
        if not raw_clean:
            return
        nk = normalize_search_key(raw_clean, case_sensitive=False)
        sig = (kind, nk)
        if sig in seen:
            return
        seen.add(sig)
        key_rows.append((tid, kind, raw_clean, nk, cs))

    add_key("en", en, case_sens)
    if zh and zh.casefold() != en.casefold():
        add_key("zh", zh, 0)
    for al in aliases:
        if isinstance(al, str):
            add_key("alias", al, case_sens)
    for rl in region_labels:
        add_key("region", rl, 0)

    fts_row = (
        tid,
        en,
        zh if zh.casefold() != en.casefold() else "",
        " | ".join(str(a).strip() for a in aliases if isinstance(a, str) and a.strip()),
        " | ".join(region_labels),
        brief,
    )
    return key_rows, fts_row


def sync_terms_search_batch_in_conn(conn: sqlite3.Connection, term_ids: list[str]) -> None:
    clean_ids = list(dict.fromkeys(str(t) for t in term_ids if t))
    if not clean_ids:
        return
    for i in range(0, len(clean_ids), _CHUNK_SIZE):
        chunk = clean_ids[i : i + _CHUNK_SIZE]
        ph = ",".join("?" for _ in chunk)
        conn.execute(f"DELETE FROM term_search_keys WHERE term_id IN ({ph})", tuple(chunk))
        conn.execute(f"DELETE FROM terms_fts WHERE term_id IN ({ph})", tuple(chunk))
        rows = conn.execute(f"SELECT * FROM terms WHERE id IN ({ph})", tuple(chunk)).fetchall()
        all_keys: list[tuple[str, str, str, str, int]] = []
        all_fts: list[tuple[str, str, str, str, str, str]] = []
        for r in rows:
            krows, frow = _build_search_key_rows(r)
            all_keys.extend(krows)
            all_fts.append(frow)
        if all_keys:
            conn.executemany(
                "INSERT INTO term_search_keys (term_id, kind, raw_value, normalized_key, case_sensitive) "
                "VALUES (?, ?, ?, ?, ?)",
                all_keys,
            )
        if all_fts:
            conn.executemany(
                "INSERT INTO terms_fts (term_id, term_en, term_zh, aliases, region_labels, brief_def) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                all_fts,
            )


def delete_term_search_in_conn(conn: sqlite3.Connection, term_ids: list[str]) -> None:
    clean_ids = list(dict.fromkeys(str(t) for t in term_ids if t))
    for i in range(0, len(clean_ids), _CHUNK_SIZE):
        chunk = clean_ids[i : i + _CHUNK_SIZE]
        ph = ",".join("?" for _ in chunk)
        conn.execute(f"DELETE FROM term_search_keys WHERE term_id IN ({ph})", tuple(chunk))
        conn.execute(f"DELETE FROM terms_fts WHERE term_id IN ({ph})", tuple(chunk))


def backfill_search_index_in_conn(conn: sqlite3.Connection) -> None:
    """Idempotently populate term_search_keys and terms_fts in bounded chunks."""
    if get_state_value_in_conn(conn, "search_index_v198_done") == "1":
        term_cnt = conn.execute("SELECT COUNT(*) FROM terms").fetchone()[0]
        indexed_cnt = conn.execute("SELECT COUNT(DISTINCT term_id) FROM term_search_keys").fetchone()[0]
        if term_cnt == indexed_cnt:
            return
    conn.execute("DELETE FROM term_search_keys")
    conn.execute("DELETE FROM terms_fts")
    last_rowid = 0
    while True:
        rows = conn.execute(
            "SELECT rowid, * FROM terms WHERE rowid > ? ORDER BY rowid ASC LIMIT ?",
            (last_rowid, _CHUNK_SIZE),
        ).fetchall()
        if not rows:
            break
        all_keys: list[tuple[str, str, str, str, int]] = []
        all_fts: list[tuple[str, str, str, str, str, str]] = []
        for r in rows:
            krows, frow = _build_search_key_rows(r)
            all_keys.extend(krows)
            all_fts.append(frow)
        if all_keys:
            conn.executemany(
                "INSERT INTO term_search_keys (term_id, kind, raw_value, normalized_key, case_sensitive) "
                "VALUES (?, ?, ?, ?, ?)",
                all_keys,
            )
        if all_fts:
            conn.executemany(
                "INSERT INTO terms_fts (term_id, term_en, term_zh, aliases, region_labels, brief_def) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                all_fts,
            )
        last_rowid = rows[-1]["rowid"]
    set_state_value_in_conn(conn, "search_index_v198_done", "1")


def _encode_cursor(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str | None) -> dict[str, Any] | None:
    if not cursor:
        return None
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        obj = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _build_fts_query(q: str) -> str:
    # Escape quotes and split into safe prefix/exact token clauses.
    tokens = [tok.replace('"', "").replace("'", "") for tok in re.split(r"\s+", q) if tok.strip()]
    safe_tokens: list[str] = []
    for tok in tokens[:8]:
        if re.search(r"[\w\u4e00-\u9fff]", tok):
            # Quote every token so FTS operators (AND/OR/NOT/*/:/^) are treated literally.
            safe_tokens.append(f'"{tok}"*')
    return " AND ".join(safe_tokens)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _has_cjk(value: str) -> bool:
    return bool(re.search(r"[\u3400-\u9fff]", value))


def _load_learning_states_in_conn(conn: sqlite3.Connection, term_ids: list[str]) -> dict[str, dict[str, bool]]:
    out: dict[str, dict[str, bool]] = {}
    clean = list(dict.fromkeys(t for t in term_ids if t))
    for i in range(0, len(clean), _CHUNK_SIZE):
        chunk = clean[i : i + _CHUNK_SIZE]
        ph = ",".join("?" for _ in chunk)
        for r in conn.execute(
            f"SELECT term_id, favorited, mastered FROM term_learning_state WHERE term_id IN ({ph})",
            tuple(chunk),
        ).fetchall():
            out[r["term_id"]] = {"favorited": bool(r["favorited"]), "mastered": bool(r["mastered"])}
    return out


def _attach_learning(items: list[dict[str, Any]], states: dict[str, dict[str, bool]]) -> list[dict[str, Any]]:
    for item in items:
        st = states.get(item["id"])
        item["favorited"] = bool(st and st["favorited"])
        item["mastered"] = bool(st and st["mastered"])
    return items


def _active_pack_ids_for_paper_in_conn(conn: sqlite3.Connection, paper_id: str) -> tuple[set[str], set[str]]:
    from . import db as _db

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
    enabled_ids: set[str] = set()
    installed_ids: set[str] = set()
    for pr in conn.execute("SELECT id, enabled, bound_collection_ids_json FROM term_packs").fetchall():
        pid = pr["id"]
        installed_ids.add(pid)
        if not pr["enabled"]:
            continue
        raw_bound = json.loads(pr["bound_collection_ids_json"] or "[]")
        if not raw_bound:
            enabled_ids.add(pid)
        else:
            expanded = _db._expand_collection_ids_in_conn(conn, raw_bound)
            if paper_cids & expanded:
                enabled_ids.add(pid)
    return enabled_ids, installed_ids


def search_terms(
    *,
    q: str = "",
    paper_id: str | None = None,
    pack_id: str | None = None,
    category: str | None = None,
    domain: str | None = None,
    origin: str | None = None,
    status: str | None = None,
    locale: str | None = None,
    cursor: str | None = None,
    limit: int = _DEFAULT_LIMIT,
) -> dict[str, Any]:
    from . import db as _db

    del locale  # reserved for locale-preferred ranking without altering stored values
    page_size = max(1, min(_MAX_LIMIT, int(limit or _DEFAULT_LIMIT)))
    query_raw = str(q or "").strip()[:_MAX_QUERY_LEN]
    query_norm = normalize_search_key(query_raw, case_sensitive=False)
    filter_sig = {
        "q": query_norm,
        "paperId": paper_id or "",
        "packId": pack_id or "",
        "category": category or "",
        "domain": domain or "",
        "origin": origin or "",
        "status": status or "",
    }

    with _db.get_conn() as conn:
        state = get_catalog_state_in_conn(conn)
        rev = state["termsRevision"]
        decoded = _decode_cursor(cursor)
        offset = 0
        cursor_stale = False
        if decoded:
            if decoded.get("rev") == rev and decoded.get("sig") == filter_sig:
                offset = max(0, int(decoded.get("off") or 0))
            else:
                cursor_stale = True
                offset = 0

        where: list[str] = []
        params: list[Any] = []

        if domain and domain != "all":
            where.append("t.domain = ?")
            params.append(domain)
        if origin and origin != "all":
            where.append("t.origin = ?")
            params.append(origin)
        if category and category != "all":
            # Category maps to installed pack category or term domain
            where.append(
                "(t.domain = ? OR t.id IN ("
                "SELECT tpe.term_id FROM term_pack_entries tpe "
                "JOIN term_packs tp ON tp.id = tpe.pack_id "
                "WHERE tp.category = ? OR tp.manifest_json LIKE ?))"
            )
            params.extend([category, category, f'%"{_escape_like(category)}"%'])
        if pack_id and pack_id != "all":
            if pack_id == "personal":
                where.append(
                    "(t.pack_id IS NULL AND NOT EXISTS("
                    "SELECT 1 FROM term_pack_entries tpe WHERE tpe.term_id = t.id))"
                )
            else:
                where.append(
                    "(t.pack_id = ? OR EXISTS("
                    "SELECT 1 FROM term_pack_entries tpe WHERE tpe.term_id = t.id AND tpe.pack_id = ?))"
                )
                params.extend([pack_id, pack_id])
        if status == "verified":
            where.append("t.ignored = 0 AND t.verified = 1")
        elif status == "ai_draft":
            where.append("t.is_ai_generated = 1 AND t.verified = 0")
        elif status == "ignored":
            where.append("t.ignored = 1")
        elif status == "favorited":
            where.append("EXISTS(SELECT 1 FROM term_learning_state tls WHERE tls.term_id = t.id AND tls.favorited = 1)")
        elif status == "mastered":
            where.append("EXISTS(SELECT 1 FROM term_learning_state tls WHERE tls.term_id = t.id AND tls.mastered = 1)")
        elif status == "unmastered":
            where.append("NOT EXISTS(SELECT 1 FROM term_learning_state tls WHERE tls.term_id = t.id AND tls.mastered = 1)")

        if paper_id:
            enabled_ids, installed_ids = _active_pack_ids_for_paper_in_conn(conn, paper_id)
            if installed_ids:
                dis_ids = sorted(installed_ids - enabled_ids)
                if dis_ids:
                    ph_d = ",".join("?" for _ in dis_ids)
                    # Term is visible if personal OR belongs to at least one enabled/non-installed pack
                    where.append(
                        f"(t.pack_id IS NULL OR t.pack_id NOT IN ({ph_d}) OR EXISTS("
                        f"SELECT 1 FROM term_pack_entries tpe WHERE tpe.term_id = t.id AND tpe.pack_id NOT IN ({ph_d})))"
                    )
                    params.extend(dis_ids)
                    params.extend(dis_ids)

        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        fetch_limit = page_size + 1

        if not query_norm:
            # Fast indexed browse with stable secondary sort
            rows = conn.execute(
                f"SELECT t.* FROM terms t{where_sql} ORDER BY t.updated_at DESC, t.id ASC LIMIT ? OFFSET ?",
                (*params, fetch_limit, offset),
            ).fetchall()
            total_cached: int | None = None
            if offset == 0:
                total_cached = int(
                    conn.execute(f"SELECT COUNT(*) FROM terms t{where_sql}", tuple(params)).fetchone()[0]
                )
        else:
            # Ranked retrieval using term_search_keys (exact -> prefix) + FTS5 / bounded CJK key scan.
            ranked_ids: list[str] = []
            seen_ids: set[str] = set()
            like_prefix = _escape_like(query_norm) + "%"
            need_count = offset + fetch_limit

            def _add_matches(sql_ids: list[sqlite3.Row]) -> None:
                for mr in sql_ids:
                    tid = mr["term_id"]
                    if tid not in seen_ids:
                        seen_ids.add(tid)
                        ranked_ids.append(tid)

            # Tier 1: exact primary (en / zh)
            extra_where = (" AND " + " AND ".join(where)) if where else ""
            if len(ranked_ids) < need_count:
                _add_matches(
                    conn.execute(
                        f"""
                        SELECT DISTINCT k.term_id
                        FROM term_search_keys k
                        JOIN terms t ON t.id = k.term_id
                        WHERE k.normalized_key = ? AND k.kind IN ('en', 'zh'){extra_where}
                        ORDER BY CASE k.kind WHEN 'en' THEN 0 ELSE 1 END, k.term_id ASC
                        LIMIT ?
                        """,
                        (query_norm, *params, need_count),
                    ).fetchall()
                )
            # Tier 2: exact alias / region label
            if len(ranked_ids) < need_count:
                _add_matches(
                    conn.execute(
                        f"""
                        SELECT DISTINCT k.term_id
                        FROM term_search_keys k
                        JOIN terms t ON t.id = k.term_id
                        WHERE k.normalized_key = ? AND k.kind IN ('alias', 'region'){extra_where}
                        ORDER BY CASE k.kind WHEN 'alias' THEN 0 ELSE 1 END, k.term_id ASC
                        LIMIT ?
                        """,
                        (query_norm, *params, need_count),
                    ).fetchall()
                )
            # Tier 3: bounded prefix range scan on term_search_keys (avoids unbounded length() temp B-tree sort)
            if len(ranked_ids) < need_count:
                upper = query_norm + "\uffff"
                prefix_window = max(need_count * 4, 200)
                prefix_rows = conn.execute(
                    f"""
                    SELECT k.term_id, k.normalized_key
                    FROM term_search_keys k
                    JOIN terms t ON t.id = k.term_id
                    WHERE k.normalized_key >= ? AND k.normalized_key < ? AND k.normalized_key != ?{extra_where}
                    ORDER BY k.normalized_key ASC, k.term_id ASC
                    LIMIT ?
                    """,
                    (query_norm, upper, query_norm, *params, prefix_window),
                ).fetchall()
                prefix_rows.sort(key=lambda r: (len(r["normalized_key"]), r["term_id"]))
                _add_matches(prefix_rows)
            # Tier 4: FTS5 match (skip for 1-char CJK or pure punctuation like C++)
            has_word = bool(re.search(r"[a-zA-Z0-9\u0370-\u03ff\u3400-\u9fff]", query_raw))
            if len(ranked_ids) < need_count and has_word and not (len(query_norm) == 1 and _has_cjk(query_norm)):
                fts_q = _build_fts_query(query_raw)
                if fts_q:
                    try:
                        _add_matches(
                            conn.execute(
                                f"""
                                SELECT f.term_id
                                FROM terms_fts f
                                JOIN terms t ON t.id = f.term_id
                                WHERE terms_fts MATCH ?{extra_where}
                                ORDER BY bm25(terms_fts), f.term_id ASC
                                LIMIT ?
                                """,
                                (fts_q, *params, need_count),
                            ).fetchall()
                        )
                    except sqlite3.OperationalError:
                        pass
            # Tier 5: bounded substring fallback only when indexed exact/prefix/FTS returned 0 hits
            # (prevents full-key scans on 100k+ term libraries during common searches).
            if not ranked_ids and (
                _has_cjk(query_norm) or re.search(r"[+#\-\./]", query_raw)
            ):
                like_sub = "%" + _escape_like(query_norm) + "%"
                _add_matches(
                    conn.execute(
                        f"""
                        SELECT DISTINCT k.term_id
                        FROM term_search_keys k
                        JOIN terms t ON t.id = k.term_id
                        WHERE k.normalized_key LIKE ? ESCAPE '\\'{extra_where}
                        ORDER BY length(k.normalized_key) ASC, k.term_id ASC
                        LIMIT ?
                        """,
                        (like_sub, *params, need_count),
                    ).fetchall()
                )

            page_ids = ranked_ids[offset : offset + fetch_limit]
            rows = []
            if page_ids:
                ph = ",".join("?" for _ in page_ids)
                row_map = {
                    r["id"]: r
                    for r in conn.execute(f"SELECT * FROM terms WHERE id IN ({ph})", tuple(page_ids)).fetchall()
                }
                rows = [row_map[tid] for tid in page_ids if tid in row_map]
            total_cached = None

        has_more = len(rows) > page_size
        page_rows = rows[:page_size]
        ids = [r["id"] for r in page_rows]
        pack_map, override_set = _db._load_term_relations_in_conn(conn, ids)
        learning = _load_learning_states_in_conn(conn, ids)
        items = _attach_learning(
            [
                _db._row_to_term(r, pack_ids=pack_map.get(r["id"]), has_override=r["id"] in override_set)
                for r in page_rows
            ],
            learning,
        )
        next_cursor = (
            _encode_cursor({"rev": rev, "sig": filter_sig, "off": offset + page_size})
            if has_more
            else None
        )
        return {
            "items": items,
            "nextCursor": next_cursor,
            "revision": rev,
            "cursorStale": cursor_stale,
            **({"total": total_cached} if total_cached is not None else {}),
        }


def get_terms_batch(ids: list[str], paper_id: str | None = None) -> dict[str, Any]:
    from . import db as _db

    del paper_id  # local-only lookup preserving input order
    ordered_ids = list(dict.fromkeys(str(i).strip() for i in ids if str(i).strip()))[:100]
    if not ordered_ids:
        return {"items": [], "missingIds": [], "revision": 1}
    with _db.get_conn() as conn:
        state = get_catalog_state_in_conn(conn)
        ph = ",".join("?" for _ in ordered_ids)
        rows = conn.execute(f"SELECT * FROM terms WHERE id IN ({ph})", tuple(ordered_ids)).fetchall()
        row_map = {r["id"]: r for r in rows}
        found_ids = [tid for tid in ordered_ids if tid in row_map]
        missing = [tid for tid in ordered_ids if tid not in row_map]
        pack_map, override_set = _db._load_term_relations_in_conn(conn, found_ids)
        learning = _load_learning_states_in_conn(conn, found_ids)
        items = _attach_learning(
            [
                _db._row_to_term(
                    row_map[tid],
                    pack_ids=pack_map.get(tid),
                    has_override=tid in override_set,
                )
                for tid in found_ids
            ],
            learning,
        )
        return {"items": items, "missingIds": missing, "revision": state["termsRevision"]}


def lookup_conflicts_for_candidates(
    incoming_terms: list[dict[str, Any]],
    pack_id: str,
) -> tuple[list[int], list[dict[str, Any]], list[dict[str, Any]]]:
    """Batched SQLite conflict detection via term_search_keys (never loads full terms table)."""
    from . import db as _db

    all_keys: set[str] = set()
    for term in incoming_terms:
        en = normalize_search_key(term.get("termEn") or "")
        if en:
            all_keys.add(en)
        for al in term.get("aliases") or []:
            ak = normalize_search_key(al)
            if ak:
                all_keys.add(ak)

    if not all_keys:
        return [], [], []

    by_en: dict[str, list[dict[str, Any]]] = {}
    by_alias: dict[str, list[dict[str, Any]]] = {}
    key_list = list(all_keys)

    with _db.get_conn() as conn:
        pack_names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM term_packs").fetchall()}
        matched_term_ids: set[str] = set()
        key_hits: list[tuple[str, str, str]] = []
        for i in range(0, len(key_list), _CHUNK_SIZE):
            chunk = key_list[i : i + _CHUNK_SIZE]
            ph = ",".join("?" for _ in chunk)
            for r in conn.execute(
                f"""
                SELECT k.normalized_key, k.kind, k.term_id
                FROM term_search_keys k
                JOIN terms t ON t.id = k.term_id
                WHERE t.ignored = 0 AND k.kind IN ('en', 'alias') AND k.normalized_key IN ({ph})
                """,
                tuple(chunk),
            ).fetchall():
                key_hits.append((r["normalized_key"], r["kind"], r["term_id"]))
                matched_term_ids.add(r["term_id"])

        term_map: dict[str, dict[str, Any]] = {}
        if matched_term_ids:
            tids = list(matched_term_ids)
            pack_map, _ = _db._load_term_relations_in_conn(conn, tids)
            for i in range(0, len(tids), _CHUNK_SIZE):
                chunk = tids[i : i + _CHUNK_SIZE]
                ph = ",".join("?" for _ in chunk)
                for r in conn.execute(
                    f"SELECT id, term_en, pack_id FROM terms WHERE id IN ({ph})",
                    tuple(chunk),
                ).fetchall():
                    pids = list(dict.fromkeys(pack_map.get(r["id"]) or ([r["pack_id"]] if r["pack_id"] else [])))
                    term_map[r["id"]] = {
                        "id": r["id"],
                        "termEn": r["term_en"],
                        "packId": r["pack_id"],
                        "packIds": pids,
                    }

    seen_en_pair: set[tuple[str, str]] = set()
    seen_al_pair: set[tuple[str, str]] = set()
    for nk, kind, tid in key_hits:
        tinfo = term_map.get(tid)
        if not tinfo:
            continue
        if kind == "en":
            if (nk, tid) not in seen_en_pair:
                seen_en_pair.add((nk, tid))
                by_en.setdefault(nk, []).append(tinfo)
        elif kind == "alias":
            if (nk, tid) not in seen_al_pair:
                seen_al_pair.add((nk, tid))
                by_alias.setdefault(nk, []).append(tinfo)

    conflicts: list[int] = []
    conflict_details: list[dict[str, Any]] = []
    alias_conflicts: list[dict[str, Any]] = []
    seen_alias_keys: set[tuple[int, str, str]] = set()

    for i, term in enumerate(incoming_terms):
        en_raw = str(term.get("termEn") or "").strip()
        en_low = normalize_search_key(en_raw)
        en_matches = by_en.get(en_low, [])
        if en_matches:
            conflicts.append(i)
            ep_ids = list(dict.fromkeys(pid for m in en_matches for pid in m["packIds"]))
            conflict_details.append({
                "index": i,
                "termEn": en_raw,
                "existingTermIds": [m["id"] for m in en_matches],
                "existingPackIds": ep_ids,
                "existingPackNames": [pack_names.get(pid, pid) for pid in ep_ids],
                "samePack": any(pack_id in m["packIds"] for m in en_matches),
            })

        def _is_self(existing_entry: dict[str, Any]) -> bool:
            return pack_id in existing_entry["packIds"] and normalize_search_key(existing_entry["termEn"]) == en_low

        for hit in by_alias.get(en_low, []):
            if _is_self(hit):
                continue
            key = (i, en_low, hit["id"])
            if key in seen_alias_keys:
                continue
            seen_alias_keys.add(key)
            pid = hit.get("packId")
            alias_conflicts.append({
                "index": i,
                "termEn": en_raw,
                "matchedSurface": en_raw,
                "conflictKind": "term_hits_existing_alias",
                "existingTermId": hit["id"],
                "existingTermEn": hit["termEn"],
                "existingPackId": pid,
                "existingPackName": pack_names.get(pid, "个人术语库") if pid else "个人术语库",
            })

        for al in term.get("aliases") or []:
            al_raw = str(al).strip()
            al_low = normalize_search_key(al_raw)
            if not al_low:
                continue
            for kind_name, pool in (
                ("alias_hits_existing_term", by_en.get(al_low, [])),
                ("alias_hits_existing_alias", by_alias.get(al_low, [])),
            ):
                for hit in pool:
                    if _is_self(hit):
                        continue
                    key = (i, al_low, hit["id"])
                    if key in seen_alias_keys:
                        continue
                    seen_alias_keys.add(key)
                    pid = hit.get("packId")
                    alias_conflicts.append({
                        "index": i,
                        "termEn": en_raw,
                        "matchedSurface": al_raw,
                        "conflictKind": kind_name,
                        "existingTermId": hit["id"],
                        "existingTermEn": hit["termEn"],
                        "existingPackId": pid,
                        "existingPackName": pack_names.get(pid, "个人术语库") if pid else "个人术语库",
                    })

    return conflicts, conflict_details, alias_conflicts


def list_scoped_matcher_terms(paper_id: str | None = None) -> list[dict[str, Any]]:
    """Load only active/in-scope terms for matching with lightweight fields (no full details)."""
    from . import db as _db

    with _db.get_conn() as conn:
        if paper_id:
            enabled_ids, installed_ids = _active_pack_ids_for_paper_in_conn(conn, paper_id)
            dis_ids = sorted(installed_ids - enabled_ids)
        else:
            enabled_ids, installed_ids, dis_ids = set(), set(), []

        where = ["t.ignored = 0"]
        params: list[Any] = []
        if paper_id and dis_ids:
            ph = ",".join("?" for _ in dis_ids)
            where.append(
                f"(t.pack_id IS NULL OR t.pack_id NOT IN ({ph}) OR EXISTS("
                f"SELECT 1 FROM term_pack_entries tpe WHERE tpe.term_id = t.id AND tpe.pack_id NOT IN ({ph})))"
            )
            params.extend(dis_ids)
            params.extend(dis_ids)

        rows = conn.execute(
            f"SELECT id, term_en, term_zh, aliases_json, domain, entry_json, pack_id, user_edited "
            f"FROM terms t WHERE {' AND '.join(where)}",
            tuple(params),
        ).fetchall()

        out: list[dict[str, Any]] = []
        for r in rows:
            try:
                aliases = json.loads(r["aliases_json"] or "[]")
            except Exception:
                aliases = []
            try:
                emeta = json.loads(r["entry_json"] or "{}")
            except Exception:
                emeta = {}
            out.append({
                "id": r["id"],
                "termEn": r["term_en"],
                "termZh": r["term_zh"],
                "aliases": aliases if isinstance(aliases, list) else [],
                "domain": r["domain"],
                "matching": emeta.get("matching") if isinstance(emeta.get("matching"), dict) else {},
                "packId": r["pack_id"],
                "userEdited": bool(r["user_edited"]),
            })
        return out


def set_term_learning_state(
    term_id: str,
    *,
    favorited: bool | None = None,
    mastered: bool | None = None,
) -> dict[str, Any] | None:
    from . import db as _db

    with _db.get_conn() as conn:
        exists = conn.execute("SELECT 1 FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not exists:
            return None
        cur = conn.execute(
            "SELECT favorited, mastered FROM term_learning_state WHERE term_id = ?", (term_id,)
        ).fetchone()
        fav_val = int(favorited) if favorited is not None else (int(cur["favorited"]) if cur else 0)
        mas_val = int(mastered) if mastered is not None else (int(cur["mastered"]) if cur else 0)
        now = _now_iso()
        conn.execute(
            """
            INSERT INTO term_learning_state (term_id, favorited, mastered, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(term_id) DO UPDATE SET
                favorited = excluded.favorited,
                mastered = excluded.mastered,
                updated_at = excluded.updated_at
            """,
            (term_id, fav_val, mas_val, now),
        )
        return {"termId": term_id, "favorited": bool(fav_val), "mastered": bool(mas_val), "updatedAt": now}


def list_paper_glossary(
    paper_id: str,
    *,
    sort: str = "freq",
    status: str = "all",
    cursor: str | None = None,
    limit: int = _DEFAULT_LIMIT,
) -> dict[str, Any] | None:
    from . import db as _db

    page_size = max(1, min(_MAX_LIMIT, int(limit or _DEFAULT_LIMIT)))
    with _db.get_conn() as conn:
        prow = conn.execute("SELECT id, terms_indexed FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not prow:
            return None
        state = get_catalog_state_in_conn(conn)
        rev = state["termsRevision"]
        sig = {"paperId": paper_id, "sort": sort, "status": status}
        decoded = _decode_cursor(cursor)
        offset = max(0, int(decoded.get("off") or 0)) if (decoded and decoded.get("rev") == rev and decoded.get("sig") == sig) else 0

        occ_rows = conn.execute(
            """
            SELECT term_id, page_num, bboxes_json
            FROM paper_term_occurrences
            WHERE paper_id = ?
            ORDER BY page_num ASC, id ASC
            """,
            (paper_id,),
        ).fetchall()

        stats: dict[str, dict[str, Any]] = {}
        for r in occ_rows:
            tid = r["term_id"]
            pnum = int(r["page_num"])
            has_bbox = bool(r["bboxes_json"] and r["bboxes_json"] != "[]")
            st = stats.get(tid)
            if not st:
                st = {
                    "termId": tid,
                    "frequency": 0,
                    "firstPage": pnum,
                    "pages": [],
                    "hasCoords": False,
                }
                stats[tid] = st
            st["frequency"] += 1
            if pnum not in st["pages"] and len(st["pages"]) < 20:
                st["pages"].append(pnum)
            if has_bbox:
                st["hasCoords"] = True

        if not stats:
            return {"items": [], "nextCursor": None, "total": 0, "revision": rev, "termsIndexed": bool(prow["terms_indexed"])}

        all_tids = list(stats.keys())
        trows_map: dict[str, sqlite3.Row] = {}
        for i in range(0, len(all_tids), _CHUNK_SIZE):
            chunk = all_tids[i : i + _CHUNK_SIZE]
            ph = ",".join("?" for _ in chunk)
            for tr in conn.execute(f"SELECT * FROM terms WHERE id IN ({ph})", tuple(chunk)).fetchall():
                trows_map[tr["id"]] = tr
        learning = _load_learning_states_in_conn(conn, all_tids)

        combined: list[dict[str, Any]] = []
        for tid, st in stats.items():
            tr = trows_map.get(tid)
            if not tr:
                continue
            ls = learning.get(tid, {"favorited": False, "mastered": False})
            if status == "favorited" and not ls["favorited"]:
                continue
            if status == "mastered" and not ls["mastered"]:
                continue
            if status == "unmastered" and ls["mastered"]:
                continue
            combined.append({**st, "row": tr, "learning": ls})

        if sort == "first":
            combined.sort(key=lambda x: (x["firstPage"], -x["frequency"], x["termId"]))
        elif sort == "alpha":
            combined.sort(key=lambda x: (str(x["row"]["term_en"]).casefold(), x["termId"]))
        else:
            combined.sort(key=lambda x: (-x["frequency"], x["firstPage"], x["termId"]))

        total = len(combined)
        page_slice = combined[offset : offset + page_size + 1]
        has_more = len(page_slice) > page_size
        page_slice = page_slice[:page_size]
        slice_ids = [x["termId"] for x in page_slice]
        pack_map, override_set = _db._load_term_relations_in_conn(conn, slice_ids)
        items = []
        for x in page_slice:
            term_obj = _db._row_to_term(
                x["row"],
                pack_ids=pack_map.get(x["termId"]),
                has_override=x["termId"] in override_set,
            )
            term_obj["favorited"] = x["learning"]["favorited"]
            term_obj["mastered"] = x["learning"]["mastered"]
            items.append({
                "termId": x["termId"],
                "term": term_obj,
                "frequency": x["frequency"],
                "firstPage": x["firstPage"],
                "pages": x["pages"],
                "hasCoords": x["hasCoords"],
            })

        next_cursor = _encode_cursor({"rev": rev, "sig": sig, "off": offset + page_size}) if has_more else None
        return {
            "items": items,
            "nextCursor": next_cursor,
            "total": total,
            "revision": rev,
            "termsIndexed": bool(prow["terms_indexed"]),
        }


# ---------- Index Assets ----------

def upsert_index_asset(record: dict[str, Any]) -> None:
    from . import db as _db

    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO term_index_assets (
                asset_id, source_url, key_fp, generation, group_id, pack_id, pack_version,
                pack_sha256, sha256, size_bytes, file_path, status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(asset_id) DO UPDATE SET
                source_url = excluded.source_url,
                key_fp = excluded.key_fp,
                generation = excluded.generation,
                group_id = excluded.group_id,
                pack_id = excluded.pack_id,
                pack_version = excluded.pack_version,
                pack_sha256 = excluded.pack_sha256,
                sha256 = excluded.sha256,
                size_bytes = excluded.size_bytes,
                file_path = excluded.file_path,
                status = excluded.status,
                updated_at = excluded.updated_at
            """,
            (
                record["assetId"],
                record.get("sourceUrl", ""),
                record.get("keyFp", ""),
                record.get("generation", ""),
                record.get("groupId", ""),
                record.get("packId", ""),
                record.get("packVersion", ""),
                record.get("packSha256", ""),
                record["sha256"],
                int(record.get("sizeBytes") or 0),
                record.get("filePath", ""),
                record.get("status", "synced"),
                _now_iso(),
            ),
        )


def list_index_assets(*, generation: str | None = None, source_url: str | None = None, key_fp: str | None = None) -> list[dict[str, Any]]:
    from . import db as _db

    where: list[str] = []
    params: list[Any] = []
    if generation is not None:
        where.append("generation = ?")
        params.append(generation)
    if source_url is not None:
        where.append("source_url = ?")
        params.append(source_url)
    if key_fp is not None:
        where.append("key_fp = ?")
        params.append(key_fp)
    wsql = (" WHERE " + " AND ".join(where)) if where else ""
    with _db.get_conn() as conn:
        rows = conn.execute(f"SELECT * FROM term_index_assets{wsql} ORDER BY group_id ASC, pack_id ASC", tuple(params)).fetchall()
        return [
            {
                "assetId": r["asset_id"],
                "sourceUrl": r["source_url"],
                "keyFp": r["key_fp"],
                "generation": r["generation"],
                "groupId": r["group_id"],
                "packId": r["pack_id"],
                "packVersion": r["pack_version"],
                "packSha256": r["pack_sha256"],
                "sha256": r["sha256"],
                "sizeBytes": int(r["size_bytes"] or 0),
                "filePath": r["file_path"],
                "status": r["status"],
                "updatedAt": r["updated_at"],
            }
            for r in rows
        ]


# ---------- Jobs ----------

def create_job(
    action: str,
    *,
    total: int = 0,
    checkpoint: dict[str, Any] | None = None,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    from . import db as _db

    now = _now_iso()
    with _db.get_conn() as conn:
        if idempotency_key:
            existing = conn.execute(
                "SELECT * FROM term_jobs WHERE idempotency_key = ?", (idempotency_key,)
            ).fetchone()
            if existing:
                return _row_to_job(existing)
        jid = f"tjob-{uuid.uuid4().hex[:12]}"
        conn.execute(
            """
            INSERT INTO term_jobs (
                id, action, status, phase, total, completed, failed,
                checkpoint_json, result_json, error, idempotency_key, created_at, updated_at
            ) VALUES (?, ?, 'queued', 'queued', ?, 0, 0, ?, '{}', '', ?, ?, ?)
            """,
            (
                jid,
                action,
                int(total),
                json.dumps(checkpoint or {}, ensure_ascii=False),
                idempotency_key,
                now,
                now,
            ),
        )
        return _row_to_job(conn.execute("SELECT * FROM term_jobs WHERE id = ?", (jid,)).fetchone())


def update_job(
    job_id: str,
    *,
    status: str | None = None,
    phase: str | None = None,
    total: int | None = None,
    completed: int | None = None,
    failed: int | None = None,
    checkpoint: dict[str, Any] | None = None,
    result: dict[str, Any] | None = None,
    error: str | None = None,
) -> dict[str, Any] | None:
    from . import db as _db

    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM term_jobs WHERE id = ?", (job_id,)).fetchone()
        if not row:
            return None
        conn.execute(
            """
            UPDATE term_jobs SET
                status = ?, phase = ?, total = ?, completed = ?, failed = ?,
                checkpoint_json = ?, result_json = ?, error = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                status if status is not None else row["status"],
                phase if phase is not None else row["phase"],
                int(total) if total is not None else row["total"],
                int(completed) if completed is not None else row["completed"],
                int(failed) if failed is not None else row["failed"],
                json.dumps(checkpoint, ensure_ascii=False) if checkpoint is not None else row["checkpoint_json"],
                json.dumps(result, ensure_ascii=False) if result is not None else row["result_json"],
                error if error is not None else row["error"],
                _now_iso(),
                job_id,
            ),
        )
        return _row_to_job(conn.execute("SELECT * FROM term_jobs WHERE id = ?", (job_id,)).fetchone())


def get_job(job_id: str) -> dict[str, Any] | None:
    from . import db as _db

    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM term_jobs WHERE id = ?", (job_id,)).fetchone()
        return _row_to_job(row) if row else None


def mark_stale_jobs_interrupted() -> int:
    from . import db as _db

    with _db.get_conn() as conn:
        cur = conn.execute(
            "UPDATE term_jobs SET status = 'interrupted', updated_at = ? "
            "WHERE status IN ('queued', 'running', 'verifying', 'committing', 'cancelling')",
            (_now_iso(),),
        )
        return cur.rowcount


def _row_to_job(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "action": row["action"],
        "status": row["status"],
        "phase": row["phase"],
        "total": int(row["total"] or 0),
        "completed": int(row["completed"] or 0),
        "failed": int(row["failed"] or 0),
        "checkpoint": json.loads(row["checkpoint_json"] or "{}"),
        "result": json.loads(row["result_json"] or "{}"),
        "error": row["error"] or "",
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
