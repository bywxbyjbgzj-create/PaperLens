"""FastAPI domain routers registered by `app.main`.

Contract:
- Shared runtime helpers on `app.main` (such as `_ensure_paper_indexed` and
  `_resolve_local_pdf_path`) must only be called inside endpoint/helper functions via
  `_main.<helper>` (never evaluated at module import top level).
- Route precedence note: `market.router` (`/api/term-packs`) is mounted immediately before
  `term_packs_legacy.router`; avoid adding single-segment `GET/POST /api/term-packs/{pack_id}`
  wildcard routes in `market.py` that would shadow static legacy subpaths (`/registries`,
  `/preview-folder`, `/ai-draft`).
"""
