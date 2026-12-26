"""Check that PaperLens version declarations match across repo files."""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[1]


def _read_text(rel_path: str) -> str:
    return (ROOT / rel_path).read_text(encoding="utf-8-sig")


def _extract_regex(rel_path: str, pattern: str, description: str) -> str:
    text = _read_text(rel_path)
    match = re.search(pattern, text, re.MULTILINE)
    if not match:
        raise ValueError(f"Could not find {description} in {rel_path}")
    return match.group(1).strip()


def _extract_json_version(rel_path: str) -> str:
    data = json.loads(_read_text(rel_path))
    version = data.get("version") if isinstance(data, dict) else None
    if not isinstance(version, str) or not version.strip():
        raise ValueError(f"Missing or invalid 'version' in {rel_path}")
    return version.strip()


def _extract_lock_root_version(rel_path: str) -> str:
    data = json.loads(_read_text(rel_path))
    packages = data.get("packages") if isinstance(data, dict) else None
    root_pkg = packages.get("") if isinstance(packages, dict) else None
    version = root_pkg.get("version") if isinstance(root_pkg, dict) else None
    if not isinstance(version, str) or not version.strip():
        raise ValueError(f"Missing or invalid packages[''].version in {rel_path}")
    return version.strip()


CHECKS: list[tuple[str, str, Callable[[], str]]] = [
    (
        "backend APP_VERSION",
        "backend/app/extensions/manifest.py",
        lambda: _extract_regex(
            "backend/app/extensions/manifest.py",
            r'^\s*APP_VERSION\s*=\s*["\']([^"\']+)["\']',
            "APP_VERSION",
        ),
    ),
    (
        "desktop package.json version",
        "desktop/package.json",
        lambda: _extract_json_version("desktop/package.json"),
    ),
    (
        "desktop package-lock.json version",
        "desktop/package-lock.json",
        lambda: _extract_json_version("desktop/package-lock.json"),
    ),
    (
        "desktop package-lock.json root pkg",
        "desktop/package-lock.json",
        lambda: _extract_lock_root_version("desktop/package-lock.json"),
    ),
    (
        "frontend package.json version",
        "frontend/package.json",
        lambda: _extract_json_version("frontend/package.json"),
    ),
    (
        "frontend package-lock.json version",
        "frontend/package-lock.json",
        lambda: _extract_json_version("frontend/package-lock.json"),
    ),
    (
        "frontend package-lock.json root pkg",
        "frontend/package-lock.json",
        lambda: _extract_lock_root_version("frontend/package-lock.json"),
    ),
    (
        "desktop FRONTEND_API_VERSION",
        "desktop/static_resolver.js",
        lambda: _extract_regex(
            "desktop/static_resolver.js",
            r'\bFRONTEND_API_VERSION\s*=\s*["\']([^"\']+)["\']',
            "FRONTEND_API_VERSION",
        ),
    ),
    (
        "update_frontend.ps1 apiVersion",
        "update_frontend.ps1",
        lambda: _extract_regex(
            "update_frontend.ps1",
            r'^\s*apiVersion\s*=\s*["\']([^"\']+)["\']',
            "apiVersion",
        ),
    ),
    (
        "update_frontend.ps1 appVersion",
        "update_frontend.ps1",
        lambda: _extract_regex(
            "update_frontend.ps1",
            r'^\s*appVersion\s*=\s*["\']([^"\']+)["\']',
            "appVersion",
        ),
    ),
    (
        "update_frontend.ps1 banner",
        "update_frontend.ps1",
        lambda: _extract_regex(
            "update_frontend.ps1",
            r'\(API\s+v([^)\s]+)\)',
            "banner text '(API vX.Y.Z)'",
        ),
    ),
    (
        "update_frontend.sh apiVersion",
        "update_frontend.sh",
        lambda: _extract_regex(
            "update_frontend.sh",
            r'^\s*apiVersion\s*=\s*["\']([^"\']+)["\']',
            "apiVersion",
        ),
    ),
    (
        "update_frontend.sh appVersion",
        "update_frontend.sh",
        lambda: _extract_regex(
            "update_frontend.sh",
            r'^\s*appVersion\s*=\s*["\']([^"\']+)["\']',
            "appVersion",
        ),
    ),
    (
        "update_frontend.sh banner",
        "update_frontend.sh",
        lambda: _extract_regex(
            "update_frontend.sh",
            r'\(API\s+v([^)\s]+)\)',
            "banner text '(API vX.Y.Z)'",
        ),
    ),
]


def main() -> int:
    results: list[tuple[str, str, str | None, str | None]] = []
    for label, rel_path, getter in CHECKS:
        try:
            value = getter()
            results.append((label, rel_path, value, None))
        except Exception as exc:  # noqa: BLE001
            results.append((label, rel_path, None, str(exc)))

    found_versions = [val for _, _, val, err in results if err is None and val is not None]
    expected = results[0][2] if results[0][3] is None else (found_versions[0] if found_versions else None)

    print("PaperLens version check:")
    width = max(len(label) for label, _, _, _ in results)
    has_error = False
    mismatches: list[tuple[str, str, str]] = []

    for label, rel_path, value, err in results:
        if err is not None:
            has_error = True
            print(f"  [MISSING]  {label:<{width}}  ({rel_path}) -> {err}")
        elif value != expected:
            has_error = True
            mismatches.append((label, rel_path, value or ""))
            print(f"  [MISMATCH] {label:<{width}}  {value}  (expected {expected}, {rel_path})")
        else:
            print(f"  [OK]       {label:<{width}}  {value}  ({rel_path})")

    if has_error:
        print("\nVersion mismatch detected:")
        if expected is not None:
            print(f"  Expected version (from {results[0][1]} if available): {expected}")
        for label, rel_path, value in mismatches:
            print(f"  - {label} ({rel_path}): {value} != {expected}")
        return 1

    print(f"\nOK: all {len(results)} version declarations match {expected}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
