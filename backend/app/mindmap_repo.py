from __future__ import annotations

import json
import sqlite3
import uuid
from typing import Any

from . import db

VALID_TEMPLATES = ("logic", "toc", "notes")
_MAX_VERSIONS_PER_MAP = 10

_MINDMAP_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS paper_mindmaps (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    template_id TEXT NOT NULL DEFAULT 'logic',
    title TEXT NOT NULL DEFAULT '',
    tree_json TEXT NOT NULL DEFAULT '{}',
    source_file_hash TEXT NOT NULL DEFAULT '',
    model_used TEXT NOT NULL DEFAULT '',
    gen_status TEXT NOT NULL DEFAULT 'skeleton',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(paper_id, template_id),
    FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pmm_paper ON paper_mindmaps(paper_id);

CREATE TABLE IF NOT EXISTS paper_mindmap_versions (
    id TEXT PRIMARY KEY,
    mindmap_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    tree_json TEXT NOT NULL,
    model_used TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (mindmap_id) REFERENCES paper_mindmaps(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pmmv_map ON paper_mindmap_versions(mindmap_id, created_at DESC);
"""


class MindmapConflictError(Exception):
    def __init__(self, message: str, current_revision: int, current_mindmap: dict[str, Any]):
        super().__init__(message)
        self.current_revision = current_revision
        self.current_mindmap = current_mindmap


def ensure_mindmap_schema_in_conn(conn: sqlite3.Connection) -> None:
    """Idempotent v4 migration for single-paper mind map storage & snapshots."""
    conn.executescript(_MINDMAP_SCHEMA_SQL)
    conn.execute(
        "INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (4, ?)",
        (db._iso_now(),),
    )


def _safe_load_tree(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        tree = raw
    else:
        try:
            parsed = json.loads(raw or "{}")
            tree = parsed if isinstance(parsed, dict) else {}
        except (ValueError, TypeError):
            tree = {}
    root_id = str(tree.get("rootId") or "n_root")
    nodes = tree.get("nodes")
    if not isinstance(nodes, dict):
        nodes = {}
    return {"rootId": root_id, "nodes": nodes}


def _row_to_mindmap(row: sqlite3.Row, paper_file_hash: str = "") -> dict[str, Any]:
    tree = _safe_load_tree(row["tree_json"])
    source_hash = str(row["source_file_hash"] or "")
    stale = bool(paper_file_hash and source_hash and source_hash != paper_file_hash)
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "templateId": row["template_id"],
        "title": row["title"],
        "tree": tree,
        "sourceFileHash": source_hash,
        "stale": stale,
        "modelUsed": row["model_used"],
        "genStatus": row["gen_status"],
        "revision": int(row["revision"] or 1),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _normalize_template_id(template_id: str | None) -> str:
    tid = (template_id or "logic").strip().lower()
    return tid if tid in VALID_TEMPLATES else "logic"


def _prune_versions_in_conn(conn: sqlite3.Connection, mindmap_id: str) -> None:
    conn.execute(
        """
        DELETE FROM paper_mindmap_versions
        WHERE mindmap_id = ?
          AND id NOT IN (
              SELECT id FROM paper_mindmap_versions
              WHERE mindmap_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?
          )
        """,
        (mindmap_id, mindmap_id, _MAX_VERSIONS_PER_MAP),
    )


def _insert_version_in_conn(
    conn: sqlite3.Connection,
    *,
    mindmap_id: str,
    revision: int,
    tree_json: str,
    model_used: str,
    reason: str,
) -> None:
    conn.execute(
        """
        INSERT INTO paper_mindmap_versions (id, mindmap_id, revision, tree_json, model_used, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            f"mmv-{uuid.uuid4().hex[:12]}",
            mindmap_id,
            int(revision or 1),
            tree_json,
            model_used or "",
            reason or "",
            db._iso_now(),
        ),
    )
    _prune_versions_in_conn(conn, mindmap_id)


def get_mindmap(paper_id: str, template_id: str = "logic") -> dict[str, Any] | None:
    tid = _normalize_template_id(template_id)
    with db.get_conn() as conn:
        prow = conn.execute("SELECT file_hash FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not prow:
            return None
        row = conn.execute(
            "SELECT * FROM paper_mindmaps WHERE paper_id = ? AND template_id = ?",
            (paper_id, tid),
        ).fetchone()
        if not row:
            return None
        return _row_to_mindmap(row, str(prow["file_hash"] or ""))


def list_paper_mindmaps(paper_id: str) -> list[dict[str, Any]]:
    with db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM paper_mindmaps WHERE paper_id = ? ORDER BY updated_at DESC",
            (paper_id,),
        ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            tree = _safe_load_tree(r["tree_json"])
            out.append(
                {
                    "id": r["id"],
                    "paperId": r["paper_id"],
                    "templateId": r["template_id"],
                    "title": r["title"],
                    "modelUsed": r["model_used"],
                    "genStatus": r["gen_status"],
                    "revision": int(r["revision"] or 1),
                    "nodeCount": len(tree.get("nodes") or {}),
                    "updatedAt": r["updated_at"],
                }
            )
        return out


def upsert_mindmap(
    paper_id: str,
    template_id: str,
    *,
    title: str,
    tree: dict[str, Any],
    source_file_hash: str = "",
    model_used: str = "",
    gen_status: str = "ready",
    expected_revision: int | None = None,
    snapshot_reason: str | None = None,
) -> dict[str, Any]:
    tid = _normalize_template_id(template_id)
    now_iso = db._iso_now()
    tree_str = json.dumps(tree, ensure_ascii=False)

    with db.get_conn() as conn:
        prow = conn.execute("SELECT id, file_hash FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not prow:
            raise ValueError("论文不存在")
        paper_hash = str(prow["file_hash"] or "")

        existing = conn.execute(
            "SELECT * FROM paper_mindmaps WHERE paper_id = ? AND template_id = ?",
            (paper_id, tid),
        ).fetchone()

        if existing:
            cur_rev = int(existing["revision"] or 1)
            if expected_revision is not None and cur_rev != int(expected_revision):
                raise MindmapConflictError(
                    "导图版本已更新，请先刷新或选择覆盖",
                    current_revision=cur_rev,
                    current_mindmap=_row_to_mindmap(existing, paper_hash),
                )
            if snapshot_reason:
                _insert_version_in_conn(
                    conn,
                    mindmap_id=existing["id"],
                    revision=cur_rev,
                    tree_json=existing["tree_json"],
                    model_used=existing["model_used"],
                    reason=snapshot_reason,
                )
            next_rev = cur_rev + 1
            conn.execute(
                """
                UPDATE paper_mindmaps
                SET title = ?, tree_json = ?, source_file_hash = ?, model_used = ?,
                    gen_status = ?, revision = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    (title or "")[:240],
                    tree_str,
                    source_file_hash or paper_hash,
                    model_used or "",
                    gen_status or "ready",
                    next_rev,
                    now_iso,
                    existing["id"],
                ),
            )
            updated = conn.execute(
                "SELECT * FROM paper_mindmaps WHERE id = ?", (existing["id"],)
            ).fetchone()
            return _row_to_mindmap(updated, paper_hash)

        mid = f"mm-{uuid.uuid4().hex[:12]}"
        conn.execute(
            """
            INSERT INTO paper_mindmaps (
                id, paper_id, template_id, title, tree_json, source_file_hash,
                model_used, gen_status, revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
            """,
            (
                mid,
                paper_id,
                tid,
                (title or "")[:240],
                tree_str,
                source_file_hash or paper_hash,
                model_used or "",
                gen_status or "ready",
                now_iso,
                now_iso,
            ),
        )
        created = conn.execute("SELECT * FROM paper_mindmaps WHERE id = ?", (mid,)).fetchone()
        return _row_to_mindmap(created, paper_hash)


def list_versions(paper_id: str, template_id: str = "logic") -> list[dict[str, Any]]:
    tid = _normalize_template_id(template_id)
    with db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT v.*
            FROM paper_mindmap_versions v
            JOIN paper_mindmaps m ON m.id = v.mindmap_id
            WHERE m.paper_id = ? AND m.template_id = ?
            ORDER BY v.created_at DESC, v.rowid DESC
            LIMIT ?
            """,
            (paper_id, tid, _MAX_VERSIONS_PER_MAP),
        ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            tree = _safe_load_tree(r["tree_json"])
            out.append(
                {
                    "id": r["id"],
                    "mindmapId": r["mindmap_id"],
                    "revision": int(r["revision"] or 1),
                    "modelUsed": r["model_used"],
                    "reason": r["reason"],
                    "nodeCount": len(tree.get("nodes") or {}),
                    "createdAt": r["created_at"],
                }
            )
        return out


def restore_version(paper_id: str, template_id: str, version_id: str) -> dict[str, Any] | None:
    tid = _normalize_template_id(template_id)
    now_iso = db._iso_now()
    with db.get_conn() as conn:
        prow = conn.execute("SELECT file_hash FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not prow:
            return None
        paper_hash = str(prow["file_hash"] or "")

        mrow = conn.execute(
            "SELECT * FROM paper_mindmaps WHERE paper_id = ? AND template_id = ?",
            (paper_id, tid),
        ).fetchone()
        if not mrow:
            return None

        vrow = conn.execute(
            "SELECT * FROM paper_mindmap_versions WHERE id = ? AND mindmap_id = ?",
            (version_id, mrow["id"]),
        ).fetchone()
        if not vrow:
            return None

        cur_rev = int(mrow["revision"] or 1)
        _insert_version_in_conn(
            conn,
            mindmap_id=mrow["id"],
            revision=cur_rev,
            tree_json=mrow["tree_json"],
            model_used=mrow["model_used"],
            reason="pre_restore",
        )
        next_rev = cur_rev + 1
        conn.execute(
            """
            UPDATE paper_mindmaps
            SET tree_json = ?, model_used = ?, gen_status = 'ready', revision = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                vrow["tree_json"],
                vrow["model_used"] or mrow["model_used"],
                next_rev,
                now_iso,
                mrow["id"],
            ),
        )
        restored = conn.execute("SELECT * FROM paper_mindmaps WHERE id = ?", (mrow["id"],)).fetchone()
        return _row_to_mindmap(restored, paper_hash)
