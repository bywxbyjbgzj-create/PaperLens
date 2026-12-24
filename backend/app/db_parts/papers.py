"""Bootstrap payload, collections CRUD, paper CRUD, trash, and batch updates."""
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


# ---------- Queries & Mutations ----------

def get_bootstrap_data(*, terms_mode: str = "full") -> dict[str, Any]:
    mode = "summary" if terms_mode == "summary" else "full"
    with _db.get_conn() as conn:
        cols = [
            _db._row_to_collection(r)
            for r in conn.execute("SELECT * FROM collections ORDER BY sort_order ASC, rowid ASC")
        ]
        if mode == "summary":
            terms: list[dict[str, Any]] = []
            terms_count = int(conn.execute("SELECT COUNT(*) FROM terms").fetchone()[0])
        else:
            terms = _db._list_terms_in_conn(conn)
            terms_count = len(terms)
        catalog_state = term_store.get_catalog_state_in_conn(conn)
        providers = [
            _db._row_to_provider(r, include_secret=False)
            for r in conn.execute("SELECT * FROM model_providers ORDER BY rowid")
        ]
        routes = [_db._row_to_route(r) for r in conn.execute("SELECT * FROM task_routes ORDER BY rowid")]
        filters = [
            _db._row_to_saved_filter(r)
            for r in conn.execute("SELECT * FROM saved_filters ORDER BY rowid DESC")
        ]

        summary_rows = {
            r["paper_id"]: r for r in conn.execute("SELECT * FROM paper_summaries")
        }
        notes_by_paper: dict[str, list[dict[str, Any]]] = {}
        for nr in conn.execute("SELECT * FROM paper_formula_notes ORDER BY created_at DESC, rowid DESC"):
            note = _db._row_to_formula_note(nr, include_image=False)
            notes_by_paper.setdefault(note["paperId"], []).append(note)

        col_map = _db._load_collection_map_in_conn(conn)
        bm_counts = {
            r["paper_id"]: int(r["cnt"])
            for r in conn.execute(
                "SELECT paper_id, COUNT(*) AS cnt FROM paper_page_bookmarks GROUP BY paper_id"
            ).fetchall()
        }

        papers = [
            _db._row_to_paper(
                r,
                summary_rows.get(r["id"]),
                notes_by_paper.get(r["id"], []),
                collection_ids=col_map.get(r["id"], []),
                lightweight=True,
                page_bookmark_count=bm_counts.get(r["id"], 0),
            )
            for r in conn.execute(
                "SELECT * FROM papers WHERE deleted_at IS NULL ORDER BY COALESCE(is_pinned, 0) DESC, added_at DESC, rowid DESC"
            )
        ]

        trash_papers = [
            _db._row_to_paper(
                r,
                summary_rows.get(r["id"]),
                notes_by_paper.get(r["id"], []),
                collection_ids=col_map.get(r["id"], []),
                lightweight=True,
                page_bookmark_count=bm_counts.get(r["id"], 0),
            )
            for r in conn.execute(
                "SELECT * FROM papers WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, rowid DESC"
            )
        ]

    return {
        "collections": cols,
        "papers": papers,
        "trashPapers": trash_papers,
        "trashCount": len(trash_papers),
        "terms": terms,
        "termsMode": mode,
        "termsCount": terms_count,
        "termsRevision": catalog_state["termsRevision"],
        "scopeRevision": catalog_state["scopeRevision"],
        "catalogGeneration": catalog_state["catalogGeneration"],
        "matcherRevision": catalog_state["matcherRevision"],
        "termPacks": _db.list_term_packs(),
        "providers": providers,
        "taskRoutes": routes,
        "savedFilters": filters,
    }


def search_papers_fts(query: str, limit: int = 80) -> list[dict[str, Any]]:
    q = query.strip()
    if not q:
        return []
    tokens = [t.replace('"', "") for t in re.split(r"\s+", q) if t.strip()]
    fts_expr = " AND ".join(f'"{t}"' for t in tokens) if tokens else ""

    with _db.get_conn() as conn:
        hits: list[dict[str, Any]] = []
        seen: set[str] = set()
        if fts_expr:
            try:
                rows = conn.execute(
                    """
                    SELECT
                        f.paper_id,
                        snippet(papers_fts, -1, '<<', '>>', '…', 14) AS snip
                    FROM papers_fts f
                    JOIN papers p ON f.paper_id = p.id
                    WHERE p.deleted_at IS NULL AND papers_fts MATCH ?
                    ORDER BY bm25(papers_fts, 10.0, 5.0, 4.0, 4.0, 1.0)
                    LIMIT ?
                    """,
                    (fts_expr, limit),
                ).fetchall()
                for r in rows:
                    pid = r["paper_id"]
                    seen.add(pid)
                    snip = str(r["snip"] or "").replace("<<", "").replace(">>", "").strip()
                    hits.append({"paperId": pid, "snippet": snip})
            except sqlite3.OperationalError:
                pass

        # Substring LIKE fallback (handles partial CJK or punctuation tokens cleanly)
        if len(hits) < limit:
            like_pat = f"%{q}%"
            rows = conn.execute(
                """
                SELECT f.paper_id, f.title, f.abstract_text, f.summary_text, f.full_text
                FROM papers_fts f
                JOIN papers p ON f.paper_id = p.id
                WHERE p.deleted_at IS NULL
                  AND (
                    f.title LIKE ? COLLATE NOCASE
                    OR f.authors LIKE ? COLLATE NOCASE
                    OR f.abstract_text LIKE ? COLLATE NOCASE
                    OR f.summary_text LIKE ? COLLATE NOCASE
                    OR f.full_text LIKE ? COLLATE NOCASE
                  )
                LIMIT ?
                """,
                (like_pat, like_pat, like_pat, like_pat, like_pat, limit),
            ).fetchall()
            ql = q.lower()
            for r in rows:
                pid = r["paper_id"]
                if pid in seen:
                    continue
                seen.add(pid)
                snip = ""
                for field_val in (r["summary_text"], r["abstract_text"], r["full_text"]):
                    txt = str(field_val or "")
                    idx = txt.lower().find(ql)
                    if idx >= 0:
                        start = max(0, idx - 36)
                        end = min(len(txt), idx + len(q) + 72)
                        prefix = "…" if start > 0 else ""
                        suffix = "…" if end < len(txt) else ""
                        snip = prefix + re.sub(r"\s+", " ", txt[start:end]).strip() + suffix
                        break
                hits.append({"paperId": pid, "snippet": snip})
        hits = hits[:limit]

        # Paper learning notes: FTS5 trigram match (short queries fall back to LIKE)
        note_hits = _db._search_notes_fts_in_conn(conn, q, max(limit, 50))
        notes_by_paper: dict[str, list[dict[str, Any]]] = {}
        for nh in note_hits:
            notes_by_paper.setdefault(nh["paperId"], []).append(
                {
                    "noteId": nh["noteId"],
                    "kind": nh["kind"],
                    "noteType": nh.get("noteType") or nh["kind"],
                    "pageNum": nh.get("pageNum"),
                    "sourceKey": nh["sourceKey"],
                    "sourceLabel": nh["sourceLabel"],
                    "snippet": nh["snippet"],
                    "updatedAt": nh["updatedAt"],
                }
            )
        for h in hits:
            matched = notes_by_paper.get(h["paperId"])
            if matched:
                h["matchedNotes"] = matched
        for pid, matched in notes_by_paper.items():
            if pid in seen:
                continue
            seen.add(pid)
            hits.append({"paperId": pid, "snippet": matched[0]["snippet"], "matchedNotes": matched})
        return hits


_UNSET = object()


def list_collections() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [
            _db._row_to_collection(r)
            for r in conn.execute("SELECT * FROM collections ORDER BY sort_order ASC, rowid ASC")
        ]


def create_collection(col_id: str, name: str, parent_id: str | None) -> dict[str, Any]:
    clean_parent = None if (not parent_id or parent_id == "col-all") else parent_id
    with _db.get_conn() as conn:
        if clean_parent:
            exists = conn.execute(
                "SELECT 1 FROM collections WHERE id = ?", (clean_parent,)
            ).fetchone()
            if not exists:
                raise ValueError("父文件夹不存在")
        conn.execute(
            "INSERT INTO collections (id, parent_id, name, source, sort_order, created_at) VALUES (?, ?, ?, 'local', 0, ?)",
            (col_id, clean_parent, name, _db._now_date()),
        )
        row = conn.execute("SELECT * FROM collections WHERE id = ?", (col_id,)).fetchone()
        return _db._row_to_collection(row)


def update_collection(
    col_id: str,
    *,
    name: str | None = None,
    parent_id: Any = _UNSET,
    sort_order: int | None = None,
) -> dict[str, Any] | None:
    if col_id in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash"):
        raise ValueError("系统目录不可修改")
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM collections WHERE id = ?", (col_id,)).fetchone()
        if not row:
            return None

        sets: list[str] = []
        vals: list[Any] = []
        if name is not None:
            clean_name = name.strip()
            if not clean_name:
                raise ValueError("文件夹名称不能为空")
            sets.append("name = ?")
            vals.append(clean_name)

        if parent_id is not _db._UNSET:
            target_pid = None if (parent_id is None or parent_id == "" or parent_id == "col-all") else str(parent_id)
            if target_pid == col_id:
                raise ValueError("不能将文件夹移动到自身下")
            if target_pid is not None:
                p_exists = conn.execute(
                    "SELECT id FROM collections WHERE id = ?", (target_pid,)
                ).fetchone()
                if not p_exists:
                    raise ValueError("目标父文件夹不存在")
                # Walk ancestors of target_pid to prevent cycles
                all_cols = {
                    r["id"]: r["parent_id"]
                    for r in conn.execute("SELECT id, parent_id FROM collections").fetchall()
                }
                curr: str | None = target_pid
                visited: set[str] = set()
                while curr and curr not in visited:
                    if curr == col_id:
                        raise ValueError("不能将文件夹移动到其子文件夹内")
                    visited.add(curr)
                    curr = all_cols.get(curr)
            sets.append("parent_id = ?")
            vals.append(target_pid)

        if sort_order is not None:
            sets.append("sort_order = ?")
            vals.append(int(sort_order))

        if sets:
            vals.append(col_id)
            conn.execute(f"UPDATE collections SET {', '.join(sets)} WHERE id = ?", vals)
        updated = conn.execute("SELECT * FROM collections WHERE id = ?", (col_id,)).fetchone()
        return _db._row_to_collection(updated)


def ensure_collection_path(
    path_parts: list[str], root_parent_id: str | None = None
) -> dict[str, Any]:
    clean_parts = [p.strip() for p in path_parts if p and p.strip()]
    if not clean_parts:
        raise ValueError("目录路径不能为空")
    curr_parent = None if (not root_parent_id or root_parent_id == "col-all") else root_parent_id
    last_col: dict[str, Any] | None = None

    with _db.get_conn() as conn:
        for seg in clean_parts:
            if curr_parent is None:
                existing = conn.execute(
                    "SELECT * FROM collections WHERE parent_id IS NULL AND LOWER(name) = LOWER(?) AND id != 'col-all' LIMIT 1",
                    (seg,),
                ).fetchone()
            else:
                existing = conn.execute(
                    "SELECT * FROM collections WHERE parent_id = ? AND LOWER(name) = LOWER(?) LIMIT 1",
                    (curr_parent, seg),
                ).fetchone()
            if existing:
                last_col = _db._row_to_collection(existing)
                curr_parent = last_col["id"]
            else:
                new_id = f"col-{uuid.uuid4().hex[:10]}"
                conn.execute(
                    "INSERT INTO collections (id, parent_id, name, source, sort_order, created_at) VALUES (?, ?, ?, 'local', 0, ?)",
                    (new_id, curr_parent, seg, _db._now_date()),
                )
                row = conn.execute("SELECT * FROM collections WHERE id = ?", (new_id,)).fetchone()
                last_col = _db._row_to_collection(row)
                curr_parent = new_id
    return last_col  # type: ignore[return-value]


def delete_collection(col_id: str) -> None:
    if col_id in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash"):
        return
    with _db.get_conn() as conn:
        target = conn.execute(
            "SELECT id, parent_id FROM collections WHERE id = ?", (col_id,)
        ).fetchone()
        if not target:
            return
        parent_id = target["parent_id"]

        # Re-parent child collections safely
        conn.execute(
            "UPDATE collections SET parent_id = ? WHERE parent_id = ?",
            (parent_id, col_id),
        )

        # Find affected papers BEFORE removing memberships
        affected_pids = [
            r["paper_id"]
            for r in conn.execute(
                "SELECT paper_id FROM paper_collections WHERE collection_id = ?", (col_id,)
            ).fetchall()
        ]
        conn.execute("DELETE FROM paper_collections WHERE collection_id = ?", (col_id,))

        now_d = _db._now_date()
        for pid in affected_pids:
            remaining = [
                r["collection_id"]
                for r in conn.execute(
                    "SELECT collection_id FROM paper_collections WHERE paper_id = ? ORDER BY added_at ASC, rowid ASC",
                    (pid,),
                ).fetchall()
            ]
            if not remaining and parent_id and parent_id != "col-all":
                conn.execute(
                    "INSERT OR IGNORE INTO paper_collections (paper_id, collection_id, added_at) VALUES (?, ?, ?)",
                    (pid, parent_id, now_d),
                )
                remaining = [parent_id]
            conn.execute(
                "UPDATE papers SET collection_id = ? WHERE id = ?",
                (remaining[0] if remaining else "", pid),
            )

        # Remove col_id from any classification rules
        for rrow in conn.execute("SELECT id, collection_ids_json FROM classification_rules").fetchall():
            cids = json.loads(rrow["collection_ids_json"] or "[]")
            if col_id in cids:
                next_cids = [c for c in cids if c != col_id]
                conn.execute(
                    "UPDATE classification_rules SET collection_ids_json = ? WHERE id = ?",
                    (json.dumps(next_cids, ensure_ascii=False), rrow["id"]),
                )

        conn.execute("DELETE FROM collections WHERE id = ?", (col_id,))


def get_paper(paper_id: str, lightweight: bool = False) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not row:
            return None
        srow = conn.execute("SELECT * FROM paper_summaries WHERE paper_id = ?", (paper_id,)).fetchone()
        frows = conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? ORDER BY created_at DESC, rowid DESC",
            (paper_id,),
        ).fetchall()
        cids = [
            r["collection_id"]
            for r in conn.execute(
                "SELECT collection_id FROM paper_collections WHERE paper_id = ? ORDER BY added_at ASC, rowid ASC",
                (paper_id,),
            ).fetchall()
        ]
        bm_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM paper_page_bookmarks WHERE paper_id = ?",
            (paper_id,),
        ).fetchone()
        bm_cnt = int(bm_row["cnt"]) if bm_row else 0
        return _db._row_to_paper(
            row,
            srow,
            [_db._row_to_formula_note(fr, include_image=not lightweight) for fr in frows],
            collection_ids=cids,
            lightweight=lightweight,
            page_bookmark_count=bm_cnt,
        )


def get_paper_internal(paper_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not row:
            return None
        srow = conn.execute("SELECT * FROM paper_summaries WHERE paper_id = ?", (paper_id,)).fetchone()
        frows = conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? ORDER BY created_at DESC, rowid DESC",
            (paper_id,),
        ).fetchall()
        cids = [
            r["collection_id"]
            for r in conn.execute(
                "SELECT collection_id FROM paper_collections WHERE paper_id = ? ORDER BY added_at ASC, rowid ASC",
                (paper_id,),
            ).fetchall()
        ]
        bm_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM paper_page_bookmarks WHERE paper_id = ?",
            (paper_id,),
        ).fetchone()
        bm_cnt = int(bm_row["cnt"]) if bm_row else 0
        data = _db._row_to_paper(
            row,
            srow,
            [_db._row_to_formula_note(fr, include_image=True) for fr in frows],
            collection_ids=cids,
            lightweight=False,
            page_bookmark_count=bm_cnt,
        )
        raw_fp = row["file_path"]
        if raw_fp and not Path(raw_fp).is_file():
            migrated = _db.PDF_DIR / Path(raw_fp).name
            if migrated.is_file():
                raw_fp = str(migrated)
        data["filePath"] = raw_fp
        data["zoteroPdfKey"] = row["zotero_pdf_key"] if "zotero_pdf_key" in row.keys() else None
        data["fullTextClean"] = row["full_text_clean"]
        data["sections"] = json.loads(row["sections_json"] or "[]")
        return data


def create_paper_record(
    *,
    paper_id: str,
    title: str,
    short_title: str,
    authors: list[str],
    year: int,
    venue: str,
    arxiv_id: str | None,
    doi: str | None,
    bibtex: str,
    collection_id: str = "",
    collection_ids: list[str] | None = None,
    tags: list[str],
    page_count: int,
    file_path: str,
    local_file_name: str,
    file_hash: str,
    full_text_clean: str,
    sections: list[dict[str, Any]],
    key_term_ids: list[str],
    abstract_text: str = "",
    terms_indexed: bool = True,
) -> dict[str, Any]:
    now_d = _db._now_date()
    now_t = _db._now_ts()
    target_cids = list(
        dict.fromkeys(
            c
            for c in (collection_ids if collection_ids is not None else ([collection_id] if collection_id else []))
            if c and c not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash")
        )
    )
    primary_cid = target_cids[0] if target_cids else ""
    init_model_used = (
        "本地 L1 词库已索引 · 待生成 AI 导读"
        if terms_indexed
        else "待按需建立关键词/术语索引 · 待生成 AI 导读"
    )

    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO papers (
                id, title, short_title, authors_json, year, venue, arxiv_id, doi, bibtex,
                collection_id, tags_json, read_status, page_count, last_read_page, added_at,
                file_path, local_file_name, file_hash, full_text_clean, sections_json,
                demo_pages_json, term_contexts_json, source, abstract_text, collection_locked,
                terms_indexed
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reading', ?, 1, ?, ?, ?, ?, ?, ?, NULL, '{}', 'local', ?, 0, ?)
            """,
            (
                paper_id,
                title,
                short_title,
                json.dumps(authors, ensure_ascii=False),
                year,
                venue,
                arxiv_id,
                doi,
                bibtex,
                primary_cid,
                json.dumps(tags, ensure_ascii=False),
                page_count,
                now_d,
                file_path,
                local_file_name,
                file_hash,
                full_text_clean,
                json.dumps(sections, ensure_ascii=False),
                abstract_text,
                1 if terms_indexed else 0,
            ),
        )
        _db._set_paper_collections_in_conn(conn, paper_id, target_cids, lock_zotero=False)
        conn.execute(
            """
            INSERT INTO paper_summaries (
                paper_id, one_liner, problem, method, results, limitations,
                key_term_ids_json, model_used, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                paper_id,
                "正在准备中文导读…（若未自动生成，可点击右上角刷新按钮手动生成）",
                "等待模型提炼本文研究痛点。",
                "等待模型梳理本文核心方法。",
                "等待模型汇总实验结论。",
                "等待模型提取局限性与展望。",
                json.dumps(key_term_ids, ensure_ascii=False),
                init_model_used,
                now_t,
            ),
        )
        _db._sync_paper_fts_in_conn(conn, paper_id)
    return _db.get_paper(paper_id)  # type: ignore[return-value]


def set_paper_collections(
    paper_id: str, collection_ids: list[str], *, lock_zotero: bool = True
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        exists = conn.execute("SELECT 1 FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not exists:
            return None
        _db._set_paper_collections_in_conn(conn, paper_id, collection_ids, lock_zotero=lock_zotero)
    return _db.get_paper(paper_id)


def update_paper(paper_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
    allowed = {
        "readStatus": ("read_status", lambda v: v),
        "lastReadPage": ("last_read_page", lambda v: int(v)),
        "title": ("title", lambda v: v),
        "shortTitle": ("short_title", lambda v: v),
        "venue": ("venue", lambda v: v),
        "year": ("year", lambda v: int(v)),
        "bibtex": ("bibtex", lambda v: v),
        "doi": ("doi", lambda v: v or None),
        "arxivId": ("arxiv_id", lambda v: v or None),
        "abstractText": ("abstract_text", lambda v: v),
        "collectionLocked": ("collection_locked", lambda v: 1 if v else 0),
        "isPinned": ("is_pinned", lambda v: 1 if v else 0),
        "deleteLocked": ("delete_locked", lambda v: 1 if v else 0),
        "isKeyPaper": ("is_key_paper", lambda v: 1 if v else 0),
        "isToRead": ("is_to_read", lambda v: 1 if v else 0),
        "tags": ("tags_json", lambda v: json.dumps(v, ensure_ascii=False)),
        "authors": ("authors_json", lambda v: json.dumps(v, ensure_ascii=False)),
    }
    sets: list[str] = []
    vals: list[Any] = []
    for k, v in patch.items():
        if k in allowed and v is not None:
            col, conv = allowed[k]
            sets.append(f"{col} = ?")
            vals.append(conv(v))

    has_cids = "collectionIds" in patch and patch["collectionIds"] is not None
    has_cid = "collectionId" in patch and patch["collectionId"] is not None
    explicit_unlock = patch.get("collectionLocked") is False

    with _db.get_conn() as conn:
        exists = conn.execute("SELECT 1 FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not exists:
            return None
        if sets:
            vals.append(paper_id)
            conn.execute(f"UPDATE papers SET {', '.join(sets)} WHERE id = ?", vals)

        if has_cids:
            _db._set_paper_collections_in_conn(
                conn,
                paper_id,
                list(patch["collectionIds"]),
                lock_zotero=not explicit_unlock,
            )
        elif has_cid:
            cid_val = str(patch["collectionId"] or "").strip()
            _db._set_paper_collections_in_conn(
                conn,
                paper_id,
                [cid_val] if cid_val else [],
                lock_zotero=not explicit_unlock,
            )

        if any(k in patch for k in ("title", "authors", "abstractText")):
            _db._sync_paper_fts_in_conn(conn, paper_id)
    return _db.get_paper(paper_id)


def soft_delete_papers(paper_ids: list[str]) -> list[str]:
    now_t = _db._now_ts()
    deleted: list[str] = []
    with _db.get_conn() as conn:
        for pid in paper_ids:
            cur = conn.execute(
                "UPDATE papers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND COALESCE(delete_locked, 0) = 0",
                (now_t, pid),
            )
            if cur.rowcount > 0:
                conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (pid,))
                deleted.append(pid)
    return deleted


def restore_papers(paper_ids: list[str]) -> list[str]:
    restored: list[str] = []
    with _db.get_conn() as conn:
        for pid in paper_ids:
            cur = conn.execute(
                "UPDATE papers SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL",
                (pid,),
            )
            if cur.rowcount > 0:
                _db._sync_paper_fts_in_conn(conn, pid)
                restored.append(pid)
    return restored


def empty_trash() -> int:
    with _db.get_conn() as conn:
        ids = [
            r["id"]
            for r in conn.execute(
                "SELECT id FROM papers WHERE deleted_at IS NOT NULL AND COALESCE(delete_locked, 0) = 0"
            ).fetchall()
        ]
        count = 0
        for pid in ids:
            if _db._hard_delete_paper_in_conn(conn, pid):
                count += 1
        return count


def delete_paper(paper_id: str, *, permanent: bool = False) -> bool:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT id, COALESCE(delete_locked, 0) AS delete_locked FROM papers WHERE id = ?",
            (paper_id,),
        ).fetchone()
        if not row:
            return False
        if row["delete_locked"]:
            raise ValueError("该论文已锁定防误删，请先解锁后再删除")
        if not permanent:
            now_t = _db._now_ts()
            cur = conn.execute(
                "UPDATE papers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
                (now_t, paper_id),
            )
            if cur.rowcount > 0:
                conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (paper_id,))
                return True
            return False
        return _db._hard_delete_paper_in_conn(conn, paper_id)


def _capture_snapshots_in_conn(conn: sqlite3.Connection, paper_ids: list[str]) -> list[dict[str, Any]]:
    col_map = _db._load_collection_map_in_conn(conn)
    snaps: list[dict[str, Any]] = []
    for pid in paper_ids:
        row = conn.execute(
            "SELECT id, collection_locked, is_pinned, delete_locked, is_key_paper, is_to_read, tags_json, read_status, deleted_at FROM papers WHERE id = ?",
            (pid,),
        ).fetchone()
        if not row:
            continue
        snaps.append(
            {
                "paperId": pid,
                "collectionIds": col_map.get(pid, []),
                "collectionLocked": bool(row["collection_locked"]),
                "isPinned": bool(row["is_pinned"]) if "is_pinned" in row.keys() else False,
                "deleteLocked": bool(row["delete_locked"]) if "delete_locked" in row.keys() else False,
                "isKeyPaper": bool(row["is_key_paper"]) if "is_key_paper" in row.keys() else False,
                "isToRead": bool(row["is_to_read"]) if "is_to_read" in row.keys() else False,
                "tags": json.loads(row["tags_json"] or "[]"),
                "readStatus": row["read_status"],
                "deletedAt": row["deleted_at"],
            }
        )
    return snaps


def batch_update_papers(
    paper_ids: list[str], action: str, payload: dict[str, Any] | None = None
) -> dict[str, Any]:
    data = payload or {}
    clean_ids = list(dict.fromkeys(str(p).strip() for p in paper_ids if str(p).strip()))
    if not clean_ids and action != "restore_snapshots":
        return {"affected": 0, "undoSnapshots": [], "skippedLockedIds": [], "skippedLockedCount": 0}

    with _db.get_conn() as conn:
        if action == "restore_snapshots":
            snaps = data.get("snapshots") or []
            restored = 0
            for s in snaps:
                pid = s.get("paperId")
                if not pid:
                    continue
                exists = conn.execute("SELECT 1 FROM papers WHERE id = ?", (pid,)).fetchone()
                if not exists:
                    continue
                _db._set_paper_collections_in_conn(
                    conn, pid, list(s.get("collectionIds") or []), lock_zotero=False
                )
                conn.execute(
                    """
                    UPDATE papers
                    SET collection_locked = ?, is_pinned = ?, delete_locked = ?, is_key_paper = ?, is_to_read = ?, tags_json = ?, read_status = ?, deleted_at = ?
                    WHERE id = ?
                    """,
                    (
                        1 if s.get("collectionLocked") else 0,
                        1 if s.get("isPinned") else 0,
                        1 if s.get("deleteLocked") else 0,
                        1 if s.get("isKeyPaper") else 0,
                        1 if s.get("isToRead") else 0,
                        json.dumps(list(s.get("tags") or []), ensure_ascii=False),
                        str(s.get("readStatus") or "unread"),
                        s.get("deletedAt"),
                        pid,
                    ),
                )
                if s.get("deletedAt") is None:
                    _db._sync_paper_fts_in_conn(conn, pid)
                else:
                    conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (pid,))
                restored += 1
            return {"affected": restored, "undoSnapshots": [], "skippedLockedIds": [], "skippedLockedCount": 0}

        locked_ids: list[str] = []
        target_ids = clean_ids
        if action in ("soft_delete", "hard_delete"):
            unlocked: list[str] = []
            for pid in clean_ids:
                row = conn.execute(
                    "SELECT id, COALESCE(delete_locked, 0) AS delete_locked FROM papers WHERE id = ?",
                    (pid,),
                ).fetchone()
                if not row:
                    continue
                if row["delete_locked"]:
                    locked_ids.append(pid)
                else:
                    unlocked.append(pid)
            target_ids = unlocked

        undo_snapshots = _db._capture_snapshots_in_conn(conn, target_ids)
        col_map = _db._load_collection_map_in_conn(conn)
        affected = 0

        if action == "move":
            target_cids = list(data.get("collectionIds") or [])
            if not target_cids and data.get("collectionId"):
                target_cids = [str(data["collectionId"])]
            source_col_id = str(data.get("sourceCollectionId") or "").strip()
            for pid in target_ids:
                current = col_map.get(pid, [])
                if source_col_id and source_col_id not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash"):
                    next_cids = [c for c in current if c != source_col_id] + target_cids
                else:
                    next_cids = target_cids
                _db._set_paper_collections_in_conn(conn, pid, next_cids, lock_zotero=True)
                affected += 1

        elif action == "add_collections":
            target_cids = list(data.get("collectionIds") or [])
            if not target_cids and data.get("collectionId"):
                target_cids = [str(data["collectionId"])]
            for pid in target_ids:
                current = col_map.get(pid, [])
                _db._set_paper_collections_in_conn(
                    conn, pid, current + target_cids, lock_zotero=True
                )
                affected += 1

        elif action == "remove_collection":
            rm_cid = str(data.get("collectionId") or "")
            for pid in target_ids:
                current = col_map.get(pid, [])
                _db._set_paper_collections_in_conn(
                    conn, pid, [c for c in current if c != rm_cid], lock_zotero=True
                )
                affected += 1

        elif action == "add_tags":
            add_tags = [str(t).strip() for t in (data.get("tags") or []) if str(t).strip()]
            for pid in target_ids:
                row = conn.execute("SELECT tags_json FROM papers WHERE id = ?", (pid,)).fetchone()
                if not row:
                    continue
                merged = list(dict.fromkeys(json.loads(row["tags_json"] or "[]") + add_tags))
                conn.execute(
                    "UPDATE papers SET tags_json = ? WHERE id = ?",
                    (json.dumps(merged, ensure_ascii=False), pid),
                )
                affected += 1

        elif action == "set_status":
            status_val = str(data.get("readStatus") or "unread")
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET read_status = ? WHERE id = ?", (status_val, pid)
                )
                affected += cur.rowcount

        elif action in ("pin", "unpin"):
            val = 1 if action == "pin" else 0
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET is_pinned = ? WHERE id = ?", (val, pid)
                )
                affected += cur.rowcount

        elif action in ("lock_delete", "unlock_delete"):
            val = 1 if action == "lock_delete" else 0
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET delete_locked = ? WHERE id = ?", (val, pid)
                )
                affected += cur.rowcount

        elif action == "mark_key":
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET is_key_paper = 1, delete_locked = 1 WHERE id = ?",
                    (pid,),
                )
                affected += cur.rowcount

        elif action == "unmark_key":
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET is_key_paper = 0 WHERE id = ?",
                    (pid,),
                )
                affected += cur.rowcount

        elif action in ("mark_to_read", "unmark_to_read"):
            val = 1 if action == "mark_to_read" else 0
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET is_to_read = ? WHERE id = ?", (val, pid)
                )
                affected += cur.rowcount

        elif action == "soft_delete":
            now_t = _db._now_ts()
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND COALESCE(delete_locked, 0) = 0",
                    (now_t, pid),
                )
                if cur.rowcount > 0:
                    conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (pid,))
                    affected += 1

        elif action == "restore":
            for pid in target_ids:
                cur = conn.execute(
                    "UPDATE papers SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL",
                    (pid,),
                )
                if cur.rowcount > 0:
                    _db._sync_paper_fts_in_conn(conn, pid)
                    affected += 1

        elif action == "hard_delete":
            undo_snapshots = []
            for pid in target_ids:
                if _db._hard_delete_paper_in_conn(conn, pid):
                    affected += 1

        return {
            "affected": affected,
            "undoSnapshots": undo_snapshots,
            "skippedLockedIds": locked_ids,
            "skippedLockedCount": len(locked_ids),
        }


