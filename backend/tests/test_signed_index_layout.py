"""Signed single-pack recommendation indexes, including the online v1 layout."""
import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

_tmp = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _tmp.name
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.extensions import catalog


class IndexTests(unittest.TestCase):
    def setUp(self):
        key = Ed25519PrivateKey.generate()
        pub = base64.b64encode(key.public_key().public_bytes_raw()).decode()
        env = patch.dict(os.environ, PAPERLENS_CATALOG_KEY=pub)
        env.start()
        self.addCleanup(env.stop)
        ref = dict(packId="qa.cs", packVersion="1.0", packSha256="a" * 64)
        obj = dict(kind="recommendation-index", formatVersion=1, category="cs",
                   entries=[dict(entryId="one", termEn="test phrase", hasDef=True)], **ref)
        self.raw = json.dumps(obj).encode()
        self.idx = dict(packRefs=[ref], generation="g", groupId="qa", category="cs", entryCount=1,
                        sizeBytes=len(self.raw), sha256=hashlib.sha256(self.raw).hexdigest(),
                        signature=base64.b64encode(key.sign(self.raw)).decode())
        self.pack = dict(id="qa.cs", version="1.0", sha256="a" * 64, groupId="qa", categories=["cs"])

    def load(self):
        with patch.object(catalog.pack_cache, "read_index", return_value=self.raw):
            return catalog.load_verified_index_packs(dict(
                generation="g", indexes=[self.idx], packs=[self.pack]))

    def test_flat_signed_identity(self):
        self.assertTrue(self.load()["qa.cs"][0]["hasDefinition"])

    def test_wrong_metadata(self):
        for field, value in (("entryCount", 3), ("category", "other"), ("generation", "old"),
                             ("signature", "bad"), ("sha256", "b" * 64), ("packRefs", [])):
            with self.subTest(field=field), patch.dict(self.idx, {field: value}):
                self.assertEqual(self.load(), {})
        for field in ("version", "sha256", "groupId"):
            with self.subTest(field=field), patch.dict(self.pack, {field: "wrong"}):
                self.assertEqual(self.load(), {})


if __name__ == "__main__":
    unittest.main(verbosity=2)
