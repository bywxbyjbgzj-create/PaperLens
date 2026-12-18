import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
_env_data_dir = os.environ.get("PAPERLENS_DATA_DIR", "").strip()
DATA_DIR = Path(_env_data_dir).expanduser() if _env_data_dir else (BASE_DIR / "data")
PDF_DIR = DATA_DIR / "pdfs"
DB_PATH = DATA_DIR / "paperlens.db"

_env_static_dir = os.environ.get("PAPERLENS_STATIC_DIR", "").strip()
STATIC_DIR = (
    Path(_env_static_dir).expanduser()
    if _env_static_dir
    else (BASE_DIR.parent / "frontend" / "dist")
)

DATA_DIR.mkdir(parents=True, exist_ok=True)
PDF_DIR.mkdir(parents=True, exist_ok=True)
