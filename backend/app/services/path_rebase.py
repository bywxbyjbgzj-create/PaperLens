import json
import logging
import ntpath
from pathlib import Path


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
                root = ntpath.normpath(ntpath.join(str(old_data_dir), folder)).rstrip('\\') + '\\'
                normalized = ntpath.normpath(path)
                if not ntpath.normcase(normalized).startswith(ntpath.normcase(root)):
                    continue
                base = Path(new_data_dir) / folder
                target = base.joinpath(*normalized[len(root):].split('\\'))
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
            parent = ntpath.dirname(path)
            if ntpath.basename(parent).casefold() == "pdfs" and ntpath.isabs(path):
                roots.add(ntpath.dirname(parent))
        for prefix in roots:
            if ntpath.normcase(prefix) != ntpath.normcase(str(current)):
                rebase_managed_paths(conn,prefix,current)
    if old and ntpath.normcase(ntpath.normpath(str(current))) != ntpath.normcase(ntpath.normpath(str(old))):
        logging.info("Rebased %d managed paths", rebase_managed_paths(conn, old, current))
    conn.execute("INSERT OR REPLACE INTO app_settings(key,value) VALUES('last_data_dir',?)", (json.dumps(str(current)),))
