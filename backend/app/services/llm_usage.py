import json
from .. import db


def get_prices():
    with db.get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key='model_prices'").fetchone()
        return json.loads(row[0]) if row else {}


def summary(start, end, group_by):
    prices = get_prices()
    column = {"task":"task_key", "model":"provider_id || '::' || model",
              "paper":"paper_id", "day":"date(created_at,'localtime')"}[group_by]
    groups = {}
    with db.get_conn() as conn:
        rows = conn.execute(f"""
            SELECT {column} AS bucket,provider_id,provider_type,model,
                   count(*) AS calls,sum(1-ok) AS failed,sum(coalesce(prompt_tokens,0)) AS input,
                   sum(coalesce(cached_tokens,0)) AS cached,sum(coalesce(completion_tokens,0)) AS output,
                   sum(usage_source='none') AS missing
              FROM llm_usage WHERE created_at>=? AND created_at<?
             GROUP BY bucket,provider_id,provider_type,model ORDER BY bucket
        """, (start,end))
        for row in rows:
            key = row["bucket"]
            if group_by == "paper" and not key:
                continue
            group = groups.setdefault(key, {"key":key,"cost":{}, "unpriced":0})
            for item in ("calls","failed","input","cached","output","missing"):
                group[item] = group.get(item,0) + row[item]
            price = prices.get(f"{row['provider_id']}::{row['model']}")
            if price and row["calls"] > row["missing"]:
                currency = price["currency"]
                cost = (max(0,row["input"]-row["cached"])*price["inputPerM"]
                        +row["cached"]*price["cachedInputPerM"]+row["output"]*price["outputPerM"])
                group["cost"][currency] = group["cost"].get(currency,0) + cost/1e6
            elif row["provider_type"] not in ("local","ollama"):
                group["unpriced"] += row["calls"] - row["missing"]
        if group_by == "paper":
            for row in conn.execute("SELECT id,title FROM papers WHERE deleted_at IS NULL"):
                if row["id"] in groups:
                    groups[row["id"]]["title"] = row["title"]
    return list(groups.values())
