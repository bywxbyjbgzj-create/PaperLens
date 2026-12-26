"""Data directory migration & switch tests covering Acceptance Matrix M01-M07 (Spec §7 & §10)."""
from __future__ import annotations

import json
import os
import sqlite3
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import db
from app.main import app
from app.services import backup_service as b, datadir_service as d


@pytest.fixture
def datadir_env(tmp_path, monkeypatch):
    folder = tmp_path / "src_data"
    folder.mkdir()
    monkeypatch.setattr(db, "DB_PATH", folder / "paperlens.db")
    monkeypatch.setattr(db, "PDF_DIR", folder / "pdfs")
    db.PDF_DIR.mkdir()
    db.init_db()
    pdf = db.PDF_DIR / "paper1.pdf"
    pdf.write_bytes(b"%PDF-1.4 sample")
    with db.get_conn() as c:
        pid = c.execute("SELECT id FROM papers LIMIT 1").fetchone()[0]
        c.execute("UPDATE papers SET file_path=? WHERE id=?", (str(pdf), pid))
    return folder, pid


def _wait_migration():
    for _ in range(250):
        if d.status.get("state") != "running":
            return
        time.sleep(0.02)
    raise AssertionError(f"Migration did not finish: {d.status}")


def test_m01_migrate_empty_dir_preserves_old_hashes_and_rebases(datadir_env, tmp_path):
    src, pid = datadir_env
    target = tmp_path / "new_data"
    target.mkdir()

    before_hashes = {p: b.digest(p) for p in src.rglob("*") if p.is_file()}
    info = d.check(str(target))
    assert info["mode"] == "migrate"
    assert not info["warning"]

    d.start(str(target))
    _wait_migration()
    assert d.status["state"] == "done", d.status

    # Old directory files remain completely untouched
    assert before_hashes == {p: b.digest(p) for p in before_hashes}
    # Target directory has migrated DB, PDF, and provenance marker
    assert (target / "pdfs" / "paper1.pdf").is_file()
    marker = json.loads((target / ".paperlens-migrated-from.json").read_text(encoding="utf-8"))
    assert marker["source"] == str(src.resolve())

    with sqlite3.connect(target / "paperlens.db") as c:
        rebased = c.execute("SELECT file_path FROM papers WHERE id=?", (pid,)).fetchone()[0]
        assert rebased == str(target / "pdfs" / "paper1.pdf")


def test_m02_maintenance_503_and_auth_401_precedence(datadir_env, monkeypatch):
    client = TestClient(app)
    b.maintenance.set()
    try:
        # Without auth token (dev mode): write blocked with 503, cancel allowed
        monkeypatch.delenv("PAPERLENS_AUTH_TOKEN", raising=False)
        assert client.post("/api/collections", json={"name": "Blocked"}).status_code == 503
        assert client.post("/api/system/datadir/migrate/cancel").status_code == 200

        # With auth token: unauthenticated write gets 401 (NOT 503); authenticated write gets 503
        monkeypatch.setenv("PAPERLENS_AUTH_TOKEN", "secret-tok-123")
        assert client.post("/api/collections", json={"name": "NoAuth"}).status_code == 401
        assert client.post("/api/system/datadir/migrate/cancel").status_code == 401
        headers = {"X-PaperLens-Token": "secret-tok-123"}
        assert client.post("/api/collections", json={"name": "WithAuth"}, headers=headers).status_code == 503
        assert client.post("/api/system/datadir/migrate/cancel", headers=headers).status_code == 200
    finally:
        b.maintenance.clear()
        d.cancel.clear()


def test_m03_cancel_cleans_target_and_keeps_source(datadir_env, tmp_path):
    src, _ = datadir_env
    target = tmp_path / "cancel_target"
    target.mkdir()
    info = d.check(str(target))
    d.cancel.set()
    d.status.update(bytes=0)
    d.worker(info, False)
    assert d.status["state"] == "error"
    assert not list(target.iterdir())
    assert (src / "pdfs" / "paper1.pdf").is_file()
    d.cancel.clear()


def test_m04_check_rejections(datadir_env, tmp_path, monkeypatch):
    src, _ = datadir_env

    # Nested inside current data dir
    with pytest.raises(ValueError, match="Invalid or nested"):
        d.check(str(src / "pdfs"))

    # Non-empty directory without paperlens.db
    non_empty = tmp_path / "other_files"
    non_empty.mkdir()
    (non_empty / "readme.txt").write_text("not paperlens", encoding="utf-8")
    with pytest.raises(ValueError, match="Directory not empty"):
        d.check(str(non_empty))

    # Insufficient disk space
    empty_dir = tmp_path / "low_disk"
    empty_dir.mkdir()
    monkeypatch.setattr(d.shutil, "disk_usage", lambda p: SimpleNamespace(free=0))
    with pytest.raises(ValueError, match="Required"):
        d.check(str(empty_dir))

    # Protected install dir
    monkeypatch.setenv("PAPERLENS_INSTALL_DIR", str(empty_dir))
    with pytest.raises(ValueError, match="Protected"):
        d.check(str(empty_dir))

    # Path too long on Windows (>= 220 chars)
    if os.name == "nt":
        monkeypatch.delenv("PAPERLENS_INSTALL_DIR", raising=False)
        deep = tmp_path
        while len(str(deep)) < 225:
            deep = deep / ("a" * 30)
            deep.mkdir(exist_ok=True)
        with pytest.raises(ValueError, match="Path too long"):
            d.check(str(deep))


def test_m05_sync_drive_warning_allows_migration(datadir_env, tmp_path):
    sync_dir = tmp_path / "OneDrive" / "PaperLens"
    sync_dir.mkdir(parents=True)
    info = d.check(str(sync_dir))
    assert info["warning"] is True
    assert info["mode"] == "migrate"


def test_m06_switch_to_existing_dir_and_startup_rebase(datadir_env, tmp_path, monkeypatch):
    src, pid = datadir_env
    existing = tmp_path / "existing_lib"
    existing.mkdir()
    (existing / "pdfs").mkdir()
    (existing / "pdfs" / "paper1.pdf").write_bytes(b"%PDF-1.4 sample")
    b.snapshot(existing / "paperlens.db")

    # check() recognizes existing library as "switch"
    info = d.check(str(existing))
    assert info["mode"] == "switch"

    # Switching DB_PATH + init_db() auto-rebases managed paths from src -> existing
    monkeypatch.setattr(db, "DB_PATH", existing / "paperlens.db")
    monkeypatch.setattr(db, "PDF_DIR", existing / "pdfs")
    db.init_db()
    with db.get_conn() as c:
        rebased = c.execute("SELECT file_path FROM papers WHERE id=?", (pid,)).fetchone()[0]
    assert rebased == str(existing / "pdfs" / "paper1.pdf")


def test_m07_auto_backup_dir_follows_new_data_dir(datadir_env, tmp_path, monkeypatch):
    target = tmp_path / "migrated_lib"
    target.mkdir()
    d.start(str(target))
    _wait_migration()
    assert d.status["state"] == "done", d.status

    monkeypatch.setattr(db, "DB_PATH", target / "paperlens.db")
    monkeypatch.setattr(db, "PDF_DIR", target / "pdfs")
    assert b.directory(b.config()) == target / "backups"
