"""Literature comparison matrices persistence."""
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


# ---------- Literature Comparison Matrices ----------

_VALID_CELL_SOURCES = {"empty", "offline", "ai_verified", "ai_unverified", "manual"}


def _sanitize_matrix_columns(raw_cols: list[Any] | None) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    seen_ids: set[str] = set()
    for idx, raw in enumerate(raw_cols or []):
        if not isinstance(raw, dict):
            continue
        cid = str(raw.get("id") or f"col-{idx + 1}").strip()[:48]
        if not cid or cid in seen_ids:
            cid = f"col-{uuid.uuid4().hex[:6]}"
        seen_ids.add(cid)
        label = str(raw.get("label") or "").strip()[:60]
        if not label:
            continue
        key = str(raw.get("key") or cid).strip()[:48]
        prompt = str(raw.get("prompt") or label).strip()[:300]
        out.append({"id": cid, "key": key, "label": label, "prompt": prompt})
        if len(out) >= 24:
            break
    return out


def _sanitize_paper_ids(raw_ids: list[Any] | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in raw_ids or []:
        pid = str(item or "").strip()
        if pid and pid not in seen:
            seen.add(pid)
            out.append(pid)
    return out


def _matrix_cell_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    src = str(row["source"] or "empty")
    if src not in _db._VALID_CELL_SOURCES:
        src = "empty"
    return {
        "matrixId": row["matrix_id"],
        "paperId": row["paper_id"],
        "columnId": row["column_id"],
        "value": str(row["value"] or "—"),
        "pageNum": int(row["page_num"]) if row["page_num"] is not None else None,
        "quote": str(row["quote"] or ""),
        "source": src,
        "verified": bool(row["verified"]),
        "modelUsed": str(row["model_used"] or ""),
        "updatedAt": str(row["updated_at"] or ""),
    }


def list_matrices(collection_id: str | None = None) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        if collection_id:
            rows = conn.execute(
                """
                SELECT m.*,
                       (SELECT COUNT(*) FROM matrix_cells c WHERE c.matrix_id = m.id AND c.source != 'empty' AND c.value != '—') AS filled_count
                FROM literature_matrices m
                WHERE m.collection_id = ?
                ORDER BY m.updated_at DESC, m.rowid DESC
                """,
                (collection_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT m.*,
                       (SELECT COUNT(*) FROM matrix_cells c WHERE c.matrix_id = m.id AND c.source != 'empty' AND c.value != '—') AS filled_count
                FROM literature_matrices m
                ORDER BY m.updated_at DESC, m.rowid DESC
                """
            ).fetchall()

        items: list[dict[str, Any]] = []
        for r in rows:
            try:
                cols = json.loads(r["columns_json"] or "[]")
            except json.JSONDecodeError:
                cols = []
            try:
                pids = json.loads(r["paper_ids_json"] or "[]")
            except json.JSONDecodeError:
                pids = []
            items.append(
                {
                    "id": r["id"],
                    "name": r["name"],
                    "collectionId": r["collection_id"],
                    "presetId": r["preset_id"] or "general",
                    "columnCount": len(cols),
                    "paperCount": len(pids),
                    "filledCellCount": int(r["filled_count"] or 0),
                    "createdAt": r["created_at"],
                    "updatedAt": r["updated_at"],
                }
            )
        return items


def get_matrix(matrix_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM literature_matrices WHERE id = ?", (matrix_id,)
        ).fetchone()
        if not row:
            return None
        try:
            columns = json.loads(row["columns_json"] or "[]")
        except json.JSONDecodeError:
            columns = []
        try:
            raw_pids = json.loads(row["paper_ids_json"] or "[]")
        except json.JSONDecodeError:
            raw_pids = []

        pids = _db._sanitize_paper_ids(raw_pids)
        papers_out: list[dict[str, Any]] = []
        valid_pids: list[str] = []
        if pids:
            placeholders = ",".join("?" for _ in pids)
            prows = conn.execute(
                f"""
                SELECT id, title, short_title, authors_json, year, venue, page_count, file_path, zotero_pdf_key
                FROM papers
                WHERE deleted_at IS NULL AND id IN ({placeholders})
                """,
                tuple(pids),
            ).fetchall()
            pmap = {pr["id"]: pr for pr in prows}
            for pid in pids:
                pr = pmap.get(pid)
                if not pr:
                    continue
                valid_pids.append(pid)
                try:
                    authors = json.loads(pr["authors_json"] or "[]")
                except json.JSONDecodeError:
                    authors = []
                papers_out.append(
                    {
                        "id": pr["id"],
                        "title": pr["title"] or "",
                        "shortTitle": pr["short_title"] or pr["title"] or "",
                        "authors": authors if isinstance(authors, list) else [],
                        "year": int(pr["year"] or 2026),
                        "venue": pr["venue"] or "",
                        "pageCount": max(1, int(pr["page_count"] or 1)),
                        "hasPdf": bool(pr["file_path"] or pr["zotero_pdf_key"]),
                    }
                )

        crows = conn.execute(
            "SELECT * FROM matrix_cells WHERE matrix_id = ?", (matrix_id,)
        ).fetchall()
        cells = [_db._matrix_cell_row_to_dict(cr) for cr in crows]

        return {
            "id": row["id"],
            "name": row["name"],
            "collectionId": row["collection_id"],
            "presetId": row["preset_id"] or "general",
            "columns": columns if isinstance(columns, list) else [],
            "paperIds": valid_pids,
            "papers": papers_out,
            "cells": cells,
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }


def create_matrix(
    *,
    name: str,
    collection_id: str | None = None,
    preset_id: str = "general",
    columns: list[dict[str, Any]] | None = None,
    paper_ids: list[str] | None = None,
) -> dict[str, Any]:
    mid = f"mat-{uuid.uuid4().hex[:10]}"
    clean_name = name.strip()[:120] or "新建文献对比矩阵"
    clean_col = (
        None
        if (not collection_id or collection_id in ("col-all", "col-trash"))
        else collection_id
    )
    clean_cols = _db._sanitize_matrix_columns(columns)
    clean_pids = _db._sanitize_paper_ids(paper_ids)
    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO literature_matrices
                (id, name, collection_id, preset_id, columns_json, paper_ids_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                mid,
                clean_name,
                clean_col,
                (preset_id or "general").strip()[:40],
                json.dumps(clean_cols, ensure_ascii=False),
                json.dumps(clean_pids, ensure_ascii=False),
                now_t,
                now_t,
            ),
        )
    created = _db.get_matrix(mid)
    assert created is not None
    return created


def update_matrix(
    matrix_id: str,
    *,
    name: str | None = None,
    preset_id: str | None = None,
    columns: list[dict[str, Any]] | None = None,
    paper_ids: list[str] | None = None,
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM literature_matrices WHERE id = ?", (matrix_id,)
        ).fetchone()
        if not row:
            return None

        next_name = (name.strip()[:120] or row["name"]) if name is not None else row["name"]
        next_preset = (preset_id.strip()[:40] or "general") if preset_id is not None else row["preset_id"]
        next_cols_json = row["columns_json"]
        if columns is not None:
            clean_cols = _db._sanitize_matrix_columns(columns)
            next_cols_json = json.dumps(clean_cols, ensure_ascii=False)
            keep_cids = {c["id"] for c in clean_cols}
            existing_cids = [
                str(r["column_id"])
                for r in conn.execute(
                    "SELECT DISTINCT column_id FROM matrix_cells WHERE matrix_id = ?",
                    (matrix_id,),
                ).fetchall()
            ]
            drop_cids = [cid for cid in existing_cids if cid not in keep_cids]
            if drop_cids:
                ph = ",".join("?" for _ in drop_cids)
                conn.execute(
                    f"DELETE FROM matrix_cells WHERE matrix_id = ? AND column_id IN ({ph})",
                    (matrix_id, *drop_cids),
                )

        next_pids_json = row["paper_ids_json"]
        if paper_ids is not None:
            clean_pids = _db._sanitize_paper_ids(paper_ids)
            next_pids_json = json.dumps(clean_pids, ensure_ascii=False)

        now_t = _db._now_ts()
        conn.execute(
            """
            UPDATE literature_matrices
            SET name = ?, preset_id = ?, columns_json = ?, paper_ids_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (next_name, next_preset, next_cols_json, next_pids_json, now_t, matrix_id),
        )
    return _db.get_matrix(matrix_id)


def delete_matrix(matrix_id: str) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute("DELETE FROM literature_matrices WHERE id = ?", (matrix_id,))
        return cur.rowcount > 0


def get_matrix_cells_map(matrix_id: str) -> dict[tuple[str, str], dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM matrix_cells WHERE matrix_id = ?", (matrix_id,)
        ).fetchall()
        return {(str(r["paper_id"]), str(r["column_id"])): _db._matrix_cell_row_to_dict(r) for r in rows}


def upsert_matrix_cell(
    matrix_id: str,
    paper_id: str,
    column_id: str,
    *,
    value: str,
    page_num: int | None = None,
    quote: str = "",
    source: str = "manual",
    verified: bool = True,
    model_used: str = "",
) -> dict[str, Any]:
    clean_val = (value or "").strip()[:1000] or "—"
    clean_quote = (quote or "").strip()[:800]
    clean_src = source if source in _db._VALID_CELL_SOURCES else "manual"
    if clean_val == "—":
        clean_src = "empty"
        clean_page = None
        clean_quote = ""
        clean_verified = 0
    else:
        clean_page = max(1, int(page_num)) if page_num is not None else None
        clean_verified = 1 if verified else 0

    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO matrix_cells
                (matrix_id, paper_id, column_id, value, page_num, quote, source, verified, model_used, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(matrix_id, paper_id, column_id) DO UPDATE SET
                value = excluded.value,
                page_num = excluded.page_num,
                quote = excluded.quote,
                source = excluded.source,
                verified = excluded.verified,
                model_used = excluded.model_used,
                updated_at = excluded.updated_at
            """,
            (
                matrix_id,
                paper_id,
                column_id,
                clean_val,
                clean_page,
                clean_quote,
                clean_src,
                clean_verified,
                (model_used or "")[:80],
                now_t,
            ),
        )
        conn.execute(
            "UPDATE literature_matrices SET updated_at = ? WHERE id = ?",
            (now_t, matrix_id),
        )
        row = conn.execute(
            """
            SELECT * FROM matrix_cells
            WHERE matrix_id = ? AND paper_id = ? AND column_id = ?
            """,
            (matrix_id, paper_id, column_id),
        ).fetchone()
        return _db._matrix_cell_row_to_dict(row)


