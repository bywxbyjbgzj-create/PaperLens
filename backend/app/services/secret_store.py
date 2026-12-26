"""Local-first secret encryption & redaction utilities for PaperLens.

On Windows, API keys are encrypted at rest via the OS-native DPAPI
(`CryptProtectData` / `CryptUnprotectData` bound to the current Windows user
account) using only the Python standard library `ctypes` module so PyInstaller
needs zero extra native dependencies.

On macOS, API keys are encrypted at rest via envelope encryption: a random
256-bit master key is stored in the user's macOS Keychain (via
`/usr/bin/security`, never passed in CLI argv) and individual secrets are
encrypted with AES-256-GCM (`keychain:v1:` prefix).

Legacy plaintext secrets stored by earlier PaperLens versions are transparently
readable and automatically migrated to the platform's ciphertext prefix on
startup/save. If a database file is copied to another user, machine, or OS,
decryption safely returns `""` instead of crashing or exposing raw ciphertext.
"""

from __future__ import annotations

import base64
import os
import re
import subprocess
import sys
import threading

if sys.platform == "win32":
    import ctypes
    import ctypes.wintypes as wintypes

    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_byte)),
        ]

ENCRYPTED_PREFIX = "dpapi:v1:"
KEYCHAIN_PREFIX = "keychain:v1:"
ENCRYPTED_PREFIXES = (ENCRYPTED_PREFIX, KEYCHAIN_PREFIX)
_CRYPTPROTECT_UI_FORBIDDEN = 0x01
_LOCAL_DUMMY_KEYS = {"ollama", "local", "none"}

_KEYCHAIN_SERVICE = "com.paperlens.desktop"
_KEYCHAIN_ACCOUNT = "master-key-v1"
_KEYCHAIN_SECURITY_BIN = "/usr/bin/security"
_KEYCHAIN_AAD = b"paperlens:keychain:v1"
_KEYCHAIN_ITEM_NOT_FOUND = 44
_KEY_B64_RE = re.compile(r"^[A-Za-z0-9_-]+=*$")

_KEYCHAIN_LOCK = threading.Lock()
_KEYCHAIN_MASTER_KEY: bytes | None = None
_KEYCHAIN_SUPPORTED_CACHE: bool | None = None

_SECRET_TEXT_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bsk-[A-Za-z0-9_-]{10,}\b"), "sk-[REDACTED]"),
    (re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._-]{12,}"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(Zotero-API-Key['\":\s=]+)[A-Za-z0-9_-]{8,}"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(/keys/)[A-Za-z0-9_-]{10,}"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(api[_-]?key['\":\s=]+)[A-Za-z0-9_-]{12,}"), r"\1[REDACTED]"),
]


_DPAPI_LIBS: tuple[object, object] | None = None


def _get_dpapi_libs():
    global _DPAPI_LIBS
    if _DPAPI_LIBS is not None:
        return _DPAPI_LIBS
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    crypt32.CryptProtectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        wintypes.LPCWSTR,
        ctypes.POINTER(_DATA_BLOB),
        wintypes.LPVOID,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    crypt32.CryptProtectData.restype = wintypes.BOOL
    crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(_DATA_BLOB),
        wintypes.LPVOID,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    crypt32.CryptUnprotectData.restype = wintypes.BOOL
    kernel32.LocalFree.argtypes = [wintypes.HLOCAL]
    kernel32.LocalFree.restype = wintypes.HLOCAL
    _DPAPI_LIBS = (crypt32, kernel32)
    return _DPAPI_LIBS


def _dpapi_encrypt_bytes(data: bytes) -> bytes | None:
    if sys.platform != "win32" or not data:
        return None
    try:
        crypt32, kernel32 = _get_dpapi_libs()
        buf = ctypes.create_string_buffer(data, len(data))
        in_blob = _DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte)))
        out_blob = _DATA_BLOB()
        ok = crypt32.CryptProtectData(
            ctypes.byref(in_blob),
            "PaperLens API Key",
            None,
            None,
            None,
            _CRYPTPROTECT_UI_FORBIDDEN,
            ctypes.byref(out_blob),
        )
        if not ok:
            return None
        try:
            return ctypes.string_at(out_blob.pbData, out_blob.cbData)
        finally:
            if out_blob.pbData:
                kernel32.LocalFree(ctypes.cast(out_blob.pbData, wintypes.HLOCAL))
    except Exception:
        return None


def _dpapi_decrypt_bytes(data: bytes) -> bytes | None:
    if sys.platform != "win32" or not data:
        return None
    try:
        crypt32, kernel32 = _get_dpapi_libs()
        buf = ctypes.create_string_buffer(data, len(data))
        in_blob = _DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte)))
        out_blob = _DATA_BLOB()
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(in_blob),
            None,
            None,
            None,
            None,
            _CRYPTPROTECT_UI_FORBIDDEN,
            ctypes.byref(out_blob),
        )
        if not ok:
            return None
        try:
            return ctypes.string_at(out_blob.pbData, out_blob.cbData)
        finally:
            if out_blob.pbData:
                kernel32.LocalFree(ctypes.cast(out_blob.pbData, wintypes.HLOCAL))
    except Exception:
        return None


def _is_keychain_disabled() -> bool:
    return os.environ.get("PAPERLENS_DISABLE_KEYCHAIN") == "1"


def _reset_keychain_cache() -> None:
    """Clear cached macOS Keychain master key and support probe result (for tests)."""
    global _KEYCHAIN_MASTER_KEY, _KEYCHAIN_SUPPORTED_CACHE
    with _KEYCHAIN_LOCK:
        _KEYCHAIN_MASTER_KEY = None
        _KEYCHAIN_SUPPORTED_CACHE = None


def _decode_keychain_master_key(raw: str | None) -> bytes | None:
    s = (raw or "").strip()
    if not s or not _KEY_B64_RE.fullmatch(s):
        return None
    try:
        key = base64.urlsafe_b64decode(s.encode("ascii"))
    except Exception:
        return None
    return key if len(key) == 32 else None


def _get_keychain_master_key(*, create: bool) -> bytes | None:
    """Load (and optionally create) the 32-byte AES-GCM master key in macOS Keychain.

    During decryption callers MUST pass ``create=False`` so foreign macOS
    databases without a matching local Keychain item cleanly return ``None``
    instead of silently generating a new key.
    """
    global _KEYCHAIN_MASTER_KEY
    if sys.platform != "darwin" or _is_keychain_disabled():
        return None
    with _KEYCHAIN_LOCK:
        if _KEYCHAIN_MASTER_KEY is not None:
            return _KEYCHAIN_MASTER_KEY
        try:
            proc = subprocess.run(
                [
                    _KEYCHAIN_SECURITY_BIN,
                    "find-generic-password",
                    "-s",
                    _KEYCHAIN_SERVICE,
                    "-a",
                    _KEYCHAIN_ACCOUNT,
                    "-w",
                ],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=5,
            )
        except Exception:
            return None

        if proc.returncode == 0:
            key = _decode_keychain_master_key(proc.stdout)
            if key is not None:
                _KEYCHAIN_MASTER_KEY = key
            return key

        # Only create a brand-new key when the Keychain item truly does not exist;
        # never overwrite an existing key on locked/denied/transient errors.
        if not create or proc.returncode != _KEYCHAIN_ITEM_NOT_FOUND:
            return None

        new_key = os.urandom(32)
        key_b64 = base64.urlsafe_b64encode(new_key).decode("ascii")
        if not _KEY_B64_RE.fullmatch(key_b64):
            return None
        script = (
            f'add-generic-password -U -s {_KEYCHAIN_SERVICE} '
            f'-a {_KEYCHAIN_ACCOUNT} -l "PaperLens Master Key" -w {key_b64}\n'
        )
        try:
            add_proc = subprocess.run(
                [_KEYCHAIN_SECURITY_BIN, "-i"],
                input=script,
                capture_output=True,
                text=True,
                timeout=5,
            )
        except Exception:
            return None
        if add_proc.returncode != 0:
            return None
        _KEYCHAIN_MASTER_KEY = new_key
        return new_key


def _keychain_encrypt_bytes(data: bytes) -> bytes | None:
    if sys.platform != "darwin" or _is_keychain_disabled() or not data:
        return None
    key = _get_keychain_master_key(create=True)
    if not key:
        return None
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        nonce = os.urandom(12)
        ct = AESGCM(key).encrypt(nonce, data, _KEYCHAIN_AAD)
        return nonce + ct
    except Exception:
        return None


def _keychain_decrypt_bytes(data: bytes) -> bytes | None:
    if sys.platform != "darwin" or _is_keychain_disabled() or not data or len(data) <= 28:
        return None
    key = _get_keychain_master_key(create=False)
    if not key:
        return None
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        nonce, ct = data[:12], data[12:]
        return AESGCM(key).decrypt(nonce, ct, _KEYCHAIN_AAD)
    except Exception:
        return None


def is_dpapi_supported() -> bool:
    if sys.platform != "win32":
        return False
    enc = _dpapi_encrypt_bytes(b"pl-probe")
    if not enc:
        return False
    dec = _dpapi_decrypt_bytes(enc)
    return dec == b"pl-probe"


def is_keychain_supported() -> bool:
    """Return True on macOS when Keychain envelope encryption works end-to-end.

    Probes `/usr/bin/security` directly (catching missing-binary OSErrors) so
    environments without the binary fail cleanly while unit tests that mock
    `subprocess.run` and `sys.platform` work without extra filesystem patches.
    """
    global _KEYCHAIN_SUPPORTED_CACHE
    if sys.platform != "darwin" or _is_keychain_disabled():
        return False
    if _KEYCHAIN_SUPPORTED_CACHE is not None:
        return _KEYCHAIN_SUPPORTED_CACHE
    enc = _keychain_encrypt_bytes(b"pl-probe")
    ok = bool(enc) and _keychain_decrypt_bytes(enc) == b"pl-probe"
    _KEYCHAIN_SUPPORTED_CACHE = ok
    return ok


def get_encryption_backend() -> str:
    if sys.platform == "win32" and is_dpapi_supported():
        return "dpapi"
    if sys.platform == "darwin" and is_keychain_supported():
        return "keychain"
    return "none"


def is_encryption_supported() -> bool:
    return get_encryption_backend() != "none"


def is_encrypted_value(raw: str | None) -> bool:
    return isinstance(raw, str) and raw.startswith(ENCRYPTED_PREFIXES)


def is_masked_placeholder(raw: str | None) -> bool:
    s = (raw or "").strip()
    return "••••" in s or "****" in s or "[REDACTED]" in s


def _encrypt_bytes_for_platform(data: bytes) -> tuple[str, bytes] | None:
    if sys.platform == "win32":
        cipher = _dpapi_encrypt_bytes(data)
        return (ENCRYPTED_PREFIX, cipher) if cipher is not None else None
    if sys.platform == "darwin":
        cipher = _keychain_encrypt_bytes(data)
        return (KEYCHAIN_PREFIX, cipher) if cipher is not None else None
    return None


def encrypt_secret(plain: str | None) -> str:
    s = (plain or "").strip()
    if not s:
        return ""
    if s.lower() in _LOCAL_DUMMY_KEYS:
        return s
    if is_encrypted_value(s):
        return s
    encrypted = _encrypt_bytes_for_platform(s.encode("utf-8"))
    if encrypted is None:
        # Fallback when OS secret encryption is unavailable: preserve trimmed secret
        return s
    prefix, cipher = encrypted
    return prefix + base64.b64encode(cipher).decode("ascii")


def decrypt_secret(stored: str | None) -> str:
    s = (stored or "").strip()
    if not s:
        return ""
    if s.startswith(ENCRYPTED_PREFIX):
        prefix = ENCRYPTED_PREFIX
        decoder = _dpapi_decrypt_bytes
    elif s.startswith(KEYCHAIN_PREFIX):
        prefix = KEYCHAIN_PREFIX
        decoder = _keychain_decrypt_bytes
    else:
        return s
    b64 = s[len(prefix) :]
    try:
        raw_bytes = base64.b64decode(b64.encode("ascii"))
    except Exception:
        return ""
    plain_bytes = decoder(raw_bytes)
    if plain_bytes is None:
        return ""
    try:
        return plain_bytes.decode("utf-8")
    except Exception:
        return ""


def encrypt_header_value(plain: str | None) -> str:
    """Encrypt a custom HTTP header value.

    Unlike :func:`encrypt_secret`, values that happen to look like local dummy
    API keys (``ollama`` / ``local`` / ``none``) are still protected. The result
    shares the active platform prefix (``dpapi:v1:`` / ``keychain:v1:``) and is
    readable by :func:`decrypt_secret`.
    """
    s = (plain or "").strip()
    if not s:
        return ""
    if is_encrypted_value(s):
        return s
    encrypted = _encrypt_bytes_for_platform(s.encode("utf-8"))
    if encrypted is None:
        return s
    prefix, cipher = encrypted
    return prefix + base64.b64encode(cipher).decode("ascii")


def mask_secret(plain: str | None) -> str:
    s = (plain or "").strip()
    if not s:
        return ""
    if s.lower() in _LOCAL_DUMMY_KEYS:
        return s
    if len(s) <= 6:
        return "••••"
    if s.startswith("sk-") and len(s) >= 10:
        return f"sk-••••{s[-4:]}"
    if len(s) <= 10:
        return f"{s[:2]}••••{s[-2:]}"
    return f"{s[:3]}••••{s[-4:]}"


def redact_secret_text(text: str | None, extra_secrets: list[str] | None = None) -> str:
    out = str(text or "")
    if not out:
        return ""
    if extra_secrets:
        for sec in extra_secrets:
            s = (sec or "").strip()
            if len(s) >= 8 and s.lower() not in _LOCAL_DUMMY_KEYS:
                out = out.replace(s, "[REDACTED]")
    for pat, repl in _SECRET_TEXT_PATTERNS:
        out = pat.sub(repl, out)
    return out
