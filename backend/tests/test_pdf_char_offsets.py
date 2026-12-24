import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.services.term_matcher import match_pdf_pages, normalize_with_offsets
from app.services.pdf_parser import WordBox


class OffsetTests(unittest.TestCase):
    def test_pdf_separators(self):
        for sep in "\u2010\u2011\u00a0\u202f":
            with self.subTest(sep=sep):
                text = "self" + sep + "attention"
                norm, starts, ends = normalize_with_offsets(text)
                self.assertEqual(norm, "self-attention" if sep in "\u2010\u2011" else "self attention")
                self.assertEqual(starts, list(range(len(text))))
                self.assertEqual(ends, list(range(1, len(text) + 1)))
                box = WordBox(text, .1, .2, .8, .3, 0, 0)
                terms = [{"id": "qa", "termEn": "self-attention", "aliases": []}]
                for engine in ("legacy", "aho"):
                    hits, _ = match_pdf_pages([[box]], terms, engine=engine)
                    self.assertEqual([hit["surfaceText"] for hit in hits], [text])
                    self.assertEqual(hits[0]["bboxes"], [[.1, .2, .8, .3]])


if __name__ == "__main__":
    unittest.main()
