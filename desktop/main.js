const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, shell } = require('electron')
const { spawn, execSync } = require('child_process')
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')
const { resolveStaticDir: resolveStaticDirWithOverride } = require('./static_resolver')

const REPO_ROOT = path.resolve(__dirname, '..')
const DEV_BACKEND_PYTHON = path.join(
  REPO_ROOT,
  'backend',
  '.venv',
  process.platform === 'win32' ? 'Scripts' : 'bin',
  process.platform === 'win32' ? 'python.exe' : 'python',
)
const DEV_BACKEND_SCRIPT = path.join(REPO_ROOT, 'backend', 'desktop_server.py')
const DEV_LEGACY_DATA = path.join(REPO_ROOT, 'backend', 'data')

let mainWindow = null
let backendProc = null
let activeDataDir = null
let activeStaticInfo = { staticDir: null, source: 'builtin', builtAt: null }
let activePort = null
let logStream = null
let isQuitting = false

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
}

function getDesktopSettingsPath() {
  return path.join(app.getPath('userData'), 'desktop-settings.json')
}

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function copyDirIfMissing(src, dst) {
  if (!fs.existsSync(src)) return
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name)
    const dstPath = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      copyDirIfMissing(srcPath, dstPath)
    } else if (!fs.existsSync(dstPath)) {
      fs.copyFileSync(srcPath, dstPath)
    }
  }
}

function resolveDataDir() {
  if (!app.isPackaged) {
    fs.mkdirSync(DEV_LEGACY_DATA, { recursive: true })
    return DEV_LEGACY_DATA
  }

  const settingsPath = getDesktopSettingsPath()
  let chosen = null
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
      if (parsed && typeof parsed.dataDir === 'string' && parsed.dataDir.trim()) {
        chosen = parsed.dataDir.trim()
      }
    }
  } catch {
    // ignore malformed settings
  }

  if (!chosen) {
    chosen = fs.existsSync('D:\\')
      ? 'D:\\PaperLensData'
      : path.join(app.getPath('userData'), 'data')
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
      fs.writeFileSync(settingsPath, JSON.stringify({ dataDir: chosen }, null, 2), 'utf-8')
    } catch {
      // ignore write failure
    }
  }

  fs.mkdirSync(chosen, { recursive: true })

  // One-time safe migration from dev backend/data if packaged dataDir is brand new
  const targetDb = path.join(chosen, 'paperlens.db')
  const legacyDb = path.join(DEV_LEGACY_DATA, 'paperlens.db')
  if (!fs.existsSync(targetDb) && fs.existsSync(legacyDb)) {
    try {
      fs.copyFileSync(legacyDb, targetDb)
      copyDirIfMissing(path.join(DEV_LEGACY_DATA, 'pdfs'), path.join(chosen, 'pdfs'))
    } catch {
      // non-fatal
    }
  }

  return chosen
}

function resolveStaticDir(dataDir) {
  return resolveStaticDirWithOverride({
    dataDir,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    devDistDir: path.join(__dirname, '..', 'frontend', 'dist'),
    log: writeLog,
  })
}

function resolveDocsPath() {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'docs', '使用说明书.md'),
        path.join(process.resourcesPath, 'README.md'),
      ]
    : [
        path.join(__dirname, '..', 'docs', '使用说明书.md'),
        path.join(__dirname, '..', 'README.md'),
      ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 18420
      server.close(() => resolve(port))
    })
  })
}

function redactLogText(input) {
  return String(input ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, 'sk-[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED]')
    .replace(/(Zotero-API-Key['":\s=]+)[A-Za-z0-9_-]{8,}/gi, '$1[REDACTED]')
    .replace(/(\/keys\/)[A-Za-z0-9_-]{10,}/gi, '$1[REDACTED]')
}

function writeLog(msg) {
  try {
    if (!logStream && activeDataDir) {
      logStream = fs.createWriteStream(path.join(activeDataDir, 'desktop.log'), { flags: 'a' })
    }
    if (logStream) {
      logStream.write(`[${new Date().toISOString()}] ${redactLogText(msg)}\n`)
    }
  } catch {
    // ignore logging failures
  }
}

function waitForBackendHealth(port, timeoutMs = 25000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (backendProc && backendProc.exitCode !== null) {
        reject(new Error(`后端服务提前退出（退出码 ${backendProc.exitCode}）`))
        return
      }
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        res.resume()
        if (res.statusCode === 200) {
          resolve()
        } else if (Date.now() - startedAt > timeoutMs) {
          reject(new Error(`后端健康检查异常（HTTP ${res.statusCode}）`))
        } else {
          setTimeout(probe, 250)
        }
      })
      req.on('error', () => {
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error('本地后端启动超时，请查看数据目录下的 desktop.log'))
        } else {
          setTimeout(probe, 250)
        }
      })
      req.setTimeout(1200, () => req.destroy())
    }
    probe()
  })
}

function startBackend(dataDir, staticInfo, port) {
  const staticDir = typeof staticInfo === 'string' ? staticInfo : staticInfo.staticDir
  const staticSource = typeof staticInfo === 'object' && staticInfo.source ? staticInfo.source : 'builtin'
  const overrideBuiltAt = typeof staticInfo === 'object' && staticInfo.builtAt ? staticInfo.builtAt : ''
  const env = {
    PAPERLENS_CATALOG_URL: 'https://raw.githubusercontent.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main/catalog.json',
    PAPERLENS_CATALOG_KEY: 'bye6mk6J3Shqt0Sdhj/aX14yoje1gOmD4vaaR+uypKo=',
    ...process.env,
    PAPERLENS_DATA_DIR: dataDir,
    PAPERLENS_STATIC_DIR: staticDir,
    PAPERLENS_STATIC_SOURCE: staticSource,
    PAPERLENS_OVERRIDE_BUILT_AT: overrideBuiltAt,
    PAPERLENS_PORT: String(port),
    PYTHONUNBUFFERED: '1',
  }

  let cmd
  let args
  let cwd
  if (app.isPackaged) {
    const exePath = path.join(process.resourcesPath, 'backend', 'paperlens-backend.exe')
    if (!fs.existsSync(exePath)) {
      throw new Error(`未找到内置后端程序：${exePath}`)
    }
    cmd = exePath
    args = ['--host', '127.0.0.1', '--port', String(port)]
    cwd = path.dirname(exePath)
  } else {
    cmd = DEV_BACKEND_PYTHON
    args = [DEV_BACKEND_SCRIPT, '--host', '127.0.0.1', '--port', String(port)]
    cwd = path.dirname(DEV_BACKEND_SCRIPT)
  }

  writeLog(`Spawning backend: ${cmd} ${args.join(' ')} | DATA=${dataDir} | STATIC=${staticDir}`)
  const child = spawn(cmd, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d) => writeLog(`[stdout] ${d.toString().trim()}`))
  child.stderr?.on('data', (d) => writeLog(`[stderr] ${d.toString().trim()}`))
  child.on('exit', (code) => writeLog(`Backend exited with code ${code}`))
  backendProc = child
  return child
}

function stopBackend() {
  if (!backendProc || backendProc.killed) return
  const pid = backendProc.pid
  backendProc = null
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${pid} /t /f`, { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch {
    // already exited
  }
}

function loadWindowState() {
  const defaults = { width: 1380, height: 880, isMaximized: false }
  try {
    const p = getWindowStatePath()
    if (!fs.existsSync(p)) return defaults
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'))
    return {
      width: Math.max(960, Number(data.width) || 1380),
      height: Math.max(640, Number(data.height) || 880),
      x: typeof data.x === 'number' ? data.x : undefined,
      y: typeof data.y === 'number' ? data.y : undefined,
      isMaximized: Boolean(data.isMaximized),
    }
  } catch {
    return defaults
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return
  try {
    const isMaximized = win.isMaximized()
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds()
    fs.writeFileSync(
      getWindowStatePath(),
      JSON.stringify({ ...bounds, isMaximized }, null, 2),
      'utf-8',
    )
  } catch {
    // ignore
  }
}

function createMainWindow(port) {
  const state = loadWindowState()
  const iconPath = path.join(__dirname, 'assets', 'icon.ico')
  const bg = nativeTheme.shouldUseDarkColors ? '#191816' : '#FAF9F5'

  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 640,
    title: 'PaperLens',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: bg,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  Menu.setApplicationMenu(null)

  if (state.isMaximized) {
    win.maximize()
  }

  win.once('ready-to-show', () => {
    win.show()
  })

  win.on('close', () => {
    saveWindowState(win)
  })

  win.on('closed', () => {
    mainWindow = null
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${port}`)) {
      return { action: 'allow' }
    }
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  void win.loadURL(`http://127.0.0.1:${port}/`)
  mainWindow = win
  return win
}

function registerIpcHandlers() {
  ipcMain.handle('dialog:selectDirectory', async (_event, defaultPath, title) => {
    const res = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: typeof title === 'string' && title.trim() ? title : '选择文件夹',
      defaultPath: typeof defaultPath === 'string' && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory'],
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  ipcMain.handle('shell:openPath', async (_event, targetPath) => {
    if (typeof targetPath === 'string' && targetPath.trim()) {
      await shell.openPath(targetPath)
    }
  })

  ipcMain.handle('shell:openLicenses', async () => {
    const base = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..')
    shell.showItemInFolder(path.join(base, 'NOTICE'))
  })

  ipcMain.handle('shell:openDocs', async () => {
    const docs = resolveDocsPath()
    if (docs) {
      await shell.openPath(docs)
    } else if (activeDataDir) {
      await shell.openPath(activeDataDir)
    }
  })

  ipcMain.handle('desktop:getInfo', () => ({
    version: app.getVersion(),
    dataDir: activeDataDir,
    docsPath: resolveDocsPath(),
    staticSource: activeStaticInfo.source,
    overrideBuiltAt: activeStaticInfo.builtAt,
  }))

  ipcMain.handle('desktop:resetFrontendOverride', () => {
    if (!activeDataDir) {
      return { ok: false, error: 'dataDir unavailable' }
    }
    const overrideDir = path.join(activeDataDir, 'frontend_override')
    if (fs.existsSync(overrideDir)) {
      fs.rmSync(overrideDir, { recursive: true, force: true })
    }
    writeLog('User reset frontend_override; relaunching PaperLens')
    isQuitting = true
    stopBackend()
    setImmediate(() => {
      app.relaunch()
      app.exit(0)
    })
    return { ok: true }
  })

  ipcMain.on('theme:setNative', (_event, theme) => {
    nativeTheme.themeSource = theme === 'dark' ? 'dark' : 'light'
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(theme === 'dark' ? '#191816' : '#FAF9F5')
    }
  })
}

app.whenReady().then(async () => {
  if (!gotLock) return
  registerIpcHandlers()

  activeDataDir = resolveDataDir()
  activeStaticInfo = resolveStaticDir(activeDataDir)

  try {
    activePort = await findFreePort()
    startBackend(activeDataDir, activeStaticInfo, activePort)
    await waitForBackendHealth(activePort)
    createMainWindow(activePort)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    writeLog(`Startup failed: ${msg}`)
    dialog.showErrorBox('PaperLens 启动失败', `${msg}\n\n数据目录：${activeDataDir}`)
    stopBackend()
    app.quit()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  if (!isQuitting) {
    isQuitting = true
    stopBackend()
    logStream?.end()
  }
})
