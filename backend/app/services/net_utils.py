from __future__ import annotations

import ipaddress
import re
import os
import socket
import urllib.request
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx

from .. import db
from ..extensions.manifest import APP_VERSION

DEFAULT_UA = f"PaperLens/{APP_VERSION} (local academic paper reader)"
MAX_REMOTE_BYTES = 5 * 1024 * 1024
_REDIRECT_STATUS_CODES = (301, 302, 303, 307, 308)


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


def _is_disallowed_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        if _is_disallowed_ip(ip.ipv4_mapped):
            return True
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    )


def is_local_or_private_host(url: str, *, official: bool = False) -> bool:
    # Only the fixed HTTPS distribution paths can use a proxy's synthetic DNS range.
    synthetic = official and bool(re.fullmatch(
        r"https://raw\.githubusercontent\.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main/"
        r"(?:catalog\.json|packs/[A-Za-z0-9._-]+-[a-f0-9]{64}\.json)", url
    ))
    host = (urlparse(url).hostname or "").strip().lower().split("%", 1)[0]
    if not host:
        return True
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        return _is_disallowed_ip(ip)
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return True
    if not infos:
        return True
    for info in infos:
        addr = str(info[4][0]).strip().split("%", 1)[0]
        try:
            resolved = ipaddress.ip_address(addr)
        except ValueError:
            return True
        if synthetic and resolved in ipaddress.ip_network("198.18.0.0/15"):
            continue
        if _is_disallowed_ip(resolved):
            return True
    return False


def validate_public_remote_url(url: str, *, official: bool = False) -> str:
    raw = validate_http_url(url)
    if is_local_or_private_host(raw, official=official):
        raise ValueError("不允许访问本地或内网地址")
    return raw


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
    client: httpx.AsyncClient,
    url: str,
    *,
    max_bytes: int = MAX_REMOTE_BYTES,
    block_private: bool = False,
    official: bool = False,
    max_redirects: int = 5,
) -> bytes:
    if not block_private:
        async with client.stream("GET", validate_http_url(url)) as resp:
            if resp.status_code != 200:
                raise RuntimeError(f"远程响应 HTTP {resp.status_code}")
            data = bytearray()
            async for chunk in resp.aiter_bytes(65536):
                if len(data) + len(chunk) > max_bytes:
                    raise ValueError(f"远程文件超过 {max_bytes // 1024} KB 限制")
                data.extend(chunk)
            return bytes(data)

    current_url = validate_public_remote_url(url, official=official)
    redirects = 0
    while True:
        async with client.stream("GET", current_url, follow_redirects=False) as resp:
            if resp.status_code in _REDIRECT_STATUS_CODES:
                location = resp.headers.get("location")
                if not location:
                    raise RuntimeError(f"远程响应 HTTP {resp.status_code} 缺少重定向地址")
                redirects += 1
                if redirects > max_redirects:
                    raise ValueError("远程重定向次数过多")
                current_url = validate_public_remote_url(urljoin(current_url, location))
                continue
            if resp.status_code != 200:
                raise RuntimeError(f"远程响应 HTTP {resp.status_code}")
            data = bytearray()
            async for chunk in resp.aiter_bytes(65536):
                if len(data) + len(chunk) > max_bytes:
                    raise ValueError(f"远程文件超过 {max_bytes // 1024} KB 限制")
                data.extend(chunk)
            return bytes(data)


async def fetch_json_limited(
    client: httpx.AsyncClient,
    url: str,
    *,
    max_bytes: int = MAX_REMOTE_BYTES,
    block_private: bool = False,
    official: bool = False,
    max_redirects: int = 5,
) -> Any:
    import json
    return json.loads(
        await fetch_bytes_limited(
            client,
            url,
            max_bytes=max_bytes,
            block_private=block_private,
            official=official,
            max_redirects=max_redirects,
        )
    )
