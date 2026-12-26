#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$PROJECT_ROOT/frontend"
DIST_DIR="$FRONTEND_DIR/dist"

apiVersion="2.0.0"
appVersion="2.0.0"

OS_NAME="$(uname -s)"
if [ "$OS_NAME" = "Darwin" ]; then
  DATA_DIR="$HOME/Library/Application Support/PaperLens/data"
else
  DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/PaperLens/data"
fi
SKIP_BUILD=0

while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir)
      if [ $# -lt 2 ]; then
        echo "Error: --data-dir requires a path argument." >&2
        exit 1
      fi
      DATA_DIR="$2"
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR="${1#--data-dir=}"
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: ./update_frontend.sh [--data-dir <path>] [--skip-build]"
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

START_TS="$(python3 -c 'import time; print(time.monotonic())')"

echo "=== PaperLens 本机前端热更新 (API v2.0.0) ==="

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "[1/4] 编译前端 (tsc + vite build)..."
  (
    cd "$FRONTEND_DIR"
    npm run build
  )
fi

INDEX_FILE="$DIST_DIR/index.html"
if [ ! -f "$INDEX_FILE" ]; then
  echo "Error: 未找到编译产物：$INDEX_FILE" >&2
  exit 1
fi

mkdir -p "$DATA_DIR"

STAGING_DIR="$DATA_DIR/frontend_override.staging"
TARGET_DIR="$DATA_DIR/frontend_override"
BACKUP_DIR="$DATA_DIR/frontend_override.bak"

echo "[2/4] 复制静态资源到暂存目录..."
rm -rf "$STAGING_DIR" "$BACKUP_DIR"
mkdir -p "$STAGING_DIR"
cp -R "$DIST_DIR"/. "$STAGING_DIR"/

echo "[3/4] 计算 SHA-256 校验清单 manifest.json..."
python3 - "$STAGING_DIR" "$apiVersion" "$appVersion" "$START_TS" <<'PYEOF'
import datetime
import hashlib
import json
import sys
import time
from pathlib import Path

staging_dir = Path(sys.argv[1]).resolve()
api_version = sys.argv[2]
app_version = sys.argv[3]
start_ts = float(sys.argv[4])

files_map = {}
total_bytes = 0
for path in sorted(p for p in staging_dir.rglob("*") if p.is_file()):
    if path.name == "manifest.json":
        continue
    rel = path.relative_to(staging_dir).as_posix()
    digest = hashlib.sha256(path.read_bytes()).hexdigest().lower()
    files_map[rel] = digest
    total_bytes += path.stat().st_size

manifest = {
    "apiVersion": api_version,
    "appVersion": app_version,
    "builtAt": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    "files": files_map,
}
(staging_dir / "manifest.json").write_text(
    json.dumps(manifest, indent=2, ensure_ascii=False),
    encoding="utf-8",
)
size_mb = total_bytes / (1024 * 1024)
elapsed = time.monotonic() - start_ts
print(f"Manifest: {len(files_map)} files ({size_mb:.2f} MB), elapsed {elapsed:.2f}s")
PYEOF

echo "[4/4] 原子切换 frontend_override..."
rollback() {
  if [ -d "$BACKUP_DIR" ] && [ ! -d "$TARGET_DIR" ]; then
    mv "$BACKUP_DIR" "$TARGET_DIR"
  fi
}

if [ -d "$TARGET_DIR" ]; then
  mv "$TARGET_DIR" "$BACKUP_DIR"
fi

if ! mv "$STAGING_DIR" "$TARGET_DIR"; then
  rollback
  echo "Error: 切换 frontend_override 失败，已尝试回滚。" >&2
  exit 1
fi

rm -rf "$BACKUP_DIR"

echo ""
echo "热更包写入完成！"
echo "目标目录：$TARGET_DIR"
echo "请关闭并重新打开 PaperLens，使新前端生效（内置后端无需重新打包）。"
