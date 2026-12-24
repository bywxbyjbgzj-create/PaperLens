"""Domain-partitioned SQLite persistence modules backing `app.db`.

Contract:
- External callers and tests must import `from app import db` (the facade), not `db_parts.*`.
- Submodules access sibling `db` functions and patchable paths (`_db.DB_PATH`, `_db.PDF_DIR`)
  at call time inside function bodies via `from .. import db as _db` (never at module import
  top level), preserving monkeypatch compatibility across all test suites.
"""
