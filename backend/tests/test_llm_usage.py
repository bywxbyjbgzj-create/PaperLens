import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from app import db
from app.services import llm_call, llm_usage
from app.routers.usage import Price, update_prices, recent, clear


def test_no_direct_calls():
    for path in (Path(__file__).resolve().parents[1]/"app").rglob("*.py"):
        if path.name != "llm_call.py":
            assert ".chat.completions.create(" not in path.read_text(encoding="utf8"), path


def test_usage(tmp_path):
    with patch.object(db,"DB_PATH",tmp_path/"mock.db"):
        db.init_db()
        asyncio.run(run_checks())


async def run_checks():
    create = AsyncMock()
    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    provider = {"id":"fixture","type":"cloud"}
    kw = dict(provider=provider,task_key="summary",model="fixture")
    usage = dict(prompt_tokens=100,completion_tokens=5,prompt_tokens_details={"cached_tokens":10},
                 completion_tokens_details={"reasoning_tokens":2})
    async def chunks():
        yield {"choices":[]}
        yield {"usage":usage}
    create.return_value=chunks()
    assert len([x async for x in llm_call.chat_stream(client,**kw)]) == 2
    row = recent(1)[0]
    assert row["cached_tokens"] == 10 and row["reasoning_tokens"] == 2 and row["usage_source"]=="reported"
    assert llm_call.extract_usage({"prompt_cache_hit_tokens":4,"prompt_cache_miss_tokens":6})[:3]==(10,None,4)
    bad = Exception("stream_options")
    bad.status_code=400
    create.side_effect=[bad,chunks(),chunks()]
    for _ in range(2):
        assert len([x async for x in llm_call.chat_stream(client,**kw)])==2
        assert "stream_options" not in create.call_args.kwargs
        assert recent(1)[0]["usage_source"]=="none"
    llm_call._unsupported.discard(("fixture",None))
    limit=Exception("limit")
    limit.status_code=429
    for exc,kind in ((limit,"rate_limit"),(TimeoutError(),"timeout")):
        create.side_effect=exc
        try:
            await llm_call.chat_create(client,**kw)
        except Exception as err:
            assert err is exc
        row=recent(1)[0]
        assert not row["ok"] and row["error_kind"]==kind
    create.side_effect=None
    create.return_value={"usage":usage}
    with patch.object(db,"get_conn",side_effect=RuntimeError):
        assert await llm_call.chat_create(client,**kw)==create.return_value
    for rate in (1,2):
        update_prices({"fixture::fixture":Price(currency="USD",inputPerM=rate,cachedInputPerM=0,outputPerM=0)})
        assert llm_usage.summary("","9999","task")[0]["cost"]["USD"]==90*rate/1e6
    for task in ("term_l3","translate","explain","vision_formula","classify","mindmap"):
        kw["task_key"]=task
        await llm_call.chat_create(client,**kw)
    assert len(llm_usage.summary("","9999","task"))==7
    assert clear()["deleted"]==11


def test_usage_api_and_retention(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.routers.usage import router
    app = FastAPI()
    app.include_router(router)
    with patch.object(db, "DB_PATH", tmp_path/"api.db"), TestClient(app) as client:
        db.init_db()
        with db.get_conn() as conn:
            conn.execute("""INSERT INTO llm_usage(created_at,task_key,usage_source,ok)
                VALUES ('2001-01-01','summary','none',1)""")
        db.init_db()
        assert client.get("/api/usage/recent").json()==[]
        prices={"cloud::mock":{"currency":"CNY","inputPerM":1,"cachedInputPerM":0.5,"outputPerM":2}}
        assert client.put("/api/usage/prices",json=prices).json()==prices
        assert client.get("/api/usage/prices").json()==prices
        import time
        for key in ("summary","term_l3","translate","explain","vision_formula","classify","mindmap"):
            llm_call.record(key,{"id":"cloud","type":"cloud"},"mock","test",False,
                            time.monotonic(),{"prompt_tokens":10,"completion_tokens":5},None)
        for group,count in (("task",7),("model",1),("day",1),("paper",1)):
            response=client.get("/api/usage/summary",params={"groupBy":group,"from":"2000-01-01"})
            assert len(response.json())==count
            assert response.json()[0]["cost"]["CNY"]==(20 if count==7 else 140)/1e6
        assert client.delete("/api/usage").json()=={"deleted":7}
