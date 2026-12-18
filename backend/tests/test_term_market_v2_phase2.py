"""Offline Phase 2 tests: polysemy, overlays, phantom-pack guard, diff/rollback, CSV mapping, V2 matching & incremental indexing."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import pymupdf as fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_root = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _root.name

from fastapi.testclient import TestClient

from app import db, main
from app.routers import market
from app.services import pdf_parser, term_pack_service


def make_pdf(path: Path, pages: list[str]) -> Path:
    doc = fitz.open()
    for text in pages:
        page = doc.new_page(width=595, height=842)
        y = 72
        for line in text.splitlines():
            page.insert_text((56, y), line, fontsize=11)
            y += 18
    doc.save(path)
    doc.close()
    return path


def make_pack(pack_id: str, name: str, domain: str, version: str, terms: list[dict]) -> dict:
    return {
        "schemaVersion": 2,
        "type": "term-pack",
        "id": pack_id,
        "name": name,
        "version": version,
        "categories": [domain],
        "domain": domain,
        "licensing": {"license": "CC-BY-4.0"},
        "terms": terms,
    }


class TermMarketPhase2Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=_root.name)
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        pdfs = self.folder / "pdfs"
        pdfs.mkdir()
        self.enterContext(patch.object(db, "DB_PATH", self.folder / "demo.db"))
        self.enterContext(patch.object(db, "PDF_DIR", pdfs))
        self.enterContext(patch.object(main, "PDF_DIR", pdfs))
        self.enterContext(patch.dict(os.environ, PAPERLENS_CATALOG_URL="", PAPERLENS_CATALOG_KEY=""))
        self.enterContext(patch.object(market.index_queue.index_queue, "enqueue_many"))
        self.enterContext(patch.object(main.index_queue.index_queue, "enqueue_many"))
        self.enterContext(patch("httpx.AsyncClient.send", side_effect=AssertionError("unexpected network")))
        db.init_db()
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        market._previews.clear()

    def preview(self, **source):
        resp = self.client.post("/api/term-packs/preview", json=source)
        self.assertEqual(resp.status_code, 200, resp.text[:300])
        return resp.json()

    def install(self, detail, **options):
        resp = self.client.post("/api/term-packs/install", json={"previewId": detail["previewId"], **options})
        self.assertEqual(resp.status_code, 200, resp.text[:300])
        return resp.json()

    def test_polysemy_kernel_coexist_and_safe_uninstall(self):
        math_pack = make_pack(
            "pack.math",
            "Linear Algebra",
            "Math",
            "1.0.0",
            [{"id": "kernel-math", "termEn": "Kernel", "termZh": "核空间", "briefDef": "Linear map nullspace."}],
        )
        os_pack = make_pack(
            "pack.os",
            "Operating Systems",
            "Systems & GPU",
            "1.0.0",
            [{"id": "kernel-os", "termEn": "Kernel", "termZh": "内核", "briefDef": "Core OS supervisor."}],
        )

        res1 = self.install(self.preview(packData=math_pack))
        self.assertTrue(res1["installed"])
        res2 = self.install(self.preview(packData=os_pack), conflictMode="coexist")
        self.assertTrue(res2["installed"])
        self.assertEqual(res2["addedCount"], 1)

        kernels = [t for t in db.list_terms() if t["termEn"] == "Kernel"]
        self.assertEqual(len(kernels), 2)
        math_term = next(t for t in kernels if "pack.math" in t["packIds"])
        os_term = next(t for t in kernels if "pack.os" in t["packIds"])
        self.assertNotEqual(math_term["id"], os_term["id"])

        # Bind a note and summary reference to pack.math's Kernel ID
        paper_id = db.list_papers_match_index()[0]["id"]
        note = db.create_paper_note(
            paper_id,
            {
                "kind": "term",
                "sourceKey": f"term:{math_term['id']}",
                "sourceLabel": "Kernel · 核空间",
                "anchor": {"termId": math_term["id"], "termEn": "Kernel"},
                "content": "Nullspace reference",
            },
        )
        db.save_paper_summary(
            paper_id,
            {
                "oneLiner": "x",
                "problem": "x",
                "method": "x",
                "results": "x",
                "limitations": "x",
                "keyTermIds": [math_term["id"]],
                "modelUsed": "demo",
                "updatedAt": "2026-12-18",
            },
        )

        # Uninstall pack.os -> pack.math Kernel ID and references remain intact
        un = db.uninstall_term_pack("pack.os")
        self.assertEqual(un["removedCount"], 1)
        surviving = [t for t in db.list_terms() if t["termEn"] == "Kernel"]
        self.assertEqual(len(surviving), 1)
        self.assertEqual(surviving[0]["id"], math_term["id"])
        self.assertEqual(db.get_paper_note(paper_id, note["id"])["anchor"]["termId"], math_term["id"])
        self.assertIn(math_term["id"], db.get_paper(paper_id)["summary"]["keyTermIds"])

    def test_personal_overlay_survives_update_uninstall_and_can_reset(self):
        v1 = make_pack(
            "lab.ov",
            "Overlay Lab",
            "AI / LLM",
            "1.0.0",
            [{"id": "t1", "termEn": "OverlayTerm", "termZh": "原译名", "briefDef": "v1 def"}],
        )
        self.install(self.preview(packData=v1))
        term = next(t for t in db.list_terms() if t["termEn"] == "OverlayTerm")
        orig_id = term["id"]

        patched = self.client.patch(f"/api/terms/{orig_id}", json={"briefDef": "my personal def"}).json()
        self.assertTrue(patched["userEdited"])
        self.assertTrue(patched["hasPersonalOverride"])

        v2 = make_pack(
            "lab.ov",
            "Overlay Lab",
            "AI / LLM",
            "2.0.0",
            [{"id": "t1", "termEn": "OverlayTerm", "termZh": "新版译名", "briefDef": "v2 upstream def"}],
        )
        upd = self.install(self.preview(packData=v2), conflictMode="overwrite_pack_only")
        self.assertEqual(upd["skippedCount"], 1)
        after_upd = next(t for t in db.list_terms() if t["id"] == orig_id)
        self.assertEqual(after_upd["briefDef"], "my personal def")
        self.assertTrue(after_upd["hasPersonalOverride"])

        # Reset personal overlay -> reverts cleanly to v2 upstream base
        reset_resp = self.client.delete(f"/api/terms/{orig_id}/override")
        self.assertEqual(reset_resp.status_code, 200)
        reset_term = reset_resp.json()
        self.assertEqual(reset_term["id"], orig_id)
        self.assertEqual(reset_term["briefDef"], "v2 upstream def")
        self.assertEqual(reset_term["termZh"], "新版译名")
        self.assertFalse(reset_term["hasPersonalOverride"])

        # Edit again, then uninstall -> personal edit survives detached with same ID and sourceRights
        self.client.patch(f"/api/terms/{orig_id}", json={"briefDef": "kept after uninstall"})
        un = db.uninstall_term_pack("lab.ov")
        self.assertEqual(un["preservedCount"], 1)
        kept = next(t for t in db.list_terms() if t["id"] == orig_id)
        self.assertIsNone(kept["packId"])
        self.assertEqual(kept["briefDef"], "kept after uninstall")
        self.assertEqual(kept["sourceRights"]["license"], "CC-BY-4.0")

    def test_all_skipped_no_phantom_pack_and_alias_conflicts(self):
        pack_a = make_pack(
            "pack.a",
            "Pack A",
            "AI / LLM",
            "1.0.0",
            [{"id": "a1", "termEn": "Kernel", "termZh": "核", "aliases": ["KRN"], "briefDef": "A"}],
        )
        self.install(self.preview(packData=pack_a))

        pack_b = make_pack(
            "pack.b",
            "Pack B",
            "Math",
            "1.0.0",
            [{"id": "b1", "termEn": "Kernel", "termZh": "核空间", "briefDef": "B"}],
        )
        res_b = self.install(self.preview(packData=pack_b), conflictMode="keep_local")
        self.assertFalse(res_b["installed"])
        self.assertEqual(res_b["reason"], "all_skipped")
        self.assertEqual(res_b["skippedCount"], 1)
        self.assertIsNone(db.get_term_pack("pack.b"))
        self.assertEqual([p["id"] for p in db.list_term_packs()], ["pack.a"])

        # Alias collision detection in preview
        pack_c = make_pack(
            "pack.c",
            "Pack C",
            "Systems & GPU",
            "1.0.0",
            [
                {"id": "c1", "termEn": "KRN", "termZh": "KRN 缩写", "briefDef": "Hits alias of Kernel"},
                {"id": "c2", "termEn": "Supervisor", "aliases": ["Kernel"], "termZh": "管理程序", "briefDef": "Alias hits Kernel"},
            ],
        )
        prev_c = self.preview(packData=pack_c)
        kinds = {c["conflictKind"] for c in prev_c["aliasConflicts"]}
        self.assertIn("term_hits_existing_alias", kinds)
        self.assertIn("alias_hits_existing_term", kinds)

    def test_multi_collection_paper_scoping_and_polysemy_occurrences(self):
        db.create_collection("col-math", "Math", None)
        db.create_collection("col-os", "Systems", None)

        math_pack = make_pack(
            "pack.math",
            "Math Pack",
            "Math",
            "1.0.0",
            [{"id": "km", "termEn": "Kernel", "termZh": "核空间", "briefDef": "Math kernel"}],
        )
        os_pack = make_pack(
            "pack.os",
            "OS Pack",
            "Systems & GPU",
            "1.0.0",
            [{"id": "ko", "termEn": "Kernel", "termZh": "操作系统内核", "briefDef": "OS kernel"}],
        )
        self.install(self.preview(packData=math_pack), boundCollectionIds=["col-math"])
        self.install(self.preview(packData=os_pack), conflictMode="coexist", boundCollectionIds=["col-os"])

        pdf_p = make_pdf(self.folder / "multi.pdf", ["1. Method\nThe Kernel executes system calls."])
        pdf_q = make_pdf(self.folder / "single.pdf", ["1. Method\nThe Kernel has dimension two."])

        main._index_pdf_into_db(
            paper_id="p-multi",
            pdf_path=pdf_p,
            local_file_name="multi.pdf",
            collection_id="col-math",
            auto_index=True,
        )
        db.set_paper_collections("p-multi", ["col-math", "col-os"])

        main._index_pdf_into_db(
            paper_id="p-single",
            pdf_path=pdf_q,
            local_file_name="single.pdf",
            collection_id="col-math",
            auto_index=True,
        )

        occ_multi = self.client.get("/api/papers/p-multi/terms").json()
        self.assertEqual(len(occ_multi["occurrences"]), 1)
        self.assertEqual(len(occ_multi["occurrences"][0]["senseTermIds"]), 2)
        self.assertEqual(len(occ_multi["termsMap"]), 2)

        occ_single = self.client.get("/api/papers/p-single/terms").json()
        self.assertEqual(len(occ_single["occurrences"]), 1)
        self.assertEqual(len(occ_single["occurrences"][0]["senseTermIds"]), 1)
        only_id = occ_single["occurrences"][0]["termId"]
        self.assertEqual(occ_single["termsMap"][only_id]["termZh"], "核空间")

        # Uninstall pack.os -> multi-collection paper seamlessly retains Math Kernel
        db.uninstall_term_pack("pack.os")
        after_un = self.client.get("/api/papers/p-multi/terms").json()
        self.assertEqual(len(after_un["occurrences"]), 1)
        self.assertEqual(len(after_un["occurrences"][0]["senseTermIds"]), 1)
        self.assertEqual(after_un["termsMap"][after_un["occurrences"][0]["termId"]]["termZh"], "核空间")

    def test_version_diff_update_sync_removed_and_single_pack_rollback(self):
        v1 = make_pack(
            "lab.ver",
            "Versioned Pack",
            "AI / LLM",
            "1.0.0",
            [
                {"id": "t-a", "termEn": "AlphaTerm", "termZh": "甲", "briefDef": "Alpha v1"},
                {"id": "t-b", "termEn": "BetaTerm", "termZh": "乙", "briefDef": "Beta v1"},
                {"id": "t-c", "termEn": "GammaTerm", "termZh": "丙", "briefDef": "Gamma v1"},
            ],
        )
        self.install(self.preview(packData=v1))
        terms_v1 = {t["termEn"]: t["id"] for t in db.list_terms() if t["packId"] == "lab.ver"}

        # Edit AlphaTerm personally
        self.client.patch(f"/api/terms/{terms_v1['AlphaTerm']}", json={"briefDef": "Alpha user custom"})

        v2 = make_pack(
            "lab.ver",
            "Versioned Pack",
            "AI / LLM",
            "2.0.0",
            [
                {"id": "t-a", "termEn": "AlphaTerm", "termZh": "甲2", "briefDef": "Alpha v2"},
                {"id": "t-b", "termEn": "BetaTerm", "termZh": "乙2", "briefDef": "Beta v2"},
                {"id": "t-d", "termEn": "DeltaTerm", "termZh": "丁", "briefDef": "Delta v2"},
            ],
        )
        prev_v2 = self.preview(packData=v2)
        diff = prev_v2["versionDiff"]
        self.assertEqual(diff["installedVersion"], "1.0.0")
        self.assertEqual(diff["incomingVersion"], "2.0.0")
        self.assertEqual([x["termEn"] for x in diff["added"]], ["DeltaTerm"])
        self.assertEqual([x["termEn"] for x in diff["removed"]], ["GammaTerm"])
        self.assertEqual([x["termEn"] for x in diff["updated"]], ["AlphaTerm", "BetaTerm"])
        self.assertTrue(diff["updated"][0]["hasPersonalOverride"])

        res_v2 = self.install(prev_v2, conflictMode="overwrite_pack_only", syncRemoved=True)
        self.assertEqual(res_v2["addedCount"], 1)
        self.assertEqual(res_v2["updatedCount"], 1)
        self.assertEqual(res_v2["skippedCount"], 1)
        self.assertEqual(res_v2["removedCount"], 1)
        self.assertEqual(res_v2["pack"]["version"], "2.0.0")

        by_en = {t["termEn"]: t for t in db.list_terms() if t["packId"] == "lab.ver"}
        self.assertEqual(by_en["AlphaTerm"]["briefDef"], "Alpha user custom")
        self.assertEqual(by_en["BetaTerm"]["briefDef"], "Beta v2")
        self.assertEqual(by_en["BetaTerm"]["id"], terms_v1["BetaTerm"])
        self.assertNotIn("GammaTerm", by_en)
        self.assertIn("DeltaTerm", by_en)

        snaps = self.client.get("/api/term-packs/lab.ver/snapshots").json()["snapshots"]
        v1_snap = next(s for s in snaps if s["version"] == "1.0.0")
        rb = self.client.post("/api/term-packs/lab.ver/rollback", json={"snapshotId": v1_snap["id"]})
        self.assertEqual(rb.status_code, 200, rb.text[:300])
        rb_data = rb.json()
        self.assertEqual(rb_data["restoredVersion"], "1.0.0")
        self.assertEqual(rb_data["pack"]["version"], "1.0.0")

        restored_by_en = {t["termEn"]: t for t in db.list_terms() if t["packId"] == "lab.ver"}
        self.assertEqual(restored_by_en["AlphaTerm"]["briefDef"], "Alpha user custom")
        self.assertEqual(restored_by_en["BetaTerm"]["briefDef"], "Beta v1")
        self.assertEqual(restored_by_en["GammaTerm"]["id"], terms_v1["GammaTerm"])
        self.assertNotIn("DeltaTerm", restored_by_en)

    def test_csv_inspect_and_mapped_preview_install(self):
        csv_text = (
            '\ufeffTerm,Chinese,Aliases,Def,Strict,Sections\n'
            'GAN,生成对抗网络,"GANs|Generative Adversarial Network","Adversarial, two-player game",true,method\n'
            ',缺英文,,Should be skipped,false,\n'
        )
        insp = self.client.post("/api/term-packs/csv/inspect", json={"csvText": csv_text, "filename": "vision.csv"})
        self.assertEqual(insp.status_code, 200, insp.text[:300])
        insp_data = insp.json()
        self.assertEqual(insp_data["totalRows"], 2)
        self.assertEqual(insp_data["suggestedMapping"]["termEn"], "Term")
        self.assertEqual(insp_data["suggestedMapping"]["briefDef"], "Def")

        prev = self.client.post(
            "/api/term-packs/csv/preview",
            json={
                "csvText": csv_text,
                "mapping": {
                    "termEn": "Term",
                    "termZh": "Chinese",
                    "aliases": "Aliases",
                    "briefDef": "Def",
                    "strictAcronym": "Strict",
                    "sections": "Sections",
                },
                "packMeta": {"name": "CSV Vision", "version": "1.0.0", "domain": "CV & Multimodal"},
            },
        )
        self.assertEqual(prev.status_code, 200, prev.text[:300])
        pdata = prev.json()
        self.assertEqual(pdata["pack"]["invalidRows"], [3])
        self.assertEqual(pdata["pack"]["license"], "NOASSERTION")
        self.assertTrue(pdata["pack"]["terms"][0]["matching"]["strictAcronym"])
        self.assertEqual(pdata["pack"]["terms"][0]["matching"]["sections"], ["method"])

        inst = self.install(pdata)
        self.assertTrue(inst["installed"])
        self.assertEqual(inst["addedCount"], 1)

    def test_v2_matching_strict_acronym_case_exclude_and_section_scope(self):
        pdf = make_pdf(
            self.folder / "v2match.pdf",
            [
                "Abstract\nWe discuss gan and Gan and organ and AlphaTerm here.",
                "1. Method\nThe GAN improves Kernel density, not Linux Kernel, and AlphaTerm shines.\nReferences\n1. AlphaTerm and GAN in citation.",
            ],
        )
        pack = make_pack(
            "pack.match",
            "Matching Rules",
            "AI / LLM",
            "1.0.0",
            [
                {
                    "id": "m-gan",
                    "termEn": "GAN",
                    "termZh": "生成对抗网络",
                    "briefDef": "Strict acronym",
                    "matching": {"strictAcronym": True, "excludeSections": ["references"]},
                },
                {
                    "id": "m-kernel",
                    "termEn": "Kernel",
                    "termZh": "核函数",
                    "briefDef": "Exclude Linux Kernel",
                    "matching": {"excludePatterns": [r"Linux\s+Kernel"]},
                },
                {
                    "id": "m-alpha",
                    "termEn": "AlphaTerm",
                    "termZh": "方法术语",
                    "briefDef": "Method section only",
                    "matching": {"sections": ["method"]},
                },
            ],
        )
        self.install(self.preview(packData=pack))
        main._index_pdf_into_db(
            paper_id="p-match",
            pdf_path=pdf,
            local_file_name="v2match.pdf",
            collection_id="col-all",
            auto_index=True,
        )
        res = self.client.get("/api/papers/p-match/terms").json()
        hits = [(o["pageNum"], o["surfaceText"], res["termsMap"][o["termId"]]["termEn"]) for o in res["occurrences"]]
        # Page 1 (Abstract): gan, Gan, organ rejected by strictAcronym; AlphaTerm rejected by sections=['method']
        self.assertEqual([h for h in hits if h[0] == 1], [])
        # Page 2: GAN (in Method, skipped in References), Kernel (from Kernel density, Linux Kernel excluded), AlphaTerm (in Method, skipped in References)
        page2 = sorted((h[1], h[2]) for h in hits if h[0] == 2)
        self.assertEqual(page2, [("AlphaTerm", "AlphaTerm"), ("GAN", "GAN"), ("Kernel", "Kernel")])

    def test_incremental_reindex_skips_pdf_reparse(self):
        pdf = make_pdf(self.folder / "inc.pdf", ["1. Method\nWe introduce NovaIncrementalTerm in this paper."])
        main._index_pdf_into_db(
            paper_id="p-inc",
            pdf_path=pdf,
            local_file_name="inc.pdf",
            collection_id="col-all",
            auto_index=True,
        )
        self.assertIsNotNone(db.load_paper_word_cache("p-inc"))
        self.assertEqual(self.client.get("/api/papers/p-inc/terms").json()["occurrences"], [])

        pack = make_pack(
            "pack.inc",
            "Incremental Pack",
            "AI / LLM",
            "1.0.0",
            [{"id": "inc-1", "termEn": "NovaIncrementalTerm", "termZh": "增量新词", "briefDef": "Incremental hit"}],
        )
        self.install(self.preview(packData=pack))
        self.assertFalse(db.get_paper("p-inc")["termsIndexed"])

        with patch.object(pdf_parser, "parse_pdf_file", side_effect=AssertionError("must not reparse PDF")):
            res = self.client.get("/api/papers/p-inc/terms")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertTrue(data["justIndexed"])
        self.assertEqual([o["surfaceText"] for o in data["occurrences"]], ["NovaIncrementalTerm"])

    def test_phase1_to_phase2_migration_backup_and_idempotency(self):
        pack = make_pack(
            "lab.mig",
            "Migration Pack",
            "AI / LLM",
            "1.0.0",
            [{"id": "mig-1", "termEn": "MigrateXYZ", "termZh": "迁移词", "briefDef": "orig"}],
        )
        self.install(self.preview(packData=pack))
        orig_id = next(t["id"] for t in db.list_terms() if t["packId"] == "lab.mig")
        with db.get_conn() as conn:
            conn.execute("UPDATE terms SET user_edited=1, brief_def='edited' WHERE id=?", (orig_id,))
            for tbl in ("term_pack_entries", "term_overrides", "term_pack_snapshots", "paper_word_cache", "paper_reindex_queue"):
                conn.execute(f"DROP TABLE {tbl}")

        db.init_db()
        db.init_db()
        backups = list((self.folder / "backups").glob("*.db"))
        self.assertEqual(len(backups), 1)
        conn = sqlite3.connect(backups[0])
        try:
            self.assertEqual(conn.execute("PRAGMA quick_check").fetchone()[0], "ok")
        finally:
            conn.close()

        terms = [t for t in db.list_terms() if t["id"] == orig_id]
        self.assertEqual(len(terms), 1)
        self.assertEqual(terms[0]["briefDef"], "edited")
        self.assertTrue(terms[0]["hasPersonalOverride"])
        self.assertEqual(terms[0]["packIds"], ["lab.mig"])


        # ReDoS guard rejects nested quantifiers in excludePatterns at preview time
        bad_pack = make_pack(
            "pack.redos",
            "Unsafe Regex",
            "AI / LLM",
            "1.0.0",
            [
                {
                    "id": "r1",
                    "termEn": "Kernel",
                    "termZh": "核",
                    "briefDef": "test",
                    "matching": {"excludePatterns": ["(a+)+$"]},
                }
            ],
        )
        bad_resp = self.client.post("/api/term-packs/preview", json={"packData": bad_pack})
        self.assertEqual(bad_resp.status_code, 400)


if __name__ == "__main__":
    unittest.main()
