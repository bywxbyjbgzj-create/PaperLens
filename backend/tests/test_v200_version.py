"""v2.0.0 version comparison & signed catalog compatibility regression tests (Spec §9.1 & §10)."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.extensions import catalog
from app.extensions.manifest import APP_VERSION, BASIC_ENTRY_MIN_APP_VERSION, version_number


def test_v200_version_ordering():
    assert APP_VERSION == "2.0.0"
    assert version_number("2.0.0") > version_number("1.9.9")
    assert version_number("2.0.0") > version_number("1.9.10")
    assert version_number(APP_VERSION) >= version_number(BASIC_ENTRY_MIN_APP_VERSION)


def test_signed_catalog_min_app_version_requires_upgrade():
    key = Ed25519PrivateKey.generate()
    pub = base64.b64encode(key.public_key().public_bytes_raw()).decode()

    payload = {
        "kind": "catalog-extension",
        "formatVersion": catalog.MARKET_FORMAT_VERSION,
        "generation": "gen-v200",
        "categories": [],
        "packs": [
            {
                "kind": "term-pack",
                "schemaVersion": 2,
                "type": "term-pack",
                "id": "qa.compat.v198",
                "name": "Compat 1.9.8 Pack",
                "version": "1.0.0",
                "categories": ["ai"],
                "compatibility": {"minAppVersion": "1.9.8"},
                "licensing": {"license": "CC-BY-4.0"},
                "downloadUrl": f"packs/compat-198-{'a' * 64}.json",
                "sha256": "a" * 64,
                "sizeBytes": 128,
                "signature": "sig-placeholder-1",
            },
            {
                "kind": "term-pack",
                "schemaVersion": 2,
                "type": "term-pack",
                "id": "qa.future.v210",
                "name": "Future 2.1.0 Pack",
                "version": "1.0.0",
                "categories": ["ai"],
                "compatibility": {"minAppVersion": "2.1.0"},
                "licensing": {"license": "CC-BY-4.0"},
                "downloadUrl": f"packs/future-210-{'b' * 64}.json",
                "sha256": "b" * 64,
                "sizeBytes": 128,
                "signature": "sig-placeholder-2",
            },
        ],
    }
    raw_bytes = json.dumps(payload).encode("utf-8")
    descriptor = {
        "generation": "gen-v200",
        "sizeBytes": len(raw_bytes),
        "sha256": hashlib.sha256(raw_bytes).hexdigest(),
        "signature": base64.b64encode(key.sign(raw_bytes)).decode(),
    }

    with patch.dict(os.environ, {"PAPERLENS_CATALOG_KEY": pub}):
        parsed = catalog.parse_market_extension(
            raw_bytes,
            descriptor,
            "https://example.org/catalog/extension.json",
            [{"id": "ai", "name": "AI"}],
        )

    by_id = {p["id"]: p for p in parsed["packs"]}
    assert by_id["qa.compat.v198"]["requiresUpgrade"] is False
    assert by_id["qa.future.v210"]["requiresUpgrade"] is True
