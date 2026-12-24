"""Zotero settings and incremental synchronization persistence."""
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


# ---------- Zotero Settings & Incremental Sync ----------

DEFAULT_ZOTERO_CONFIG: dict[str, Any] = {
    "dataDir": "",
    "userId": "",
    "apiKey": "",
    "libraryType": "users",
    "localApiPort": 23119,
    "autoSyncOnStartup": False,
    "lastSyncAt": None,
    "lastSyncSummary": "",
}


def get_zotero_config(*, include_secret: bool = True) -> dict[str, Any]:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'zotero_config'"
        ).fetchone()
        if not row:
            base = dict(_db.DEFAULT_ZOTERO_CONFIG)
            base["hasApiKey"] = False
            base["apiKeyMasked"] = ""
            base["keyEncrypted"] = False
            return base
        try:
            parsed = json.loads(row["value"])
        except json.JSONDecodeError:
            parsed = {}
        merged = dict(_db.DEFAULT_ZOTERO_CONFIG)
        merged.update({k: v for k, v in parsed.items() if k in _db.DEFAULT_ZOTERO_CONFIG})
        stored_key = str(merged.get("apiKey") or "")
        plain_key = secret_store.decrypt_secret(stored_key)
        merged["hasApiKey"] = bool(plain_key.strip())
        merged["apiKeyMasked"] = secret_store.mask_secret(plain_key)
        merged["keyEncrypted"] = secret_store.is_encrypted_value(stored_key)
        merged["apiKey"] = plain_key if include_secret else ""
        return merged


def save_zotero_config(patch: dict[str, Any], *, clear_api_key: bool = False) -> dict[str, Any]:
    with _db.get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'zotero_config'"
        ).fetchone()
        existing_raw: dict[str, Any] = {}
        if row:
            try:
                existing_raw = json.loads(row["value"] or "{}")
            except json.JSONDecodeError:
                existing_raw = {}
        stored = dict(_db.DEFAULT_ZOTERO_CONFIG)
        stored.update({k: v for k, v in existing_raw.items() if k in _db.DEFAULT_ZOTERO_CONFIG})

        prev_stored_key = str(stored.get("apiKey") or "")
        for k in _db.DEFAULT_ZOTERO_CONFIG:
            if k == "apiKey":
                continue
            if k in patch and patch[k] is not None:
                stored[k] = patch[k]

        if clear_api_key:
            stored["apiKey"] = ""
        elif "apiKey" in patch and patch["apiKey"] is not None:
            incoming_key = str(patch["apiKey"]).strip()
            if incoming_key and not secret_store.is_masked_placeholder(incoming_key):
                stored["apiKey"] = secret_store.encrypt_secret(incoming_key)
            elif prev_stored_key and not secret_store.is_encrypted_value(prev_stored_key):
                stored["apiKey"] = secret_store.encrypt_secret(prev_stored_key)
        elif prev_stored_key and not secret_store.is_encrypted_value(prev_stored_key):
            stored["apiKey"] = secret_store.encrypt_secret(prev_stored_key)

        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES ('zotero_config', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(stored, ensure_ascii=False),),
        )
    return _db.get_zotero_config(include_secret=True)


def upsert_zotero_collections(zotero_cols: list[dict[str, Any]]) -> dict[str, str]:
    key_set = {str(c["key"]) for c in zotero_cols if c.get("key")}
    mapping: dict[str, str] = {}
    now_d = _db._now_date()

    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO collections (id, parent_id, name, source, external_key, created_at)
            VALUES ('col-zotero-root', NULL, 'Zotero 文库', 'zotero', '__zotero_root__', ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                source = 'zotero',
                external_key = '__zotero_root__'
            """,
            (now_d,),
        )

        for c in zotero_cols:
            key = str(c.get("key") or "").strip()
            if not key:
                continue
            col_id = f"col-zot-{key}"
            parent_key = str(c.get("parentKey") or "").strip()
            parent_id = (
                f"col-zot-{parent_key}"
                if parent_key and parent_key in key_set
                else "col-zotero-root"
            )
            name = str(c.get("name") or "未命名分类").strip() or "未命名分类"
            conn.execute(
                """
                INSERT INTO collections (id, parent_id, name, source, external_key, created_at)
                VALUES (?, ?, ?, 'zotero', ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    parent_id = excluded.parent_id,
                    name = excluded.name,
                    source = 'zotero',
                    external_key = excluded.external_key
                """,
                (col_id, parent_id, name, key, now_d),
            )
            mapping[key] = col_id
    return mapping


def upsert_zotero_paper(item: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    ext_key = str(item["externalKey"]).strip()
    paper_id = f"paper-zot-{ext_key}"
    now_t = _db._now_ts()

    title = str(item.get("title") or "Untitled").strip() or "Untitled"
    short_title = str(
        item.get("shortTitle") or (title[:68] + ("…" if len(title) > 68 else ""))
    )
    authors = list(item.get("authors") or [])
    year = int(item.get("year") or datetime.now().year)
    venue = str(item.get("venue") or "Zotero")
    arxiv_id = item.get("arxivId")
    doi = item.get("doi")
    bibtex = str(item.get("bibtex") or "")
    target_cids = list(
        dict.fromkeys(
            c
            for c in (
                item.get("collectionIds")
                if item.get("collectionIds") is not None
                else ([item.get("collectionId")] if item.get("collectionId") else ["col-zotero-root"])
            )
            if c and c != "col-all"
        )
    ) or ["col-zotero-root"]
    primary_cid = target_cids[0]
    tags = list(item.get("tags") or [])
    added_at = str(item.get("addedAt") or _db._now_date())[:10]
    file_path = item.get("filePath")
    local_file_name = item.get("localFileName")
    zotero_pdf_key = item.get("zoteroPdfKey")
    abstract_text = str(item.get("abstractText") or "")

    with _db.get_conn() as conn:
        if ext_key in _db._get_zotero_deleted_keys_in_conn(conn):
            return None, False

        existing = conn.execute(
            "SELECT id, file_path, full_text_clean, collection_locked, deleted_at FROM papers WHERE id = ?",
            (paper_id,),
        ).fetchone()

        if existing:
            is_locked = bool(existing["collection_locked"])
            is_trashed = existing["deleted_at"] is not None
            file_changed = bool(file_path and file_path != existing["file_path"])
            sets = [
                "title = ?",
                "short_title = ?",
                "authors_json = ?",
                "year = ?",
                "venue = ?",
                "arxiv_id = ?",
                "doi = ?",
                "bibtex = ?",
                "tags_json = ?",
                "abstract_text = ?",
                "zotero_pdf_key = COALESCE(?, zotero_pdf_key)",
                "source = 'zotero'",
                "external_key = ?",
            ]
            params: list[Any] = [
                title,
                short_title,
                json.dumps(authors, ensure_ascii=False),
                year,
                venue,
                arxiv_id,
                doi,
                bibtex,
                json.dumps(tags, ensure_ascii=False),
                abstract_text,
                zotero_pdf_key,
                ext_key,
            ]
            if file_changed:
                sets.extend(["file_path = ?", "local_file_name = ?", "terms_indexed = 0"])
                params.extend([file_path, local_file_name])
            elif not existing["full_text_clean"] and abstract_text:
                sets.append("full_text_clean = ?")
                params.append(abstract_text)

            params.append(paper_id)
            conn.execute(f"UPDATE papers SET {', '.join(sets)} WHERE id = ?", params)
            if not is_locked:
                _db._set_paper_collections_in_conn(conn, paper_id, target_cids, lock_zotero=False)
            if not is_trashed:
                _db._sync_paper_fts_in_conn(conn, paper_id)
            created = False
        else:
            conn.execute(
                """
                INSERT INTO papers (
                    id, title, short_title, authors_json, year, venue, arxiv_id, doi, bibtex,
                    collection_id, tags_json, read_status, page_count, last_read_page, added_at,
                    file_path, local_file_name, file_hash, full_text_clean, sections_json,
                    demo_pages_json, term_contexts_json, source, external_key,
                    terms_indexed, zotero_pdf_key, zotero_note_key, abstract_text, collection_locked
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', 1, 1, ?, ?, ?, NULL, ?, '[]', NULL, '{}', 'zotero', ?, 0, ?, NULL, ?, 0)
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
                    added_at,
                    file_path,
                    local_file_name,
                    abstract_text,
                    ext_key,
                    zotero_pdf_key,
                    abstract_text,
                ),
            )
            _db._set_paper_collections_in_conn(conn, paper_id, target_cids, lock_zotero=False)
            conn.execute(
                """
                INSERT INTO paper_summaries (
                    paper_id, one_liner, problem, method, results, limitations,
                    key_term_ids_json, model_used, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)
                """,
                (
                    paper_id,
                    "已从 Zotero 同步（打开 PDF 时按需建立术语索引；点击右上角刷新按钮可手动生成中文导读）。",
                    abstract_text[:360] if abstract_text else "等待生成模型导读后自动提炼研究痛点。",
                    "按需索引策略：尚未运行全文解析与 AI 导读。",
                    "打开原文后可点击右上角刷新按钮调用模型生成中文导读。",
                    "点击上方「回写 Zotero」可手动将导读与公式笔记保存为 Zotero 子笔记。",
                    "Zotero 已同步 · 待按需索引",
                    now_t,
                ),
            )
            _db._sync_paper_fts_in_conn(conn, paper_id)
            created = True

    return _db.get_paper(paper_id), created  # type: ignore[return-value]


def mark_paper_indexed(
    paper_id: str,
    *,
    page_count: int,
    file_hash: str,
    full_text_clean: str,
    sections: list[dict[str, Any]],
    key_term_ids: list[str],
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        conn.execute(
            """
            UPDATE papers SET
                page_count = ?,
                file_hash = ?,
                full_text_clean = ?,
                sections_json = ?,
                terms_indexed = 1
            WHERE id = ?
            """,
            (
                max(1, page_count),
                file_hash,
                full_text_clean,
                json.dumps(sections, ensure_ascii=False),
                paper_id,
            ),
        )
        srow = conn.execute(
            "SELECT model_used FROM paper_summaries WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if srow and str(srow["model_used"] or "").startswith(("Zotero 已同步", "待按需建立关键词")):
            conn.execute(
                """
                UPDATE paper_summaries SET
                    key_term_ids_json = ?,
                    model_used = '本地 L1 词库已索引 · 待生成 AI 导读'
                WHERE paper_id = ?
                """,
                (json.dumps(key_term_ids, ensure_ascii=False), paper_id),
            )
        _db._sync_paper_fts_in_conn(conn, paper_id)
    return _db.get_paper(paper_id)


def attach_pdf_to_paper(
    paper_id: str, file_path: str, local_file_name: str
) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        conn.execute(
            """
            UPDATE papers SET
                file_path = ?,
                local_file_name = ?,
                terms_indexed = 0
            WHERE id = ?
            """,
            (file_path, local_file_name, paper_id),
        )
        conn.execute("DELETE FROM paper_word_cache WHERE paper_id = ?", (paper_id,))
        conn.execute("DELETE FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,))
    return _db.get_paper(paper_id)


def update_paper_zotero_note_key(paper_id: str, note_key: str) -> None:
    with _db.get_conn() as conn:
        conn.execute(
            "UPDATE papers SET zotero_note_key = ? WHERE id = ?", (note_key, paper_id)
        )


