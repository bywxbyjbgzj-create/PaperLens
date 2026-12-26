"""Deterministically generate desktop/assets/icon.icns from desktop/assets/icon.png.

Uses PyMuPDF (already installed in backend/.venv) so no extra image library is required.
Produces standard Apple ICNS PNG icon chunks (ic07-ic14) using Apple's Retina slot sizes:
  - ic07: 128x128  (128x128@1x)
  - ic08: 256x256  (256x256@1x)
  - ic09: 512x512  (512x512@1x)
  - ic10: 1024x1024 (512x512@2x)
  - ic11: 32x32    (16x16@2x)
  - ic12: 64x64    (32x32@2x)
  - ic13: 256x256  (128x128@2x)
  - ic14: 512x512  (256x256@2x)
"""
from __future__ import annotations

import struct
from pathlib import Path

try:
    import pymupdf as fitz
except ImportError:
    import fitz  # type: ignore[no-redef]

ROOT = Path(__file__).resolve().parents[1]
SRC_PNG = ROOT / "desktop/assets/icon.png"
DST_ICNS = ROOT / "desktop/assets/icon.icns"

# (OSType chunk tag, pixel dimension) following Apple's ICNS PNG specification.
ICON_SLOTS: tuple[tuple[bytes, int], ...] = (
    (b"ic07", 128),
    (b"ic08", 256),
    (b"ic09", 512),
    (b"ic10", 1024),
    (b"ic11", 32),
    (b"ic12", 64),
    (b"ic13", 256),
    (b"ic14", 512),
)


def _render_rgba_png(src_path: Path, size: int) -> bytes:
    """Render src_path onto a transparent size x size RGBA PNG using PyMuPDF."""
    doc = fitz.open()
    try:
        page = doc.new_page(width=size, height=size)
        page.insert_image(page.rect, filename=str(src_path))
        pix = page.get_pixmap(dpi=72, colorspace=fitz.csRGB, alpha=True)
        if pix.width != size or pix.height != size:
            raise RuntimeError(f"Expected {size}x{size} pixmap, got {pix.width}x{pix.height}")
        return pix.tobytes("png")
    finally:
        doc.close()


def build_icns(src_path: Path = SRC_PNG, dst_path: Path = DST_ICNS) -> Path:
    if not src_path.is_file():
        raise FileNotFoundError(f"Source icon not found: {src_path}")

    png_cache: dict[int, bytes] = {}
    chunks: list[bytes] = []
    for tag, size in ICON_SLOTS:
        if len(tag) != 4:
            raise ValueError(f"Invalid ICNS chunk tag: {tag!r}")
        if size not in png_cache:
            png_cache[size] = _render_rgba_png(src_path, size)
        payload = png_cache[size]
        chunks.append(tag + struct.pack(">I", 8 + len(payload)) + payload)

    body = b"".join(chunks)
    total_size = 8 + len(body)
    icns_data = b"icns" + struct.pack(">I", total_size) + body

    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_bytes(icns_data)
    return dst_path


def main() -> int:
    out = build_icns()
    print(f"Generated {out} ({out.stat().st_size:,} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
