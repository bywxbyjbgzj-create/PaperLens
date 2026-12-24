"""PDF highlights/annotations, author symbol notations, and index queries."""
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


# ---------- Paper Annotations (Read-Only Highlight & Notes) ----------

_VALID_ANNOTATION_COLORS = {"amber", "sage", "rose", "none"}


def _clamp_rects(raw_rects: list[Any] | None) -> list[list[float]]:
    out: list[list[float]] = []
    if not raw_rects:
        return out
    for r in raw_rects[:80]:
        if not isinstance(r, (list, tuple)) or len(r) != 4:
            continue
        try:
            x0, y0, x1, y1 = (float(r[0]), float(r[1]), float(r[2]), float(r[3]))
        except (TypeError, ValueError):
            continue
        x0 = max(0.0, min(1.0, x0))
        y0 = max(0.0, min(1.0, y0))
        x1 = max(0.0, min(1.0, x1))
        y1 = max(0.0, min(1.0, y1))
        if x1 - x0 <= 0.001 or y1 - y0 <= 0.001:
            continue
        out.append([round(x0, 5), round(y0, 5), round(x1, 5), round(y1, 5)])
    return out


def _annotation_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    try:
        rects = json.loads(row["rects_json"] or "[]")
    except json.JSONDecodeError:
        rects = []
    anchor_rects = rects
    if row["highlight_rects_json"]:
        try:
            rects = json.loads(row["highlight_rects_json"])
        except json.JSONDecodeError:
            rects = anchor_rects
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "pageNum": int(row["page_num"] or 1),
        **({"anchorRects": anchor_rects} if rects is not anchor_rects else {}),
        "color": row["color"] if row["color"] in _db._VALID_ANNOTATION_COLORS else "amber",
        "quote": row["quote"] or "",
        "note": row["note"] or "",
        "rects": rects if isinstance(rects, list) else [],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def list_paper_annotations(paper_id: str) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM paper_annotations
            WHERE paper_id = ?
            ORDER BY page_num ASC, created_at ASC, rowid ASC
            """,
            (paper_id,),
        ).fetchall()
        return [_db._annotation_row_to_dict(r) for r in rows]


def _same_annotation_span(ann: dict[str, Any], quote: str, rects: list[list[float]]) -> bool:
    old = ann.get("anchorRects", ann["rects"])
    if not old or not rects:
        return False
    if len(old) == len(rects) and all(
        len(a) == 4 and all(abs(x - y) <= 0.001 for x, y in zip(a, b))
        for a, b in zip(old, rects)
    ):
        return True
    # Different zoom / font metrics may change glyph boundaries. Require the
    # same quote and both endpoints, never match by text alone.
    return bool("anchorRects" not in ann and quote and re.sub(r"\s+", "", quote) == re.sub(r"\s+", "", ann["quote"])
                and abs(old[0][0] - rects[0][0]) <= 0.006
                and abs(old[0][1] - rects[0][1]) <= 0.003
                and abs(old[-1][2] - rects[-1][2]) <= 0.006
                and abs(old[-1][3] - rects[-1][3]) <= 0.003)


def _subtract_highlight(rects: list[list[float]], cuts: list[list[float]]) -> list[list[float]]:
    """Subtract horizontal intervals on the same text line, allowing for zoom rounding."""
    result = []
    for left, top, right, bottom in rects:
        spans = [(left, right)]
        for x0, y0, x1, y1 in cuts:
            overlap = min(bottom, y1) - max(top, y0)
            if overlap < 0.5 * min(bottom - top, y1 - y0) or x1 <= left or x0 >= right:
                continue
            remaining = []
            for start, end in spans:
                if x1 <= start or x0 >= end:
                    remaining.append((start, end))
                    continue
                if x0 - start > 0.001:
                    remaining.append((start, x0))
                if end - x1 > 0.001:
                    remaining.append((x1, end))
            spans = remaining
        result.extend([start, top, end, bottom] for start, end in spans)
    return result


def create_paper_annotation(
    paper_id: str,
    *,
    page_num: int,
    color: str = "amber",
    quote: str = "",
    note: str = "",
    rects: list[Any] | None = None,
) -> dict[str, Any]:
    aid = f"ann-{uuid.uuid4().hex[:12]}"
    clean_color = color if color in _db._VALID_ANNOTATION_COLORS else "amber"
    clean_rects = _db._clamp_rects(rects)
    now_t = _db._now_ts()
    page_num = max(1, int(page_num or 1))
    quote = (quote or "").strip()[:4000]
    note = (note or "").strip()[:4000]
    with _db.get_conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT * FROM paper_annotations WHERE paper_id = ? AND page_num = ? ORDER BY rowid DESC",
            (paper_id, page_num),
        )
        matches = []
        for ann in map(_db._annotation_row_to_dict, rows):
            if _db._same_annotation_span(ann, quote, clean_rects):
                matches.append(ann)
                continue
            if ann["color"] == "none" or not clean_rects:
                continue
            visible = _db._subtract_highlight(ann["rects"], clean_rects)
            if visible == ann["rects"]:
                continue
            if visible:
                conn.execute(
                    "UPDATE paper_annotations SET highlight_rects_json=?, updated_at=? WHERE id=?",
                    (json.dumps(visible), now_t, ann["id"]),
                )
            elif ann["note"]:
                conn.execute(
                    "UPDATE paper_annotations SET color='none', highlight_rects_json=NULL, updated_at=? WHERE id=?",
                    (now_t, ann["id"]),
                )
            else:
                conn.execute("DELETE FROM paper_annotations WHERE id=?", (ann["id"],))
        # Only one layer owns the color. Keep distinct written comments, even
        # for legacy documents with several annotations at the same location.
        owner = next((a for a in matches if a["note"] and (not note or a["note"] == note)), None)
        owner = owner or next((a for a in matches if not a["note"]), None)
        for ann in matches:
            if ann is owner and clean_color != "none":
                continue
            if ann["note"]:
                conn.execute(
                    "UPDATE paper_annotations SET color='none', highlight_rects_json=NULL, updated_at=? WHERE id=?",
                    (now_t, ann["id"]),
                )
            else:
                conn.execute("DELETE FROM paper_annotations WHERE id = ?", (ann["id"],))
        if clean_color == "none":
            return {"cleared": True}
        if owner:
            conn.execute(
                "UPDATE paper_annotations SET color=?, note=?, rects_json=?, highlight_rects_json=NULL, updated_at=? WHERE id=?",
                (clean_color, note or owner["note"], json.dumps(clean_rects), now_t, owner["id"]),
            )
            row = conn.execute("SELECT * FROM paper_annotations WHERE id=?", (owner["id"],)).fetchone()
            return _db._annotation_row_to_dict(row)
        conn.execute(
            """
            INSERT INTO paper_annotations
                (id, paper_id, page_num, color, quote, note, rects_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                aid,
                paper_id,
                max(1, int(page_num or 1)),
                clean_color,
                (quote or "").strip()[:4000],
                (note or "").strip()[:4000],
                json.dumps(clean_rects),
                now_t,
                now_t,
            ),
        )
        row = conn.execute("SELECT * FROM paper_annotations WHERE id = ?", (aid,)).fetchone()
        return _db._annotation_row_to_dict(row)


def update_paper_annotation(
    paper_id: str,
    ann_id: str,
    *,
    color: str | None = None,
    note: str | None = None,
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_annotations WHERE id = ? AND paper_id = ?",
            (ann_id, paper_id),
        ).fetchone()
        if not row:
            return None
        next_color = color if (color is not None and color in _db._VALID_ANNOTATION_COLORS) else row["color"]
        next_note = (note or "").strip()[:4000] if note is not None else row["note"]
        now_t = _db._now_ts()
        conn.execute(
            """
            UPDATE paper_annotations SET color = ?, note = ?, updated_at = ?
            WHERE id = ? AND paper_id = ?
            """,
            (next_color, next_note, now_t, ann_id, paper_id),
        )
        updated = conn.execute(
            "SELECT * FROM paper_annotations WHERE id = ?", (ann_id,)
        ).fetchone()
        return _db._annotation_row_to_dict(updated)


def delete_paper_annotation(paper_id: str, ann_id: str) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM paper_annotations WHERE id = ? AND paper_id = ?",
            (ann_id, paper_id),
        )
        return cur.rowcount > 0


# ---------- Paper Notations (Deterministic Author Definition Extraction) ----------


def _notation_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "symbol": row["symbol"],
        "definition": row["definition"],
        "pageNum": int(row["page_num"] or 1),
        "sourceSentence": row["source_sentence"] or "",
        "isManual": bool(row["is_manual"]),
        "createdAt": row["created_at"],
    }


def is_paper_notations_extracted(paper_id: str) -> bool:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT notations_extracted FROM papers WHERE id = ?", (paper_id,)
        ).fetchone()
        return bool(row and row["notations_extracted"])


def list_paper_notations(paper_id: str) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM paper_notations
            WHERE paper_id = ?
            ORDER BY page_num ASC, is_manual DESC, created_at ASC, rowid ASC
            """,
            (paper_id,),
        ).fetchall()
        return [_db._notation_row_to_dict(r) for r in rows]


def replace_auto_notations(paper_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        conn.execute(
            "DELETE FROM paper_notations WHERE paper_id = ? AND is_manual = 0",
            (paper_id,),
        )
        manual_symbols = {
            r["symbol"]
            for r in conn.execute(
                "SELECT symbol FROM paper_notations WHERE paper_id = ? AND is_manual = 1",
                (paper_id,),
            ).fetchall()
        }
        seen_symbols = set(manual_symbols)
        for item in items:
            sym = str(item.get("symbol") or "").strip()[:60]
            defn = str(item.get("definition") or "").strip()[:300]
            if not sym or not defn or sym in seen_symbols:
                continue
            seen_symbols.add(sym)
            nid = f"not-{uuid.uuid4().hex[:12]}"
            conn.execute(
                """
                INSERT INTO paper_notations
                    (id, paper_id, symbol, definition, page_num, source_sentence, is_manual, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?)
                """,
                (
                    nid,
                    paper_id,
                    sym,
                    defn,
                    max(1, int(item.get("pageNum") or 1)),
                    str(item.get("sourceSentence") or "").strip()[:320],
                    now_t,
                ),
            )
        conn.execute(
            "UPDATE papers SET notations_extracted = 1 WHERE id = ?",
            (paper_id,),
        )
    return _db.list_paper_notations(paper_id)


def create_paper_notation(
    paper_id: str,
    *,
    symbol: str,
    definition: str,
    page_num: int = 1,
    source_sentence: str = "",
    is_manual: bool = True,
) -> dict[str, Any]:
    sym = symbol.strip()[:60]
    defn = definition.strip()[:300]
    if not sym or not defn:
        raise ValueError("符号与含义均不能为空")
    nid = f"not-{uuid.uuid4().hex[:12]}"
    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO paper_notations
                (id, paper_id, symbol, definition, page_num, source_sentence, is_manual, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                nid,
                paper_id,
                sym,
                defn,
                max(1, int(page_num or 1)),
                (source_sentence or "").strip()[:320],
                1 if is_manual else 0,
                now_t,
            ),
        )
        row = conn.execute("SELECT * FROM paper_notations WHERE id = ?", (nid,)).fetchone()
        return _db._notation_row_to_dict(row)


def update_paper_notation(
    paper_id: str,
    not_id: str,
    *,
    symbol: str | None = None,
    definition: str | None = None,
    page_num: int | None = None,
    source_sentence: str | None = None,
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_notations WHERE id = ? AND paper_id = ?",
            (not_id, paper_id),
        ).fetchone()
        if not row:
            return None
        next_sym = symbol.strip()[:60] if symbol is not None else row["symbol"]
        next_def = definition.strip()[:300] if definition is not None else row["definition"]
        if not next_sym or not next_def:
            raise ValueError("符号与含义均不能为空")
        next_page = max(1, int(page_num)) if page_num is not None else int(row["page_num"] or 1)
        next_sent = (
            source_sentence.strip()[:320]
            if source_sentence is not None
            else row["source_sentence"]
        )
        conn.execute(
            """
            UPDATE paper_notations
            SET symbol = ?, definition = ?, page_num = ?, source_sentence = ?
            WHERE id = ? AND paper_id = ?
            """,
            (next_sym, next_def, next_page, next_sent, not_id, paper_id),
        )
        updated = conn.execute(
            "SELECT * FROM paper_notations WHERE id = ?", (not_id,)
        ).fetchone()
        return _db._notation_row_to_dict(updated)


def delete_paper_notation(paper_id: str, not_id: str) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM paper_notations WHERE id = ? AND paper_id = ?",
            (not_id, paper_id),
        )
        return cur.rowcount > 0


# ---------- Background Indexing & Reference Match Helpers ----------


def list_unindexed_paper_ids(limit: int = 200) -> list[str]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT id FROM papers
            WHERE deleted_at IS NULL
              AND COALESCE(terms_indexed, 1) = 0
              AND file_path IS NOT NULL
              AND file_path != ''
            ORDER BY rowid DESC
            LIMIT ?
            """,
            (max(1, min(1000, int(limit))),),
        ).fetchall()
        return [str(r["id"]) for r in rows]


def list_papers_match_index() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            """
            SELECT id, title, arxiv_id, doi
            FROM papers
            WHERE deleted_at IS NULL
            """
        ).fetchall()
        return [
            {
                "id": r["id"],
                "title": r["title"] or "",
                "arxivId": r["arxiv_id"] or "",
                "doi": r["doi"] or "",
            }
            for r in rows
        ]


