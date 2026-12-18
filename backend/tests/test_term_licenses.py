"""Offline tests. Run from backend with .venv/Scripts/python tests/test_term_licenses.py."""
import asyncio
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_temp = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _temp.name
from app import builtin_packs, db
from app.services import term_pack_service as service


class TermLicenses(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=_temp.name)
        self.addCleanup(self.tmp.cleanup)
        self.path = patch.object(db, "DB_PATH", Path(self.tmp.name) / "test.db")
        self.path.start()
        self.addCleanup(self.path.stop)
        db.init_db()
        self.pack = {"id": "demo", "name": "Example", "author": "Alice",
                     "terms": [{"termEn": "SampleXYZ", "briefDef": "Sample text"}]}

    def install(self, **kwargs):
        return db.install_term_pack(service.validate_pack_payload({**self.pack, **kwargs}),
                                    source_type="local_file")["pack"]

    def test_missing(self):
        self.assertEqual(self.install()["license"], "NOASSERTION")
        self.assertEqual(self.install(license="   ")["license"], "NOASSERTION")
        self.assertEqual(db.install_term_pack(self.pack, source_type="folder_gen")["pack"]["license"],
                         "NOASSERTION")
        for export in ("personal", "all", "demo"):
            self.assertEqual(db.export_term_pack(export)["license"], "NOASSERTION")

    def test_provenance_survives_roundtrip_and_uninstall(self):
        self.install(license="Custom License")
        self.assertEqual(db.export_term_pack("demo")["license"], "Custom License")
        with db.get_conn() as conn:
            conn.execute("UPDATE terms SET user_edited = 1 WHERE pack_id = 'demo'")
        self.assertEqual(db.export_term_pack("demo")["license"], "NOASSERTION")
        db.uninstall_term_pack("demo")
        for export in ("personal", "all"):
            data = db.export_term_pack(export)
            self.assertEqual(data["license"], "NOASSERTION")
            term = next(t for t in service.validate_pack_payload(data)["terms"] if t["termEn"] == "SampleXYZ")
            self.assertEqual(term["sourceRights"], {"author": "Alice", "pack": "Example", "license": "Custom License"})
            self.assertTrue(term["userEdited"])

    def test_legacy_import(self):
        data = self.install(id="pack-export-personal-abc123", author="PaperLens User", license="CC BY-SA 4.0")
        self.assertEqual(data["license"], "NOASSERTION")
        self.assertEqual(data["legacyLicense"], "CC BY-SA 4.0")

    def test_existing_database(self):
        self.install(license="CC BY-SA 4.0")
        bp = builtin_packs.BUILTIN_TERM_PACKS[0]
        db.install_term_pack(bp)
        reg = db.create_term_registry("Demo", "https://example.org/index")
        db.save_term_registry_cache(reg["id"], packs=[{"license": "CC BY-SA 4.0"}])
        with db.get_conn() as conn:
            conn.execute("ALTER TABLE term_packs DROP COLUMN legacy_license")
            conn.execute("ALTER TABLE terms DROP COLUMN source_rights")
        db.init_db()
        db.init_db()
        self.assertEqual(db.export_term_pack(bp["id"])["license"], "CC BY-SA 4.0")
        self.assertEqual(db.export_term_pack("demo")["license"], "NOASSERTION")
        self.assertEqual(db.list_term_registries()[0]["cachedPacks"][0]["license"], "NOASSERTION")
        self.assertEqual(self.install(license="CC BY-SA 4.0")["license"], "CC BY-SA 4.0")

        self.assertEqual(db.export_term_pack("demo")["terms"][0]["sourceRights"]["license"], "CC BY-SA 4.0")

    def test_pack_update_cannot_relicense_kept_terms(self):
        self.install(license="Custom")
        self.install(license="CC0-1.0")
        data = db.export_term_pack("demo")
        self.assertEqual(data["license"], "NOASSERTION")
        self.assertEqual(data["terms"][0]["sourceRights"]["license"], "Custom")

    def test_registry(self):
        reg = db.create_term_registry("Demo", "https://example.org/index")
        packs = [{"name": "One", "downloadUrl": "one.json"},
                 {"name": "Two", "downloadUrl": "two.json", "license": "CC0-1.0"}]
        with patch.object(service.net_utils, "fetch_json_limited", AsyncMock(return_value=packs)):
            updated = asyncio.run(service.refresh_registry(reg))
        self.assertEqual([p["license"] for p in updated["cachedPacks"]], ["NOASSERTION", "CC0-1.0"])


if __name__ == "__main__":
    unittest.main()
