const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, shell } = require('electron')
const { spawn, execSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')
const { resolveStaticDir: resolveStaticDirWithOverride } = require('./static_resolver')
const {
  isDangerousOpenTarget,
  getInstallDir,
  getProtectedDataDirRoots,
  resolveWindowIcon,
  buildMacMenuTemplate,
} = require('./platform_helpers')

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
let registeredHeaderHookPort = null
const authToken = crypto.randomBytes(32).toString('base64url')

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
  if (process.env.PAPERLENS_DATA_DIR) {
    const isolated = path.resolve(process.env.PAPERLENS_DATA_DIR)
    fs.mkdirSync(isolated, { recursive:true })
    return isolated
  }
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
  } catch (err) {
    writeLog(`Failed to read desktop settings: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (!chosen) {
    chosen = process.platform === 'win32' && fs.existsSync('D:\\')
      ? 'D:\\PaperLensData'
      : path.join(app.getPath('userData'), 'data')
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
      fs.writeFileSync(settingsPath, JSON.stringify({ dataDir: chosen }, null, 2), 'utf-8')
    } catch (err) {
      writeLog(`Failed to write desktop settings: ${err instanceof Error ? err.message : String(err)}`)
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
    } catch (err) {
      writeLog(`Failed to migrate legacy dataDir: ${err instanceof Error ? err.message : String(err)}`)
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

// Chromium partitions localStorage by origin. On a 1.x upgrade the only
// record of the last loopback port is the launch line in the library log.
function previousPort(dataDir) {
  if (!app.isPackaged || process.env.PAPERLENS_DATA_DIR) return 0
  try {
    const settings = JSON.parse(fs.readFileSync(getDesktopSettingsPath(), 'utf8'))
    const valid = port => Number.isInteger(port) && port >= 1024 && port <= 65535
    if (valid(settings.loopbackPort)) return settings.loopbackPort
    const log = path.join(dataDir, 'desktop.log')
    const fd = fs.openSync(log, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const tail = Buffer.alloc(Math.min(size, 256 * 1024))
      fs.readSync(fd, tail, 0, tail.length, size - tail.length)
      const launches = tail.toString().matchAll(/^\[[^\r\n]+\] Spawning backend: .*? --host 127\.0\.0\.1 --port (\d+) \| DATA=/gm)
      const port = Number(Array.from(launches).pop()?.[1])
      return valid(port) ? port : 0
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return 0
  }
}

function rememberPort(port) {
  if (!app.isPackaged || process.env.PAPERLENS_DATA_DIR) return
  const file = getDesktopSettingsPath()
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (settings.loopbackPort === port) return
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ...settings, loopbackPort: port }))
    fs.renameSync(file + '.tmp', file)
  } catch (error) {
    writeLog('Cannot save loopback port: ' + error.message)
  }
}

function findFreePort(preferred = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(preferred, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 18420
      server.close(() => resolve(port))
    })
  })
}

const MAX_LOG_BYTES = 5 * 1024 * 1024

function redactLogText(input) {
  return String(input ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, 'sk-[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED]')
    .replace(/(Zotero-API-Key['":\s=]+)[A-Za-z0-9_-]{8,}/gi, '$1[REDACTED]')
    .replace(/(\/keys\/)[A-Za-z0-9_-]{10,}/gi, '$1[REDACTED]')
    .replace(/(api[_-]?key['":\s=]+)[A-Za-z0-9_-]{12,}/gi, '$1[REDACTED]')
}

function writeLog(msg) {
  const line = `[${new Date().toISOString()}] ${redactLogText(msg)}`
  try {
    if (!logStream && activeDataDir) {
      const logPath = path.join(activeDataDir, 'desktop.log')
      try {
        if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
          fs.renameSync(logPath, `${logPath}.1`)
        }
      } catch (rotErr) {
        console.error(`[log-rotate] failed: ${redactLogText(rotErr instanceof Error ? rotErr.message : String(rotErr))}`)
      }
      logStream = fs.createWriteStream(logPath, { flags: 'a' })
    }
    if (logStream) {
      logStream.write(`${line}\n`)
    } else {
      console.error(line)
    }
  } catch (err) {
    console.error(`[writeLog] failed: ${redactLogText(err instanceof Error ? err.message : String(err))} | ${line}`)
  }
}

function waitForBackendHealth(port, timeoutMs = 25000, maxConsecutiveHttpErrors = 5) {
  const startedAt = Date.now()
  let consecutiveHttpErrors = 0
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (backendProc && backendProc.exitCode !== null) {
        reject(new Error(`后端服务提前退出（退出码 ${backendProc.exitCode}）`))
        return
      }
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        res.resume()
        if (res.statusCode === 200) {
          consecutiveHttpErrors = 0
          resolve()
        } else {
          consecutiveHttpErrors += 1
          if (consecutiveHttpErrors >= maxConsecutiveHttpErrors || Date.now() - startedAt > timeoutMs) {
            reject(new Error(`后端健康检查异常（HTTP ${res.statusCode}）`))
          } else {
            setTimeout(probe, 250)
          }
        }
      })
      req.on('error', () => {
        consecutiveHttpErrors = 0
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
    PAPERLENS_INSTALL_DIR: getInstallDir(process.platform, process.resourcesPath),
    PAPERLENS_STATIC_DIR: staticDir,
    PAPERLENS_STATIC_SOURCE: staticSource,
    PAPERLENS_OVERRIDE_BUILT_AT: overrideBuiltAt,
    PAPERLENS_PORT: String(port),
    PAPERLENS_AUTH_TOKEN: authToken,
    PYTHONUNBUFFERED: '1',
  }

  let cmd
  let args
  let cwd
  if (app.isPackaged) {
    const exePath = path.join(process.resourcesPath, 'backend', process.platform === 'win32' ? 'paperlens-backend.exe' : 'paperlens-backend')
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
  const child = backendProc
  if (!child || child.killed) return
  const pid = child.pid
  backendProc = null
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${pid} /t /f`, { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGTERM')
      const fallbackTimer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        try {
          process.kill(pid, 0)
          process.kill(pid, 'SIGKILL')
        } catch (err) {
          if (!err || err.code !== 'ESRCH') {
            writeLog(`stopBackend SIGKILL failed (pid=${pid}): ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }, 1500)
      child.once('exit', () => clearTimeout(fallbackTimer))
      fallbackTimer.unref?.()
    }
  } catch (err) {
    if (!err || err.code !== 'ESRCH') {
      writeLog(`stopBackend failed (pid=${pid}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

function handleTerminationSignal() {
  if (!isQuitting) {
    isQuitting = true
    stopBackend()
    logStream?.end()
  }
  app.exit(0)
}

process.once('SIGINT', handleTerminationSignal)
process.once('SIGTERM', handleTerminationSignal)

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
  } catch (err) {
    writeLog(`Failed to load window state: ${err instanceof Error ? err.message : String(err)}`)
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
  } catch (err) {
    writeLog(`Failed to save window state: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function createMainWindow(port) {
  const state = loadWindowState()
  const assetsDir = path.join(__dirname, 'assets')
  const iconPath = resolveWindowIcon(assetsDir, process.platform)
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
      sandbox: true,
    },
  })

  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMacMenuTemplate(app.name || 'PaperLens', {
          onOpenDocs: () => {
            const docs = resolveDocsPath()
            if (docs) {
              void shell.openPath(docs)
            } else if (activeDataDir) {
              void shell.openPath(activeDataDir)
            }
          },
          onOpenDataDir: () => {
            if (activeDataDir) {
              void shell.openPath(activeDataDir)
            }
          },
        }),
      ),
    )
    if (!app.isPackaged && app.dock) {
      const dockIconPath = path.join(assetsDir, 'icon.png')
      if (fs.existsSync(dockIconPath)) {
        app.dock.setIcon(dockIconPath)
      }
    }
  } else {
    Menu.setApplicationMenu(null)
  }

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
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      writeLog(`Rejected invalid URL in setWindowOpenHandler: ${String(url).slice(0, 120)}`)
      return { action: 'deny' }
    }
    if (parsed.origin === `http://127.0.0.1:${port}`) {
      return { action: 'allow' }
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      void shell.openExternal(parsed.href)
    } else {
      writeLog(`Rejected disallowed URL scheme in setWindowOpenHandler: ${parsed.protocol}`)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, targetUrl) => {
    let parsed
    try {
      parsed = new URL(targetUrl)
    } catch {
      event.preventDefault()
      writeLog(`Rejected invalid URL in will-navigate: ${String(targetUrl).slice(0, 120)}`)
      return
    }
    if (parsed.origin === `http://127.0.0.1:${port}`) {
      return
    }
    event.preventDefault()
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      writeLog(`Blocked navigation and opened externally: ${parsed.origin}`)
      void shell.openExternal(parsed.href)
    } else {
      writeLog(`Rejected disallowed URL scheme in will-navigate: ${parsed.protocol}`)
    }
  })

  if (registeredHeaderHookPort !== port) {
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
    win.webContents.session.webRequest.onBeforeSendHeaders(
      { urls: [`http://127.0.0.1:${port}/api/*`, `http://localhost:${port}/api/*`] },
      (details, callback) => {
        const requestHeaders = { ...details.requestHeaders }
        let pathname = ''
        try {
          pathname = new URL(details.url).pathname
        } catch {
          callback({ requestHeaders })
          return
        }
        if (pathname === '/api/health') {
          callback({ requestHeaders })
          return
        }
        let originKey = null
        let tokenKey = null
        for (const key of Object.keys(requestHeaders)) {
          const lower = key.toLowerCase()
          if (lower === 'origin') originKey = key
          else if (lower === 'x-paperlens-token') tokenKey = key
        }
        if (originKey !== null) {
          const originVal = String(requestHeaders[originKey] ?? '').trim()
          if (!allowedOrigins.has(originVal)) {
            callback({ requestHeaders })
            return
          }
        }
        if (tokenKey === null) {
          requestHeaders['X-PaperLens-Token'] = authToken
        }
        callback({ requestHeaders })
      },
    )
    registeredHeaderHookPort = port
  }

  try {
    await win.webContents.session.cookies.set({
      url: `http://127.0.0.1:${port}`,
      name: 'paperlens_token',
      value: authToken,
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
    })
  } catch (err) {
    writeLog(`Failed to set paperlens_token cookie: ${err instanceof Error ? err.message : String(err)}`)
  }

  mainWindow = win
  void win.loadURL(`http://127.0.0.1:${port}/?launch=${crypto.randomUUID()}`)
  return win
}

function registerIpcHandlers() {
  const restart = () => {
    isQuitting = true
    stopBackend()
    logStream?.end()
    setImmediate(() => {
      app.relaunch()
      app.exit(0)
    })
    return { ok: true }
  }
  ipcMain.handle('desktop:relaunch', restart)
  ipcMain.handle('dialog:selectFile', async () => {
    const r = await dialog.showOpenDialog(mainWindow ?? undefined, {
      properties:['openFile'], filters:[{name:'PaperLens ZIP',extensions:['zip']}]
    })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('desktop:previous', () => {
    if (!app.isPackaged || process.env.PAPERLENS_DATA_DIR) return null
    try { return JSON.parse(fs.readFileSync(getDesktopSettingsPath(),'utf8')).previousDataDir || null } catch { return null }
  })
  ipcMain.handle('desktop:openPrevious', async () => {
    try {
      const settingsPath = getDesktopSettingsPath()
      if (!fs.existsSync(settingsPath)) return { ok: false, error: 'Previous folder not recorded' }
      const old = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).previousDataDir
      if (!old || !fs.existsSync(old) || !fs.statSync(old).isDirectory()) {
        return { ok: false, error: 'Previous folder no longer exists' }
      }
      const errMsg = await shell.openPath(old)
      return errMsg ? { ok: false, error: errMsg } : { ok: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      writeLog(`desktop:openPrevious failed: ${msg}`)
      return { ok: false, error: msg }
    }
  })
  ipcMain.handle('desktop:setDataDir', (_event,{target,mode}) => {
    if (!app.isPackaged || process.env.PAPERLENS_DATA_DIR) throw Error('Development mode')
    const dest = fs.realpathSync(target)
    const current = fs.realpathSync(activeDataDir)
    const inside = (a,b) => {
      const rel = path.relative(a,b)
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep)
    }
    const forbidden = [
      current,
      ...getProtectedDataDirRoots(process.platform, {
        resourcesPath: process.resourcesPath,
        env: process.env,
      }),
    ]
    if (inside(dest,current) || forbidden.some(p=>p && inside(p,dest)) ||
        (process.platform==='win32' && dest.length>=220) ||
        !fs.lstatSync(path.join(dest,'paperlens.db')).isFile() ||
        !['migrate','switch'].includes(mode) ||
        (mode==='migrate' && !fs.existsSync(path.join(dest,'.paperlens-migrated-from.json')))) throw Error('Invalid directory')
    fs.accessSync(dest,fs.constants.W_OK)
    const file = getDesktopSettingsPath()
    const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {}
    fs.writeFileSync(file+'.tmp',JSON.stringify({...settings,dataDir:dest,previousDataDir:current}))
    fs.renameSync(file+'.tmp',file)
    restart()
  })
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
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return
    }
    if (!activeDataDir) {
      writeLog('Rejected shell:openPath: activeDataDir is not initialized')
      return
    }
    const resolvedTarget = path.resolve(targetPath.trim())
    const resolvedBase = path.resolve(activeDataDir)
    if (!fs.existsSync(resolvedTarget)) {
      writeLog(`Rejected shell:openPath: path does not exist: ${resolvedTarget}`)
      return
    }
    let realTarget
    let realBase
    let stat
    try {
      realTarget = fs.realpathSync(resolvedTarget)
      realBase = fs.realpathSync(resolvedBase)
      stat = fs.statSync(realTarget)
    } catch (err) {
      writeLog(`Rejected shell:openPath: stat/realpath failed for ${resolvedTarget}: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
    const normBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase
    const basePrefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep
    if (normTarget !== normBase && !normTarget.startsWith(basePrefix)) {
      writeLog(`Rejected shell:openPath outside activeDataDir: ${realTarget}`)
      return
    }
    if (isDangerousOpenTarget(realTarget, stat.isDirectory(), process.platform)) {
      writeLog(`Rejected shell:openPath for dangerous target: ${realTarget}`)
      return
    }
    const errMsg = await shell.openPath(realTarget)
    if (errMsg) {
      writeLog(`shell:openPath failed for ${realTarget}: ${errMsg}`)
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
    platform: process.platform,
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
    activePort = await findFreePort(previousPort(activeDataDir)).catch(() => findFreePort())
    startBackend(activeDataDir, activeStaticInfo, activePort)
    await waitForBackendHealth(activePort)
    rememberPort(activePort)
    await createMainWindow(activePort)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    writeLog(`Startup failed: ${msg}`)
    dialog.showErrorBox('PaperLens 启动失败', `${msg}\n\n数据目录：${activeDataDir}`)
    stopBackend()
    app.quit()
  }
})

app.on('activate', () => {
  if (!isQuitting && activePort) {
    if (BrowserWindow.getAllWindows().length === 0) void createMainWindow(activePort)
    else mainWindow?.show()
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
