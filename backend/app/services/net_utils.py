from __future__ import annotations

import ipaddress
import os
import socket
import urllib.request
from typing import Any
from urllib.parse import urlparse

import httpx

from .. import db

DEFAULT_UA = "PaperLens/1.2.0 (local academic paper reader)"
MAX_REMOTE_BYTES = 5 * 1024 * 1024


def normalize_proxy_url(raw: str | None) -> str | None:
    s = (raw or "").strip()
    if not s:
        return None
    if "://" not in s:
        s = f"http://{s}"
    return s


def detect_system_proxy() -> str | None:
    for env_key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        val = normalize_proxy_url(os.environ.get(env_key))
        if val:
            return val
    try:
        proxies = urllib.request.getproxies()
    except Exception:
        proxies = {}
    for scheme in ("https", "http", "socks", "socks5", "all"):
        val = normalize_proxy_url(proxies.get(scheme))
        if val:
            return val
    return None


def resolve_effective_proxy() -> tuple[str | None, str, str | None]:
    cfg = db.get_network_config()
    mode = str(cfg.get("mode") or "auto").strip().lower()
    if mode not in ("auto", "direct", "custom"):
        mode = "auto"
    detected = detect_system_proxy()
    if mode == "direct":
        return None, mode, detected
    if mode == "custom":
        custom = normalize_proxy_url(str(cfg.get("proxyUrl") or ""))
        return custom, mode, detected
    return detected, "auto", detected


def make_async_client(
    *,
    timeout: float = 5.0,
    headers: dict[str, str] | None = None,
) -> httpx.AsyncClient:
    proxy_url, _, _ = resolve_effective_proxy()
    merged_headers = {"User-Agent": DEFAULT_UA}
    if headers:
        merged_headers.update(headers)
    kwargs: dict[str, Any] = {
        "timeout": timeout,
        "follow_redirects": True,
        "headers": merged_headers,
        "trust_env": False,
    }
    if proxy_url:
        try:
            return httpx.AsyncClient(proxy=proxy_url, **kwargs)
        except Exception:
            # Fallback safely if socksio is missing or proxy URL is malformed
            return httpx.AsyncClient(**kwargs)
    return httpx.AsyncClient(**kwargs)


def validate_http_url(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        raise ValueError("URL 不能为空")
    parsed = urlparse(raw)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError("仅支持 http:// 或 https:// 协议的链接")
    return raw


def is_local_or_private_host(url: str) -> bool:
    host = (urlparse(url).hostname or "").strip().lower()
    if not host:
        return True
    if host in ("localhost", "127.0.0.1", "::1"):
        return True
    try:
        ip = ipaddress.ip_address(socket.gethostbyname(host))
        return ip.is_private or ip.is_loopback or ip.is_link_local
    except Exception:
        return False


def is_transport_error(exc: Exception) -> bool:
    return isinstance(
        exc,
        (
            httpx.TimeoutException,
            httpx.ConnectError,
            httpx.ProxyError,
            httpx.NetworkError,
            OSError,
        ),
    )


async def fetch_bytes_limited(
    client: httpx.AsyncClient, url: str, *, max_bytes: int = MAX_REMOTE_BYTES,
) -> bytes:
    async with client.stream("GET", validate_http_url(url)) as resp:
        if resp.status_code != 200:
            raise RuntimeError(f"远程响应 HTTP {resp.status_code}")
        data = bytearray()
        async for chunk in resp.aiter_bytes(65536):
            if len(data) + len(chunk) > max_bytes:
                raise ValueError(f"远程文件超过 {max_bytes // 1024} KB 限制")
            data.extend(chunk)
        return bytes(data)


async def fetch_json_limited(
    client: httpx.AsyncClient, url: str, *, max_bytes: int = MAX_REMOTE_BYTES,
) -> Any:
    import json
    return json.loads(await fetch_bytes_limited(client, url, max_bytes=max_bytes))
