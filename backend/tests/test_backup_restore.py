import json
import zipfile
import time
import pytest
from app import db
from app.services import backup_service as b, restore_service as r, datadir_service as d


@pytest.fixture
def library(tmp_path,monkeypatch):
    folder=tmp_path/"library"
    folder.mkdir()
    monkeypatch.setattr(db,"DB_PATH",folder/"paperlens.db")
    monkeypatch.setattr(db,"PDF_DIR",folder/"pdfs")
    db.PDF_DIR.mkdir()
    db.init_db()
    (db.PDF_DIR/"sample.pdf").write_bytes(b"%PDF-test")
    b.save("shortcuts",{"reader.next":["PageDown"]})
    b.save("ui_prefs",{"pl_theme":"dark"})
    return folder


def test_restore_cycle(library,tmp_path):
    dest=tmp_path/"sample.zip"
    meta=b.create_backup(dest,strip_keys=True,include_pdfs=True,trigger="manual")
    assert meta["pdfs"]["count"]==1
    token=r.inspect(dest)["token"]
    b.save("ui_prefs",{})
    r.stage(token)
    r.startup()
    assert b.setting("ui_prefs")["pl_theme"]=="dark"
    assert b.setting("shortcuts")["reader.next"]==["PageDown"]
    with pytest.raises(ValueError, match="恢复令牌无效或已过期"):
        r.stage(token)
    r.stage(undo=True)
    r.startup()
    assert b.setting("ui_prefs")=={}
    with zipfile.ZipFile(tmp_path/"legacy.zip","w") as z:
        z.write(db.DB_PATH,"paperlens.db")
    info=r.inspect(tmp_path/"legacy.zip")
    assert info["legacy"]
    r.stage(info["token"])
    r.startup()
    assert b.setting("restore_last_result")["ok"]


@pytest.mark.parametrize("name",["../bad","/absolute","pdfs/../x","foo","pdfs/a:b","pdfs/bomb"])
def test_reject(library,tmp_path,name):
    dest=tmp_path/"bad.zip"
    with zipfile.ZipFile(dest,"w",zipfile.ZIP_DEFLATED) as z:
        z.write(db.DB_PATH,"paperlens.db")
        z.writestr(name,b"x"*(100000 if name.endswith("bomb") else 1))
    with pytest.raises(ValueError):
        r.inspect(dest)


def test_auto(library):
    assert b.config()["enabled"]
    dest=library/"backups"
    dest.mkdir()
    other=dest/"manual.zip"
    other.touch()
    for day in range(1,9):
        (dest/f"PaperLens_auto_2000010{day}_0000.zip").touch()
    assert b.run(True)["lastResult"]=="ok"
    assert len(b.archives())==7 and other.exists()
    assert b.run(True) is None
    token=r.inspect(b.archives()[0])["token"]
    r.stage(token)
    r.startup()
    assert (db.PDF_DIR/"sample.pdf").exists()
    b.save("backup_config",dict(dir=str(other)))
    assert b.run()["lastResult"]!="ok"


def test_copy(library,tmp_path):
    target=tmp_path/"OneDrive"
    target.mkdir()
    assert d.check(target)["warning"]
    with pytest.raises(ValueError):
        d.check(db.PDF_DIR)
    hashes={p:b.digest(p) for p in library.rglob("*") if p.is_file()}
    d.start(target)
    for _ in range(200):
        if d.status["state"]!="running":
            break
        time.sleep(.02)
    assert d.status["state"]=="done",d.status
    assert hashes=={p:b.digest(p) for p in hashes}
    assert d.check(target)["mode"]=="switch"
    assert (target/"pdfs/sample.pdf").exists()


def test_token_version_rollback(library,tmp_path,monkeypatch):
    dest=tmp_path/"full.zip"
    manifest=b.create_backup(dest,strip_keys=False,include_pdfs=True,trigger="manual")
    token=r.inspect(dest)["token"]
    r.tokens[token]=(0,*r.tokens[token][1:])
    with pytest.raises(ValueError):
        r.stage(token)
    for key in ("appVersion","sha"):
        with zipfile.ZipFile(dest) as src, zipfile.ZipFile(tmp_path/"modified.zip","w") as out:
            data=json.loads(src.read("manifest.json"))
            if key=="appVersion":
                data[key]="9.0.0"
            else:
                data["db"]["sha256"]="0"*64
            for name in src.namelist():
                out.writestr(name,json.dumps(data) if name=="manifest.json" else src.read(name))
        with pytest.raises(ValueError):
            r.inspect(tmp_path/"modified.zip")
    b.save("proof","original")
    r.stage(r.inspect(dest)["token"])
    original=type(library).rename
    def fail(src,dst):
        if src.parent.name.startswith("restore_staging_") and src.name=="pdfs":
            raise PermissionError("synthetic failure")
        return original(src,dst)
    monkeypatch.setattr(type(library),"rename",fail)
    r.startup()
    assert b.setting("proof")=="original" and not b.setting("restore_last_result")["ok"]
    assert (db.PDF_DIR/"sample.pdf").is_file()


def test_reauth_and_strip(library,tmp_path):
    fake="dpapi:v1:AAAA"
    with db.get_conn() as c:
        c.execute("UPDATE model_providers SET api_key=?",(fake,))
    b.save("zotero_config",{"apiKey":fake})
    assert "zotero" in r.reauth() and len(r.reauth())>1
    b.snapshot(tmp_path/"clean.db",True)
    assert fake.encode() not in (tmp_path/"clean.db").read_bytes()


def test_migration_cancel_and_delete(library,tmp_path,monkeypatch):
    t=tmp_path/"target"
    t.mkdir()
    info=d.check(t)
    d.cancel.set()
    d.worker(info,False)
    assert not list(t.iterdir())
    d.cancel.clear()
    with db.get_conn() as c:
        pid=c.execute("SELECT id FROM papers LIMIT 1").fetchone()[0]
        c.execute("UPDATE papers SET file_path=? WHERE id=?",(str(db.PDF_DIR/"sample.pdf"),pid))
    d.status.update(bytes=0)
    d.worker(info,False)
    assert d.status["state"]=="done"
    monkeypatch.setattr(db,"DB_PATH",t/"paperlens.db")
    monkeypatch.setattr(db,"PDF_DIR",t/"pdfs")
    assert db.delete_paper(pid, permanent=True)
    assert (library/"pdfs/sample.pdf").exists() and not (db.PDF_DIR/"sample.pdf").exists()


def test_limits_and_maintenance(library,tmp_path,monkeypatch):
    from types import SimpleNamespace
    from fastapi.testclient import TestClient
    from app.main import app
    target=tmp_path/"disk"
    target.mkdir()
    monkeypatch.setattr(d.shutil,"disk_usage",lambda p: SimpleNamespace(free=0))
    with pytest.raises(ValueError):
        d.check(target)
    monkeypatch.setenv("PAPERLENS_INSTALL_DIR",str(target))
    with pytest.raises(ValueError,match="Protected"):
        d.check(target)
    b.maintenance.set()
    try:
        assert TestClient(app).post("/api/collections",json={"name":"X"}).status_code==503
        assert b.run(True) is None
    finally:
        b.maintenance.clear()
    b.save("backup_config",dict(enabled=False))
    assert b.run(True) is None


def test_desktop_reauthorization_and_fresh_responses(library):
    from fastapi.testclient import TestClient
    from app.main import app
    with db.get_conn() as c:
        key = c.execute("SELECT id FROM model_providers WHERE type='cloud' LIMIT 1").fetchone()[0]
        c.execute("UPDATE model_providers SET api_key='dpapi:v1:AAAA' WHERE id=?", (key,))
    with TestClient(app) as client:
        bootstrap = client.get("/api/bootstrap?termsMode=summary").json()
        assert key in bootstrap["secretsNeedReauth"]
        provider = next(item for item in bootstrap["providers"] if item["id"] == key)
        response = client.put("/api/settings/providers/" + key,
                              json={**provider, "apiKey": "synthetic-key", "customHeaders": []})
        assert response.status_code == 200
        assert key not in client.get("/api/settings/ui-prefs").json()["secrets"]
        for url in ("/api/system/backup/config", "/api/system/datadir/migrate/status"):
            assert "no-store" in client.get(url).headers["cache-control"]


def test_r11_restore_rebases_paths_from_different_source_dir(library, tmp_path, monkeypatch):
    with db.get_conn() as c:
        pid = c.execute("SELECT id FROM papers LIMIT 1").fetchone()[0]
        c.execute("UPDATE papers SET file_path=? WHERE id=?", (str(db.PDF_DIR / "sample.pdf"), pid))
    archive = tmp_path / "from_other_machine.zip"
    b.create_backup(archive, strip_keys=False, include_pdfs=True, trigger="manual")

    new_root = tmp_path / "other_machine_data"
    new_root.mkdir()
    monkeypatch.setattr(db, "DB_PATH", new_root / "paperlens.db")
    monkeypatch.setattr(db, "PDF_DIR", new_root / "pdfs")
    db.PDF_DIR.mkdir()
    db.init_db()

    token = r.inspect(archive)["token"]
    r.stage(token)
    r.startup()
    with db.get_conn() as c:
        rebased = c.execute("SELECT file_path FROM papers WHERE id=?", (pid,)).fetchone()[0]
    assert rebased == str(new_root / "pdfs" / "sample.pdf")


def test_b03_b06_manual_trigger_and_clean_token_error(library, monkeypatch):
    import asyncio
    from fastapi.testclient import TestClient
    from app.main import app

    # Manual backup run writes trigger="manual" into manifest.json
    res = b.run(auto=False)
    assert res["lastResult"] == "ok"
    with zipfile.ZipFile(b.archives()[0]) as z:
        manifest = json.loads(z.read("manifest.json"))
    assert manifest["trigger"] == "manual"

    # B03: index_queue busy defers auto-backup
    monkeypatch.setattr(b.index_queue.index_queue, "get_status", lambda: {"running": True, "pending": 1})
    assert b.run(auto=True) is None

    # B06: schedule() awaits 300s startup delay before running
    slept = []
    async def fake_sleep(sec):
        slept.append(sec)
        raise asyncio.CancelledError()
    monkeypatch.setattr(b.asyncio, "sleep", fake_sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(b.schedule())
    assert slept == [300]

    # Invalid/reused restore token returns clean 400 without echoing raw token
    secret_tok = "tok-should-not-echo-999"
    resp = TestClient(app).post("/api/system/restore/stage", json={"token": secret_tok})
    assert resp.status_code == 400
    assert secret_tok not in resp.json()["detail"]
    assert "恢复令牌无效或已过期" in resp.json()["detail"]
