import json
import logging
import ntpath
import posixpath
import re
from pathlib import Path

_WIN_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")


def _is_win_path(path: str) -> bool:
    return bool(_WIN_ABS_RE.match(path)) or path.startswith("\\\\")


def _is_posix_path(path: str) -> bool:
    return path.startswith("/") and not path.startswith("//")


def _same_path(path_a: str, path_b: str) -> bool:
    if _is_win_path(path_a) and _is_win_path(path_b):
        return ntpath.normcase(ntpath.normpath(path_a)) == ntpath.normcase(ntpath.normpath(path_b))
    if _is_posix_path(path_a) and _is_posix_path(path_b):
        return posixpath.normpath(path_a) == posixpath.normpath(path_b)
    return False


def _extract_relative_parts(path: str, old_data_dir: str, folder: str) -> list[str] | None:
    old_str = str(old_data_dir)
    if _is_win_path(old_str) and _is_win_path(path):
        root = ntpath.normpath(ntpath.join(old_str, folder)).rstrip("\\") + "\\"
        normalized = ntpath.normpath(path)
        if not ntpath.normcase(normalized).startswith(ntpath.normcase(root)):
            return None
        rel = normalized[len(root):]
        return [p for p in rel.split("\\") if p] if rel else None
    if _is_posix_path(old_str) and _is_posix_path(path):
        old_root = posixpath.normpath(old_str).rstrip("/") + "/"
        normalized = posixpath.normpath(path)
        if not normalized.startswith(old_root):
            return None
        rest = normalized[len(old_root):]
        if "/" not in rest:
            return None
        head, tail = rest.split("/", 1)
        if head.casefold() != folder.casefold() or not tail:
            return None
        return [p for p in tail.split("/") if p]
    return None


def _infer_legacy_root(path: str) -> str | None:
    if _is_win_path(path):
        parent = ntpath.dirname(ntpath.normpath(path))
        if ntpath.basename(parent).casefold() == "pdfs":
            return ntpath.dirname(parent)
    elif _is_posix_path(path):
        parent = posixpath.dirname(posixpath.normpath(path))
        if posixpath.basename(parent).casefold() == "pdfs":
            return posixpath.dirname(parent)
    return None


def rebase_managed_paths(conn, old_data_dir, new_data_dir):
    count = 0
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table, folders in [('papers', ['pdfs']), ('term_index_assets', ['pdfs', 'cache'])]:
        if table not in tables:
            continue
        where = " WHERE coalesce(source,'') != 'zotero'" if table == 'papers' else ''
        for key, path in conn.execute(f"SELECT rowid,file_path FROM {table}" + where).fetchall():
            if not path:
                continue
            for folder in folders:
                rel_parts = _extract_relative_parts(str(path), str(old_data_dir), folder)
                if not rel_parts:
                    continue
                base = Path(new_data_dir) / folder
                target = base.joinpath(*rel_parts)
                if target.is_file() and target.resolve().is_relative_to(base.resolve()):
                    conn.execute(f"UPDATE {table} SET file_path=? WHERE rowid=?", (str(target), key))
                    count += 1
    return count


def remember(conn, current, old=None):
    row = conn.execute("SELECT value FROM app_settings WHERE key='last_data_dir'").fetchone()
    if not old and row:
        old = json.loads(row[0]) if row[0].startswith('"') else row[0]
    if not old:
        # Legacy libraries predate last_data_dir. Infer only .../pdfs/<managed filename>.
        roots = set()
        for (path,) in conn.execute("SELECT file_path FROM papers WHERE coalesce(source,'')!='zotero' AND file_path IS NOT NULL"):
            inferred = _infer_legacy_root(str(path))
            if inferred:
                roots.add(inferred)
        for prefix in roots:
            if not _same_path(prefix, str(current)):
                rebase_managed_paths(conn, prefix, current)
    if old and not _same_path(str(current), str(old)):
        logging.info("Rebased %d managed paths", rebase_managed_paths(conn, old, current))
    conn.execute("INSERT OR REPLACE INTO app_settings(key,value) VALUES('last_data_dir',?)", (json.dumps(str(current)),))
