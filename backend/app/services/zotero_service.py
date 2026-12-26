from __future__ import annotations

import html
import os
import re
import shutil
import sqlite3
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from . import secret_store

ZOTERO_CLOUD_BASE = "https://api.zotero.org"


def _read_zotero_prefs_paths() -> tuple[str | None, str | None]:
    """Inspect Zotero profiles.ini -> prefs.js for custom dataDir & baseAttachmentPath."""
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if not appdata:
            return None, None
        zot_root = Path(appdata) / "Zotero" / "Zotero"
    elif sys.platform == "darwin":
        candidates = [
            Path.home() / "Library" / "Application Support" / "Zotero",
            Path.home() / "Library" / "Application Support" / "Zotero" / "Zotero",
        ]
        zot_root = next((c for c in candidates if (c / "profiles.ini").exists()), candidates[0])
    else:
        zot_root = Path.home() / ".zotero" / "zotero"
    profiles_ini = zot_root / "profiles.ini"
    if not profiles_ini.exists():
        return None, None

    data_dir: str | None = None
    base_att: str | None = None
    rel_paths: list[tuple[bool, str]] = []
    cur_rel = True
    cur_path = ""

    for line in profiles_ini.read_text(encoding="utf-8", errors="ignore").splitlines():
        s = line.strip()
        if s.startswith("["):
            if cur_path:
                rel_paths.append((cur_rel, cur_path))
            cur_rel = True
            cur_path = ""
        elif s.lower().startswith("isrelative="):
            cur_rel = s.split("=", 1)[1].strip() == "1"
        elif s.lower().startswith("path="):
            cur_path = s.split("=", 1)[1].strip()
    if cur_path:
        rel_paths.append((cur_rel, cur_path))

    for is_rel, raw_p in rel_paths:
        prof_dir = (zot_root / raw_p) if is_rel else Path(raw_p)
        prefs_js = prof_dir / "prefs.js"
        if not prefs_js.exists():
            continue
        content = prefs_js.read_text(encoding="utf-8", errors="ignore")
        use_dir_m = re.search(
            r'user_pref\("extensions\.zotero\.useDataDir",\s*(true|false)\)', content
        )
        dir_m = re.search(
            r'user_pref\("extensions\.zotero\.dataDir",\s*"([^"]+)"\)', content
        )
        base_m = re.search(
            r'user_pref\("extensions\.zotero\.baseAttachmentPath",\s*"([^"]+)"\)', content
        )
        if dir_m and (not use_dir_m or use_dir_m.group(1) == "true"):
            data_dir = dir_m.group(1).replace("\\\\", "\\")
        if base_m:
            base_att = base_m.group(1).replace("\\\\", "\\")
        if data_dir or base_att:
            break
    return data_dir, base_att


def _find_sqlite_in_dir(base: str | Path | None) -> Path | None:
    if not base:
        return None
    p = Path(str(base).strip().strip('"').strip("'"))
    if p.is_file() and p.name.lower() == "zotero.sqlite":
        return p
    if not p.exists():
        return None
    candidates = [
        p / "zotero.sqlite",
        p / "data" / "zotero.sqlite",
        p / "Zotero" / "zotero.sqlite",
        p / "storage" / "zotero.sqlite",
    ]
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def _detect_zotero_exe(data_dir: str) -> str | None:
    if sys.platform == "darwin":
        candidates: list[Path] = [
            Path("/Applications/Zotero.app"),
            Path.home() / "Applications" / "Zotero.app",
        ]
        if data_dir and data_dir.strip():
            candidates.append(Path(data_dir) / "Zotero.app")
        for c in candidates:
            if c.is_dir():
                return str(c)
        return None
    if sys.platform != "win32":
        return None
    candidates = []
    if data_dir and data_dir.strip():
        candidates.extend([
            Path(data_dir) / "Zotero_win-x64" / "zotero.exe",
            Path(data_dir) / "zotero.exe",
        ])
    candidates.extend([
        Path(r"C:\Program Files\Zotero\zotero.exe"),
        Path(r"C:\Program Files (x86)\Zotero\zotero.exe"),
    ])
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        candidates.append(Path(local_app) / "Programs" / "Zotero" / "zotero.exe")
    for c in candidates:
        if c.is_file():
            return str(c)
    return None


def _resolve_candidate_data_dir(configured_dir: str) -> tuple[Path | None, Path | None]:
    """Return (sqlite_path, resolved_data_dir)."""
    prefs_dir, _ = _read_zotero_prefs_paths()
    search_dirs: list[str | None] = [
        configured_dir,
        prefs_dir,
        str(Path.home() / "Zotero"),
    ]
    if sys.platform == "win32":
        user_home = os.environ.get("USERPROFILE", "")
        if user_home:
            search_dirs.append(str(Path(user_home) / "Zotero"))
        search_dirs.append(r"D:\Zotero")
    for candidate in search_dirs:
        sqlite_path = _find_sqlite_in_dir(candidate)
        if sqlite_path:
            return sqlite_path, sqlite_path.parent
    return None, None


async def probe_zotero(config: dict[str, Any]) -> dict[str, Any]:
    configured_dir = str(config.get("dataDir") or "").strip()
    sqlite_path, resolved_dir = _resolve_candidate_data_dir(configured_dir)
    storage_exists = bool(resolved_dir and (resolved_dir / "storage").is_dir())
    exe_path = _detect_zotero_exe(configured_dir)

    port = int(config.get("localApiPort") or 23119)
    local_api_online = False
    try:
        async with httpx.AsyncClient(timeout=1.5) as client:
            resp = await client.get(f"http://127.0.0.1:{port}/api/users/0/collections?limit=1")
            local_api_online = resp.status_code == 200
    except Exception:
        local_api_online = False

    user_id = str(config.get("userId") or "").strip()
    api_key = str(config.get("apiKey") or "").strip()
    library_type = str(config.get("libraryType") or "users").strip() or "users"
    web_configured = bool(user_id and api_key)
    web_online = False
    web_write_access = False
    web_error = ""

    if web_configured:
        headers = {"Zotero-API-Version": "3", "Zotero-API-Key": api_key}
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                # Use /keys/current with Zotero-API-Key header so the secret never appears in URLs/logs
                key_resp = await client.get(f"{ZOTERO_CLOUD_BASE}/keys/current", headers=headers)
                if key_resp.status_code == 200:
                    key_data = key_resp.json()
                    access = key_data.get("access", {}).get("user", {})
                    web_online = True
                    web_write_access = bool(access.get("write") or access.get("notes"))
                else:
                    col_resp = await client.get(
                        f"{ZOTERO_CLOUD_BASE}/{library_type}/{user_id}/collections?limit=1",
                        headers=headers,
                    )
                    if col_resp.status_code == 200:
                        web_online = True
                    else:
                        web_error = f"HTTP {col_resp.status_code}"
        except Exception as exc:
            web_error = secret_store.redact_secret_text(str(exc), [api_key])

    if sqlite_path:
        recommended = "local"
        hint = f"已就绪：检测到本地数据库 {sqlite_path}（只读快照读取，绝不锁库）。"
        if web_online:
            hint += "云端 Web API 也已连通，支持手动回写笔记。"
        elif not web_configured:
            hint += "如需「手动回写中文导读/公式笔记到 Zotero」，可补充下方 Web API Key。"
    elif local_api_online:
        recommended = "local_api"
        hint = f"Zotero 本地端口 {port} 在线，可直接通过本地 API 同步。"
    elif web_online:
        recommended = "web"
        hint = "本地暂未找到 zotero.sqlite，已连通 Zotero 云端 Web API，可直接从云端同步。"
    else:
        recommended = "none"
        if exe_path:
            hint = (
                f"已检测到 Zotero 程序（{exe_path}），但未在 {configured_dir} 或默认目录找到 zotero.sqlite。"
                "请先打开一次 Zotero 创建/迁移数据目录（可在 Zotero「编辑 → 设置 → 高级 → 文件和文件夹」查看数据目录），或填写云端 User ID 与 API Key。"
            )
        else:
            hint = f"未在 {configured_dir} 找到 zotero.sqlite，且本机 23119 端口与云端 Key 均未连通。"

    if web_error:
        hint += f"（Web API 检查失败：{web_error}）"

    return {
        "configuredDataDir": configured_dir,
        "resolvedDataDir": str(resolved_dir) if resolved_dir else None,
        "sqlitePath": str(sqlite_path) if sqlite_path else None,
        "sqliteFound": bool(sqlite_path),
        "storageExists": storage_exists,
        "exePath": exe_path,
        "localApiOnline": local_api_online,
        "webApiConfigured": web_configured,
        "webApiOnline": web_online,
        "webApiWriteAccess": web_write_access,
        "recommendedMode": recommended,
        "hint": hint,
    }


def _extract_year(raw: str | None) -> int:
    if not raw:
        return datetime.now().year
    m = re.search(r"(19|20)\d{2}", str(raw))
    return int(m.group(0)) if m else datetime.now().year


def _extract_arxiv_id(raw_url: str | None, extra: str | None) -> str | None:
    for candidate in (raw_url or "", extra or ""):
        m = re.search(r"(?:arxiv\.org/(?:abs|pdf)/|arXiv:)\s*(\d{4}\.\d{4,5}(?:v\d+)?)", candidate, re.I)
        if m:
            return m.group(1)
    return None


def _build_zotero_bibtex(
    key: str,
    item_type: str,
    title: str,
    authors: list[str],
    year: int,
    venue: str,
    doi: str | None,
    arxiv_id: str | None,
) -> str:
    bib_type = "article" if item_type == "journalArticle" else "inproceedings" if item_type == "conferencePaper" else "misc"
    first_last = re.sub(r"[^a-zA-Z0-9]", "", (authors[0].split()[-1] if authors else "zotero")) or "zotero"
    cite_key = f"{first_last.lower()}{year}_{key}"
    clean_arxiv = (arxiv_id or "").strip()
    inferred_class = ""
    effective_venue = (venue or "").strip()
    if clean_arxiv:
        m_arx = re.match(r"^arxiv(?:\s*\(([^)]+)\)|\s*preprint)?$", effective_venue, re.I)
        if m_arx:
            if m_arx.group(1):
                inferred_class = m_arx.group(1).strip()
            effective_venue = f"arXiv preprint arXiv:{clean_arxiv}"

    fields: list[tuple[str, str]] = [
        ("title", title),
        ("author", " and ".join(authors) if authors else "Unknown"),
        ("year", str(year)),
    ]
    if effective_venue:
        field_name = "journal" if bib_type == "article" else "booktitle" if bib_type == "inproceedings" else "howpublished"
        fields.append((field_name, effective_venue))
    if doi:
        fields.append(("doi", doi))
    if clean_arxiv:
        fields.append(("eprint", clean_arxiv))
        fields.append(("archivePrefix", "arXiv"))
        if inferred_class:
            fields.append(("primaryClass", inferred_class))

    body = ",\n".join(f"  {name} = {{{value}}}" for name, value in fields)
    return f"@{bib_type}{{{cite_key},\n{body}\n}}"


def _resolve_attachment_path(
    att_key: str,
    raw_path: str | None,
    data_dir: Path,
    base_att_path: str | None,
) -> Path | None:
    storage_dir = data_dir / "storage" / att_key
    if raw_path:
        rp = raw_path.strip()
        if rp.startswith("storage:"):
            filename = rp[len("storage:") :].lstrip("/\\").replace("\\", "/")
            if filename:
                cand = storage_dir / filename
                if cand.is_file():
                    return cand
        elif rp.startswith("attachments:"):
            rel = rp[len("attachments:") :].lstrip("/\\").replace("\\", "/")
            if rel:
                for root in (base_att_path, str(data_dir)):
                    if root:
                        cand = Path(root) / rel
                        if cand.is_file():
                            return cand
        else:
            cand = Path(rp)
            if cand.is_file():
                return cand
    if storage_dir.is_dir():
        pdfs = sorted(storage_dir.glob("*.pdf"))
        if pdfs:
            return pdfs[0]
    return None


def _find_local_storage_pdf(att_key: str, data_dir: str | None) -> Path | None:
    if not data_dir or not att_key:
        return None
    _, resolved = _resolve_candidate_data_dir(data_dir)
    base = resolved or Path(data_dir)
    storage_dir = base / "storage" / att_key
    if storage_dir.is_dir():
        pdfs = sorted(storage_dir.glob("*.pdf"))
        if pdfs:
            return pdfs[0]
    return None


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def read_local_sqlite(data_dir: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    sqlite_path, resolved_dir = _resolve_candidate_data_dir(data_dir)
    if not sqlite_path or not resolved_dir:
        raise FileNotFoundError(f"未在 {data_dir} 找到 zotero.sqlite")

    _, base_att_path = _read_zotero_prefs_paths()

    with tempfile.TemporaryDirectory(prefix="paperlens_zot_") as tmp_dir:
        tmp_path = Path(tmp_dir)
        tmp_db = tmp_path / "zotero.sqlite"
        shutil.copy2(sqlite_path, tmp_db)
        for suffix in ("-wal", "-shm"):
            sidecar = Path(str(sqlite_path) + suffix)
            if sidecar.exists():
                shutil.copy2(sidecar, Path(str(tmp_db) + suffix))

        conn = sqlite3.connect(f"file:{tmp_db.as_posix()}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        try:
            lib_row = conn.execute(
                "SELECT libraryID FROM libraries WHERE type = 'user' LIMIT 1"
            ).fetchone()
            library_id = int(lib_row["libraryID"]) if lib_row else 1

            # 1. Collections
            col_id_to_key: dict[int, str] = {}
            cols_raw = conn.execute(
                """
                SELECT c.collectionID, c.collectionName, c.parentCollectionID, c.key
                FROM collections c
                LEFT JOIN deletedCollections dc ON c.collectionID = dc.collectionID
                WHERE dc.collectionID IS NULL AND c.libraryID = ?
                ORDER BY c.collectionName COLLATE NOCASE
                """,
                (library_id,),
            ).fetchall()
            for r in cols_raw:
                col_id_to_key[int(r["collectionID"])] = r["key"]

            collections_out: list[dict[str, Any]] = []
            for r in cols_raw:
                parent_cid = r["parentCollectionID"]
                collections_out.append(
                    {
                        "key": r["key"],
                        "name": r["collectionName"],
                        "parentKey": col_id_to_key.get(int(parent_cid)) if parent_cid else None,
                    }
                )

            # 2. Item types & fields (support Zotero 6/7/8 schemas)
            item_types_table = "itemTypes" if _table_exists(conn, "itemTypes") else "itemTypesCombined"
            fields_table = "fields" if _table_exists(conn, "fields") else "fieldsCombined"

            items_raw = conn.execute(
                f"""
                SELECT i.itemID, i.key, i.dateAdded, it.typeName
                FROM items i
                JOIN {item_types_table} it ON i.itemTypeID = it.itemTypeID
                LEFT JOIN deletedItems di ON i.itemID = di.itemID
                WHERE di.itemID IS NULL
                  AND i.libraryID = ?
                  AND it.typeName NOT IN ('attachment', 'note', 'annotation')
                ORDER BY i.dateAdded DESC
                """,
                (library_id,),
            ).fetchall()

            if not items_raw:
                return collections_out, []

            item_ids = [int(r["itemID"]) for r in items_raw]
            id_set = set(item_ids)

            # 3. Item fields
            fields_by_item: dict[int, dict[str, str]] = {}
            for r in conn.execute(
                f"""
                SELECT id.itemID, f.fieldName, val.value
                FROM itemData id
                JOIN {fields_table} f ON id.fieldID = f.fieldID
                JOIN itemDataValues val ON id.valueID = val.valueID
                """
            ):
                iid = int(r["itemID"])
                if iid in id_set:
                    fields_by_item.setdefault(iid, {})[r["fieldName"]] = str(r["value"] or "")

            # 4. Creators
            creators_by_item: dict[int, list[str]] = {}
            for r in conn.execute(
                """
                SELECT ic.itemID, c.firstName, c.lastName, c.fieldMode
                FROM itemCreators ic
                JOIN creators c ON ic.creatorID = c.creatorID
                ORDER BY ic.itemID, ic.orderIndex
                """
            ):
                iid = int(r["itemID"])
                if iid not in id_set:
                    continue
                first = (r["firstName"] or "").strip()
                last = (r["lastName"] or "").strip()
                full_name = last if (r["fieldMode"] == 1 or not first) else f"{first} {last}".strip()
                if full_name:
                    creators_by_item.setdefault(iid, []).append(full_name)

            # 5. Collection membership (preserve full many-to-many collections)
            cols_by_item: dict[int, list[str]] = {}
            for r in conn.execute(
                """
                SELECT ci.itemID, c.key
                FROM collectionItems ci
                JOIN collections c ON ci.collectionID = c.collectionID
                LEFT JOIN deletedCollections dc ON c.collectionID = dc.collectionID
                WHERE dc.collectionID IS NULL AND c.libraryID = ?
                ORDER BY c.collectionName COLLATE NOCASE
                """,
                (library_id,),
            ):
                iid = int(r["itemID"])
                if iid in id_set:
                    lst = cols_by_item.setdefault(iid, [])
                    if r["key"] not in lst:
                        lst.append(r["key"])

            # 6. Tags
            tags_by_item: dict[int, list[str]] = {}
            for r in conn.execute(
                """
                SELECT it.itemID, t.name
                FROM itemTags it
                JOIN tags t ON it.tagID = t.tagID
                """
            ):
                iid = int(r["itemID"])
                if iid in id_set and r["name"]:
                    tags_by_item.setdefault(iid, []).append(str(r["name"]))

            # 7. Child PDF attachments
            pdf_by_parent: dict[int, dict[str, Any]] = {}
            for r in conn.execute(
                """
                SELECT ia.parentItemID, i.key AS attKey, ia.contentType, ia.path
                FROM itemAttachments ia
                JOIN items i ON ia.itemID = i.itemID
                LEFT JOIN deletedItems di ON i.itemID = di.itemID
                WHERE di.itemID IS NULL AND ia.parentItemID IS NOT NULL
                """
            ):
                pid = int(r["parentItemID"])
                if pid not in id_set:
                    continue
                ctype = str(r["contentType"] or "").lower()
                raw_path = str(r["path"] or "")
                is_pdf = "pdf" in ctype or raw_path.lower().endswith(".pdf")
                if not is_pdf:
                    continue
                resolved_pdf = _resolve_attachment_path(
                    r["attKey"], raw_path, resolved_dir, base_att_path
                )
                # Prefer an attachment whose local file exists
                prev = pdf_by_parent.get(pid)
                if prev is None or (prev.get("filePath") is None and resolved_pdf is not None):
                    pdf_by_parent[pid] = {
                        "attKey": r["attKey"],
                        "filePath": str(resolved_pdf) if resolved_pdf else None,
                        "localFileName": (
                            resolved_pdf.name
                            if resolved_pdf
                            else (raw_path.split(":")[-1] or f"{r['attKey']}.pdf")
                        ),
                    }

            items_out: list[dict[str, Any]] = []
            for r in items_raw:
                iid = int(r["itemID"])
                fmap = fields_by_item.get(iid, {})
                title = (fmap.get("title") or fmap.get("shortTitle") or "Untitled").strip()
                authors = creators_by_item.get(iid, [])
                year = _extract_year(fmap.get("date"))
                venue = (
                    fmap.get("publicationTitle")
                    or fmap.get("conferenceName")
                    or fmap.get("proceedingsTitle")
                    or fmap.get("bookTitle")
                    or fmap.get("repository")
                    or fmap.get("publisher")
                    or r["typeName"]
                    or "Zotero"
                )
                doi = fmap.get("DOI") or None
                arxiv_id = _extract_arxiv_id(fmap.get("url"), fmap.get("extra"))
                abstract_text = (fmap.get("abstractNote") or "").strip()
                att = pdf_by_parent.get(iid) or {}
                tags = list(dict.fromkeys(["Zotero", *tags_by_item.get(iid, [])]))[:8]

                items_out.append(
                    {
                        "externalKey": r["key"],
                        "title": title,
                        "shortTitle": fmap.get("shortTitle")
                        or (title[:68] + ("…" if len(title) > 68 else "")),
                        "authors": authors,
                        "year": year,
                        "venue": venue,
                        "arxivId": arxiv_id,
                        "doi": doi,
                        "bibtex": _build_zotero_bibtex(
                            r["key"], r["typeName"], title, authors, year, venue, doi, arxiv_id
                        ),
                        "collectionKey": cols_by_item.get(iid, [None])[0],
                        "collectionKeys": cols_by_item.get(iid, []),
                        "tags": tags,
                        "addedAt": str(r["dateAdded"] or "")[:10],
                        "filePath": att.get("filePath"),
                        "localFileName": att.get("localFileName"),
                        "zoteroPdfKey": att.get("attKey"),
                        "abstractText": abstract_text,
                    }
                )
            return collections_out, items_out
        finally:
            conn.close()


def _map_zotero_api_payload(
    raw_cols: list[dict[str, Any]],
    raw_items: list[dict[str, Any]],
    data_dir: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    cols_out: list[dict[str, Any]] = []
    for c in raw_cols:
        d = c.get("data", c)
        key = d.get("key")
        if not key:
            continue
        cols_out.append(
            {
                "key": key,
                "name": d.get("name") or "未命名分类",
                "parentKey": d.get("parentCollection") or None,
            }
        )

    pdf_by_parent: dict[str, dict[str, Any]] = {}
    for it in raw_items:
        d = it.get("data", it)
        if d.get("itemType") != "attachment":
            continue
        parent_key = d.get("parentItem")
        if not parent_key:
            continue
        ctype = str(d.get("contentType") or "").lower()
        fname = str(d.get("filename") or d.get("title") or "")
        if "pdf" not in ctype and not fname.lower().endswith(".pdf"):
            continue
        att_key = d.get("key") or it.get("key")
        local_pdf = _find_local_storage_pdf(str(att_key), data_dir)
        prev = pdf_by_parent.get(parent_key)
        if prev is None or (prev.get("filePath") is None and local_pdf is not None):
            pdf_by_parent[parent_key] = {
                "attKey": att_key,
                "filePath": str(local_pdf) if local_pdf else None,
                "localFileName": local_pdf.name if local_pdf else (fname or f"{att_key}.pdf"),
            }

    items_out: list[dict[str, Any]] = []
    for it in raw_items:
        d = it.get("data", it)
        itype = str(d.get("itemType") or "")
        if itype in ("attachment", "note", "annotation", ""):
            continue
        key = str(d.get("key") or it.get("key") or "").strip()
        if not key:
            continue
        title = str(d.get("title") or d.get("shortTitle") or "Untitled").strip()
        authors: list[str] = []
        for cr in d.get("creators") or []:
            if cr.get("name"):
                authors.append(str(cr["name"]).strip())
            else:
                full = f"{cr.get('firstName', '')} {cr.get('lastName', '')}".strip()
                if full:
                    authors.append(full)
        year = _extract_year(d.get("date"))
        venue = (
            d.get("publicationTitle")
            or d.get("conferenceName")
            or d.get("proceedingsTitle")
            or d.get("bookTitle")
            or d.get("repository")
            or d.get("publisher")
            or itype
            or "Zotero"
        )
        doi = d.get("DOI") or None
        arxiv_id = _extract_arxiv_id(d.get("url"), d.get("extra"))
        cols = d.get("collections") or []
        raw_tags = [str(t.get("tag") or "").strip() for t in (d.get("tags") or []) if t.get("tag")]
        tags = list(dict.fromkeys(["Zotero", *raw_tags]))[:8]
        att = pdf_by_parent.get(key) or {}
        abstract_text = str(d.get("abstractNote") or "").strip()

        items_out.append(
            {
                "externalKey": key,
                "title": title,
                "shortTitle": d.get("shortTitle")
                or (title[:68] + ("…" if len(title) > 68 else "")),
                "authors": authors,
                "year": year,
                "venue": venue,
                "arxivId": arxiv_id,
                "doi": doi,
                "bibtex": _build_zotero_bibtex(
                    key, itype, title, authors, year, venue, doi, arxiv_id
                ),
                "collectionKey": cols[0] if cols else None,
                "collectionKeys": [str(k) for k in cols if k],
                "tags": tags,
                "addedAt": str(d.get("dateAdded") or "")[:10],
                "filePath": att.get("filePath"),
                "localFileName": att.get("localFileName"),
                "zoteroPdfKey": att.get("attKey"),
                "abstractText": abstract_text,
            }
        )
    return cols_out, items_out


async def _fetch_paginated_zotero_api(
    client: httpx.AsyncClient, url: str, headers: dict[str, str]
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    start = 0
    limit = 100
    while True:
        sep = "&" if "?" in url else "?"
        resp = await client.get(f"{url}{sep}start={start}&limit={limit}", headers=headers)
        resp.raise_for_status()
        batch = resp.json()
        if not isinstance(batch, list) or not batch:
            break
        results.extend(batch)
        if len(batch) < limit:
            break
        start += limit
    return results


async def read_local_api(
    port: int = 23119, data_dir: str | None = None
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    base = f"http://127.0.0.1:{port}/api/users/0"
    async with httpx.AsyncClient(timeout=8.0) as client:
        raw_cols = await _fetch_paginated_zotero_api(client, f"{base}/collections", {})
        raw_items = await _fetch_paginated_zotero_api(client, f"{base}/items", {})
    return _map_zotero_api_payload(raw_cols, raw_items, data_dir=data_dir)


async def read_web_api(
    user_id: str,
    api_key: str,
    library_type: str = "users",
    data_dir: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if not user_id.strip() or not api_key.strip():
        raise ValueError("请先填写 Zotero User ID 与 API Key")
    headers = {"Zotero-API-Version": "3", "Zotero-API-Key": api_key.strip()}
    base = f"{ZOTERO_CLOUD_BASE}/{library_type}/{quote(user_id.strip())}"
    async with httpx.AsyncClient(timeout=20.0) as client:
        raw_cols = await _fetch_paginated_zotero_api(client, f"{base}/collections", headers)
        raw_items = await _fetch_paginated_zotero_api(client, f"{base}/items", headers)
    return _map_zotero_api_payload(raw_cols, raw_items, data_dir=data_dir)


async def download_web_api_pdf(
    user_id: str,
    api_key: str,
    attachment_key: str,
    dest_path: Path,
    library_type: str = "users",
) -> Path:
    if not user_id.strip() or not api_key.strip():
        raise ValueError("未配置 Zotero Web API Key，无法从云端按需下载 PDF")
    headers = {"Zotero-API-Version": "3", "Zotero-API-Key": api_key.strip()}
    url = (
        f"{ZOTERO_CLOUD_BASE}/{library_type}/{quote(user_id.strip())}"
        f"/items/{quote(attachment_key)}/file"
    )
    async with httpx.AsyncClient(timeout=45.0, follow_redirects=True) as client:
        resp = await client.get(url, headers=headers)
        resp.raise_for_status()
        content = resp.content
    if not content.startswith(b"%PDF"):
        raise ValueError("Zotero 云端返回的附件不是有效的 PDF 文件")
    dest_path.write_bytes(content)
    return dest_path


_ZOTERO_COLOR_LABEL: dict[str, str] = {
    "none": "批注",
    "amber": "淡麦黄",
    "sage": "鼠尾草绿",
    "rose": "浅陶红",
}

_ZOTERO_TARGET_LANG_LABEL: dict[str, str] = {
    "zh-CN": "简体中文",
    "zh-TW": "繁體中文",
    "en": "English",
    "ja": "日本語",
    "ko": "한국어",
}


def _zotero_esc(value: Any) -> str:
    """转义用户内容并保留换行（Zotero 笔记为 HTML）。"""
    return html.escape(str(value or "").strip()).replace("\r\n", "\n").replace("\n", "<br/>")


def _zotero_note_page(note: dict[str, Any]) -> int:
    anchor = note.get("anchor") if isinstance(note.get("anchor"), dict) else {}
    for raw in (anchor.get("pageNum"), note.get("pageNum")):
        try:
            page = int(raw)
            if page > 0:
                return page
        except (TypeError, ValueError):
            continue
    return 0


def _zotero_note_sort_key(note: dict[str, Any]) -> tuple[int, str]:
    """按页升序；没有页码的笔记排在最后并保持创建顺序。"""
    page = _zotero_note_page(note)
    return (page if page > 0 else 10**6, str(note.get("createdAt") or ""))


def _zotero_target_lang_label(note: dict[str, Any]) -> str:
    anchor = note.get("anchor") if isinstance(note.get("anchor"), dict) else {}
    target = str(anchor.get("targetLang") or "").strip()
    if not target:
        m = re.match(r"^translation:([^:]+):", str(note.get("sourceKey") or ""))
        if m:
            target = m.group(1)
    return _ZOTERO_TARGET_LANG_LABEL.get(target, target or "译文")


def build_zotero_note_html(
    paper: dict[str, Any],
    key_terms: list[dict[str, Any]],
    annotations: list[dict[str, Any]] | None = None,
    notes: list[dict[str, Any]] | None = None,
) -> str:
    summary = paper.get("summary") or {}
    formulas = paper.get("formulaNotes") or []
    parts: list[str] = [
        f"<h2>PaperLens 中文导读与公式笔记</h2>",
        f"<p><strong>论文</strong>：{html.escape(str(paper.get('title') or ''))}</p>",
        f"<p><em>同步时间：{datetime.now().strftime('%Y-%m-%d %H:%M')} · 模型：{html.escape(str(summary.get('modelUsed') or ''))}</em></p>",
        "<hr/>",
        f"<h3>一句话核心贡献</h3><p>{html.escape(str(summary.get('oneLiner') or ''))}</p>",
        f"<h3>研究痛点</h3><p>{html.escape(str(summary.get('problem') or ''))}</p>",
        f"<h3>核心方法</h3><p>{html.escape(str(summary.get('method') or ''))}</p>",
        f"<h3>关键实验结论</h3><p>{html.escape(str(summary.get('results') or ''))}</p>",
        f"<h3>局限与启发</h3><p>{html.escape(str(summary.get('limitations') or ''))}</p>",
    ]
    if key_terms:
        parts.append("<h3>本篇核心术语</h3><ul>")
        for t in key_terms[:20]:
            en = html.escape(str(t.get("termEn") or ""))
            zh = html.escape(str(t.get("termZh") or ""))
            brief = html.escape(str(t.get("briefDef") or ""))
            parts.append(f"<li><strong>{en}</strong>（{zh}）：{brief}</li>")
        parts.append("</ul>")

    if annotations:
        parts.append("<hr/><h3>高亮与批注</h3><ul>")
        for ann in annotations:
            pnum = int(ann.get("pageNum") or 1)
            cname = _ZOTERO_COLOR_LABEL.get(str(ann.get("color") or "amber"), "高亮")
            quote_txt = html.escape(str(ann.get("quote") or "").strip())
            note_txt = html.escape(str(ann.get("note") or "").strip()).replace("\n", "<br/>")
            block = f"<li><strong>[{cname} · P.{pnum}]</strong>"
            if quote_txt:
                block += f"<blockquote>{quote_txt}</blockquote>"
            if note_txt:
                block += f"<p>{note_txt}</p>"
            block += "</li>"
            parts.append(block)
        parts.append("</ul>")

    if formulas:
        parts.append("<hr/><h3>已固定公式 / 图表笔记</h3>")
        for idx, fn in enumerate(formulas, start=1):
            page_num = int(fn.get("pageNum") or 1)
            latex = str(fn.get("latex") or "").strip()
            expl = html.escape(str(fn.get("explanation") or "")).replace("\n", "<br/>")
            parts.append(f"<h4>#{idx}（第 {page_num} 页）</h4>")
            if latex:
                parts.append(f"<pre><code>{html.escape(latex)}</code></pre>")
            if expl:
                parts.append(f"<p>{expl}</p>")

    # 术语与翻译笔记（学习笔记）。兼容调用方把笔记直接挂在 paper 上的情况。
    if notes is None:
        collected: list[dict[str, Any]] = []
        for key in ("termNotes", "translationNotes"):
            val = paper.get(key)
            if isinstance(val, list):
                collected.extend(v for v in val if isinstance(v, dict))
        if not collected:
            for key in ("paperNotes", "notes"):
                val = paper.get(key)
                if isinstance(val, list):
                    collected.extend(v for v in val if isinstance(v, dict))
                    break
        notes = collected

    term_notes = sorted(
        [
            n
            for n in notes
            if isinstance(n, dict)
            and n.get("kind") == "term"
            and str(n.get("content") or "").strip()
        ],
        key=_zotero_note_sort_key,
    )
    translation_notes = sorted(
        [
            n
            for n in notes
            if isinstance(n, dict)
            and n.get("kind") == "translation"
            and str(n.get("content") or "").strip()
        ],
        key=_zotero_note_sort_key,
    )

    if term_notes:
        parts.append("<hr/><h3>术语解释与追问</h3>")
        for tn in term_notes:
            page = _zotero_note_page(tn)
            anchor = tn.get("anchor") if isinstance(tn.get("anchor"), dict) else {}
            label = str(tn.get("sourceLabel") or "").strip()
            if not label:
                label = " · ".join(
                    p
                    for p in (
                        str(anchor.get("termEn") or "").strip(),
                        str(anchor.get("termZh") or "").strip(),
                    )
                    if p
                ) or "术语"
            question = str(tn.get("question") or "").strip()
            answer = str(tn.get("content") or "").strip()
            heading = (f"P.{page} · " if page > 0 else "") + label
            parts.append(f"<h4>{html.escape(heading)}</h4>")
            if question:
                parts.append(f"<p><strong>问：</strong>{_zotero_esc(question)}</p>")
                parts.append(f"<p><strong>答：</strong>{_zotero_esc(answer)}</p>")
            else:
                parts.append(f"<p>{_zotero_esc(answer)}</p>")

    if translation_notes:
        parts.append("<hr/><h3>翻译笔记（原文与译文）</h3>")
        for tn in translation_notes:
            page = _zotero_note_page(tn)
            anchor = tn.get("anchor") if isinstance(tn.get("anchor"), dict) else {}
            source_text = str(anchor.get("quote") or "").strip() or str(tn.get("sourceLabel") or "").strip()
            translated = str(tn.get("content") or "").strip()
            lang_label = _zotero_target_lang_label(tn)
            heading = (f"P.{page} · " if page > 0 else "") + lang_label
            parts.append(f"<h4>{html.escape(heading)}</h4>")
            if source_text:
                parts.append(
                    f"<p><strong>原文：</strong></p><blockquote>{_zotero_esc(source_text)}</blockquote>"
                )
            parts.append(f"<p><strong>译文：</strong></p><p>{_zotero_esc(translated)}</p>")

    return "\n".join(parts)


async def push_paper_notes_to_zotero(
    *,
    paper: dict[str, Any],
    key_terms: list[dict[str, Any]],
    config: dict[str, Any],
    annotations: list[dict[str, Any]] | None = None,
    notes: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    parent_key = str(paper.get("externalKey") or "").strip()
    if paper.get("source") != "zotero" or not parent_key:
        raise ValueError("当前论文不是从 Zotero 同步导入的条目，无法直接回写到 Zotero")

    user_id = str(config.get("userId") or "").strip()
    api_key = str(config.get("apiKey") or "").strip()
    library_type = str(config.get("libraryType") or "users").strip() or "users"
    if not user_id or not api_key:
        raise ValueError(
            "尚未配置 Zotero Web API（User ID 与 API Key）。请在「设置 → Zotero 联动」中填写并授权写笔记权限后再手动回写。"
        )

    if notes is None and paper.get("id"):
        from .. import db

        notes = db.list_paper_notes(str(paper["id"]))
    note_html = build_zotero_note_html(paper, key_terms, annotations=annotations, notes=notes)
    headers = {
        "Zotero-API-Version": "3",
        "Zotero-API-Key": api_key,
        "Content-Type": "application/json",
    }
    base = f"{ZOTERO_CLOUD_BASE}/{library_type}/{quote(user_id)}"
    existing_note_key = str(paper.get("zoteroNoteKey") or "").strip()

    async with httpx.AsyncClient(timeout=20.0) as client:
        if existing_note_key:
            check_resp = await client.get(f"{base}/items/{quote(existing_note_key)}", headers=headers)
            if check_resp.status_code == 200:
                existing_data = check_resp.json()
                version = existing_data.get("version") or existing_data.get("data", {}).get("version")
                patch_headers = dict(headers)
                if version is not None:
                    patch_headers["If-Unmodified-Since-Version"] = str(version)
                patch_resp = await client.patch(
                    f"{base}/items/{quote(existing_note_key)}",
                    headers=patch_headers,
                    json={"note": note_html, "tags": [{"tag": "PaperLens"}]},
                )
                patch_resp.raise_for_status()
                return {
                    "ok": True,
                    "noteKey": existing_note_key,
                    "updated": True,
                    "pushedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
                }

        payload = [
            {
                "itemType": "note",
                "parentItem": parent_key,
                "note": note_html,
                "tags": [{"tag": "PaperLens"}],
            }
        ]
        post_resp = await client.post(f"{base}/items", headers=headers, json=payload)
        if post_resp.status_code == 403:
            raise ValueError("Zotero API Key 缺少写权限（请确认创建 Key 时勾选 Allow notes access / Allow write access）")
        post_resp.raise_for_status()
        res_json = post_resp.json()
        successful = res_json.get("successful") or {}
        note_key = ""
        if "0" in successful:
            note_key = str(successful["0"].get("key") or successful["0"].get("data", {}).get("key") or "")
        if not note_key:
            failed = res_json.get("failed") or {}
            if failed:
                raise ValueError(f"Zotero 拒绝创建笔记：{failed}")
            raise ValueError("Zotero 未返回新创建的笔记 Key")

        return {
            "ok": True,
            "noteKey": note_key,
            "updated": False,
            "pushedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
        }
