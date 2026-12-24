r"""Offline tests for PaperLens Mind Map engine, SQLite hardening, v4 migration & exports.

Run from backend/:
    .\.venv\Scripts\python.exe tests\test_mindmap.py
"""
from __future__ import annotations

import asyncio
import atexit
import json
import os
import shutil
import sys
import tempfile
import threading
import types
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

_TEMP_DATA_OBJ = tempfile.TemporaryDirectory(prefix="paperlens_mindmap_")
_TEST_DATA_DIR = _TEMP_DATA_OBJ.name
atexit.register(lambda: shutil.rmtree(_TEST_DATA_DIR, ignore_errors=True))
os.environ["PAPERLENS_DATA_DIR"] = _TEST_DATA_DIR
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

import pymupdf as fitz  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import db, main, mindmap_repo  # noqa: E402
from app.services import llm_router, mindmap_service  # noqa: E402


def _create_sample_pdf(path: Path) -> None:
    doc = fitz.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text((50, 72), "Sample Vision Transformer Paper", fontsize=16)
    p1.insert_text((50, 110), "1. Introduction", fontsize=13)
    p1.insert_text(
        (50, 140),
        "Standard attention struggles with high-resolution medical images due to quadratic memory.",
        fontsize=10.5,
    )

    p2 = doc.new_page(width=595, height=842)
    p2.insert_text((50, 72), "2. Method", fontsize=13)
    p2.insert_text(
        (50, 480),
        "We introduce Hierarchical Window Mixing to reduce memory complexity from quadratic to linear.",
        fontsize=10.5,
    )

    p3 = doc.new_page(width=595, height=842)
    p3.insert_text((50, 72), "3. Experiments & Limitations", fontsize=13)
    p3.insert_text(
        (50, 120),
        "On IXI and BraTS benchmarks, our approach achieves 34.2 dB PSNR with 2x speedup.",
        fontsize=10.5,
    )
    p3.insert_text((50, 260), "References", fontsize=13)
    p3.insert_text((50, 285), "[1] Vaswani et al. Attention is All You Need.", fontsize=10)
    doc.set_toc(
        [
            [1, "1. Introduction", 1],
            [1, "2. Method", 2],
            [1, "3. Experiments & Limitations", 3],
            [1, "References", 3],
        ]
    )
    doc.save(str(path))
    doc.close()


class _FakeCompletions:
    def __init__(self, payloads: list[str]):
        self.payloads = payloads
        self.calls = 0

    async def create(self, **kwargs):
        idx = min(self.calls, len(self.payloads) - 1)
        self.calls += 1
        content = self.payloads[idx]
        return types.SimpleNamespace(
            choices=[types.SimpleNamespace(message=types.SimpleNamespace(content=content))]
        )


class _FakeClient:
    def __init__(self, payloads: list[str]):
        self.chat = types.SimpleNamespace(completions=_FakeCompletions(payloads))


class MindmapTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        db.init_db()
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client.close()

    def _insert_pdf_paper(self, paper_id: str) -> Path:
        pdf_path = Path(_TEST_DATA_DIR) / "pdfs" / f"{paper_id}.pdf"
        pdf_path.parent.mkdir(parents=True, exist_ok=True)
        _create_sample_pdf(pdf_path)
        with db.get_conn() as conn:
            conn.execute("DELETE FROM papers WHERE id = ?", (paper_id,))
            conn.execute(
                """
                INSERT INTO papers (
                    id, title, short_title, authors_json, year, venue,
                    collection_id, tags_json, read_status, page_count, last_read_page, added_at,
                    file_path, file_hash, full_text_clean, sections_json, source
                ) VALUES (?, ?, ?, '["Alice","Bob"]', 2026, 'CVPR 2026', 'col-all', '[]', 'reading', 3, 1, '2026-12-18', ?, 'hash-v1', ?, '[]', 'local')
                """,
                (
                    paper_id,
                    "Sample Vision Transformer Paper",
                    "Sample ViT",
                    str(pdf_path),
                    "Standard attention struggles. Hierarchical Window Mixing reduces complexity. IXI 34.2 dB PSNR.",
                ),
            )
            conn.execute(
                """
                INSERT OR REPLACE INTO paper_summaries (
                    paper_id, one_liner, problem, method, results, limitations,
                    key_term_ids_json, model_used, updated_at
                ) VALUES (?, 'Linear window mixing for medical restoration.', 'Quadratic memory bottleneck.', 'Hierarchical Window Mixing.', '34.2 dB PSNR on IXI.', 'Needs multi-GPU for 4K.', '[]', 'test', '2026-12-18')
                """,
                (paper_id,),
            )
        return pdf_path

    def test_sqlite_concurrency_and_rollback(self) -> None:
        errors: list[Exception] = []

        def _worker(idx: int) -> None:
            try:
                for step in range(8):
                    with db.get_conn() as conn:
                        conn.execute(
                            "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
                            (f"test_conc_{idx}", str(step)),
                        )
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=_worker, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])

        # Verify rollback on exception inside get_conn
        with self.assertRaises(RuntimeError):
            with db.get_conn() as conn:
                conn.execute(
                    "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('rollback_probe', 'bad')"
                )
                raise RuntimeError("boom")
        with db.get_conn() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = 'rollback_probe'").fetchone()
            self.assertIsNone(row)

    def test_v4_migration_and_route_inherits_summary(self) -> None:
        # Simulate pre-1.7.0 DB state: summary uses local Ollama, mindmap absent, tables absent
        with db.get_conn() as conn:
            conn.execute("UPDATE task_routes SET provider_id = 'prov-ollama', model_name = 'qwen3.5:9b' WHERE task_key = 'summary'")
            conn.execute("DELETE FROM task_routes WHERE task_key = 'mindmap'")
            conn.execute("DROP TABLE IF EXISTS paper_mindmap_versions")
            conn.execute("DROP TABLE IF EXISTS paper_mindmaps")
            conn.execute("DELETE FROM schema_migrations WHERE version >= 4")

        db.init_db()
        route = db.get_task_route("mindmap")
        self.assertIsNotNone(route)
        self.assertEqual(route["providerId"], "prov-ollama")
        self.assertEqual(route["modelName"], "qwen3.5:9b")

        with db.get_conn() as conn:
            vrow = conn.execute("SELECT MAX(version) AS v FROM schema_migrations").fetchone()
            self.assertGreaterEqual(int(vrow["v"]), 4)
            tbl = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='paper_mindmaps'"
            ).fetchone()
            self.assertIsNotNone(tbl)

    def test_zero_ai_skeletons_and_ny_locator(self) -> None:
        pid = "p-mm-skel"
        pdf_path = self._insert_pdf_paper(pid)
        db.create_paper_annotation(
            pid,
            page_num=2,
            color="sage",
            quote="Hierarchical Window Mixing",
            note="Key linear mixing block",
            rects=[[0.1, 0.55, 0.6, 0.58]],
        )
        db.create_formula_note(
            pid,
            {
                "pageNum": 2,
                "latex": "O(N)",
                "explanation": "Linear cost per window",
                "modelUsed": "test",
                "sourceKey": "formula:test-1",
            },
        )
        db.upsert_page_bookmark(pid, 3, "IXI Results")

        logic = mindmap_service.build_zero_ai_skeleton(pid, "logic")
        self.assertIn("n_pillar_method", logic["nodes"])
        self.assertTrue(any(n["kind"] == "formula" for n in logic["nodes"].values()))

        toc = mindmap_service.build_zero_ai_skeleton(pid, "toc")
        titles = [n["title"] for n in toc["nodes"].values()]
        self.assertIn("2. Method", titles)
        self.assertNotIn("References", titles)

        notes_map = mindmap_service.build_zero_ai_skeleton(pid, "notes")
        self.assertTrue(any(n["attachedRefs"] for n in notes_map["nodes"].values()))

        # Deliberately claim wrong page 1 for quote residing on middle of page 2 -> should snap to page 2 and locate ny ~ 0.57
        probe_tree = {
            "rootId": "n_root",
            "nodes": {
                "n_root": {"id": "n_root", "parentId": None, "order": 0, "title": "Root", "kind": "root"},
                "n_probe": {
                    "id": "n_probe",
                    "parentId": "n_root",
                    "order": 0,
                    "title": "Window Mixing",
                    "kind": "method",
                    "provenance": "ai",
                    "evidence": {
                        "pageNum": 1,
                        "quote": "Hierarchical Window Mixing to reduce memory complexity",
                        "verified": False,
                    },
                },
            },
        }
        paper = db.get_paper_internal(pid)
        verified_tree, stats = mindmap_service.verify_and_locate_nodes(probe_tree, paper, pdf_path)
        ev = verified_tree["nodes"]["n_probe"]["evidence"]
        self.assertEqual(ev["pageNum"], 2)
        self.assertTrue(ev["verified"])
        self.assertIsNotNone(ev["ny"])
        self.assertGreater(ev["ny"], 0.45)
        self.assertEqual(stats["verifiedNodes"], 1)

    def test_long_paper_chunking_caps_and_keeps_conclusion(self) -> None:
        doc_pages = []
        for p in range(1, 16):
            if p <= 12:
                txt = f"Section content on page {p}. " + ("word " * 260)
            elif p == 13:
                txt = "7. Conclusion and Limitations. Our method has clear boundary conditions."
            else:
                txt = "References\n[1] Doe et al.\n[2] Smith et al."
            doc_pages.append({"pageNum": p, "leftCol": [{"heading": f"Sec {p}", "paragraphs": [txt]}], "rightCol": []})
        fake_paper = {"title": "Long Paper", "demoPages": doc_pages, "fullTextClean": ""}
        chunks = mindmap_service.build_mindmap_chunks(fake_paper, None, is_cloud=False)
        self.assertLessEqual(len(chunks), 7)
        joined = "\n".join(c["text"] for c in chunks)
        self.assertIn("Conclusion and Limitations", joined)
        self.assertNotIn("Smith et al.", joined)

    def test_sse_generate_user_lock_merge_conflict_versions_and_exports(self) -> None:
        pid = "p-mm-api"
        self._insert_pdf_paper(pid)
        db.update_task_route("mindmap", "prov-ollama", "qwen3.5:9b", 0.15)

        fake_ai_payload = json.dumps(
            {
                "nodes": [
                    {
                        "title": "窗口混合降低复杂度 <O(N)>",
                        "summary": "通过 $O(N)$ 窗口混合替代全局二次注意力。",
                        "kind": "method",
                        "pageNum": 2,
                        "quote": "Hierarchical Window Mixing to reduce memory complexity from quadratic to linear",
                        "children": [
                            {
                                "title": "IXI & BraTS 基准",
                                "summary": "达到 34.2 dB PSNR 并提速 2×。",
                                "kind": "experiment",
                                "pageNum": 3,
                                "quote": "achieves 34.2 dB PSNR with 2x speedup",
                            }
                        ],
                    }
                ]
            },
            ensure_ascii=False,
        )

        orig_make_client = llm_router._make_client
        llm_router._make_client = lambda _prov: _FakeClient([fake_ai_payload])
        try:
            with self.client.stream(
                "POST",
                f"/api/papers/{pid}/mindmap/generate",
                json={"templateId": "logic", "lang": "zh-CN", "preserveLocked": True},
            ) as resp:
                self.assertEqual(resp.status_code, 200)
                events = [
                    json.loads(line[5:].strip())
                    for line in resp.iter_lines()
                    if line.startswith("data:")
                ]
            done_evt = next(e for e in events if e.get("type") == "done")
            mm = done_evt["mindmap"]
            self.assertEqual(mm["genStatus"], "ready")
            self.assertGreaterEqual(done_evt["stats"]["verifiedNodes"], 2)

            # Add a locked parent + nested user child, then save
            tree = mm["tree"]
            tree["nodes"]["n_user_p"] = {
                "id": "n_user_p",
                "parentId": tree["rootId"],
                "order": 99,
                "title": "我的笔记父节点",
                "summary": "",
                "kind": "note",
                "provenance": "user",
                "userLocked": True,
                "collapsed": False,
                "readState": "read",
                "attachedRefs": [],
            }
            tree["nodes"]["n_user_c"] = {
                "id": "n_user_c",
                "parentId": "n_user_p",
                "order": 0,
                "title": "嵌套用户子节点",
                "summary": "",
                "kind": "note",
                "provenance": "user",
                "userLocked": True,
                "collapsed": False,
                "readState": "unread",
                "attachedRefs": [],
            }
            save_res = self.client.put(
                f"/api/papers/{pid}/mindmap",
                json={"templateId": "logic", "title": mm["title"], "tree": tree, "expectedRevision": mm["revision"]},
            )
            self.assertEqual(save_res.status_code, 200)
            saved_rev = save_res.json()["mindmap"]["revision"]

            # Stale expectedRevision must return 409 Conflict
            conflict_res = self.client.put(
                f"/api/papers/{pid}/mindmap",
                json={"templateId": "logic", "title": mm["title"], "tree": tree, "expectedRevision": saved_rev - 1},
            )
            self.assertEqual(conflict_res.status_code, 409)

            # Regenerate AI map -> preserved user subtree stays linked & pre_ai_regen snapshot created
            with self.client.stream(
                "POST",
                f"/api/papers/{pid}/mindmap/generate",
                json={"templateId": "logic", "lang": "zh-CN", "preserveLocked": True},
            ) as resp2:
                events2 = [
                    json.loads(line[5:].strip())
                    for line in resp2.iter_lines()
                    if line.startswith("data:")
                ]
            done2 = next(e for e in events2 if e.get("type") == "done")
            regen_nodes = done2["mindmap"]["tree"]["nodes"]
            self.assertIn("n_user_p", regen_nodes)
            self.assertIn("n_user_c", regen_nodes)
            self.assertEqual(regen_nodes["n_user_c"]["parentId"], "n_user_p")
            self.assertEqual(done2["stats"]["preservedUserNodes"], 2)

            # Focus-node partial expand
            focus_payload = json.dumps(
                {"nodes": [{"title": "局部展开细节", "summary": "细化窗口复杂度。", "kind": "formula", "pageNum": 2, "quote": "reduce memory complexity from quadratic to linear"}]},
                ensure_ascii=False,
            )
            llm_router._make_client = lambda _prov: _FakeClient([focus_payload])
            with self.client.stream(
                "POST",
                f"/api/papers/{pid}/mindmap/generate",
                json={"templateId": "logic", "lang": "zh-CN", "focusNodeId": "n_user_p"},
            ) as resp3:
                events3 = [
                    json.loads(line[5:].strip())
                    for line in resp3.iter_lines()
                    if line.startswith("data:")
                ]
            done3 = next(e for e in events3 if e.get("type") == "done")
            self.assertTrue(
                any(n["parentId"] == "n_user_p" and n["title"] == "局部展开细节" for n in done3["mindmap"]["tree"]["nodes"].values())
            )

            # Versions & Restore
            vers = self.client.get(f"/api/papers/{pid}/mindmap/versions?template=logic").json()["versions"]
            self.assertGreaterEqual(len(vers), 1)
            restore_res = self.client.post(
                f"/api/papers/{pid}/mindmap/restore/{vers[0]['id']}?template=logic"
            )
            self.assertEqual(restore_res.status_code, 200)

            # Export formats (md, mm, opml, json) with XML special-char verification
            md_res = self.client.get(f"/api/papers/{pid}/mindmap/export?template=logic&format=md")
            self.assertEqual(md_res.status_code, 200)
            self.assertIn("Sample ViT", md_res.text)

            mm_res = self.client.get(f"/api/papers/{pid}/mindmap/export?template=logic&format=mm")
            self.assertEqual(mm_res.status_code, 200)
            mm_xml = ET.fromstring(mm_res.content)
            self.assertEqual(mm_xml.tag, "map")

            opml_res = self.client.get(f"/api/papers/{pid}/mindmap/export?template=logic&format=opml")
            self.assertEqual(opml_res.status_code, 200)
            opml_xml = ET.fromstring(opml_res.content)
            self.assertEqual(opml_xml.tag, "opml")

            json_res = self.client.get(f"/api/papers/{pid}/mindmap/export?template=logic&format=json")
            self.assertEqual(json_res.status_code, 200)
            self.assertIn("mindmap", json_res.json())
        finally:
            llm_router._make_client = orig_make_client


if __name__ == "__main__":
    unittest.main(verbosity=2)
