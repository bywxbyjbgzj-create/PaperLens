"""Disposable content-addressed caches for previews, recommendation indexes & batch staging.

Trust only the currently verified signed catalog. Never evicts installed packs.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import tempfile
from pathlib import Path

from .. import db
from ..services.net_utils import MAX_REMOTE_BYTES

MAX_BYTES = 32 * 1024 * 1024
MAX_FILES = 64
MAX_INDEX_BYTES = 64 * 1024 * 1024
MAX_INDEX_FILES = 128
MAX_STAGING_BYTES = 128 * 1024 * 1024
MAX_STAGING_FILES = 128

_DIGEST_RE = re.compile(r"^[a-f0-9]{64}$")


def _folder() -> Path:
    return db.DB_PATH.parent / "cache" / "official-packs"


def _index_folder() -> Path:
    return db.DB_PATH.parent / "cache" / "indexes"


def _staging_folder() -> Path:
    return db.DB_PATH.parent / "cache" / "batch-staging"


def has_disk_space(folder: Path, needed_bytes: int, reserve_bytes: int = 8 * 1024 * 1024) -> bool:
    try:
        folder.mkdir(parents=True, exist_ok=True)
        return shutil.disk_usage(folder).free >= max(0, needed_bytes) + reserve_bytes
    except OSError:
        return False


def _cached_digests_in(folder: Path, suffix: str) -> set[str]:
    try:
        return {
            p.stem
            for p in folder.glob(f"*{suffix}")
            if _DIGEST_RE.match(p.stem) and p.is_file() and not p.is_symlink()
        }
    except OSError:
        return set()


def _read_in(folder: Path, digest: str, suffix: str) -> bytes | None:
    if not _DIGEST_RE.match(str(digest or "")):
        return None
    path = folder / f"{digest}{suffix}"
    try:
        if path.is_symlink() or not path.is_file():
            return None
        with path.open("rb") as f:
            data = f.read(MAX_REMOTE_BYTES + 1)
        if len(data) > MAX_REMOTE_BYTES or hashlib.sha256(data).hexdigest() != digest:
            return None
        os.utime(path, None)
        return data
    except OSError:
        return None


def _store_in(folder: Path, data: bytes, suffix: str, max_files: int, max_bytes: int) -> bool:
    digest = hashlib.sha256(data).hexdigest()
    try:
        if not has_disk_space(folder, len(data)):
            return False
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f"{digest}{suffix}"
        tmp = tempfile.NamedTemporaryFile(dir=folder, delete=False)
        try:
            with tmp:
                tmp.write(data)
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        sizes = [
            (p.stat().st_mtime_ns, p)
            for p in folder.glob(f"*{suffix}")
            if _DIGEST_RE.match(p.stem) and p.is_file() and not p.is_symlink()
        ]
        total = 0
        for i, (_, p) in enumerate(sorted(sizes, reverse=True)):
            total += p.stat().st_size
            if p != target and (i >= max_files or total > max_bytes):
                p.unlink(missing_ok=True)
        return target.is_file()
    except OSError:
        return False


def cached_digests() -> set[str]:
    return _cached_digests_in(_folder(), ".pack")


def read(digest: str) -> bytes | None:
    return _read_in(_folder(), digest, ".pack")


def store(data: bytes) -> bool:
    return _store_in(_folder(), data, ".pack", MAX_FILES, MAX_BYTES)


def cached_index_digests() -> set[str]:
    return _cached_digests_in(_index_folder(), ".idx")


def read_index(digest: str) -> bytes | None:
    return _read_in(_index_folder(), digest, ".idx")


def store_index(data: bytes) -> tuple[bool, str]:
    digest = hashlib.sha256(data).hexdigest()
    ok = _store_in(_index_folder(), data, ".idx", MAX_INDEX_FILES, MAX_INDEX_BYTES)
    return ok, str(_index_folder() / f"{digest}.idx") if ok else ""


def read_staged(digest: str) -> bytes | None:
    return _read_in(_staging_folder(), digest, ".stage")


def store_staged(data: bytes) -> tuple[bool, str]:
    digest = hashlib.sha256(data).hexdigest()
    ok = _store_in(_staging_folder(), data, ".stage", MAX_STAGING_FILES, MAX_STAGING_BYTES)
    return ok, str(_staging_folder() / f"{digest}.stage") if ok else ""


def cleanup_staging(keep_digests: set[str] | None = None) -> int:
    keep = keep_digests or set()
    removed = 0
    folder = _staging_folder()
    if not folder.is_dir():
        return 0
    for p in list(folder.glob("*.stage")):
        if p.stem in keep:
            continue
        try:
            p.unlink(missing_ok=True)
            removed += 1
        except OSError:
            pass
    return removed
