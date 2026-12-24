"""Offline API/migration tests. No network or real PaperLens data."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_root = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _root.name

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from app import db, main
from app.routers import market
from app.services import net_utils, term_pack_service


def b64(data):
    return base64.b64encode(data).decode()


def fixture():
    return {
        "id": "lab.optics", "type": "term-pack", "schemaVersion": 2,
        "version": "1.0.0", "name": "Optics", "categories": ["physics", "optics"],
        "publisher": {"id": "paperlens", "name": "Example"},
        "licensing": {"license": "Example-Lab", "attribution": "A. Example"},
        "terms": [{"id": "optics.x", "termEn": "OpticalXYZ", "termZh": "示例", "verified": True,
                   "aliases": ["OXYZ"], "formula": "a+b", "briefDef": "test",
                   "sources": [{"title": "Original", "url": "https://example.org/a"},
                               {"title": "Second", "doi": "example"}]}],
    }


class TermMarket(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=_root.name)
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.enterContext(patch.object(db, "DB_PATH", self.folder / "demo.db"))
        self.enterContext(patch.dict(os.environ, PAPERLENS_CATALOG_URL="", PAPERLENS_CATALOG_KEY=""))
        self.enterContext(patch.object(market.index_queue.index_queue, "enqueue_many"))
        self.enterContext(patch("httpx.AsyncClient.send", side_effect=AssertionError("unexpected network")))
        db.init_db()
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        market._previews.clear()

    def preview(self, **source):
        response = self.client.post("/api/term-packs/preview", json=source)
        self.assertEqual(response.status_code, 200, response.text[:300])
        return response.json()

    def install(self, detail, **options):
        response = self.client.post("/api/term-packs/install", json={"previewId": detail["previewId"], **options})
        self.assertEqual(response.status_code, 200, response.text[:300])
        return response.json()

    def test_coverage_alias_boundaries_and_scope(self):
        from app.services.term_coverage import analyze, active
        terms = [{"termEn":"Large Language Model", "aliases":["LLM"], "termZh":"大语言模型"}]
        packs = {"language":[*terms, {"termEn":"Language Model"}],
                 "physics":[{"termEn":"Speed of Sound","termZh":"音速"}, {"termEn":"Work"}]}
        paper = {"title":"LLM 大语言模型", "fullTextClean":"large language model, 音速 related work LLMs"}
        r = analyze(paper, terms, packs, set(), {})
        self.assertEqual((r["covered"], r["total"]), (1, 2))
        self.assertEqual(r["recommendations"][0]["examples"], ["Speed of Sound"])
        self.assertEqual(analyze({"title":"LLMs"},terms,packs,set(),{})["total"], 1)
        forms = analyze({"title":"Large Language Models and LLMs", "fullTextClean":"large-language-model and neural scaling laws"}, terms,packs,set(),{})
        self.assertEqual(forms["details"][0]["hits"], 3)
        self.assertEqual(forms["total"], 1)
        self.assertIn("neural scaling laws", forms["candidates"])
        self.assertFalse(active({"id":"pack","enabled":True,"boundCollectionIds":["a"]},set()))
        self.assertFalse(active({"id":"pack","enabled":False,"boundCollectionIds":[]},set()))

    def test_pdf_spacing_and_hyphens(self):
        from app.services.term_coverage import analyze
        t = {'termEn':'Support Vector Machine'}
        r = analyze({'title':'support\u2011vector\u2010machines and Support\u00a0Vector\u202fMachine'}, [t], {}, set(), {})
        self.assertEqual(r['details'][0]['hits'], 2)

    def test_overlapping_pack_gains(self):
        from app.services.term_coverage import analyze
        a = {'termEn':'Viscosity','termZh':'黏度'}
        b = {'termEn':'Density'}
        r = analyze({'title':'Viscosity and Density'}, [], {'a':[a,b], 'b':[a]}, set(), {})
        self.assertEqual([(i['gain'],i['additional']) for i in r['recommendations']], [(2,2),(1,0)])
        self.assertIn('黏度', [i['translation'] for i in r['details']])

    def test_new_subjects_preview_install_and_coverage(self):
        from app.services.term_coverage import report
        folder = Path(__file__).resolve().parents[2] / 'frontend/src/components/marketplace/trial'
        with db.get_conn() as conn:
            pid = conn.execute("SELECT id FROM papers LIMIT 1").fetchone()[0]
            conn.execute("UPDATE papers SET title=?, abstract_text='',full_text_clean='' WHERE id=?",
                         ("Bulk Modulus, BMI and Information Entropy", pid))
        official = {'configured': True, 'packs': []}
        ids = {'pl-materials-extra','pl-biology-extra','pl-math-extra'}
        self.assertTrue(ids <= {r['id'] for r in report(pid, official)['recommendations']})
        for pack_id in ids:
            pack = json.loads((folder / (pack_id + '.json')).read_bytes())
            self.assertTrue(pack['licensing']['attribution'])
            self.assertEqual(pack['licensing']['license'], 'CC-BY-4.0')
            for t in pack['terms']:
                self.assertTrue(t['termZh'] and t['termEn'] and t['sources'][0]['url'])
                self.assertEqual(t['verification']['status'], 'ai_draft')
            self.install(self.preview(packData=pack))
        self.assertEqual(report(pid, official)['covered'], 3)

    def test_paper_recommendation_after_install(self):
        with db.get_conn() as conn:
            pid = conn.execute("SELECT id FROM papers LIMIT 1").fetchone()[0]
            conn.execute("UPDATE papers SET title=?, abstract_text='',full_text_clean=? WHERE id=?",
                         ("Supervised Learning", "Fugacity and 逸度", pid))
        url = "/api/term-packs/coverage/" + pid
        first = self.client.get(url).json()
        self.assertTrue(any(i["id"]=="pl-chemistry-extra" for i in first["recommendations"]))
        pack = json.loads((Path(__file__).resolve().parents[2] / "frontend/src/components/marketplace/trial/pl-chemistry-extra.json").read_text("utf8"))
        self.install(self.preview(packData=pack))
        after = self.client.get(url).json()
        self.assertEqual(first["total"],after["total"])
        self.assertEqual(first["covered"]+1,after["covered"])
        self.assertFalse(any(i["id"]=="pl-chemistry-extra" for i in after["recommendations"]))
        self.assertEqual(self.client.get("/api/term-packs/coverage/not-found").status_code,404)

    def test_catalog_bundled_and_readonly(self):
        catalog = self.client.get("/api/term-packs/catalog").json()
        self.assertEqual(len(catalog["builtIn"]), 6)
        self.assertGreaterEqual(len(catalog["categories"]), 20)
        self.assertFalse(catalog["officialConfigured"])
        for item in catalog["builtIn"]:
            detail = self.preview(builtinPackId=item["id"])
            self.assertEqual(len(detail["pack"]["terms"]), item["termCount"])
        self.assertEqual(db.list_term_packs(), [])
        pack = self.install(detail)["pack"]
        self.assertEqual(pack["sourceType"], "builtin")
        readonly = self.preview(installedPackId=pack["id"])
        self.assertIsNone(readonly["previewId"])
        copied = self.preview(packData=readonly["pack"])
        self.assertNotEqual(copied["pack"]["id"], pack["id"])
        self.assertEqual(copied["pack"]["sourceType"], "local_file")

    def test_legacy_and_conflicts(self):
        raw = {"id": "legacy", "name": "local", "terms": [
            {"termEn": "OpticalXYZ", "briefDef": "keep me", "verified": True},
            {"other": 1}, None]}
        detail = self.preview(packData=raw)
        self.assertEqual(detail["pack"]["license"], "NOASSERTION")
        self.assertEqual(detail["pack"]["invalidRows"], [2, 3])
        self.assertFalse(detail["pack"]["terms"][0]["verified"])
        self.install(detail)
        conflict = self.preview(packData=fixture())
        self.assertEqual(conflict["conflicts"], [0])
        self.assertEqual(self.install(conflict)["skippedCount"], 1)
        self.assertEqual(db.export_term_pack("legacy")["terms"][0]["briefDef"], "keep me")

    def test_schema_and_no_code(self):
        raw = fixture()
        for invalid in ({"schemaVersion": 3}, {"type": "plugin"}, {"main": "main.js"},
                        {"id": "../etc"}, {"distribution": {"access": "unsupported"}},
                        {"compatibility": {"minAppVersion": "999.0.0"}},
                        {"terms": raw["terms"] * 2}, {"terms": [{"termEn": "x"}]}):
            for endpoint in ("preview", "install"):
                response = self.client.post("/api/term-packs/" + endpoint, json={"packData": {**raw, **invalid}})
                self.assertEqual(response.status_code, 400, invalid)
        self.assertFalse(db.list_term_packs())

    def test_local_v2_round_trip_and_uninstall(self):
        raw = fixture()
        preview = self.preview(packData=raw)
        self.assertFalse(preview["pack"]["terms"][0]["verified"])
        result = self.install(preview, boundCollectionIds=["demo-folder"])
        self.assertEqual(result["pack"]["boundCollectionIds"], ["demo-folder"])
        self.assertEqual(result["pack"]["sourceType"], "local_file")
        exported = self.client.get("/api/term-packs/lab.optics/export").json()
        self.assertEqual(exported["schemaVersion"], 2)
        self.assertEqual(exported["licensing"]["attribution"], "A. Example")
        self.assertEqual(exported["terms"][0]["sources"][1]["doi"], "example")
        self.assertEqual(exported["terms"][0]["id"], "optics.x")
        self.assertEqual(exported["terms"][0]["formula"], "a+b")
        self.assertEqual(self.preview(packData=exported)["conflicts"], [0])
        with db.get_conn() as conn:
            conn.execute("UPDATE terms SET user_edited=1,brief_def='mine' WHERE pack_id='lab.optics'")
        result = self.install(self.preview(packData=raw), conflictMode="overwrite_pack_only")
        self.assertEqual(result["skippedCount"], 1)
        self.assertEqual(result["pack"]["boundCollectionIds"], ["demo-folder"])
        self.assertEqual(db.uninstall_term_pack("lab.optics")["preservedCount"], 1)
        term = next(t for t in db.export_term_pack("personal")["terms"] if t["termEn"] == "OpticalXYZ")
        self.assertEqual(term["briefDef"], "mine")
        self.assertEqual(term["sourceRights"]["license"], "Example-Lab")

    def test_third_party_snapshot_and_bad_refresh(self):
        reg = db.create_term_registry("Lab", "https://example.org/index.json")
        with patch.object(net_utils, "fetch_json_limited", AsyncMock(return_value=[
                {"name": "Lab", "downloadUrl": "pack.json", "categories": ["lab"]}])):
            item = self.client.get("/api/term-packs/catalog?refresh=true").json()["registries"][0]["cachedPacks"][0]
        with patch.object(net_utils, "fetch_json_limited", AsyncMock(return_value={"bad": 1})):
            failed = self.client.get("/api/term-packs/catalog?refresh=true").json()["registries"][0]
        self.assertTrue(failed["lastError"])
        self.assertEqual(len(failed["cachedPacks"]), 1)
        with patch.object(net_utils, "fetch_bytes_limited", AsyncMock(return_value=json.dumps(fixture()).encode())) as fetch:
            preview = self.preview(remoteUrl=item["downloadUrl"], registryId=reg["id"])
            fetch.return_value = b"changed"
            self.assertEqual(self.install(preview)["pack"]["sourceType"], "remote_url")
            self.assertEqual(fetch.await_count, 1)
            self.assertEqual(self.client.post("/api/term-packs/install",
                json={"previewId": preview["previewId"]}).status_code, 400)

    def test_signed_catalog_and_pack(self):
        key = Ed25519PrivateKey.generate()
        os.environ["PAPERLENS_CATALOG_KEY"] = b64(key.public_key().public_bytes_raw())
        os.environ["PAPERLENS_CATALOG_URL"] = "https://example.org/catalog.json"
        raw = fixture()
        content = json.dumps(raw).encode()
        meta = {k: v for k, v in raw.items() if k != "terms"}
        meta.update(termCount=1, downloadUrl="optics.json", sha256=hashlib.sha256(content).hexdigest())
        def refresh(signature, corrupt=False):
            data = json.dumps({"schemaVersion": 2, "categories": [{"id": "optics", "name": "光学", "parentId": "physics"}],
                               "packs": [{**meta, "signature": signature}]}).encode()
            envelope = {"payload": b64(data), "signature": b64(key.sign(b"bad" if corrupt else data))}
            with patch.object(net_utils, "fetch_json_limited", AsyncMock(return_value=envelope)):
                return self.client.get("/api/term-packs/catalog?refresh=true").json()

        self.assertFalse(refresh(b64(key.sign(content)), corrupt=True)["official"])
        item = refresh(b64(key.sign(b"bad")))["official"][0]
        request = {"registryId": "official", "remoteUrl": item["downloadUrl"]}
        with patch.object(net_utils, "fetch_bytes_limited", AsyncMock(return_value=content)) as fetch:
            self.assertEqual(self.client.post("/api/term-packs/preview", json=request).status_code, 400)
            valid = refresh(b64(key.sign(content)))
            self.assertEqual(valid["categories"][-1]["name"], "光学")
            failed = refresh("x", corrupt=True)
            self.assertTrue(failed["officialError"])
            self.assertEqual(valid["official"], failed["official"])
            fetch.return_value = content + b" "
            self.assertEqual(self.client.post("/api/term-packs/install", json=request).status_code, 400)
            self.assertFalse(db.list_term_packs())
            fetch.return_value = content
            detail = self.preview(**request)
            self.assertTrue(detail["pack"]["integrity"]["signed"])
            self.assertTrue(detail["pack"]["integrity"]["cached"])
            self.assertFalse(detail["pack"]["integrity"]["fromCache"])
            cached = self.client.get("/api/term-packs/catalog").json()
            self.assertTrue(cached["official"][0]["cached"])
            self.assertTrue(cached["officialFetchedAt"])
            self.assertEqual(valid["officialFetchedAt"], failed["officialFetchedAt"])
            fetch.reset_mock()
            offline = self.preview(**request)
            self.assertTrue(offline["pack"]["integrity"]["fromCache"])
            fetch.assert_not_awaited()
            # The same digest must not bypass verification against the current index.
            refresh(b64(key.sign(b"wrong")))
            self.assertEqual(self.client.post("/api/term-packs/preview", json=request).status_code, 400)
            fetch.assert_not_awaited()
            refresh(b64(key.sign(content)))
            path = next((self.folder / "cache/official-packs").glob("*.pack"))
            path.write_bytes(b"damaged")
            repaired = self.preview(**request)
            self.assertFalse(repaired["pack"]["integrity"]["fromCache"])
            fetch.assert_awaited_once()
            self.assertEqual(path.read_bytes(), content)
            self.assertEqual(self.install(offline)["pack"]["sourceType"], "official")
            self.assertEqual(self.client.post("/api/term-packs/install", json={"packData": raw}).status_code, 409)

    def test_numeric_downgrade_is_not_an_update(self):
        self.assertFalse(market._has_update("1.10.0", "1.9.1"))
        self.assertFalse(market._has_update("1.0", "v1.0.0"))
        self.assertTrue(market._has_update("1.9.1", "1.10.0"))
        self.assertTrue(market._has_update("spring", "summer"))

    def test_only_pack_cache_files_are_evicted(self):
        from app.extensions import pack_cache
        with patch.object(pack_cache, "MAX_BYTES", 8):
            pack_cache.store(b"old")
            folder = self.folder / "cache/official-packs"
            other = folder / "personal.pack"
            other.write_bytes(b"unrelated")
            os.utime(next(p for p in folder.glob("*.pack") if p != other), (1, 1))
            self.assertTrue(pack_cache.store(b"newest"))
            self.assertEqual(pack_cache.cached_digests(), {hashlib.sha256(b"newest").hexdigest()})
            self.assertEqual(other.read_bytes(), b"unrelated")

    def test_mixed_v1_v2_retains_identity_and_permission(self):
        v2 = fixture()
        legacy = {"id": v2["id"], "name": "Legacy", "terms": [
            {"termEn": "AnotherTestTerm", "briefDef": "Legacy entry"}]}
        self.install(self.preview(packData=legacy))
        self.install(self.preview(packData=v2))
        exported = db.export_term_pack(v2["id"])
        self.assertEqual(exported["license"], "NOASSERTION")
        self.assertEqual(len(self.preview(packData=exported)["pack"]["terms"]), 2)
        self.assertEqual(exported["terms"][1]["sourceRights"]["attribution"], "A. Example")
        self.assertEqual(exported["terms"][0]["id"], db.export_term_pack(v2["id"])["terms"][0]["id"])

    def test_incomplete_legacy_migration_keeps_scope_and_offline_cache(self):
        self.install(self.preview(packData=fixture()), boundCollectionIds=["scope"])
        db.update_term_pack("lab.optics", enabled=False)
        db.create_term_registry("Lab", "https://example.org/index.json")
        with db.get_conn() as conn:
            conn.execute("ALTER TABLE terms DROP COLUMN source_rights")
        db.init_db()
        pack = db.get_term_pack("lab.optics")
        self.assertFalse(pack["enabled"])
        self.assertEqual(pack["boundCollectionIds"], ["scope"])
        self.assertEqual(db.list_term_registries()[0]["name"], "Lab")
        self.assertEqual(db.export_term_pack("lab.optics")["terms"][0]["sourceRights"]["license"], "Example-Lab")

    def test_migration_and_failure_rollback(self):
        db.install_term_pack(term_pack_service.validate_pack_payload(fixture()), source_type="local_file")
        with db.get_conn() as conn:
            conn.execute("ALTER TABLE term_packs DROP COLUMN manifest_json")
            conn.execute("ALTER TABLE terms DROP COLUMN entry_json")
            conn.execute("UPDATE terms SET user_edited=1, ignored=1 WHERE pack_id='lab.optics'")
        with patch.object(db, "_migrate_plaintext_secrets_in_conn", side_effect=RuntimeError("injected failure")):
            with self.assertRaises(RuntimeError):
                db.init_db()
        with db.get_conn() as conn:
            self.assertNotIn("entry_json", [r[1] for r in conn.execute("PRAGMA table_info(terms)")])
        db.init_db()
        db.init_db()
        copies = list((self.folder / "backups").glob("*.db"))
        self.assertEqual(len(copies), 2)
        for file in copies + [db.DB_PATH]:
            conn = sqlite3.connect(file)
            try:
                self.assertEqual(conn.execute("PRAGMA quick_check").fetchone()[0], "ok")
                self.assertEqual(conn.execute("SELECT user_edited,ignored FROM terms WHERE pack_id='lab.optics'").fetchone(), (1, 1))
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
