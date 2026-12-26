"""Isolate module-level app configuration before any test imports app.db."""
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_suite_dir = tempfile.TemporaryDirectory(prefix="paperlens-suite-")
os.environ["PAPERLENS_DATA_DIR"] = _suite_dir.name
