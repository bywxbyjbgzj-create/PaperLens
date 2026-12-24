"""Paper deduplication and safe record merging."""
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


# ---------- Deduplication & Safe Merge ----------

def _normalize_title(title: str) -> str:
    return re.sub(r"[^0-9a-zA-Z\u4e00-\u9fff]+", " ", (title or "").lower()).strip()


def _normalize_arxiv(arxiv_id: str | None) -> str:
    if not arxiv_id:
        return ""
    return re.sub(r"v\d+$", "", arxiv_id.strip().lower())


def find_duplicate_paper(
    *,
    file_hash: str | None = None,
    arxiv_id: str | None = None,
    doi: str | None = None,
    title: str | None = None,
) -> tuple[dict[str, Any] | None, str]:
    norm_ax = _db._normalize_arxiv(arxiv_id)
    norm_doi = (doi or "").strip().lower()
    norm_t = _db._normalize_title(title or "")

    with _db.get_conn() as conn:
        rows = conn.execute(
            "SELECT id, title, file_hash, arxiv_id, doi FROM papers WHERE deleted_at IS NULL ORDER BY added_at ASC"
        ).fetchall()
        for r in rows:
            if file_hash and r["file_hash"] and r["file_hash"] == file_hash:
                return _db.get_paper(r["id"]), "hash"
        for r in rows:
            if norm_ax and _db._normalize_arxiv(r["arxiv_id"]) == norm_ax:
                return _db.get_paper(r["id"]), "arxiv"
        for r in rows:
            if norm_doi and (r["doi"] or "").strip().lower() == norm_doi:
                return _db.get_paper(r["id"]), "doi"
        if len(norm_t) >= 12:
            for r in rows:
                if _db._normalize_title(r["title"]) == norm_t:
                    return _db.get_paper(r["id"]), "title"
    return None, ""


def find_duplicate_groups() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM papers WHERE deleted_at IS NULL ORDER BY added_at ASC, rowid ASC"
        ).fetchall()
        if len(rows) < 2:
            return []

        ids = [r["id"] for r in rows]
        parent = {pid: pid for pid in ids}
        reason_by_pair: dict[str, str] = {}

        def find(x: str) -> str:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a: str, b: str, reason: str) -> None:
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra
                reason_by_pair[ra] = reason_by_pair.get(ra) or reason

        by_hash: dict[str, str] = {}
        by_arxiv: dict[str, str] = {}
        by_doi: dict[str, str] = {}
        by_title: dict[str, str] = {}

        for r in rows:
            pid = r["id"]
            fh = (r["file_hash"] or "").strip()
            ax = _db._normalize_arxiv(r["arxiv_id"])
            doi = (r["doi"] or "").strip().lower()
            nt = _db._normalize_title(r["title"])
            if fh:
                if fh in by_hash:
                    union(by_hash[fh], pid, "文件内容完全一致 (SHA-256)")
                else:
                    by_hash[fh] = pid
            if ax:
                if ax in by_arxiv:
                    union(by_arxiv[ax], pid, f"相同 arXiv ID ({ax})")
                else:
                    by_arxiv[ax] = pid
            if doi:
                if doi in by_doi:
                    union(by_doi[doi], pid, f"相同 DOI ({doi})")
                else:
                    by_doi[doi] = pid
            if len(nt) >= 12:
                if nt in by_title:
                    union(by_title[nt], pid, "标题完全一致")
                else:
                    by_title[nt] = pid

        groups_map: dict[str, list[str]] = {}
        for pid in ids:
            root = find(pid)
            groups_map.setdefault(root, []).append(pid)

        summary_rows = {r["paper_id"]: r for r in conn.execute("SELECT * FROM paper_summaries")}
        notes_count: dict[str, int] = {
            r["paper_id"]: r["cnt"]
            for r in conn.execute(
                "SELECT paper_id, COUNT(*) AS cnt FROM paper_formula_notes GROUP BY paper_id"
            ).fetchall()
        }
        col_map = _db._load_collection_map_in_conn(conn)
        row_by_id = {r["id"]: r for r in rows}

        groups_out: list[dict[str, Any]] = []
        for root, member_ids in groups_map.items():
            if len(member_ids) < 2:
                continue
            members = [
                _db._row_to_paper(
                    row_by_id[pid],
                    summary_rows.get(pid),
                    [],
                    collection_ids=col_map.get(pid, []),
                    lightweight=True,
                )
                for pid in member_ids
            ]
            for m in members:
                m["formulaCount"] = notes_count.get(m["id"], 0)

            def _score(m: dict[str, Any]) -> tuple[int, int, int, int, int]:
                r = row_by_id[m["id"]]
                srow = summary_rows.get(m["id"])
                model_used = str(srow["model_used"] or "") if srow else ""
                is_real_ai = int(
                    bool(model_used)
                    and not model_used.startswith("Zotero")
                    and not model_used.startswith("本地 L1")
                    and not model_used.startswith("未生成")
                )
                has_pdf = int(bool(r["file_path"] or r["zotero_pdf_key"]))
                return (
                    int(m.get("source") == "zotero"),
                    is_real_ai,
                    has_pdf,
                    int(m.get("formulaCount") or 0),
                    int(m.get("lastReadPage") or 1),
                )

            best = max(members, key=_score)
            groups_out.append(
                {
                    "groupId": root,
                    "reason": reason_by_pair.get(root) or "疑似重复文献",
                    "recommendedKeepId": best["id"],
                    "papers": members,
                }
            )
        return groups_out


def merge_papers(keep_id: str, drop_ids: list[str]) -> dict[str, Any]:
    clean_drops = [d for d in dict.fromkeys(drop_ids) if d and d != keep_id]
    if not clean_drops:
        res = _db.get_paper(keep_id)
        if not res:
            raise ValueError("保留的论文不存在")
        return res

    with _db.get_conn() as conn:
        keep_row = conn.execute("SELECT * FROM papers WHERE id = ?", (keep_id,)).fetchone()
        if not keep_row:
            raise ValueError("保留的论文不存在")

        col_map = _db._load_collection_map_in_conn(conn)
        merged_cids = list(col_map.get(keep_id, []))
        merged_tags = list(json.loads(keep_row["tags_json"] or "[]"))
        merged_ctx = dict(json.loads(keep_row["term_contexts_json"] or "{}"))
        max_page = int(keep_row["last_read_page"] or 1)
        keep_srow = conn.execute(
            "SELECT * FROM paper_summaries WHERE paper_id = ?", (keep_id,)
        ).fetchone()
        keep_model = str(keep_srow["model_used"] or "") if keep_srow else ""
        keep_is_placeholder = (
            not keep_srow
            or keep_model.startswith("Zotero 已同步")
            or keep_model.startswith("本地 L1")
            or keep_model.startswith("未生成")
        )

        best_file_path = keep_row["file_path"]
        best_local_name = keep_row["local_file_name"]
        best_file_hash = keep_row["file_hash"]
        best_full_text = keep_row["full_text_clean"]
        best_sections = keep_row["sections_json"]
        best_page_count = int(keep_row["page_count"] or 1)
        best_terms_indexed = int(keep_row["terms_indexed"] or 0)
        best_doi = keep_row["doi"]
        best_arxiv = keep_row["arxiv_id"]
        best_abs = keep_row["abstract_text"]
        best_source = keep_row["source"]
        best_ext_key = keep_row["external_key"]
        best_zot_pdf = keep_row["zotero_pdf_key"]
        best_zot_note = keep_row["zotero_note_key"]
        best_demo = keep_row["demo_pages_json"]

        for did in clean_drops:
            drow = conn.execute("SELECT * FROM papers WHERE id = ?", (did,)).fetchone()
            if not drow:
                continue
            merged_cids.extend(col_map.get(did, []))
            merged_tags.extend(json.loads(drow["tags_json"] or "[]"))
            merged_ctx.update(json.loads(drow["term_contexts_json"] or "{}"))
            max_page = max(max_page, int(drow["last_read_page"] or 1))

            # Move formula notes, annotations, notations & occurrences if keep lacks them
            conn.execute(
                "UPDATE paper_formula_notes SET paper_id = ? WHERE paper_id = ?",
                (keep_id, did),
            )
            conn.execute(
                "UPDATE paper_annotations SET paper_id = ? WHERE paper_id = ?",
                (keep_id, did),
            )
            conn.execute(
                "UPDATE paper_notations SET paper_id = ? WHERE paper_id = ?",
                (keep_id, did),
            )
            conn.execute(
                "UPDATE OR IGNORE matrix_cells SET paper_id = ? WHERE paper_id = ?",
                (keep_id, did),
            )
            if not best_file_path and drow["file_path"]:
                best_file_path = drow["file_path"]
                best_local_name = drow["local_file_name"]
                best_file_hash = drow["file_hash"]
                best_full_text = drow["full_text_clean"]
                best_sections = drow["sections_json"]
                best_page_count = int(drow["page_count"] or 1)
                best_terms_indexed = int(drow["terms_indexed"] or 0)
                conn.execute(
                    "UPDATE paper_term_occurrences SET paper_id = ? WHERE paper_id = ?",
                    (keep_id, did),
                )
            elif best_source != "zotero" and drow["source"] == "zotero" and drow["file_path"]:
                # Adopt Zotero linkage seamlessly
                best_source = "zotero"
                best_ext_key = drow["external_key"]
                best_zot_pdf = drow["zotero_pdf_key"]
                best_zot_note = best_zot_note or drow["zotero_note_key"]

            if best_source != "zotero" and drow["source"] == "zotero":
                best_source = "zotero"
                best_ext_key = drow["external_key"]
                best_zot_pdf = best_zot_pdf or drow["zotero_pdf_key"]
                best_zot_note = best_zot_note or drow["zotero_note_key"]

            if not best_doi and drow["doi"]:
                best_doi = drow["doi"]
            if not best_arxiv and drow["arxiv_id"]:
                best_arxiv = drow["arxiv_id"]
            if len(str(drow["abstract_text"] or "")) > len(str(best_abs or "")):
                best_abs = drow["abstract_text"]
            if not best_demo and drow["demo_pages_json"]:
                best_demo = drow["demo_pages_json"]

            if keep_is_placeholder:
                dsrow = conn.execute(
                    "SELECT * FROM paper_summaries WHERE paper_id = ?", (did,)
                ).fetchone()
                if dsrow:
                    dmodel = str(dsrow["model_used"] or "")
                    if dmodel and not dmodel.startswith("Zotero 已同步") and not dmodel.startswith("未生成"):
                        conn.execute(
                            """
                            INSERT INTO paper_summaries (
                                paper_id, one_liner, problem, method, results, limitations,
                                key_term_ids_json, model_used, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                            ON CONFLICT(paper_id) DO UPDATE SET
                                one_liner = excluded.one_liner,
                                problem = excluded.problem,
                                method = excluded.method,
                                results = excluded.results,
                                limitations = excluded.limitations,
                                key_term_ids_json = excluded.key_term_ids_json,
                                model_used = excluded.model_used,
                                updated_at = excluded.updated_at
                            """,
                            (
                                keep_id,
                                dsrow["one_liner"],
                                dsrow["problem"],
                                dsrow["method"],
                                dsrow["results"],
                                dsrow["limitations"],
                                dsrow["key_term_ids_json"],
                                dsrow["model_used"],
                                dsrow["updated_at"],
                            ),
                        )
                        keep_is_placeholder = False

        # Update kept paper record before removing duplicates (so _hard_delete preserves shared file_path)
        dedup_tags = list(dict.fromkeys(t for t in merged_tags if t))
        conn.execute(
            """
            UPDATE papers SET
                tags_json = ?,
                term_contexts_json = ?,
                last_read_page = ?,
                file_path = ?,
                local_file_name = ?,
                file_hash = ?,
                full_text_clean = ?,
                sections_json = ?,
                page_count = ?,
                terms_indexed = ?,
                doi = ?,
                arxiv_id = ?,
                abstract_text = ?,
                source = ?,
                external_key = ?,
                zotero_pdf_key = ?,
                zotero_note_key = ?,
                demo_pages_json = ?,
                deleted_at = NULL
            WHERE id = ?
            """,
            (
                json.dumps(dedup_tags, ensure_ascii=False),
                json.dumps(merged_ctx, ensure_ascii=False),
                max_page,
                best_file_path,
                best_local_name,
                best_file_hash,
                best_full_text,
                best_sections,
                best_page_count,
                best_terms_indexed,
                best_doi,
                best_arxiv,
                best_abs,
                best_source,
                best_ext_key,
                best_zot_pdf,
                best_zot_note,
                best_demo,
                keep_id,
            ),
        )
        _db._set_paper_collections_in_conn(
            conn, keep_id, merged_cids, lock_zotero=(best_source == "zotero")
        )
        for did in clean_drops:
            _db._hard_delete_paper_in_conn(conn, did)
        _db._sync_paper_fts_in_conn(conn, keep_id)

    return _db.get_paper(keep_id)  # type: ignore[return-value]


