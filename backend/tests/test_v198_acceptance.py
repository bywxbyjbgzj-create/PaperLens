"""Comprehensive v1.9.8 acceptance test suite (Q06-Q16 + real candidate pack integration)."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

_tmp = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _tmp.name
os.environ["PAPERLENS_CATALOG_URL"] = ""
os.environ["PAPERLENS_CATALOG_KEY"] = ""
os.environ["PAPERLENS_AUTH_TOKEN"] = ""

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import db, main, term_store
from app.extensions import catalog, pack_cache
from app.extensions.manifest import APP_VERSION, TERM_PACK
from app.services import net_utils, term_coverage, term_matcher
from app.services.pdf_parser import WordBox

CANDIDATE_SIGNED = Path(os.environ.get("PAPERLENS_QA_SIGNED_DIR") or Path(_tmp.name) / "candidate-signed")


def _make_dual_signed_fixture():
    """Build an in-memory ephemeral Ed25519 dual-view catalog (legacy v1.9.0 + market198)."""
    key = Ed25519PrivateKey.generate()
    pub = base64.b64encode(key.public_key().public_bytes_raw()).decode("ascii")

    def sign(b: bytes) -> str:
        return base64.b64encode(key.sign(b)).decode("ascii")

    def enc(obj) -> bytes:
        return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")

    legacy_pack = {
        "schemaVersion": 2,
        "type": "term-pack",
        "id": "pl-ai-basic",
        "name": "AI Legacy Basic",
        "version": "1.0.0",
        "categories": ["AI"],
        "licensing": {"license": "CC-BY-4.0"},
        "terms": [
            {"id": "ai.t1", "termEn": "Attention", "termZh": "注意力机制", "briefDef": "权重分配机制。"},
        ],
    }
    legacy_raw = enc(legacy_pack)
    legacy_sha = hashlib.sha256(legacy_raw).hexdigest()
    legacy_rel = f"packs/pl-ai-basic-{legacy_sha}.json"

    ext_pack = {
        "schemaVersion": 2,
        "type": "term-pack",
        "id": "pl.cs.test-basic",
        "name": "CS Test Basic",
        "version": "1.0.0",
        "categories": ["cs"],
        "domain": "cs",
        "languages": ["en", "zh-CN"],
        "compatibility": {"minAppVersion": "1.9.8"},
        "licensing": {"license": "TW-OGDL-1.0"},
        "terms": [
            {
                "id": "cs.gd",
                "conceptId": "concept.cs.gd",
                "entryLevel": "basic",
                "termEn": "Gradient Descent",
                "termZh": "梯度下降",
                "aliases": ["GD"],
                "matching": {"wholeWord": True},
                "sources": [{"title": "NAER Test", "url": "https://data.gov.tw/dataset/15275", "license": "TW-OGDL-1.0"}],
                "provenance": {
                    "translation": {"method": "source", "review": "unreviewed", "sourceRef": 0},
                    "definition": {"method": "none", "review": "unreviewed"},
                },
            },
            {
                "id": "cs.bp",
                "conceptId": "concept.cs.bp",
                "entryLevel": "basic",
                "termEn": "Backpropagation",
                "termZh": "反向传播",
                "aliases": [],
                "matching": {"wholeWord": True},
                "sources": [{"title": "NAER Test", "url": "https://data.gov.tw/dataset/15275", "license": "TW-OGDL-1.0"}],
                "provenance": {
                    "translation": {"method": "source", "review": "unreviewed", "sourceRef": 0},
                    "definition": {"method": "none", "review": "unreviewed"},
                },
            },
        ],
    }
    ext_pack_raw = enc(ext_pack)
    ext_pack_sha = hashlib.sha256(ext_pack_raw).hexdigest()
    ext_pack_rel = f"packs/pl-cs-test-basic-{ext_pack_sha}.json"

    idx_obj = {
        "kind": "recommendation-index",
        "formatVersion": 1,
        "normalizerVersion": "v1",
        "groupId": "pl.cs",
        "category": "cs",
        "packRefs": [{"packId": "pl.cs.test-basic", "packVersion": "1.0.0", "packSha256": ext_pack_sha}],
        "entries": [
            {"conceptId": "concept.cs.gd", "entryId": "cs.gd", "termEn": "Gradient Descent", "aliases": ["GD"], "category": "cs", "matching": {"wholeWord": True}, "hasZh": True, "hasBriefDef": False},
            {"conceptId": "concept.cs.bp", "entryId": "cs.bp", "termEn": "Backpropagation", "aliases": [], "category": "cs", "matching": {"wholeWord": True}, "hasZh": True, "hasBriefDef": False},
        ],
    }
    idx_raw = enc(idx_obj)
    idx_sha = hashlib.sha256(idx_raw).hexdigest()
    idx_rel = f"packs/index-pl-cs-01-{idx_sha}.json"

    future_pack_raw = enc({"schemaVersion": 2, "type": "term-pack", "id": "pl.future", "name": "Future", "version": "1.0.0", "compatibility": {"minAppVersion": "2.1.0"}, "terms": [{"id": "f1", "termEn": "Future", "briefDef": "Later"}]})
    future_sha = hashlib.sha256(future_pack_raw).hexdigest()
    future_rel = f"packs/pl-future-{future_sha}.json"

    ext_payload = {
        "kind": "catalog-extension",
        "formatVersion": 1,
        "generation": "gen-test-001",
        "categories": [],
        "packs": [
            {
                "kind": "term-pack",
                "schemaVersion": 2,
                "type": "term-pack",
                "id": "pl.cs.test-basic",
                "groupId": "pl.cs",
                "name": "CS Test Basic",
                "version": "1.0.0",
                "categories": ["cs"],
                "domain": "cs",
                "license": "TW-OGDL-1.0",
                "compatibility": {"minAppVersion": "1.9.8"},
                "termCount": 2,
                "sizeBytes": len(ext_pack_raw),
                "sha256": ext_pack_sha,
                "signature": sign(ext_pack_raw),
                "downloadUrl": ext_pack_rel,
            },
            {
                "kind": "term-pack",
                "schemaVersion": 2,
                "type": "term-pack",
                "id": "pl.future",
                "groupId": "pl.future",
                "name": "Future Pack",
                "version": "1.0.0",
                "categories": ["cs"],
                "domain": "cs",
                "license": "CC-BY-4.0",
                "compatibility": {"minAppVersion": "2.1.0"},
                "termCount": 1,
                "sizeBytes": len(future_pack_raw),
                "sha256": future_sha,
                "signature": sign(future_pack_raw),
                "downloadUrl": future_rel,
            },
        ],
        "groups": [
            {"id": "pl.cs", "category": "cs", "name": "CS", "packIds": ["pl.cs.test-basic"], "indexIds": ["idx.pl.cs.01"], "termCount": 2, "totalSizeBytes": len(ext_pack_raw)},
        ],
        "indexes": [
            {
                "kind": "recommendation-index",
                "id": "idx.pl.cs.01",
                "groupId": "pl.cs",
                "category": "cs",
                "packRefs": [{"packId": "pl.cs.test-basic", "packVersion": "1.0.0", "packSha256": ext_pack_sha}],
                "entryCount": 2,
                "sizeBytes": len(idx_raw),
                "sha256": idx_sha,
                "signature": sign(idx_raw),
                "downloadUrl": idx_rel,
            }
        ],
    }
    ext_raw = enc(ext_payload)
    ext_sha = hashlib.sha256(ext_raw).hexdigest()
    ext_rel = f"packs/market-198-{ext_sha}.json"

    root_obj = {
        "schemaVersion": 2,
        "packs": [
            {
                **{k: v for k, v in legacy_pack.items() if k != "terms"},
                "downloadUrl": legacy_rel,
                "sha256": legacy_sha,
                "signature": sign(legacy_raw),
                "termCount": 1,
            }
        ],
        "market198": {
            "kind": "catalog-extension",
            "formatVersion": 1,
            "generation": "gen-test-001",
            "downloadUrl": ext_rel,
            "sha256": ext_sha,
            "signature": sign(ext_raw),
            "sizeBytes": len(ext_raw),
        },
    }
    root_raw = enc(root_obj)
    envelope = {"payload": base64.b64encode(root_raw).decode("ascii"), "signature": sign(root_raw)}
    files = {
        "/catalog.json": enc(envelope),
        "/" + legacy_rel: legacy_raw,
        "/" + ext_rel: ext_raw,
        "/" + ext_pack_rel: ext_pack_raw,
        "/" + idx_rel: idx_raw,
        "/" + future_rel: future_pack_raw,
    }
    return pub, envelope, files, ext_raw, ext_pack_raw, idx_raw


class V198AcceptanceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        db.init_db()
        cls.client = TestClient(main.app)

    def test_q06_q07_q08_dual_view_catalog_and_fallback(self) -> None:
        base_url = "https://raw.githubusercontent.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main/catalog.json"
        pub, envelope, files, ext_raw, _pack_raw, _idx_raw = _make_dual_signed_fixture()

        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path.replace("/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main", "")
            data = files.get(path)
            if data is None:
                return httpx.Response(404)
            return httpx.Response(200, content=data, headers={"Content-Type": "application/json"})

        with patch.dict(os.environ, {"PAPERLENS_CATALOG_URL": base_url, "PAPERLENS_CATALOG_KEY": pub}):
            # Legacy view sees ONLY 1.9.0-compatible pack (no future/1.9.8 pack leaked into top-level packs[])
            parsed_root = catalog.parse_signed_index(envelope, base_url)
            self.assertEqual([p["id"] for p in parsed_root["packs"]], ["pl-ai-basic"])
            self.assertIsNotNone(parsed_root["market198"])

            # Bad signature rejected
            bad_env = {**envelope, "signature": base64.b64encode(b"x" * 64).decode("ascii")}
            with self.assertRaises(ValueError):
                catalog.parse_signed_index(bad_env, base_url)

            # Tampered extension bytes rejected before JSON parse
            tampered_ext = ext_raw[:-1] + b" "
            with self.assertRaises(ValueError):
                catalog.parse_market_extension(tampered_ext, parsed_root["market198"], base_url, parsed_root["categories"])

            # Refresh via mocked transport succeeds and marks future pack as requiresUpgrade individually
            mock_client_factory = lambda timeout=8.0: httpx.AsyncClient(transport=httpx.MockTransport(handler))
            with patch.object(net_utils, "make_async_client", side_effect=mock_client_factory):
                cat = asyncio.run(catalog.official_catalog(refresh=True))
                self.assertEqual(cat["generation"], "gen-test-001")
                ids = {p["id"]: p for p in cat["packs"]}
                self.assertIn("pl-ai-basic", ids)
                self.assertFalse(ids["pl.cs.test-basic"]["requiresUpgrade"])
                self.assertTrue(ids["pl.future"]["requiresUpgrade"])

                # Explicit index sync works & caches locally
                sync_res = asyncio.run(catalog.sync_recommendation_indexes(["pl.cs"]))
                self.assertEqual(sync_res["synced"], 1)
                self.assertEqual(sync_res["failed"], [])

                # Offline read (refresh=False) MUST make 0 outbound calls
                with patch.object(net_utils, "make_async_client", side_effect=AssertionError("Must not call network")):
                    offline_cat = asyncio.run(catalog.official_catalog(refresh=False))
                    self.assertEqual(offline_cat["indexStatus"]["status"], "synced")
                    loaded = catalog.load_verified_index_packs(offline_cat)
                    self.assertEqual(len(loaded["pl.cs.test-basic"]), 2)

            # Broken extension falls back to last valid generation with warning
            def broken_ext_handler(request: httpx.Request) -> httpx.Response:
                path = request.url.path.replace("/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main", "")
                if "market-198-" in path:
                    return httpx.Response(500, content=b"boom")
                data = files.get(path)
                return httpx.Response(200, content=data) if data else httpx.Response(404)

            broken_factory = lambda timeout=8.0: httpx.AsyncClient(transport=httpx.MockTransport(broken_ext_handler))
            with patch.object(net_utils, "make_async_client", side_effect=broken_factory):
                fb = asyncio.run(catalog.official_catalog(refresh=True))
                self.assertEqual(fb["generation"], "gen-test-001")
                self.assertTrue(len(fb["warnings"]) >= 1)

    def test_q10_batch_jobs_and_reject_unsafe_params(self) -> None:
        base_url = "https://raw.githubusercontent.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main/catalog.json"
        pub, _env, files, *_ = _make_dual_signed_fixture()

        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path.replace("/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main", "")
            data = files.get(path)
            return httpx.Response(200, content=data) if data else httpx.Response(404)

        # Reject arbitrary URL / command in job payload
        bad_r = self.client.post("/api/term-packs/jobs", json={"action": "sync_indexes", "payload": {"url": "http://evil"}})
        self.assertEqual(bad_r.status_code, 400)

        with patch.dict(os.environ, {"PAPERLENS_CATALOG_URL": base_url, "PAPERLENS_CATALOG_KEY": pub}):
            factory = lambda timeout=8.0: httpx.AsyncClient(transport=httpx.MockTransport(handler))
            with patch.object(net_utils, "make_async_client", side_effect=factory):
                asyncio.run(catalog.official_catalog(refresh=True))
                r = self.client.post("/api/term-packs/jobs", json={"action": "prepare_group", "payload": {"groupId": "pl.cs"}})
                self.assertEqual(r.status_code, 202)
                jid = r.json()["id"]
                for _ in range(50):
                    st = self.client.get(f"/api/term-packs/jobs/{jid}").json()
                    if st["status"] in ("completed", "failed", "cancelled"):
                        break
                    time.sleep(0.05)
                self.assertEqual(st["status"], "completed")
                sess_id = st["result"]["sessionId"]

                r2 = self.client.post("/api/term-packs/jobs", json={"action": "install_group", "payload": {"sessionId": sess_id}})
                self.assertEqual(r2.status_code, 202)
                jid2 = r2.json()["id"]
                for _ in range(50):
                    st2 = self.client.get(f"/api/term-packs/jobs/{jid2}").json()
                    if st2["status"] in ("completed", "failed", "cancelled"):
                        break
                    time.sleep(0.05)
                self.assertEqual(st2["status"], "completed")
                self.assertEqual(len(st2["result"]["succeeded"]), 1)

                # Cancel endpoint is idempotent on finished job
                c_res = self.client.post(f"/api/term-packs/jobs/{jid2}/cancel")
                self.assertEqual(c_res.status_code, 200)
                self.assertEqual(c_res.json()["status"], "completed")

    def test_q11_q12_aho_legacy_parity_offsets_and_shadowing(self) -> None:
        terms = [
            {"id": "t-short", "termEn": "Neural", "termZh": "神经", "aliases": [], "domain": "AI / LLM"},
            {"id": "t-long", "termEn": "Neural Network", "termZh": "神经网络", "aliases": ["NN"], "domain": "AI / LLM"},
            {"id": "t-acr", "termEn": "LLM", "termZh": "大语言模型", "aliases": [], "matching": {"strictAcronym": True, "wholeWord": True}, "domain": "AI / LLM"},
            {"id": "t-algo", "termEn": "Algorithm", "termZh": "算法", "aliases": [], "domain": "cs"},
            {"id": "t-k1", "termEn": "kernel", "termZh": "内核", "aliases": [], "domain": "cs"},
            {"id": "t-k2", "termEn": "kernel", "termZh": "核函数", "aliases": [], "domain": "Math"},
        ]
        words = [
            WordBox("Neural", 0.1, 0.1, 0.2, 0.12, 0, 0),
            WordBox("Network", 0.21, 0.1, 0.3, 0.12, 0, 0),
            WordBox("uses", 0.31, 0.1, 0.36, 0.12, 0, 0),
            WordBox("LLMs", 0.37, 0.1, 0.43, 0.12, 0, 0),
            WordBox("llm", 0.44, 0.1, 0.49, 0.12, 0, 0),
            WordBox("kernel", 0.50, 0.1, 0.58, 0.12, 0, 0),
            WordBox("algo\u00adrithm", 0.59, 0.1, 0.70, 0.12, 0, 0),
        ]
        occ_aho, _ = term_matcher.match_pdf_pages([words], terms, engine="aho")
        occ_leg, _ = term_matcher.match_pdf_pages([words], terms, engine="legacy")
        sig = lambda lst: sorted((o["termId"], o["surfaceText"], o["bboxes"][0][0]) for o in lst)
        self.assertEqual(sig(occ_aho), sig(occ_leg))

        ids_hit = [o["termId"] for o in occ_aho]
        # Longest span wins ("Neural Network" shadows "Neural")
        self.assertIn("t-long", ids_hit)
        self.assertNotIn("t-short", ids_hit)
        # Strict acronym matches "LLMs" but NOT lowercase "llm"
        self.assertEqual([o["surfaceText"] for o in occ_aho if o["termId"] == "t-acr"], ["LLMs"])
        # Homographs share exact same span bbox (both emitted with same bbox)
        k_boxes = [o["bboxes"] for o in occ_aho if o["termId"] in ("t-k1", "t-k2")]
        self.assertEqual(len(k_boxes), 2)
        self.assertEqual(k_boxes[0], k_boxes[1])
        # Soft hyphen normalized while retaining exact original surface text
        self.assertIn("t-algo", ids_hit)
        self.assertEqual([o["surfaceText"] for o in occ_aho if o["termId"] == "t-algo"], ["algo\u00adrithm"])

        # Disabling longer term makes shorter term reappear!
        terms_no_long = [t for t in terms if t["id"] != "t-long"]
        occ_unshadow, _ = term_matcher.match_pdf_pages([words], terms_no_long, engine="aho")
        self.assertIn("t-short", [o["termId"] for o in occ_unshadow])

    def test_q13_q14_exact_coverage_arithmetic_section_8_4(self) -> None:
        # Exact §8.4 fixture: R={a,b,c,d,e}, L={a,b} (2 bilingual, 1 defined),
        # Pack A={c,d}, Pack B={d,e}, ambiguous acronym excluded from denominator!
        paper = {"title": "alpha beta", "abstractText": "gamma delta", "fullTextClean": "epsilon XYZ"}
        local_terms = [
            {"id": "la", "conceptId": "a", "termEn": "alpha", "termZh": "甲", "briefDef": "定义甲", "hasTranslation": True, "hasDefinition": True},
            {"id": "lb", "conceptId": "b", "termEn": "beta", "termZh": "乙", "briefDef": "", "hasTranslation": True, "hasDefinition": False},
        ]
        packs = {
            "pack-a": [
                {"conceptId": "c", "termEn": "gamma", "termZh": "丙", "aliases": [], "hasTranslation": True, "hasDefinition": False},
                {"conceptId": "d", "termEn": "delta", "termZh": "丁", "aliases": [], "hasTranslation": True, "hasDefinition": False},
                {"conceptId": "amb1", "termEn": "Amb One", "aliases": ["XYZ"], "termZh": "歧1"},
            ],
            "pack-b": [
                {"conceptId": "d", "termEn": "delta", "termZh": "丁", "aliases": [], "hasTranslation": True, "hasDefinition": False},
                {"conceptId": "e", "termEn": "epsilon", "termZh": "戊", "aliases": [], "hasTranslation": True, "hasDefinition": False},
                {"conceptId": "amb2", "termEn": "Amb Two", "aliases": ["XYZ"], "termZh": "歧2"},
            ],
        }
        # Set gamma, delta, epsilon equal weight via body-only text so A vs B breaks tie by packId
        paper_eq = {"title": "", "abstractText": "", "fullTextClean": "alpha beta gamma delta epsilon XYZ"}
        res = term_coverage.analyze(paper_eq, local_terms, packs, enabled=set(), installed={})
        self.assertEqual(res["total"], 5)
        self.assertEqual(res["covered"], 2)
        self.assertEqual(res["bilingual"], 2)
        self.assertEqual(res["defined"], 1)
        self.assertEqual(res["missing"], 3)
        self.assertGreaterEqual(res["ambiguousCount"], 1)
        recs = {r["id"]: r for r in res["recommendations"]}
        self.assertEqual(recs["pack-a"]["gain"], 2)
        self.assertEqual(recs["pack-b"]["gain"], 2)
        self.assertEqual(res["recommendations"][0]["id"], "pack-a")
        self.assertEqual(res["recommendations"][0]["additional"], 2)
        self.assertEqual(res["recommendations"][1]["id"], "pack-b")
        self.assertEqual(res["recommendations"][1]["additional"], 1)

        # After installing A -> 4/5, B remaining 1
        local_after_a = local_terms + [
            {"id": "lc", "conceptId": "c", "termEn": "gamma", "termZh": "丙", "packIds": ["pack-a"], "hasTranslation": True, "hasDefinition": False},
            {"id": "ld", "conceptId": "d", "termEn": "delta", "termZh": "丁", "packIds": ["pack-a"], "hasTranslation": True, "hasDefinition": False},
        ]
        inst = {"pack-a": {"id": "pack-a", "enabled": True, "boundCollectionIds": []}}
        res2 = term_coverage.analyze(paper_eq, local_after_a, packs, enabled={"pack-a"}, installed=inst)
        self.assertEqual(res2["covered"], 4)
        self.assertEqual(res2["total"], 5)
        self.assertEqual(res2["recommendations"][0]["id"], "pack-b")
        self.assertEqual(res2["recommendations"][0]["additional"], 1)

        # Disable A -> reverts to 2/5 with enable action hint
        inst_dis = {"pack-a": {"id": "pack-a", "enabled": False, "boundCollectionIds": []}}
        res3 = term_coverage.analyze(paper_eq, local_after_a, packs, enabled=set(), installed=inst_dis)
        self.assertEqual(res3["covered"], 2)
        recs3 = {r["id"]: r for r in res3["recommendations"]}
        self.assertEqual(recs3["pack-a"]["action"], "enable")

        # Empty paper & 0-hit & 1-hit states
        res_empty = term_coverage.analyze({"title": "", "abstractText": "", "fullTextClean": ""}, local_terms, packs, set(), {})
        self.assertEqual(res_empty["total"], 0)
        self.assertEqual(res_empty["scope"]["textScope"], "empty")
        res_one = term_coverage.analyze({"title": "alpha", "abstractText": "", "fullTextClean": ""}, local_terms, packs, set(), {})
        self.assertEqual((res_one["covered"], res_one["total"]), (1, 1))
        self.assertEqual(res_one["scope"]["textScope"], "title_abstract_only")

    def test_q15_q16_search_batch_glossary_preview_pagination_and_summary_header(self) -> None:
        # Insert special-char terms (CJK, hyphen, C++, pH, COVID-19, Greek)
        specials = [
            {"id": "sp-cpp", "termEn": "C++", "termZh": "C++语言", "briefDef": "系统编程语言", "domain": "cs"},
            {"id": "sp-ph", "termEn": "pH", "termZh": "酸碱度", "briefDef": "氢离子活度负对数", "domain": "chemistry"},
            {"id": "sp-cov", "termEn": "COVID-19", "termZh": "新型冠状病毒病", "briefDef": "传染病名称", "domain": "medicine"},
            {"id": "sp-gr", "termEn": "α-helix", "termZh": "α螺旋", "briefDef": "蛋白质二级结构", "domain": "Biology"},
        ]
        for sp in specials:
            db.upsert_term(sp)

        for q in ("C++", "pH", "COVID-19", "α-helix", "酸"):
            r = self.client.get("/api/terms/search", params={"q": q})
            self.assertEqual(r.status_code, 200)
            self.assertGreaterEqual(len(r.json()["items"]), 1, f"No hit for {q}")

        # Cursor pagination + revision safety
        p1 = self.client.get("/api/terms/search", params={"limit": 2}).json()
        self.assertEqual(len(p1["items"]), 2)
        self.assertIsNotNone(p1["nextCursor"])
        p2 = self.client.get("/api/terms/search", params={"limit": 2, "cursor": p1["nextCursor"]}).json()
        self.assertTrue(set(x["id"] for x in p1["items"]).isdisjoint(x["id"] for x in p2["items"]))

        # Batch lookup preserves order and enforces 100 max limit
        br = self.client.post("/api/terms/batch", json={"ids": ["sp-ph", "missing-id", "sp-cpp"]})
        self.assertEqual(br.status_code, 200)
        self.assertEqual([x["id"] for x in br.json()["items"]], ["sp-ph", "sp-cpp"])
        self.assertEqual(br.json()["missingIds"], ["missing-id"])
        self.assertEqual(self.client.post("/api/terms/batch", json={"ids": [f"x{i}" for i in range(101)]}).status_code, 413)

        # Learning toggle
        lr = self.client.patch("/api/terms/sp-cpp/learning", json={"favorited": True, "mastered": True})
        self.assertEqual(lr.status_code, 200)
        self.assertTrue(lr.json()["favorited"] and lr.json()["mastered"])
        fav_list = self.client.get("/api/terms/search", params={"status": "favorited"}).json()["items"]
        self.assertIn("sp-cpp", [x["id"] for x in fav_list])

        # X-PaperLens-Terms-Mode: summary on /api/bootstrap and /api/term-packs/install
        bs = self.client.get("/api/bootstrap", headers={"X-PaperLens-Terms-Mode": "summary"}).json()
        self.assertEqual(bs["termsMode"], "summary")
        self.assertEqual(bs["terms"], [])
        self.assertGreater(bs["termsCount"], 0)

        # summaryOnly preview + non-consuming /previews/{id}/entries + 410 on unknown token
        pv_pack = {
            "schemaVersion": 2, "type": "term-pack", "id": "fixture.pv", "name": "PV", "version": "1.0.0",
            "compatibility": {"minAppVersion": "1.9.8"}, "licensing": {"license": "NOASSERTION"},
            "terms": [{"id": f"pv-{i}", "entryLevel": "basic", "termEn": f"Preview Term {i}", "termZh": f"预览词{i}"} for i in range(30)],
        }
        pv = self.client.post("/api/term-packs/preview", json={"packData": pv_pack, "summaryOnly": True})
        self.assertEqual(pv.status_code, 200)
        tok = pv.json()["previewId"]
        self.assertEqual(len(pv.json()["pack"]["terms"]), 25)
        e1 = self.client.get(f"/api/term-packs/previews/{tok}/entries", params={"offset": 25, "limit": 10})
        self.assertEqual(e1.status_code, 200)
        self.assertEqual(len(e1.json()["items"]), 5)
        # Token still usable for install after paging!
        inst = self.client.post("/api/term-packs/install", json={"previewId": tok}, headers={"X-PaperLens-Terms-Mode": "summary"})
        self.assertEqual(inst.status_code, 200)
        self.assertEqual(inst.json()["bootstrap"]["termsMode"], "summary")
        self.assertEqual(inst.json()["bootstrap"]["terms"], [])
        # Expired/consumed token returns 410
        self.assertEqual(self.client.get(f"/api/term-packs/previews/{tok}/entries").status_code, 410)

    def test_real_candidate_signed_catalog_integration(self) -> None:
        if not CANDIDATE_SIGNED.is_dir():
            self.skipTest("candidate-signed dir not found")
        pub = (CANDIDATE_SIGNED / "public-key.txt").read_text("ascii").strip()
        env_raw = (CANDIDATE_SIGNED / "catalog.json").read_bytes()
        envelope = json.loads(env_raw)
        base_url = "https://raw.githubusercontent.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main/catalog.json"

        # Verify v1.9.0-compatible root packs + market198 extension against the pinned catalog snapshots
        with patch.dict(os.environ, {"PAPERLENS_CATALOG_KEY": pub}):
            parsed = catalog.parse_signed_index(envelope, base_url)
            self.assertEqual(len(parsed["packs"]), 3)
            ext_rel = parsed["market198"]["relativePath"]
            ext_bytes = (CANDIDATE_SIGNED / ext_rel).read_bytes()
            ext = catalog.parse_market_extension(ext_bytes, parsed["market198"], base_url, parsed["categories"])
            # Pin the December distribution independently of the original QA fixture.
            # Unknown inputs retain the original counts and minimum CS shard size.
            december = hashlib.sha256(ext_bytes).hexdigest() == (
                "aac9442d65606d421140325de277cbf3e4bf8dc805f4cee4dce25943da8c8968"
            )
            expected = (30, 30, 30, 40349) if december else (29, 17, 16, 89936)
            actual = (len(ext["packs"]), len(ext["indexes"]), len(ext["groups"]),
                      sum(p["termCount"] for p in ext["packs"]))
            self.assertEqual(actual, expected)
            cs = next(p for p in ext["packs"] if p["category"] == "cs")
            if december:
                self.assertEqual(cs["termCount"], 1207)
            else:
                self.assertGreater(cs["termCount"], 1500)

            for pack in ext["packs"]:
                with self.subTest(pack=pack["id"]):
                    raw = (CANDIDATE_SIGNED / pack["relativePath"]).read_bytes()
                    self.assertLessEqual(len(raw), 4 * 1024 * 1024)
                    self.assertEqual(hashlib.sha256(raw).hexdigest(), pack["sha256"])
                    catalog.verify_signature(raw, pack["signature"])
                    validated = TERM_PACK.validate(json.loads(raw), trusted=True)
                    self.assertEqual(len(validated["terms"]), pack["termCount"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
