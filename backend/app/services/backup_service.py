import asyncio
import json
import hashlib
import re
import sqlite3
import tempfile
import threading
import zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from .. import db
from ..extensions.manifest import APP_VERSION
from . import index_queue

lock = threading.Lock()
maintenance = threading.Event()
defaults = dict(enabled=True, intervalHours=24, includePdfs=False, keep=7, dir="{dataDir}/backups",
                stripKeys=False, lastRunAt=None, lastResult=None, lastSizeBytes=None)


def setting(key, fallback=None):
    with db.get_conn() as c:
        row = c.execute("SELECT value FROM app_settings WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else fallback


def save(key, value):
    with db.get_conn() as c:
        c.execute("INSERT OR REPLACE INTO app_settings(key,value) VALUES(?,?)", (key, json.dumps(value)))
    return value


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def validate(path):
    with closing(sqlite3.connect(path.as_uri()+"?mode=ro", uri=True)) as c:
        if c.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise ValueError("SQLite quick_check failed")
        tables = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"papers","app_settings","model_providers"} <= tables:
            raise ValueError("Invalid PaperLens database")
        stats = {k: c.execute(f"SELECT count(*) FROM {t}").fetchone()[0] if t in tables else 0
                 for k,t in dict(papers="papers", notes="paper_notes", mindmaps="paper_mindmaps",
                                 matrices="literature_matrices", terms="terms").items()}
        version = c.execute("SELECT max(version) FROM schema_migrations").fetchone()[0] if "schema_migrations" in tables else 0
        return stats, version


def snapshot(path, strip_keys=False):
    with closing(sqlite3.connect(db.DB_PATH)) as src, closing(sqlite3.connect(path)) as dst:
        src.backup(dst)
        with dst:
            if strip_keys:
                dst.execute("PRAGMA secure_delete=ON")
                dst.execute(
                    "UPDATE model_providers SET api_key = '', status = 'unconfigured' WHERE type = 'cloud'"
                )
                dst.execute(
                    "UPDATE model_providers SET api_key = '', status = CASE WHEN status = 'connected' THEN 'local-ready' ELSE status END WHERE type IN ('ollama', 'local')"
                )
                # Also strip custom secret headers from a shared "no keys" backup.
                dst.execute("UPDATE model_providers SET custom_headers_json = '[]'")
                zrow = dst.execute(
                    "SELECT value FROM app_settings WHERE key = 'zotero_config'"
                ).fetchone()
                if zrow and zrow[0]:
                    try:
                        zdata = json.loads(zrow[0])
                        zdata["apiKey"] = ""
                        dst.execute(
                            "UPDATE app_settings SET value = ? WHERE key = 'zotero_config'",
                            (json.dumps(zdata, ensure_ascii=False),),
                        )
                    except json.JSONDecodeError:
                        raise ValueError("Invalid Zotero config")
                dst.execute("UPDATE model_providers SET api_key=''")
        if strip_keys:
            dst.execute("VACUUM")
    return validate(path)


def create_backup(dest: Path, *, strip_keys: bool, include_pdfs: bool, trigger: str):
    root = db.DB_PATH.parent
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        path = Path(tmp)/"paperlens.db"
        stats, version = snapshot(path, strip_keys)
        manifest = dict(format="paperlens-backup", formatVersion=2, appVersion=APP_VERSION,
                        createdAt=datetime.now(timezone.utc).isoformat(), trigger=trigger, stripKeys=strip_keys,
                        includes=["db","pdfs"] if include_pdfs else ["db"], sourceDataDir=str(root),
                        db=dict(file=path.name, sha256=digest(path), sizeBytes=path.stat().st_size, quickCheck="ok"),
                        pdfs=dict(count=0,totalBytes=0), stats=stats, maxSchemaMigration=version)
        # Store the database without deflate so sparse snapshots always pass the ratio guard.
        with zipfile.ZipFile(dest, "x") as z:
            z.write(path, path.name)
            if include_pdfs:
                for pdf in (root/"pdfs").rglob("*"):
                    if pdf.is_file() and pdf.resolve().is_relative_to((root/"pdfs").resolve()) and not pdf.is_symlink():
                        z.write(pdf, pdf.relative_to(root).as_posix())
                        manifest["pdfs"]["count"] += 1
                        manifest["pdfs"]["totalBytes"] += pdf.stat().st_size
            z.writestr("manifest.json", json.dumps(manifest))
        return manifest


def config():
    return defaults | setting("backup_config", {})


def directory(cfg):
    return Path(cfg["dir"].replace("{dataDir}", str(db.DB_PATH.parent)))


def archives():
    return sorted([p for p in directory(config()).glob("PaperLens_auto_*.zip")
                   if re.fullmatch(r"PaperLens_auto_\d{8}_\d{4}\.zip",p.name) and p.is_file() and not p.is_symlink()],reverse=True)


def busy():
    return maintenance.is_set() or any(q.get_status()["running"] or q.get_status()["pending"]
                                       for q in (index_queue.index_queue,index_queue.summary_queue))


def run(auto=False):
    with lock:
        cfg = config()
        now = datetime.now(timezone.utc)
        if maintenance.is_set() or auto and (busy() or not cfg["enabled"] or
                cfg["lastRunAt"] and (now-datetime.fromisoformat(cfg["lastRunAt"])).total_seconds()<cfg["intervalHours"]*3600):
            return
        try:
            dest = directory(cfg)
            dest.mkdir(parents=True, exist_ok=True)
            name = dest/datetime.now().strftime("PaperLens_auto_%Y%m%d_%H%M.zip")
            with tempfile.TemporaryDirectory(dir=dest) as temp:
                tmp = Path(temp)/name.name
                create_backup(tmp, strip_keys=cfg["stripKeys"], include_pdfs=cfg["includePdfs"], trigger="scheduled" if auto else "manual")
                tmp.replace(name)
            cfg.update(lastResult="ok",lastSizeBytes=name.stat().st_size)
            for stale in archives()[cfg["keep"]:]:
                stale.unlink()
        except Exception as exc:
            cfg.update(lastResult=str(exc),lastSizeBytes=None)
        return save("backup_config",dict(cfg,lastRunAt=now.isoformat()))


async def schedule():
    await asyncio.sleep(300)
    while True:
        try:
            await asyncio.to_thread(run,True)
        except Exception:
            import logging
            logging.exception("Auto backup failed")
        await asyncio.sleep(600)
