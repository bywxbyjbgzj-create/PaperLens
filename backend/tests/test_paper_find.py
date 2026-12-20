"""Offline Ctrl+F integration checks with a generated, rotated PDF."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pymupdf as fitz
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
data = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = data.name
from app import main


class PaperFindTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pdf = Path(data.name) / "search.pdf"
        with fitz.open() as doc:
            for rotation in (0, 90, 180, 270):
                page = doc.new_page(width=600, height=800)
                for row in range(20):
                    page.insert_text((35, 30 + row * 30), "Lens test " * 8, fontsize=10)
                page.set_rotation(rotation)
            doc.save(cls.pdf)

    def setUp(self):
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        for name, value in (("db.get_paper_internal", {"id": "sample"}), ("_resolve_local_pdf_path", self.pdf)):
            mock = patch("app.main." + name, return_value=value)
            mock.start()
            self.addCleanup(mock.stop)

    def search(self, q="lens", **params):
        return self.client.get("/api/papers/sample/find", params={"q": q, **params})

    def test_resume_and_rotated_highlights(self):
        hits = []
        params = {}
        for size in (150, 150, 150, 150, 40):
            result = self.search(snippets=False, **params).json()
            self.assertEqual(len(result["hits"]), size)
            hits.extend(result["hits"])
            cursor = result["nextCursor"]
            if cursor:
                params = {"startPage": cursor["page"], "offset": cursor["offset"]}
        self.assertIsNone(cursor)
        self.assertEqual(len({hit["id"] for hit in hits}), 640)
        self.assertTrue(all(hit["snippet"] == "" for hit in hits))
        with fitz.open(self.pdf) as doc:
            for i, page in enumerate(doc):
                for j, raw in enumerate(page.search_for("Lens")):
                    hit = hits[i * 160 + j]
                    self.assertEqual(hit["pageNum"], i + 1)
                    x0, y0, x1, y1 = hit["rect"]
                    center = fitz.Point((x0 + x1) * page.rect.width / 2,
                                        (y0 + y1) * page.rect.height / 2)
                    self.assertIn(center * page.derotation_matrix, raw)

    def test_boundaries(self):
        result = self.search(maxHits=160).json()
        self.assertTrue(all("Lens" in hit["snippet"] for hit in result["hits"]))
        self.assertEqual(result["nextCursor"], {"page": 2, "offset": 0})
        self.assertEqual(len(self.search(maxHits=999).json()["hits"]), 300)
        self.assertIsNone(self.search(startPage=4, maxHits=160).json()["nextCursor"])
        for q in ("  ", "absent"):
            self.assertEqual(self.search(q).json(), {"query": q, "hits": [], "nextCursor": None})
        self.assertEqual(self.search(offset=-1).status_code, 422)
        self.assertEqual(self.search(startPage=0).status_code, 422)
        with patch("app.main._resolve_local_pdf_path", return_value=None):
            self.assertEqual(self.search().status_code, 404)


if __name__ == "__main__":
    unittest.main()
