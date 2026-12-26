import json
from datetime import datetime, timedelta, timezone
from typing import Literal
from fastapi import APIRouter, Query
from pydantic import BaseModel, Field
from .. import db
from ..services import llm_usage

router = APIRouter(prefix="/api/usage")


class Price(BaseModel):
    currency: Literal["CNY","USD"]
    inputPerM: float = Field(ge=0, allow_inf_nan=False)
    cachedInputPerM: float = Field(ge=0, allow_inf_nan=False)
    outputPerM: float = Field(ge=0, allow_inf_nan=False)


@router.get("/prices")
def prices():
    return llm_usage.get_prices()


@router.put("/prices")
def update_prices(values: dict[str,Price]):
    with db.get_conn() as conn:
        conn.execute("INSERT OR REPLACE INTO app_settings(key,value) VALUES ('model_prices',?)",
                     (json.dumps({k:v.model_dump() for k,v in values.items()}),))
    return values


@router.get("/summary")
def summary(groupBy: Literal["task","model","day","paper"]="task",
            start: datetime | None = Query(None,alias="from"), to: datetime | None = None):
    def stamp(value):
        return value.astimezone(timezone.utc).isoformat()
    if to and not to.tzinfo and not any((to.hour,to.minute,to.second,to.microsecond)):
        to += timedelta(days=1)
    return llm_usage.summary(stamp(start) if start else "",stamp(to) if to else "9999",groupBy)


@router.get("/recent")
def recent(limit: int = Query(50,ge=1,le=500)):
    with db.get_conn() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM llm_usage ORDER BY id DESC LIMIT ?",(limit,))]


@router.delete("")
def clear():
    with db.get_conn() as conn:
        return {"deleted":conn.execute("DELETE FROM llm_usage").rowcount}
