"""学习笔记（推荐/解释/翻译）增强的离线验证脚本。

运行：在 backend 目录下 `python tests/test_learning_notes.py`
说明：通过 PAPERLENS_DATA_DIR 指向临时目录，不会触碰真实数据库；模型调用均为本地假客户端。
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import types
import unittest

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)
import atexit
import shutil

_CUSTOM_DATA_DIR = os.environ.get("PAPERLENS_TEST_DATA_DIR")
if _CUSTOM_DATA_DIR:
    _TEST_DATA_DIR = _CUSTOM_DATA_DIR
else:
    _TEMP_DATA_OBJ = tempfile.TemporaryDirectory(prefix="paperlens_learning_notes_")
    _TEST_DATA_DIR = _TEMP_DATA_OBJ.name
    atexit.register(lambda: shutil.rmtree(_TEST_DATA_DIR, ignore_errors=True))
os.environ["PAPERLENS_DATA_DIR"] = _TEST_DATA_DIR
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"

# 每次运行从干净的隔离库开始（仅清理隔离目录内的库文件）。
if os.path.abspath(_TEST_DATA_DIR) != os.path.abspath(os.path.join(BACKEND_DIR, "data")):
    for _name in ("paperlens.db", "paperlens.db-wal", "paperlens.db-shm"):
        _p = os.path.join(_TEST_DATA_DIR, _name)
        if os.path.exists(_p):
            os.remove(_p)

from app import db, main  # noqa: E402
from app.services import llm_router, zotero_service  # noqa: E402

PAPER_ID = "p-test-notes"
PAPER_TEXT = (
    "The Transformer uses scaled dot-product attention as its core mechanism. "
    "注意力机制是 Transformer 的核心。Each attention head projects queries, keys and values. "
    "Scaled dot-product attention computes softmax(QK^T / sqrt(d_k)) V."
)


class _FakeStream:
    def __init__(self, texts, finish_reason=None, error_after=None):
        self._texts = list(texts)
        self._i = 0
        self._finish_reason = finish_reason
        self._error_after = error_after

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._error_after is not None and self._i >= self._error_after:
            raise RuntimeError("upstream stream broken")
        if self._i >= len(self._texts):
            raise StopAsyncIteration
        t = self._texts[self._i]
        self._i += 1
        fr = self._finish_reason if self._i == len(self._texts) else None
        return types.SimpleNamespace(
            choices=[types.SimpleNamespace(delta=types.SimpleNamespace(content=t), finish_reason=fr)]
        )


class _FakeCompletions:
    def __init__(self, state):
        self.state = state

    async def create(self, **kwargs):
        self.state["calls"].append(kwargs)
        if self.state.get("raise_first") and not self.state.get("raised"):
            self.state["raised"] = True
            if self.state.get("raise_with_image") and any(
                isinstance(m.get("content"), list) and "image_url" in json.dumps(m.get("content"), default=str)
                for m in kwargs.get("messages", [])
            ):
                raise self.state["raise_first"]
        if kwargs.get("stream"):
            return _FakeStream(
                self.state["chunks"],
                finish_reason=self.state.get("finish_reason"),
                error_after=self.state.get("error_after"),
            )
        return types.SimpleNamespace(
            choices=[
                types.SimpleNamespace(
                    message=types.SimpleNamespace(content=self.state["final"])
                )
            ]
        )


def _install_fake_model(
    testcase,
    *,
    chunks=None,
    final="",
    raise_first=None,
    raise_with_image=False,
    finish_reason=None,
    error_after=None,
    model_name="fake-model",
):
    state = {
        "calls": [],
        "chunks": chunks or ["好", "的", "回答"],
        "final": final,
        "raise_first": raise_first,
        "raise_with_image": raise_with_image,
        "finish_reason": finish_reason,
        "error_after": error_after,
        "model_name": model_name,
    }
    fake_client = types.SimpleNamespace(
        chat=types.SimpleNamespace(completions=_FakeCompletions(state))
    )
    route = {"modelName": model_name, "temperature": 0.2, "providerId": "fake-provider"}
    provider = {"id": "fake-provider", "name": "Fake Local", "type": "local", "baseUrl": "http://127.0.0.1:1/v1"}
    orig_route, orig_client = llm_router._resolve_route, llm_router._make_client
    llm_router._resolve_route = lambda task_key: (route, provider, False)
    llm_router._make_client = lambda p: fake_client

    def restore():
        llm_router._resolve_route, llm_router._make_client = orig_route, orig_client

    testcase.addCleanup(restore)
    return state


def _sse_events(resp):
    out = []
    for line in resp.text.splitlines():
        if line.startswith("data:"):
            try:
                out.append(json.loads(line[5:].strip()))
            except ValueError:
                pass
    return out


def _create_test_paper():
    try:
        db.create_paper_record(
            paper_id=PAPER_ID,
            title="Attention Is All You Need",
            short_title="Attention",
            authors=["Vaswani"],
            year=2017,
            venue="NeurIPS",
            arxiv_id=None,
            doi=None,
            bibtex="",
            tags=[],
            page_count=1,
            file_path="",
            local_file_name="",
            file_hash="hash-notes-1",
            full_text_clean=PAPER_TEXT,
            sections=[],
            key_term_ids=[],
            abstract_text="We propose the Transformer, based solely on attention mechanisms.",
            terms_indexed=True,
        )
    except Exception:
        pass
    assert db.get_paper(PAPER_ID) is not None


class LearningNotesApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        _create_test_paper()
        from fastapi.testclient import TestClient

        cls.client = TestClient(main.app)
        cls._orig_ensure = main._ensure_paper_indexed
        main._ensure_paper_indexed = lambda pid: (db.get_paper(pid), False)

    @classmethod
    def tearDownClass(cls):
        main._ensure_paper_indexed = cls._orig_ensure

    # ---- term / translation notes CRUD ----
    def test_term_note_crud_conflict_history_restore(self):
        c = self.client
        payload = {
            "kind": "term",
            "sourceKey": "term:attention-note-test",
            "sourceLabel": "Attention",
            "anchor": {"termEn": "Attention", "quote": "scaled dot-product attention"},
            "content": "注意力机制让模型对序列中不同位置分配不同权重。",
            "modelUsed": "fake-model",
        }
        r = c.post(f"/api/papers/{PAPER_ID}/notes", json=payload)
        self.assertEqual(r.status_code, 200, r.text)
        note = r.json()
        nid = note["id"]
        self.assertEqual(note["kind"], "term")
        self.assertTrue(note["sourceKey"].startswith("term:"))
        self.assertEqual(note["anchor"]["quote"], "scaled dot-product attention")

        # 同一 sourceKey 重复创建：409 返回现有笔记，不静默覆盖
        r2 = c.post(f"/api/papers/{PAPER_ID}/notes", json=payload)
        self.assertEqual(r2.status_code, 409, r2.text)
        body = r2.json()
        self.assertEqual(body["code"], "note_conflict")
        self.assertEqual(body["existing"]["id"], nid)
        self.assertEqual(body["existing"]["content"], payload["content"])

        # force=True 覆盖：保留 id，历史版本 +1
        r3 = c.post(
            f"/api/papers/{PAPER_ID}/notes",
            json={**payload, "content": "更新后的术语解释。", "force": True},
        )
        self.assertEqual(r3.status_code, 200, r3.text)
        self.assertEqual(r3.json()["id"], nid)
        revs = c.get(f"/api/papers/{PAPER_ID}/notes/revisions", params={"noteId": nid}).json()
        self.assertEqual(len(revs), 1)
        self.assertEqual(revs[0]["snapshot"]["content"], payload["content"])

        # 过期 expectedUpdatedAt 更新：409
        r4 = c.patch(
            f"/api/papers/{PAPER_ID}/notes/{nid}",
            json={"content": "不应写入", "expectedUpdatedAt": "2000-01-01T00:00:00.000+00:00"},
        )
        self.assertEqual(r4.status_code, 409, r4.text)
        self.assertEqual(r4.json()["code"], "note_conflict")

        # 正常更新
        cur_updated = r3.json()["updatedAt"]
        r5 = c.patch(
            f"/api/papers/{PAPER_ID}/notes/{nid}",
            json={"content": "第二次修订内容。", "expectedUpdatedAt": cur_updated},
        )
        self.assertEqual(r5.status_code, 200, r5.text)
        self.assertEqual(r5.json()["content"], "第二次修订内容。")
        self.assertNotEqual(r5.json()["updatedAt"], cur_updated)
        got = c.get(f"/api/papers/{PAPER_ID}/notes/{nid}").json()
        self.assertEqual(len(got["history"]), 2)

        # 删除：进回收站（墓碑）
        r6 = c.delete(f"/api/papers/{PAPER_ID}/notes/{nid}")
        self.assertEqual(r6.status_code, 200)
        self.assertEqual(c.get(f"/api/papers/{PAPER_ID}/notes/{nid}").status_code, 404)
        names = [n["id"] for n in c.get(f"/api/papers/{PAPER_ID}/notes").json()["notes"]]
        self.assertNotIn(nid, names)
        tombs = c.get(f"/api/papers/{PAPER_ID}/notes/tombstones").json()
        self.assertTrue(any(t["noteId"] == nid and "content" in t["snapshot"] for t in tombs))

        # 恢复
        r7 = c.post(f"/api/papers/{PAPER_ID}/notes/{nid}/restore")
        self.assertEqual(r7.status_code, 200, r7.text)
        self.assertEqual(r7.json()["content"], "第二次修订内容。")
        self.assertEqual(c.post(f"/api/papers/{PAPER_ID}/notes/{nid}/restore").status_code, 404)

    # ---- formula notes ----
    def test_formula_conflict_force_and_restore(self):
        c = self.client
        payload = {
            "sourceKey": "formula:quote-1:alternating:0",
            "pageNum": 1,
            "imageDataUrl": "data:image/png;base64,AAAA",
            "latex": "\\mathrm{Attention}(Q,K,V)=\\mathrm{softmax}(QK^T/\\sqrt{d_k})V",
            "explanation": "缩放点积注意力。",
            "modelUsed": "fake-model",
            "anchor": {"quote": "softmax(QK^T / sqrt(d_k)) V"},
            "symbols": [{"symbol": "Q", "meaning": "查询矩阵"}],
        }
        r = c.post(f"/api/papers/{PAPER_ID}/formulas", json=payload)
        self.assertEqual(r.status_code, 200, r.text)
        note = r.json()
        self.assertEqual(note["sourceKey"], payload["sourceKey"])
        self.assertEqual(note["symbols"][0]["symbol"], "Q")
        self.assertIsInstance(note["anchor"], dict)
        self.assertTrue(note["updatedAt"])

        r2 = c.post(f"/api/papers/{PAPER_ID}/formulas", json=payload)
        self.assertEqual(r2.status_code, 409, r2.text)
        self.assertEqual(r2.json()["existing"]["id"], note["id"])

        r3 = c.post(
            f"/api/papers/{PAPER_ID}/formulas",
            json={**payload, "explanation": "覆盖后的解释。", "force": True},
        )
        self.assertEqual(r3.status_code, 200, r3.text)
        self.assertEqual(r3.json()["id"], note["id"])
        self.assertEqual(r3.json()["explanation"], "覆盖后的解释。")

        r4 = c.delete(f"/api/papers/{PAPER_ID}/formulas/{note['id']}")
        self.assertEqual(r4.status_code, 200, r4.text)
        # 删除后可直接从回收站恢复
        restored = c.post(f"/api/papers/{PAPER_ID}/notes/{note['id']}/restore")
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertEqual(restored.json()["explanation"], "覆盖后的解释。")
        # 再次删除，然后以同一来源重新分析：新笔记清掉旧墓碑，旧 id 不再可恢复
        self.assertEqual(c.delete(f"/api/papers/{PAPER_ID}/formulas/{note['id']}").status_code, 200)
        r5 = c.post(f"/api/papers/{PAPER_ID}/formulas", json={**payload, "explanation": "重新分析结果。"})
        self.assertEqual(r5.status_code, 200, r5.text)
        self.assertEqual(r5.json()["explanation"], "重新分析结果。")
        self.assertEqual(c.post(f"/api/papers/{PAPER_ID}/notes/{note['id']}/restore").status_code, 404)
        tombs = [t for t in c.get(f"/api/papers/{PAPER_ID}/notes/tombstones").json() if t["noteId"] == note["id"]]
        self.assertEqual(tombs, [])

    # ---- sync / conflicts ----
    def test_sync_local_delete_wins_and_conflict_resolution(self):
        c = self.client
        base = {
            "kind": "translation",
            "sourceKey": "translation:zh-CN:synctest0001",
            "sourceLabel": "Local deletion wins",
            "anchor": {"quote": "Local deletion wins"},
            "content": "本地删除优先。",
            "modelUsed": "fake-model",
        }
        created = c.post(f"/api/papers/{PAPER_ID}/notes", json=base).json()
        nid = created["id"]
        self.assertEqual(c.delete(f"/api/papers/{PAPER_ID}/notes/{nid}").status_code, 200)

        # 远端仍存活（更新时间更晚）→ 不复活本地墓碑，记录冲突
        remote_item = {
            "id": nid,
            "kind": "translation",
            "sourceKey": base["sourceKey"],
            "sourceLabel": base["sourceLabel"],
            "anchor": base["anchor"],
            "content": "远端新内容不应复活。",
            "modelUsed": "remote-model",
            "createdAt": created["createdAt"],
            "updatedAt": "2099-01-01T00:00:00.000+00:00",
        }
        res = c.post(f"/api/papers/{PAPER_ID}/notes/sync", json={"items": [remote_item]}).json()
        self.assertTrue(any(x["noteId"] == nid and x["reason"] == "local_deleted" for x in res["conflicts"]), res)
        self.assertNotIn(nid, [n["id"] for n in res["notes"]])
        self.assertTrue(any(x["noteId"] == nid and x["localState"] == "deleted" for x in res["openConflicts"]))

        # 重复推送同一远端版本：冲突不重复堆积
        res2 = c.post(f"/api/papers/{PAPER_ID}/notes/sync", json={"items": [remote_item]}).json()
        conflicts = [x for x in c.get(f"/api/papers/{PAPER_ID}/notes/conflicts").json() if x["noteId"] == nid]
        self.assertEqual(len(conflicts), 1)

        # 裁决 accept_remote：从墓碑恢复并写入远端内容
        cid = conflicts[0]["id"]
        rr = c.post(f"/api/papers/{PAPER_ID}/notes/conflicts/{cid}/resolve", json={"resolution": "accept_remote"})
        self.assertEqual(rr.status_code, 200, rr.text)
        restored = c.get(f"/api/papers/{PAPER_ID}/notes/{nid}").json()
        self.assertEqual(restored["content"], "远端新内容不应复活。")

        # 远端删除 vs 本地更新：本地更新较新 → 冲突而非删除
        item_del = {
            "id": nid,
            "kind": "translation",
            "sourceKey": base["sourceKey"],
            "deleted": True,
            "updatedAt": "2000-01-01T00:00:00.000+00:00",
        }
        res3 = c.post(f"/api/papers/{PAPER_ID}/notes/sync", json={"items": [item_del]}).json()
        self.assertTrue(any(x["noteId"] == nid and x["reason"] == "local_newer_than_remote_delete" for x in res3["conflicts"]), res3)
        self.assertIsNotNone(c.get(f"/api/papers/{PAPER_ID}/notes/{nid}").json() if False else db.get_paper_note(PAPER_ID, nid))

    # ---- translation cache API ----
    def test_translation_cache_api_and_stats(self):
        c = self.client
        # 先放一条翻译笔记，清空缓存后它必须还在（清缓存 ≠ 删笔记）
        note = db.create_paper_note(
            PAPER_ID,
            {
                "kind": "translation",
                "sourceKey": "selection:cache-api-keep-note",
                "sourceLabel": "hello world",
                "anchor": {"pageNum": 1},
                "content": "你好，世界",
                "modelUsed": "cache-test-model",
            },
        )
        # 无论文 ID 的旧式写入不落缓存
        db.put_cached_translation("hello world", "你好，世界", "cache-test-model", "zh-CN")
        before = c.get("/api/settings/translation-cache").json()
        self.assertEqual(set(before.keys()), {"count"})
        # 带论文 ID 与上下文摘要的写入才计数
        db.put_cached_translation(
            "hello world", "你好，世界", "cache-test-model", "zh-CN",
            paper_id=PAPER_ID, context_hash="ctx-api",
        )
        stats = c.get("/api/settings/translation-cache").json()
        self.assertEqual(stats["count"], before["count"] + 1)
        # 旧路径仍兼容
        self.assertEqual(c.get("/api/translation-cache/stats").json()["count"], stats["count"])

        deleted = c.delete("/api/settings/translation-cache").json()
        self.assertEqual(set(deleted.keys()), {"deleted"})
        self.assertEqual(deleted["deleted"], stats["count"])
        self.assertEqual(c.get("/api/settings/translation-cache").json()["count"], 0)
        # 翻译笔记未被删除
        kept = db.get_paper_note(PAPER_ID, note["id"])
        self.assertIsNotNone(kept)
        self.assertEqual(kept["content"], "你好，世界")

    # ---- FTS search over notes ----
    def test_search_finds_notes(self):
        c = self.client
        payload = {
            "kind": "term",
            "sourceKey": "term:searchable",
            "sourceLabel": "扣子测量记忆",
            "content": "量子纠缠蒸馏搜索测试短语XYZ。",
            "modelUsed": "fake-model",
        }
        r = c.post(f"/api/papers/{PAPER_ID}/notes", json=payload)
        self.assertEqual(r.status_code, 200, r.text)
        hits = db.search_papers_fts("量子纠缠蒸馏搜索测试短语", limit=10)
        self.assertTrue(hits)
        hit = next(h for h in hits if h["paperId"] == PAPER_ID)
        matched = hit.get("matchedNotes") or []
        term_hit = next(m for m in matched if m["sourceKey"] == "term:searchable")
        self.assertIn("量子纠缠", term_hit["snippet"])
        self.assertIn("量子纠缠", hit["snippet"])

        # HTTP 搜索接口：{"hits": [...]}，命中的论文带 matchedNotes
        resp = c.get("/api/papers/search", params={"q": "量子纠缠蒸馏搜索测试短语"})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        hit_list = data.get("hits") or []
        http_hit = next(h for h in hit_list if h["paperId"] == PAPER_ID)
        self.assertTrue(http_hit.get("matchedNotes"), http_hit)
        self.assertEqual(any(m["sourceKey"] == "term:searchable" for m in http_hit["matchedNotes"]), True)

    # ---- v2 -> v3 translation cache migration ----
    def test_translation_cache_v2_to_v3_migration(self):
        # 先放一条翻译笔记：迁移重建缓存表后它必须原样保留
        kept = db.create_paper_note(
            PAPER_ID,
            {
                "kind": "translation",
                "sourceKey": "translation:zh-CN:migration-keep",
                "sourceLabel": "kept across migration",
                "anchor": {"pageNum": 1},
                "content": "迁移前的翻译笔记。",
                "modelUsed": "legacy-model",
            },
        )
        # 模拟 v2 旧库：旧结构 translation_cache（无 paper_id/context_hash）+ 旧 translation_cache_papers + 迁移版本只到 2
        with db.get_conn() as conn:
            conn.execute("DROP TABLE IF EXISTS translation_cache")
            conn.execute(
                "CREATE TABLE translation_cache ("
                "source_hash TEXT NOT NULL, model_used TEXT NOT NULL DEFAULT '', "
                "target_lang TEXT NOT NULL DEFAULT 'zh-CN', translated_text TEXT NOT NULL, "
                "created_at TEXT NOT NULL, updated_at TEXT NOT NULL, "
                "PRIMARY KEY (source_hash, model_used, target_lang))"
            )
            conn.execute(
                "CREATE TABLE translation_cache_papers ("
                "cache_key TEXT PRIMARY KEY, paper_id TEXT NOT NULL, created_at TEXT NOT NULL)"
            )
            conn.execute("DELETE FROM schema_migrations WHERE version >= 3")
        with db.get_conn() as conn:
            conn.execute(
                "INSERT INTO translation_cache(source_hash, model_used, target_lang, translated_text, created_at, updated_at) "
                "VALUES ('legacy-hash', 'legacy-model', 'zh-CN', '旧缓存译文', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')"
            )
            conn.execute(
                "INSERT INTO translation_cache_papers(cache_key, paper_id, created_at) "
                "VALUES ('legacy-key', ?, '2026-01-01T00:00:00+00:00')",
                (PAPER_ID,),
            )

        # 重新初始化 → v3 迁移：重建为新结构、清掉无法判定归属的旧缓存与旧映射表、记录版本 3
        db.init_db()
        with db.get_conn() as conn:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(translation_cache)").fetchall()}
            self.assertTrue({"id", "paper_id", "source_hash", "normalized_text", "target_lang", "translated_text",
                             "model_used", "context_hash", "created_at", "updated_at"} <= cols, cols)
            legacy = conn.execute(
                "SELECT COUNT(*) AS c FROM translation_cache WHERE model_used = 'legacy-model'"
            ).fetchone()["c"]
            self.assertEqual(legacy, 0)
            old_table = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='translation_cache_papers'"
            ).fetchone()
            self.assertIsNone(old_table)
            versions = [r["version"] for r in conn.execute("SELECT version FROM schema_migrations ORDER BY version").fetchall()]
            self.assertIn(3, versions)
            self.assertEqual(conn.execute("SELECT COUNT(*) AS c FROM translation_cache").fetchone()["c"], 0)

        # 笔记不受迁移影响
        still = db.get_paper_note(PAPER_ID, kept["id"])
        self.assertIsNotNone(still)
        self.assertEqual(still["content"], "迁移前的翻译笔记。")

        # 迁移后新结构可正常读写（带 paper_id 的缓存），且重复 init_db 幂等
        db.put_cached_translation(
            "After migration sentence.", "迁移后的译文。", "new-model", "zh-CN",
            paper_id=PAPER_ID, context_hash="ctx-after-migration",
        )
        db.init_db()
        self.assertEqual(
            db.lookup_cached_translation("After migration sentence.", "zh-CN", PAPER_ID, "ctx-after-migration"),
            ("迁移后的译文。", "paper"),
        )
        with db.get_conn() as conn:
            self.assertTrue(conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_translation_cache_lookup'"
            ).fetchone())
            self.assertTrue(conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_translation_cache_paper'"
            ).fetchone())
        # 清理本条测试写入的缓存，避免影响其他用例对缓存条数的计数
        db.clear_translation_cache()


class LlmRouterNotesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        _create_test_paper()
        from fastapi.testclient import TestClient

        cls.client = TestClient(main.app)
        cls._orig_ensure = main._ensure_paper_indexed
        main._ensure_paper_indexed = lambda pid: (db.get_paper(pid), False)

    @classmethod
    def tearDownClass(cls):
        main._ensure_paper_indexed = cls._orig_ensure

    def _run(self, agen):
        async def collect():
            out = []
            async for ev in agen:
                out.append(ev)
            return out

        return asyncio.run(collect())

    def test_term_grounding_present_and_followup_history(self):
        state = _install_fake_model(self, chunks=["注意力", "让模型聚焦关键位置。"])
        events = self._run(
            llm_router.stream_term_followup_events(
                "attention", "注意力机制", PAPER_ID, context_note="模型会给每个词不同权重"
            )
        )
        meta = [e for e in events if e["type"] == "meta"][0]["meta"]
        self.assertEqual(meta["source"], "paper")
        self.assertFalse(meta["degraded"])
        self.assertEqual(meta["model"], "fake-model")
        self.assertIs(meta["isLocal"], True)
        text = "".join(e["text"] for e in events if e["type"] == "delta")
        self.assertIn("注意力", text)
        sys_prompt = state["calls"][0]["messages"][0]["content"]
        self.assertIn("术语语境定位", sys_prompt)
        self.assertIn("scaled dot-product attention", sys_prompt)  # 来自论文真实出现位置

        # 多轮追问：history 注入 + question 传入
        state2 = _install_fake_model(self, chunks=["更进一步的解释"])
        events2 = self._run(
            llm_router.stream_term_followup_events(
                "attention",
                "注意力机制",
                PAPER_ID,
                question="为什么除以 sqrt(d_k)？",
                history=[
                    {"role": "user", "content": "为什么用缩放点积？"},
                    {"role": "assistant", "content": "为了防止点积过大导致 softmax 梯度饱和。"},
                ],
            )
        )
        meta2 = [e for e in events2 if e["type"] == "meta"][0]["meta"]
        self.assertEqual(meta2["historyCount"], 2)
        self.assertTrue(meta2["hasQuestion"])
        msgs = state2["calls"][0]["messages"]
        self.assertEqual([m["role"] for m in msgs], ["system", "user", "assistant", "user"])
        self.assertEqual(msgs[-1]["content"], "为什么除以 sqrt(d_k)？")
        self.assertIn("术语「attention（注意力机制）」", msgs[0]["content"])

    def test_term_not_in_paper_degrades_to_glossary_and_summary(self):
        _install_fake_model(self, chunks=["降级回答"])
        events = self._run(
            llm_router.stream_term_followup_events(
                "diffusion model", "扩散模型", PAPER_ID, context_note="生成模型的一类"
            )
        )
        meta = [e for e in events if e["type"] == "meta"][0]["meta"]
        self.assertEqual(meta["source"], "term")
        self.assertTrue(meta["degraded"])
        self.assertEqual(meta["excerptChars"], 0)

    def test_translate_cache_meta_and_target_language(self):
        db.clear_translation_cache()
        _install_fake_model(self, chunks=["注意", "力就是", "全部所需。"])
        text = "Attention is all you need. (cache test 001)"
        ev1 = self._run(llm_router.stream_translate_events(text, PAPER_ID, target_lang="zh-CN"))
        meta1 = [e for e in ev1 if e["type"] == "meta"][0]["meta"]
        self.assertFalse(meta1["cached"])
        self.assertEqual(meta1["targetLang"], "zh-CN")
        self.assertEqual(meta1["modelUsed"], "fake-model")
        full = "".join(e["text"] for e in ev1 if e["type"] == "delta")
        self.assertEqual(full, "注意力就是全部所需。")
        route = {"modelName": "fake-model", "temperature": 0.2, "providerId": "fake-provider"}
        provider = {"id": "fake-provider", "name": "Fake Local", "type": "local", "baseUrl": "http://127.0.0.1:1/v1"}
        ctx = llm_router._translation_context_hash(provider, route, "zh-CN", [])
        cached = db.get_cached_translation(
            text, "fake-model", "zh-CN", paper_id=PAPER_ID, context_hash=ctx
        )
        self.assertEqual(cached, full)
        # 不带论文 ID/上下文的查询拿不到（旧式请求不读缓存）
        self.assertIsNone(db.get_cached_translation(text, "fake-model", "zh-CN"))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", PAPER_ID, ctx), (full, "paper"))

        # 第二次相同请求直接命中缓存（不构建客户端也可以返回）
        llm_router._make_client = lambda p: (_ for _ in ()).throw(AssertionError("缓存命中不应创建客户端"))
        try:
            ev2 = self._run(llm_router.stream_translate_events(text, PAPER_ID, target_lang="zh-CN"))
        finally:
            llm_router._resolve_route, llm_router._make_client = _ORIG["route"], _ORIG["client"]
        meta2 = [e for e in ev2 if e["type"] == "meta"][0]["meta"]
        self.assertTrue(meta2["cached"])
        self.assertEqual(meta2["cacheScope"], "paper")
        self.assertEqual(meta2["modelUsed"], "fake-model")
        self.assertEqual("".join(e["text"] for e in ev2 if e["type"] == "delta"), full)

        # 目标语言不同（英文）不命中 zh-CN 的缓存
        state = _install_fake_model(self, chunks=["attention is all you need"])
        ev3 = self._run(llm_router.stream_translate_events(text, PAPER_ID, target_lang="en"))
        meta3 = [e for e in ev3 if e["type"] == "meta"][0]["meta"]
        self.assertFalse(meta3["cached"])
        self.assertEqual(meta3["targetLang"], "en")
        self.assertIn("English", state["calls"][0]["messages"][0]["content"])

    def _make_cache_paper(self, pid: str, title: str):
        db.create_paper_record(
            paper_id=pid,
            title=title,
            short_title=title,
            authors=["Tester"],
            year=2026,
            venue="TestConf",
            arxiv_id=None,
            doi=None,
            bibtex="",
            tags=[],
            page_count=2,
            file_path="",
            local_file_name="",
            file_hash=f"hash-{pid}",
            full_text_clean="The proposed method aligns tokens with attention. 本文方法用注意力对齐词元。",
            sections=[],
            key_term_ids=[],
            abstract_text="",
            terms_indexed=True,
        )
        self.addCleanup(lambda pid=pid: db.delete_paper(pid, permanent=True) if db.get_paper(pid) else None)

    def test_translation_normalization_hyphens_and_whitespace(self):
        n = db._normalize_translation_source
        self.assertEqual(n("state-of-the-art"), "state-of-the-art")
        self.assertEqual(n("The state-of-\nthe-art model"), "The state-of-the-art model")
        self.assertEqual(n("trans-\nlation quality"), "translation quality")
        self.assertEqual(n("well-\nknown result"), "well-known result")
        self.assertEqual(n("  Attention   is\n\nall you need . "), "Attention is all you need.")
        self.assertEqual(n("a\u00adb"), "ab")
        self.assertEqual(n("字符串， 测试 。"), "字符串，测试。")
        self.assertEqual(n("f(x) = x^2 + \\alpha_i"), "f(x) = x^2 + \\alpha_i")
        # 至少有一个不含换行的真实连字符必须被保留（不能合并成 statetheart / stateoftheart）
        self.assertIn("state-of-the-art", n("state-of-\nthe-art"))
        self.assertNotIn("stateoftheart", n("state-of-\nthe-art"))

    def test_translation_cache_scope_cross_paper_force_refresh_trash_delete(self):
        db.clear_translation_cache()
        pb, pc, pd = "p-test-cache-b", "p-test-cache-c", "p-test-cache-d"
        self._make_cache_paper(pb, "Cache Scope Paper B")
        self._make_cache_paper(pc, "Cache Scope Paper C")
        self._make_cache_paper(pd, "Cache Scope Paper D")
        route = {"modelName": "fake-model", "temperature": 0.2, "providerId": "fake-provider"}
        provider = {"id": "fake-provider", "name": "Fake Local", "type": "local", "baseUrl": "http://127.0.0.1:1/v1"}
        text = "The proposed method aligns tokens with attention. (scope test 001)"

        # A 首次翻译：未命中 → 调用模型 → 写本篇缓存
        state_a = _install_fake_model(self, chunks=["方法A-译文"], finish_reason="stop")
        ev_a = self._run(llm_router.stream_translate_events(text, PAPER_ID))
        meta_a = [e for e in ev_a if e["type"] == "meta"][0]["meta"]
        self.assertFalse(meta_a["cached"])
        self.assertEqual("".join(e["text"] for e in ev_a if e["type"] == "delta"), "方法A-译文")
        self.assertEqual(len(state_a["calls"]), 1)
        ctx_a = llm_router._translation_context_hash(provider, route, "zh-CN", [])
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", PAPER_ID, ctx_a), ("方法A-译文", "paper"))

        # B 同条件：跨篇命中（global），零模型调用
        state_b = _install_fake_model(self, chunks=["不应被调用"])
        ev_b = self._run(llm_router.stream_translate_events(text, pb))
        meta_b = [e for e in ev_b if e["type"] == "meta"][0]["meta"]
        self.assertTrue(meta_b["cached"])
        self.assertEqual(meta_b["cacheScope"], "global")
        self.assertEqual(len(state_b["calls"]), 0)
        self.assertEqual("".join(e["text"] for e in ev_b if e["type"] == "delta"), "方法A-译文")

        # B 强制重新翻译：只更新 B 自己这一行，A 不受影响
        state_b2 = _install_fake_model(self, chunks=["方法B-新译文"], finish_reason="stop")
        ev_b2 = self._run(llm_router.stream_translate_events(text, pb, force_refresh=True))
        meta_b2 = [e for e in ev_b2 if e["type"] == "meta"][0]["meta"]
        self.assertFalse(meta_b2["cached"])
        self.assertEqual("".join(e["text"] for e in ev_b2 if e["type"] == "delta"), "方法B-新译文")
        self.assertEqual(len(state_b2["calls"]), 1)
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", PAPER_ID, ctx_a), ("方法A-译文", "paper"))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pb, ctx_a), ("方法B-新译文", "paper"))
        # C（无缓存）：跨篇取最近更新的一项 → B
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法B-新译文", "global"))

        # A 强制刷新后变成最近更新 → C 取 A；B 仍保留自己的新译文
        _install_fake_model(self, chunks=["方法A-新译文"], finish_reason="stop")
        ev_a2 = self._run(llm_router.stream_translate_events(text, PAPER_ID, force_refresh=True))
        self.assertEqual("".join(e["text"] for e in ev_a2 if e["type"] == "delta"), "方法A-新译文")
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pb, ctx_a), ("方法B-新译文", "paper"))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法A-新译文", "global"))

        # D 还没有自己的缓存行：普通请求同样跨篇命中 A 的新译文（零模型调用）
        state_d0 = _install_fake_model(self, chunks=["不应被调用"])
        ev_d0 = self._run(llm_router.stream_translate_events(text, pd))
        self.assertTrue([e for e in ev_d0 if e["type"] == "meta"][0]["meta"]["cached"])
        self.assertEqual(len(state_d0["calls"]), 0)
        # D 强制重新翻译 → 写入 D 自己的行（最新）→ 回收站：跨篇查找必须跳过回收站里的 D
        _install_fake_model(self, chunks=["方法D-译文"], finish_reason="stop")
        self._run(llm_router.stream_translate_events(text, pd, force_refresh=True))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法D-译文", "global"))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pd, ctx_a), ("方法D-译文", "paper"))
        self.assertTrue(db.delete_paper(pd, permanent=False))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法A-新译文", "global"))
        # 恢复后 D 的缓存重新可用
        self.assertEqual(db.restore_papers([pd]), [pd])
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法D-译文", "global"))
        # 永久删除：D 的缓存行被清掉（含仅属于 D 的缓存）
        self.assertTrue(db.delete_paper(pd, permanent=True))
        with db.get_conn() as conn:
            left = conn.execute("SELECT COUNT(*) AS c FROM translation_cache WHERE paper_id = ?", (pd,)).fetchone()["c"]
        self.assertEqual(left, 0)
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法A-新译文", "global"))

        # 术语对照变化 → 新 context_hash → B 不命中旧缓存，且 prompt 真正带上了对照
        term = db.upsert_term(
            {"id": "term-attn-cache-test", "termEn": "attention", "termZh": "注意力机制", "briefDef": "核心加权机制"}
        )
        db.save_paper_summary(
            pb,
            {
                "oneLiner": "t", "problem": "", "method": "", "results": "", "limitations": "",
                "keyTermIds": [term["id"]], "modelUsed": "test", "updatedAt": "2026-01-01T00:00:00Z",
            },
        )
        state_gl = _install_fake_model(self, chunks=["带术语对照的译文"], finish_reason="stop")
        ev_gl = self._run(llm_router.stream_translate_events(text, pb))
        meta_gl = [e for e in ev_gl if e["type"] == "meta"][0]["meta"]
        self.assertFalse(meta_gl["cached"])
        self.assertEqual(len(state_gl["calls"]), 1)
        self.assertIn("attention -> 注意力机制", state_gl["calls"][0]["messages"][0]["content"])
        ctx_gl = llm_router._translation_context_hash(provider, route, "zh-CN", ["attention -> 注意力机制"])
        self.assertNotEqual(ctx_gl, ctx_a)
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pb, ctx_gl), ("带术语对照的译文", "paper"))
        # C 没有术语对照 → 只按无术语的上下文匹配，不会拿到 B 带术语上下文的译文
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", pc, ctx_a), ("方法A-新译文", "global"))

        # 模型配置变化 → 不命中旧模型的缓存
        state_m2 = _install_fake_model(self, chunks=["其他模型译文"], finish_reason="stop", model_name="other-model")
        ev_m2 = self._run(llm_router.stream_translate_events(text, PAPER_ID))
        meta_m2 = [e for e in ev_m2 if e["type"] == "meta"][0]["meta"]
        self.assertFalse(meta_m2["cached"])
        self.assertEqual(meta_m2["modelUsed"], "other-model")
        self.assertEqual(len(state_m2["calls"]), 1)

        # 旧式无 paperId 请求：不读缓存、也不写缓存（每次都调用模型）
        count_before = db.translation_cache_stats()["count"]
        no_paper_text = "No paper id should bypass cache entirely. (scope test 002)"
        state_np = _install_fake_model(self, chunks=["无主译文"], finish_reason="stop")
        ev_np1 = self._run(llm_router.stream_translate_events(no_paper_text, None))
        self.assertEqual("".join(e["text"] for e in ev_np1 if e["type"] == "delta"), "无主译文")
        self.assertFalse([e for e in ev_np1 if e["type"] == "meta"][0]["meta"]["cached"])
        ev_np2 = self._run(llm_router.stream_translate_events(no_paper_text, None))
        self.assertFalse([e for e in ev_np2 if e["type"] == "meta"][0]["meta"]["cached"])
        self.assertEqual(len(state_np["calls"]), 2)
        self.assertEqual(db.translation_cache_stats()["count"], count_before)

    def test_translation_truncation_and_stream_failure_keep_old_cache(self):
        db.clear_translation_cache()
        route = {"modelName": "fake-model", "temperature": 0.2, "providerId": "fake-provider"}
        provider = {"id": "fake-provider", "name": "Fake Local", "type": "local", "baseUrl": "http://127.0.0.1:1/v1"}
        ctx = llm_router._translation_context_hash(provider, route, "zh-CN", [])
        text = "Truncation must not overwrite cached translation. (truncation test 001)"
        _install_fake_model(self, chunks=["完整译文"], finish_reason="stop")
        ev = self._run(llm_router.stream_translate_events(text, PAPER_ID))
        self.assertEqual("".join(e["text"] for e in ev if e["type"] == "delta"), "完整译文")
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", PAPER_ID, ctx), ("完整译文", "paper"))

        # 上游截断（finish_reason=length）：报错、不覆盖缓存
        _install_fake_model(self, chunks=["被截断"], finish_reason="length")
        with self.assertRaises(RuntimeError):
            self._run(llm_router.stream_translate_events(text, PAPER_ID, force_refresh=True))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", PAPER_ID, ctx), ("完整译文", "paper"))

        # 流中途异常（断流）：保留旧缓存
        _install_fake_model(self, chunks=["中断", "后续"], error_after=1)
        with self.assertRaises(RuntimeError):
            self._run(llm_router.stream_translate_events(text, PAPER_ID, force_refresh=True))
        self.assertEqual(db.lookup_cached_translation(text, "zh-CN", PAPER_ID, ctx), ("完整译文", "paper"))

        # SSE 端点：截断时发 error、不发 done，不保存/不覆盖翻译笔记
        main._ensure_paper_indexed = lambda pid: (db.get_paper(pid), False)
        note_text = text + " sse"
        _install_fake_model(self, chunks=["旧译文"], finish_reason="stop")
        ok = self.client.post("/api/ai/translate", json={"text": note_text, "paperId": PAPER_ID, "pageNum": 1})
        ok_events = _sse_events(ok)
        self.assertTrue(ok_events[-1].get("done"), ok_events)
        import hashlib as _hashlib
        suffix = _hashlib.sha1(note_text.strip().encode()).hexdigest()[:16]

        def _notes():
            return [n for n in db.list_paper_notes(PAPER_ID, kind="translation") if n["sourceKey"].endswith(suffix)]

        self.assertEqual(_notes(), [])
        db.create_paper_note(PAPER_ID, {
            "kind": "translation", "sourceKey": "translation:zh-CN:" + suffix,
            "sourceLabel": note_text, "content": "旧译文",
        })
        before = _notes()
        self.assertEqual(len(before), 1)
        self.assertEqual(before[0]["content"], "旧译文")
        _install_fake_model(self, chunks=["半截"], finish_reason="length")
        bad = self.client.post(
            "/api/ai/translate",
            json={"text": note_text, "paperId": PAPER_ID, "pageNum": 1, "forceRefresh": True},
        )
        bad_events = _sse_events(bad)
        self.assertTrue(any("error" in e for e in bad_events), bad_events)
        self.assertFalse(any(e.get("done") for e in bad_events), bad_events)
        self.assertFalse(any("note" in e for e in bad_events), bad_events)
        after = _notes()
        self.assertEqual(len(after), 1)
        self.assertEqual(after[0]["content"], "旧译文")
        cached = db.lookup_cached_translation(note_text, "zh-CN", PAPER_ID, ctx)
        self.assertEqual(cached, ("旧译文", "paper"))

    def test_formula_symbols_endpoint_vision_text_and_parse_failure(self):
        notation = db.create_paper_notation(
            PAPER_ID, symbol="\\alpha", definition="学习率衰减系数", page_num=2, source_sentence="α decays each step"
        )
        self.addCleanup(lambda: db.delete_paper_notation(PAPER_ID, notation["id"]))
        final = json.dumps(
            {
                "latex": "y = \\alpha x + \\beta",
                "explanation": "这是线性变换，$\\alpha$ 控制斜率。",
                "symbols": [
                    {"symbol": "\\alpha", "definition": "斜率系数", "sourceSentence": "y = αx + β"},
                    {"symbol": "\\beta", "definition": "截距（不确定）"},
                ],
            },
            ensure_ascii=False,
        )
        state = _install_fake_model(self, final=final)
        r = self.client.post(
            "/api/ai/formula-symbols",
            json={
                "paperId": PAPER_ID,
                "pageNum": 2,
                "imageBase64": "data:image/png;base64,AAAA",
                "latex": "y = \\alpha x + \\beta",
                "fallbackText": "y = αx + β 其中 α 是斜率",
                "contextSnippet": "上下文片段",
            },
        )
        self.assertEqual(r.status_code, 200, r.text)
        data = r.json()
        self.assertEqual(data["explanation"], "这是线性变换，$\\alpha$ 控制斜率。")
        self.assertEqual([s["symbol"] for s in data["symbols"]], ["\\alpha", "\\beta"])
        self.assertEqual(data["symbols"][0]["definition"], "斜率系数")
        self.assertEqual(data["symbols"][0]["sourceSentence"], "y = αx + β")
        self.assertEqual(data["symbols"][1]["definition"], "截距（不确定）")
        self.assertEqual(data["modelUsed"], "fake-model")
        self.assertEqual(data["source"], "vision")
        self.assertFalse(data["downgraded"])
        self.assertFalse(data["parseFailed"])
        self.assertEqual(data["promptVersion"], "formula-symbols-v2")
        self.assertEqual(state["calls"][0]["model"], "fake-model")
        msgs = state["calls"][0]["messages"]
        self.assertIsInstance(msgs[1]["content"], list)
        self.assertIn("学习率衰减系数", msgs[0]["content"])
        self.assertIn("本文已有的符号速查", msgs[0]["content"])
        self.assertIn("辅助 LaTeX 线索", json.dumps(msgs[1]["content"], ensure_ascii=False))

        # 纯文本 / LaTeX（无截图）→ explain 文本路由
        state2 = _install_fake_model(self, final=final)
        r2 = self.client.post(
            "/api/ai/formula-symbols",
            json={"paperId": PAPER_ID, "pageNum": 1, "latex": "y = \\alpha x", "fallbackText": "y = αx"},
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        self.assertEqual(r2.json()["source"], "text")
        self.assertIsInstance(state2["calls"][0]["messages"][1]["content"], str)
        self.assertIn("辅助 LaTeX 线索", state2["calls"][0]["messages"][1]["content"])
        self.assertIn("第 1 页", state2["calls"][0]["messages"][1]["content"])

        # 结构化解析失败 → 200 + 可读解释 + 空数组（不抛错、不返回 done 类事务结果）
        _install_fake_model(self, final="抱歉，我无法确定这个符号，可能是注意力权重。")
        r3 = self.client.post("/api/ai/formula-symbols", json={"fallbackText": "y = αx", "pageNum": 1})
        self.assertEqual(r3.status_code, 200, r3.text)
        d3 = r3.json()
        self.assertEqual(d3["symbols"], [])
        self.assertTrue(d3["parseFailed"])
        self.assertIn("注意力权重", d3["explanation"])

        # 视觉调用失败但带文字线索 → 降级为纯文本（第二次走 explain）
        err = RuntimeError("vision unsupported")
        state4 = _install_fake_model(self, final=final, raise_first=err, raise_with_image=True)
        r4 = self.client.post(
            "/api/ai/formula-symbols",
            json={"imageBase64": "data:image/png;base64,AAAA", "fallbackText": "y = αx + β"},
        )
        self.assertEqual(r4.status_code, 200, r4.text)
        self.assertTrue(r4.json()["downgraded"])
        self.assertEqual(r4.json()["source"], "text")
        self.assertEqual(len(state4["calls"]), 2)

        # 校验：没有任何内容 → 422；pageNum 非法 → 422
        r5 = self.client.post("/api/ai/formula-symbols", json={"pageNum": 2})
        self.assertEqual(r5.status_code, 422)
        r6 = self.client.post("/api/ai/formula-symbols", json={"fallbackText": "x", "pageNum": 0})
        self.assertEqual(r6.status_code, 422)

    def test_analyze_formula_structured_and_fallback(self):
        final = "```json\n" + json.dumps(
            {
                "latex": "$$\\mathrm{softmax}(QK^T/\\sqrt{d_k})V$$",
                "explanation": "这是缩放点积注意力公式。",
                "symbols": [
                    {"symbol": "Q", "meaning": "查询矩阵"},
                    {"symbol": "K", "meaning": "键矩阵"},
                    {"symbol": "Q", "meaning": "重复项应去掉"},
                ],
                "terms": [{"name": "注意力机制", "meaning": "按相关度加权聚合信息"}],
            },
            ensure_ascii=False,
        ) + "\n```"
        state = _install_fake_model(self, final=final)
        data = asyncio.run(llm_router.analyze_formula("data:image/png;base64,AAAA", "softmax(QK^T)V", PAPER_ID, 3))
        self.assertEqual(data["latex"], "\\mathrm{softmax}(QK^T/\\sqrt{d_k})V")
        self.assertEqual(data["explanation"], "这是缩放点积注意力公式。")
        self.assertEqual([s["symbol"] for s in data["symbols"]], ["Q", "K"])
        self.assertEqual(data["terms"][0]["name"], "注意力机制")
        self.assertEqual(data["source"], "vision")
        self.assertFalse(data["downgraded"])
        self.assertIsInstance(state["calls"][0]["messages"][1]["content"], list)

        # 视觉接口不可用（422）且带框选文字 → 降级纯文本
        err = RuntimeError("vision not supported")
        err.status_code = 422
        state2 = _install_fake_model(self, final=final, raise_first=err, raise_with_image=True)
        data2 = asyncio.run(llm_router.analyze_formula("data:image/png;base64,AAAA", "softmax(QK^T)V", PAPER_ID, 3))
        self.assertTrue(data2["downgraded"])
        self.assertEqual(data2["source"], "text")
        self.assertEqual(len(state2["calls"]), 2)

        # 无有效 JSON → ValueError
        _install_fake_model(self, final="抱歉，我看不清这张图。")
        with self.assertRaises(ValueError):
            asyncio.run(llm_router.analyze_formula("data:image/png;base64,AAAA", "x", PAPER_ID, 1))

    def test_highlight_recolor_remove_and_retain_comment(self):
        url = f"/api/papers/{PAPER_ID}/annotations/highlight"
        data = {"pageNum": 7, "quote": "Attention", "rects": [[0.1, 0.1, 0.45, 0.12]]}

        def mark(color, **extra):
            res = self.client.put(url, json={**data, "color": color, **extra})
            self.assertEqual(res.status_code, 200, res.text)
            return [i for i in res.json()["items"] if i["pageNum"] == 7]

        initial = mark("amber")[0]
        self.assertEqual(mark("rose")[0]["id"], initial["id"])
        self.assertEqual([a["color"] for a in mark("sage")], ["sage"])
        self.assertEqual(mark("none"), [])
        mark("rose", note="check $x_i$")
        mark("amber", rects=[[0.1, 0.3, 0.45, 0.32]])
        self.assertEqual([i["color"] for i in mark("sage")], ["sage", "amber"])
        remaining = mark("none")
        self.assertEqual(remaining[0]["note"], "check $x_i$")
        self.assertEqual([i["color"] for i in remaining], ["none", "amber"])

    def test_partial_highlight_keeps_anchor_and_clips_only_touched_lines(self):
        url = f"/api/papers/{PAPER_ID}/annotations/highlight"

        def mark(color, rects, quote, note=""):
            result = self.client.put(url, json={
                "pageNum": 11, "color": color, "rects": rects, "quote": quote, "note": note,
            })
            self.assertEqual(result.status_code, 200, result.text)
            return [a for a in result.json()["items"] if a["pageNum"] == 11]

        original = [[.1, .1, .5, .12], [.1, .13, .4, .15]]
        ann = mark("amber", original, "a complete sentence", "retain me")[0]
        cut = [[.2, .101, .3, .121]]
        yellow, green = mark("sage", cut, "complete")
        self.assertEqual(yellow["rects"], [[.1, .1, .2, .12], [.3, .1, .5, .12], original[1]])
        self.assertEqual(yellow["anchorRects"], original)
        self.assertEqual(yellow["id"], ann["id"])
        self.assertEqual(yellow["quote"], ann["quote"])
        self.assertEqual(green["rects"], cut)
        self.assertEqual(mark("none", cut, "complete"), [yellow])
        partial = mark("none", [[.1, .1, .2, .12]], "a")[0]
        self.assertEqual(partial["rects"], [[.3, .1, .5, .12], original[1]])
        overwritten = mark("rose", original, "a complete sentence")
        self.assertEqual(len(overwritten), 1)
        self.assertEqual(overwritten[0]["rects"], original)
        self.assertEqual(overwritten[0]["note"], "retain me")
        self.assertEqual(overwritten[0]["color"], "rose")
        self.assertNotIn("anchorRects", overwritten[0])

    def test_partial_highlight_crossing_multiple_old_spans(self):
        def paint(color, start, end):
            db.create_paper_annotation(PAPER_ID, page_num=12, color=color,
                                       rects=[[start, .2, end, .22]], quote=f"{start}-{end}")
        paint("amber", .1, .34)
        paint("rose", .42, .63)
        paint("sage", .3, .5)
        page = [a for a in db.list_paper_annotations(PAPER_ID) if a["pageNum"] == 12]
        self.assertEqual([a["rects"] for a in page], [
            [[.1, .2, .3, .22]], [[.5, .2, .63, .22]], [[.3, .2, .5, .22]],
        ])

    def test_legacy_stacked_highlights_and_comment_export(self):
        import pymupdf
        from pathlib import Path
        from app.services.reader_service import build_annotated_pdf_bytes

        data = {"page_num": 8, "quote": "old text", "rects": [[0.12, 0.1, 0.48, 0.12]]}
        original = db.create_paper_annotation(PAPER_ID, note="retain me", **data)
        with db.get_conn() as conn:
            conn.execute(
                "INSERT INTO paper_annotations (id, paper_id, page_num, color, quote, note, rects_json, created_at, updated_at) "
                "SELECT 'ann-legacy', paper_id, page_num, 'rose', quote, '', rects_json, created_at, updated_at "
                "FROM paper_annotations WHERE id = ?", (original["id"],),
            )
        updated = db.create_paper_annotation(PAPER_ID, color="sage", **data)
        self.assertEqual(updated["id"], original["id"])
        db.create_paper_annotation(PAPER_ID, color="none", **data)
        retained = [a for a in db.list_paper_annotations(PAPER_ID) if a["pageNum"] == 8]
        self.assertEqual(len(retained), 1)
        self.assertEqual(retained[0]["note"], "retain me")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "original.pdf"
            with pymupdf.open() as doc:
                for _ in range(8):
                    doc.new_page()
                doc.save(path)
            before = path.read_bytes()
            with pymupdf.open(stream=build_annotated_pdf_bytes(path, retained), filetype="pdf") as doc:
                page = doc[7]
                self.assertEqual([(a.type[1], a.info["content"]) for a in page.annots()], [("Text", "retain me")])
            self.assertEqual(path.read_bytes(), before)

    def test_translation_followup_bounded_history(self):
        state = _install_fake_model(self, chunks=["answer"])
        result = self.client.post("/api/ai/explain", json={
            "paperId": PAPER_ID, "text": "original", "translation": "译文", "question": "why?",
            "history": [{"question": f"q{i}", "answer": f"a{i}"} for i in range(5)],
        })
        self.assertTrue(_sse_events(result)[-1]["done"])
        messages = state["calls"][0]["messages"]
        self.assertIn("original", messages[1]["content"])
        self.assertEqual([m["content"] for m in messages[2:]],
                         ["译文", "q2", "a2", "q3", "a3", "q4", "a4", "why?"])
        self.assertNotIn(PAPER_TEXT, messages[0]["content"])

    def test_translate_sse_cache_only_until_explicit_save(self):
        before = db.list_paper_notes(PAPER_ID, kind="translation")
        state = _install_fake_model(self, chunks=["Transformer", " 完全基于注意力机制。"])
        main._ensure_paper_indexed = lambda pid: (db.get_paper(pid), False)
        text = "The Transformer is based solely on attention mechanisms. (sse test)"
        r = self.client.post("/api/ai/translate", json={"text": text, "paperId": PAPER_ID, "pageNum": 2})
        self.assertEqual(r.status_code, 200, r.text)
        events = _sse_events(r)
        self.assertTrue(any(e.get("meta") and e["meta"].get("targetLang") == "zh-CN" for e in events))
        deltas = "".join(e["delta"] for e in events if "delta" in e)
        self.assertEqual(deltas, "Transformer 完全基于注意力机制。")
        self.assertFalse(any("note" in e for e in events))
        self.assertTrue(events[-1].get("done"))
        calls_before = len(state["calls"])
        r2 = self.client.post("/api/ai/translate", json={"text": text, "paperId": PAPER_ID, "pageNum": 2})
        events2 = _sse_events(r2)
        meta2 = [e["meta"] for e in events2 if "meta" in e][0]
        self.assertTrue(meta2["cached"])
        self.assertEqual(len(state["calls"]), calls_before)
        self.assertEqual("".join(e["delta"] for e in events2 if "delta" in e), deltas)
        self.assertFalse(any("note" in e for e in events2))
        self.assertEqual(db.list_paper_notes(PAPER_ID, kind="translation"), before)
        saved = self.client.post(f"/api/papers/{PAPER_ID}/notes", json={
            "kind": "translation", "sourceKey": "translation:zh-CN:explicit",
            "sourceLabel": text, "anchor": {"pageNum": 2}, "content": deltas,
        })
        self.assertEqual(saved.status_code, 200, saved.text)
        db.clear_translation_cache()
        self.assertIn(saved.json()["id"], [n["id"] for n in db.list_paper_notes(PAPER_ID)])

    def test_term_followup_sse_saves_term_notes_for_explain_and_question(self):
        state = _install_fake_model(self, chunks=["注意力机制", "给每个位置分配权重。"])
        main._ensure_paper_indexed = lambda pid: (db.get_paper(pid), False)
        r = self.client.post(
            "/api/ai/term-followup",
            json={"termEn": "attention", "termZh": "注意力机制", "paperId": PAPER_ID},
        )
        events = _sse_events(r)
        meta = [e["meta"] for e in events if "meta" in e][0]
        self.assertEqual(meta["source"], "paper")
        self.assertFalse(meta["degraded"])
        note_ev = [e["note"] for e in events if "note" in e][0]
        self.assertEqual(note_ev["kind"], "term")
        self.assertEqual(note_ev["sourceLabel"], "attention · 注意力机制")
        self.assertEqual(note_ev["content"], "注意力机制给每个位置分配权重。")
        self.assertEqual(note_ev["question"], "")

        # 追问：保存为单独的 term 笔记，带 question 字段
        state2 = _install_fake_model(self, chunks=["因为点积过大会让梯度消失。"])
        r2 = self.client.post(
            "/api/ai/term-followup",
            json={
                "termEn": "attention",
                "termZh": "注意力机制",
                "paperId": PAPER_ID,
                "question": "为什么要缩放？",
                "history": [
                    {"role": "user", "content": "注意力是什么？"},
                    {"role": "assistant", "content": "给每个位置分配权重。"},
                ],
            },
        )
        events2 = _sse_events(r2)
        note2 = [e["note"] for e in events2 if "note" in e][0]
        self.assertEqual(note2["question"], "为什么要缩放？")
        self.assertNotEqual(note2["id"], note_ev["id"])
        self.assertEqual(len(state2["calls"][0]["messages"]), 4)
        term_notes = db.list_paper_notes(PAPER_ID, kind="term")
        self.assertTrue(any(n["id"] == note_ev["id"] for n in term_notes))
        self.assertTrue(any(n["id"] == note2["id"] for n in term_notes))

        # 降级：术语不在论文中 → meta.degraded=True，笔记 anchor 记录 degraded
        state3 = _install_fake_model(self, chunks=["扩散模型是一种生成模型。"])
        r3 = self.client.post(
            "/api/ai/term-followup",
            json={"termEn": "diffusion model", "termZh": "扩散模型", "paperId": PAPER_ID},
        )
        events3 = _sse_events(r3)
        meta3 = [e["meta"] for e in events3 if "meta" in e][0]
        self.assertTrue(meta3["degraded"])
        note3 = [e["note"] for e in events3 if "note" in e][0]
        self.assertTrue(note3["anchor"]["degraded"])


_ORIG = {"route": llm_router._resolve_route, "client": llm_router._make_client}


class ZoteroNoteExportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        _create_test_paper()

    def _paper(self):
        return {
            "id": PAPER_ID,
            "title": "Attention <Test>",
            "source": "zotero",
            "externalKey": "PARENT-KEY-1",
            "zoteroNoteKey": None,
            "summary": {
                "oneLiner": "核心贡献",
                "problem": "痛点",
                "method": "方法",
                "results": "结论",
                "limitations": "局限",
                "modelUsed": "fake-model",
            },
            "formulaNotes": [
                {
                    "pageNum": 2,
                    "latex": "a<b",
                    "explanation": "解释第一行\n解释第二行",
                    "imageDataUrl": "data:image/png;base64,SECRET_IMAGE_PAYLOAD",
                }
            ],
        }

    def _notes(self):
        return [
            {
                "kind": "translation",
                "sourceKey": "translation:zh-CN:aaa",
                "sourceLabel": "截断的原文A…",
                "anchor": {"quote": "Original <i>text</i>\nline2", "pageNum": 5},
                "content": "译文 B <b>不可注入</b>",
                "question": "",
                "createdAt": "2026-01-01T00:00:05.000+00:00",
            },
            {
                "kind": "term",
                "sourceKey": "term:attention",
                "sourceLabel": "attention · 注意力",
                "anchor": {"pageNum": 4, "quote": "scaled dot-product attention"},
                "content": "注意 <script>alert(1)</script>\n第二行",
                "question": "为什么 <缩放>？",
                "createdAt": "2026-01-01T00:00:04.000+00:00",
            },
            {
                "kind": "term",
                "sourceKey": "term:plain",
                "sourceLabel": "plain-term",
                "anchor": {},
                "content": "无页码解释",
                "question": "",
                "createdAt": "2026-01-01T00:00:01.000+00:00",
            },
            {
                "kind": "translation",
                "sourceKey": "translation:en:bbb",
                "sourceLabel": "Orig A",
                "anchor": {"quote": "Orig A\nline", "pageNum": 2},
                "content": "Trans A",
                "createdAt": "2026-01-01T00:00:02.000+00:00",
            },
            {
                "kind": "term",
                "sourceKey": "term:empty",
                "sourceLabel": "empty-term-should-hide",
                "anchor": {},
                "content": "   \n ",
                "question": "empty-question-should-hide",
                "createdAt": "2026-01-01T00:00:03.000+00:00",
            },
            {
                "kind": "translation",
                "sourceKey": "translation:ja:ccc",
                "sourceLabel": "empty-translation-should-hide",
                "anchor": {"quote": "Orig C", "pageNum": 3},
                "content": "",
                "createdAt": "2026-01-01T00:00:03.000+00:00",
            },
        ]

    def test_html_appends_sorted_escaped_term_and_translation_sections(self):
        out = zotero_service.build_zotero_note_html(self._paper(), [], notes=self._notes())

        # 既有公式段保留；LaTeX 转义；解释保留换行；不嵌入截图
        self.assertIn("已固定公式 / 图表笔记", out)
        self.assertIn("<pre><code>a&lt;b</code></pre>", out)
        self.assertIn("解释第一行<br/>解释第二行", out)
        self.assertNotIn("SECRET_IMAGE_PAYLOAD", out)
        self.assertNotIn("<img", out)
        self.assertNotIn("<i>", out)

        # 术语与翻译段追加在公式之后
        idx_formula = out.index("已固定公式 / 图表笔记")
        idx_term = out.index("术语解释与追问")
        idx_trans = out.index("翻译笔记（原文与译文）")
        idx_p2 = out.index("P.2 · English")
        idx_p4 = out.index("P.4 · attention · 注意力")
        idx_p5 = out.index("P.5 · 简体中文")
        idx_plain = out.index("plain-term")
        self.assertLess(idx_formula, idx_term)
        self.assertLess(idx_term, idx_trans)
        self.assertLess(idx_trans, idx_p2)
        # 两个分区各自按页升序（术语区无页码的排最后；翻译区 P.2 在 P.5 前）
        self.assertLess(idx_p4, idx_plain)
        self.assertLess(idx_p2, idx_p5)

        # 对用户内容转义（含脚本、尖括号），并保留问答与原文译文
        self.assertNotIn("<script>", out)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", out)
        self.assertIn("<strong>问：</strong>为什么 &lt;缩放&gt;？", out)
        self.assertIn("<strong>答：</strong>注意 &lt;script&gt;alert(1)&lt;/script&gt;<br/>第二行", out)
        self.assertIn("原文：</strong></p><blockquote>Original &lt;i&gt;text&lt;/i&gt;<br/>line2</blockquote>", out)
        self.assertIn("译文：</strong></p><p>译文 B &lt;b&gt;不可注入&lt;/b&gt;</p>", out)
        self.assertNotIn("empty-term-should-hide", out)
        self.assertNotIn("empty-question-should-hide", out)
        self.assertNotIn("empty-translation-should-hide", out)

    def test_empty_sections_are_omitted(self):
        paper = self._paper()
        paper["formulaNotes"] = []
        out = zotero_service.build_zotero_note_html(paper, [], notes=[])
        self.assertIn("一句话核心贡献", out)
        self.assertNotIn("术语解释与追问", out)
        self.assertNotIn("翻译笔记", out)
        self.assertNotIn("已固定公式", out)
        # 只有空内容的笔记 → 不出空标题
        out2 = zotero_service.build_zotero_note_html(
            paper, [], notes=[n for n in self._notes() if not str(n.get("content") or "").strip()]
        )
        self.assertNotIn("术语解释与追问", out2)
        self.assertNotIn("翻译笔记", out2)

    def test_paper_attached_notes_and_push_fallback(self):
        paper = self._paper()
        paper["termNotes"] = [n for n in self._notes() if n["kind"] == "term"][:1]
        out = zotero_service.build_zotero_note_html(paper, [])
        self.assertIn("术语解释与追问", out)
        self.assertNotIn("翻译笔记", out)

        # push 未显式传 notes 时从隔离库读取，POST 负载包含术语与翻译笔记
        db.create_paper_note(
            PAPER_ID,
            {
                "kind": "term",
                "sourceKey": "term:zotero-export",
                "sourceLabel": "export-term",
                "anchor": {"pageNum": 7},
                "content": "术语导出内容",
                "question": "导出问题？",
                "modelUsed": "fake-model",
            },
            force=True,
        )
        db.create_paper_note(
            PAPER_ID,
            {
                "kind": "translation",
                "sourceKey": "translation:zh-CN:zotero-export",
                "sourceLabel": "Export source",
                "anchor": {"pageNum": 3, "quote": "Export source sentence."},
                "content": "导出译文内容",
                "modelUsed": "fake-model",
            },
            force=True,
        )
        captured = {}

        class _FakeResp:
            status_code = 200

            def raise_for_status(self):
                return None

            def json(self):
                return {"successful": {"0": {"key": "NEW-NOTE-KEY"}}}

        class _FakeAsyncClient:
            def __init__(self, *a, **k):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

            async def post(self, url, headers=None, json=None):
                captured["url"] = url
                captured["payload"] = json
                return _FakeResp()

        orig_client = zotero_service.httpx.AsyncClient
        zotero_service.httpx.AsyncClient = _FakeAsyncClient
        try:
            res = asyncio.run(
                zotero_service.push_paper_notes_to_zotero(
                    paper=self._paper(),
                    key_terms=[],
                    config={"userId": "123", "apiKey": "secret", "libraryType": "users"},
                )
            )
        finally:
            zotero_service.httpx.AsyncClient = orig_client
        self.assertTrue(res["ok"])
        self.assertEqual(res["noteKey"], "NEW-NOTE-KEY")
        note_html = captured["payload"][0]["note"]
        self.assertIn("导出问题？", note_html)
        self.assertIn("导出译文内容", note_html)
        self.assertIn("Export source sentence.", note_html)
        self.assertIn("P.3 · 简体中文", note_html)
        self.assertIn("P.7 · export-term", note_html)
        self.assertNotIn("SECRET_IMAGE_PAYLOAD", note_html)
        self.assertIn("a&lt;b", note_html)


if __name__ == "__main__":
    unittest.main(verbosity=2)
