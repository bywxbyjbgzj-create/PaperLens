const path = require('path')

const DANGEROUS_WIN_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.js',
  '.mjs',
  '.cjs',
  '.msi',
  '.scr',
  '.com',
  '.hta',
  '.pif',
  '.reg',
  '.wsf',
  '.wsh',
])

const DANGEROUS_MAC_EXTENSIONS = new Set([
  '.app',
  '.command',
  '.sh',
  '.zsh',
  '.bash',
  '.csh',
  '.ksh',
  '.scpt',
  '.scptd',
  '.applescript',
  '.workflow',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.osx',
  '.terminal',
  '.action',
  '.prefpane',
  '.kext',
  '.plugin',
])

const MAC_BUNDLE_EXTENSIONS = new Set([
  '.app',
  '.workflow',
  '.scptd',
  '.action',
  '.pkg',
  '.mpkg',
  '.prefpane',
  '.kext',
  '.plugin',
])

function splitPathSegments(targetPath) {
  return String(targetPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
}

function isDangerousOpenTarget(targetPath, isDirectory, platform = process.platform) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return false
  }
  const segments = splitPathSegments(targetPath.trim())
  if (segments.length === 0) {
    return false
  }
  const basename = segments[segments.length - 1]
  const ext = path.posix.extname(basename).toLowerCase()

  if (platform === 'win32') {
    if (isDirectory) return false
    return DANGEROUS_WIN_EXTENSIONS.has(ext)
  }

  if (platform === 'darwin') {
    const ancestors = segments.slice(0, -1)
    if (ancestors.some((seg) => seg.toLowerCase().endsWith('.app'))) {
      return true
    }
    if (isDirectory) {
      return MAC_BUNDLE_EXTENSIONS.has(ext)
    }
    return DANGEROUS_MAC_EXTENSIONS.has(ext)
  }

  if (isDirectory) {
    return false
  }
  return DANGEROUS_MAC_EXTENSIONS.has(ext)
}

function getInstallDir(platform, resourcesPath) {
  if (typeof resourcesPath !== 'string' || !resourcesPath) {
    return ''
  }
  if (platform === 'darwin') {
    const normalized = resourcesPath.replace(/\\/g, '/').replace(/\/+$/, '')
    if (/\.app\/contents\/resources$/i.test(normalized)) {
      return path.posix.dirname(path.posix.dirname(normalized))
    }
    return path.posix.dirname(normalized)
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  return pathApi.dirname(resourcesPath)
}

function getProtectedDataDirRoots(platform, { resourcesPath, env = {} } = {}) {
  let roots
  if (platform === 'win32') {
    roots = [
      resourcesPath ? path.win32.dirname(resourcesPath) : null,
      env.SystemRoot,
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
    ]
  } else if (platform === 'darwin') {
    const normalizedResources =
      typeof resourcesPath === 'string' && resourcesPath
        ? resourcesPath.replace(/\\/g, '/').replace(/\/+$/, '')
        : ''
    roots = [
      getInstallDir('darwin', resourcesPath),
      normalizedResources ? path.posix.dirname(normalizedResources) : null,
      '/System',
      '/Library',
      '/Applications',
      '/usr',
      '/bin',
      '/sbin',
      '/etc',
      '/private/etc',
    ]
  } else {
    const normalizedResources =
      typeof resourcesPath === 'string' && resourcesPath
        ? resourcesPath.replace(/\\/g, '/').replace(/\/+$/, '')
        : ''
    roots = [
      normalizedResources ? path.posix.dirname(normalizedResources) : null,
      '/usr',
      '/bin',
      '/sbin',
      '/etc',
    ]
  }
  return Array.from(new Set(roots.filter(Boolean)))
}

function resolveWindowIcon(assetsDir, platform = process.platform) {
  return path.join(assetsDir, platform === 'win32' ? 'icon.ico' : 'icon.png')
}

function buildMacMenuTemplate(appName, { onOpenDocs, onOpenDataDir } = {}) {
  return [
    {
      label: appName || 'PaperLens',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [{ role: 'togglefullscreen' }],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'close' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'User Guide',
          click: typeof onOpenDocs === 'function' ? onOpenDocs : undefined,
        },
        {
          label: 'Open Data Folder',
          click: typeof onOpenDataDir === 'function' ? onOpenDataDir : undefined,
        },
      ],
    },
  ]
}

module.exports = {
  DANGEROUS_WIN_EXTENSIONS,
  DANGEROUS_MAC_EXTENSIONS,
  MAC_BUNDLE_EXTENSIONS,
  isDangerousOpenTarget,
  getInstallDir,
  getProtectedDataDirRoots,
  resolveWindowIcon,
  buildMacMenuTemplate,
}
