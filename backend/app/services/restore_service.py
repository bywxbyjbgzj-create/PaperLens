import json
import logging
import os
import re
import secrets
import shutil
import stat
import tempfile
import time
import zipfile
from pathlib import Path, PureWindowsPath

from .. import db
from ..extensions.manifest import APP_VERSION, version_number
from . import backup_service as backup, secret_store, custom_headers

tokens = {}


def require(condition, message="Invalid backup"):
    if not condition:
        raise ValueError(message)


def unpack(path, folder, full):
    root = db.DB_PATH.parent
    require(path.is_absolute() and not str(path).startswith("\\\\") and path.suffix.lower()==".zip" and path.is_file())
    with zipfile.ZipFile(path) as z:
        names = set()
        size = 0
        budget = shutil.disk_usage(root).free * .8
        for item in z.infolist():
            name = item.filename
            parts = name.rstrip("/").split("/")
            require(name in ("manifest.json","paperlens.db") or name.startswith("pdfs/"))
            require(all(p not in ("",".","..") and not p.endswith((" ",".")) and ":" not in p
                        and "\\" not in p and not getattr(os.path,"isreserved",lambda x:False)(p) for p in parts))
            require(not stat.S_ISLNK(item.external_attr >> 16) and name.casefold() not in names)
            names.add(name.casefold())
            size += item.file_size
            require(size <= budget and item.file_size <= item.compress_size*200, "Archive exceeds limits")
        meta = {}
        if "manifest.json" in z.namelist():
            require(z.getinfo("manifest.json").file_size < 1048576)
            meta = json.loads(z.read("manifest.json"))
            require(meta["format"]=="paperlens-backup" and meta["formatVersion"]==2)
            require(version_number(meta["appVersion"]) <= version_number(APP_VERSION), "请先升级 / Upgrade to "+meta["appVersion"])
        if meta:
            pdf_entries = [i for i in z.infolist() if i.filename.startswith("pdfs/") and not i.is_dir()]
            require(len(pdf_entries)==meta["pdfs"]["count"] and sum(i.file_size for i in pdf_entries)==meta["pdfs"]["totalBytes"])
        file = Path(z.extract("paperlens.db", folder))
        sha = backup.digest(file)
        if meta:
            require(sha==meta["db"]["sha256"], "SHA-256 mismatch")
        stats, version = backup.validate(file)
        has_pdf = not meta or "pdfs" in meta["includes"]
        if full and has_pdf:
            (folder/"pdfs").mkdir()
            for item in z.infolist():
                if item.filename.startswith("pdfs/"):
                    z.extract(item, folder)
        return dict(legacy=not meta, stats=stats, sha=sha, pdfs=has_pdf, version=meta.get("appVersion","1.x"),
                    createdAt=meta.get("createdAt"), stripKeys=meta.get("stripKeys",path.stem.endswith("_nokeys")),
                    source=meta.get("sourceDataDir"))


def inspect(path):
    root = db.DB_PATH.parent
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        info = unpack(path, Path(tmp), False)
        for k in list(tokens):
            if tokens[k][0] < time.monotonic():
                tokens.pop(k,None)
        if len(tokens)>=4:
            tokens.pop(next(iter(tokens)),None)
        token = secrets.token_urlsafe()
        tokens[token] = time.monotonic()+900, path, backup.digest(path), info
        return dict(info, token=token)


def history():
    return sorted([p for p in db.DB_PATH.parent.glob("pre_restore_*")
                   if re.fullmatch(r"pre_restore_\d+",p.name) and not p.is_symlink() and (p/"paperlens.db").is_file()], reverse=True)


def stage(token=None, undo=False):
    root = db.DB_PATH.parent
    pending = root/"pending_restore.json"
    with backup.lock:
        require(not pending.exists() and not backup.maintenance.is_set(), "Busy")
        if undo:
            folder = history()[0]
            info = dict(sha=backup.digest(folder/"paperlens.db"), pdfs=(folder/"pdfs").exists())
        else:
            entry = tokens.pop(token, None)
            require(entry is not None, "恢复令牌无效或已过期")
            expiry,path,sha,prev = entry
            require(expiry>=time.monotonic() and sha==backup.digest(path), "恢复令牌无效或已过期")
            folder = Path(tempfile.mkdtemp(prefix="restore_staging_",dir=root))
            try:
                info = unpack(path,folder,True)
                require(info==prev and sha==backup.digest(path))
            except Exception:
                shutil.rmtree(folder)
                raise
        tmp = pending.with_suffix(".tmp")
        tmp.write_text(json.dumps(dict(info,folder=folder.name)),encoding="utf8")
        tmp.replace(pending)
        return {"ok":True}


def startup():
    root = db.DB_PATH.parent
    pending = root/"pending_restore.json"
    if not pending.exists():
        db.init_db()
        return
    moves = []
    folder = root
    old = root/f"pre_restore_{time.time_ns()}"
    try:
        info = json.loads(pending.read_text(encoding="utf8"))
        require(re.fullmatch(r"(pre_restore_\d+|restore_staging_[\w-]+)",info["folder"]))
        folder = root/info["folder"]
        require(folder.resolve().parent==root.resolve() and backup.digest(folder/"paperlens.db")==info["sha"])
        names = ["paperlens.db","paperlens.db-wal","paperlens.db-shm"] + (["pdfs"] if info["pdfs"] else [])
        require(not info["pdfs"] or (folder/"pdfs").is_dir())
        old.mkdir()
        for source,target in ((root,old),(folder,root)):
            for name in names:
                src,dst = source/name,target/name
                if src.exists():
                    src.rename(dst)
                    moves.append((dst,src))
        if info.get("source"):
            backup.save("last_data_dir",info["source"])
        db.init_db()
        # Imported archives must not schedule rotation at foreign paths.
        cfg = backup.config()
        if cfg["dir"] != backup.defaults["dir"] and not info["folder"].startswith("pre_restore_"):
            backup.save("backup_config",dict(cfg,dir=backup.defaults["dir"]))
        result = dict(ok=True, restoredAt=time.time_ns()//1000000, date=info.get("createdAt"))
        backup.save("restore_last_result",result)
        backup.save("restoredAt",result["restoredAt"])
        pending.unlink()
    except Exception as exc:
        logging.exception("Restore failed")
        try:
            with (root/"desktop.log").open("a",encoding="utf8") as log:
                log.write(f"Restore failed: {exc}\n")
        except OSError:
            pass
        if (root/"paperlens.db",folder/"paperlens.db") in moves:
            for suffix in ("-wal","-shm"):
                side = root/("paperlens.db"+suffix)
                if side.exists() and not (folder/side.name).exists():
                    side.rename(folder/side.name)
        for dst,src in reversed(moves):
            if dst.exists():
                dst.rename(src)
        pending.rename(root/f"failed_restore_{time.time_ns()}.json")
        db.init_db()
        backup.save("restore_last_result",dict(ok=False,error=str(exc)))
        return
    try:
        folder.rmdir()
    except OSError:
        pass
    for stale in history()[2:]:
        shutil.rmtree(stale,ignore_errors=True)


def reauth():
    def invalid(value):
        return secret_store.is_encrypted_value(value) and not secret_store.decrypt_secret(value)
    bad = []
    with db.get_conn() as c:
        for key,secret,headers in c.execute("SELECT id,api_key,custom_headers_json FROM model_providers"):
            if invalid(secret) or any(invalid(v) for _,v in custom_headers.parse_stored_headers(headers)):
                bad.append(key)
                c.execute("UPDATE model_providers SET status='needs_reauth' WHERE id=?", (key,))
    z = backup.setting("zotero_config",{})
    if invalid(z.get("apiKey")):
        bad.append("zotero")
        backup.save("zotero_config",dict(z,apiKeyInvalid=True))
    elif z.pop("apiKeyInvalid",False):
        backup.save("zotero_config",z)
    return bad
