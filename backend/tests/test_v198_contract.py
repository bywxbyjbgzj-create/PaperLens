"""T01 contract tests: basic bilingual entries, provenance, overrides, homographs, CSV bilingual mode."""
from __future__ import annotations

import copy
import os
import sys
import tempfile
import unittest
from pathlib import Path

_tmp = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _tmp.name
os.environ["PAPERLENS_CATALOG_URL"] = ""
os.environ["PAPERLENS_CATALOG_KEY"] = ""
os.environ["PAPERLENS_AUTH_TOKEN"] = ""

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import db
from app.extensions import csv_import
from app.extensions.manifest import APP_VERSION, TERM_PACK

FIXTURE_PACK = {
    "schemaVersion": 2,
    "type": "term-pack",
    "id": "fixture.cs.glossary",
    "name": "计算机双语夹具",
    "version": "1.0.0",
    "categories": ["cs"],
    "languages": ["en", "zh-CN"],
    "distribution": {"access": "private"},
    "compatibility": {"minAppVersion": "1.9.8"},
    "licensing": {"license": "NOASSERTION"},
    "terms": [
        {
            "id": "cs.gradient-descent",
            "conceptId": "fixture.gradient-descent",
            "entryLevel": "basic",
            "termEn": "Gradient Descent",
            "termZh": "梯度下降",
            "aliases": [],
            "matching": {"wholeWord": True},
            "sources": [{"title": "合成样本", "url": "https://example.org/fixtures/gd", "license": "NOASSERTION"}],
            "provenance": {
                "translation": {"method": "source", "review": "unreviewed", "sourceRef": 0},
                "definition": {"method": "none", "review": "unreviewed"},
                "regionLabels": [{"locale": "zh-CN", "text": "梯度下降", "sourceRef": 0}],
            },
        }
    ],
}


class V198ContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        from unittest.mock import patch
        cls.enterClassContext(patch.object(db, "DB_PATH", Path(_tmp.name) / "contract.db"))
        db.init_db()

    def test_app_version(self) -> None:
        from app.extensions.manifest import version_number, BASIC_ENTRY_MIN_APP_VERSION
        self.assertGreaterEqual(version_number(APP_VERSION), version_number(BASIC_ENTRY_MIN_APP_VERSION))
        self.assertGreater(version_number("2.0.0"), version_number("1.9.9"))

    def test_fixture_lifecycle_preserves_id_override_license_and_sources(self) -> None:
        v1 = TERM_PACK.validate(copy.deepcopy(FIXTURE_PACK), trusted=False)
        self.assertEqual(v1["terms"][0]["entryLevel"], "basic")
        self.assertEqual(v1["terms"][0]["briefDef"], "")
        self.assertFalse(v1["terms"][0]["hasDefinition"])
        self.assertTrue(v1["terms"][0]["hasTranslation"])
        # Untrusted self-declared conceptId is namespaced away from official concepts
        self.assertTrue(v1["terms"][0]["conceptId"].startswith("ext.fixture.cs.glossary."))
        self.assertFalse(v1["terms"][0]["verified"])

        res1 = db.install_term_pack(v1, source_type="local_file")
        self.assertTrue(res1["installed"])
        snap_v1 = res1["snapshotId"]
        self.assertIsNotNone(snap_v1)

        installed_terms = [t for t in db.list_terms() if t["packId"] == "fixture.cs.glossary"]
        self.assertEqual(len(installed_terms), 1)
        local_id = installed_terms[0]["id"]
        self.assertEqual(installed_terms[0]["termZh"], "梯度下降")
        self.assertEqual(installed_terms[0]["sources"][0]["title"], "合成样本")
        self.assertEqual(installed_terms[0]["sourceRights"]["license"], "NOASSERTION")

        # User edits termZh -> translation provenance invalidated, sources & local ID preserved
        edited = db.update_term_by_id(local_id, {"termZh": "梯度下降法"})
        self.assertIsNotNone(edited)
        self.assertEqual(edited["id"], local_id)
        self.assertEqual(edited["provenance"]["translation"]["method"], "human")
        self.assertEqual(edited["provenance"]["translation"]["review"], "unreviewed")
        self.assertEqual(edited["sources"][0]["title"], "合成样本")

        # Upgrade pack to 1.1.0 with briefDef added
        pack_v2 = copy.deepcopy(FIXTURE_PACK)
        pack_v2["version"] = "1.1.0"
        pack_v2["terms"][0]["entryLevel"] = "enhanced"
        pack_v2["terms"][0]["briefDef"] = "沿目标函数负梯度方向迭代求极值的优化方法。"
        pack_v2["terms"][0]["provenance"]["definition"] = {"method": "human", "review": "reviewed", "sourceRef": 0}
        v2 = TERM_PACK.validate(pack_v2, trusted=False)

        diff = db.compute_pack_diff("fixture.cs.glossary", v2)
        self.assertIsNotNone(diff)
        self.assertEqual(len(diff["updated"]), 1)
        self.assertIn("briefDef", diff["updated"][0]["changedFields"])
        self.assertTrue(diff["updated"][0]["hasPersonalOverride"])

        # Safe update (overwrite_pack_only) keeps user override while updating base snapshot
        res2 = db.install_term_pack(v2, source_type="local_file", conflict_mode="overwrite_pack_only")
        self.assertTrue(res2["installed"])
        after_upd = [t for t in db.list_terms() if t["id"] == local_id][0]
        self.assertEqual(after_upd["termZh"], "梯度下降法")
        self.assertEqual(after_upd["sources"][0]["title"], "合成样本")

        # Export & re-validate preserves licensing/sources and omits empty briefDef on basic
        exported = db.export_term_pack("fixture.cs.glossary")
        self.assertEqual(exported["license"], "NOASSERTION")
        self.assertEqual(exported["terms"][0]["sources"][0]["title"], "合成样本")

        # Rollback restores version 1.0.0 while keeping local ID and personal edit
        rb = db.rollback_term_pack("fixture.cs.glossary", snap_v1)
        self.assertEqual(rb["restoredVersion"], "1.0.0")
        after_rb = [t for t in db.list_terms() if t["id"] == local_id][0]
        self.assertEqual(after_rb["id"], local_id)
        self.assertEqual(after_rb["termZh"], "梯度下降法")

        # Reset override restores original basic entry with empty briefDef -> export omits briefDef
        restored = db.reset_term_override(local_id)
        self.assertEqual(restored["termZh"], "梯度下降")
        self.assertEqual(restored["briefDef"], "")
        exported_basic = db.export_term_pack("fixture.cs.glossary")
        self.assertNotIn("briefDef", exported_basic["terms"][0])
        revalidated = TERM_PACK.validate(exported_basic, trusted=False)
        self.assertEqual(revalidated["terms"][0]["entryLevel"], "basic")

    def test_negative_validation_cases(self) -> None:
        # Missing entryLevel and missing briefDef -> error
        p = copy.deepcopy(FIXTURE_PACK)
        del p["terms"][0]["entryLevel"]
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Missing termZh on basic -> error
        p = copy.deepcopy(FIXTURE_PACK)
        del p["terms"][0]["termZh"]
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Blank termZh -> error
        p = copy.deepcopy(FIXTURE_PACK)
        p["terms"][0]["termZh"] = "   "
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Out-of-range sourceRef -> error
        p = copy.deepcopy(FIXTURE_PACK)
        p["terms"][0]["provenance"]["translation"]["sourceRef"] = 3
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Missing minAppVersion on basic -> error
        p = copy.deepcopy(FIXTURE_PACK)
        del p["compatibility"]
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Future minAppVersion -> upgrade prompt (2.1.0 > 1.9.8)
        p = copy.deepcopy(FIXTURE_PACK)
        p["compatibility"]["minAppVersion"] = "2.1.0"
        with self.assertRaisesRegex(ValueError, "2.1.0"):
            TERM_PACK.validate(p)

        # Duplicate entry ID -> error
        p = copy.deepcopy(FIXTURE_PACK)
        p["terms"].append(copy.deepcopy(p["terms"][0]))
        with self.assertRaisesRegex(ValueError, "重复"):
            TERM_PACK.validate(p)

        # Executable field -> error
        p = copy.deepcopy(FIXTURE_PACK)
        p["scripts"] = {"postinstall": "echo hi"}
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Placeholder briefDef on basic -> error
        p = copy.deepcopy(FIXTURE_PACK)
        p["terms"][0]["briefDef"] = "TBD"
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

        # Copied termEn as briefDef on basic -> error
        p = copy.deepcopy(FIXTURE_PACK)
        p["terms"][0]["briefDef"] = "Gradient Descent"
        with self.assertRaises(ValueError):
            TERM_PACK.validate(p)

    def test_homographs_same_pack_not_merged(self) -> None:
        pack = {
            "schemaVersion": 2,
            "type": "term-pack",
            "id": "fixture.homograph",
            "name": "多义词夹具",
            "version": "1.0.0",
            "compatibility": {"minAppVersion": "1.9.8"},
            "licensing": {"license": "NOASSERTION"},
            "terms": [
                {"id": "os.kernel", "entryLevel": "basic", "termEn": "kernel", "termZh": "操作系统内核", "domain": "cs"},
                {"id": "ml.kernel", "entryLevel": "basic", "termEn": "kernel", "termZh": "核函数", "domain": "AI / LLM"},
            ],
        }
        validated = TERM_PACK.validate(pack)
        res = db.install_term_pack(validated, source_type="local_file", conflict_mode="coexist")
        self.assertEqual(res["addedCount"], 2)
        rows = [t for t in db.list_terms() if t["packId"] == "fixture.homograph"]
        self.assertEqual(len(rows), 2)
        self.assertEqual({r["termZh"] for r in rows}, {"操作系统内核", "核函数"})

    def test_csv_bilingual_basic_mode(self) -> None:
        csv_text = "termEn,termZh,domain\nGradient Descent,梯度下降,cs\nBackpropagation,反向传播,AI\n"
        pack, invalid = csv_import.build_pack_from_csv(
            csv_text,
            {"termEn": "termEn", "termZh": "termZh", "domain": "domain"},
            pack_meta={"name": "双语CSV测试"},
            import_mode="bilingual_basic",
        )
        self.assertEqual(invalid, [])
        self.assertEqual(pack["terms"][0]["entryLevel"], "basic")
        self.assertNotIn("briefDef", pack["terms"][0])
        validated = TERM_PACK.validate(pack)
        self.assertEqual(len(validated["terms"]), 2)
        self.assertTrue(all(t["hasTranslation"] and not t["hasDefinition"] for t in validated["terms"]))

        # Standard mode still requires briefDef
        with self.assertRaises(ValueError):
            csv_import.build_pack_from_csv(
                csv_text, {"termEn": "termEn", "termZh": "termZh"}, import_mode="standard"
            )

    def test_bootstrap_summary_mode_and_cursor_search(self) -> None:
        boot_summary = db.get_bootstrap_data(terms_mode="summary")
        self.assertEqual(boot_summary["termsMode"], "summary")
        self.assertEqual(boot_summary["terms"], [])
        self.assertGreater(boot_summary["termsCount"], 0)
        self.assertIn("termsRevision", boot_summary)

        boot_full = db.get_bootstrap_data(terms_mode="full")
        self.assertEqual(boot_full["termsMode"], "full")
        self.assertEqual(len(boot_full["terms"]), boot_summary["termsCount"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
