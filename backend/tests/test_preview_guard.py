"""Regression tests for stale previews and batch retry bookkeeping."""
import json
import unittest
from unittest.mock import patch

from test_v198_contract import FIXTURE_PACK
from fastapi.testclient import TestClient
from app import db, main, term_store
from app.services import term_job_service as jobs
from app.extensions.manifest import TERM_PACK


class PreviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.client = TestClient(main.app)

    def change(self):
        db.update_term_by_id(db.list_terms()[0]["id"], {"termZh": "编辑后"})

    def test_stale_preview(self):
        res = self.client.post("/api/term-packs/preview", json={"packData": FIXTURE_PACK})
        self.change()
        result = self.client.post("/api/term-packs/install", json={
            "previewId": res.json()["previewId"], "conflictMode": "overwrite_all"})
        self.assertEqual(result.status_code, 409)
        self.assertIsNone(db.get_term_pack(FIXTURE_PACK["id"]))

    def batch(self, name, stale=False, missing=False):
        pack = TERM_PACK.validate(dict(FIXTURE_PACK, id=name), trusted=True)
        with db.get_conn() as conn:
            revision = term_store.get_catalog_state_in_conn(conn)["termsRevision"]
        item = {"packId": name, "version": "1.0.0", "sha256": "a" * 64}
        session = {"entries": [item], "termsRevision": revision, "expiresAt": float("inf")}
        if stale:
            self.change()
        payload = {"sessionId": name, "conflictMode": "coexist"}
        with patch.dict(jobs._batch_sessions, {name: session}), patch.object(
                jobs.pack_cache, "read_staged", return_value=None if missing else json.dumps(pack)
        ) as staged, patch.object(term_store, "update_job") as progress:
            result = jobs._exec_install_group("job", payload)
            if stale:
                self.assertFalse(result["succeeded"])
                self.assertEqual(len(result["failed"]), 1)
                self.assertIsNone(db.get_term_pack(name))
                return
            if missing:
                self.assertEqual(progress.call_args.kwargs["failed"], 1)
                staged.return_value = json.dumps(pack)
                result = jobs._exec_install_group("retry", dict(payload, onlyPackIds=[name]))
            self.assertEqual(len(result["succeeded"]), 1)
            again = jobs._exec_install_group("again", payload)
            self.assertFalse(again["succeeded"])

    def test_batch_stale(self):
        self.batch("qa.stale", stale=True)

    def test_batch_retry(self):
        self.batch("qa.retry", missing=True)

    def test_batch_replay(self):
        self.batch("qa.replay")


if __name__ == "__main__":
    unittest.main(verbosity=2)
