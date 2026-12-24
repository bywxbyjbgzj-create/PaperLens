"""Model providers, LLM task routes, formula notes, and page bookmarks."""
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


# ---------- Settings & Routing ----------

def list_providers() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [_db._row_to_provider(r) for r in conn.execute("SELECT * FROM model_providers ORDER BY rowid")]


def get_provider(provider_id: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM model_providers WHERE id = ?", (provider_id,)).fetchone()
        return _db._row_to_provider(row) if row else None


def save_provider(provider: dict[str, Any], *, clear_api_key: bool = False) -> dict[str, Any]:
    with _db.get_conn() as conn:
        existing_row = conn.execute(
            "SELECT api_key, custom_headers_json FROM model_providers WHERE id = ?",
            (provider["id"],),
        ).fetchone()
        existing_stored = str(existing_row["api_key"] or "") if existing_row else ""
        existing_headers_json = str(existing_row["custom_headers_json"] or "[]") if existing_row else "[]"
        existing_headers = custom_headers.parse_stored_headers(existing_headers_json)
        incoming_headers = provider.get("customHeaders")
        if incoming_headers is None:
            next_headers = existing_headers
        else:
            next_headers = custom_headers.resolve_stored_headers(existing_headers, incoming_headers)
        next_headers_json = custom_headers.dump_stored_headers(next_headers)

        incoming_raw = str(provider.get("apiKey") or "").strip()
        is_dummy_local = _db._is_local_provider_type(provider.get("type")) and incoming_raw.lower() in {
            "ollama",
            "local",
            "none",
        }
        if clear_api_key:
            next_stored = ""
        elif incoming_raw and not secret_store.is_masked_placeholder(incoming_raw):
            next_stored = (
                incoming_raw
                if (provider["type"] == "ollama" or is_dummy_local)
                else secret_store.encrypt_secret(incoming_raw)
            )
        else:
            # Preserve existing encrypted key when client omits/leaves apiKey blank
            existing_dummy_local = _db._is_local_provider_type(provider.get("type")) and existing_stored.strip().lower() in {
                "ollama",
                "local",
                "none",
            }
            if (
                existing_stored
                and provider["type"] != "ollama"
                and not existing_dummy_local
                and not secret_store.is_encrypted_value(existing_stored)
            ):
                next_stored = secret_store.encrypt_secret(existing_stored)
            else:
                next_stored = existing_stored

        next_status = provider.get(
            "status",
            "local-ready" if _db._is_local_provider_type(provider.get("type")) else "connected",
        )
        if provider["type"] == "cloud":
            has_plain = bool(secret_store.decrypt_secret(next_stored).strip())
            next_status = "connected" if has_plain else "unconfigured"
        elif _db._is_local_provider_type(provider.get("type")) and next_status == "unconfigured":
            next_status = "local-ready"

        conn.execute(
            """
            INSERT INTO model_providers (id, name, type, base_url, api_key, supports_prefix_cache, models_json, custom_headers_json, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                type = excluded.type,
                base_url = excluded.base_url,
                api_key = excluded.api_key,
                supports_prefix_cache = excluded.supports_prefix_cache,
                models_json = excluded.models_json,
                custom_headers_json = excluded.custom_headers_json,
                status = excluded.status
            """,
            (
                provider["id"],
                provider["name"],
                provider["type"],
                provider["baseUrl"],
                next_stored,
                1 if provider.get("supportsPrefixCache") else 0,
                json.dumps(provider.get("models", []), ensure_ascii=False),
                next_headers_json,
                next_status,
            ),
        )
        row = conn.execute("SELECT * FROM model_providers WHERE id = ?", (provider["id"],)).fetchone()
        return _db._row_to_provider(row, include_secret=True)


def delete_provider(provider_id: str) -> dict[str, Any]:
    if provider_id in _db.BUILTIN_PROVIDER_IDS:
        raise ValueError("内置模型端点不可删除")
    with _db.get_conn() as conn:
        existing = conn.execute("SELECT id FROM model_providers WHERE id = ?", (provider_id,)).fetchone()
        if not existing:
            return {"deleted": False, "providerId": provider_id, "reassignedRoutes": []}

        fallback_row = conn.execute(
            "SELECT id, models_json FROM model_providers WHERE id = 'prov-deepseek'"
        ).fetchone()
        if not fallback_row:
            fallback_row = conn.execute(
                "SELECT id, models_json FROM model_providers WHERE id != ? ORDER BY rowid LIMIT 1",
                (provider_id,),
            ).fetchone()
        if not fallback_row:
            raise ValueError("至少需要保留一个可用模型端点")

        fallback_id = str(fallback_row["id"])
        fallback_models = json.loads(fallback_row["models_json"] or "[]")
        fallback_model = str(fallback_models[0]) if fallback_models else "deepseek-flash"

        affected = conn.execute(
            "SELECT task_key FROM task_routes WHERE provider_id = ?",
            (provider_id,),
        ).fetchall()
        reassigned_keys = [str(r["task_key"]) for r in affected]
        if reassigned_keys:
            conn.execute(
                "UPDATE task_routes SET provider_id = ?, model_name = ? WHERE provider_id = ?",
                (fallback_id, fallback_model, provider_id),
            )
        conn.execute("DELETE FROM model_providers WHERE id = ?", (provider_id,))
        return {
            "deleted": True,
            "providerId": provider_id,
            "fallbackProviderId": fallback_id,
            "reassignedRoutes": reassigned_keys,
        }


def list_task_routes() -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        return [_db._row_to_route(r) for r in conn.execute("SELECT * FROM task_routes ORDER BY rowid")]


def get_task_route(task_key: str) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM task_routes WHERE task_key = ?", (task_key,)).fetchone()
        return _db._row_to_route(row) if row else None


def update_task_route(task_key: str, provider_id: str, model_name: str, temperature: float | None = None) -> dict[str, Any] | None:
    with _db.get_conn() as conn:
        row = conn.execute("SELECT * FROM task_routes WHERE task_key = ?", (task_key,)).fetchone()
        if not row:
            return None
        temp = row["temperature"] if temperature is None else temperature
        conn.execute(
            "UPDATE task_routes SET provider_id = ?, model_name = ?, temperature = ? WHERE task_key = ?",
            (provider_id, model_name, temp, task_key),
        )
        updated = conn.execute("SELECT * FROM task_routes WHERE task_key = ?", (task_key,)).fetchone()
        return _db._row_to_route(updated)


# ---------- Formula Notes CRUD ----------

def list_formula_notes(paper_id: str) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? ORDER BY created_at DESC, rowid DESC",
            (paper_id,),
        ).fetchall()
        return [_db._row_to_formula_note(r) for r in rows]


def create_formula_note(
    paper_id: str, payload: dict[str, Any], *, force: bool = False
) -> dict[str, Any]:
    """Create (or, with force=True, update) a formula note.

    ``sourceKey`` is the logical identity (formula quote + anchor).  An existing note
    with the same sourceKey is never silently overwritten: NoteConflictError carries
    the current version so the caller can ask the user whether to force-update.
    Forced overwrites keep the note id stable and archive the previous version.
    """
    with _db.get_conn() as conn:
        return _db._create_formula_note_in_conn(conn, paper_id, payload, force=force)


def delete_formula_note(paper_id: str, note_id: str) -> bool:
    with _db.get_conn() as conn:
        kind, note = _db._get_note_in_conn(conn, paper_id, note_id)
        if note is None or kind != "formula":
            return False
        return _db._delete_note_in_conn(conn, paper_id, note_id)


def _row_to_page_bookmark(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "pageNum": int(row["page_num"]),
        "label": row["label"] or "",
        "createdAt": row["created_at"],
    }


def list_page_bookmarks(paper_id: str) -> list[dict[str, Any]]:
    with _db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM paper_page_bookmarks WHERE paper_id = ? ORDER BY page_num ASC, created_at ASC",
            (paper_id,),
        ).fetchall()
        return [_db._row_to_page_bookmark(r) for r in rows]


def upsert_page_bookmark(paper_id: str, page_num: int, label: str = "") -> dict[str, Any]:
    pnum = max(1, int(page_num))
    clean_label = str(label or "").strip()[:120]
    bid = f"bm-{uuid.uuid4().hex[:12]}"
    now_t = _db._now_ts()
    with _db.get_conn() as conn:
        conn.execute(
            """
            INSERT INTO paper_page_bookmarks (id, paper_id, page_num, label, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(paper_id, page_num) DO UPDATE SET label = excluded.label
            """,
            (bid, paper_id, pnum, clean_label, now_t),
        )
        row = conn.execute(
            "SELECT * FROM paper_page_bookmarks WHERE paper_id = ? AND page_num = ?",
            (paper_id, pnum),
        ).fetchone()
        return _db._row_to_page_bookmark(row)


def delete_page_bookmark(paper_id: str, page_num: int) -> bool:
    with _db.get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM paper_page_bookmarks WHERE paper_id = ? AND page_num = ?",
            (paper_id, int(page_num)),
        )
        return cur.rowcount > 0


