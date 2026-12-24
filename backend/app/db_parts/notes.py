"""Unified learning notes, revisions, conflicts, notes FTS, and translation cache."""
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


# ===========================================================================
# Paper learning notes: 术语解读 / 划选翻译 / 公式笔记 — revisions, tombstones,
# sync conflicts, FTS5 index and translation cache (schema v2)
# ===========================================================================


class NoteConflictError(Exception):
    """Raised when a note write would overwrite an existing / newer version."""

    def __init__(self, kind: str, existing: dict[str, Any], message: str = ""):
        self.kind = kind
        self.existing = existing
        super().__init__(message or "笔记已存在或版本已更新")


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        try:
            dt = datetime.strptime(str(value), "%Y-%m-%d %H:%M")
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _next_iso(prev: Any) -> str:
    now = datetime.now(timezone.utc)
    prev_dt = _db._parse_iso(prev)
    if prev_dt is not None and now <= prev_dt:
        now = prev_dt + timedelta(milliseconds=1)
    return now.isoformat(timespec="milliseconds")


def _is_newer(candidate: Any, baseline: Any) -> bool:
    a = _db._parse_iso(candidate)
    b = _db._parse_iso(baseline)
    if a is None:
        return False
    if b is None:
        return True
    return a > b


_LEARNING_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_notes (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL,
    source_label TEXT NOT NULL DEFAULT '',
    anchor_json TEXT NOT NULL DEFAULT '{}',
    question TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    symbols_json TEXT NOT NULL DEFAULT '[]',
    model_used TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(paper_id, kind, source_key),
    FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_paper_notes_paper
    ON paper_notes(paper_id, kind, created_at);

CREATE TABLE IF NOT EXISTS paper_note_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id TEXT NOT NULL,
    paper_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT 'overwrite',
    snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pnr_note
    ON paper_note_revisions(note_id, id);

CREATE TABLE IF NOT EXISTS note_tombstones (
    paper_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL DEFAULT '',
    snapshot_json TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (paper_id, note_id)
);

CREATE TABLE IF NOT EXISTS note_conflicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_key TEXT NOT NULL DEFAULT '',
    local_state TEXT NOT NULL,
    remote_updated_at TEXT NOT NULL DEFAULT '',
    remote_snapshot_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_nc_paper
    ON note_conflicts(paper_id, id);

"""

_TRANSLATION_CACHE_DDL = """
CREATE TABLE IF NOT EXISTS translation_cache (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    source_hash TEXT NOT NULL,
    normalized_text TEXT NOT NULL,
    target_lang TEXT NOT NULL DEFAULT 'zh-CN',
    translated_text TEXT NOT NULL,
    model_used TEXT NOT NULL DEFAULT '',
    context_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_seq INTEGER NOT NULL DEFAULT 0,
    UNIQUE(source_hash, target_lang, context_hash, paper_id)
);
"""

_LEARNING_SCHEMA_SQL += _TRANSLATION_CACHE_DDL


def _ensure_learning_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(_db._LEARNING_SCHEMA_SQL)
    try:
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5("
            "note_id UNINDEXED, paper_id UNINDEXED, kind UNINDEXED, content, tokenize='trigram')"
        )
    except sqlite3.OperationalError:
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5("
            "note_id UNINDEXED, paper_id UNINDEXED, kind UNINDEXED, content, tokenize='unicode61')"
        )


def _migrate_learning_schema_in_conn(conn: sqlite3.Connection) -> None:
    """Idempotent, versioned migration. Safe to run repeatedly; never drops notes."""
    row = conn.execute("SELECT MAX(version) AS v FROM schema_migrations").fetchone()
    current = int(row["v"] or 0) if row is not None else 0
    if current < 2:
        _db._migrate_learning_schema_v2_in_conn(conn)
    cache_cols = {r[1] for r in conn.execute("PRAGMA table_info(translation_cache)").fetchall()}
    if current < 3 or "updated_seq" not in cache_cols:
        _db._migrate_translation_cache_v3_in_conn(conn)
    mm_tbl = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_mindmaps'"
    ).fetchone()
    if current < 4 or mm_tbl is None:
        from .. import mindmap_repo

        mindmap_repo.ensure_mindmap_schema_in_conn(conn)


def _migrate_learning_schema_v2_in_conn(conn: sqlite3.Connection) -> None:
    # --- v2: logical identity / anchors / symbols / timestamps for formula notes ---
    cols = {r[1] for r in conn.execute("PRAGMA table_info(paper_formula_notes)").fetchall()}
    for col, ddl in (
        ("source_key", "TEXT NOT NULL DEFAULT ''"),
        ("anchor_json", "TEXT NOT NULL DEFAULT '{}'"),
        ("symbols_json", "TEXT NOT NULL DEFAULT '[]'"),
        ("updated_at", "TEXT NOT NULL DEFAULT ''"),
    ):
        if col not in cols:
            conn.execute(f"ALTER TABLE paper_formula_notes ADD COLUMN {col} {ddl}")
    conn.execute("UPDATE paper_formula_notes SET source_key = 'formula:' || id WHERE source_key IS NULL OR source_key = ''")
    conn.execute("UPDATE paper_formula_notes SET updated_at = created_at WHERE updated_at IS NULL OR updated_at = ''")
    conn.execute("UPDATE paper_formula_notes SET anchor_json = '{}' WHERE anchor_json IS NULL OR anchor_json = ''")
    conn.execute("UPDATE paper_formula_notes SET symbols_json = '[]' WHERE symbols_json IS NULL OR symbols_json = ''")
    # Legacy duplicates would break the unique logical-key index: re-key only duplicates.
    seen_keys: set[tuple[str, str]] = set()
    for r in conn.execute(
        "SELECT id, paper_id, source_key FROM paper_formula_notes ORDER BY paper_id, source_key, rowid"
    ).fetchall():
        key = (r["paper_id"], r["source_key"])
        if key in seen_keys:
            conn.execute(
                "UPDATE paper_formula_notes SET source_key = ? WHERE id = ?",
                (f"{r['source_key']}#legacy-{r['id']}", r["id"]),
            )
        else:
            seen_keys.add(key)
    conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_pfn_paper_source ON paper_formula_notes(paper_id, source_key)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_pfn_paper_page ON paper_formula_notes(paper_id, page_num, created_at)")
    # Rebuild notes FTS from source tables (idempotent: clear then re-index)
    conn.execute("DELETE FROM notes_fts")
    for r in conn.execute("SELECT * FROM paper_notes").fetchall():
        note = _db._row_to_paper_note(r)
        _db._sync_note_fts_in_conn(
            conn, note["id"], note["paperId"], note["kind"],
            _db._note_index_text(note["sourceLabel"], note["question"], note["content"]),
        )
    for r in conn.execute("SELECT * FROM paper_formula_notes").fetchall():
        note = _db._row_to_formula_note(r, include_image=False)
        _db._sync_note_fts_in_conn(conn, note["id"], note["paperId"], "formula", _db._formula_note_index_text(note))
    conn.execute("INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (2, ?)", (_db._iso_now(),))


def _migrate_translation_cache_v3_in_conn(conn: sqlite3.Connection) -> None:
    """v3: 翻译缓存改为「按论文落库 + 有条件跨篇复用」。

    旧缓存表（无 paper_id / context_hash）无法判定归属，重建时丢弃缓存即可（翻译笔记不受影响）。
    """
    cols = {r[1] for r in conn.execute("PRAGMA table_info(translation_cache)").fetchall()}
    if cols and not {"paper_id", "normalized_text", "context_hash", "model_used"} <= cols:
        conn.execute("DROP TABLE translation_cache")
    try:
        conn.execute("DROP TABLE IF EXISTS translation_cache_papers")
    except sqlite3.OperationalError:
        pass
    conn.executescript(_db._TRANSLATION_CACHE_DDL)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(translation_cache)").fetchall()}
    if "updated_seq" not in cols:
        # 兼容已按早期 v3 结构建过表的库：补上单调写入序号列（存量行由 updated_at / rowid 兜底排序）。
        conn.execute("ALTER TABLE translation_cache ADD COLUMN updated_seq INTEGER NOT NULL DEFAULT 0")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_translation_cache_lookup "
        "ON translation_cache(source_hash, target_lang, context_hash, updated_seq)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_translation_cache_paper "
        "ON translation_cache(paper_id, updated_at)"
    )
    conn.execute("INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (3, ?)", (_db._iso_now(),))


def _load_json_obj(raw: Any, default: Any) -> Any:
    if isinstance(raw, type(default)):
        return raw
    try:
        val = json.loads(raw or "")
    except (ValueError, TypeError):
        return default
    return val if isinstance(val, type(default)) else default


def _row_to_paper_note(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "kind": row["kind"],
        "sourceKey": row["source_key"],
        "sourceLabel": row["source_label"],
        "anchor": _db._load_json_obj(row["anchor_json"], {}),
        "question": row["question"],
        "content": row["content"],
        "symbols": _db._load_json_obj(row["symbols_json"], []),
        "modelUsed": row["model_used"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _note_index_text(source_label: str, question: str, content: str) -> str:
    return "\n".join(
        p for p in (str(source_label or "").strip(), str(question or "").strip(), str(content or "").strip()) if p
    )


def _formula_note_index_text(note: dict[str, Any]) -> str:
    parts: list[str] = []
    anchor = note.get("anchor")
    if isinstance(anchor, dict) and anchor.get("quote"):
        parts.append(str(anchor.get("quote")))
    parts.append(str(note.get("latex") or ""))
    parts.append(str(note.get("explanation") or ""))
    return "\n".join(p for p in parts if p and p.strip())


def _sync_note_fts_in_conn(
    conn: sqlite3.Connection, note_id: str, paper_id: str, kind: str, text: str
) -> None:
    try:
        conn.execute("DELETE FROM notes_fts WHERE note_id = ?", (note_id,))
        if text and text.strip():
            conn.execute(
                "INSERT INTO notes_fts(note_id, paper_id, kind, content) VALUES (?, ?, ?, ?)",
                (note_id, paper_id, kind, text),
            )
    except sqlite3.OperationalError:
        pass


def _delete_note_fts_in_conn(conn: sqlite3.Connection, note_id: str) -> None:
    try:
        conn.execute("DELETE FROM notes_fts WHERE note_id = ?", (note_id,))
    except sqlite3.OperationalError:
        pass


def _insert_note_revision(
    conn: sqlite3.Connection, *, note_id: str, paper_id: str, kind: str,
    source_key: str, reason: str, snapshot: dict[str, Any],
) -> None:
    conn.execute(
        "INSERT INTO paper_note_revisions (note_id, paper_id, kind, source_key, reason, snapshot_json, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (note_id, paper_id, kind, source_key or "", reason, json.dumps(snapshot, ensure_ascii=False), _db._iso_now()),
    )


def _upsert_note_tombstone(
    conn: sqlite3.Connection, *, paper_id: str, note_id: str, kind: str,
    source_key: str, snapshot: dict[str, Any],
) -> None:
    conn.execute(
        """
        INSERT INTO note_tombstones (paper_id, note_id, kind, source_key, snapshot_json, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(paper_id, note_id) DO UPDATE SET
            kind = excluded.kind, source_key = excluded.source_key,
            snapshot_json = excluded.snapshot_json, deleted_at = excluded.deleted_at
        """,
        (paper_id, note_id, kind, source_key or "", json.dumps(snapshot, ensure_ascii=False), _db._iso_now()),
    )


def _insert_note_conflict(
    conn: sqlite3.Connection, *, paper_id: str, note_id: str, kind: str, source_key: str,
    local_state: str, remote_updated_at: str, remote_snapshot: dict[str, Any],
) -> None:
    conn.execute(
        "INSERT INTO note_conflicts (paper_id, note_id, kind, source_key, local_state, remote_updated_at, "
        "remote_snapshot_json, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        (
            paper_id, note_id, kind, source_key or "", local_state, remote_updated_at or "",
            json.dumps(remote_snapshot, ensure_ascii=False), _db._iso_now(),
        ),
    )


def _row_to_conflict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "noteId": row["note_id"],
        "kind": row["kind"],
        "sourceKey": row["source_key"],
        "localState": row["local_state"],
        "remoteUpdatedAt": row["remote_updated_at"],
        "remoteSnapshot": _db._load_json_obj(row["remote_snapshot_json"], {}),
        "createdAt": row["created_at"],
        "resolvedAt": row["resolved_at"],
    }


def _get_note_in_conn(
    conn: sqlite3.Connection, paper_id: str, note_id: str
) -> tuple[str | None, dict[str, Any] | None]:
    row = conn.execute(
        "SELECT * FROM paper_formula_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
    ).fetchone()
    if row is not None:
        return "formula", _db._row_to_formula_note(row)
    row = conn.execute(
        "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
    ).fetchone()
    if row is not None:
        return row["kind"], _db._row_to_paper_note(row)
    return None, None


# ---- formula notes (existing feature, now with sourceKey / revision / tombstone) ----


def _apply_formula_note_update(
    conn: sqlite3.Connection, existing: sqlite3.Row, payload: dict[str, Any], *, reason: str = "overwrite"
) -> dict[str, Any]:
    old = _db._row_to_formula_note(existing)
    anchor = payload.get("anchor") if isinstance(payload.get("anchor"), dict) else old["anchor"]
    symbols = payload.get("symbols") if isinstance(payload.get("symbols"), list) else old["symbols"]
    new_source_key = str(payload.get("sourceKey") or "").strip() or old["sourceKey"]
    new_page = int(payload.get("pageNum") or old["pageNum"] or 1)
    new_latex = str(payload.get("latex")) if payload.get("latex") is not None else old["latex"]
    new_expl = str(payload.get("explanation")) if payload.get("explanation") is not None else old["explanation"]
    new_model = str(payload.get("modelUsed")) if payload.get("modelUsed") is not None else old["modelUsed"]
    new_image = payload.get("imageDataUrl") if payload.get("imageDataUrl") is not None else existing["image_data_url"]
    if (
        new_page == old["pageNum"]
        and new_latex == old["latex"]
        and new_expl == old["explanation"]
        and new_model == old["modelUsed"]
        and new_image == existing["image_data_url"]
        and new_source_key == old["sourceKey"]
        and anchor == old["anchor"]
        and symbols == old["symbols"]
    ):
        return old
    _db._insert_note_revision(
        conn, note_id=existing["id"], paper_id=existing["paper_id"], kind="formula",
        source_key=old["sourceKey"], reason=reason, snapshot=old,
    )
    ts = _db._next_iso(existing["updated_at"] or existing["created_at"])
    conn.execute(
        """
        UPDATE paper_formula_notes SET page_num = ?, image_data_url = ?, latex = ?, explanation = ?,
            model_used = ?, source_key = ?, anchor_json = ?, symbols_json = ?, updated_at = ?
        WHERE id = ?
        """,
        (
            new_page, new_image, new_latex, new_expl, new_model, new_source_key,
            json.dumps(anchor, ensure_ascii=False), json.dumps(symbols, ensure_ascii=False), ts, existing["id"],
        ),
    )
    row = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (existing["id"],)).fetchone()
    new = _db._row_to_formula_note(row)
    _db._sync_note_fts_in_conn(conn, existing["id"], existing["paper_id"], "formula", _db._formula_note_index_text(new))
    # a fresh write after a deletion supersedes the old tombstone
    conn.execute(
        "DELETE FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (existing["paper_id"], existing["id"])
    )
    return new


def _create_formula_note_in_conn(
    conn: sqlite3.Connection, paper_id: str, payload: dict[str, Any], *, force: bool = False
) -> dict[str, Any]:
    explicit_id = str(payload.get("id") or "").strip() or None
    source_key = str(payload.get("sourceKey") or "").strip()
    existing = None
    if source_key:
        existing = conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? AND source_key = ?", (paper_id, source_key)
        ).fetchone()
    if existing is None and explicit_id:
        existing = conn.execute(
            "SELECT * FROM paper_formula_notes WHERE id = ? AND paper_id = ?", (explicit_id, paper_id)
        ).fetchone()
    if existing is not None:
        if not force:
            raise _db.NoteConflictError("formula", _db._row_to_formula_note(existing))
        return _db._apply_formula_note_update(
            conn, existing, payload, reason=str(payload.get("_revisionReason") or "overwrite")
        )
    note_id = explicit_id or f"fn-{uuid.uuid4().hex[:12]}"
    if conn.execute("SELECT 1 FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone():
        note_id = f"fn-{uuid.uuid4().hex[:12]}"
    if not source_key:
        source_key = f"formula:{note_id}"
    ts = _db._iso_now()
    anchor = payload.get("anchor") if isinstance(payload.get("anchor"), dict) else {}
    symbols = payload.get("symbols") if isinstance(payload.get("symbols"), list) else []
    conn.execute(
        """
        INSERT INTO paper_formula_notes (
            id, paper_id, page_num, image_data_url, latex, explanation, model_used, created_at,
            source_key, anchor_json, symbols_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            note_id, paper_id, int(payload.get("pageNum") or 1), payload.get("imageDataUrl"),
            str(payload.get("latex") or ""), str(payload.get("explanation") or ""),
            str(payload.get("modelUsed") or ""), ts, source_key,
            json.dumps(anchor, ensure_ascii=False), json.dumps(symbols, ensure_ascii=False), ts,
        ),
    )
    row = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone()
    note = _db._row_to_formula_note(row)
    _db._sync_note_fts_in_conn(conn, note_id, paper_id, "formula", _db._formula_note_index_text(note))
    conn.execute("DELETE FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, note_id))
    conn.execute(
        "DELETE FROM note_tombstones WHERE paper_id = ? AND kind = 'formula' AND source_key = ?",
        (paper_id, source_key),
    )
    return note


# ---- term explain / translation notes ----


def _apply_note_update(
    conn: sqlite3.Connection, existing: sqlite3.Row, patch: dict[str, Any], *,
    reason: str = "overwrite", updated_at: str | None = None,
) -> dict[str, Any]:
    old = _db._row_to_paper_note(existing)

    def _get(key: str, current: Any) -> Any:
        return patch[key] if key in patch and patch[key] is not None else current

    new_content = str(_get("content", old["content"]))
    new_label = str(_get("sourceLabel", old["sourceLabel"]))
    new_question = str(_get("question", old["question"]))
    new_model = str(_get("modelUsed", old["modelUsed"]))
    anchor = _get("anchor", old["anchor"])
    anchor = anchor if isinstance(anchor, dict) else old["anchor"]
    symbols = _get("symbols", old["symbols"])
    symbols = symbols if isinstance(symbols, list) else old["symbols"]
    new_source_key = str(_get("sourceKey", old["sourceKey"])).strip() or old["sourceKey"]
    if (
        new_content == old["content"] and new_label == old["sourceLabel"] and new_question == old["question"]
        and new_model == old["modelUsed"] and anchor == old["anchor"] and symbols == old["symbols"]
        and new_source_key == old["sourceKey"]
    ):
        return old
    _db._insert_note_revision(
        conn, note_id=old["id"], paper_id=old["paperId"], kind=old["kind"],
        source_key=old["sourceKey"], reason=reason, snapshot=old,
    )
    ts = updated_at or _db._next_iso(old["updatedAt"])
    conn.execute(
        """
        UPDATE paper_notes SET source_key = ?, source_label = ?, anchor_json = ?, question = ?,
            content = ?, symbols_json = ?, model_used = ?, updated_at = ?
        WHERE id = ? AND paper_id = ?
        """,
        (
            new_source_key, new_label, json.dumps(anchor, ensure_ascii=False), new_question, new_content,
            json.dumps(symbols, ensure_ascii=False), new_model, ts, old["id"], old["paperId"],
        ),
    )
    row = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (old["id"],)).fetchone()
    new = _db._row_to_paper_note(row)
    _db._sync_note_fts_in_conn(
        conn, old["id"], old["paperId"], old["kind"],
        _db._note_index_text(new["sourceLabel"], new["question"], new["content"]),
    )
    conn.execute("DELETE FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (old["paperId"], old["id"]))
    return new


def _create_paper_note_in_conn(
    conn: sqlite3.Connection, paper_id: str, payload: dict[str, Any], *, force: bool = False
) -> dict[str, Any]:
    kind = str(payload.get("kind") or "").strip()
    if kind not in ("term", "translation"):
        raise ValueError("kind 仅支持 term / translation")
    source_key = str(payload.get("sourceKey") or "").strip()
    if not source_key:
        raise ValueError("sourceKey 不能为空")
    note_id = str(payload.get("id") or "").strip() or None
    existing = conn.execute(
        "SELECT * FROM paper_notes WHERE paper_id = ? AND kind = ? AND source_key = ?",
        (paper_id, kind, source_key),
    ).fetchone()
    if existing is None and note_id:
        existing = conn.execute(
            "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
        ).fetchone()
    if existing is not None:
        if not force:
            raise _db.NoteConflictError(kind, _db._row_to_paper_note(existing))
        return _db._apply_note_update(
            conn, existing, payload, reason=str(payload.get("_revisionReason") or "overwrite")
        )
    new_id = note_id or f"note-{uuid.uuid4().hex[:12]}"
    if conn.execute("SELECT 1 FROM paper_notes WHERE id = ?", (new_id,)).fetchone():
        new_id = f"note-{uuid.uuid4().hex[:12]}"
    ts = _db._iso_now()
    conn.execute(
        """
        INSERT INTO paper_notes (id, paper_id, kind, source_key, source_label, anchor_json, question,
                                 content, symbols_json, model_used, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            new_id, paper_id, kind, source_key, str(payload.get("sourceLabel") or ""),
            json.dumps(payload.get("anchor") if isinstance(payload.get("anchor"), dict) else {}, ensure_ascii=False),
            str(payload.get("question") or ""), str(payload.get("content") or ""),
            json.dumps(payload.get("symbols") if isinstance(payload.get("symbols"), list) else [], ensure_ascii=False),
            str(payload.get("modelUsed") or ""), ts, ts,
        ),
    )
    row = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (new_id,)).fetchone()
    note = _db._row_to_paper_note(row)
    _db._sync_note_fts_in_conn(
        conn, new_id, paper_id, kind, _db._note_index_text(note["sourceLabel"], note["question"], note["content"])
    )
    conn.execute("DELETE FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, new_id))
    conn.execute(
        "DELETE FROM note_tombstones WHERE paper_id = ? AND kind = ? AND source_key = ?",
        (paper_id, kind, source_key),
    )
    return note


def list_paper_notes(
    paper_id: str, kind: str | None = None, source_key: str | None = None
) -> list[dict[str, Any]]:
    sql = "SELECT * FROM paper_notes WHERE paper_id = ?"
    args: list[Any] = [paper_id]
    if kind:
        sql += " AND kind = ?"
        args.append(kind)
    if source_key:
        sql += " AND source_key = ?"
        args.append(source_key)
    sql += " ORDER BY created_at ASC, rowid ASC"
    with _db.get_conn() as conn:
        return [_db._row_to_paper_note(r) for r in conn.execute(sql, args).fetchall()]


def get_paper_note(paper_id: str, note_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
        ).fetchone()
        if row is None:
            return None
        note = _db._row_to_paper_note(row)
        note["history"] = _db.list_note_revisions(paper_id, note_id)
        return note


def create_paper_note(paper_id: str, payload: dict[str, Any], *, force: bool = False) -> dict[str, Any]:
    with _db.get_conn() as conn:
        return _db._create_paper_note_in_conn(conn, paper_id, payload, force=force)


def update_paper_note(
    paper_id: str, note_id: str, patch: dict[str, Any], *,
    expected_updated_at: str | None = None, force: bool = False,
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
        ).fetchone()
        if row is None:
            return None
        if expected_updated_at and row["updated_at"] != expected_updated_at and not force:
            raise _db.NoteConflictError(row["kind"], _db._row_to_paper_note(row), "笔记已被更新，请刷新后再试")
        return _db._apply_note_update(conn, row, patch)


def _delete_note_in_conn(
    conn: sqlite3.Connection, paper_id: str, note_id: str, *, reason: str = "delete"
) -> bool:
    kind, note = _db._get_note_in_conn(conn, paper_id, note_id)
    if note is None or kind is None:
        return False
    source_key = str(note.get("sourceKey") or "")
    if kind == "formula":
        conn.execute("DELETE FROM paper_formula_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id))
    else:
        conn.execute("DELETE FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id))
    _db._insert_note_revision(
        conn, note_id=note_id, paper_id=paper_id, kind=kind, source_key=source_key, reason=reason, snapshot=note
    )
    _db._upsert_note_tombstone(
        conn, paper_id=paper_id, note_id=note_id, kind=kind, source_key=source_key, snapshot=note
    )
    _db._delete_note_fts_in_conn(conn, note_id)
    return True


def delete_paper_note(paper_id: str, note_id: str) -> bool:
    with _db.get_conn() as conn:
        kind, note = _db._get_note_in_conn(conn, paper_id, note_id)
        if note is None or kind == "formula":
            return False
        return _db._delete_note_in_conn(conn, paper_id, note_id)


def _restore_note_in_conn(conn: sqlite3.Connection, paper_id: str, note_id: str) -> dict[str, Any] | None:
    t = conn.execute(
        "SELECT * FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, note_id)
    ).fetchone()
    if t is None:
        return None
    kind = t["kind"]
    snap = _db._load_json_obj(t["snapshot_json"], {})
    ts = _db._iso_now()
    if kind == "formula":
        existing = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone()
        if existing is not None:
            note = _db._row_to_formula_note(existing)
        else:
            clash = conn.execute(
                "SELECT * FROM paper_formula_notes WHERE paper_id = ? AND source_key = ?",
                (paper_id, t["source_key"]),
            ).fetchone()
            if clash is not None:
                raise _db.NoteConflictError("formula", _db._row_to_formula_note(clash), "已有同来源的公式笔记，无法回退该版本")
            conn.execute(
                """
                INSERT INTO paper_formula_notes (id, paper_id, page_num, image_data_url, latex, explanation,
                    model_used, created_at, source_key, anchor_json, symbols_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    note_id, paper_id, int(snap.get("pageNum") or 1), snap.get("imageDataUrl"),
                    str(snap.get("latex") or ""), str(snap.get("explanation") or ""),
                    str(snap.get("modelUsed") or ""), str(snap.get("createdAt") or ts), t["source_key"],
                    json.dumps(snap.get("anchor") if isinstance(snap.get("anchor"), dict) else {}, ensure_ascii=False),
                    json.dumps(snap.get("symbols") if isinstance(snap.get("symbols"), list) else [], ensure_ascii=False),
                    ts,
                ),
            )
            row = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone()
            note = _db._row_to_formula_note(row)
            _db._sync_note_fts_in_conn(conn, note_id, paper_id, "formula", _db._formula_note_index_text(note))
    else:
        existing = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (note_id,)).fetchone()
        if existing is not None:
            note = _db._row_to_paper_note(existing)
        else:
            clash = conn.execute(
                "SELECT * FROM paper_notes WHERE paper_id = ? AND kind = ? AND source_key = ?",
                (paper_id, kind, t["source_key"]),
            ).fetchone()
            if clash is not None:
                raise _db.NoteConflictError(kind, _db._row_to_paper_note(clash), "已有同来源的笔记，无法回退该版本")
            conn.execute(
                """
                INSERT INTO paper_notes (id, paper_id, kind, source_key, source_label, anchor_json, question,
                                         content, symbols_json, model_used, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    note_id, paper_id, kind, t["source_key"], str(snap.get("sourceLabel") or ""),
                    json.dumps(snap.get("anchor") if isinstance(snap.get("anchor"), dict) else {}, ensure_ascii=False),
                    str(snap.get("question") or ""), str(snap.get("content") or ""),
                    json.dumps(snap.get("symbols") if isinstance(snap.get("symbols"), list) else [], ensure_ascii=False),
                    str(snap.get("modelUsed") or ""), str(snap.get("createdAt") or ts), ts,
                ),
            )
            row = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (note_id,)).fetchone()
            note = _db._row_to_paper_note(row)
            _db._sync_note_fts_in_conn(
                conn, note_id, paper_id, kind,
                _db._note_index_text(note["sourceLabel"], note["question"], note["content"]),
            )
    conn.execute("DELETE FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, note_id))
    _db._insert_note_revision(
        conn, note_id=note_id, paper_id=paper_id, kind=kind, source_key=t["source_key"], reason="restore", snapshot=snap
    )
    return note


def restore_note(paper_id: str, note_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        return _db._restore_note_in_conn(conn, paper_id, note_id)


def list_note_revisions(
    paper_id: str, note_id: str | None = None, limit: int = 100
) -> list[dict[str, Any]]:
    sql = "SELECT * FROM paper_note_revisions WHERE paper_id = ?"
    args: list[Any] = [paper_id]
    if note_id:
        sql += " AND note_id = ?"
        args.append(note_id)
    sql += " ORDER BY id DESC LIMIT ?"
    args.append(max(1, min(int(limit or 100), 500)))
    out: list[dict[str, Any]] = []
    with _db.get_conn() as conn:
        for r in conn.execute(sql, args).fetchall():
            snap = _db._load_json_obj(r["snapshot_json"], {})
            if isinstance(snap, dict):
                snap.pop("imageDataUrl", None)
            out.append(
                {
                    "id": r["id"], "noteId": r["note_id"], "kind": r["kind"], "sourceKey": r["source_key"],
                    "reason": r["reason"], "snapshot": snap, "createdAt": r["created_at"],
                }
            )
    return out


def list_note_tombstones(paper_id: str) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM note_tombstones WHERE paper_id = ? ORDER BY deleted_at DESC", (paper_id,)
        ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        snap = _db._load_json_obj(r["snapshot_json"], {})
        if isinstance(snap, dict):
            snap.pop("imageDataUrl", None)
        out.append(
            {
                "noteId": r["note_id"], "paperId": r["paper_id"], "kind": r["kind"],
                "sourceKey": r["source_key"], "deletedAt": r["deleted_at"], "snapshot": snap,
            }
        )
    return out


def list_note_conflicts(paper_id: str, *, include_resolved: bool = False) -> list[dict[str, Any]]:
    sql = "SELECT * FROM note_conflicts WHERE paper_id = ?"
    if not include_resolved:
        sql += " AND resolved_at IS NULL"
    sql += " ORDER BY id ASC"
    with _db.get_conn() as conn:
        return [_db._row_to_conflict(r) for r in conn.execute(sql, (paper_id,)).fetchall()]


def resolve_note_conflict(paper_id: str, conflict_id: int, resolution: str = "keep_local") -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM note_conflicts WHERE id = ? AND paper_id = ?", (conflict_id, paper_id)
        ).fetchone()
        if row is None:
            return None
        if row["resolved_at"]:
            return _db._row_to_conflict(row)
        if resolution == "accept_remote":
            kind = row["kind"]
            remote = _db._load_json_obj(row["remote_snapshot_json"], {})
            note_id = row["note_id"]
            if row["local_state"] == "deleted":
                restored = _db._restore_note_in_conn(conn, paper_id, note_id)
                if restored is None:
                    if kind == "formula":
                        _db._create_formula_note_in_conn(conn, paper_id, {**remote, "id": note_id}, force=True)
                    else:
                        _db._create_paper_note_in_conn(
                            conn, paper_id, {**remote, "id": note_id, "kind": kind}, force=True
                        )
                elif kind == "formula":
                    r2 = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone()
                    _db._apply_formula_note_update(conn, r2, remote, reason="conflict_accept_remote")
                else:
                    r2 = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (note_id,)).fetchone()
                    _db._apply_note_update(conn, r2, remote, reason="conflict_accept_remote")
            else:  # local newer update vs. remote deletion -> accept the remote deletion
                _db._delete_note_in_conn(conn, paper_id, note_id, reason="conflict_accept_remote_delete")
        conn.execute("UPDATE note_conflicts SET resolved_at = ? WHERE id = ?", (_db._iso_now(), conflict_id))
        updated = conn.execute("SELECT * FROM note_conflicts WHERE id = ?", (conflict_id,)).fetchone()
        return _db._row_to_conflict(updated)


def sync_paper_notes(paper_id: str, items: list[dict[str, Any]], *, force: bool = False) -> dict[str, Any]:
    """Two-way note sync.

    * Pushing the same note again is idempotent (same id / logical sourceKey, no duplicate).
    * A local deletion (tombstone) always wins: a remote alive version never resurrects it;
      the conflict is recorded for the user to resolve via the restore entry point.
    * A remote deletion never beats a newer local update: it is recorded as a conflict too.
    """
    applied: list[str] = []
    conflicts: list[dict[str, Any]] = []
    with _db.get_conn() as conn:
        for raw in items or []:
            if not isinstance(raw, dict):
                continue
            kind = str(raw.get("kind") or "").strip()
            if kind not in ("term", "translation", "formula"):
                continue
            note_id = str(raw.get("id") or "").strip()
            source_key = str(raw.get("sourceKey") or "").strip()
            remote_updated = str(raw.get("updatedAt") or "")
            remote_deleted = bool(raw.get("deleted"))
            snapshot = {k: v for k, v in raw.items() if k != "deleted"}
            if kind != "formula" and not source_key:
                continue
            local_row: sqlite3.Row | None = None
            if kind == "formula":
                if note_id:
                    local_row = conn.execute(
                        "SELECT * FROM paper_formula_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
                    ).fetchone()
                if local_row is None and source_key:
                    local_row = conn.execute(
                        "SELECT * FROM paper_formula_notes WHERE paper_id = ? AND source_key = ?",
                        (paper_id, source_key),
                    ).fetchone()
            else:
                if note_id:
                    local_row = conn.execute(
                        "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
                    ).fetchone()
                if local_row is None:
                    local_row = conn.execute(
                        "SELECT * FROM paper_notes WHERE paper_id = ? AND kind = ? AND source_key = ?",
                        (paper_id, kind, source_key),
                    ).fetchone()
            tomb = None
            if note_id:
                tomb = conn.execute(
                    "SELECT * FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, note_id)
                ).fetchone()
            if tomb is None and source_key:
                tomb = conn.execute(
                    "SELECT * FROM note_tombstones WHERE paper_id = ? AND kind = ? AND source_key = ?",
                    (paper_id, kind, source_key),
                ).fetchone()
            if tomb is not None:
                if remote_deleted:
                    continue
                dup = conn.execute(
                    "SELECT 1 FROM note_conflicts WHERE paper_id = ? AND note_id = ? AND local_state = 'deleted' "
                    "AND resolved_at IS NULL AND remote_updated_at = ?",
                    (paper_id, tomb["note_id"], remote_updated),
                ).fetchone()
                if dup is None:
                    _db._insert_note_conflict(
                        conn, paper_id=paper_id, note_id=tomb["note_id"], kind=kind,
                        source_key=tomb["source_key"], local_state="deleted",
                        remote_updated_at=remote_updated, remote_snapshot=snapshot,
                    )
                conflicts.append(
                    {"noteId": tomb["note_id"], "kind": kind, "reason": "local_deleted",
                     "remoteUpdatedAt": remote_updated}
                )
                continue
            if remote_deleted:
                if local_row is None:
                    continue
                local_updated = local_row["updated_at"] or local_row["created_at"]
                if _db._is_newer(local_updated, remote_updated) and not force:
                    _db._insert_note_conflict(
                        conn, paper_id=paper_id, note_id=local_row["id"], kind=kind, source_key=source_key,
                        local_state="updated", remote_updated_at=remote_updated, remote_snapshot=snapshot,
                    )
                    conflicts.append(
                        {"noteId": local_row["id"], "kind": kind, "reason": "local_newer_than_remote_delete",
                         "remoteUpdatedAt": remote_updated}
                    )
                    continue
                _db._delete_note_in_conn(conn, paper_id, local_row["id"], reason="remote_delete")
                applied.append(f"deleted:{local_row['id']}")
                continue
            if local_row is not None:
                local_updated = local_row["updated_at"] or local_row["created_at"]
                if _db._is_newer(remote_updated, local_updated) or force:
                    if kind == "formula":
                        patch = {**snapshot, "sourceKey": local_row["source_key"]}
                        _db._apply_formula_note_update(conn, local_row, patch, reason="remote_overwrite")
                    else:
                        patch = {**snapshot, "sourceKey": local_row["source_key"]}
                        _db._apply_note_update(
                            conn, local_row, patch, reason="remote_overwrite", updated_at=_db._next_iso(local_updated)
                        )
                    applied.append(f"updated:{local_row['id']}")
            else:
                if kind == "formula":
                    created = _db._create_formula_note_in_conn(
                        conn, paper_id, {**snapshot, "id": note_id or None}, force=False
                    )
                else:
                    created = _db._create_paper_note_in_conn(
                        conn, paper_id, {**snapshot, "id": note_id or None, "kind": kind, "sourceKey": source_key},
                        force=False,
                    )
                applied.append(f"created:{created['id']}")
        notes: list[dict[str, Any]] = [
            _db._row_to_paper_note(r)
            for r in conn.execute(
                "SELECT * FROM paper_notes WHERE paper_id = ? ORDER BY created_at ASC, rowid ASC", (paper_id,)
            ).fetchall()
        ]
        for r in conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? ORDER BY created_at DESC, rowid DESC",
            (paper_id,),
        ).fetchall():
            notes.append(_db._row_to_formula_note(r))
        tombstones = [
            {"noteId": r["note_id"], "kind": r["kind"], "sourceKey": r["source_key"], "deletedAt": r["deleted_at"]}
            for r in conn.execute(
                "SELECT * FROM note_tombstones WHERE paper_id = ? ORDER BY deleted_at DESC", (paper_id,)
            ).fetchall()
        ]
        open_conflicts = [
            _db._row_to_conflict(r)
            for r in conn.execute(
                "SELECT * FROM note_conflicts WHERE paper_id = ? AND resolved_at IS NULL ORDER BY id ASC", (paper_id,)
            ).fetchall()
        ]
        return {
            "applied": applied,
            "conflicts": conflicts,
            "notes": notes,
            "deletedNotes": tombstones,
            "openConflicts": open_conflicts,
        }


# ---- full-text search over notes (feeds the paper search endpoint) ----


def _note_hit_dict(
    conn: sqlite3.Connection, note_id: str, paper_id: str, kind: str, snip: str
) -> dict[str, Any] | None:
    if kind == "formula":
        row = conn.execute(
            "SELECT id, paper_id, latex, explanation, source_key, anchor_json, updated_at, created_at "
            "FROM paper_formula_notes WHERE id = ? AND paper_id = ?",
            (note_id, paper_id),
        ).fetchone()
        if row is None:
            return None
        anchor = _db._load_json_obj(row["anchor_json"], {})
        label = ""
        if isinstance(anchor, dict):
            label = str(anchor.get("quote") or "")[:60]
        if not label:
            label = str(row["latex"] or "")[:40] or "公式"
        try:
            page_num = int(row["page_num"]) if row["page_num"] is not None else None
        except (TypeError, ValueError):
            page_num = None
        return {
            "noteId": note_id, "paperId": paper_id, "kind": "formula", "noteType": "formula",
            "pageNum": page_num if (page_num or 0) >= 1 else None,
            "sourceKey": row["source_key"],
            "sourceLabel": label, "snippet": snip, "updatedAt": row["updated_at"] or row["created_at"],
        }
    row = conn.execute(
        "SELECT id, paper_id, kind, source_key, source_label, anchor_json, updated_at FROM paper_notes "
        "WHERE id = ? AND paper_id = ?",
        (note_id, paper_id),
    ).fetchone()
    if row is None:
        return None
    anchor = _db._load_json_obj(row["anchor_json"], {})
    page_num = None
    if isinstance(anchor, dict):
        try:
            raw_page = anchor.get("pageNum")
            page_num = int(raw_page) if raw_page is not None else None
        except (TypeError, ValueError):
            page_num = None
    note_type = str(row["kind"] or "")
    return {
        "noteId": note_id, "paperId": paper_id, "kind": row["kind"], "noteType": note_type,
        "pageNum": page_num if (page_num or 0) >= 1 else None,
        "sourceKey": row["source_key"], "sourceLabel": row["source_label"], "snippet": snip,
        "updatedAt": row["updated_at"],
    }


def _search_notes_fts_in_conn(conn: sqlite3.Connection, q: str, limit: int = 50) -> list[dict[str, Any]]:
    tokens = [t for t in re.split(r"\s+", q.strip()) if t.strip()]
    if not tokens:
        return []
    try:
        meta = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'"
        ).fetchone()
    except sqlite3.OperationalError:
        return []
    if meta is None:
        return []
    trigram = "trigram" in str(meta["sql"] or "").lower()
    results: list[dict[str, Any]] = []
    seen: set[str] = set()

    def _collect(rows: list[sqlite3.Row]) -> None:
        for r in rows:
            nid = r["note_id"]
            if nid in seen:
                continue
            seen.add(nid)
            snip = str(r["snip"] or "").replace("<<", "").replace(">>", "").strip()
            item = _db._note_hit_dict(conn, nid, r["paper_id"], r["kind"], snip)
            if item is not None:
                results.append(item)

    if trigram and all(len(t) >= 3 for t in tokens):
        expr = " AND ".join('"' + t.replace('"', '""') + '"' for t in tokens)
        try:
            rows = conn.execute(
                """
                SELECT f.note_id AS note_id, f.paper_id AS paper_id, f.kind AS kind,
                       snippet(notes_fts, 3, '<<', '>>', '…', 12) AS snip
                FROM notes_fts f
                JOIN papers p ON p.id = f.paper_id
                WHERE p.deleted_at IS NULL AND notes_fts MATCH ?
                ORDER BY bm25(notes_fts)
                LIMIT ?
                """,
                (expr, limit),
            ).fetchall()
            _collect(rows)
        except sqlite3.OperationalError:
            pass
    if len(results) < limit:
        # LIKE fallback: queries shorter than 3 chars (trigram minimum) & partial CJK tokens
        where: list[str] = []
        args: list[Any] = []
        for t in tokens[:8]:
            esc = t.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            where.append("f.content LIKE ? ESCAPE '\\' COLLATE NOCASE")
            args.append(f"%{esc}%")
        try:
            sql = (
                "SELECT f.note_id AS note_id, f.paper_id AS paper_id, f.kind AS kind, f.content AS content "
                "FROM notes_fts f JOIN papers p ON p.id = f.paper_id "
                f"WHERE p.deleted_at IS NULL AND {' AND '.join(where)} LIMIT ?"
            )
            rows = conn.execute(sql, [*args, limit * 2]).fetchall()
            for r in rows:
                nid = r["note_id"]
                if nid in seen:
                    continue
                content = str(r["content"] or "")
                idx = content.lower().find(tokens[0].lower())
                if idx < 0:
                    idx = 0
                start = max(0, idx - 36)
                end = min(len(content), idx + len(tokens[0]) + 72)
                snip = (
                    ("…" if start > 0 else "")
                    + re.sub(r"\s+", " ", content[start:end]).strip()
                    + ("…" if end < len(content) else "")
                )
                seen.add(nid)
                item = _db._note_hit_dict(conn, nid, r["paper_id"], r["kind"], snip)
                if item is not None:
                    results.append(item)
                if len(results) >= limit:
                    break
        except sqlite3.OperationalError:
            pass
    return results[:limit]


# ---- translation cache (划选翻译) ----
# 规范化规则有任何变化时必须同步提升版本号（它也参与 llm_router 的 context_hash），
# 否则旧译文可能按新哈希误命中。
TRANSLATION_NORM_VERSION = "norm-v2"

# 断行连字符启发式：左侧片段本身是常见独立词/前缀时，认为连字符是真实连字符（well-\nknown → well-known）；
# 已含连字符的复合词（state-of-\nthe-art）同样保留全部连字符；其余按 PDF 跨行断词合并（trans-\nlation → translation）。
_REAL_HYPHEN_PREFIXES = frozenset(
    {
        "self", "well", "non", "cross", "multi", "pre", "post", "anti", "co", "ex", "all", "half",
        "high", "low", "long", "short", "real", "fine", "open", "large", "small", "full", "part",
        "one", "two", "three", "zero", "few", "single", "data", "model", "task", "end", "user",
        "mid", "off", "on", "in", "out", "up", "down", "left", "right", "top", "bottom",
    }
)


def _normalize_translation_source(text: str) -> str:
    """规范化划选原文再查缓存：谨慎合并 PDF 跨行断词、折叠空白、去掉标点两侧多余空格。

    - 合并有把握的断行：``trans-\\nlation`` → ``translation``。
    - 保留真实连字符：``state-of-the-art``、``state-of-\\nthe-art`` 中的连字符全部保留。
    - 不改变数学内容本身。
    """
    s = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    # 软连字符（discretionary hyphen）不是真实连字符：行尾软连字符直接与下一行拼接
    s = s.replace("\u00ad\n", "").replace("\u00ad", "")

    def _join_hyphen(m: re.Match[str]) -> str:
        idx = m.start()  # 指向连字符 '-'
        j = idx - 1
        while j >= 0 and (s[j].isalpha() or s[j] == "-"):
            j -= 1
        token = s[j + 1 : idx].lower()
        if "-" in token or token in _db._REAL_HYPHEN_PREFIXES:
            return "-"  # 真实连字符：只去掉换行
        return ""  # PDF 断词：去掉连字符与换行

    s = re.sub(r"(?<=[A-Za-z])-\n(?=[a-z])", _join_hyphen, s)
    # 数字/大写开头的续行（COVID-\n19、GPT-\n4）：保留连字符只去换行
    s = re.sub(r"-\n(?=[0-9A-Z])", "-", s)
    s = re.sub(r"\s+", " ", s).strip()
    # remove spaces adjacent to CJK / common punctuation (keep spaces between latin words)
    s = re.sub(r"\s*([,.;:!?，。；：！？、）】》」』])\s*", r"\1", s)
    s = re.sub(r"\s*([（【《「『])\s*", r"\1", s)
    return s


def translation_source_hash(normalized_text: str) -> str:
    return hashlib.sha256((normalized_text or "").encode("utf-8")).hexdigest()


def _translation_hash(text: str) -> str:
    return _db.translation_source_hash(_db._normalize_translation_source(text))


def lookup_cached_translation(
    source_text: str,
    target_lang: str = "zh-CN",
    paper_id: str | None = None,
    context_hash: str | None = None,
    model_used: str | None = None,
) -> tuple[str, str] | None:
    """按规范化原文精确查缓存。

    - 没有论文 ID / 上下文标识时直接视为未命中（旧请求不读写缓存）。
    - 先查本篇（同论文同 context_hash）；未命中再跨篇复用，要求全部匹配条件一致且对方论文不在回收站。
    - 跨篇候选取最近更新的一条（updated_at DESC）。返回 (译文, scope)，scope 为 "paper" / "global"。
    """
    if not paper_id or not context_hash:
        return None
    normalized = _db._normalize_translation_source(source_text)
    if not normalized:
        return None
    h = _db.translation_source_hash(normalized)
    sql_base = (
        "SELECT tc.translated_text FROM translation_cache tc "
        "JOIN papers p ON p.id = tc.paper_id "
        "WHERE tc.source_hash = ? AND tc.target_lang = ? AND tc.context_hash = ? "
        "AND tc.normalized_text = ? AND p.deleted_at IS NULL "
    )
    with _db.get_conn() as conn:
        own_sql = sql_base + "AND tc.paper_id = ?"
        own_params: list[Any] = [h, target_lang, context_hash, normalized, paper_id]
        if model_used is not None:
            own_sql += " AND tc.model_used = ?"
            own_params.append(model_used)
        row = conn.execute(own_sql, own_params).fetchone()
        if row is not None:
            return row["translated_text"], "paper"
        cross_sql = sql_base + "AND tc.paper_id != ?"
        cross_params: list[Any] = [h, target_lang, context_hash, normalized, paper_id]
        if model_used is not None:
            cross_sql += " AND tc.model_used = ?"
            cross_params.append(model_used)
        # updated_seq 是写入时分配的单调递增序号：同一毫秒内的多次写入也能确定「谁最后更新」。
        cross_sql += " ORDER BY tc.updated_seq DESC, tc.updated_at DESC, tc.rowid DESC LIMIT 1"
        row = conn.execute(cross_sql, cross_params).fetchone()
        if row is not None:
            return row["translated_text"], "global"
    return None


def get_cached_translation(
    source_text: str,
    model: str | None = None,
    target_lang: str = "zh-CN",
    paper_id: str | None = None,
    context_hash: str | None = None,
) -> str | None:
    """返回译文文本（不关心 scope 的便捷封装）；匹配条件同 lookup_cached_translation。"""
    hit = _db.lookup_cached_translation(
        source_text,
        target_lang=target_lang,
        paper_id=paper_id,
        context_hash=context_hash,
        model_used=model,
    )
    return hit[0] if hit else None


def put_cached_translation(
    source_text: str,
    translated_text: str,
    model: str = "",
    target_lang: str = "zh-CN",
    paper_id: str | None = None,
    *,
    context_hash: str = "",
    model_used: str | None = None,
    normalized_text: str | None = None,
) -> None:
    """写入/更新「本篇」缓存（不触碰其他论文的行）。

    无论文 ID / 无上下文标识 / 论文不在库或已在回收站 / 译文为空时一律不写。
    """
    text = (translated_text or "").strip()
    if not text or not paper_id or not context_hash:
        return
    normalized = normalized_text if normalized_text is not None else _db._normalize_translation_source(source_text)
    if not normalized:
        return
    h = _db.translation_source_hash(normalized)
    now = _db._iso_now()
    with _db.get_conn() as conn:
        prow = conn.execute(
            "SELECT id FROM papers WHERE id = ? AND deleted_at IS NULL", (paper_id,)
        ).fetchone()
        if prow is None:
            return
        # 单调递增的写入序号：不依赖系统时钟精度，保证跨篇候选总能按「最后写入」排序。
        seq_row = conn.execute(
            "SELECT COALESCE(MAX(updated_seq), 0) + 1 AS s FROM translation_cache"
        ).fetchone()
        next_seq = int(seq_row["s"])
        conn.execute(
            """
            INSERT INTO translation_cache (id, paper_id, source_hash, normalized_text, target_lang,
                                           translated_text, model_used, context_hash, created_at, updated_at, updated_seq)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(source_hash, target_lang, context_hash, paper_id) DO UPDATE SET
                normalized_text = excluded.normalized_text,
                translated_text = excluded.translated_text,
                model_used = excluded.model_used,
                updated_at = excluded.updated_at,
                updated_seq = excluded.updated_seq
            """,
            (
                uuid.uuid4().hex, paper_id, h, normalized, target_lang, text,
                model_used if model_used is not None else model, context_hash, now, now, next_seq,
            ),
        )


def translation_cache_stats() -> dict[str, Any]:
    with _db.get_conn() as conn:
        r = conn.execute(
            "SELECT COUNT(*) AS cnt FROM translation_cache tc JOIN papers p ON p.id = tc.paper_id "
            "WHERE p.deleted_at IS NULL"
        ).fetchone()
    return {"count": int(r["cnt"] or 0)}


def clear_translation_cache() -> int:
    """清空全部翻译缓存（只删缓存表，不删除任何翻译笔记）。返回删除的缓存条数。"""
    with _db.get_conn() as conn:
        cur = conn.execute("DELETE FROM translation_cache")
        return cur.rowcount
