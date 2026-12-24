"""Classification rules, saved filters, term occurrences, and summaries."""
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


# ---------- Rules & Saved Filters ----------

def list_classification_rules() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [
            _db._row_to_rule(r)
            for r in conn.execute(
                "SELECT * FROM classification_rules ORDER BY priority ASC, rowid DESC"
            ).fetchall()
        ]


def create_classification_rule(data: dict[str, Any]) -> dict[str, Any]:
    rule_id = data.get("id") or f"rule-{uuid.uuid4().hex[:10]}"
    fields = data.get("matchFields") or ["title", "abstract", "tags", "venue"]
    fields_str = ",".join(str(f).strip() for f in fields if str(f).strip()) or "title,abstract"
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO classification_rules (
                id, name, pattern, match_fields, is_regex,
                collection_ids_json, add_tags_json, priority, enabled, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rule_id,
                str(data.get("name") or data.get("pattern") or "未命名规则").strip(),
                str(data.get("pattern") or "").strip(),
                fields_str,
                1 if data.get("isRegex") else 0,
                json.dumps(list(data.get("collectionIds") or []), ensure_ascii=False),
                json.dumps(list(data.get("addTags") or []), ensure_ascii=False),
                int(data.get("priority") if data.get("priority") is not None else 100),
                0 if data.get("enabled") is False else 1,
                _db._now_date(),
            ),
        )
        row = conn.execute(
            "SELECT * FROM classification_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        return _db._row_to_rule(row)


def update_classification_rule(rule_id: str, data: dict[str, Any]) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM classification_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        if not row:
            return None
        fields = data.get("matchFields")
        fields_str = (
            ",".join(str(f).strip() for f in fields if str(f).strip())
            if fields is not None
            else row["match_fields"]
        )
        conn.execute(
            """
            UPDATE classification_rules SET
                name = ?, pattern = ?, match_fields = ?, is_regex = ?,
                collection_ids_json = ?, add_tags_json = ?, priority = ?, enabled = ?
            WHERE id = ?
            """,
            (
                str(data.get("name") if data.get("name") is not None else row["name"]).strip(),
                str(data.get("pattern") if data.get("pattern") is not None else row["pattern"]).strip(),
                fields_str,
                1 if (data["isRegex"] if "isRegex" in data and data["isRegex"] is not None else row["is_regex"]) else 0,
                json.dumps(
                    list(data["collectionIds"])
                    if "collectionIds" in data and data["collectionIds"] is not None
                    else json.loads(row["collection_ids_json"] or "[]"),
                    ensure_ascii=False,
                ),
                json.dumps(
                    list(data["addTags"])
                    if "addTags" in data and data["addTags"] is not None
                    else json.loads(row["add_tags_json"] or "[]"),
                    ensure_ascii=False,
                ),
                int(data["priority"] if "priority" in data and data["priority"] is not None else row["priority"]),
                1 if (data["enabled"] if "enabled" in data and data["enabled"] is not None else row["enabled"]) else 0,
                rule_id,
            ),
        )
        updated = conn.execute(
            "SELECT * FROM classification_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        return _db._row_to_rule(updated)


def delete_classification_rule(rule_id: str) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute("DELETE FROM classification_rules WHERE id = ?", (rule_id,))
        return cur.rowcount > 0


def list_saved_filters() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [
            _db._row_to_saved_filter(r)
            for r in conn.execute("SELECT * FROM saved_filters ORDER BY rowid DESC").fetchall()
        ]


def create_saved_filter(name: str, filter_obj: dict[str, Any]) -> dict[str, Any]:
    fid = f"flt-{uuid.uuid4().hex[:10]}"
    clean_name = name.strip() or "常用视图"
    with _db.get_conn() as conn:
        conn.execute(
            "INSERT INTO saved_filters (id, name, filter_json, created_at) VALUES (?, ?, ?, ?)",
            (fid, clean_name, json.dumps(filter_obj, ensure_ascii=False), _db._now_date()),
        )
        row = conn.execute("SELECT * FROM saved_filters WHERE id = ?", (fid,)).fetchone()
        return _db._row_to_saved_filter(row)


def delete_saved_filter(filter_id: str) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute("DELETE FROM saved_filters WHERE id = ?", (filter_id,))
        return cur.rowcount > 0


def replace_paper_occurrences(paper_id: str, occurrences: list[dict[str, Any]]) -> None:
    with _db.get_conn() as conn:
        conn.execute("DELETE FROM paper_term_occurrences WHERE paper_id = ?", (paper_id,))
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
                for occ in occurrences
            ],
        )


def _expand_collection_ids_in_conn(conn: sqlite3.Connection, col_ids: list[str]) -> set[str]:
    if not col_ids:
        return set()
    children_map: dict[str | None, list[str]] = {}
    for cr in conn.execute("SELECT id, parent_id FROM collections").fetchall():
        children_map.setdefault(cr["parent_id"], []).append(cr["id"])
    result: set[str] = set()
    stack = [cid for cid in col_ids if cid]
    while stack:
        cid = stack.pop()
        if cid in result:
            continue
        result.add(cid)
        stack.extend(children_map.get(cid, []))
    return result


def get_paper_term_occurrences(paper_id: str, page_num: int | None = None) -> dict[str, Any]:
    with _db.get_conn() as conn:
        if page_num is not None:
            rows = conn.execute(
                "SELECT * FROM paper_term_occurrences WHERE paper_id = ? AND page_num = ? ORDER BY id",
                (paper_id, page_num),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM paper_term_occurrences WHERE paper_id = ? ORDER BY page_num, id",
                (paper_id,),
            ).fetchall()

        # Load paper collections & active pack rules for instant filtering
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
            expanded_bound = _db._expand_collection_ids_in_conn(conn, raw_bound) if raw_bound else set()
            pack_state[pr["id"]] = (bool(pr["enabled"]), expanded_bound)

        term_ids = list({r["term_id"] for r in rows})
        terms_map: dict[str, Any] = {}
        sense_score: dict[str, tuple[int, int, int]] = {}
        if term_ids:
            pack_map, override_set = _db._load_term_relations_in_conn(conn, term_ids)
            placeholders = ",".join("?" for _ in term_ids)
            trows = conn.execute(
                f"SELECT * FROM terms WHERE id IN ({placeholders})", term_ids
            ).fetchall()
            for tr in trows:
                tid = tr["id"]
                member_packs = list(pack_map.get(tid) or [])
                if tr["pack_id"] and tr["pack_id"] not in member_packs:
                    member_packs.append(tr["pack_id"])
                term_obj = _db._row_to_term(tr, pack_ids=member_packs, has_override=tid in override_set)
                if term_obj.get("ignored"):
                    continue
                is_personal = 1 if (not member_packs or term_obj.get("userEdited") or tid in override_set) else 0
                has_bound = 0
                has_global = 0
                if member_packs:
                    active_any = False
                    for pid in member_packs:
                        if pid not in pack_state:
                            active_any = True
                            has_global = 1
                            continue
                        enabled, bound_set = pack_state[pid]
                        if not enabled:
                            continue
                        if not bound_set:
                            active_any = True
                            has_global = 1
                        elif paper_cids & bound_set:
                            active_any = True
                            has_bound = 1
                    if not active_any:
                        continue
                terms_map[tid] = term_obj
                sense_score[tid] = (is_personal, has_bound, has_global)

        grouped: dict[tuple[int, str], list[sqlite3.Row]] = {}
        ordered_keys: list[tuple[int, str]] = []
        for r in rows:
            if r["term_id"] not in terms_map:
                continue
            key = (int(r["page_num"]), str(r["bboxes_json"]))
            if key not in grouped:
                grouped[key] = []
                ordered_keys.append(key)
            grouped[key].append(r)

        occurrences: list[dict[str, Any]] = []
        for key in ordered_keys:
            grp = grouped[key]
            grp.sort(
                key=lambda sr: (
                    -sense_score.get(sr["term_id"], (0, 0, 0))[0],
                    -sense_score.get(sr["term_id"], (0, 0, 0))[1],
                    -sense_score.get(sr["term_id"], (0, 0, 0))[2],
                    -(
                        1
                        if terms_map[sr["term_id"]]["termEn"].strip().lower()
                        == str(sr["surface_text"] or "").strip().lower()
                        else 0
                    ),
                    sr["term_id"],
                )
            )
            primary = grp[0]
            sense_ids = list(dict.fromkeys(sr["term_id"] for sr in grp))
            occurrences.append(
                {
                    "id": primary["id"],
                    "pageNum": primary["page_num"],
                    "termId": primary["term_id"],
                    "senseTermIds": sense_ids,
                    "surfaceText": primary["surface_text"],
                    "contextNote": next((sr["context_note"] for sr in grp if sr["context_note"]), None),
                    "bboxes": json.loads(primary["bboxes_json"]),
                }
            )
    return {"occurrences": occurrences, "termsMap": terms_map}


def save_paper_summary(
    paper_id: str,
    summary: dict[str, Any],
    term_contexts: dict[str, str] | None = None,
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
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
                paper_id,
                summary["oneLiner"],
                summary["problem"],
                summary["method"],
                summary["results"],
                summary["limitations"],
                json.dumps(summary["keyTermIds"], ensure_ascii=False),
                summary["modelUsed"],
                summary["updatedAt"],
            ),
        )
        if term_contexts is not None:
            row = conn.execute("SELECT term_contexts_json FROM papers WHERE id = ?", (paper_id,)).fetchone()
            existing = json.loads(row["term_contexts_json"] or "{}") if row else {}
            existing.update(term_contexts)
            conn.execute(
                "UPDATE papers SET term_contexts_json = ? WHERE id = ?",
                (json.dumps(existing, ensure_ascii=False), paper_id),
            )
        _db._sync_paper_fts_in_conn(conn, paper_id)
    return _db.get_paper(paper_id)


