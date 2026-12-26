#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$ROOT/frontend"
BACKEND_DIR="$ROOT/backend"
DESKTOP_DIR="$ROOT/desktop"

RAW_HOST_ARCH="$(uname -m)"
case "$RAW_HOST_ARCH" in
  arm64|aarch64)
    HOST_ARCH="arm64"
    ;;
  x86_64|amd64)
    HOST_ARCH="x64"
    ;;
  *)
    HOST_ARCH="$RAW_HOST_ARCH"
    ;;
esac

ARCH="$HOST_ARCH"
SKIP_TESTS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --arch)
      if [ $# -lt 2 ]; then
        echo "Error: --arch requires arm64 or x64." >&2
        exit 1
      fi
      ARCH="$2"
      shift 2
      ;;
    --arch=*)
      ARCH="${1#--arch=}"
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    -h|--help)
      echo "Usage: ./build_desktop.sh [--arch arm64|x64] [--skip-tests]"
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

case "$ARCH" in
  arm64|x64)
    ;;
  *)
    echo "Error: unsupported --arch '$ARCH' (expected arm64 or x64)." >&2
    exit 1
    ;;
esac

if [ -x "$BACKEND_DIR/.venv/bin/python" ]; then
  PYTHON_EXE="$BACKEND_DIR/.venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PYTHON_EXE="$(command -v python3)"
else
  echo "Error: python3 not found." >&2
  exit 1
fi

if [ -x "$BACKEND_DIR/.venv/bin/pyinstaller" ]; then
  PYINSTALLER_EXE="$BACKEND_DIR/.venv/bin/pyinstaller"
elif command -v pyinstaller >/dev/null 2>&1; then
  PYINSTALLER_EXE="$(command -v pyinstaller)"
else
  echo "Error: PyInstaller not found. Install via: $PYTHON_EXE -m pip install pyinstaller" >&2
  exit 1
fi

echo ""
echo "[0/5] Checking version consistency..."
"$PYTHON_EXE" -X utf8 "$ROOT/tools/check_versions.py"

if [ "$SKIP_TESTS" -eq 1 ]; then
  echo ""
  echo "[1/5] Skipping automated tests (--skip-tests)."
else
  echo ""
  echo "[1/5] Running automated checks..."
  echo "  - Checking desktop JS syntax..."
  node --check "$DESKTOP_DIR/main.js"
  node --check "$DESKTOP_DIR/preload.js"
  node --check "$DESKTOP_DIR/platform_helpers.js"

  echo "  - Running desktop helper tests..."
  node --test "$DESKTOP_DIR/tests/desktop.test.mjs"

  echo "  - Running backend tests..."
  "$PYTHON_EXE" -X utf8 -m pytest "$BACKEND_DIR/tests"

  echo "  - Running frontend unit tests..."
  (
    cd "$FRONTEND_DIR"
    npm test
  )
fi

echo ""
echo "[2/5] Building Frontend (tsc + vite build)..."
(
  cd "$FRONTEND_DIR"
  npm run build
)

echo ""
echo "[3/5] Freezing Backend with PyInstaller (arch: $ARCH)..."
DIST_TARGET="$BACKEND_DIR/dist/paperlens-backend"
WORK_TARGET="$BACKEND_DIR/build/pyinstaller"
rm -rf "$DIST_TARGET" "$WORK_TARGET"

(
  cd "$BACKEND_DIR"
  "$PYINSTALLER_EXE" \
    --noconfirm \
    --clean \
    --onedir \
    --name "paperlens-backend" \
    --workpath "$WORK_TARGET" \
    --distpath "$BACKEND_DIR/dist" \
    --specpath "$BACKEND_DIR/build" \
    --add-data "$FRONTEND_DIR/src/components/marketplace/trial:app/extensions/trial" \
    --add-data "$BACKEND_DIR/app/extensions/catalog.json:app/extensions" \
    --hidden-import "uvicorn.logging" \
    --hidden-import "uvicorn.loops" \
    --hidden-import "uvicorn.loops.auto" \
    --hidden-import "uvicorn.protocols" \
    --hidden-import "uvicorn.protocols.http" \
    --hidden-import "uvicorn.protocols.http.auto" \
    --hidden-import "uvicorn.protocols.http.h11_impl" \
    --hidden-import "uvicorn.protocols.http.httptools_impl" \
    --hidden-import "uvicorn.lifespan" \
    --hidden-import "uvicorn.lifespan.on" \
    --hidden-import "multipart" \
    --hidden-import "python_multipart" \
    --exclude-module "onnxruntime" \
    --exclude-module "numpy" \
    --exclude-module "networkx" \
    --exclude-module "pymupdf4llm" \
    --exclude-module "pymupdf_layout" \
    --exclude-module "tkinter" \
    desktop_server.py
)

chmod +x "$DIST_TARGET/paperlens-backend"
if [ ! -x "$DIST_TARGET/paperlens-backend" ]; then
  echo "Error: Expected executable backend binary at $DIST_TARGET/paperlens-backend" >&2
  exit 1
fi

echo ""
echo "[4/5] Ensuring Electron dependencies & macOS icon..."
if [ ! -d "$DESKTOP_DIR/node_modules/electron" ]; then
  (
    cd "$DESKTOP_DIR"
    npm ci
  )
fi
if [ ! -f "$DESKTOP_DIR/assets/icon.icns" ]; then
  "$PYTHON_EXE" -X utf8 "$ROOT/tools/generate_icns.py"
fi

echo ""
echo "[5/5] Packaging macOS DMG (arch: $ARCH)..."
"$PYTHON_EXE" -X utf8 "$ROOT/tools/release_sources.py"

if [ -z "${CSC_LINK:-}" ] && [ -z "${APPLE_IDENTITY:-}" ]; then
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  echo "  - No CSC_LINK/APPLE_IDENTITY set; disabling code-signing auto-discovery (ad-hoc/unsigned DMG)."
elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  if [ -n "${APPLE_IDENTITY:-}" ] && [ -z "${CSC_NAME:-}" ]; then
    export CSC_NAME="$APPLE_IDENTITY"
  fi
  echo "  - Signing and Apple notarization credentials detected."
else
  if [ -n "${APPLE_IDENTITY:-}" ] && [ -z "${CSC_NAME:-}" ]; then
    export CSC_NAME="$APPLE_IDENTITY"
  fi
  echo "  - Code-signing credentials detected (notarization env vars incomplete; skipping notarization)."
fi

EB_ARGS=(--mac dmg "--${ARCH}" --publish never)
if [ "$ARCH" != "$HOST_ARCH" ]; then
  echo "  - Target arch ($ARCH) differs from host arch ($HOST_ARCH); clearing local electronDist override."
  EB_ARGS+=("-c.electronDist=")
fi

(
  cd "$DESKTOP_DIR"
  npx electron-builder "${EB_ARGS[@]}"
)

VERSION="$("$PYTHON_EXE" -c 'import json, pathlib, sys; print(json.loads(pathlib.Path(sys.argv[1]).read_text("utf-8"))["version"])' "$DESKTOP_DIR/package.json")"
DMG_NAME="PaperLens-${VERSION}-mac-${ARCH}.dmg"
SRC_NAME="PaperLens-Source-${VERSION}.zip"
SUMS_FILE="$ROOT/release/SHA256SUMS-${VERSION}-mac-${ARCH}.txt"

(
  cd "$ROOT/release"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$DMG_NAME" "$SRC_NAME" > "$SUMS_FILE"
  else
    sha256sum "$DMG_NAME" "$SRC_NAME" > "$SUMS_FILE"
  fi
)

echo ""
echo "============================================="
echo "Build completed. Distribute the DMG and matching source archive together."
echo "DMG:       $ROOT/release/$DMG_NAME"
echo "Source:    $ROOT/release/$SRC_NAME"
echo "Checksums: $SUMS_FILE"
echo "============================================="
