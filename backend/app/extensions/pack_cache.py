"""Disposable content-addressed files. Trust only the current signed catalog."""
from __future__ import annotations

import hashlib
import os
import re
import tempfile
from pathlib import Path

from .. import db
from ..services.net_utils import MAX_REMOTE_BYTES

MAX_BYTES = 32 * 1024 * 1024
MAX_FILES = 64


def _folder() -> Path:
    return db.DB_PATH.parent / "cache" / "official-packs"


def cached_digests() -> set[str]:
    try:
        return {p.stem for p in _folder().glob("*.pack")
                if re.fullmatch("[a-f0-9]{64}", p.stem) and p.is_file() and not p.is_symlink()}
    except OSError:
        return set()


def read(digest: str) -> bytes | None:
    if not re.fullmatch("[a-f0-9]{64}", digest):
        return None
    path = _folder() / f"{digest}.pack"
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


def store(data: bytes) -> bool:
    folder = _folder()
    digest = hashlib.sha256(data).hexdigest()
    try:
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f"{digest}.pack"
        tmp = tempfile.NamedTemporaryFile(dir=folder, delete=False)
        try:
            with tmp:
                tmp.write(data)
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        sizes = [(p.stat().st_mtime_ns, p) for p in folder.glob("*.pack")
                 if re.fullmatch("[a-f0-9]{64}", p.stem) and p.is_file() and not p.is_symlink()]
        total = 0
        for i, (_, p) in enumerate(sorted(sizes, reverse=True)):
            total += p.stat().st_size
            if i >= MAX_FILES or total > MAX_BYTES:
                p.unlink(missing_ok=True)
        return target.is_file()
    except OSError:
        # A full or read-only disk must not break a valid online preview.
        return False
