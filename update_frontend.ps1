param(
  [string]$DataDir = $(if (Test-Path "D:\") { "D:\PaperLensData" } else { Join-Path $env:APPDATA "PaperLens\data" }),
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$sw = [System.Diagnostics.Stopwatch]::StartNew()

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$FrontendDir = Join-Path $ProjectRoot "frontend"
$DistDir = Join-Path $FrontendDir "dist"

Write-Host "=== PaperLens 本机前端热更新 (API v1.9.9) ===" -ForegroundColor Cyan

if (-not $SkipBuild) {
  Write-Host "[1/4] 编译前端 (tsc + vite build)..." -ForegroundColor Yellow
  Push-Location $FrontendDir
  try {
    npm run build
    if ($LASTEXITCODE -ne 0) {
      throw "前端编译失败（退出码 $LASTEXITCODE）"
    }
  } finally {
    Pop-Location
  }
}

$IndexFile = Join-Path $DistDir "index.html"
if (-not (Test-Path $IndexFile)) {
  throw "未找到编译产物：$IndexFile"
}

if (-not (Test-Path $DataDir)) {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
}

$StagingDir = Join-Path $DataDir "frontend_override.staging"
$TargetDir = Join-Path $DataDir "frontend_override"
$BackupDir = Join-Path $DataDir "frontend_override.bak"

Write-Host "[2/4] 复制静态资源到暂存目录..." -ForegroundColor Yellow
if (Test-Path $StagingDir) { Remove-Item -Recurse -Force $StagingDir }
if (Test-Path $BackupDir) { Remove-Item -Recurse -Force $BackupDir }
New-Item -ItemType Directory -Force -Path $StagingDir | Out-Null
Copy-Item -Path (Join-Path $DistDir "*") -Destination $StagingDir -Recurse -Force

Write-Host "[3/4] 计算 SHA-256 校验清单 manifest.json..." -ForegroundColor Yellow
$filesMap = [ordered]@{}
$totalBytes = [int64]0
$resolvedStaging = (Resolve-Path $StagingDir).Path

$allFiles = Get-ChildItem -Path $StagingDir -File -Recurse | Sort-Object FullName
foreach ($f in $allFiles) {
  if ($f.Name -eq "manifest.json") { continue }
  $rel = $f.FullName.Substring($resolvedStaging.Length).TrimStart('\', '/').Replace('\', '/')
  $hash = (Get-FileHash -Path $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  $filesMap[$rel] = $hash
  $totalBytes += $f.Length
}

$builtAt = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
$manifestObj = [ordered]@{
  apiVersion = "1.9.9"
  appVersion = "1.9.9"
  builtAt    = $builtAt
  files      = $filesMap
}
$manifestJson = $manifestObj | ConvertTo-Json -Depth 5
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $StagingDir "manifest.json"), $manifestJson, $utf8NoBom)

Write-Host "[4/4] 原子切换 frontend_override..." -ForegroundColor Yellow
try {
  if (Test-Path $TargetDir) {
    Move-Item -Path $TargetDir -Destination $BackupDir -Force
  }
  Move-Item -Path $StagingDir -Destination $TargetDir -Force
  if (Test-Path $BackupDir) {
    Remove-Item -Recurse -Force $BackupDir
  }
} catch {
  if ((Test-Path $BackupDir) -and -not (Test-Path $TargetDir)) {
    Move-Item -Path $BackupDir -Destination $TargetDir -Force
  }
  throw
}

$sw.Stop()
$sizeMb = [Math]::Round($totalBytes / 1MB, 2)
$sec = [Math]::Round($sw.Elapsed.TotalSeconds, 2)
Write-Host ""
Write-Host ("热更包写入完成：{0} 个文件（{1} MB），耗时 {2} 秒" -f $filesMap.Count, $sizeMb, $sec) -ForegroundColor Green
Write-Host ("目标目录：{0}" -f $TargetDir) -ForegroundColor Green
Write-Host "请关闭并重新打开 PaperLens，使新前端生效（内置后端无需重新打包）。" -ForegroundColor Cyan
