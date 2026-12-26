"""Cross-platform and macOS compatibility unit tests (mocked on Windows CI/dev)."""
from __future__ import annotations

import os
from pathlib import Path
import re
import subprocess
import sys
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import db
from app.db_parts import serializers
from app.main import app
from app.routers import system as system_router
from app.services import (
    backup_service,
    datadir_service,
    restore_service,
    secret_store,
    zotero_service,
)


class _FakeKeychain:
    """In-memory mock for macOS `/usr/bin/security`."""

    def __init__(self, *, initial_secret: str | None = None, fail_read_code: int | None = None):
        self.secret = initial_secret
        self.fail_read_code = fail_read_code
        self.calls: list[tuple[list[str], str | None]] = []

    def run(self, args, input=None, stdin=None, capture_output=False, text=False, timeout=None):
        cmd = list(args)
        self.calls.append((cmd, input))
        assert cmd[0] == "/usr/bin/security"
        if cmd[1] == "find-generic-password":
            assert stdin is subprocess.DEVNULL
            if self.fail_read_code is not None:
                return SimpleNamespace(returncode=self.fail_read_code, stdout="", stderr="err")
            if self.secret is None:
                return SimpleNamespace(returncode=44, stdout="", stderr="not found")
            return SimpleNamespace(returncode=0, stdout=self.secret + "\n", stderr="")
        if cmd[1] == "-i":
            assert input is not None
            # Master key must arrive exclusively via stdin, never CLI argv.
            assert "-w" not in cmd
            m = re.search(r"-w\s+([A-Za-z0-9_-]+=*)", input)
            assert m is not None, f"Unexpected security -i script: {input!r}"
            self.secret = m.group(1)
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        raise AssertionError(f"Unexpected command: {cmd}")


@pytest.fixture(autouse=True)
def _reset_kc():
    secret_store._reset_keychain_cache()
    yield
    secret_store._reset_keychain_cache()


def test_keychain_roundtrip_header_mask_cache_and_no_argv_leak(monkeypatch):
    fake = _FakeKeychain()
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("PAPERLENS_DISABLE_KEYCHAIN", raising=False)
    monkeypatch.setattr(secret_store.subprocess, "run", fake.run)

    assert secret_store.is_keychain_supported() is True
    assert secret_store.get_encryption_backend() == "keychain"
    assert secret_store.is_encryption_supported() is True
    assert fake.secret is not None

    # No CLI argv across all calls ever leaks the master key.
    for cmd, _ in fake.calls:
        for arg in cmd:
            assert fake.secret not in arg

    raw = "sk-macos-test-secret-1234567890"
    enc = secret_store.encrypt_secret(raw)
    assert enc.startswith(secret_store.KEYCHAIN_PREFIX)
    assert secret_store.is_encrypted_value(enc) is True
    assert secret_store.encrypt_secret(enc) == enc
    assert secret_store.decrypt_secret(enc) == raw
    assert secret_store.encrypt_secret("ollama") == "ollama"
    assert secret_store.mask_secret(raw).startswith("sk-••••")

    # Header encryption protects dummy keys too.
    hdr = secret_store.encrypt_header_value("ollama")
    assert hdr.startswith(secret_store.KEYCHAIN_PREFIX)
    assert secret_store.decrypt_secret(hdr) == "ollama"

    # Cached key avoids repeated /usr/bin/security invocations.
    calls_before = len(fake.calls)
    assert secret_store.decrypt_secret(enc) == raw
    assert len(fake.calls) == calls_before

    # _reset_keychain_cache clears both master key and support probe cache.
    secret_store._reset_keychain_cache()
    assert secret_store._KEYCHAIN_MASTER_KEY is None
    assert secret_store._KEYCHAIN_SUPPORTED_CACHE is None
    assert secret_store.decrypt_secret(enc) == raw
    assert len(fake.calls) == calls_before + 1


def test_keychain_decrypt_does_not_create_key_and_handles_bad_ciphertext(monkeypatch):
    fake = _FakeKeychain()
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("PAPERLENS_DISABLE_KEYCHAIN", raising=False)
    monkeypatch.setattr(secret_store.subprocess, "run", fake.run)

    # Foreign keychain:v1 ciphertext when key is missing must return "" without creating a key.
    assert secret_store.decrypt_secret("keychain:v1:AAAA") == ""
    assert fake.secret is None
    assert all(cmd[1] != "-i" for cmd, _ in fake.calls)

    # Bad base64 and short raw payloads (<= 28 bytes) fail closed.
    assert secret_store.decrypt_secret("keychain:v1:%%%not-base64%%%") == ""
    assert secret_store.decrypt_secret("keychain:v1:" + "A" * 16) == ""


def test_keychain_non_44_error_does_not_overwrite(monkeypatch):
    fake = _FakeKeychain(fail_read_code=1)
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("PAPERLENS_DISABLE_KEYCHAIN", raising=False)
    monkeypatch.setattr(secret_store.subprocess, "run", fake.run)

    assert secret_store.is_keychain_supported() is False
    assert secret_store.get_encryption_backend() == "none"
    assert all(cmd[1] != "-i" for cmd, _ in fake.calls)


def test_keychain_disabled_env_fallback(monkeypatch):
    fake = _FakeKeychain()
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setenv("PAPERLENS_DISABLE_KEYCHAIN", "1")
    monkeypatch.setattr(secret_store.subprocess, "run", fake.run)

    assert secret_store.is_keychain_supported() is False
    assert secret_store.get_encryption_backend() == "none"
    assert secret_store.is_encryption_supported() is False
    assert secret_store.encrypt_secret("sk-plain-value-12345") == "sk-plain-value-12345"
    assert secret_store.decrypt_secret("keychain:v1:AAAA") == ""
    assert fake.calls == []


def test_cross_os_reauth_and_migration(tmp_path, monkeypatch):
    folder = tmp_path / "lib"
    folder.mkdir()
    monkeypatch.setattr(db, "DB_PATH", folder / "paperlens.db")
    monkeypatch.setattr(db, "PDF_DIR", folder / "pdfs")
    db.PDF_DIR.mkdir()
    db.init_db()

    # Plaintext migration uses is_encryption_supported() (works on mocked darwin Keychain).
    fake = _FakeKeychain()
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("PAPERLENS_DISABLE_KEYCHAIN", raising=False)
    monkeypatch.setattr(secret_store.subprocess, "run", fake.run)
    with db.get_conn() as c:
        pid = c.execute("SELECT id FROM model_providers WHERE type='cloud' LIMIT 1").fetchone()[0]
        c.execute("UPDATE model_providers SET api_key='sk-legacy-123456789' WHERE id=?", (pid,))
        serializers._migrate_plaintext_secrets_in_conn(c)
        migrated = c.execute("SELECT api_key FROM model_providers WHERE id=?", (pid,)).fetchone()[0]
    assert migrated.startswith(secret_store.KEYCHAIN_PREFIX)
    assert secret_store.decrypt_secret(migrated) == "sk-legacy-123456789"

    # dpapi:v1: ciphertext on darwin triggers needs_reauth for provider and zotero.
    with db.get_conn() as c:
        c.execute("UPDATE model_providers SET api_key='dpapi:v1:AAAA' WHERE id=?", (pid,))
    backup_service.save("zotero_config", {"apiKey": "dpapi:v1:BBBB"})
    bad_darwin = restore_service.reauth()
    assert pid in bad_darwin and "zotero" in bad_darwin

    # keychain:v1: ciphertext on win32 triggers needs_reauth for provider and zotero.
    monkeypatch.setattr(sys, "platform", "win32")
    with db.get_conn() as c:
        c.execute("UPDATE model_providers SET api_key='keychain:v1:AAAA', status='ready' WHERE id=?", (pid,))
    backup_service.save("zotero_config", {"apiKey": "keychain:v1:BBBB"})
    bad_win = restore_service.reauth()
    assert pid in bad_win and "zotero" in bad_win


def test_zotero_macos_discovery_and_backslash_attachments(tmp_path, monkeypatch):
    fake_home = tmp_path / "home"
    zot_primary = fake_home / "Library" / "Application Support" / "Zotero"
    prof = zot_primary / "Profiles" / "abc.default"
    prof.mkdir(parents=True)
    custom_data = tmp_path / "custom_zot"
    custom_data.mkdir()
    base_att = tmp_path / "att_root"
    (zot_primary / "profiles.ini").write_text(
        "[Profile0]\nIsRelative=1\nPath=Profiles/abc.default\n",
        encoding="utf-8",
    )
    (prof / "prefs.js").write_text(
        f'user_pref("extensions.zotero.useDataDir", true);\n'
        f'user_pref("extensions.zotero.dataDir", "{custom_data.as_posix()}");\n'
        f'user_pref("extensions.zotero.baseAttachmentPath", "{base_att.as_posix()}");\n',
        encoding="utf-8",
    )

    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(zotero_service.Path, "home", classmethod(lambda cls: fake_home))

    data_dir, att_dir = zotero_service._read_zotero_prefs_paths()
    assert data_dir == custom_data.as_posix()
    assert att_dir == base_att.as_posix()

    # Fallback to .../Zotero/Zotero when primary lacks profiles.ini.
    (zot_primary / "profiles.ini").unlink()
    zot_nested = zot_primary / "Zotero"
    prof_nested = zot_nested / "Profiles" / "nested.default"
    prof_nested.mkdir(parents=True)
    (zot_nested / "profiles.ini").write_text(
        "[Profile0]\nIsRelative=1\nPath=Profiles/nested.default\n",
        encoding="utf-8",
    )
    (prof_nested / "prefs.js").write_text(
        'user_pref("extensions.zotero.dataDir", "/Users/alice/NestedZotero");\n',
        encoding="utf-8",
    )
    assert zotero_service._read_zotero_prefs_paths() == ("/Users/alice/NestedZotero", None)

    # .app bundle detection (directory check).
    local_app = tmp_path / "Zotero.app"
    local_app.mkdir()
    assert zotero_service._detect_zotero_exe(str(tmp_path)) == str(local_app)

    # ~/Zotero fallback in _resolve_candidate_data_dir.
    home_zot = fake_home / "Zotero"
    home_zot.mkdir()
    (home_zot / "zotero.sqlite").write_bytes(b"sqlite")
    monkeypatch.setattr(zotero_service, "_read_zotero_prefs_paths", lambda: (None, None))
    sqlite_path, resolved_dir = zotero_service._resolve_candidate_data_dir("")
    assert sqlite_path == home_zot / "zotero.sqlite"
    assert resolved_dir == home_zot

    # Backslash normalization for storage: and attachments: subpaths.
    att_pdf = home_zot / "storage" / "KEY1" / "sub" / "paper.pdf"
    att_pdf.parent.mkdir(parents=True)
    att_pdf.write_bytes(b"%PDF-1.4")
    assert zotero_service._resolve_attachment_path(
        "KEY1", r"storage:sub\paper.pdf", home_zot, None
    ) == att_pdf

    linked_pdf = base_att / "group" / "linked.pdf"
    linked_pdf.parent.mkdir(parents=True)
    linked_pdf.write_bytes(b"%PDF-1.4")
    assert zotero_service._resolve_attachment_path(
        "KEY2", r"attachments:group\linked.pdf", home_zot, str(base_att)
    ) == linked_pdf


def test_datadir_macos_icloud_warning_and_protected_roots(tmp_path, monkeypatch):
    src = tmp_path / "src_data"
    src.mkdir()
    monkeypatch.setattr(db, "DB_PATH", src / "paperlens.db")
    monkeypatch.setattr(db, "PDF_DIR", src / "pdfs")
    db.PDF_DIR.mkdir()
    db.init_db()

    # iCloud Drive paths trigger warning=True while still allowing migration.
    for rel in ("Library/Mobile Documents/com~apple~CloudDocs/PaperLens", "CloudDocs/PaperLens"):
        icloud_dir = tmp_path / rel
        icloud_dir.mkdir(parents=True)
        info = datadir_service.check(str(icloud_dir))
        assert info["warning"] is True
        assert info["mode"] == "migrate"

    # Protected macOS roots block writes, while /private/var/folders/... stays allowed.
    monkeypatch.setattr(sys, "platform", "darwin")
    for blocked in ("/System/Library", "/Library/PaperLens", "/Applications/PaperLens", "/usr/local", "/bin", "/sbin", "/etc", "/private/etc/foo"):
        assert datadir_service._is_protected_dir(Path(blocked)) is True
    assert datadir_service._is_protected_dir(Path("/private/var/folders/ab/cd/paperlens")) is False
    assert datadir_service._is_protected_dir(Path("/var/folders/ab/cd/paperlens")) is False

    # PAPERLENS_INSTALL_DIR inside a .app bundle protects the entire bundle root.
    app_bundle = tmp_path / "PaperLens.app"
    inner = app_bundle / "Contents" / "MacOS"
    inner.mkdir(parents=True)
    sibling = app_bundle / "data"
    sibling.mkdir()
    monkeypatch.setenv("PAPERLENS_INSTALL_DIR", str(inner))
    with pytest.raises(ValueError, match="Protected"):
        datadir_service.check(str(sibling))


def test_system_same_volume_posix_and_info_contract(tmp_path, monkeypatch):
    existing_a = tmp_path / "vol_a"
    existing_b = tmp_path / "vol_b"
    existing_a.mkdir()
    existing_b.mkdir()
    missing_a = existing_a / "sub" / "backups"
    missing_b = existing_b / "sub" / "backups"

    devs = {
        str(existing_a): 100,
        str(existing_b): 200,
    }

    def fake_stat(path):
        p = str(path)
        if p in devs:
            return SimpleNamespace(st_dev=devs[p])
        raise FileNotFoundError(p)

    monkeypatch.setattr(system_router.os, "name", "posix")
    monkeypatch.setattr(system_router.os, "stat", fake_stat)
    assert system_router._same_volume(missing_a, existing_a) is True
    assert system_router._same_volume(missing_a, missing_b) is False

    monkeypatch.setattr(system_router.os, "stat", lambda p: (_ for _ in ()).throw(OSError("denied")))
    assert system_router._same_volume(missing_a, existing_a) is False

    # /api/system/info exposes secretEncryption and platform matching locked contract.
    monkeypatch.delenv("PAPERLENS_AUTH_TOKEN", raising=False)
    client = TestClient(app)

    fake = _FakeKeychain()
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.delenv("PAPERLENS_DISABLE_KEYCHAIN", raising=False)
    monkeypatch.setattr(secret_store.subprocess, "run", fake.run)
    resp = client.get("/api/system/info")
    assert resp.status_code == 200
    body = resp.json()
    assert body["secretEncryption"] == "keychain"
    assert body["platform"] == "darwin"

    monkeypatch.setenv("PAPERLENS_DISABLE_KEYCHAIN", "1")
    resp_none = client.get("/api/system/info")
    assert resp_none.status_code == 200
    assert resp_none.json()["secretEncryption"] == "none"
    assert resp_none.json()["platform"] == "darwin"
