"""SQLite connection, migrations, and initial database seeding."""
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


def _now_date() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _now_ts() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


@contextmanager
def get_conn():
    conn = sqlite3.connect(_db.DB_PATH, timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=10000;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


NO_LICENSE = "NOASSERTION"


def declared_license(value: Any) -> str:
    return (value.strip() or _db.NO_LICENSE) if isinstance(value, str) else _db.NO_LICENSE


def source_rights(term: dict, pack: dict) -> dict[str, str]:
    """Record upstream terms at import time, even after editing or uninstall."""
    original = term.get("sourceRights")
    if isinstance(original, dict) and isinstance(original.get("license"), str) and original["license"].strip():
        return {k: original[k].strip() for k in ("license", "author", "pack", "legacyLicense", "attribution", "licenseUrl", "copyrightHolder", "modifications", "notice")
                if isinstance(original.get(k), str) and original[k].strip()}
    result = {
        "license": _db.declared_license(term.get("license") or pack.get("license")),
        "author": str(term.get("author") or pack.get("author") or ""),
        "pack": str(pack.get("name") or ""),
    }
    licensing = pack.get("licensing") or {}
    for key in ("attribution", "licenseUrl", "copyrightHolder", "modifications", "notice"):
        if licensing.get(key):
            result[key] = str(licensing[key])
    if pack.get("legacyLicense"):
        result["legacyLicense"] = str(pack["legacyLicense"])
    return result


def _migrate_term_rights(conn: sqlite3.Connection) -> None:
    # Old imports and registry entries defaulted to CC BY-SA even when silent.
    missing_pack = "legacy_license" not in {r["name"] for r in conn.execute("PRAGMA table_info(term_packs)")}
    missing_term = "source_rights" not in {r["name"] for r in conn.execute("PRAGMA table_info(terms)")}
    if not missing_pack and not missing_term:
        return
    conn.execute("SAVEPOINT term_rights")
    if missing_pack:
        conn.execute("ALTER TABLE term_packs ADD COLUMN legacy_license TEXT NOT NULL DEFAULT ''")
        conn.execute("""UPDATE term_packs SET legacy_license = license, license = ?
                        WHERE source_type != 'builtin' AND license = 'CC BY-SA 4.0'""", (_db.NO_LICENSE,))
    if missing_term:
        conn.execute("ALTER TABLE terms ADD COLUMN source_rights TEXT NOT NULL DEFAULT '{}'")
    for row in conn.execute("SELECT * FROM term_packs").fetchall():
        rights = _db.source_rights({}, _db._row_to_term_pack(row))
        conn.execute("UPDATE terms SET source_rights = ? WHERE pack_id = ? AND source_rights = '{}'",
                     (json.dumps(rights, ensure_ascii=False), row["id"]))
    for row in conn.execute("SELECT id, cached_index_json FROM term_registries").fetchall():
        packs = json.loads(row["cached_index_json"] or "[]")
        for pack in packs:
            if pack.get("license") == "CC BY-SA 4.0":
                pack["legacyLicense"] = pack["license"]
                pack["license"] = _db.NO_LICENSE
        conn.execute("UPDATE term_registries SET cached_index_json = ? WHERE id = ?",
                     (json.dumps(packs, ensure_ascii=False), row["id"]))
    conn.execute("RELEASE term_rights")


def _migrate_term_market_phase2(conn: sqlite3.Connection) -> None:
    """Idempotently backfill multi-pack membership and personal overrides without full rescan on warm boots."""
    if term_store.get_state_value_in_conn(conn, "market_v2_phase2_done") == "1":
        # Lightweight consistency check: only run backfill if pack-owned terms are missing entries
        missing_entry = conn.execute(
            """
            SELECT 1 FROM terms t
            JOIN term_packs tp ON tp.id = t.pack_id
            WHERE NOT EXISTS(
                SELECT 1 FROM term_pack_entries tpe
                WHERE tpe.pack_id = t.pack_id AND tpe.term_id = t.id
            )
            LIMIT 1
            """
        ).fetchone()
        missing_ov = conn.execute(
            """
            SELECT 1 FROM terms t
            WHERE t.user_edited = 1
              AND NOT EXISTS(SELECT 1 FROM term_overrides ov WHERE ov.term_id = t.id)
            LIMIT 1
            """
        ).fetchone()
        if not missing_entry and not missing_ov:
            return
    now_t = _db._now_ts()
    now_d = _db._now_date()
    conn.execute("SAVEPOINT market_v2_phase2")
    pack_versions = {
        r["id"]: str(r["version"] or "1.0.0")
        for r in conn.execute("SELECT id, version FROM term_packs").fetchall()
    }
    term_rows = conn.execute("SELECT * FROM terms").fetchall()
    for tr in term_rows:
        tkeys = tr.keys()
        pid = tr["pack_id"] if "pack_id" in tkeys else None
        if pid and pid in pack_versions:
            raw_ej = (tr["entry_json"] if "entry_json" in tkeys else "{}") or "{}"
            try:
                emeta = json.loads(raw_ej)
                if not isinstance(emeta, dict):
                    emeta = {}
            except Exception:
                emeta = {}
            ekey = str(emeta.get("id") or "").strip() or str(tr["term_en"] or "").strip().lower()
            srights = (tr["source_rights"] if "source_rights" in tkeys else "{}") or "{}"
            conn.execute(
                """
                INSERT OR IGNORE INTO term_pack_entries (
                    pack_id, term_id, entry_key, source_version, entry_json, source_rights,
                    base_term_en, base_term_zh, base_aliases_json, base_brief_def, base_detail_def,
                    base_domain, base_source_name, base_source_url, base_verified, base_is_ai_generated,
                    added_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    pid,
                    tr["id"],
                    ekey,
                    pack_versions[pid],
                    raw_ej,
                    srights,
                    tr["term_en"],
                    tr["term_zh"],
                    tr["aliases_json"] or "[]",
                    tr["brief_def"],
                    tr["detail_def"] or "",
                    tr["domain"] or "AI / LLM",
                    (tr["source_name"] if "source_name" in tkeys else "") or "",
                    (tr["source_url"] if "source_url" in tkeys else "") or "",
                    int(tr["verified"]) if "verified" in tkeys else 1,
                    int(tr["is_ai_generated"]) if "is_ai_generated" in tkeys else 0,
                    now_t,
                    now_d,
                ),
            )
        if "user_edited" in tkeys and int(tr["user_edited"] or 0):
            conn.execute(
                """
                INSERT OR IGNORE INTO term_overrides (
                    term_id, term_en, term_zh, aliases_json, brief_def, detail_def,
                    domain, source_name, source_url, verified, ignored, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    tr["id"],
                    tr["term_en"],
                    tr["term_zh"],
                    tr["aliases_json"] or "[]",
                    tr["brief_def"],
                    tr["detail_def"] or "",
                    tr["domain"] or "AI / LLM",
                    (tr["source_name"] if "source_name" in tkeys else "") or "",
                    (tr["source_url"] if "source_url" in tkeys else "") or "",
                    int(tr["verified"]) if "verified" in tkeys else 1,
                    int(tr["ignored"]) if "ignored" in tkeys else 0,
                    tr["updated_at"] or now_d,
                ),
            )
    term_store.set_state_value_in_conn(conn, "market_v2_phase2_done", "1")
    conn.execute("RELEASE market_v2_phase2")


def _backup_before_market_v2(conn: sqlite3.Connection) -> None:
    """Capture WAL contents too before persistent schema upgrades. Never replace earlier backups."""
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terms'").fetchone():
        return
    def columns(table: str) -> set[str]:
        return {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
    tables = {
        r["name"]
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    phase1_ready = (
        {"entry_json", "source_rights"} <= columns("terms")
        and {"manifest_json", "legacy_license"} <= columns("term_packs")
    )
    phase2_ready = {
        "term_pack_entries",
        "term_overrides",
        "term_pack_snapshots",
        "paper_word_cache",
        "paper_reindex_queue",
    } <= tables
    v198_ready = term_store.ensure_v198_tables_exist(conn)
    if phase1_ready and phase2_ready and v198_ready:
        return
    directory = _db.DB_PATH.parent / "backups"
    directory.mkdir(exist_ok=True)
    db_size = _db.DB_PATH.stat().st_size if _db.DB_PATH.is_file() else 0
    free_bytes = shutil.disk_usage(directory).free
    if free_bytes < max(16 * 1024 * 1024, db_size * 2):
        raise sqlite3.DatabaseError("可用磁盘空间不足，已中止数据库迁移，原库未修改")
    tag = "pre-v198" if (phase1_ready and phase2_ready) else "pre-market-v2"
    path = directory / f"{_db.DB_PATH.stem}-{tag}-{uuid.uuid4().hex[:12]}.db"
    snapshot = sqlite3.connect(path)
    try:
        conn.backup(snapshot)
        if snapshot.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise sqlite3.DatabaseError("迁移前数据库备份校验失败")
    finally:
        snapshot.close()


def init_db() -> None:
    with _db.get_conn() as conn:
        conn.execute("PRAGMA journal_mode=WAL;")
        _db._backup_before_market_v2(conn)
        conn.executescript(
            """
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS collections (
                id TEXT PRIMARY KEY,
                parent_id TEXT,
                name TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'local',
                external_key TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS papers (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                short_title TEXT NOT NULL,
                authors_json TEXT NOT NULL DEFAULT '[]',
                year INTEGER NOT NULL DEFAULT 2026,
                venue TEXT NOT NULL DEFAULT '',
                arxiv_id TEXT,
                doi TEXT,
                bibtex TEXT NOT NULL DEFAULT '',
                collection_id TEXT NOT NULL,
                tags_json TEXT NOT NULL DEFAULT '[]',
                read_status TEXT NOT NULL DEFAULT 'unread',
                page_count INTEGER NOT NULL DEFAULT 1,
                last_read_page INTEGER NOT NULL DEFAULT 1,
                added_at TEXT NOT NULL,
                file_path TEXT,
                local_file_name TEXT,
                file_hash TEXT,
                full_text_clean TEXT NOT NULL DEFAULT '',
                sections_json TEXT NOT NULL DEFAULT '[]',
                demo_pages_json TEXT,
                term_contexts_json TEXT NOT NULL DEFAULT '{}',
                source TEXT NOT NULL DEFAULT 'local',
                external_key TEXT,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                delete_locked INTEGER NOT NULL DEFAULT 0,
                is_key_paper INTEGER NOT NULL DEFAULT 0,
                is_to_read INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS paper_summaries (
                paper_id TEXT PRIMARY KEY,
                one_liner TEXT NOT NULL DEFAULT '',
                problem TEXT NOT NULL DEFAULT '',
                method TEXT NOT NULL DEFAULT '',
                results TEXT NOT NULL DEFAULT '',
                limitations TEXT NOT NULL DEFAULT '',
                key_term_ids_json TEXT NOT NULL DEFAULT '[]',
                model_used TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS terms (
                id TEXT PRIMARY KEY,
                term_en TEXT NOT NULL,
                aliases_json TEXT NOT NULL DEFAULT '[]',
                term_zh TEXT NOT NULL,
                brief_def TEXT NOT NULL,
                detail_def TEXT NOT NULL DEFAULT '',
                domain TEXT NOT NULL DEFAULT 'AI / LLM',
                origin TEXT NOT NULL DEFAULT 'l1',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS paper_term_occurrences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                paper_id TEXT NOT NULL,
                page_num INTEGER NOT NULL,
                term_id TEXT NOT NULL,
                surface_text TEXT NOT NULL,
                context_note TEXT,
                bboxes_json TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_pto_paper_page
                ON paper_term_occurrences(paper_id, page_num);

            CREATE TABLE IF NOT EXISTS model_providers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                base_url TEXT NOT NULL,
                api_key TEXT NOT NULL DEFAULT '',
                supports_prefix_cache INTEGER NOT NULL DEFAULT 0,
                models_json TEXT NOT NULL DEFAULT '[]',
                custom_headers_json TEXT NOT NULL DEFAULT '[]',
                status TEXT NOT NULL DEFAULT 'connected'
            );

            CREATE TABLE IF NOT EXISTS task_routes (
                task_key TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                description TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                model_name TEXT NOT NULL,
                temperature REAL NOT NULL DEFAULT 0.2
            );

            CREATE TABLE IF NOT EXISTS paper_formula_notes (
                id TEXT PRIMARY KEY,
                paper_id TEXT NOT NULL,
                page_num INTEGER NOT NULL DEFAULT 1,
                image_data_url TEXT,
                latex TEXT NOT NULL DEFAULT '',
                explanation TEXT NOT NULL DEFAULT '',
                model_used TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS paper_page_bookmarks (
                id TEXT PRIMARY KEY,
                paper_id TEXT NOT NULL,
                page_num INTEGER NOT NULL,
                label TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                UNIQUE(paper_id, page_num),
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_ppb_paper_page
                ON paper_page_bookmarks(paper_id, page_num);

            CREATE TABLE IF NOT EXISTS llm_usage (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              created_at TEXT NOT NULL,            -- UTC ISO8601
              task_key TEXT NOT NULL,              -- summary / term_l3 / translate / explain / vision_formula / classify / mindmap
              provider_id TEXT, provider_type TEXT, model TEXT,
              paper_id TEXT,
              stream INTEGER NOT NULL DEFAULT 0,
              prompt_tokens INTEGER, completion_tokens INTEGER,
              cached_tokens INTEGER, reasoning_tokens INTEGER,
              usage_source TEXT NOT NULL,          -- reported / none
              latency_ms INTEGER, ok INTEGER NOT NULL, error_kind TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_llm_usage_time ON llm_usage(created_at);
            CREATE INDEX IF NOT EXISTS idx_llm_usage_task ON llm_usage(task_key, created_at);
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS paper_collections (
                paper_id TEXT NOT NULL,
                collection_id TEXT NOT NULL,
                added_at TEXT NOT NULL,
                PRIMARY KEY (paper_id, collection_id),
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE,
                FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_pc_collection
                ON paper_collections(collection_id);

            CREATE TABLE IF NOT EXISTS classification_rules (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                pattern TEXT NOT NULL,
                match_fields TEXT NOT NULL DEFAULT 'title,abstract,tags,venue',
                is_regex INTEGER NOT NULL DEFAULT 0,
                collection_ids_json TEXT NOT NULL DEFAULT '[]',
                add_tags_json TEXT NOT NULL DEFAULT '[]',
                priority INTEGER NOT NULL DEFAULT 100,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS saved_filters (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                filter_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(
                paper_id UNINDEXED,
                title,
                authors,
                abstract_text,
                summary_text,
                full_text,
                tokenize='unicode61'
            );

            CREATE INDEX IF NOT EXISTS idx_pfn_paper
                ON paper_formula_notes(paper_id);

            CREATE TABLE IF NOT EXISTS term_packs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'AI',
                domain TEXT NOT NULL DEFAULT 'AI / LLM',
                version TEXT NOT NULL DEFAULT '1.0.0',
                author TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                source_type TEXT NOT NULL DEFAULT 'builtin',
                source_url TEXT NOT NULL DEFAULT '',
                registry_id TEXT,
                license TEXT NOT NULL DEFAULT 'NOASSERTION',
                enabled INTEGER NOT NULL DEFAULT 1,
                bound_collection_ids_json TEXT NOT NULL DEFAULT '[]',
                term_count INTEGER NOT NULL DEFAULT 0,
                installed_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS term_registries (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                url TEXT NOT NULL UNIQUE,
                enabled INTEGER NOT NULL DEFAULT 1,
                last_fetched_at TEXT,
                last_error TEXT NOT NULL DEFAULT '',
                cached_index_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS paper_annotations (
                id TEXT PRIMARY KEY,
                paper_id TEXT NOT NULL,
                page_num INTEGER NOT NULL,
                color TEXT NOT NULL DEFAULT 'amber',
                quote TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '',
                rects_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_pann_paper_page
                ON paper_annotations(paper_id, page_num);

            CREATE TABLE IF NOT EXISTS paper_notations (
                id TEXT PRIMARY KEY,
                paper_id TEXT NOT NULL,
                symbol TEXT NOT NULL,
                definition TEXT NOT NULL,
                page_num INTEGER NOT NULL DEFAULT 1,
                source_sentence TEXT NOT NULL DEFAULT '',
                is_manual INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_pnot_paper
                ON paper_notations(paper_id);

            CREATE TABLE IF NOT EXISTS literature_matrices (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                collection_id TEXT,
                preset_id TEXT NOT NULL DEFAULT 'general',
                columns_json TEXT NOT NULL DEFAULT '[]',
                paper_ids_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS matrix_cells (
                matrix_id TEXT NOT NULL,
                paper_id TEXT NOT NULL,
                column_id TEXT NOT NULL,
                value TEXT NOT NULL DEFAULT '—',
                page_num INTEGER,
                quote TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'empty',
                verified INTEGER NOT NULL DEFAULT 0,
                model_used TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                PRIMARY KEY (matrix_id, paper_id, column_id),
                FOREIGN KEY (matrix_id) REFERENCES literature_matrices(id) ON DELETE CASCADE,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_mc_matrix
                ON matrix_cells(matrix_id);

            CREATE TABLE IF NOT EXISTS term_pack_entries (
                pack_id TEXT NOT NULL,
                term_id TEXT NOT NULL,
                entry_key TEXT NOT NULL DEFAULT '',
                source_version TEXT NOT NULL DEFAULT '',
                entry_json TEXT NOT NULL DEFAULT '{}',
                source_rights TEXT NOT NULL DEFAULT '{}',
                base_term_en TEXT NOT NULL DEFAULT '',
                base_term_zh TEXT NOT NULL DEFAULT '',
                base_aliases_json TEXT NOT NULL DEFAULT '[]',
                base_brief_def TEXT NOT NULL DEFAULT '',
                base_detail_def TEXT NOT NULL DEFAULT '',
                base_domain TEXT NOT NULL DEFAULT '',
                base_source_name TEXT NOT NULL DEFAULT '',
                base_source_url TEXT NOT NULL DEFAULT '',
                base_verified INTEGER NOT NULL DEFAULT 1,
                base_is_ai_generated INTEGER NOT NULL DEFAULT 0,
                added_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (pack_id, term_id),
                FOREIGN KEY (pack_id) REFERENCES term_packs(id) ON DELETE CASCADE,
                FOREIGN KEY (term_id) REFERENCES terms(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_tpe_term
                ON term_pack_entries(term_id);

            CREATE INDEX IF NOT EXISTS idx_tpe_pack_key
                ON term_pack_entries(pack_id, entry_key);

            CREATE TABLE IF NOT EXISTS term_overrides (
                term_id TEXT PRIMARY KEY,
                term_en TEXT,
                term_zh TEXT,
                aliases_json TEXT,
                brief_def TEXT,
                detail_def TEXT,
                domain TEXT,
                source_name TEXT,
                source_url TEXT,
                verified INTEGER,
                ignored INTEGER,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (term_id) REFERENCES terms(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS term_pack_snapshots (
                id TEXT PRIMARY KEY,
                pack_id TEXT NOT NULL,
                version TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT 'install',
                manifest_json TEXT NOT NULL DEFAULT '{}',
                entries_json TEXT NOT NULL DEFAULT '[]',
                bound_collection_ids_json TEXT NOT NULL DEFAULT '[]',
                term_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_tps_pack_created
                ON term_pack_snapshots(pack_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS paper_word_cache (
                paper_id TEXT PRIMARY KEY,
                file_hash TEXT NOT NULL DEFAULT '',
                pages_words_blob BLOB NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS paper_reindex_queue (
                paper_id TEXT PRIMARY KEY,
                mode TEXT NOT NULL DEFAULT 'incremental',
                added_term_ids_json TEXT NOT NULL DEFAULT '[]',
                removed_term_ids_json TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL,
                FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_pto_term
                ON paper_term_occurrences(term_id);
            """
        )

        # Keep original annotation coordinates even when another color cuts
        # through the highlight. NULL means the whole original area is painted.
        if "highlight_rects_json" not in {r["name"] for r in conn.execute("PRAGMA table_info(paper_annotations)")}:
            conn.execute("ALTER TABLE paper_annotations ADD COLUMN highlight_rects_json TEXT")

        # Idempotent schema migrations for collections, papers & terms
        term_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(terms)").fetchall()
        }
        if "pack_id" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN pack_id TEXT")
        if "source_name" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN source_name TEXT NOT NULL DEFAULT ''")
        if "source_url" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN source_url TEXT NOT NULL DEFAULT ''")
        if "verified" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN verified INTEGER NOT NULL DEFAULT 1")
        if "is_ai_generated" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN is_ai_generated INTEGER NOT NULL DEFAULT 0")
        if "ignored" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0")
        if "user_edited" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN user_edited INTEGER NOT NULL DEFAULT 0")

        _db._migrate_term_rights(conn)
        if "entry_json" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN entry_json TEXT NOT NULL DEFAULT '{}'")
        if "manifest_json" not in {r["name"] for r in conn.execute("PRAGMA table_info(term_packs)")}:
            conn.execute("ALTER TABLE term_packs ADD COLUMN manifest_json TEXT NOT NULL DEFAULT '{}'")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_terms_lower_en ON terms(LOWER(term_en))")
        term_store.init_v198_schema(conn)
        _db._migrate_term_market_phase2(conn)

        existing_net = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'network_config'"
        ).fetchone()
        if not existing_net:
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES ('network_config', ?)",
                (json.dumps({"mode": "auto", "proxyUrl": ""}, ensure_ascii=False),),
            )

        col_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(collections)").fetchall()
        }
        if "sort_order" not in col_cols:
            conn.execute("ALTER TABLE collections ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")

        paper_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(papers)").fetchall()
        }
        if "terms_indexed" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN terms_indexed INTEGER NOT NULL DEFAULT 1")
        if "zotero_pdf_key" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN zotero_pdf_key TEXT")
        if "zotero_note_key" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN zotero_note_key TEXT")
        if "abstract_text" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN abstract_text TEXT NOT NULL DEFAULT ''")
        if "collection_locked" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN collection_locked INTEGER NOT NULL DEFAULT 0")
        if "deleted_at" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN deleted_at TEXT")
        if "notations_extracted" not in paper_cols:
            conn.execute(
                "ALTER TABLE papers ADD COLUMN notations_extracted INTEGER NOT NULL DEFAULT 0"
            )
        if "is_pinned" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0")
        if "delete_locked" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN delete_locked INTEGER NOT NULL DEFAULT 0")
        if "is_key_paper" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN is_key_paper INTEGER NOT NULL DEFAULT 0")
        if "is_to_read" not in paper_cols:
            conn.execute("ALTER TABLE papers ADD COLUMN is_to_read INTEGER NOT NULL DEFAULT 0")

        provider_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(model_providers)").fetchall()
        }
        if "custom_headers_json" not in provider_cols:
            conn.execute(
                "ALTER TABLE model_providers ADD COLUMN custom_headers_json TEXT NOT NULL DEFAULT '[]'"
            )

        # Seed default Zotero configuration if absent
        existing_zot = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'zotero_config'"
        ).fetchone()
        if not existing_zot:
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES ('zotero_config', ?)",
                (json.dumps(_db.DEFAULT_ZOTERO_CONFIG, ensure_ascii=False),),
            )

        # Idempotent seeding
        if conn.execute("SELECT COUNT(*) FROM collections").fetchone()[0] == 0:
            for col in INITIAL_COLLECTIONS:
                conn.execute(
                    "INSERT INTO collections (id, parent_id, name, source, created_at) VALUES (?, ?, ?, ?, ?)",
                    (col["id"], col["parentId"], col["name"], col["source"], _db._now_date()),
                )

        if conn.execute("SELECT COUNT(*) FROM terms").fetchone()[0] == 0:
            for t in SEED_TERMS:
                conn.execute(
                    """
                    INSERT INTO terms (id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        t["id"],
                        t["termEn"],
                        json.dumps(t["aliases"], ensure_ascii=False),
                        t["termZh"],
                        t["briefDef"],
                        t["detailDef"],
                        t["domain"],
                        t["origin"],
                        t["updatedAt"],
                    ),
                )

        if conn.execute("SELECT COUNT(*) FROM model_providers").fetchone()[0] == 0:
            for p in INITIAL_PROVIDERS:
                conn.execute(
                    """
                    INSERT INTO model_providers (id, name, type, base_url, api_key, supports_prefix_cache, models_json, status)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        p["id"],
                        p["name"],
                        p["type"],
                        p["baseUrl"],
                        p["apiKey"],
                        1 if p["supportsPrefixCache"] else 0,
                        json.dumps(p["models"], ensure_ascii=False),
                        p["status"],
                    ),
                )

        # Idempotent migration: ensure all newly introduced task routes (e.g., vision_formula, mindmap) exist in existing DBs
        summary_route_row = conn.execute(
            "SELECT provider_id, model_name FROM task_routes WHERE task_key = 'summary'"
        ).fetchone()
        for r in INITIAL_TASK_ROUTES:
            provider_id = r["providerId"]
            model_name = r["modelName"]
            if r["taskKey"] == "mindmap" and summary_route_row is not None:
                provider_id = str(summary_route_row["provider_id"] or provider_id)
                model_name = str(summary_route_row["model_name"] or model_name)
            conn.execute(
                """
                INSERT OR IGNORE INTO task_routes (task_key, label, description, provider_id, model_name, temperature)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    r["taskKey"],
                    r["label"],
                    r["description"],
                    provider_id,
                    model_name,
                    r["temperature"],
                ),
            )

        if conn.execute("SELECT COUNT(*) FROM papers").fetchone()[0] == 0:
            for paper in INITIAL_DEMO_PAPERS:
                demo_text = _db._extract_demo_text(paper)
                conn.execute(
                    """
                    INSERT INTO papers (
                        id, title, short_title, authors_json, year, venue, arxiv_id, doi, bibtex,
                        collection_id, tags_json, read_status, page_count, last_read_page, added_at,
                        file_path, local_file_name, file_hash, full_text_clean, sections_json,
                        demo_pages_json, term_contexts_json, source
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local')
                    """,
                    (
                        paper["id"],
                        paper["title"],
                        paper["shortTitle"],
                        json.dumps(paper["authors"], ensure_ascii=False),
                        paper["year"],
                        paper["venue"],
                        paper.get("arxivId"),
                        paper.get("doi"),
                        paper["bibtex"],
                        paper["collectionId"],
                        json.dumps(paper["tags"], ensure_ascii=False),
                        paper["readStatus"],
                        paper["pageCount"],
                        paper["lastReadPage"],
                        paper["addedAt"],
                        None,
                        None,
                        None,
                        demo_text,
                        "[]",
                        json.dumps(paper.get("demoPages"), ensure_ascii=False),
                        json.dumps(paper.get("termContexts", {}), ensure_ascii=False),
                    ),
                )
                s = paper["summary"]
                conn.execute(
                    """
                    INSERT INTO paper_summaries (
                        paper_id, one_liner, problem, method, results, limitations,
                        key_term_ids_json, model_used, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        paper["id"],
                        s["oneLiner"],
                        s["problem"],
                        s["method"],
                        s["results"],
                        s["limitations"],
                        json.dumps(s["keyTermIds"], ensure_ascii=False),
                        s["modelUsed"],
                        s["updatedAt"],
                    ),
                )
        else:
            # Idempotent upgrade of built-in demo paper formulas & summary math to LaTeX in existing DBs
            for paper in INITIAL_DEMO_PAPERS:
                existing_row = conn.execute(
                    "SELECT demo_pages_json FROM papers WHERE id = ?", (paper["id"],)
                ).fetchone()
                if existing_row and existing_row["demo_pages_json"]:
                    raw_demo = existing_row["demo_pages_json"]
                    if any(old in raw_demo for old in ("softmax(Q Kᵀ", "L_DPO(π_θ", "⟨ f_q")):
                        conn.execute(
                            "UPDATE papers SET demo_pages_json = ?, full_text_clean = ? WHERE id = ?",
                            (
                                json.dumps(paper.get("demoPages"), ensure_ascii=False),
                                _db._extract_demo_text(paper),
                                paper["id"],
                            ),
                        )
                        s = paper["summary"]
                        conn.execute(
                            """
                            UPDATE paper_summaries SET
                                one_liner = ?, problem = ?, method = ?
                            WHERE paper_id = ? AND model_used LIKE '示例导读%'
                            """,
                            (s["oneLiner"], s["problem"], s["method"], paper["id"]),
                        )

        # Backfill paper_collections from legacy papers.collection_id (idempotent)
        now_d = _db._now_date()
        valid_cids = {
            r["id"]
            for r in conn.execute("SELECT id FROM collections WHERE id != 'col-all'").fetchall()
        }
        for prow in conn.execute("SELECT id, collection_id FROM papers").fetchall():
            cid = str(prow["collection_id"] or "").strip()
            if cid and cid in valid_cids:
                conn.execute(
                    "INSERT OR IGNORE INTO paper_collections (paper_id, collection_id, added_at) VALUES (?, ?, ?)",
                    (prow["id"], cid, now_d),
                )

        # Auto-purge trashed items older than 30 days (safe: never deletes Zotero source PDFs)
        cutoff = (datetime.now() - timedelta(days=30)).strftime("%Y-%m-%d %H:%M")
        expired_ids = [
            r["id"]
            for r in conn.execute(
                "SELECT id FROM papers WHERE deleted_at IS NOT NULL AND deleted_at < ? AND COALESCE(delete_locked, 0) = 0",
                (cutoff,),
            ).fetchall()
        ]
        for eid in expired_ids:
            _db._hard_delete_paper_in_conn(conn, eid)

        # Backfill FTS5 index for active papers missing from papers_fts
        indexed_fts_ids = {
            r["paper_id"] for r in conn.execute("SELECT paper_id FROM papers_fts").fetchall()
        }
        for prow in conn.execute(
            "SELECT id FROM papers WHERE deleted_at IS NULL"
        ).fetchall():
            if prow["id"] not in indexed_fts_ids:
                _db._sync_paper_fts_in_conn(conn, prow["id"])

        # Encrypt legacy plaintext API keys at rest via OS DPAPI (transparent & idempotent)
        _db._migrate_plaintext_secrets_in_conn(conn)

        # Paper learning notes / translation cache: schema + versioned idempotent migration
        _db._ensure_learning_schema(conn)
        _db._migrate_learning_schema_in_conn(conn)
        conn.execute("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (5, ?)", (_db._iso_now(),))
        conn.execute("DELETE FROM llm_usage WHERE created_at < strftime('%Y-%m-%dT%H:%M:%S', 'now', '-365 days')")


        # v1.9.8 search keys / FTS5 backfill (chunked & idempotent)
        term_store.backfill_search_index_in_conn(conn)
        from ..services.path_rebase import remember
        remember(conn, _db.DB_PATH.parent)


def _extract_demo_text(paper: dict[str, Any]) -> str:
    parts = [paper["title"]]
    for pg in paper.get("demoPages") or []:
        for col in (pg.get("leftCol", []) + pg.get("rightCol", [])):
            parts.append(col.get("heading", ""))
            parts.extend(col.get("paragraphs", []))
            if col.get("formula"):
                parts.append(col["formula"])
    return "\n\n".join(parts)


