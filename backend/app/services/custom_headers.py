"""Validation and secure persistence helpers for per-provider custom HTTP headers.

Header values are treated as secrets: they are encrypted at rest (DPAPI on
Windows) and are never returned to the frontend in plaintext. When the client
saves a header row with an empty value (or a masked placeholder), the stored
value for the same header name is preserved.
"""

from __future__ import annotations

import json
import re
from typing import Any

from . import secret_store

MAX_CUSTOM_HEADERS = 50
MAX_HEADER_VALUE_LENGTH = 8192

_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")

# Transport-level headers that would break the HTTP client or enable request
# smuggling. These belong to the client library, not to user configuration.
_FORBIDDEN_HEADERS = {
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "keep-alive",
    "proxy-connection",
    "te",
    "trailer",
    "expect",
}


def _validate_header_name(raw_key: str) -> str:
    key = (raw_key or "").strip()
    if not key:
        raise ValueError("请求头名称不能为空")
    if len(key) > 256 or not _HEADER_NAME_RE.match(key):
        raise ValueError(f"请求头名称「{key}」不合法，只能包含字母、数字和 !#$%&'*+-.^_`|~")
    if key.lower() in _FORBIDDEN_HEADERS:
        raise ValueError(f"请求头「{key}」由 HTTP 客户端管理，不能自定义")
    return key


def _validate_header_value(raw_value: str) -> str:
    value = (raw_value or "").strip()
    if len(value) > MAX_HEADER_VALUE_LENGTH:
        raise ValueError(f"请求头值过长（最多 {MAX_HEADER_VALUE_LENGTH} 个字符）")
    if any(ch in value for ch in ("\r", "\n", "\x00")):
        raise ValueError("请求头值不能包含换行符或空字符")
    return value


def parse_stored_headers(raw_json: str | None) -> list[tuple[str, str]]:
    """Parse ``custom_headers_json`` into [(name, stored/encrypted value)]."""
    try:
        data = json.loads(raw_json or "[]")
    except (TypeError, ValueError):
        return []
    out: list[tuple[str, str]] = []
    if not isinstance(data, list):
        return []
    for item in data:
        if isinstance(item, dict):
            key = item.get("key")
            value = item.get("value")
            if isinstance(key, str) and key.strip() and value is not None:
                out.append((key.strip(), str(value)))
    return out


def dump_stored_headers(rows: list[tuple[str, str]]) -> str:
    return json.dumps([{"key": k, "value": v} for k, v in rows], ensure_ascii=False)


def _iter_incoming(incoming: Any) -> list[tuple[str, str]]:
    if incoming is None:
        return []
    if not isinstance(incoming, (list, tuple)):
        raise ValueError("自定义请求头格式无效")
    rows: list[tuple[str, str]] = []
    for item in incoming:
        if isinstance(item, dict):
            key = item.get("key")
            value = item.get("value")
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            key, value = item
        else:
            raise ValueError("自定义请求头格式无效")
        rows.append(("" if key is None else str(key), "" if value is None else str(value)))
    return rows


def _resolve_rows(
    existing: dict[str, tuple[str, str]],
    incoming: Any,
    *,
    encrypt_new: bool,
) -> list[tuple[str, str]]:
    """Merge incoming rows against existing (lower-name -> (name, stored value)).

    Blank or masked incoming values keep the existing stored value for the same
    header name. Rows omitted from ``incoming`` are removed. Fully blank rows
    are ignored so the UI can keep an empty draft row around.
    """
    result: list[tuple[str, str]] = []
    seen: set[str] = set()
    for raw_key, raw_value in _iter_incoming(incoming):
        key = raw_key.strip()
        candidate_value = raw_value.strip()
        if not key and not candidate_value:
            continue
        key = _validate_header_name(key)
        lowered = key.lower()
        if lowered in seen:
            raise ValueError(f"自定义请求头「{key}」重复（Header 名称不区分大小写）")
        if len(result) >= MAX_CUSTOM_HEADERS:
            raise ValueError(f"自定义请求头最多 {MAX_CUSTOM_HEADERS} 个")

        if candidate_value and not secret_store.is_masked_placeholder(candidate_value):
            value = _validate_header_value(candidate_value)
            stored_value = secret_store.encrypt_header_value(value) if encrypt_new else value
        else:
            previous = existing.get(lowered)
            if not previous:
                raise ValueError(f"请填写请求头「{key}」的值")
            stored_value = previous[1]
        seen.add(lowered)
        result.append((key, stored_value))
    return result


def resolve_stored_headers(existing_stored: list[tuple[str, str]], incoming: Any) -> list[tuple[str, str]]:
    """Resolve API payload rows into rows ready to be persisted (values encrypted)."""
    existing = {k.lower(): (k, v) for k, v in existing_stored}
    return _resolve_rows(existing, incoming, encrypt_new=True)


def resolve_plain_headers(existing_plain: dict[str, str], incoming: Any) -> dict[str, str]:
    """Resolve draft rows for an outgoing probe request (values in plaintext)."""
    existing = {k.lower(): (k, v) for k, v in existing_plain.items()}
    # Preserve existing header order, then append any new ones in draft order.
    # _resolve_rows walks incoming rows; callers send the complete list.
    return {k: v for k, v in _resolve_rows(existing, incoming, encrypt_new=False)}


def to_public_headers(stored: list[tuple[str, str]]) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Build the masked representation sent to the UI plus a plaintext map."""
    public: list[dict[str, Any]] = []
    plain: dict[str, str] = {}
    for key, stored_value in stored:
        value = secret_store.decrypt_secret(stored_value)
        if value:
            plain[key] = value
        public.append(
            {
                "key": key,
                "value": "",
                "hasValue": bool(value),
                "masked": secret_store.mask_secret(value),
                "encrypted": secret_store.is_encrypted_value(stored_value),
            }
        )
    return public, plain
