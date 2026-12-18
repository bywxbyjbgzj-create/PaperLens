$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$BackendDir = Join-Path $Root "backend"
$FrontendDir = Join-Path $Root "frontend"
$UvicornExe = Join-Path $BackendDir ".venv\Scripts\uvicorn.exe"

Write-Host "Starting PaperLens Backend (http://127.0.0.1:8000) & Frontend (http://127.0.0.1:5173)..." -ForegroundColor Cyan

$backendJob = Start-Process -FilePath $UvicornExe `
    -ArgumentList "app.main:app", "--host", "127.0.0.1", "--port", "8000" `
    -WorkingDirectory $BackendDir `
    -PassThru

$frontendJob = Start-Process -FilePath "npm.cmd" `
    -ArgumentList "run", "dev" `
    -WorkingDirectory $FrontendDir `
    -PassThru

Write-Host "Backend PID: $($backendJob.Id) | Frontend PID: $($frontendJob.Id)" -ForegroundColor Green
Write-Host "Open in browser: http://127.0.0.1:5173/" -ForegroundColor Yellow
