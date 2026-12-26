"""Account for chat requests without persisting prompts, credentials or answers."""
import asyncio
import logging
import time
from datetime import datetime, timezone

_unsupported = set()


def field(obj, name):
    return obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)


def extract_usage(usage):
    hit = field(usage, "prompt_cache_hit_tokens")
    miss = field(usage, "prompt_cache_miss_tokens")
    prompt = field(usage, "prompt_tokens")
    output = field(usage, "completion_tokens")
    if prompt is None and miss is not None:
        prompt = miss + (hit or 0)
    cached = hit if hit is not None else field(field(usage, "prompt_tokens_details"), "cached_tokens")
    reasoning = field(field(usage, "completion_tokens_details"), "reasoning_tokens")
    return prompt, output, cached, reasoning, "reported" if prompt is not None or output is not None else "none"


def error_kind(error):
    if error is None:
        return None
    status = getattr(error, "status_code", 0)
    if "timeout" in type(error).__name__.lower() or status in (408, 504):
        return "timeout"
    return {429: "rate_limit", 401: "auth", 403: "auth", 400: "bad_request"}.get(status, "other")


def record(task, provider, model, paper, stream, started, usage, error):
    try:
        from .. import db
        with db.get_conn() as conn:
            conn.execute("PRAGMA busy_timeout=200")
            conn.execute("""INSERT INTO llm_usage
                (created_at,task_key,provider_id,provider_type,model,paper_id,stream,
                 prompt_tokens,completion_tokens,cached_tokens,reasoning_tokens,usage_source,
                 latency_ms,ok,error_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (datetime.now(timezone.utc).isoformat(), task, provider.get("id"),
                 provider.get("type"), model, paper, stream, *extract_usage(usage),
                 round((time.monotonic()-started)*1000), error is None, error_kind(error)))
    except Exception:
        logging.warning("Could not save LLM usage")


async def chat_create(client, *, task_key, provider, paper_id=None, **kwargs):
    stream = bool(kwargs.get("stream"))
    key = (provider.get("id"), provider.get("baseUrl"))
    metadata = (task_key, provider, kwargs.get("model"), paper_id, stream, time.monotonic())
    if stream and key not in _unsupported:
        kwargs["stream_options"] = {"include_usage": True}
    try:
        try:
            response = await client.chat.completions.create(**kwargs)
        except Exception as exc:
            if not ("stream_options" in kwargs and getattr(exc, "status_code", None) == 400
                    and "stream_options" in str(exc).lower()):
                raise
            _unsupported.add(key)
            kwargs.pop("stream_options")
            response = await client.chat.completions.create(**kwargs)
    except BaseException as exc:
        await asyncio.to_thread(record, *metadata, None, exc)
        raise
    if not stream:
        await asyncio.to_thread(record, *metadata, field(response, "usage"), None)
        return response

    async def chunks():
        usage = error = None
        try:
            async for chunk in response:
                if "stream_options" in kwargs:
                    usage = field(chunk, "usage") or usage
                yield chunk
        except BaseException as exc:
            error = exc
            raise
        finally:
            await asyncio.to_thread(record, *metadata, usage, error)
    return chunks()


async def chat_stream(client, **kwargs):
    kwargs["stream"] = True
    async for chunk in await chat_create(client, **kwargs):
        yield chunk
