import json
import os
import shutil
import sqlite3
import tempfile
import threading
from contextlib import closing
from pathlib import Path

from .. import db
from . import backup_service as backup
from .path_rebase import remember
from .restore_service import require

status = {"state":"idle"}
cancel = threading.Event()


def files(root, backups):
    for name in ["pdfs","frontend_override"] + (["backups"] if backups else []):
        for p in (root/name).rglob("*"):
            if p.is_file():
                require(not p.is_symlink() and p.resolve().is_relative_to(root))
                yield p


def check(target, includeBackups=False):
    root = db.DB_PATH.parent.resolve()
    t = Path(target).resolve(strict=True)
    require(Path(target).is_absolute() and t.is_dir() and t.parent!=t and not t.is_relative_to(root)
            and not root.is_relative_to(t), "Invalid or nested directory")
    for key in ["SystemRoot","ProgramFiles","ProgramFiles(x86)","PAPERLENS_INSTALL_DIR"]:
        if os.getenv(key):
            require(not t.is_relative_to(Path(os.environ[key]).resolve()), "Protected directory")
    require(not (t/"pending_restore.json").exists(), "Pending restore")
    require(os.name!="nt" or len(str(t))<220,"Path too long")
    mode = "switch" if any(t.iterdir()) else "migrate"
    if mode=="switch":
        require((t/"paperlens.db").is_file() and not (t/"paperlens.db").is_symlink(), "Directory not empty")
        backup.validate(t/"paperlens.db")
    with tempfile.NamedTemporaryFile(dir=t):
        pass
    size = db.DB_PATH.stat().st_size+sum(p.stat().st_size for p in files(root,includeBackups)) if mode=="migrate" else 0
    free = shutil.disk_usage(t).free
    require(free>=size*1.1,f"Required {size*1.1}, free {free}")
    return dict(target=str(t), mode=mode, required=size, free=free,
                warning=str(t).startswith("\\") or any(k in str(t).lower() for k in ["onedrive","dropbox","坚果云","icloud"]))


def worker(info, backups):
    root = db.DB_PATH.parent.resolve()
    target = Path(info["target"])
    made = []
    copied = []
    try:
        if info["mode"]=="migrate":
            with tempfile.TemporaryDirectory(dir=target) as d:
                stage = Path(d)
                file = stage/"paperlens.db"
                backup.snapshot(file)
                for source in files(root,backups):
                    dest = stage/source.relative_to(root)
                    dest.parent.mkdir(parents=True,exist_ok=True)
                    with source.open("rb") as src,dest.open("xb") as out:
                        while chunk:=src.read(1024*1024):
                            require(not cancel.is_set(),"Cancelled")
                            out.write(chunk)
                            status["bytes"] += len(chunk)
                    require(source.stat().st_size==dest.stat().st_size)
                    copied.append(dest.relative_to(stage))
                require(len(copied)==sum(1 for _ in files(root,backups)), "File count changed")
                (stage/".paperlens-migrated-from.json").write_text(json.dumps(dict(source=str(root))),encoding="utf8")
                for child in sorted(stage.iterdir(),key=lambda x:x==file):
                    require(not cancel.is_set(),"Cancelled")
                    dest = target/child.name
                    require(not dest.exists())
                    child.rename(dest)
                    made.append(dest)
                with closing(sqlite3.connect(target/file.name)) as c, c:
                    remember(c,target,str(root))
                backup.validate(target/file.name)
        status.update(state="done")
    except Exception as exc:
        for name in copied:
            if target/name.parts[0] in made:
                (target/name).unlink(missing_ok=True)
        for p in reversed(made):
            if p.is_file():
                p.unlink()
            elif p.is_dir():
                for child in [*sorted(p.rglob("*"),reverse=True),p]:
                    if child.is_dir():
                        try:
                            child.rmdir()
                        except OSError:
                            pass
        status.update(state="error",error=str(exc))
    finally:
        backup.maintenance.clear()


def start(target, includeBackups=False):
    with backup.lock:
        require(not backup.busy() and not (db.DB_PATH.parent/"pending_restore.json").exists(), "Busy")
        info = check(target,includeBackups)
        cancel.clear()
        backup.maintenance.set()
        status.clear()
        status.update(info,state="running",bytes=0)
        threading.Thread(target=worker,args=(info,includeBackups),daemon=True).start()
        return dict(status)
