from __future__ import annotations

import json
import hashlib
import re
import sqlite3
import uuid
import zlib
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .config import DB_PATH, PDF_DIR
from .services import custom_headers, secret_store
from .seed_data import (
    INITIAL_COLLECTIONS,
    INITIAL_DEMO_PAPERS,
    INITIAL_PROVIDERS,
    INITIAL_TASK_ROUTES,
    SEED_TERMS,
)


def _now_date() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _now_ts() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


@contextmanager
def get_conn():
    conn = sqlite3.connect(DB_PATH, timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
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
    return (value.strip() or NO_LICENSE) if isinstance(value, str) else NO_LICENSE


def source_rights(term: dict, pack: dict) -> dict[str, str]:
    """Record upstream terms at import time, even after editing or uninstall."""
    original = term.get("sourceRights")
    if isinstance(original, dict) and isinstance(original.get("license"), str) and original["license"].strip():
        return {k: original[k].strip() for k in ("license", "author", "pack", "legacyLicense", "attribution", "licenseUrl", "copyrightHolder")
                if isinstance(original.get(k), str) and original[k].strip()}
    result = {
        "license": declared_license(term.get("license") or pack.get("license")),
        "author": str(term.get("author") or pack.get("author") or ""),
        "pack": str(pack.get("name") or ""),
    }
    licensing = pack.get("licensing") or {}
    for key in ("attribution", "licenseUrl", "copyrightHolder"):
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
                        WHERE source_type != 'builtin' AND license = 'CC BY-SA 4.0'""", (NO_LICENSE,))
    if missing_term:
        conn.execute("ALTER TABLE terms ADD COLUMN source_rights TEXT NOT NULL DEFAULT '{}'")
    for row in conn.execute("SELECT * FROM term_packs").fetchall():
        rights = source_rights({}, _row_to_term_pack(row))
        conn.execute("UPDATE terms SET source_rights = ? WHERE pack_id = ? AND source_rights = '{}'",
                     (json.dumps(rights, ensure_ascii=False), row["id"]))
    for row in conn.execute("SELECT id, cached_index_json FROM term_registries").fetchall():
        packs = json.loads(row["cached_index_json"] or "[]")
        for pack in packs:
            if pack.get("license") == "CC BY-SA 4.0":
                pack["legacyLicense"] = pack["license"]
                pack["license"] = NO_LICENSE
        conn.execute("UPDATE term_registries SET cached_index_json = ? WHERE id = ?",
                     (json.dumps(packs, ensure_ascii=False), row["id"]))
    conn.execute("RELEASE term_rights")


def _migrate_term_market_phase2(conn: sqlite3.Connection) -> None:
    """Idempotently backfill multi-pack membership and personal overrides."""
    now_t = _now_ts()
    now_d = _now_date()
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
    conn.execute("RELEASE market_v2_phase2")


def _backup_before_market_v2(conn: sqlite3.Connection) -> None:
    """Capture WAL contents too. Never replace a user's earlier snapshot."""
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
    if phase1_ready and phase2_ready:
        return
    directory = DB_PATH.parent / "backups"
    directory.mkdir(exist_ok=True)
    path = directory / f"{DB_PATH.stem}-pre-market-v2-{uuid.uuid4().hex[:12]}.db"
    snapshot = sqlite3.connect(path)
    try:
        conn.backup(snapshot)
        if snapshot.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise sqlite3.DatabaseError("迁移前数据库备份校验失败")
    finally:
        snapshot.close()


def init_db() -> None:
    with get_conn() as conn:
        _backup_before_market_v2(conn)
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

        _migrate_term_rights(conn)
        if "entry_json" not in term_cols:
            conn.execute("ALTER TABLE terms ADD COLUMN entry_json TEXT NOT NULL DEFAULT '{}'")
        if "manifest_json" not in {r["name"] for r in conn.execute("PRAGMA table_info(term_packs)")}:
            conn.execute("ALTER TABLE term_packs ADD COLUMN manifest_json TEXT NOT NULL DEFAULT '{}'")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_terms_lower_en ON terms(LOWER(term_en))")
        _migrate_term_market_phase2(conn)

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
                (json.dumps(DEFAULT_ZOTERO_CONFIG, ensure_ascii=False),),
            )

        # Idempotent seeding
        if conn.execute("SELECT COUNT(*) FROM collections").fetchone()[0] == 0:
            for col in INITIAL_COLLECTIONS:
                conn.execute(
                    "INSERT INTO collections (id, parent_id, name, source, created_at) VALUES (?, ?, ?, ?, ?)",
                    (col["id"], col["parentId"], col["name"], col["source"], _now_date()),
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
                demo_text = _extract_demo_text(paper)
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
                                _extract_demo_text(paper),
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
        now_d = _now_date()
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
            _hard_delete_paper_in_conn(conn, eid)

        # Backfill FTS5 index for active papers missing from papers_fts
        indexed_fts_ids = {
            r["paper_id"] for r in conn.execute("SELECT paper_id FROM papers_fts").fetchall()
        }
        for prow in conn.execute(
            "SELECT id FROM papers WHERE deleted_at IS NULL"
        ).fetchall():
            if prow["id"] not in indexed_fts_ids:
                _sync_paper_fts_in_conn(conn, prow["id"])

        # Encrypt legacy plaintext API keys at rest via OS DPAPI (transparent & idempotent)
        _migrate_plaintext_secrets_in_conn(conn)

        # Paper learning notes / translation cache: schema + versioned idempotent migration
        _ensure_learning_schema(conn)
        _migrate_learning_schema_in_conn(conn)


def _extract_demo_text(paper: dict[str, Any]) -> str:
    parts = [paper["title"]]
    for pg in paper.get("demoPages") or []:
        for col in (pg.get("leftCol", []) + pg.get("rightCol", [])):
            parts.append(col.get("heading", ""))
            parts.extend(col.get("paragraphs", []))
            if col.get("formula"):
                parts.append(col["formula"])
    return "\n\n".join(parts)


# ---------- Row Serializers ----------

def _row_to_collection(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "parentId": row["parent_id"],
        "name": row["name"],
        "source": row["source"],
        "externalKey": row["external_key"],
        "sortOrder": row["sort_order"] if "sort_order" in row.keys() else 0,
    }


def _load_term_relations_in_conn(
    conn: sqlite3.Connection, term_ids: list[str] | None = None
) -> tuple[dict[str, list[str]], set[str]]:
    pack_map: dict[str, list[str]] = {}
    override_set: set[str] = set()
    if term_ids is None:
        for r in conn.execute("SELECT pack_id, term_id FROM term_pack_entries ORDER BY rowid ASC").fetchall():
            pack_map.setdefault(r["term_id"], []).append(r["pack_id"])
        for r in conn.execute("SELECT term_id FROM term_overrides").fetchall():
            override_set.add(r["term_id"])
    elif term_ids:
        placeholders = ",".join("?" for _ in term_ids)
        for r in conn.execute(
            f"SELECT pack_id, term_id FROM term_pack_entries WHERE term_id IN ({placeholders}) ORDER BY rowid ASC",
            tuple(term_ids),
        ).fetchall():
            pack_map.setdefault(r["term_id"], []).append(r["pack_id"])
        for r in conn.execute(
            f"SELECT term_id FROM term_overrides WHERE term_id IN ({placeholders})",
            tuple(term_ids),
        ).fetchall():
            override_set.add(r["term_id"])
    return pack_map, override_set


def _list_terms_in_conn(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    pack_map, override_set = _load_term_relations_in_conn(conn)
    return [
        _row_to_term(
            r,
            pack_ids=pack_map.get(r["id"]),
            has_override=r["id"] in override_set,
        )
        for r in conn.execute("SELECT * FROM terms ORDER BY rowid DESC")
    ]


def _is_term_user_edited_in_conn(conn: sqlite3.Connection, term_row: sqlite3.Row) -> bool:
    tkeys = term_row.keys()
    if "user_edited" in tkeys and bool(term_row["user_edited"]):
        return True
    ov = conn.execute(
        """
        SELECT 1 FROM term_overrides
        WHERE term_id = ?
          AND (
              term_en IS NOT NULL OR term_zh IS NOT NULL OR aliases_json IS NOT NULL
              OR brief_def IS NOT NULL OR detail_def IS NOT NULL OR domain IS NOT NULL
              OR source_name IS NOT NULL OR source_url IS NOT NULL
          )
        """,
        (term_row["id"],),
    ).fetchone()
    return bool(ov)


def _row_to_term(
    row: sqlite3.Row,
    *,
    include_metadata: bool = False,
    pack_ids: list[str] | None = None,
    has_override: bool | None = None,
) -> dict[str, Any]:
    keys = row.keys()
    raw_entry_json = row["entry_json"] if "entry_json" in keys else "{}"
    try:
        entry_meta = json.loads(raw_entry_json or "{}")
        if not isinstance(entry_meta, dict):
            entry_meta = {}
    except Exception:
        entry_meta = {}
    primary_pack_id = row["pack_id"] if "pack_id" in keys else None
    resolved_pack_ids = (
        list(dict.fromkeys(p for p in pack_ids if p))
        if pack_ids is not None
        else ([primary_pack_id] if primary_pack_id else [])
    )
    if primary_pack_id and primary_pack_id not in resolved_pack_ids:
        resolved_pack_ids.insert(0, primary_pack_id)
    user_edited = bool(row["user_edited"]) if "user_edited" in keys else False
    override_flag = bool(has_override) if has_override is not None else user_edited
    return {
        "id": row["id"],
        "termEn": row["term_en"],
        "aliases": json.loads(row["aliases_json"] or "[]"),
        "termZh": row["term_zh"],
        "briefDef": row["brief_def"],
        "detailDef": row["detail_def"],
        "domain": row["domain"],
        "origin": row["origin"],
        **({"entryMetadata": entry_meta} if include_metadata else {}),
        "matching": entry_meta.get("matching") if isinstance(entry_meta.get("matching"), dict) else {},
        "formula": str(entry_meta.get("formula") or ""),
        "relatedTerms": list(entry_meta.get("relatedTerms") or []) if isinstance(entry_meta.get("relatedTerms"), list) else [],
        "sources": list(entry_meta.get("sources") or []) if isinstance(entry_meta.get("sources"), list) else [],
        "sourceRights": json.loads(row["source_rights"]) if "source_rights" in keys else {},
        "packId": primary_pack_id,
        "packIds": resolved_pack_ids,
        "sourceName": (row["source_name"] or "") if "source_name" in keys else "",
        "sourceUrl": (row["source_url"] or "") if "source_url" in keys else "",
        "verified": bool(row["verified"]) if "verified" in keys else True,
        "isAiGenerated": bool(row["is_ai_generated"]) if "is_ai_generated" in keys else False,
        "ignored": bool(row["ignored"]) if "ignored" in keys else False,
        "userEdited": user_edited,
        "hasPersonalOverride": override_flag,
        "updatedAt": row["updated_at"],
    }


def _row_to_term_pack(row: sqlite3.Row) -> dict[str, Any]:
    return {
        **(json.loads(row["manifest_json"]) if "manifest_json" in row.keys() else {}),
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "domain": row["domain"],
        "version": row["version"],
        "author": row["author"],
        "description": row["description"],
        "sourceType": row["source_type"],
        "sourceUrl": row["source_url"],
        "registryId": row["registry_id"],
        "license": row["license"],
        "legacyLicense": row["legacy_license"],
        "enabled": bool(row["enabled"]),
        "boundCollectionIds": json.loads(row["bound_collection_ids_json"] or "[]"),
        "termCount": row["term_count"],
        "installedAt": row["installed_at"],
        "updatedAt": row["updated_at"],
    }


def _row_to_term_registry(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "url": row["url"],
        "enabled": bool(row["enabled"]),
        "lastFetchedAt": row["last_fetched_at"],
        "lastError": row["last_error"] or "",
        "cachedPacks": json.loads(row["cached_index_json"] or "[]"),
        "createdAt": row["created_at"],
    }


LOCAL_PROVIDER_TYPES = ("ollama", "local")
BUILTIN_PROVIDER_IDS = ("prov-deepseek", "prov-ollama")


def _is_local_provider_type(ptype: str | None) -> bool:
    return (ptype or "").strip().lower() in LOCAL_PROVIDER_TYPES


def _row_to_provider(row: sqlite3.Row, *, include_secret: bool = True) -> dict[str, Any]:
    raw_stored = str(row["api_key"] or "")
    plain = secret_store.decrypt_secret(raw_stored)
    ptype = row["type"]
    has_key = True if _is_local_provider_type(ptype) else bool(plain.strip())
    try:
        raw_headers = str(row["custom_headers_json"] or "[]")
    except (IndexError, KeyError):
        raw_headers = "[]"
    public_headers, plain_headers = custom_headers.to_public_headers(
        custom_headers.parse_stored_headers(raw_headers)
    )
    out: dict[str, Any] = {
        "id": row["id"],
        "name": row["name"],
        "type": ptype,
        "baseUrl": row["base_url"],
        "apiKey": plain if include_secret else "",
        "hasApiKey": has_key,
        "apiKeyMasked": secret_store.mask_secret(plain),
        "keyEncrypted": secret_store.is_encrypted_value(raw_stored),
        "supportsPrefixCache": bool(row["supports_prefix_cache"]),
        "models": json.loads(row["models_json"] or "[]"),
        "customHeaders": public_headers,
        "status": row["status"],
    }
    if include_secret:
        # Internal-only plaintext map used by llm_router / probing. Stripped by redact_provider().
        out["customHeadersPlain"] = plain_headers
    return out


def redact_provider(prov: dict[str, Any]) -> dict[str, Any]:
    out = dict(prov)
    out.pop("customHeadersPlain", None)
    raw = str(out.get("apiKey") or "")
    if "hasApiKey" not in out:
        out["hasApiKey"] = True if _is_local_provider_type(out.get("type")) else bool(raw.strip())
    if "apiKeyMasked" not in out:
        out["apiKeyMasked"] = secret_store.mask_secret(raw)
    out["apiKey"] = ""
    return out


def redact_zotero_config(cfg: dict[str, Any]) -> dict[str, Any]:
    out = dict(cfg)
    raw = str(out.get("apiKey") or "")
    if "hasApiKey" not in out:
        out["hasApiKey"] = bool(raw.strip())
    if "apiKeyMasked" not in out:
        out["apiKeyMasked"] = secret_store.mask_secret(raw)
    out["apiKey"] = ""
    return out


def _migrate_plaintext_secrets_in_conn(conn: sqlite3.Connection) -> None:
    """Encrypt legacy plaintext API keys at rest when OS DPAPI is available."""
    if not secret_store.is_dpapi_supported():
        return
    rows = conn.execute("SELECT id, type, api_key FROM model_providers").fetchall()
    for r in rows:
        raw = str(r["api_key"] or "").strip()
        if (
            not raw
            or r["type"] == "ollama"
            or (_is_local_provider_type(r["type"]) and raw.lower() in {"ollama", "local", "none"})
            or secret_store.is_encrypted_value(raw)
        ):
            continue
        enc = secret_store.encrypt_secret(raw)
        if enc != raw:
            conn.execute(
                "UPDATE model_providers SET api_key = ? WHERE id = ?",
                (enc, r["id"]),
            )
    zrow = conn.execute(
        "SELECT value FROM app_settings WHERE key = 'zotero_config'"
    ).fetchone()
    if zrow:
        try:
            zdata = json.loads(zrow["value"] or "{}")
        except json.JSONDecodeError:
            zdata = {}
        zraw = str(zdata.get("apiKey") or "").strip()
        if zraw and not secret_store.is_encrypted_value(zraw):
            zenc = secret_store.encrypt_secret(zraw)
            if zenc != zraw:
                zdata["apiKey"] = zenc
                conn.execute(
                    "UPDATE app_settings SET value = ? WHERE key = 'zotero_config'",
                    (json.dumps(zdata, ensure_ascii=False),),
                )


def _row_to_route(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "taskKey": row["task_key"],
        "label": row["label"],
        "description": row["description"],
        "providerId": row["provider_id"],
        "modelName": row["model_name"],
        "temperature": row["temperature"],
    }


def _row_to_formula_note(row: sqlite3.Row, include_image: bool = True) -> dict[str, Any]:
    keys = row.keys()
    anchor: dict[str, Any] = {}
    symbols: list[Any] = []
    try:
        anchor = json.loads(row["anchor_json"] or "{}") if "anchor_json" in keys else {}
    except (ValueError, TypeError):
        anchor = {}
    try:
        symbols = json.loads(row["symbols_json"] or "[]") if "symbols_json" in keys else []
    except (ValueError, TypeError):
        symbols = []
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "pageNum": row["page_num"],
        "imageDataUrl": row["image_data_url"] if include_image else None,
        "latex": row["latex"],
        "explanation": row["explanation"],
        "modelUsed": row["model_used"],
        "createdAt": row["created_at"],
        "sourceKey": (row["source_key"] or f"formula:{row['id']}") if "source_key" in keys else f"formula:{row['id']}",
        "anchor": anchor if isinstance(anchor, dict) else {},
        "symbols": symbols if isinstance(symbols, list) else [],
        "updatedAt": ((row["updated_at"] if "updated_at" in keys else "") or row["created_at"]),
    }


def _row_to_rule(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "pattern": row["pattern"],
        "matchFields": [f.strip() for f in str(row["match_fields"] or "").split(",") if f.strip()],
        "isRegex": bool(row["is_regex"]),
        "collectionIds": json.loads(row["collection_ids_json"] or "[]"),
        "addTags": json.loads(row["add_tags_json"] or "[]"),
        "priority": row["priority"],
        "enabled": bool(row["enabled"]),
        "createdAt": row["created_at"],
    }


def _row_to_saved_filter(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "filter": json.loads(row["filter_json"] or "{}"),
        "createdAt": row["created_at"],
    }


def _row_to_paper(
    row: sqlite3.Row,
    summary_row: sqlite3.Row | None,
    formula_notes: list[dict[str, Any]] | None = None,
    collection_ids: list[str] | None = None,
    lightweight: bool = False,
    page_bookmark_count: int = 0,
) -> dict[str, Any]:
    summary = (
        {
            "oneLiner": summary_row["one_liner"],
            "problem": summary_row["problem"],
            "method": summary_row["method"],
            "results": summary_row["results"],
            "limitations": summary_row["limitations"],
            "keyTermIds": json.loads(summary_row["key_term_ids_json"] or "[]"),
            "modelUsed": summary_row["model_used"],
            "updatedAt": summary_row["updated_at"],
        }
        if summary_row
        else {
            "oneLiner": "暂未生成中文导读。",
            "problem": "",
            "method": "",
            "results": "",
            "limitations": "",
            "keyTermIds": [],
            "modelUsed": "未生成",
            "updatedAt": _now_ts(),
        }
    )

    cids = list(dict.fromkeys(c for c in (collection_ids or []) if c and c != "col-all"))
    if collection_ids is None:
        legacy_cid = str(row["collection_id"] or "").strip()
        if legacy_cid and legacy_cid != "col-all":
            cids = [legacy_cid]

    notes_list = formula_notes if formula_notes is not None else []
    has_demo = bool(row["demo_pages_json"] and row["demo_pages_json"] != "null")

    result: dict[str, Any] = {
        "id": row["id"],
        "title": row["title"],
        "shortTitle": row["short_title"],
        "authors": json.loads(row["authors_json"] or "[]"),
        "year": row["year"],
        "venue": row["venue"],
        "arxivId": row["arxiv_id"],
        "doi": row["doi"],
        "bibtex": row["bibtex"],
        "collectionId": cids[0] if cids else "",
        "collectionIds": cids,
        "collectionLocked": bool(row["collection_locked"]) if "collection_locked" in row.keys() else False,
        "isPinned": bool(row["is_pinned"]) if "is_pinned" in row.keys() else False,
        "deleteLocked": bool(row["delete_locked"]) if "delete_locked" in row.keys() else False,
        "isKeyPaper": bool(row["is_key_paper"]) if "is_key_paper" in row.keys() else False,
        "isToRead": bool(row["is_to_read"]) if "is_to_read" in row.keys() else False,
        "pageBookmarkCount": int(page_bookmark_count or 0),
        "deletedAt": row["deleted_at"] if "deleted_at" in row.keys() else None,
        "tags": json.loads(row["tags_json"] or "[]"),
        "readStatus": row["read_status"],
        "pageCount": row["page_count"],
        "lastReadPage": row["last_read_page"],
        "addedAt": row["added_at"],
        "localFileName": row["local_file_name"],
        "termContexts": json.loads(row["term_contexts_json"] or "{}"),
        "summary": summary,
        "formulaNotes": notes_list,
        "formulaCount": len(notes_list),
        "hasDemoPages": has_demo,
        "source": row["source"],
        "externalKey": row["external_key"],
        "termsIndexed": bool(row["terms_indexed"]) if "terms_indexed" in row.keys() else True,
        "abstractText": (row["abstract_text"] or "") if "abstract_text" in row.keys() else "",
        "zoteroNoteKey": row["zotero_note_key"] if "zotero_note_key" in row.keys() else None,
    }
    has_zot_pdf = bool(row["zotero_pdf_key"]) if "zotero_pdf_key" in row.keys() else False
    if row["file_path"] or has_zot_pdf:
        result["pdfUrl"] = f"/api/papers/{row['id']}/pdf"
    if not lightweight and has_demo:
        demo = json.loads(row["demo_pages_json"])
        if demo is not None:
            result["demoPages"] = demo
    return result


# ---------- FTS5 & Internal Helpers ----------

def _sync_paper_fts_in_conn(conn: sqlite3.Connection, paper_id: str) -> None:
    conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (paper_id,))
    row = conn.execute(
        "SELECT id, title, authors_json, abstract_text, full_text_clean, deleted_at FROM papers WHERE id = ?",
        (paper_id,),
    ).fetchone()
    if not row or row["deleted_at"] is not None:
        return
    srow = conn.execute(
        "SELECT one_liner, problem, method, results, limitations FROM paper_summaries WHERE paper_id = ?",
        (paper_id,),
    ).fetchone()
    authors_str = " ".join(json.loads(row["authors_json"] or "[]"))
    summary_text = ""
    if srow:
        summary_text = " ".join(
            str(srow[k] or "") for k in ("one_liner", "problem", "method", "results", "limitations")
        )
    conn.execute(
        """
        INSERT INTO papers_fts (paper_id, title, authors, abstract_text, summary_text, full_text)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            paper_id,
            str(row["title"] or ""),
            authors_str,
            str(row["abstract_text"] or ""),
            summary_text,
            str(row["full_text_clean"] or "")[:200000],
        ),
    )


def _get_zotero_deleted_keys_in_conn(conn: sqlite3.Connection) -> set[str]:
    row = conn.execute(
        "SELECT value FROM app_settings WHERE key = 'zotero_deleted_keys'"
    ).fetchone()
    if not row or not row["value"]:
        return set()
    try:
        data = json.loads(row["value"])
        return {str(k).strip() for k in data if str(k).strip()} if isinstance(data, list) else set()
    except json.JSONDecodeError:
        return set()


def _record_zotero_deleted_keys_in_conn(conn: sqlite3.Connection, keys: list[str]) -> None:
    clean = [str(k).strip() for k in keys if str(k).strip()]
    if not clean:
        return
    merged = sorted(_get_zotero_deleted_keys_in_conn(conn) | set(clean))
    conn.execute(
        """
        INSERT INTO app_settings (key, value) VALUES ('zotero_deleted_keys', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (json.dumps(merged, ensure_ascii=False),),
    )


def _hard_delete_paper_in_conn(
    conn: sqlite3.Connection,
    paper_id: str,
    *,
    record_zotero_tombstone: bool = True,
) -> bool:
    row = conn.execute(
        "SELECT file_path, source, external_key FROM papers WHERE id = ?", (paper_id,)
    ).fetchone()
    if not row:
        return False
    file_path = row["file_path"]
    source = row["source"]
    ext_key = str(row["external_key"] or "").strip() if "external_key" in row.keys() else ""
    if record_zotero_tombstone and source == "zotero" and ext_key:
        _record_zotero_deleted_keys_in_conn(conn, [ext_key])
    conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (paper_id,))
    for _table in ("notes_fts", "paper_note_revisions", "note_tombstones", "note_conflicts"):
        try:
            conn.execute(f"DELETE FROM {_table} WHERE paper_id = ?", (paper_id,))
        except sqlite3.OperationalError:
            pass
    # 永久删除论文时一并清掉它的翻译缓存（回收站阶段保留，恢复后可继续用；查询时已排除回收站论文）
    try:
        conn.execute("DELETE FROM translation_cache WHERE paper_id = ?", (paper_id,))
    except sqlite3.OperationalError:
        pass
    conn.execute("DELETE FROM papers WHERE id = ?", (paper_id,))
    # Safety: never delete original files inside the user's Zotero library directory
    if file_path and source != "zotero":
        still_used = conn.execute(
            "SELECT 1 FROM papers WHERE file_path = ? LIMIT 1", (file_path,)
        ).fetchone()
        if not still_used:
            p = Path(file_path)
            try:
                is_managed = p.resolve().is_relative_to(PDF_DIR.resolve())
            except OSError:
                is_managed = False
            if is_managed and p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass
    return True


def _load_collection_map_in_conn(conn: sqlite3.Connection) -> dict[str, list[str]]:
    res: dict[str, list[str]] = {}
    for r in conn.execute(
        "SELECT paper_id, collection_id FROM paper_collections ORDER BY added_at ASC, rowid ASC"
    ).fetchall():
        res.setdefault(r["paper_id"], []).append(r["collection_id"])
    return res


def _set_paper_collections_in_conn(
    conn: sqlite3.Connection,
    paper_id: str,
    collection_ids: list[str],
    *,
    lock_zotero: bool = True,
) -> list[str]:
    valid_existing = {
        r["id"]
        for r in conn.execute("SELECT id FROM collections WHERE id != 'col-all'").fetchall()
    }
    clean_ids = list(
        dict.fromkeys(
            cid for cid in collection_ids if cid and cid in valid_existing
        )
    )
    conn.execute("DELETE FROM paper_collections WHERE paper_id = ?", (paper_id,))
    now_d = _now_date()
    for cid in clean_ids:
        conn.execute(
            "INSERT OR IGNORE INTO paper_collections (paper_id, collection_id, added_at) VALUES (?, ?, ?)",
            (paper_id, cid, now_d),
        )
    primary_cid = clean_ids[0] if clean_ids else ""
    if lock_zotero:
        conn.execute(
            """
            UPDATE papers
            SET collection_id = ?,
                collection_locked = CASE WHEN source = 'zotero' THEN 1 ELSE collection_locked END
            WHERE id = ?
            """,
            (primary_cid, paper_id),
        )
    else:
        conn.execute(
            "UPDATE papers SET collection_id = ? WHERE id = ?",
            (primary_cid, paper_id),
        )
    return clean_ids


# ---------- Queries & Mutations ----------

def get_bootstrap_data() -> dict[str, Any]:
    with get_conn() as conn:
        cols = [
            _row_to_collection(r)
            for r in conn.execute("SELECT * FROM collections ORDER BY sort_order ASC, rowid ASC")
        ]
        terms = _list_terms_in_conn(conn)
        providers = [
            _row_to_provider(r, include_secret=False)
            for r in conn.execute("SELECT * FROM model_providers ORDER BY rowid")
        ]
        routes = [_row_to_route(r) for r in conn.execute("SELECT * FROM task_routes ORDER BY rowid")]
        filters = [
            _row_to_saved_filter(r)
            for r in conn.execute("SELECT * FROM saved_filters ORDER BY rowid DESC")
        ]

        summary_rows = {
            r["paper_id"]: r for r in conn.execute("SELECT * FROM paper_summaries")
        }
        notes_by_paper: dict[str, list[dict[str, Any]]] = {}
        for nr in conn.execute("SELECT * FROM paper_formula_notes ORDER BY created_at DESC, rowid DESC"):
            note = _row_to_formula_note(nr, include_image=False)
            notes_by_paper.setdefault(note["paperId"], []).append(note)

        col_map = _load_collection_map_in_conn(conn)
        bm_counts = {
            r["paper_id"]: int(r["cnt"])
            for r in conn.execute(
                "SELECT paper_id, COUNT(*) AS cnt FROM paper_page_bookmarks GROUP BY paper_id"
            ).fetchall()
        }

        papers = [
            _row_to_paper(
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
            _row_to_paper(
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
        "termPacks": list_term_packs(),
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

    with get_conn() as conn:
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
        note_hits = _search_notes_fts_in_conn(conn, q, max(limit, 50))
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
    with get_conn() as conn:
        return [
            _row_to_collection(r)
            for r in conn.execute("SELECT * FROM collections ORDER BY sort_order ASC, rowid ASC")
        ]


def create_collection(col_id: str, name: str, parent_id: str | None) -> dict[str, Any]:
    clean_parent = None if (not parent_id or parent_id == "col-all") else parent_id
    with get_conn() as conn:
        if clean_parent:
            exists = conn.execute(
                "SELECT 1 FROM collections WHERE id = ?", (clean_parent,)
            ).fetchone()
            if not exists:
                raise ValueError("父文件夹不存在")
        conn.execute(
            "INSERT INTO collections (id, parent_id, name, source, sort_order, created_at) VALUES (?, ?, ?, 'local', 0, ?)",
            (col_id, clean_parent, name, _now_date()),
        )
        row = conn.execute("SELECT * FROM collections WHERE id = ?", (col_id,)).fetchone()
        return _row_to_collection(row)


def update_collection(
    col_id: str,
    *,
    name: str | None = None,
    parent_id: Any = _UNSET,
    sort_order: int | None = None,
) -> dict[str, Any] | None:
    if col_id in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash"):
        raise ValueError("系统目录不可修改")
    with get_conn() as conn:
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

        if parent_id is not _UNSET:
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
        return _row_to_collection(updated)


def ensure_collection_path(
    path_parts: list[str], root_parent_id: str | None = None
) -> dict[str, Any]:
    clean_parts = [p.strip() for p in path_parts if p and p.strip()]
    if not clean_parts:
        raise ValueError("目录路径不能为空")
    curr_parent = None if (not root_parent_id or root_parent_id == "col-all") else root_parent_id
    last_col: dict[str, Any] | None = None

    with get_conn() as conn:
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
                last_col = _row_to_collection(existing)
                curr_parent = last_col["id"]
            else:
                new_id = f"col-{uuid.uuid4().hex[:10]}"
                conn.execute(
                    "INSERT INTO collections (id, parent_id, name, source, sort_order, created_at) VALUES (?, ?, ?, 'local', 0, ?)",
                    (new_id, curr_parent, seg, _now_date()),
                )
                row = conn.execute("SELECT * FROM collections WHERE id = ?", (new_id,)).fetchone()
                last_col = _row_to_collection(row)
                curr_parent = new_id
    return last_col  # type: ignore[return-value]


def delete_collection(col_id: str) -> None:
    if col_id in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash"):
        return
    with get_conn() as conn:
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

        now_d = _now_date()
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
    with get_conn() as conn:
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
        return _row_to_paper(
            row,
            srow,
            [_row_to_formula_note(fr, include_image=not lightweight) for fr in frows],
            collection_ids=cids,
            lightweight=lightweight,
            page_bookmark_count=bm_cnt,
        )


def get_paper_internal(paper_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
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
        data = _row_to_paper(
            row,
            srow,
            [_row_to_formula_note(fr, include_image=True) for fr in frows],
            collection_ids=cids,
            lightweight=False,
            page_bookmark_count=bm_cnt,
        )
        raw_fp = row["file_path"]
        if raw_fp and not Path(raw_fp).is_file():
            migrated = PDF_DIR / Path(raw_fp).name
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
    now_d = _now_date()
    now_t = _now_ts()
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

    with get_conn() as conn:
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
        _set_paper_collections_in_conn(conn, paper_id, target_cids, lock_zotero=False)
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
        _sync_paper_fts_in_conn(conn, paper_id)
    return get_paper(paper_id)  # type: ignore[return-value]


def set_paper_collections(
    paper_id: str, collection_ids: list[str], *, lock_zotero: bool = True
) -> dict[str, Any] | None:
    with get_conn() as conn:
        exists = conn.execute("SELECT 1 FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not exists:
            return None
        _set_paper_collections_in_conn(conn, paper_id, collection_ids, lock_zotero=lock_zotero)
    return get_paper(paper_id)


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

    with get_conn() as conn:
        exists = conn.execute("SELECT 1 FROM papers WHERE id = ?", (paper_id,)).fetchone()
        if not exists:
            return None
        if sets:
            vals.append(paper_id)
            conn.execute(f"UPDATE papers SET {', '.join(sets)} WHERE id = ?", vals)

        if has_cids:
            _set_paper_collections_in_conn(
                conn,
                paper_id,
                list(patch["collectionIds"]),
                lock_zotero=not explicit_unlock,
            )
        elif has_cid:
            cid_val = str(patch["collectionId"] or "").strip()
            _set_paper_collections_in_conn(
                conn,
                paper_id,
                [cid_val] if cid_val else [],
                lock_zotero=not explicit_unlock,
            )

        if any(k in patch for k in ("title", "authors", "abstractText")):
            _sync_paper_fts_in_conn(conn, paper_id)
    return get_paper(paper_id)


def soft_delete_papers(paper_ids: list[str]) -> list[str]:
    now_t = _now_ts()
    deleted: list[str] = []
    with get_conn() as conn:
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
    with get_conn() as conn:
        for pid in paper_ids:
            cur = conn.execute(
                "UPDATE papers SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL",
                (pid,),
            )
            if cur.rowcount > 0:
                _sync_paper_fts_in_conn(conn, pid)
                restored.append(pid)
    return restored


def empty_trash() -> int:
    with get_conn() as conn:
        ids = [
            r["id"]
            for r in conn.execute(
                "SELECT id FROM papers WHERE deleted_at IS NOT NULL AND COALESCE(delete_locked, 0) = 0"
            ).fetchall()
        ]
        count = 0
        for pid in ids:
            if _hard_delete_paper_in_conn(conn, pid):
                count += 1
        return count


def delete_paper(paper_id: str, *, permanent: bool = False) -> bool:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT id, COALESCE(delete_locked, 0) AS delete_locked FROM papers WHERE id = ?",
            (paper_id,),
        ).fetchone()
        if not row:
            return False
        if row["delete_locked"]:
            raise ValueError("该论文已锁定防误删，请先解锁后再删除")
        if not permanent:
            now_t = _now_ts()
            cur = conn.execute(
                "UPDATE papers SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
                (now_t, paper_id),
            )
            if cur.rowcount > 0:
                conn.execute("DELETE FROM papers_fts WHERE paper_id = ?", (paper_id,))
                return True
            return False
        return _hard_delete_paper_in_conn(conn, paper_id)


def _capture_snapshots_in_conn(conn: sqlite3.Connection, paper_ids: list[str]) -> list[dict[str, Any]]:
    col_map = _load_collection_map_in_conn(conn)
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

    with get_conn() as conn:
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
                _set_paper_collections_in_conn(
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
                    _sync_paper_fts_in_conn(conn, pid)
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

        undo_snapshots = _capture_snapshots_in_conn(conn, target_ids)
        col_map = _load_collection_map_in_conn(conn)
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
                _set_paper_collections_in_conn(conn, pid, next_cids, lock_zotero=True)
                affected += 1

        elif action == "add_collections":
            target_cids = list(data.get("collectionIds") or [])
            if not target_cids and data.get("collectionId"):
                target_cids = [str(data["collectionId"])]
            for pid in target_ids:
                current = col_map.get(pid, [])
                _set_paper_collections_in_conn(
                    conn, pid, current + target_cids, lock_zotero=True
                )
                affected += 1

        elif action == "remove_collection":
            rm_cid = str(data.get("collectionId") or "")
            for pid in target_ids:
                current = col_map.get(pid, [])
                _set_paper_collections_in_conn(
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
            now_t = _now_ts()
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
                    _sync_paper_fts_in_conn(conn, pid)
                    affected += 1

        elif action == "hard_delete":
            undo_snapshots = []
            for pid in target_ids:
                if _hard_delete_paper_in_conn(conn, pid):
                    affected += 1

        return {
            "affected": affected,
            "undoSnapshots": undo_snapshots,
            "skippedLockedIds": locked_ids,
            "skippedLockedCount": len(locked_ids),
        }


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
    norm_ax = _normalize_arxiv(arxiv_id)
    norm_doi = (doi or "").strip().lower()
    norm_t = _normalize_title(title or "")

    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, title, file_hash, arxiv_id, doi FROM papers WHERE deleted_at IS NULL ORDER BY added_at ASC"
        ).fetchall()
        for r in rows:
            if file_hash and r["file_hash"] and r["file_hash"] == file_hash:
                return get_paper(r["id"]), "hash"
        for r in rows:
            if norm_ax and _normalize_arxiv(r["arxiv_id"]) == norm_ax:
                return get_paper(r["id"]), "arxiv"
        for r in rows:
            if norm_doi and (r["doi"] or "").strip().lower() == norm_doi:
                return get_paper(r["id"]), "doi"
        if len(norm_t) >= 12:
            for r in rows:
                if _normalize_title(r["title"]) == norm_t:
                    return get_paper(r["id"]), "title"
    return None, ""


def find_duplicate_groups() -> list[dict[str, Any]]:
    with get_conn() as conn:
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
            ax = _normalize_arxiv(r["arxiv_id"])
            doi = (r["doi"] or "").strip().lower()
            nt = _normalize_title(r["title"])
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
        col_map = _load_collection_map_in_conn(conn)
        row_by_id = {r["id"]: r for r in rows}

        groups_out: list[dict[str, Any]] = []
        for root, member_ids in groups_map.items():
            if len(member_ids) < 2:
                continue
            members = [
                _row_to_paper(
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
        res = get_paper(keep_id)
        if not res:
            raise ValueError("保留的论文不存在")
        return res

    with get_conn() as conn:
        keep_row = conn.execute("SELECT * FROM papers WHERE id = ?", (keep_id,)).fetchone()
        if not keep_row:
            raise ValueError("保留的论文不存在")

        col_map = _load_collection_map_in_conn(conn)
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
        _set_paper_collections_in_conn(
            conn, keep_id, merged_cids, lock_zotero=(best_source == "zotero")
        )
        for did in clean_drops:
            _hard_delete_paper_in_conn(conn, did)
        _sync_paper_fts_in_conn(conn, keep_id)

    return get_paper(keep_id)  # type: ignore[return-value]


# ---------- Rules & Saved Filters ----------

def list_classification_rules() -> list[dict[str, Any]]:
    with get_conn() as conn:
        return [
            _row_to_rule(r)
            for r in conn.execute(
                "SELECT * FROM classification_rules ORDER BY priority ASC, rowid DESC"
            ).fetchall()
        ]


def create_classification_rule(data: dict[str, Any]) -> dict[str, Any]:
    rule_id = data.get("id") or f"rule-{uuid.uuid4().hex[:10]}"
    fields = data.get("matchFields") or ["title", "abstract", "tags", "venue"]
    fields_str = ",".join(str(f).strip() for f in fields if str(f).strip()) or "title,abstract"
    with get_conn() as conn:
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
                _now_date(),
            ),
        )
        row = conn.execute(
            "SELECT * FROM classification_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        return _row_to_rule(row)


def update_classification_rule(rule_id: str, data: dict[str, Any]) -> dict[str, Any] | None:
    with get_conn() as conn:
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
        return _row_to_rule(updated)


def delete_classification_rule(rule_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM classification_rules WHERE id = ?", (rule_id,))
        return cur.rowcount > 0


def list_saved_filters() -> list[dict[str, Any]]:
    with get_conn() as conn:
        return [
            _row_to_saved_filter(r)
            for r in conn.execute("SELECT * FROM saved_filters ORDER BY rowid DESC").fetchall()
        ]


def create_saved_filter(name: str, filter_obj: dict[str, Any]) -> dict[str, Any]:
    fid = f"flt-{uuid.uuid4().hex[:10]}"
    clean_name = name.strip() or "常用视图"
    with get_conn() as conn:
        conn.execute(
            "INSERT INTO saved_filters (id, name, filter_json, created_at) VALUES (?, ?, ?, ?)",
            (fid, clean_name, json.dumps(filter_obj, ensure_ascii=False), _now_date()),
        )
        row = conn.execute("SELECT * FROM saved_filters WHERE id = ?", (fid,)).fetchone()
        return _row_to_saved_filter(row)


def delete_saved_filter(filter_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM saved_filters WHERE id = ?", (filter_id,))
        return cur.rowcount > 0


def replace_paper_occurrences(paper_id: str, occurrences: list[dict[str, Any]]) -> None:
    with get_conn() as conn:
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
    with get_conn() as conn:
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
            expanded_bound = _expand_collection_ids_in_conn(conn, raw_bound) if raw_bound else set()
            pack_state[pr["id"]] = (bool(pr["enabled"]), expanded_bound)

        term_ids = list({r["term_id"] for r in rows})
        terms_map: dict[str, Any] = {}
        sense_score: dict[str, tuple[int, int, int]] = {}
        if term_ids:
            pack_map, override_set = _load_term_relations_in_conn(conn, term_ids)
            placeholders = ",".join("?" for _ in term_ids)
            trows = conn.execute(
                f"SELECT * FROM terms WHERE id IN ({placeholders})", term_ids
            ).fetchall()
            for tr in trows:
                tid = tr["id"]
                member_packs = list(pack_map.get(tid) or [])
                if tr["pack_id"] and tr["pack_id"] not in member_packs:
                    member_packs.append(tr["pack_id"])
                term_obj = _row_to_term(tr, pack_ids=member_packs, has_override=tid in override_set)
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
    with get_conn() as conn:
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
        _sync_paper_fts_in_conn(conn, paper_id)
    return get_paper(paper_id)


# ---------- Terms CRUD ----------

def list_terms() -> list[dict[str, Any]]:
    with get_conn() as conn:
        return _list_terms_in_conn(conn)


def find_terms_by_text(query: str, paper_id: str | None = None) -> list[dict[str, Any]]:
    q = query.strip().lower()
    if not q:
        return []
    with get_conn() as conn:
        terms = _list_terms_in_conn(conn)
        matches = [
            t
            for t in terms
            if not t.get("ignored")
            and (t["termEn"].lower() == q or any(a.lower() == q for a in t["aliases"]))
        ]
        if not matches:
            return []
        if not paper_id:
            matches.sort(key=lambda t: (0 if t["termEn"].lower() == q else 1, 0 if t.get("userEdited") else 1, t["id"]))
            return matches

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
            expanded = _expand_collection_ids_in_conn(conn, raw_bound) if raw_bound else set()
            pack_state[pr["id"]] = (bool(pr["enabled"]), expanded)

        ranked: list[tuple[tuple[int, int, int, int, str], dict[str, Any]]] = []
        for t in matches:
            pids = t.get("packIds") or ([t["packId"]] if t.get("packId") else [])
            is_personal = 1 if (not pids or t.get("userEdited") or t.get("hasPersonalOverride")) else 0
            has_bound = 0
            has_global = 0
            if pids:
                active = False
                for pid in pids:
                    if pid not in pack_state:
                        active = True
                        has_global = 1
                        continue
                    en, bset = pack_state[pid]
                    if not en:
                        continue
                    if not bset:
                        active = True
                        has_global = 1
                    elif paper_cids & bset:
                        active = True
                        has_bound = 1
                if not active:
                    continue
            exact_en = 1 if t["termEn"].lower() == q else 0
            ranked.append(((-is_personal, -has_bound, -has_global, -exact_en, t["id"]), t))
        ranked.sort(key=lambda pair: pair[0])
        return [pair[1] for pair in ranked]


def find_term_by_text(query: str) -> dict[str, Any] | None:
    senses = find_terms_by_text(query)
    return senses[0] if senses else None


def _upsert_term_override_in_conn(
    conn: sqlite3.Connection,
    term_id: str,
    fields: dict[str, Any],
    *,
    now_d: str,
) -> None:
    existing = conn.execute("SELECT * FROM term_overrides WHERE term_id = ?", (term_id,)).fetchone()
    merged = {
        "term_en": fields["term_en"] if "term_en" in fields else (existing["term_en"] if existing else None),
        "term_zh": fields["term_zh"] if "term_zh" in fields else (existing["term_zh"] if existing else None),
        "aliases_json": fields["aliases_json"] if "aliases_json" in fields else (existing["aliases_json"] if existing else None),
        "brief_def": fields["brief_def"] if "brief_def" in fields else (existing["brief_def"] if existing else None),
        "detail_def": fields["detail_def"] if "detail_def" in fields else (existing["detail_def"] if existing else None),
        "domain": fields["domain"] if "domain" in fields else (existing["domain"] if existing else None),
        "source_name": fields["source_name"] if "source_name" in fields else (existing["source_name"] if existing else None),
        "source_url": fields["source_url"] if "source_url" in fields else (existing["source_url"] if existing else None),
        "verified": fields["verified"] if "verified" in fields else (existing["verified"] if existing else None),
        "ignored": fields["ignored"] if "ignored" in fields else (existing["ignored"] if existing else None),
    }
    conn.execute(
        """
        INSERT INTO term_overrides (
            term_id, term_en, term_zh, aliases_json, brief_def, detail_def,
            domain, source_name, source_url, verified, ignored, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(term_id) DO UPDATE SET
            term_en = excluded.term_en,
            term_zh = excluded.term_zh,
            aliases_json = excluded.aliases_json,
            brief_def = excluded.brief_def,
            detail_def = excluded.detail_def,
            domain = excluded.domain,
            source_name = excluded.source_name,
            source_url = excluded.source_url,
            verified = excluded.verified,
            ignored = excluded.ignored,
            updated_at = excluded.updated_at
        """,
        (
            term_id,
            merged["term_en"],
            merged["term_zh"],
            merged["aliases_json"],
            merged["brief_def"],
            merged["detail_def"],
            merged["domain"],
            merged["source_name"],
            merged["source_url"],
            merged["verified"],
            merged["ignored"],
            now_d,
        ),
    )


def upsert_term(entry: dict[str, Any]) -> dict[str, Any]:
    with get_conn() as conn:
        existing = conn.execute(
            "SELECT * FROM terms WHERE LOWER(term_en) = LOWER(?) OR id = ?",
            (entry["termEn"], entry.get("id", "")),
        ).fetchone()

        now_d = _now_date()
        if existing:
            keys = existing.keys()
            merged_aliases = list(
                dict.fromkeys(
                    json.loads(existing["aliases_json"] or "[]") + entry.get("aliases", [])
                )
            )
            term_id = existing["id"]
            pack_id = entry.get("packId") if "packId" in entry else (existing["pack_id"] if "pack_id" in keys else None)
            source_name = (
                entry.get("sourceName")
                if entry.get("sourceName")
                else (existing["source_name"] if "source_name" in keys else "")
            )
            source_url = (
                entry.get("sourceUrl")
                if entry.get("sourceUrl")
                else (existing["source_url"] if "source_url" in keys else "")
            )
            verified = (
                (1 if entry["verified"] else 0)
                if "verified" in entry
                else (existing["verified"] if "verified" in keys else 1)
            )
            is_ai = (
                (1 if entry["isAiGenerated"] else 0)
                if "isAiGenerated" in entry
                else (existing["is_ai_generated"] if "is_ai_generated" in keys else 0)
            )
            ignored = (
                (1 if entry["ignored"] else 0)
                if "ignored" in entry
                else (existing["ignored"] if "ignored" in keys else 0)
            )
            user_edited = (
                (1 if entry["userEdited"] else 0)
                if "userEdited" in entry
                else (existing["user_edited"] if "user_edited" in keys else 0)
            )
            conn.execute(
                """
                UPDATE terms SET
                    term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?,
                    detail_def = ?, domain = ?, origin = ?, pack_id = ?,
                    source_name = ?, source_url = ?, verified = ?, is_ai_generated = ?,
                    ignored = ?, user_edited = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    entry.get("termEn") or existing["term_en"],
                    json.dumps(merged_aliases, ensure_ascii=False),
                    entry.get("termZh") or existing["term_zh"],
                    entry.get("briefDef") or existing["brief_def"],
                    entry.get("detailDef") if entry.get("detailDef") is not None else existing["detail_def"],
                    entry.get("domain") or existing["domain"],
                    entry.get("origin") or existing["origin"],
                    pack_id,
                    source_name,
                    source_url,
                    verified,
                    is_ai,
                    ignored,
                    user_edited,
                    now_d,
                    term_id,
                ),
            )
        else:
            term_id = entry.get("id") or f"term-{uuid.uuid4().hex[:12]}"
            is_ai = 1 if entry.get("isAiGenerated", entry.get("origin") == "l3") else 0
            verified = 1 if entry.get("verified", not bool(is_ai)) else 0
            conn.execute(
                """
                INSERT INTO terms (
                    id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin,
                    pack_id, source_name, source_url, verified, is_ai_generated, ignored, user_edited, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    term_id,
                    entry["termEn"],
                    json.dumps(entry.get("aliases", []), ensure_ascii=False),
                    entry["termZh"],
                    entry["briefDef"],
                    entry.get("detailDef", ""),
                    entry.get("domain", "AI / LLM"),
                    entry.get("origin", "l1"),
                    entry.get("packId"),
                    str(entry.get("sourceName") or ""),
                    str(entry.get("sourceUrl") or ""),
                    verified,
                    is_ai,
                    1 if entry.get("ignored") else 0,
                    1 if entry.get("userEdited") else 0,
                    now_d,
                ),
            )
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if any(k in entry for k in ("matching", "formula", "relatedTerms", "sources")):
            cur_meta = json.loads((row["entry_json"] if "entry_json" in row.keys() else "{}") or "{}")
            if not isinstance(cur_meta, dict):
                cur_meta = {}
            for k in ("matching", "formula", "relatedTerms", "sources"):
                if k in entry and entry[k] is not None:
                    cur_meta[k] = entry[k]
            conn.execute(
                "UPDATE terms SET entry_json = ? WHERE id = ?",
                (json.dumps(cur_meta, ensure_ascii=False), term_id),
            )
            row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        pack_map, override_set = _load_term_relations_in_conn(conn, [term_id])
        return _row_to_term(row, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def update_term_by_id(
    term_id: str,
    entry: dict[str, Any],
    *,
    mark_user_edited: bool = True,
) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not row:
            return None
        keys = row.keys()
        user_edited = 1 if mark_user_edited else (row["user_edited"] if "user_edited" in keys else 0)
        verified = (
            (1 if entry["verified"] else 0)
            if "verified" in entry
            else (1 if mark_user_edited else (row["verified"] if "verified" in keys else 1))
        )
        conn.execute(
            """
            UPDATE terms SET
                term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?,
                detail_def = ?, domain = ?, origin = ?, source_name = ?, source_url = ?,
                verified = ?, is_ai_generated = ?, ignored = ?, user_edited = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                entry.get("termEn", row["term_en"]),
                json.dumps(entry.get("aliases", json.loads(row["aliases_json"] or "[]")), ensure_ascii=False),
                entry.get("termZh", row["term_zh"]),
                entry.get("briefDef", row["brief_def"]),
                entry.get("detailDef", row["detail_def"]),
                entry.get("domain", row["domain"]),
                entry.get("origin", row["origin"]),
                entry.get("sourceName", row["source_name"] if "source_name" in keys else ""),
                entry.get("sourceUrl", row["source_url"] if "source_url" in keys else ""),
                verified,
                (1 if entry["isAiGenerated"] else 0)
                if "isAiGenerated" in entry
                else (row["is_ai_generated"] if "is_ai_generated" in keys else 0),
                (1 if entry["ignored"] else 0)
                if "ignored" in entry
                else (row["ignored"] if "ignored" in keys else 0),
                user_edited,
                _now_date(),
                term_id,
            ),
        )
        updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if mark_user_edited:
            _upsert_term_override_in_conn(
                conn,
                term_id,
                {
                    "term_en": updated["term_en"],
                    "term_zh": updated["term_zh"],
                    "aliases_json": updated["aliases_json"],
                    "brief_def": updated["brief_def"],
                    "detail_def": updated["detail_def"],
                    "domain": updated["domain"],
                    "source_name": updated["source_name"],
                    "source_url": updated["source_url"],
                    "verified": updated["verified"],
                    "ignored": updated["ignored"],
                },
                now_d=_now_date(),
            )
        pack_map, override_set = _load_term_relations_in_conn(conn, [term_id])
        return _row_to_term(updated, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def patch_term(term_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not row:
            return None
        keys = row.keys()
        ignored = (
            (1 if patch["ignored"] else 0)
            if "ignored" in patch and patch["ignored"] is not None
            else (row["ignored"] if "ignored" in keys else 0)
        )
        content_changed = any(
            k in patch and patch[k] is not None
            for k in ("termZh", "briefDef", "detailDef", "sourceName", "sourceUrl", "domain", "verified")
        )
        verified = (
            (1 if patch["verified"] else 0)
            if "verified" in patch and patch["verified"] is not None
            else (row["verified"] if "verified" in keys else 1)
        )
        user_edited = 1 if content_changed else (row["user_edited"] if "user_edited" in keys else 0)
        now_d = _now_date()
        conn.execute(
            """
            UPDATE terms SET
                term_zh = ?, brief_def = ?, detail_def = ?, domain = ?,
                source_name = ?, source_url = ?, verified = ?, ignored = ?,
                user_edited = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                patch.get("termZh") if patch.get("termZh") is not None else row["term_zh"],
                patch.get("briefDef") if patch.get("briefDef") is not None else row["brief_def"],
                patch.get("detailDef") if patch.get("detailDef") is not None else row["detail_def"],
                patch.get("domain") if patch.get("domain") is not None else row["domain"],
                patch.get("sourceName")
                if patch.get("sourceName") is not None
                else (row["source_name"] if "source_name" in keys else ""),
                patch.get("sourceUrl")
                if patch.get("sourceUrl") is not None
                else (row["source_url"] if "source_url" in keys else ""),
                verified,
                ignored,
                user_edited,
                now_d,
                term_id,
            ),
        )
        updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if content_changed:
            ov_fields: dict[str, Any] = {}
            if patch.get("termZh") is not None:
                ov_fields["term_zh"] = updated["term_zh"]
            if patch.get("briefDef") is not None:
                ov_fields["brief_def"] = updated["brief_def"]
            if patch.get("detailDef") is not None:
                ov_fields["detail_def"] = updated["detail_def"]
            if patch.get("domain") is not None:
                ov_fields["domain"] = updated["domain"]
            if patch.get("sourceName") is not None:
                ov_fields["source_name"] = updated["source_name"]
            if patch.get("sourceUrl") is not None:
                ov_fields["source_url"] = updated["source_url"]
            if patch.get("verified") is not None:
                ov_fields["verified"] = updated["verified"]
            if patch.get("ignored") is not None:
                ov_fields["ignored"] = updated["ignored"]
            _upsert_term_override_in_conn(conn, term_id, ov_fields, now_d=now_d)
        elif patch.get("ignored") is not None:
            has_ov = conn.execute("SELECT 1 FROM term_overrides WHERE term_id = ?", (term_id,)).fetchone()
            if has_ov:
                conn.execute(
                    "UPDATE term_overrides SET ignored = ?, updated_at = ? WHERE term_id = ?",
                    (ignored, now_d, term_id),
                )
        pack_map, override_set = _load_term_relations_in_conn(conn, [term_id])
        return _row_to_term(updated, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def reset_term_override(term_id: str) -> dict[str, Any] | None:
    """Drop personal overlay on a term and restore base definition from its owning pack."""
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if not row:
            return None
        conn.execute("DELETE FROM term_overrides WHERE term_id = ?", (term_id,))
        primary_pid = row["pack_id"]
        base = None
        if primary_pid:
            base = conn.execute(
                "SELECT * FROM term_pack_entries WHERE pack_id = ? AND term_id = ?",
                (primary_pid, term_id),
            ).fetchone()
        if not base:
            base = conn.execute(
                "SELECT * FROM term_pack_entries WHERE term_id = ? ORDER BY rowid ASC LIMIT 1",
                (term_id,),
            ).fetchone()
        now_d = _now_date()
        if base and base["base_term_en"]:
            conn.execute(
                """
                UPDATE terms SET
                    term_en = ?, term_zh = ?, aliases_json = ?, brief_def = ?, detail_def = ?,
                    domain = ?, source_name = ?, source_url = ?, verified = ?, is_ai_generated = ?,
                    entry_json = ?, source_rights = ?, ignored = 0, user_edited = 0, updated_at = ?
                WHERE id = ?
                """,
                (
                    base["base_term_en"],
                    base["base_term_zh"],
                    base["base_aliases_json"],
                    base["base_brief_def"],
                    base["base_detail_def"],
                    base["base_domain"],
                    base["base_source_name"],
                    base["base_source_url"],
                    base["base_verified"],
                    base["base_is_ai_generated"],
                    base["entry_json"],
                    base["source_rights"],
                    now_d,
                    term_id,
                ),
            )
        else:
            conn.execute(
                "UPDATE terms SET ignored = 0, user_edited = 0, updated_at = ? WHERE id = ?",
                (now_d, term_id),
            )
        updated = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        pack_map, override_set = _load_term_relations_in_conn(conn, [term_id])
        return _row_to_term(updated, pack_ids=pack_map.get(term_id), has_override=term_id in override_set)


def delete_term(term_id: str) -> bool:
    with get_conn() as conn:
        packs = [
            r["pack_id"]
            for r in conn.execute("SELECT pack_id FROM term_pack_entries WHERE term_id = ?", (term_id,)).fetchall()
        ]
        cur = conn.execute("DELETE FROM terms WHERE id = ?", (term_id,))
        conn.execute("DELETE FROM paper_term_occurrences WHERE term_id = ?", (term_id,))
        for pid in packs:
            conn.execute(
                "UPDATE term_packs SET term_count = (SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?) WHERE id = ?",
                (pid, pid),
            )
        return cur.rowcount > 0


def import_terms_bulk(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    existing_en = {t["termEn"].lower() for t in list_terms()}
    inserted: list[dict[str, Any]] = []
    for idx, entry in enumerate(entries):
        en = str(entry.get("termEn", "")).strip()
        zh = str(entry.get("termZh", "")).strip()
        if not en or not zh or en.lower() in existing_en:
            continue
        existing_en.add(en.lower())
        created = upsert_term(
            {
                "id": f"term-imp-{int(datetime.now().timestamp() * 1000)}-{idx}",
                "termEn": en,
                "aliases": entry.get("aliases", []),
                "termZh": zh,
                "briefDef": entry.get("briefDef", ""),
                "detailDef": entry.get("detailDef", ""),
                "domain": entry.get("domain", "AI / LLM"),
                "origin": "l1",
            }
        )
        inserted.append(created)
    return inserted


# ---------- Settings & Routing ----------

def list_providers() -> list[dict[str, Any]]:
    with get_conn() as conn:
        return [_row_to_provider(r) for r in conn.execute("SELECT * FROM model_providers ORDER BY rowid")]


def get_provider(provider_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM model_providers WHERE id = ?", (provider_id,)).fetchone()
        return _row_to_provider(row) if row else None


def save_provider(provider: dict[str, Any], *, clear_api_key: bool = False) -> dict[str, Any]:
    with get_conn() as conn:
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
        is_dummy_local = _is_local_provider_type(provider.get("type")) and incoming_raw.lower() in {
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
            existing_dummy_local = _is_local_provider_type(provider.get("type")) and existing_stored.strip().lower() in {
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
            "local-ready" if _is_local_provider_type(provider.get("type")) else "connected",
        )
        if provider["type"] == "cloud":
            has_plain = bool(secret_store.decrypt_secret(next_stored).strip())
            next_status = "connected" if has_plain else "unconfigured"
        elif _is_local_provider_type(provider.get("type")) and next_status == "unconfigured":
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
        return _row_to_provider(row, include_secret=True)


def delete_provider(provider_id: str) -> dict[str, Any]:
    if provider_id in BUILTIN_PROVIDER_IDS:
        raise ValueError("内置模型端点不可删除")
    with get_conn() as conn:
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
    with get_conn() as conn:
        return [_row_to_route(r) for r in conn.execute("SELECT * FROM task_routes ORDER BY rowid")]


def get_task_route(task_key: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM task_routes WHERE task_key = ?", (task_key,)).fetchone()
        return _row_to_route(row) if row else None


def update_task_route(task_key: str, provider_id: str, model_name: str, temperature: float | None = None) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM task_routes WHERE task_key = ?", (task_key,)).fetchone()
        if not row:
            return None
        temp = row["temperature"] if temperature is None else temperature
        conn.execute(
            "UPDATE task_routes SET provider_id = ?, model_name = ?, temperature = ? WHERE task_key = ?",
            (provider_id, model_name, temp, task_key),
        )
        updated = conn.execute("SELECT * FROM task_routes WHERE task_key = ?", (task_key,)).fetchone()
        return _row_to_route(updated)


# ---------- Formula Notes CRUD ----------

def list_formula_notes(paper_id: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? ORDER BY created_at DESC, rowid DESC",
            (paper_id,),
        ).fetchall()
        return [_row_to_formula_note(r) for r in rows]


def create_formula_note(
    paper_id: str, payload: dict[str, Any], *, force: bool = False
) -> dict[str, Any]:
    """Create (or, with force=True, update) a formula note.

    ``sourceKey`` is the logical identity (formula quote + anchor).  An existing note
    with the same sourceKey is never silently overwritten: NoteConflictError carries
    the current version so the caller can ask the user whether to force-update.
    Forced overwrites keep the note id stable and archive the previous version.
    """
    with get_conn() as conn:
        return _create_formula_note_in_conn(conn, paper_id, payload, force=force)


def delete_formula_note(paper_id: str, note_id: str) -> bool:
    with get_conn() as conn:
        kind, note = _get_note_in_conn(conn, paper_id, note_id)
        if note is None or kind != "formula":
            return False
        return _delete_note_in_conn(conn, paper_id, note_id)


def _row_to_page_bookmark(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "paperId": row["paper_id"],
        "pageNum": int(row["page_num"]),
        "label": row["label"] or "",
        "createdAt": row["created_at"],
    }


def list_page_bookmarks(paper_id: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM paper_page_bookmarks WHERE paper_id = ? ORDER BY page_num ASC, created_at ASC",
            (paper_id,),
        ).fetchall()
        return [_row_to_page_bookmark(r) for r in rows]


def upsert_page_bookmark(paper_id: str, page_num: int, label: str = "") -> dict[str, Any]:
    pnum = max(1, int(page_num))
    clean_label = str(label or "").strip()[:120]
    bid = f"bm-{uuid.uuid4().hex[:12]}"
    now_t = _now_ts()
    with get_conn() as conn:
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
        return _row_to_page_bookmark(row)


def delete_page_bookmark(paper_id: str, page_num: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM paper_page_bookmarks WHERE paper_id = ? AND page_num = ?",
            (paper_id, int(page_num)),
        )
        return cur.rowcount > 0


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
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'zotero_config'"
        ).fetchone()
        if not row:
            base = dict(DEFAULT_ZOTERO_CONFIG)
            base["hasApiKey"] = False
            base["apiKeyMasked"] = ""
            base["keyEncrypted"] = False
            return base
        try:
            parsed = json.loads(row["value"])
        except json.JSONDecodeError:
            parsed = {}
        merged = dict(DEFAULT_ZOTERO_CONFIG)
        merged.update({k: v for k, v in parsed.items() if k in DEFAULT_ZOTERO_CONFIG})
        stored_key = str(merged.get("apiKey") or "")
        plain_key = secret_store.decrypt_secret(stored_key)
        merged["hasApiKey"] = bool(plain_key.strip())
        merged["apiKeyMasked"] = secret_store.mask_secret(plain_key)
        merged["keyEncrypted"] = secret_store.is_encrypted_value(stored_key)
        merged["apiKey"] = plain_key if include_secret else ""
        return merged


def save_zotero_config(patch: dict[str, Any], *, clear_api_key: bool = False) -> dict[str, Any]:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'zotero_config'"
        ).fetchone()
        existing_raw: dict[str, Any] = {}
        if row:
            try:
                existing_raw = json.loads(row["value"] or "{}")
            except json.JSONDecodeError:
                existing_raw = {}
        stored = dict(DEFAULT_ZOTERO_CONFIG)
        stored.update({k: v for k, v in existing_raw.items() if k in DEFAULT_ZOTERO_CONFIG})

        prev_stored_key = str(stored.get("apiKey") or "")
        for k in DEFAULT_ZOTERO_CONFIG:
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
    return get_zotero_config(include_secret=True)


def upsert_zotero_collections(zotero_cols: list[dict[str, Any]]) -> dict[str, str]:
    key_set = {str(c["key"]) for c in zotero_cols if c.get("key")}
    mapping: dict[str, str] = {}
    now_d = _now_date()

    with get_conn() as conn:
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
    now_t = _now_ts()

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
    added_at = str(item.get("addedAt") or _now_date())[:10]
    file_path = item.get("filePath")
    local_file_name = item.get("localFileName")
    zotero_pdf_key = item.get("zoteroPdfKey")
    abstract_text = str(item.get("abstractText") or "")

    with get_conn() as conn:
        if ext_key in _get_zotero_deleted_keys_in_conn(conn):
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
                _set_paper_collections_in_conn(conn, paper_id, target_cids, lock_zotero=False)
            if not is_trashed:
                _sync_paper_fts_in_conn(conn, paper_id)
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
            _set_paper_collections_in_conn(conn, paper_id, target_cids, lock_zotero=False)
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
            _sync_paper_fts_in_conn(conn, paper_id)
            created = True

    return get_paper(paper_id), created  # type: ignore[return-value]


def mark_paper_indexed(
    paper_id: str,
    *,
    page_count: int,
    file_hash: str,
    full_text_clean: str,
    sections: list[dict[str, Any]],
    key_term_ids: list[str],
) -> dict[str, Any] | None:
    with get_conn() as conn:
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
        _sync_paper_fts_in_conn(conn, paper_id)
    return get_paper(paper_id)


def attach_pdf_to_paper(
    paper_id: str, file_path: str, local_file_name: str
) -> dict[str, Any] | None:
    with get_conn() as conn:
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
    return get_paper(paper_id)


def update_paper_zotero_note_key(paper_id: str, note_key: str) -> None:
    with get_conn() as conn:
        conn.execute(
            "UPDATE papers SET zotero_note_key = ? WHERE id = ?", (note_key, paper_id)
        )


# ---------- Term Packs, Registries & Network Config ----------

DEFAULT_INGEST_CONFIG: dict[str, Any] = {
    "autoSummaryOnImport": False,
    "autoIndexOnImport": True,
}


def get_ingest_config() -> dict[str, Any]:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'ingest_config'"
        ).fetchone()
        if not row:
            return dict(DEFAULT_INGEST_CONFIG)
        try:
            parsed = json.loads(row["value"])
        except json.JSONDecodeError:
            parsed = {}
        merged = dict(DEFAULT_INGEST_CONFIG)
        for k in DEFAULT_INGEST_CONFIG:
            if k in parsed:
                merged[k] = bool(parsed[k])
        return merged


def save_ingest_config(patch: dict[str, Any]) -> dict[str, Any]:
    current = get_ingest_config()
    for k in DEFAULT_INGEST_CONFIG:
        if k in patch and patch[k] is not None:
            current[k] = bool(patch[k])
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES ('ingest_config', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(current, ensure_ascii=False),),
        )
    return current


DEFAULT_NETWORK_CONFIG: dict[str, Any] = {
    "mode": "auto",
    "proxyUrl": "",
}


def get_network_config() -> dict[str, Any]:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = 'network_config'"
        ).fetchone()
        if not row:
            return dict(DEFAULT_NETWORK_CONFIG)
        try:
            parsed = json.loads(row["value"])
        except json.JSONDecodeError:
            parsed = {}
        merged = dict(DEFAULT_NETWORK_CONFIG)
        merged.update({k: v for k, v in parsed.items() if k in DEFAULT_NETWORK_CONFIG})
        return merged


def save_network_config(patch: dict[str, Any]) -> dict[str, Any]:
    current = get_network_config()
    if "mode" in patch and patch["mode"] in ("auto", "direct", "custom"):
        current["mode"] = patch["mode"]
    if "proxyUrl" in patch and patch["proxyUrl"] is not None:
        current["proxyUrl"] = str(patch["proxyUrl"]).strip()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO app_settings (key, value) VALUES ('network_config', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(current, ensure_ascii=False),),
        )
    return current


def save_paper_word_cache(paper_id: str, file_hash: str, pages_words: list[list[Any]]) -> None:
    packed_pages: list[list[list[Any]]] = []
    for page in pages_words:
        packed_page: list[list[Any]] = []
        for w in page:
            if hasattr(w, "text"):
                packed_page.append([
                    w.text,
                    round(float(w.nx0), 5),
                    round(float(w.ny0), 5),
                    round(float(w.nx1), 5),
                    round(float(w.ny1), 5),
                    int(w.block_no),
                    int(w.line_no),
                ])
            else:
                packed_page.append(list(w))
        packed_pages.append(packed_page)
    blob = zlib.compress(json.dumps(packed_pages, ensure_ascii=False).encode("utf-8"), level=6)
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO paper_word_cache (paper_id, file_hash, pages_words_blob, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(paper_id) DO UPDATE SET
                file_hash = excluded.file_hash,
                pages_words_blob = excluded.pages_words_blob,
                updated_at = excluded.updated_at
            """,
            (paper_id, str(file_hash or ""), sqlite3.Binary(blob), _now_ts()),
        )


def load_paper_word_cache(
    paper_id: str, expected_file_hash: str | None = None
) -> tuple[str, list[list[Any]]] | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT file_hash, pages_words_blob FROM paper_word_cache WHERE paper_id = ?",
            (paper_id,),
        ).fetchone()
        if not row:
            return None
        cached_hash = str(row["file_hash"] or "")
        if expected_file_hash and cached_hash != expected_file_hash:
            return None
        try:
            raw = zlib.decompress(bytes(row["pages_words_blob"])).decode("utf-8")
            pages = json.loads(raw)
            if not isinstance(pages, list):
                return None
            return cached_hash, pages
        except Exception:
            return None


def _target_paper_ids_in_conn(
    conn: sqlite3.Connection, collection_ids: list[str] | None = None
) -> list[str]:
    if collection_ids:
        expanded = _expand_collection_ids_in_conn(conn, collection_ids)
        if not expanded:
            return []
        placeholders = ",".join("?" for _ in expanded)
        rows = conn.execute(
            f"""
            SELECT id FROM papers
            WHERE deleted_at IS NULL
              AND (file_path IS NOT NULL OR zotero_pdf_key IS NOT NULL)
              AND (
                  collection_id IN ({placeholders})
                  OR id IN (SELECT paper_id FROM paper_collections WHERE collection_id IN ({placeholders}))
              )
            """,
            tuple(expanded) + tuple(expanded),
        ).fetchall()
        return [r["id"] for r in rows]
    rows = conn.execute(
        """
        SELECT id FROM papers
        WHERE deleted_at IS NULL
          AND (file_path IS NOT NULL OR zotero_pdf_key IS NOT NULL)
        """
    ).fetchall()
    return [r["id"] for r in rows]


def enqueue_incremental_reindex(
    *,
    collection_ids: list[str] | None = None,
    added_term_ids: list[str] | None = None,
    removed_term_ids: list[str] | None = None,
    mode: str = "incremental",
) -> int:
    add_ids = list(dict.fromkeys(str(x) for x in (added_term_ids or []) if x))
    rem_ids = list(dict.fromkeys(str(x) for x in (removed_term_ids or []) if x))
    if mode != "full" and not add_ids and not rem_ids:
        return 0
    now_t = _now_ts()
    with get_conn() as conn:
        paper_ids = _target_paper_ids_in_conn(conn, collection_ids)
        if not paper_ids:
            return 0
        existing_tasks = {
            r["paper_id"]: r
            for r in conn.execute("SELECT * FROM paper_reindex_queue").fetchall()
        }
        for pid in paper_ids:
            prev = existing_tasks.get(pid)
            next_mode = "full" if (mode == "full" or (prev and prev["mode"] == "full")) else "incremental"
            prev_add = json.loads(prev["added_term_ids_json"] or "[]") if prev else []
            prev_rem = json.loads(prev["removed_term_ids_json"] or "[]") if prev else []
            merged_add = list(dict.fromkeys(prev_add + add_ids))
            merged_rem = list(dict.fromkeys(prev_rem + rem_ids))
            conn.execute(
                """
                INSERT INTO paper_reindex_queue (
                    paper_id, mode, added_term_ids_json, removed_term_ids_json, updated_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(paper_id) DO UPDATE SET
                    mode = excluded.mode,
                    added_term_ids_json = excluded.added_term_ids_json,
                    removed_term_ids_json = excluded.removed_term_ids_json,
                    updated_at = excluded.updated_at
                """,
                (
                    pid,
                    next_mode,
                    json.dumps(merged_add, ensure_ascii=False),
                    json.dumps(merged_rem, ensure_ascii=False),
                    now_t,
                ),
            )
        placeholders = ",".join("?" for _ in paper_ids)
        conn.execute(
            f"UPDATE papers SET terms_indexed = 0 WHERE id IN ({placeholders})",
            tuple(paper_ids),
        )
        return len(paper_ids)


def get_paper_reindex_task(paper_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if not row:
            return None
        return {
            "paperId": row["paper_id"],
            "mode": row["mode"],
            "addedTermIds": json.loads(row["added_term_ids_json"] or "[]"),
            "removedTermIds": json.loads(row["removed_term_ids_json"] or "[]"),
            "updatedAt": row["updated_at"],
        }


def clear_paper_reindex_task(paper_id: str) -> None:
    with get_conn() as conn:
        conn.execute("DELETE FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,))


def patch_paper_occurrences_for_terms(
    paper_id: str,
    target_term_ids: list[str],
    new_occurrences: list[dict[str, Any]],
) -> list[str]:
    clean_targets = list(dict.fromkeys(str(t) for t in target_term_ids if t))
    with get_conn() as conn:
        if clean_targets:
            placeholders = ",".join("?" for _ in clean_targets)
            conn.execute(
                f"DELETE FROM paper_term_occurrences WHERE paper_id = ? AND term_id IN ({placeholders})",
                (paper_id, *clean_targets),
            )
        if new_occurrences:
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
                    for occ in new_occurrences
                ],
            )
        top_rows = conn.execute(
            """
            SELECT term_id, COUNT(*) AS cnt
            FROM paper_term_occurrences
            WHERE paper_id = ?
            GROUP BY term_id
            ORDER BY cnt DESC, term_id ASC
            LIMIT 14
            """,
            (paper_id,),
        ).fetchall()
        top_term_ids = [r["term_id"] for r in top_rows]
        conn.execute("UPDATE papers SET terms_indexed = 1 WHERE id = ?", (paper_id,))
        conn.execute("DELETE FROM paper_reindex_queue WHERE paper_id = ?", (paper_id,))
        srow = conn.execute(
            "SELECT model_used FROM paper_summaries WHERE paper_id = ?", (paper_id,)
        ).fetchone()
        if srow and str(srow["model_used"] or "").startswith(
            ("Zotero 已同步", "待按需建立关键词", "本地 L1 词库已索引")
        ):
            conn.execute(
                "UPDATE paper_summaries SET key_term_ids_json = ? WHERE paper_id = ?",
                (json.dumps(top_term_ids, ensure_ascii=False), paper_id),
            )
    return top_term_ids


def mark_papers_need_reindex(collection_ids: list[str] | None = None) -> int:
    return enqueue_incremental_reindex(collection_ids=collection_ids, mode="full")


def list_term_packs() -> list[dict[str, Any]]:
    with get_conn() as conn:
        return [
            _row_to_term_pack(r)
            for r in conn.execute("SELECT * FROM term_packs ORDER BY installed_at DESC, rowid DESC")
        ]


def get_term_pack(pack_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        return _row_to_term_pack(row) if row else None


_MAX_PACK_SNAPSHOTS = 10


def _entry_key_for_raw(raw: dict[str, Any]) -> str:
    return str(raw.get("id") or "").strip() or str(raw.get("termEn") or "").strip().lower()


def _upsert_pack_entry_in_conn(
    conn: sqlite3.Connection,
    *,
    pack_id: str,
    term_id: str,
    entry_key: str,
    source_version: str,
    entry_meta: dict[str, Any],
    rights: dict[str, Any],
    en: str,
    zh: str,
    aliases: list[str],
    brief: str,
    detail: str,
    domain: str,
    src_name: str,
    src_url: str,
    verified: int,
    is_ai: int,
    now_t: str,
    now_d: str,
) -> None:
    conn.execute(
        """
        INSERT INTO term_pack_entries (
            pack_id, term_id, entry_key, source_version, entry_json, source_rights,
            base_term_en, base_term_zh, base_aliases_json, base_brief_def, base_detail_def,
            base_domain, base_source_name, base_source_url, base_verified, base_is_ai_generated,
            added_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pack_id, term_id) DO UPDATE SET
            entry_key = excluded.entry_key,
            source_version = excluded.source_version,
            entry_json = excluded.entry_json,
            source_rights = excluded.source_rights,
            base_term_en = excluded.base_term_en,
            base_term_zh = excluded.base_term_zh,
            base_aliases_json = excluded.base_aliases_json,
            base_brief_def = excluded.base_brief_def,
            base_detail_def = excluded.base_detail_def,
            base_domain = excluded.base_domain,
            base_source_name = excluded.base_source_name,
            base_source_url = excluded.base_source_url,
            base_verified = excluded.base_verified,
            base_is_ai_generated = excluded.base_is_ai_generated,
            updated_at = excluded.updated_at
        """,
        (
            pack_id,
            term_id,
            entry_key,
            source_version,
            json.dumps(entry_meta, ensure_ascii=False),
            json.dumps(rights, ensure_ascii=False),
            en,
            zh,
            json.dumps(aliases, ensure_ascii=False),
            brief,
            detail,
            domain,
            src_name,
            src_url,
            verified,
            is_ai,
            now_t,
            now_d,
        ),
    )


def _snapshot_pack_in_conn(conn: sqlite3.Connection, pack_id: str, reason: str = "install") -> str | None:
    prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
    if not prow:
        return None
    erows = conn.execute(
        """
        SELECT tpe.*, t.term_en AS cur_en, t.term_zh AS cur_zh, t.aliases_json AS cur_aliases,
               t.brief_def AS cur_brief, t.detail_def AS cur_detail, t.domain AS cur_domain,
               t.source_name AS cur_src_name, t.source_url AS cur_src_url,
               t.verified AS cur_verified, t.is_ai_generated AS cur_ai,
               t.entry_json AS cur_entry_json, t.source_rights AS cur_source_rights
        FROM term_pack_entries tpe
        JOIN terms t ON t.id = tpe.term_id
        WHERE tpe.pack_id = ?
        ORDER BY tpe.rowid ASC
        """,
        (pack_id,),
    ).fetchall()
    entries_payload: list[dict[str, Any]] = []
    for r in erows:
        base_en = r["base_term_en"] or r["cur_en"]
        entries_payload.append(
            {
                "termId": r["term_id"],
                "entryKey": r["entry_key"] or base_en.strip().lower(),
                "termEn": base_en,
                "termZh": r["base_term_zh"] or r["cur_zh"],
                "aliases": json.loads((r["base_aliases_json"] if r["base_term_en"] else r["cur_aliases"]) or "[]"),
                "briefDef": r["base_brief_def"] or r["cur_brief"],
                "detailDef": r["base_detail_def"] if r["base_term_en"] else (r["cur_detail"] or ""),
                "domain": r["base_domain"] or r["cur_domain"],
                "sourceName": r["base_source_name"] if r["base_term_en"] else (r["cur_src_name"] or ""),
                "sourceUrl": r["base_source_url"] if r["base_term_en"] else (r["cur_src_url"] or ""),
                "verified": bool(r["base_verified"] if r["base_term_en"] else r["cur_verified"]),
                "isAiGenerated": bool(r["base_is_ai_generated"] if r["base_term_en"] else r["cur_ai"]),
                "entryMetadata": json.loads((r["entry_json"] if r["base_term_en"] else r["cur_entry_json"]) or "{}"),
                "sourceRights": json.loads((r["source_rights"] if r["base_term_en"] else r["cur_source_rights"]) or "{}"),
            }
        )
    pack_meta = _row_to_term_pack(prow)
    snap_id = f"psnap-{uuid.uuid4().hex[:12]}"
    created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:23]
    conn.execute(
        """
        INSERT INTO term_pack_snapshots (
            id, pack_id, version, reason, manifest_json, entries_json,
            bound_collection_ids_json, term_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            snap_id,
            pack_id,
            pack_meta["version"],
            reason,
            json.dumps(pack_meta, ensure_ascii=False),
            json.dumps(entries_payload, ensure_ascii=False),
            prow["bound_collection_ids_json"] or "[]",
            len(entries_payload),
            created_at,
        ),
    )
    conn.execute(
        """
        DELETE FROM term_pack_snapshots
        WHERE pack_id = ?
          AND id NOT IN (
              SELECT id FROM term_pack_snapshots
              WHERE pack_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?
          )
        """,
        (pack_id, pack_id, _MAX_PACK_SNAPSHOTS),
    )
    return snap_id


def list_term_pack_snapshots(pack_id: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT id, pack_id, version, reason, bound_collection_ids_json, term_count, created_at
            FROM term_pack_snapshots
            WHERE pack_id = ?
            ORDER BY created_at DESC, rowid DESC
            """,
            (pack_id,),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "packId": r["pack_id"],
                "version": r["version"],
                "reason": r["reason"],
                "boundCollectionIds": json.loads(r["bound_collection_ids_json"] or "[]"),
                "termCount": int(r["term_count"] or 0),
                "createdAt": r["created_at"],
            }
            for r in rows
        ]


def compute_pack_diff(pack_id: str, incoming_pack: dict[str, Any]) -> dict[str, Any] | None:
    with get_conn() as conn:
        prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not prow:
            return None
        erows = conn.execute(
            """
            SELECT tpe.*, t.term_en AS cur_en, t.term_zh AS cur_zh, t.aliases_json AS cur_aliases,
                   t.brief_def AS cur_brief, t.detail_def AS cur_detail, t.domain AS cur_domain,
                   t.entry_json AS cur_entry_json, t.user_edited AS cur_user_edited,
                   EXISTS(SELECT 1 FROM term_overrides ov WHERE ov.term_id = t.id) AS has_ov
            FROM term_pack_entries tpe
            JOIN terms t ON t.id = tpe.term_id
            WHERE tpe.pack_id = ?
            ORDER BY tpe.rowid ASC
            """,
            (pack_id,),
        ).fetchall()

        by_key: dict[str, sqlite3.Row] = {}
        by_en: dict[str, sqlite3.Row] = {}
        for er in erows:
            base_en = str(er["base_term_en"] or er["cur_en"] or "").strip()
            key = str(er["entry_key"] or base_en.lower()).strip()
            if key:
                by_key[key] = er
            if base_en:
                by_en[base_en.lower()] = er

        added: list[dict[str, Any]] = []
        updated: list[dict[str, Any]] = []
        unchanged_count = 0
        matched_term_ids: set[str] = set()

        for idx, raw in enumerate(incoming_pack.get("terms") or []):
            en = str(raw.get("termEn") or "").strip()
            zh = str(raw.get("termZh") or "").strip() or en
            brief = str(raw.get("briefDef") or "").strip()
            detail = str(raw.get("detailDef") or "").strip()
            aliases = [str(a).strip() for a in (raw.get("aliases") or []) if str(a).strip()]
            formula = str(raw.get("formula") or "")
            matching = raw.get("matching") if isinstance(raw.get("matching"), dict) else {}
            ekey = _entry_key_for_raw(raw)

            prev = by_key.get(ekey) or by_en.get(en.lower())
            if not prev:
                added.append({
                    "index": idx,
                    "entryKey": ekey,
                    "termEn": en,
                    "termZh": zh,
                    "briefDef": brief,
                })
                continue

            matched_term_ids.add(prev["term_id"])
            old_en = str(prev["base_term_en"] or prev["cur_en"] or "").strip()
            old_zh = str(prev["base_term_zh"] or prev["cur_zh"] or "").strip()
            old_brief = str(prev["base_brief_def"] or prev["cur_brief"] or "").strip()
            old_detail = str(prev["base_detail_def"] if prev["base_term_en"] else (prev["cur_detail"] or "")).strip()
            old_aliases = json.loads((prev["base_aliases_json"] if prev["base_term_en"] else prev["cur_aliases"]) or "[]")
            old_meta = json.loads((prev["entry_json"] if prev["base_term_en"] else prev["cur_entry_json"]) or "{}")
            old_formula = str(old_meta.get("formula") or "")
            old_matching = old_meta.get("matching") if isinstance(old_meta.get("matching"), dict) else {}

            changed_fields: list[str] = []
            if old_en != en:
                changed_fields.append("termEn")
            if old_zh != zh:
                changed_fields.append("termZh")
            if old_brief != brief:
                changed_fields.append("briefDef")
            if old_detail != detail:
                changed_fields.append("detailDef")
            if old_aliases != aliases:
                changed_fields.append("aliases")
            if old_formula != formula:
                changed_fields.append("formula")
            if old_matching != matching:
                changed_fields.append("matching")

            if changed_fields:
                updated.append({
                    "index": idx,
                    "entryKey": ekey,
                    "termId": prev["term_id"],
                    "termEn": en,
                    "changedFields": changed_fields,
                    "hasPersonalOverride": bool(prev["cur_user_edited"] or prev["has_ov"]),
                    "before": {
                        "termEn": old_en,
                        "termZh": old_zh,
                        "briefDef": old_brief,
                        "aliases": old_aliases,
                    },
                    "after": {
                        "termEn": en,
                        "termZh": zh,
                        "briefDef": brief,
                        "aliases": aliases,
                    },
                })
            else:
                unchanged_count += 1

        removed: list[dict[str, Any]] = []
        for er in erows:
            if er["term_id"] in matched_term_ids:
                continue
            removed.append({
                "entryKey": er["entry_key"] or str(er["cur_en"] or "").lower(),
                "termId": er["term_id"],
                "termEn": er["base_term_en"] or er["cur_en"],
                "termZh": er["base_term_zh"] or er["cur_zh"],
                "briefDef": er["base_brief_def"] or er["cur_brief"],
                "hasPersonalOverride": bool(er["cur_user_edited"] or er["has_ov"]),
            })

        return {
            "installedVersion": str(prow["version"] or ""),
            "incomingVersion": str(incoming_pack.get("version") or ""),
            "added": added,
            "updated": updated,
            "removed": removed,
            "unchangedCount": unchanged_count,
        }


def install_term_pack(
    pack_data: dict[str, Any],
    *,
    source_type: str = "builtin",
    source_url: str = "",
    registry_id: str | None = None,
    conflict_mode: str = "keep_local",
    bound_collection_ids: list[str] | None = None,
    sync_removed: bool = False,
) -> dict[str, Any]:
    pack_id = str(pack_data.get("id") or f"pack-{uuid.uuid4().hex[:10]}").strip()
    now_t = _now_ts()
    now_d = _now_date()
    incoming_terms = pack_data.get("terms") or []
    pack_version = str(pack_data.get("version") or "1.0.0")

    added_count = 0
    updated_count = 0
    skipped_count = 0
    removed_count = 0
    preserved_count = 0
    changed_term_ids: set[str] = set()
    removed_term_ids: set[str] = set()
    snapshot_id: str | None = None
    manifest = {
        k: pack_data[k]
        for k in (
            "schemaVersion", "type", "nameEn", "categories", "tags", "publisher", "languages",
            "level", "licensing", "distribution", "compatibility", "integrity", "updatedAtSource",
        )
        if k in pack_data
    }

    with get_conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        existing_pack = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if existing_pack:
            previous = existing_pack["source_type"]
            trusted = {"builtin", "official"}
            if (previous in trusted) != (source_type in trusted):
                raise ValueError("术语包 ID 与已有来源冲突，请改用其他 ID")
            if previous == "remote_url" and (source_type != previous or
                    (existing_pack["registry_id"] or existing_pack["source_url"]) != (registry_id or source_url)):
                raise ValueError("该 ID 已属于另一订阅源")
            if previous in {"local_file", "folder_gen"} and source_type == "remote_url":
                raise ValueError("该 ID 已属于本地术语包")
            snapshot_id = _snapshot_pack_in_conn(conn, pack_id, "before_update")

        resolved_bound = (
            list(bound_collection_ids)
            if bound_collection_ids is not None
            else (json.loads(existing_pack["bound_collection_ids_json"] or "[]") if existing_pack else [])
        )
        installed_at = existing_pack["installed_at"] if existing_pack else now_t

        conn.execute(
            """
            INSERT INTO term_packs (
                id, name, category, domain, version, author, description,
                source_type, source_url, registry_id, license, legacy_license, enabled,
                bound_collection_ids_json, term_count, installed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                domain = excluded.domain,
                version = excluded.version,
                author = excluded.author,
                description = excluded.description,
                source_type = excluded.source_type,
                source_url = excluded.source_url,
                registry_id = excluded.registry_id,
                license = excluded.license,
                legacy_license = excluded.legacy_license,
                bound_collection_ids_json = excluded.bound_collection_ids_json,
                updated_at = excluded.updated_at
            """,
            (
                pack_id,
                str(pack_data.get("name") or pack_id),
                str(pack_data.get("category") or "AI"),
                str(pack_data.get("domain") or "AI / LLM"),
                pack_version,
                str(pack_data.get("author") or ""),
                str(pack_data.get("description") or ""),
                source_type,
                source_url or str(pack_data.get("sourceUrl") or ""),
                registry_id,
                declared_license(pack_data.get("license")),
                str(pack_data.get("legacyLicense") or ""),
                existing_pack["enabled"] if existing_pack else 1,
                json.dumps(resolved_bound, ensure_ascii=False),
                len(incoming_terms),
                installed_at,
                now_t,
            ),
        )

        existing_entries = conn.execute(
            "SELECT * FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchall()
        pack_by_key: dict[str, sqlite3.Row] = {}
        pack_by_en: dict[str, sqlite3.Row] = {}
        for er in existing_entries:
            if er["entry_key"]:
                pack_by_key[er["entry_key"]] = er
            if er["base_term_en"]:
                pack_by_en[er["base_term_en"].strip().lower()] = er

        seen_pack_term_ids: set[str] = set()
        displaced_packs: set[str] = set()
        for raw in incoming_terms:
            en = str(raw.get("termEn") or "").strip()
            zh = str(raw.get("termZh") or "").strip()
            brief = str(raw.get("briefDef") or "").strip()
            if not en or not (zh or brief):
                continue
            zh = zh or en
            aliases = [str(a).strip() for a in (raw.get("aliases") or []) if str(a).strip()]
            detail = str(raw.get("detailDef") or "")
            domain = str(raw.get("domain") or pack_data.get("domain") or "AI / LLM")
            src_name = str(raw.get("sourceName") or pack_data.get("name") or "")
            src_url = str(raw.get("sourceUrl") or "")
            is_ai = 1 if raw.get("isAiGenerated") else 0
            verified = 1 if raw.get("verified", not bool(is_ai)) else 0
            ekey = _entry_key_for_raw(raw)
            entry_meta = {
                k: raw[k]
                for k in ("id", "sources", "formula", "relatedTerms", "verification", "matching")
                if k in raw
            }
            rights = source_rights(raw, pack_data)

            same_entry = pack_by_key.get(ekey) or pack_by_en.get(en.lower())
            same_term = (
                conn.execute("SELECT * FROM terms WHERE id = ?", (same_entry["term_id"],)).fetchone()
                if same_entry
                else None
            )

            if same_term:
                tid = same_term["id"]
                seen_pack_term_ids.add(tid)
                ex_edited = _is_term_user_edited_in_conn(conn, same_term)
                if conflict_mode == "overwrite_all":
                    conn.execute("DELETE FROM term_overrides WHERE term_id = ?", (tid,))
                    conn.execute(
                        """
                        UPDATE terms SET
                            term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                            domain = ?, origin = 'l1', pack_id = ?, source_name = ?, source_url = ?,
                            verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                            user_edited = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            en,
                            json.dumps(aliases, ensure_ascii=False),
                            zh,
                            brief,
                            detail,
                            domain,
                            pack_id,
                            src_name,
                            src_url,
                            verified,
                            is_ai,
                            json.dumps(entry_meta, ensure_ascii=False),
                            json.dumps(rights, ensure_ascii=False),
                            int(bool(raw.get("userEdited"))),
                            now_d,
                            tid,
                        ),
                    )
                    _upsert_pack_entry_in_conn(
                        conn,
                        pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                        entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                        brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                        verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                    )
                    updated_count += 1
                    changed_term_ids.add(tid)
                elif conflict_mode == "overwrite_pack_only":
                    if ex_edited:
                        # Update upstream snapshot base on pack entry, keep user's personal overlay untouched.
                        _upsert_pack_entry_in_conn(
                            conn,
                            pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                            entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                            brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                            verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                        )
                        skipped_count += 1
                    else:
                        conn.execute(
                            """
                            UPDATE terms SET
                                term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                                domain = ?, origin = 'l1', pack_id = ?, source_name = ?, source_url = ?,
                                verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                                user_edited = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (
                                en,
                                json.dumps(aliases, ensure_ascii=False),
                                zh,
                                brief,
                                detail,
                                domain,
                                pack_id,
                                src_name,
                                src_url,
                                verified,
                                is_ai,
                                json.dumps(entry_meta, ensure_ascii=False),
                                json.dumps(rights, ensure_ascii=False),
                                int(bool(raw.get("userEdited"))),
                                now_d,
                                tid,
                            ),
                        )
                        _upsert_pack_entry_in_conn(
                            conn,
                            pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                            entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                            brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                            verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                        )
                        updated_count += 1
                        changed_term_ids.add(tid)
                else:
                    # keep_local / coexist on same pack entry: preserve existing row, allow legacy license clarification.
                    if (
                        not ex_edited
                        and json.loads(same_term["source_rights"] or "{}").get("legacyLicense")
                        and declared_license(pack_data.get("license")) != NO_LICENSE
                        and (
                            same_term["term_zh"],
                            same_term["brief_def"],
                            same_term["detail_def"],
                            same_term["source_url"],
                        )
                        == (zh, brief, detail, src_url)
                    ):
                        conn.execute(
                            "UPDATE terms SET source_rights = ? WHERE id = ?",
                            (json.dumps(rights, ensure_ascii=False), tid),
                        )
                    skipped_count += 1
                continue

            other_matches = conn.execute(
                "SELECT * FROM terms WHERE LOWER(term_en) = LOWER(?) ORDER BY rowid ASC",
                (en,),
            ).fetchall()

            if other_matches and conflict_mode in ("keep_local", "overwrite_pack_only"):
                skipped_count += 1
                continue

            if other_matches and conflict_mode == "overwrite_all":
                existing_term = other_matches[0]
                tid = existing_term["id"]
                ex_pack = existing_term["pack_id"]
                other_pids = [
                    r["pack_id"]
                    for r in conn.execute(
                        "SELECT pack_id FROM term_pack_entries WHERE term_id = ? AND pack_id != ?",
                        (tid, pack_id),
                    ).fetchall()
                ]
                if ex_pack and ex_pack != pack_id and ex_pack not in other_pids:
                    other_pids.append(ex_pack)
                for opid in other_pids:
                    displaced_packs.add(opid)
                if other_pids:
                    conn.execute(
                        "DELETE FROM term_pack_entries WHERE term_id = ? AND pack_id != ?",
                        (tid, pack_id),
                    )
                conn.execute("DELETE FROM term_overrides WHERE term_id = ?", (tid,))
                merged_aliases = list(
                    dict.fromkeys(json.loads(existing_term["aliases_json"] or "[]") + aliases)
                )
                conn.execute(
                    """
                    UPDATE terms SET
                        term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                        domain = ?, origin = 'l1', pack_id = ?, source_name = ?, source_url = ?,
                        verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                        user_edited = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        en,
                        json.dumps(merged_aliases, ensure_ascii=False),
                        zh,
                        brief,
                        detail,
                        domain,
                        pack_id,
                        src_name,
                        src_url,
                        verified,
                        is_ai,
                        json.dumps(entry_meta, ensure_ascii=False),
                        json.dumps(rights, ensure_ascii=False),
                        int(bool(raw.get("userEdited"))),
                        now_d,
                        tid,
                    ),
                )
                _upsert_pack_entry_in_conn(
                    conn,
                    pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                    entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=merged_aliases,
                    brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                    verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                )
                updated_count += 1
                seen_pack_term_ids.add(tid)
                changed_term_ids.add(tid)
                continue

            # Brand new term OR coexist mode creating an independent sense row
            tid = f"term-pk-{uuid.uuid4().hex[:10]}"
            conn.execute(
                """
                INSERT INTO terms (
                    id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin,
                    pack_id, source_name, source_url, verified, is_ai_generated, ignored,
                    entry_json, source_rights, user_edited, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'l1', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
                """,
                (
                    tid,
                    en,
                    json.dumps(aliases, ensure_ascii=False),
                    zh,
                    brief,
                    detail,
                    domain,
                    pack_id,
                    src_name,
                    src_url,
                    verified,
                    is_ai,
                    json.dumps(entry_meta, ensure_ascii=False),
                    json.dumps(rights, ensure_ascii=False),
                    int(bool(raw.get("userEdited"))),
                    now_d,
                ),
            )
            _upsert_pack_entry_in_conn(
                conn,
                pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=pack_version,
                entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
            )
            added_count += 1
            seen_pack_term_ids.add(tid)
            changed_term_ids.add(tid)

        if sync_removed and existing_pack:
            for er in existing_entries:
                old_tid = er["term_id"]
                if old_tid in seen_pack_term_ids:
                    continue
                conn.execute(
                    "DELETE FROM term_pack_entries WHERE pack_id = ? AND term_id = ?",
                    (pack_id, old_tid),
                )
                rem_owner = conn.execute(
                    "SELECT pack_id FROM term_pack_entries WHERE term_id = ? ORDER BY added_at ASC LIMIT 1",
                    (old_tid,),
                ).fetchone()
                old_trow = conn.execute("SELECT * FROM terms WHERE id = ?", (old_tid,)).fetchone()
                if rem_owner:
                    if old_trow and old_trow["pack_id"] == pack_id:
                        conn.execute(
                            "UPDATE terms SET pack_id = ? WHERE id = ?",
                            (rem_owner["pack_id"], old_tid),
                        )
                elif old_trow and _is_term_user_edited_in_conn(conn, old_trow):
                    conn.execute("UPDATE terms SET pack_id = NULL WHERE id = ?", (old_tid,))
                    preserved_count += 1
                else:
                    conn.execute("DELETE FROM paper_term_occurrences WHERE term_id = ?", (old_tid,))
                    conn.execute("DELETE FROM terms WHERE id = ?", (old_tid,))
                    removed_count += 1
                    removed_term_ids.add(old_tid)

        for old_id in displaced_packs:
            conn.execute(
                "UPDATE term_packs SET term_count = (SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?) WHERE id = ?",
                (old_id, old_id),
            )
        actual_count = conn.execute(
            "SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchone()[0]

        if existing_pack is None and actual_count == 0:
            conn.execute("DELETE FROM term_packs WHERE id = ?", (pack_id,))
            return {
                "pack": {
                    **manifest,
                    "id": pack_id,
                    "name": str(pack_data.get("name") or pack_id),
                    "category": str(pack_data.get("category") or "AI"),
                    "domain": str(pack_data.get("domain") or "AI / LLM"),
                    "version": pack_version,
                    "author": str(pack_data.get("author") or ""),
                    "description": str(pack_data.get("description") or ""),
                    "sourceType": source_type,
                    "sourceUrl": source_url or str(pack_data.get("sourceUrl") or ""),
                    "registryId": registry_id,
                    "license": declared_license(pack_data.get("license")),
                    "legacyLicense": str(pack_data.get("legacyLicense") or ""),
                    "enabled": False,
                    "boundCollectionIds": resolved_bound,
                    "termCount": 0,
                    "installedAt": "",
                    "updatedAt": now_t,
                },
                "installed": False,
                "reason": "all_skipped",
                "addedCount": 0,
                "updatedCount": 0,
                "skippedCount": skipped_count,
                "removedCount": 0,
                "preservedCount": 0,
                "snapshotId": None,
            }

        conn.execute(
            "UPDATE term_packs SET manifest_json = ?, term_count = ? WHERE id = ?",
            (json.dumps(manifest, ensure_ascii=False), actual_count, pack_id),
        )
        if existing_pack is None:
            snapshot_id = _snapshot_pack_in_conn(conn, pack_id, "install")
        pack_row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        pack_obj = _row_to_term_pack(pack_row)

    if changed_term_ids or removed_term_ids:
        enqueue_incremental_reindex(
            collection_ids=resolved_bound if resolved_bound else None,
            added_term_ids=list(changed_term_ids),
            removed_term_ids=list(removed_term_ids),
        )

    return {
        "pack": pack_obj,
        "installed": True,
        "addedCount": added_count,
        "updatedCount": updated_count,
        "skippedCount": skipped_count,
        "removedCount": removed_count,
        "preservedCount": preserved_count,
        "snapshotId": snapshot_id,
    }


def rollback_term_pack(pack_id: str, snapshot_id: str) -> dict[str, Any]:
    now_t = _now_ts()
    now_d = _now_date()
    added_count = 0
    updated_count = 0
    removed_count = 0
    preserved_count = 0
    changed_term_ids: set[str] = set()
    removed_term_ids: set[str] = set()

    with get_conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not prow:
            raise ValueError("术语包不存在")
        snap = conn.execute(
            "SELECT * FROM term_pack_snapshots WHERE id = ? AND pack_id = ?",
            (snapshot_id, pack_id),
        ).fetchone()
        if not snap:
            raise ValueError("找不到指定历史快照")

        pre_snap_id = _snapshot_pack_in_conn(conn, pack_id, "before_rollback")
        snap_manifest = json.loads(snap["manifest_json"] or "{}")
        snap_entries = json.loads(snap["entries_json"] or "[]")
        snap_bound = json.loads(snap["bound_collection_ids_json"] or "[]")
        snap_version = str(snap["version"] or snap_manifest.get("version") or "1.0.0")

        inner_manifest = {
            k: snap_manifest[k]
            for k in (
                "schemaVersion", "type", "nameEn", "categories", "tags", "publisher", "languages",
                "level", "licensing", "distribution", "compatibility", "integrity", "updatedAtSource",
            )
            if k in snap_manifest
        }
        conn.execute(
            """
            UPDATE term_packs SET
                name = ?, category = ?, domain = ?, version = ?, author = ?, description = ?,
                license = ?, legacy_license = ?, bound_collection_ids_json = ?,
                manifest_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                str(snap_manifest.get("name") or prow["name"]),
                str(snap_manifest.get("category") or prow["category"]),
                str(snap_manifest.get("domain") or prow["domain"]),
                snap_version,
                str(snap_manifest.get("author") or prow["author"]),
                str(snap_manifest.get("description") or ""),
                declared_license(snap_manifest.get("license")),
                str(snap_manifest.get("legacyLicense") or ""),
                json.dumps(snap_bound, ensure_ascii=False),
                json.dumps(inner_manifest, ensure_ascii=False),
                now_t,
                pack_id,
            ),
        )

        existing_entries = conn.execute(
            "SELECT * FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchall()
        by_key = {er["entry_key"]: er for er in existing_entries if er["entry_key"]}

        restored_ids: set[str] = set()
        for item in snap_entries:
            en = str(item.get("termEn") or "").strip()
            zh = str(item.get("termZh") or "").strip()
            brief = str(item.get("briefDef") or "").strip()
            if not en or not (zh or brief):
                continue
            zh = zh or en
            detail = str(item.get("detailDef") or "")
            aliases = list(item.get("aliases") or [])
            domain = str(item.get("domain") or prow["domain"])
            src_name = str(item.get("sourceName") or "")
            src_url = str(item.get("sourceUrl") or "")
            verified = 1 if item.get("verified", True) else 0
            is_ai = 1 if item.get("isAiGenerated") else 0
            entry_meta = item.get("entryMetadata") or {}
            rights = item.get("sourceRights") or {}
            ekey = str(item.get("entryKey") or "").strip() or en.lower()

            target_tid = str(item.get("termId") or "").strip()
            existing_row = (
                conn.execute("SELECT * FROM terms WHERE id = ?", (target_tid,)).fetchone()
                if target_tid
                else None
            )
            if not existing_row and ekey in by_key:
                existing_row = conn.execute(
                    "SELECT * FROM terms WHERE id = ?", (by_key[ekey]["term_id"],)
                ).fetchone()

            if existing_row:
                tid = existing_row["id"]
                restored_ids.add(tid)
                _upsert_pack_entry_in_conn(
                    conn,
                    pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=snap_version,
                    entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                    brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                    verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                )
                if _is_term_user_edited_in_conn(conn, existing_row):
                    if not existing_row["pack_id"]:
                        conn.execute("UPDATE terms SET pack_id = ? WHERE id = ?", (pack_id, tid))
                    preserved_count += 1
                else:
                    other_owner = conn.execute(
                        "SELECT 1 FROM term_pack_entries WHERE term_id = ? AND pack_id != ?",
                        (tid, pack_id),
                    ).fetchone()
                    next_pack_id = (
                        existing_row["pack_id"]
                        if (other_owner and existing_row["pack_id"] and existing_row["pack_id"] != pack_id)
                        else pack_id
                    )
                    conn.execute(
                        """
                        UPDATE terms SET
                            term_en = ?, aliases_json = ?, term_zh = ?, brief_def = ?, detail_def = ?,
                            domain = ?, pack_id = ?, source_name = ?, source_url = ?,
                            verified = ?, is_ai_generated = ?, entry_json = ?, source_rights = ?,
                            user_edited = 0, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            en,
                            json.dumps(aliases, ensure_ascii=False),
                            zh,
                            brief,
                            detail,
                            domain,
                            next_pack_id,
                            src_name,
                            src_url,
                            verified,
                            is_ai,
                            json.dumps(entry_meta, ensure_ascii=False),
                            json.dumps(rights, ensure_ascii=False),
                            now_d,
                            tid,
                        ),
                    )
                    updated_count += 1
                    changed_term_ids.add(tid)
            else:
                tid = target_tid or f"term-pk-{uuid.uuid4().hex[:10]}"
                restored_ids.add(tid)
                conn.execute(
                    """
                    INSERT INTO terms (
                        id, term_en, aliases_json, term_zh, brief_def, detail_def, domain, origin,
                        pack_id, source_name, source_url, verified, is_ai_generated, ignored,
                        entry_json, source_rights, user_edited, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'l1', ?, ?, ?, ?, ?, 0, ?, ?, 0, ?)
                    """,
                    (
                        tid,
                        en,
                        json.dumps(aliases, ensure_ascii=False),
                        zh,
                        brief,
                        detail,
                        domain,
                        pack_id,
                        src_name,
                        src_url,
                        verified,
                        is_ai,
                        json.dumps(entry_meta, ensure_ascii=False),
                        json.dumps(rights, ensure_ascii=False),
                        now_d,
                    ),
                )
                _upsert_pack_entry_in_conn(
                    conn,
                    pack_id=pack_id, term_id=tid, entry_key=ekey, source_version=snap_version,
                    entry_meta=entry_meta, rights=rights, en=en, zh=zh, aliases=aliases,
                    brief=brief, detail=detail, domain=domain, src_name=src_name, src_url=src_url,
                    verified=verified, is_ai=is_ai, now_t=now_t, now_d=now_d,
                )
                added_count += 1
                changed_term_ids.add(tid)

        for er in existing_entries:
            old_tid = er["term_id"]
            if old_tid in restored_ids:
                continue
            conn.execute(
                "DELETE FROM term_pack_entries WHERE pack_id = ? AND term_id = ?",
                (pack_id, old_tid),
            )
            rem_owner = conn.execute(
                "SELECT pack_id FROM term_pack_entries WHERE term_id = ? ORDER BY added_at ASC LIMIT 1",
                (old_tid,),
            ).fetchone()
            old_trow = conn.execute("SELECT * FROM terms WHERE id = ?", (old_tid,)).fetchone()
            if rem_owner:
                if old_trow and old_trow["pack_id"] == pack_id:
                    conn.execute(
                        "UPDATE terms SET pack_id = ? WHERE id = ?",
                        (rem_owner["pack_id"], old_tid),
                    )
            elif old_trow and _is_term_user_edited_in_conn(conn, old_trow):
                conn.execute("UPDATE terms SET pack_id = NULL WHERE id = ?", (old_tid,))
                preserved_count += 1
            else:
                conn.execute("DELETE FROM paper_term_occurrences WHERE term_id = ?", (old_tid,))
                conn.execute("DELETE FROM terms WHERE id = ?", (old_tid,))
                removed_count += 1
                removed_term_ids.add(old_tid)

        actual_count = conn.execute(
            "SELECT COUNT(*) FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
        ).fetchone()[0]
        conn.execute("UPDATE term_packs SET term_count = ? WHERE id = ?", (actual_count, pack_id))
        pack_obj = _row_to_term_pack(
            conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        )

    if changed_term_ids or removed_term_ids:
        enqueue_incremental_reindex(
            collection_ids=snap_bound if snap_bound else None,
            added_term_ids=list(changed_term_ids),
            removed_term_ids=list(removed_term_ids),
        )

    return {
        "pack": pack_obj,
        "restoredVersion": snap_version,
        "addedCount": added_count,
        "updatedCount": updated_count,
        "removedCount": removed_count,
        "preservedCount": preserved_count,
        "snapshotId": pre_snap_id,
    }


def update_term_pack(
    pack_id: str,
    *,
    enabled: bool | None = None,
    bound_collection_ids: list[str] | None = None,
) -> dict[str, Any] | None:
    pack_term_ids: list[str] = []
    need_reindex_cols: list[str] | None = None
    should_enqueue = False

    with get_conn() as conn:
        row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not row:
            return None
        prev_enabled = bool(row["enabled"])
        prev_bound = json.loads(row["bound_collection_ids_json"] or "[]")
        next_enabled = (1 if enabled else 0) if enabled is not None else row["enabled"]
        next_bound_list = (
            list(bound_collection_ids)
            if bound_collection_ids is not None
            else prev_bound
        )
        next_bound = json.dumps(next_bound_list, ensure_ascii=False)
        conn.execute(
            "UPDATE term_packs SET enabled = ?, bound_collection_ids_json = ?, updated_at = ? WHERE id = ?",
            (next_enabled, next_bound, _now_ts(), pack_id),
        )
        updated = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if bool(next_enabled) and (not prev_enabled or next_bound_list != prev_bound):
            pack_term_ids = [
                r["term_id"]
                for r in conn.execute(
                    "SELECT term_id FROM term_pack_entries WHERE pack_id = ?", (pack_id,)
                ).fetchall()
            ]
            if not pack_term_ids:
                pack_term_ids = [
                    r["id"]
                    for r in conn.execute(
                        "SELECT id FROM terms WHERE pack_id = ?", (pack_id,)
                    ).fetchall()
                ]
            if pack_term_ids:
                should_enqueue = True
                need_reindex_cols = next_bound_list if next_bound_list else None
        result = _row_to_term_pack(updated)

    if should_enqueue:
        enqueue_incremental_reindex(
            collection_ids=need_reindex_cols,
            added_term_ids=pack_term_ids,
        )
    return result


def uninstall_term_pack(pack_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not row:
            return None
        member_ids = [
            r["term_id"]
            for r in conn.execute(
                """
                SELECT term_id FROM term_pack_entries WHERE pack_id = ?
                UNION
                SELECT id AS term_id FROM terms WHERE pack_id = ?
                """,
                (pack_id, pack_id),
            ).fetchall()
        ]
        conn.execute("DELETE FROM term_pack_entries WHERE pack_id = ?", (pack_id,))
        conn.execute("DELETE FROM term_pack_snapshots WHERE pack_id = ?", (pack_id,))

        preserved_count = 0
        to_delete: list[str] = []
        for tid in member_ids:
            rem = conn.execute(
                "SELECT pack_id FROM term_pack_entries WHERE term_id = ? ORDER BY added_at ASC LIMIT 1",
                (tid,),
            ).fetchone()
            trow = conn.execute("SELECT * FROM terms WHERE id = ?", (tid,)).fetchone()
            if not trow:
                continue
            if rem:
                if trow["pack_id"] == pack_id:
                    conn.execute("UPDATE terms SET pack_id = ? WHERE id = ?", (rem["pack_id"], tid))
            elif _is_term_user_edited_in_conn(conn, trow):
                conn.execute("UPDATE terms SET pack_id = NULL WHERE id = ?", (tid,))
                preserved_count += 1
            else:
                to_delete.append(tid)

        if to_delete:
            placeholders = ",".join("?" for _ in to_delete)
            conn.execute(
                f"DELETE FROM term_overrides WHERE term_id IN ({placeholders})",
                tuple(to_delete),
            )
            conn.execute(
                f"DELETE FROM paper_term_occurrences WHERE term_id IN ({placeholders})",
                tuple(to_delete),
            )
            conn.execute(
                f"DELETE FROM terms WHERE id IN ({placeholders})",
                tuple(to_delete),
            )
        conn.execute("DELETE FROM term_packs WHERE id = ?", (pack_id,))
        return {
            "ok": True,
            "removedCount": len(to_delete),
            "preservedCount": preserved_count,
        }


def export_term_pack(pack_id: str, domain: str | None = None) -> dict[str, Any] | None:
    with get_conn() as conn:
        if pack_id in ("personal", "all"):
            sql = "SELECT * FROM terms WHERE ignored = 0"
            params: list[Any] = []
            if pack_id == "personal":
                sql += " AND (pack_id IS NULL OR user_edited = 1 OR id IN (SELECT term_id FROM term_overrides))"
            if domain and domain != "all":
                sql += " AND domain = ?"
                params.append(domain)
            sql += " ORDER BY rowid DESC"
            raw_rows = conn.execute(sql, tuple(params)).fetchall()
            pack_map, override_set = _load_term_relations_in_conn(conn, [r["id"] for r in raw_rows])
            trows = [
                _row_to_term(
                    r,
                    include_metadata=True,
                    pack_ids=pack_map.get(r["id"]),
                    has_override=r["id"] in override_set,
                )
                for r in raw_rows
            ]
            name = "个人术语库导出" if pack_id == "personal" else "全库术语包导出"
            if domain and domain != "all":
                name = f"{name} · {domain}"
            return {
                "schemaVersion": 1,
                "id": f"pack-export-{pack_id}-{uuid.uuid4().hex[:6]}",
                "name": name,
                "category": "Biology" if domain == "Biology" else ("Math" if domain == "Math" else "AI"),
                "domain": domain if domain and domain != "all" else "AI / LLM",
                "version": "1.0.0",
                "author": "PaperLens User",
                "license": NO_LICENSE,
                "rightsNotice": "No new license granted. Check each source and its original terms before sharing.",
                "description": f"从 PaperLens 导出的标准术语包（共 {len(trows)} 条词条）",
                "terms": [
                    {
                        **{k: v for k, v in t["entryMetadata"].items() if k != "id"},
                        "termEn": t["termEn"],
                        "aliases": t["aliases"],
                        "termZh": t["termZh"],
                        "briefDef": t["briefDef"],
                        "detailDef": t["detailDef"],
                        "domain": t["domain"],
                        "sourceRights": t["sourceRights"] or {"license": NO_LICENSE},
                        "userEdited": t["userEdited"],
                        "sourceName": t.get("sourceName") or "PaperLens 本地库",
                        "sourceUrl": t.get("sourceUrl") or "",
                        "verified": bool(t.get("verified", True)),
                        "isAiGenerated": bool(t.get("isAiGenerated", False)),
                    }
                    for t in trows
                ],
            }

        prow = conn.execute("SELECT * FROM term_packs WHERE id = ?", (pack_id,)).fetchone()
        if not prow:
            return None
        pack = _row_to_term_pack(prow)
        member_rows = conn.execute(
            """
            SELECT t.* FROM terms t
            JOIN term_pack_entries tpe ON tpe.term_id = t.id
            WHERE tpe.pack_id = ?
            ORDER BY tpe.rowid ASC
            """,
            (pack_id,),
        ).fetchall()
        if not member_rows:
            member_rows = conn.execute(
                "SELECT * FROM terms WHERE pack_id = ? ORDER BY rowid ASC", (pack_id,)
            ).fetchall()
        pack_map, override_set = _load_term_relations_in_conn(conn, [r["id"] for r in member_rows])
        trows = [
            _row_to_term(
                r,
                include_metadata=True,
                pack_ids=pack_map.get(r["id"]),
                has_override=r["id"] in override_set,
            )
            for r in member_rows
        ]
        # Older installations may have retained V1 rows without IDs after a V2 re-import.
        if pack.get("schemaVersion") == 2:
            seen = set()
            for term in trows:
                entry = term["entryMetadata"]
                if not entry.get("id") or entry["id"] in seen:
                    entry["id"] = "legacy-" + hashlib.sha256(term["id"].encode()).hexdigest()
                seen.add(entry["id"])
        mixed = any(
            t["userEdited"] or t["hasPersonalOverride"] or t["sourceRights"].get("license") != pack["license"]
            for t in trows
        )
        return {
            **{k: v for k, v in json.loads(prow["manifest_json"]).items() if k != "integrity"},
            "schemaVersion": pack.get("schemaVersion", 1),
            "licensing": {**pack.get("licensing", {}), "license": NO_LICENSE if mixed else pack["license"]},
            "id": pack["id"],
            "name": pack["name"],
            "category": pack["category"],
            "domain": pack["domain"],
            "version": pack["version"],
            "author": pack["author"],
            "license": NO_LICENSE if mixed else pack["license"],
            **({"originalPackLicense": pack["license"]} if mixed else {}),
            **({"legacyLicense": pack["legacyLicense"]} if pack["legacyLicense"] else {}),
            "description": pack["description"],
            "terms": [
                {
                    **t["entryMetadata"],
                    "termEn": t["termEn"],
                    "aliases": t["aliases"],
                    "termZh": t["termZh"],
                    "briefDef": t["briefDef"],
                    "detailDef": t["detailDef"],
                    "domain": t["domain"],
                    "sourceRights": t["sourceRights"],
                    "userEdited": t["userEdited"],
                    "sourceName": t.get("sourceName") or pack["name"],
                    "sourceUrl": t.get("sourceUrl") or "",
                    "verified": bool(t.get("verified", True)),
                    "isAiGenerated": bool(t.get("isAiGenerated", False)),
                }
                for t in trows
            ],
        }


def list_term_registries() -> list[dict[str, Any]]:
    with get_conn() as conn:
        return [
            _row_to_term_registry(r)
            for r in conn.execute("SELECT * FROM term_registries ORDER BY rowid ASC")
        ]


def create_term_registry(name: str, url: str) -> dict[str, Any]:
    rid = f"reg-{uuid.uuid4().hex[:10]}"
    now_t = _now_ts()
    with get_conn() as conn:
        existing = conn.execute("SELECT * FROM term_registries WHERE url = ?", (url,)).fetchone()
        if existing:
            conn.execute(
                "UPDATE term_registries SET name = ?, enabled = 1 WHERE id = ?",
                (name.strip() or existing["name"], existing["id"]),
            )
            row = conn.execute("SELECT * FROM term_registries WHERE id = ?", (existing["id"],)).fetchone()
            return _row_to_term_registry(row)
        conn.execute(
            """
            INSERT INTO term_registries (id, name, url, enabled, cached_index_json, created_at)
            VALUES (?, ?, ?, 1, '[]', ?)
            """,
            (rid, name.strip() or url, url.strip(), now_t),
        )
        row = conn.execute("SELECT * FROM term_registries WHERE id = ?", (rid,)).fetchone()
        return _row_to_term_registry(row)


def delete_term_registry(reg_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM term_registries WHERE id = ?", (reg_id,))
        return cur.rowcount > 0


def save_term_registry_cache(
    reg_id: str,
    packs: list[dict[str, Any]] | None = None,
    *,
    fetched_at: str | None = None,
    error: str = "",
) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM term_registries WHERE id = ?", (reg_id,)).fetchone()
        if not row:
            return None
        next_json = (
            json.dumps(packs, ensure_ascii=False)
            if packs is not None
            else row["cached_index_json"]
        )
        next_fetched = fetched_at if fetched_at is not None else row["last_fetched_at"]
        conn.execute(
            """
            UPDATE term_registries SET
                cached_index_json = ?,
                last_fetched_at = ?,
                last_error = ?
            WHERE id = ?
            """,
            (next_json, next_fetched, error, reg_id),
        )
        updated = conn.execute("SELECT * FROM term_registries WHERE id = ?", (reg_id,)).fetchone()
        return _row_to_term_registry(updated)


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
        "color": row["color"] if row["color"] in _VALID_ANNOTATION_COLORS else "amber",
        "quote": row["quote"] or "",
        "note": row["note"] or "",
        "rects": rects if isinstance(rects, list) else [],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def list_paper_annotations(paper_id: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM paper_annotations
            WHERE paper_id = ?
            ORDER BY page_num ASC, created_at ASC, rowid ASC
            """,
            (paper_id,),
        ).fetchall()
        return [_annotation_row_to_dict(r) for r in rows]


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
    clean_color = color if color in _VALID_ANNOTATION_COLORS else "amber"
    clean_rects = _clamp_rects(rects)
    now_t = _now_ts()
    page_num = max(1, int(page_num or 1))
    quote = (quote or "").strip()[:4000]
    note = (note or "").strip()[:4000]
    with get_conn() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            "SELECT * FROM paper_annotations WHERE paper_id = ? AND page_num = ? ORDER BY rowid DESC",
            (paper_id, page_num),
        )
        matches = []
        for ann in map(_annotation_row_to_dict, rows):
            if _same_annotation_span(ann, quote, clean_rects):
                matches.append(ann)
                continue
            if ann["color"] == "none" or not clean_rects:
                continue
            visible = _subtract_highlight(ann["rects"], clean_rects)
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
            return _annotation_row_to_dict(row)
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
        return _annotation_row_to_dict(row)


def update_paper_annotation(
    paper_id: str,
    ann_id: str,
    *,
    color: str | None = None,
    note: str | None = None,
) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_annotations WHERE id = ? AND paper_id = ?",
            (ann_id, paper_id),
        ).fetchone()
        if not row:
            return None
        next_color = color if (color is not None and color in _VALID_ANNOTATION_COLORS) else row["color"]
        next_note = (note or "").strip()[:4000] if note is not None else row["note"]
        now_t = _now_ts()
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
        return _annotation_row_to_dict(updated)


def delete_paper_annotation(paper_id: str, ann_id: str) -> bool:
    with get_conn() as conn:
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
    with get_conn() as conn:
        row = conn.execute(
            "SELECT notations_extracted FROM papers WHERE id = ?", (paper_id,)
        ).fetchone()
        return bool(row and row["notations_extracted"])


def list_paper_notations(paper_id: str) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM paper_notations
            WHERE paper_id = ?
            ORDER BY page_num ASC, is_manual DESC, created_at ASC, rowid ASC
            """,
            (paper_id,),
        ).fetchall()
        return [_notation_row_to_dict(r) for r in rows]


def replace_auto_notations(paper_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    now_t = _now_ts()
    with get_conn() as conn:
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
    return list_paper_notations(paper_id)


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
    now_t = _now_ts()
    with get_conn() as conn:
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
        return _notation_row_to_dict(row)


def update_paper_notation(
    paper_id: str,
    not_id: str,
    *,
    symbol: str | None = None,
    definition: str | None = None,
    page_num: int | None = None,
    source_sentence: str | None = None,
) -> dict[str, Any] | None:
    with get_conn() as conn:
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
        return _notation_row_to_dict(updated)


def delete_paper_notation(paper_id: str, not_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM paper_notations WHERE id = ? AND paper_id = ?",
            (not_id, paper_id),
        )
        return cur.rowcount > 0


# ---------- Background Indexing & Reference Match Helpers ----------


def list_unindexed_paper_ids(limit: int = 200) -> list[str]:
    with get_conn() as conn:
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
    with get_conn() as conn:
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
    if src not in _VALID_CELL_SOURCES:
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
    with get_conn() as conn:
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
    with get_conn() as conn:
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

        pids = _sanitize_paper_ids(raw_pids)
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
        cells = [_matrix_cell_row_to_dict(cr) for cr in crows]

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
    clean_cols = _sanitize_matrix_columns(columns)
    clean_pids = _sanitize_paper_ids(paper_ids)
    now_t = _now_ts()
    with get_conn() as conn:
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
    created = get_matrix(mid)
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
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM literature_matrices WHERE id = ?", (matrix_id,)
        ).fetchone()
        if not row:
            return None

        next_name = (name.strip()[:120] or row["name"]) if name is not None else row["name"]
        next_preset = (preset_id.strip()[:40] or "general") if preset_id is not None else row["preset_id"]
        next_cols_json = row["columns_json"]
        if columns is not None:
            clean_cols = _sanitize_matrix_columns(columns)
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
            clean_pids = _sanitize_paper_ids(paper_ids)
            next_pids_json = json.dumps(clean_pids, ensure_ascii=False)

        now_t = _now_ts()
        conn.execute(
            """
            UPDATE literature_matrices
            SET name = ?, preset_id = ?, columns_json = ?, paper_ids_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (next_name, next_preset, next_cols_json, next_pids_json, now_t, matrix_id),
        )
    return get_matrix(matrix_id)


def delete_matrix(matrix_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM literature_matrices WHERE id = ?", (matrix_id,))
        return cur.rowcount > 0


def get_matrix_cells_map(matrix_id: str) -> dict[tuple[str, str], dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM matrix_cells WHERE matrix_id = ?", (matrix_id,)
        ).fetchall()
        return {(str(r["paper_id"]), str(r["column_id"])): _matrix_cell_row_to_dict(r) for r in rows}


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
    clean_src = source if source in _VALID_CELL_SOURCES else "manual"
    if clean_val == "—":
        clean_src = "empty"
        clean_page = None
        clean_quote = ""
        clean_verified = 0
    else:
        clean_page = max(1, int(page_num)) if page_num is not None else None
        clean_verified = 1 if verified else 0

    now_t = _now_ts()
    with get_conn() as conn:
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
        return _matrix_cell_row_to_dict(row)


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
    prev_dt = _parse_iso(prev)
    if prev_dt is not None and now <= prev_dt:
        now = prev_dt + timedelta(milliseconds=1)
    return now.isoformat(timespec="milliseconds")


def _is_newer(candidate: Any, baseline: Any) -> bool:
    a = _parse_iso(candidate)
    b = _parse_iso(baseline)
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
    conn.executescript(_LEARNING_SCHEMA_SQL)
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
        _migrate_learning_schema_v2_in_conn(conn)
    cache_cols = {r[1] for r in conn.execute("PRAGMA table_info(translation_cache)").fetchall()}
    if current < 3 or "updated_seq" not in cache_cols:
        _migrate_translation_cache_v3_in_conn(conn)
    mm_tbl = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_mindmaps'"
    ).fetchone()
    if current < 4 or mm_tbl is None:
        from . import mindmap_repo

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
        note = _row_to_paper_note(r)
        _sync_note_fts_in_conn(
            conn, note["id"], note["paperId"], note["kind"],
            _note_index_text(note["sourceLabel"], note["question"], note["content"]),
        )
    for r in conn.execute("SELECT * FROM paper_formula_notes").fetchall():
        note = _row_to_formula_note(r, include_image=False)
        _sync_note_fts_in_conn(conn, note["id"], note["paperId"], "formula", _formula_note_index_text(note))
    conn.execute("INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (2, ?)", (_iso_now(),))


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
    conn.executescript(_TRANSLATION_CACHE_DDL)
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
    conn.execute("INSERT OR REPLACE INTO schema_migrations(version, applied_at) VALUES (3, ?)", (_iso_now(),))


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
        "anchor": _load_json_obj(row["anchor_json"], {}),
        "question": row["question"],
        "content": row["content"],
        "symbols": _load_json_obj(row["symbols_json"], []),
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
        (note_id, paper_id, kind, source_key or "", reason, json.dumps(snapshot, ensure_ascii=False), _iso_now()),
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
        (paper_id, note_id, kind, source_key or "", json.dumps(snapshot, ensure_ascii=False), _iso_now()),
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
            json.dumps(remote_snapshot, ensure_ascii=False), _iso_now(),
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
        "remoteSnapshot": _load_json_obj(row["remote_snapshot_json"], {}),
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
        return "formula", _row_to_formula_note(row)
    row = conn.execute(
        "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
    ).fetchone()
    if row is not None:
        return row["kind"], _row_to_paper_note(row)
    return None, None


# ---- formula notes (existing feature, now with sourceKey / revision / tombstone) ----


def _apply_formula_note_update(
    conn: sqlite3.Connection, existing: sqlite3.Row, payload: dict[str, Any], *, reason: str = "overwrite"
) -> dict[str, Any]:
    old = _row_to_formula_note(existing)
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
    _insert_note_revision(
        conn, note_id=existing["id"], paper_id=existing["paper_id"], kind="formula",
        source_key=old["sourceKey"], reason=reason, snapshot=old,
    )
    ts = _next_iso(existing["updated_at"] or existing["created_at"])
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
    new = _row_to_formula_note(row)
    _sync_note_fts_in_conn(conn, existing["id"], existing["paper_id"], "formula", _formula_note_index_text(new))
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
            raise NoteConflictError("formula", _row_to_formula_note(existing))
        return _apply_formula_note_update(
            conn, existing, payload, reason=str(payload.get("_revisionReason") or "overwrite")
        )
    note_id = explicit_id or f"fn-{uuid.uuid4().hex[:12]}"
    if conn.execute("SELECT 1 FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone():
        note_id = f"fn-{uuid.uuid4().hex[:12]}"
    if not source_key:
        source_key = f"formula:{note_id}"
    ts = _iso_now()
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
    note = _row_to_formula_note(row)
    _sync_note_fts_in_conn(conn, note_id, paper_id, "formula", _formula_note_index_text(note))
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
    old = _row_to_paper_note(existing)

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
    _insert_note_revision(
        conn, note_id=old["id"], paper_id=old["paperId"], kind=old["kind"],
        source_key=old["sourceKey"], reason=reason, snapshot=old,
    )
    ts = updated_at or _next_iso(old["updatedAt"])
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
    new = _row_to_paper_note(row)
    _sync_note_fts_in_conn(
        conn, old["id"], old["paperId"], old["kind"],
        _note_index_text(new["sourceLabel"], new["question"], new["content"]),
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
            raise NoteConflictError(kind, _row_to_paper_note(existing))
        return _apply_note_update(
            conn, existing, payload, reason=str(payload.get("_revisionReason") or "overwrite")
        )
    new_id = note_id or f"note-{uuid.uuid4().hex[:12]}"
    if conn.execute("SELECT 1 FROM paper_notes WHERE id = ?", (new_id,)).fetchone():
        new_id = f"note-{uuid.uuid4().hex[:12]}"
    ts = _iso_now()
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
    note = _row_to_paper_note(row)
    _sync_note_fts_in_conn(
        conn, new_id, paper_id, kind, _note_index_text(note["sourceLabel"], note["question"], note["content"])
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
    with get_conn() as conn:
        return [_row_to_paper_note(r) for r in conn.execute(sql, args).fetchall()]


def get_paper_note(paper_id: str, note_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
        ).fetchone()
        if row is None:
            return None
        note = _row_to_paper_note(row)
        note["history"] = list_note_revisions(paper_id, note_id)
        return note


def create_paper_note(paper_id: str, payload: dict[str, Any], *, force: bool = False) -> dict[str, Any]:
    with get_conn() as conn:
        return _create_paper_note_in_conn(conn, paper_id, payload, force=force)


def update_paper_note(
    paper_id: str, note_id: str, patch: dict[str, Any], *,
    expected_updated_at: str | None = None, force: bool = False,
) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id)
        ).fetchone()
        if row is None:
            return None
        if expected_updated_at and row["updated_at"] != expected_updated_at and not force:
            raise NoteConflictError(row["kind"], _row_to_paper_note(row), "笔记已被更新，请刷新后再试")
        return _apply_note_update(conn, row, patch)


def _delete_note_in_conn(
    conn: sqlite3.Connection, paper_id: str, note_id: str, *, reason: str = "delete"
) -> bool:
    kind, note = _get_note_in_conn(conn, paper_id, note_id)
    if note is None or kind is None:
        return False
    source_key = str(note.get("sourceKey") or "")
    if kind == "formula":
        conn.execute("DELETE FROM paper_formula_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id))
    else:
        conn.execute("DELETE FROM paper_notes WHERE id = ? AND paper_id = ?", (note_id, paper_id))
    _insert_note_revision(
        conn, note_id=note_id, paper_id=paper_id, kind=kind, source_key=source_key, reason=reason, snapshot=note
    )
    _upsert_note_tombstone(
        conn, paper_id=paper_id, note_id=note_id, kind=kind, source_key=source_key, snapshot=note
    )
    _delete_note_fts_in_conn(conn, note_id)
    return True


def delete_paper_note(paper_id: str, note_id: str) -> bool:
    with get_conn() as conn:
        kind, note = _get_note_in_conn(conn, paper_id, note_id)
        if note is None or kind == "formula":
            return False
        return _delete_note_in_conn(conn, paper_id, note_id)


def _restore_note_in_conn(conn: sqlite3.Connection, paper_id: str, note_id: str) -> dict[str, Any] | None:
    t = conn.execute(
        "SELECT * FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, note_id)
    ).fetchone()
    if t is None:
        return None
    kind = t["kind"]
    snap = _load_json_obj(t["snapshot_json"], {})
    ts = _iso_now()
    if kind == "formula":
        existing = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone()
        if existing is not None:
            note = _row_to_formula_note(existing)
        else:
            clash = conn.execute(
                "SELECT * FROM paper_formula_notes WHERE paper_id = ? AND source_key = ?",
                (paper_id, t["source_key"]),
            ).fetchone()
            if clash is not None:
                raise NoteConflictError("formula", _row_to_formula_note(clash), "已有同来源的公式笔记，无法回退该版本")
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
            note = _row_to_formula_note(row)
            _sync_note_fts_in_conn(conn, note_id, paper_id, "formula", _formula_note_index_text(note))
    else:
        existing = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (note_id,)).fetchone()
        if existing is not None:
            note = _row_to_paper_note(existing)
        else:
            clash = conn.execute(
                "SELECT * FROM paper_notes WHERE paper_id = ? AND kind = ? AND source_key = ?",
                (paper_id, kind, t["source_key"]),
            ).fetchone()
            if clash is not None:
                raise NoteConflictError(kind, _row_to_paper_note(clash), "已有同来源的笔记，无法回退该版本")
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
            note = _row_to_paper_note(row)
            _sync_note_fts_in_conn(
                conn, note_id, paper_id, kind,
                _note_index_text(note["sourceLabel"], note["question"], note["content"]),
            )
    conn.execute("DELETE FROM note_tombstones WHERE paper_id = ? AND note_id = ?", (paper_id, note_id))
    _insert_note_revision(
        conn, note_id=note_id, paper_id=paper_id, kind=kind, source_key=t["source_key"], reason="restore", snapshot=snap
    )
    return note


def restore_note(paper_id: str, note_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        return _restore_note_in_conn(conn, paper_id, note_id)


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
    with get_conn() as conn:
        for r in conn.execute(sql, args).fetchall():
            snap = _load_json_obj(r["snapshot_json"], {})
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
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM note_tombstones WHERE paper_id = ? ORDER BY deleted_at DESC", (paper_id,)
        ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        snap = _load_json_obj(r["snapshot_json"], {})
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
    with get_conn() as conn:
        return [_row_to_conflict(r) for r in conn.execute(sql, (paper_id,)).fetchall()]


def resolve_note_conflict(paper_id: str, conflict_id: int, resolution: str = "keep_local") -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM note_conflicts WHERE id = ? AND paper_id = ?", (conflict_id, paper_id)
        ).fetchone()
        if row is None:
            return None
        if row["resolved_at"]:
            return _row_to_conflict(row)
        if resolution == "accept_remote":
            kind = row["kind"]
            remote = _load_json_obj(row["remote_snapshot_json"], {})
            note_id = row["note_id"]
            if row["local_state"] == "deleted":
                restored = _restore_note_in_conn(conn, paper_id, note_id)
                if restored is None:
                    if kind == "formula":
                        _create_formula_note_in_conn(conn, paper_id, {**remote, "id": note_id}, force=True)
                    else:
                        _create_paper_note_in_conn(
                            conn, paper_id, {**remote, "id": note_id, "kind": kind}, force=True
                        )
                elif kind == "formula":
                    r2 = conn.execute("SELECT * FROM paper_formula_notes WHERE id = ?", (note_id,)).fetchone()
                    _apply_formula_note_update(conn, r2, remote, reason="conflict_accept_remote")
                else:
                    r2 = conn.execute("SELECT * FROM paper_notes WHERE id = ?", (note_id,)).fetchone()
                    _apply_note_update(conn, r2, remote, reason="conflict_accept_remote")
            else:  # local newer update vs. remote deletion -> accept the remote deletion
                _delete_note_in_conn(conn, paper_id, note_id, reason="conflict_accept_remote_delete")
        conn.execute("UPDATE note_conflicts SET resolved_at = ? WHERE id = ?", (_iso_now(), conflict_id))
        updated = conn.execute("SELECT * FROM note_conflicts WHERE id = ?", (conflict_id,)).fetchone()
        return _row_to_conflict(updated)


def sync_paper_notes(paper_id: str, items: list[dict[str, Any]], *, force: bool = False) -> dict[str, Any]:
    """Two-way note sync.

    * Pushing the same note again is idempotent (same id / logical sourceKey, no duplicate).
    * A local deletion (tombstone) always wins: a remote alive version never resurrects it;
      the conflict is recorded for the user to resolve via the restore entry point.
    * A remote deletion never beats a newer local update: it is recorded as a conflict too.
    """
    applied: list[str] = []
    conflicts: list[dict[str, Any]] = []
    with get_conn() as conn:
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
                    _insert_note_conflict(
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
                if _is_newer(local_updated, remote_updated) and not force:
                    _insert_note_conflict(
                        conn, paper_id=paper_id, note_id=local_row["id"], kind=kind, source_key=source_key,
                        local_state="updated", remote_updated_at=remote_updated, remote_snapshot=snapshot,
                    )
                    conflicts.append(
                        {"noteId": local_row["id"], "kind": kind, "reason": "local_newer_than_remote_delete",
                         "remoteUpdatedAt": remote_updated}
                    )
                    continue
                _delete_note_in_conn(conn, paper_id, local_row["id"], reason="remote_delete")
                applied.append(f"deleted:{local_row['id']}")
                continue
            if local_row is not None:
                local_updated = local_row["updated_at"] or local_row["created_at"]
                if _is_newer(remote_updated, local_updated) or force:
                    if kind == "formula":
                        patch = {**snapshot, "sourceKey": local_row["source_key"]}
                        _apply_formula_note_update(conn, local_row, patch, reason="remote_overwrite")
                    else:
                        patch = {**snapshot, "sourceKey": local_row["source_key"]}
                        _apply_note_update(
                            conn, local_row, patch, reason="remote_overwrite", updated_at=_next_iso(local_updated)
                        )
                    applied.append(f"updated:{local_row['id']}")
            else:
                if kind == "formula":
                    created = _create_formula_note_in_conn(
                        conn, paper_id, {**snapshot, "id": note_id or None}, force=False
                    )
                else:
                    created = _create_paper_note_in_conn(
                        conn, paper_id, {**snapshot, "id": note_id or None, "kind": kind, "sourceKey": source_key},
                        force=False,
                    )
                applied.append(f"created:{created['id']}")
        notes: list[dict[str, Any]] = [
            _row_to_paper_note(r)
            for r in conn.execute(
                "SELECT * FROM paper_notes WHERE paper_id = ? ORDER BY created_at ASC, rowid ASC", (paper_id,)
            ).fetchall()
        ]
        for r in conn.execute(
            "SELECT * FROM paper_formula_notes WHERE paper_id = ? ORDER BY created_at DESC, rowid DESC",
            (paper_id,),
        ).fetchall():
            notes.append(_row_to_formula_note(r))
        tombstones = [
            {"noteId": r["note_id"], "kind": r["kind"], "sourceKey": r["source_key"], "deletedAt": r["deleted_at"]}
            for r in conn.execute(
                "SELECT * FROM note_tombstones WHERE paper_id = ? ORDER BY deleted_at DESC", (paper_id,)
            ).fetchall()
        ]
        open_conflicts = [
            _row_to_conflict(r)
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
        anchor = _load_json_obj(row["anchor_json"], {})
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
    anchor = _load_json_obj(row["anchor_json"], {})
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
            item = _note_hit_dict(conn, nid, r["paper_id"], r["kind"], snip)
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
                item = _note_hit_dict(conn, nid, r["paper_id"], r["kind"], snip)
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
        if "-" in token or token in _REAL_HYPHEN_PREFIXES:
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
    return translation_source_hash(_normalize_translation_source(text))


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
    normalized = _normalize_translation_source(source_text)
    if not normalized:
        return None
    h = translation_source_hash(normalized)
    sql_base = (
        "SELECT tc.translated_text FROM translation_cache tc "
        "JOIN papers p ON p.id = tc.paper_id "
        "WHERE tc.source_hash = ? AND tc.target_lang = ? AND tc.context_hash = ? "
        "AND tc.normalized_text = ? AND p.deleted_at IS NULL "
    )
    with get_conn() as conn:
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
    hit = lookup_cached_translation(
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
    normalized = normalized_text if normalized_text is not None else _normalize_translation_source(source_text)
    if not normalized:
        return
    h = translation_source_hash(normalized)
    now = _iso_now()
    with get_conn() as conn:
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
    with get_conn() as conn:
        r = conn.execute(
            "SELECT COUNT(*) AS cnt FROM translation_cache tc JOIN papers p ON p.id = tc.paper_id "
            "WHERE p.deleted_at IS NULL"
        ).fetchone()
    return {"count": int(r["cnt"] or 0)}


def clear_translation_cache() -> int:
    """清空全部翻译缓存（只删缓存表，不删除任何翻译笔记）。返回删除的缓存条数。"""
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM translation_cache")
        return cur.rowcount
