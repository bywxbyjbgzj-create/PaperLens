"""Collect distribution notices and build the two source archives, without user data."""
from __future__ import annotations

import hashlib
import json
import re
import sys
import urllib.request
from importlib import metadata
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "release"
LEGAL = ROOT / "backend/build/legal"
VERSION = json.loads((ROOT / "desktop/package.json").read_text())["version"]
ARCHIVES = {
    "pymupdf-2.2.tar.gz": (
        "https://files.pythonhosted.org/packages/a9/c5/25a5e7d63224bece0196207ab3e8f300abcd079051a79447be370d387e02/pymupdf-2.2.tar.gz",
        "593ad37f814496e359dea5c4d7532856842988bf35320cb3e25d03e9438ae236"),
    "mupdf-1.28.6-source.tar.gz": (
        "https://mupdf.com/downloads/archive/mupdf-1.28.6-source.tar.gz",
        "dc85000640a45d90ca9b77b061f6ca67cce0c4d4fbecf8819647baf573eef101"),
}


def verify_sources():
    if metadata.version("pymupdf") != "2.2":
        raise RuntimeError("Update PDF engine source versions and hashes before distribution")
    for name, (url, digest) in ARCHIVES.items():
        target = OUT / name
        if not target.is_file():
            local = ROOT / "vendor" / name
            if local.is_file():
                target = local
            else:
                with urllib.request.urlopen(url, timeout=180) as response:
                    data = response.read()
                if hashlib.sha256(data).hexdigest() != digest:
                    raise ValueError(f"Unexpected source download: {name}")
                target.write_bytes(data)
        with target.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError(f"Unexpected source archive: {target}")
        yield target


def collect_licenses():
    sections = ["PaperLens " + VERSION + " | Dependency notices (including build tools)"]
    def include(label, paths):
        paths = sorted(p for p in paths if p.is_file())
        if not paths:
            raise FileNotFoundError("Missing license: " + label)
        for path in paths:
            data = path.read_bytes()
            try:
                content = data.decode("utf-8-sig")
            except UnicodeDecodeError:
                content = data.decode("latin1")
            sections.append(f"{'=' * 72}\n{label} | {path.name}\n\n{content}")

    for project, packages in {
        "frontend": ["@fontsource/inter", "@fontsource/source-serif-4", "@fontsource/jetbrains-mono",
                     "react", "react-dom", "scheduler", "pdfjs-dist", "katex", "lucide-react",
                     "commander", "tailwindcss", "vite"],
        "desktop": ["electron", "electron-builder"],
    }.items():
        for name in packages:
            package = ROOT / project / "node_modules" / name
            version = json.loads((package / "package.json").read_text("utf-8"))["version"]
            include(f"{name} {version}", [*package.glob("LICENSE*"), *package.glob("NOTICE*")])
    include("Adobe CMaps, Foxit and Liberation", (ROOT / "frontend/public/pdfjs").rglob("LICENSE*"))

    # Select packages from PyInstaller's actual analysis, not every local Python package.
    analysis = (ROOT / "backend/build/pyinstaller/paperlens-backend/Analysis-00.toc").read_text("utf-8")
    paths = analysis.replace(chr(92) * 2, "/").lower()
    requirements = []
    for dist in sorted(metadata.distributions(), key=lambda d: d.name.lower()):
        files = dist.files or []
        if not any("/site-packages/" + str(f).replace(chr(92), "/").lower() + "'" in paths
                   for f in files if f.suffix in (".py", ".pyd", ".dll", ".so", ".dylib")) and dist.name.lower() not in (
                       "pyinstaller", "pyinstaller-hooks-contrib", "pywin32-ctypes", "pefile", "altgraph", "macholib"):
            continue
        requirements.append(f"{dist.name}=={dist.version}")
        include(f"{dist.name} {dist.version}", [dist.locate_file(f) for f in files
                if ".dist-info/" in str(f) and re.match(r"^(licen[cs]e|copying|notice|gnu_affero)", f.name, re.I)])
    if "pymupdf==2.2" not in requirements or not any(r.startswith("fastapi==") for r in requirements):
        raise RuntimeError("Unrecognized backend analysis. Inspect distribution licenses manually.")

    base = Path(sys.base_prefix)
    py_license_candidates = [
        base / "LICENSE_PYTHON.txt",
        base / "LICENSE.txt",
        base / "License.txt",
        Path(sys.prefix) / "LICENSE.txt",
    ]
    py_license_files = [p for p in py_license_candidates if p.is_file()]
    if py_license_files:
        include(f"CPython {sys.version.split()[0]}", py_license_files)
    else:
        sections.append(
            f"{'=' * 72}\nCPython {sys.version.split()[0]} | PSF License (fallback)\n\n"
            f"Python Software Foundation License Version 2\n"
            f"https://docs.python.org/3/license.html\n\n{sys.copyright}"
        )
    conda_meta = base / "conda-meta"
    if conda_meta.is_dir():
        internal_dir = ROOT / "backend/dist/paperlens-backend/_internal"
        runtime_libs = {
            p.name.lower()
            for ext in ("*.dll", "*.dylib", "*.so", "*.so.*")
            for p in internal_dir.glob(ext)
        }
        for record in sorted(conda_meta.glob("*.json")):
            info = json.loads(record.read_text("utf-8"))
            if any(Path(f).name.lower() in runtime_libs for f in info.get("files", [])):
                include(f"{info['name']} {info['version']} (runtime)",
                        (base / "pkgs" / record.stem / "info/licenses").rglob("*"))
    (LEGAL / "THIRD-PARTY-LICENSES.txt").write_text("\n\n".join(sections), encoding="utf-8")
    return "\n".join(requirements) + "\n"


def project_files():
    patterns = [
        ".gitignore", ".gitattributes", ".github/pull_request_template.md",
        ".github/workflows/ci.yml", ".github/workflows/release-mac.yml",
        "LICENSE", "LICENSE-MIT-legacy.txt",
        "NOTICE", "README.md", "SECURITY.md", "SOURCE.md", "THIRD-PARTY-NOTICES.md",
        "COMMERCIAL.md", "TRADEMARK.md", "CLA.md", "CONTRIBUTING.md",
        "build_desktop.ps1", "start.ps1", "update_frontend.ps1",
        "build_desktop.sh", "start.sh", "update_frontend.sh",
        "tools/release_sources.py", "tools/check_versions.py", "tools/bench_terms.py", "tools/generate_icns.py",
        "docs/assets/v200-*.png", "docs/CHANGELOG.md", "docs/使用说明书.md", "docs/术语包市场2.0.md", "docs/assets/selection-1.6.3.png", "docs/assets/term-market-2.png",
        "desktop/package*.json", "desktop/main.js", "desktop/preload.js", "desktop/platform_helpers.js", "desktop/static_resolver.js",
        "desktop/assets/icon.ico", "desktop/assets/icon.png", "desktop/assets/icon.icns",
        "desktop/build/entitlements.mac.plist", "desktop/tests/desktop.test.mjs",
        "backend/desktop_server.py", "backend/requirements.txt", "backend/app/**/*.py", "backend/app/extensions/*.json",
        "backend/tests/conftest.py", "backend/tests/test_*.py",
        "frontend/package*.json", "frontend/index.html",
        "frontend/tsconfig.json", "frontend/vite.config.ts", "frontend/src/**/*.ts",
        "frontend/src/components/marketplace/trial/*.json", "frontend/src/**/*.tsx", "frontend/src/**/*.css", "frontend/tests/*.mjs",
        "frontend/public/pdfjs/cmaps/*.bcmap", "frontend/public/pdfjs/**/LICENSE*",
        "frontend/public/pdfjs/standard_fonts/*.ttf", "frontend/public/pdfjs/standard_fonts/*.pfb",
    ]
    for pattern in patterns:
        matches = sorted(ROOT.glob(pattern))
        if not matches:
            raise FileNotFoundError(pattern)
        for p in matches:
            if not p.resolve().is_relative_to(ROOT) or p.is_symlink() or not p.is_file():
                raise ValueError(p)
            yield p


def main():
    OUT.mkdir(exist_ok=True)
    LEGAL.mkdir(parents=True, exist_ok=True)
    archives = list(verify_sources())
    requirements = collect_licenses()
    source = LEGAL / "PaperLens-Source.zip"
    for target in [source, OUT / f"PaperLens-Source-{VERSION}.zip"]:
        with ZipFile(target, "w", compression=ZIP_DEFLATED) as z:
            for path in project_files():
                z.write(path, path.relative_to(ROOT).as_posix())
            z.writestr("backend/requirements-build.txt", requirements)
            z.write(LEGAL / "THIRD-PARTY-LICENSES.txt", "THIRD-PARTY-LICENSES.txt")
            if target != source:
                for path in archives:
                    z.write(path, "vendor/" + path.name, compress_type=ZIP_STORED)
        print(f"Created {target.name} ({target.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
