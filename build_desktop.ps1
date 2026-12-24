param(
    [switch]$SkipTests
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$FrontendDir = Join-Path $Root "frontend"
$BackendDir = Join-Path $Root "backend"
$DesktopDir = Join-Path $Root "desktop"
$PythonExe = Join-Path $BackendDir ".venv\Scripts\python.exe"
$PyInstallerExe = Join-Path $BackendDir ".venv\Scripts\pyinstaller.exe"

# PyInstaller resolves the interpreter's native runtime DLLs (libssl/libcrypto/sqlite3/ffi/...)
# from PATH; conda-based venvs keep them in the base env's Library\bin. Without them the frozen
# backend crashes on startup with 'ImportError: DLL load failed while importing _ssl'.
$PyVenvCfg = Join-Path $BackendDir ".venv\pyvenv.cfg"
if (Test-Path $PyVenvCfg) {
    $BaseHome = (Get-Content $PyVenvCfg -Encoding UTF8 | Where-Object { $_ -match '^\s*home\s*=' } | Select-Object -First 1) -replace '^\s*home\s*=\s*', ''
    if ($BaseHome) {
        $BaseHome = $BaseHome.Trim()
        foreach ($NativeDir in @((Join-Path $BaseHome "Library\bin"), $BaseHome, (Join-Path $BaseHome "Scripts"))) {
            if ((Test-Path $NativeDir) -and (($env:PATH -split ';') -notcontains $NativeDir)) {
                $env:PATH = "$NativeDir;$env:PATH"
            }
        }
    }
}

Write-Host "`n[0/5] Checking version consistency..." -ForegroundColor Cyan
& $PythonExe -X utf8 (Join-Path $Root "tools/check_versions.py")
if ($LASTEXITCODE -ne 0) { throw "Version consistency check failed with exit code $LASTEXITCODE" }

if ($SkipTests) {
    Write-Host "`n[1/5] Skipping automated tests (-SkipTests)." -ForegroundColor Yellow
} else {
    Write-Host "`n[1/5] Running automated checks..." -ForegroundColor Cyan
    Write-Host "  - Checking desktop/main.js syntax..." -ForegroundColor DarkCyan
    node --check (Join-Path $DesktopDir "main.js")
    if ($LASTEXITCODE -ne 0) { throw "node --check desktop/main.js failed with exit code $LASTEXITCODE" }

    Write-Host "  - Running backend tests (isolated process per file)..." -ForegroundColor DarkCyan
    $testFiles = Get-ChildItem -Path (Join-Path $BackendDir "tests") -Filter "test_*.py" -File | Sort-Object Name
    if (-not $testFiles) { throw "No backend test files found matching backend/tests/test_*.py" }
    Push-Location $BackendDir
    try {
        foreach ($testFile in $testFiles) {
            Write-Host "    > $($testFile.Name)" -ForegroundColor DarkGray
            & $PythonExe -X utf8 $testFile.FullName
            if ($LASTEXITCODE -ne 0) { throw "Backend test failed: $($testFile.Name) (exit code $LASTEXITCODE)" }
        }
    } finally {
        Pop-Location
    }

    Write-Host "  - Running frontend unit tests..." -ForegroundColor DarkCyan
    Push-Location $FrontendDir
    try {
        npm.cmd test
        if ($LASTEXITCODE -ne 0) { throw "Frontend tests failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

Write-Host "`n[2/5] Building Frontend (tsc + vite build)..." -ForegroundColor Cyan
Push-Location $FrontendDir
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Frontend build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

Write-Host "`n[3/5] Freezing Backend with PyInstaller..." -ForegroundColor Cyan
if (-not (Test-Path $PyInstallerExe)) {
    throw "PyInstaller not found at $PyInstallerExe. Install via: uv pip install --python `"$PythonExe`" pyinstaller"
}

Push-Location $BackendDir
try {
    $distTarget = Join-Path $BackendDir "dist\paperlens-backend"
    $workTarget = Join-Path $BackendDir "build\pyinstaller"
    if (Test-Path $distTarget) { Remove-Item -Recurse -Force $distTarget }
    if (Test-Path $workTarget) { Remove-Item -Recurse -Force $workTarget }

    & $PyInstallerExe `
        --noconfirm `
        --clean `
        --onedir `
        --noconsole `
        --name "paperlens-backend" `
        --workpath $workTarget `
        --distpath (Join-Path $BackendDir "dist") `
        --specpath (Join-Path $BackendDir "build") `
        --add-data "$FrontendDir/src/components/marketplace/trial;app/extensions/trial" `
        --add-data "$BackendDir/app/extensions/catalog.json;app/extensions" `
        --hidden-import "uvicorn.logging" `
        --hidden-import "uvicorn.loops" `
        --hidden-import "uvicorn.loops.auto" `
        --hidden-import "uvicorn.protocols" `
        --hidden-import "uvicorn.protocols.http" `
        --hidden-import "uvicorn.protocols.http.auto" `
        --hidden-import "uvicorn.protocols.http.h11_impl" `
        --hidden-import "uvicorn.protocols.http.httptools_impl" `
        --hidden-import "uvicorn.lifespan" `
        --hidden-import "uvicorn.lifespan.on" `
        --hidden-import "multipart" `
        --hidden-import "python_multipart" `
        --exclude-module "onnxruntime" `
        --exclude-module "numpy" `
        --exclude-module "networkx" `
        --exclude-module "pymupdf4llm" `
        --exclude-module "pymupdf_layout" `
        --exclude-module "tkinter" `
        desktop_server.py

    if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

Write-Host "`n[4/5] Ensuring Electron dependencies..." -ForegroundColor Cyan
Push-Location $DesktopDir
try {
    if (-not (Test-Path (Join-Path $DesktopDir "node_modules\electron"))) {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "Desktop npm install failed" }
    }

    Write-Host "`n[5/5] Packaging NSIS Installer (PaperLens Setup)..." -ForegroundColor Cyan
    & $PythonExe -X utf8 (Join-Path $Root "tools/release_sources.py")
    if ($LASTEXITCODE -ne 0) { throw "License collection or source packaging failed" }
    $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
    npm run dist
    if ($LASTEXITCODE -ne 0) { throw "electron-builder packaging failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

Write-Host "`n=============================================" -ForegroundColor Green
$version = (Get-Content (Join-Path $DesktopDir "package.json") -Raw | ConvertFrom-Json).version
$artifacts = @("PaperLens-Setup-$version.exe", "PaperLens-Source-$version.zip")
$checksums = foreach ($artifact in $artifacts) {
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Root "release/$artifact")).Hash.ToLowerInvariant()
    "$hash  $artifact"
}
$checksums | Set-Content -Encoding ascii -LiteralPath (Join-Path $Root "release/SHA256SUMS-$version.txt")
Write-Host "Build completed. Distribute the installer and matching source archive together." -ForegroundColor Green
Get-ChildItem -Path (Join-Path $Root "release") -Filter "PaperLens-Setup-*.exe" | ForEach-Object {
    $mb = [math]::Round($_.Length / 1MB, 1)
    Write-Host ("Installer: {0} ({1} MB)" -f $_.FullName, $mb) -ForegroundColor Green
}
Write-Host "=============================================`n" -ForegroundColor Green
