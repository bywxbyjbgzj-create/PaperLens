import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const {
  DANGEROUS_WIN_EXTENSIONS,
  DANGEROUS_MAC_EXTENSIONS,
  MAC_BUNDLE_EXTENSIONS,
  isDangerousOpenTarget,
  getInstallDir,
  getProtectedDataDirRoots,
  resolveWindowIcon,
  buildMacMenuTemplate,
} = require('../platform_helpers.js')

test('extension sets include expected dangerous entries', () => {
  for (const ext of ['.exe', '.bat', '.cmd', '.ps1', '.vbs', '.js', '.mjs', '.cjs', '.msi', '.scr', '.com', '.hta', '.pif', '.reg', '.wsf', '.wsh']) {
    assert.equal(DANGEROUS_WIN_EXTENSIONS.has(ext), true, `missing win ext ${ext}`)
  }
  for (const ext of ['.app', '.command', '.sh', '.zsh', '.bash', '.csh', '.ksh', '.scpt', '.scptd', '.applescript', '.workflow', '.pkg', '.mpkg', '.dmg', '.osx', '.terminal', '.action', '.prefpane', '.kext', '.plugin']) {
    assert.equal(DANGEROUS_MAC_EXTENSIONS.has(ext), true, `missing mac ext ${ext}`)
  }
  for (const ext of ['.app', '.workflow', '.scptd', '.action', '.pkg', '.mpkg', '.prefpane', '.kext', '.plugin']) {
    assert.equal(MAC_BUNDLE_EXTENSIONS.has(ext), true, `missing mac bundle ext ${ext}`)
  }
})

test('isDangerousOpenTarget handles Windows targets', () => {
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\tool.exe', false, 'win32'), true)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\RUN.BAT', false, 'win32'), true)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\script.ps1', false, 'win32'), true)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\index.js', false, 'win32'), true)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\paper.pdf', false, 'win32'), false)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\notes.md', false, 'win32'), false)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\script.sh', false, 'win32'), false)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\pdfs', true, 'win32'), false)
  assert.equal(isDangerousOpenTarget('D:\\PaperLensData\\Fake.app', true, 'win32'), false)
})

test('isDangerousOpenTarget handles macOS files, bundles, and paths inside .app', () => {
  // Dangerous files
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/run.command', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/setup.sh', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/SCRIPT.ZSH', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/macro.scpt', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/installer.dmg', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/update.pkg', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/launch.terminal', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/foo.app', false, 'darwin'), true)

  // Dangerous bundles (directories)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Evil.app', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Evil.APP/', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Auto.workflow', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Script.scptd', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Action.action', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Bundle.pkg', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Multi.mpkg', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Prefs.prefpane', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Driver.kext', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Ext.plugin', true, 'darwin'), true)

  // Paths inside .app bundles
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Evil.app/Contents/MacOS', true, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Evil.app/Contents/MacOS/Evil', false, 'darwin'), true)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/Evil.app/Contents/Resources/paper.pdf', false, 'darwin'), true)

  // Safe targets
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/pdfs/paper.pdf', false, 'darwin'), false)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/pdfs/notes.md', false, 'darwin'), false)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/my.app.notes/paper.pdf', false, 'darwin'), false)
  assert.equal(isDangerousOpenTarget('/Users/alice/Data/pdfs', true, 'darwin'), false)
  assert.equal(isDangerousOpenTarget('', false, 'darwin'), false)
})

test('isDangerousOpenTarget handles other POSIX targets', () => {
  assert.equal(isDangerousOpenTarget('/home/alice/Data/run.sh', false, 'linux'), true)
  assert.equal(isDangerousOpenTarget('/home/alice/Data/paper.pdf', false, 'linux'), false)
  assert.equal(isDangerousOpenTarget('/home/alice/Data/pdfs', true, 'linux'), false)
})

test('getInstallDir resolves bundle root on darwin and dirname elsewhere', () => {
  assert.equal(
    getInstallDir('darwin', '/Applications/PaperLens.app/Contents/Resources'),
    '/Applications/PaperLens.app',
  )
  assert.equal(
    getInstallDir('darwin', '/Applications/PaperLens.app/Contents/Resources/'),
    '/Applications/PaperLens.app',
  )
  assert.equal(
    getInstallDir('darwin', '/Applications/PaperLens.app/contents/resources'),
    '/Applications/PaperLens.app',
  )
  assert.equal(
    getInstallDir('darwin', 'C:\\Applications\\PaperLens.app\\Contents\\Resources'),
    'C:/Applications/PaperLens.app',
  )
  assert.equal(
    getInstallDir('darwin', '/opt/paperlens/resources'),
    '/opt/paperlens',
  )
  assert.equal(
    getInstallDir('win32', 'C:\\Program Files\\PaperLens\\resources'),
    'C:\\Program Files\\PaperLens',
  )
  assert.equal(
    getInstallDir('linux', '/opt/paperlens/resources'),
    '/opt/paperlens',
  )
})

test('getProtectedDataDirRoots returns expected roots per platform without /var', () => {
  const winRoots = getProtectedDataDirRoots('win32', {
    resourcesPath: 'C:\\Program Files\\PaperLens\\resources',
    env: {
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    },
  })
  assert.deepEqual(winRoots, [
    'C:\\Program Files\\PaperLens',
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ])

  const macRoots = getProtectedDataDirRoots('darwin', {
    resourcesPath: '/Applications/PaperLens.app/Contents/Resources',
    env: {},
  })
  for (const expected of [
    '/Applications/PaperLens.app',
    '/Applications/PaperLens.app/Contents',
    '/System',
    '/Library',
    '/Applications',
    '/usr',
    '/bin',
    '/sbin',
    '/etc',
    '/private/etc',
  ]) {
    assert.equal(macRoots.includes(expected), true, `missing mac protected root ${expected}`)
  }
  assert.equal(macRoots.includes('/var'), false)
  assert.equal(macRoots.includes('/private/var'), false)

  const linuxRoots = getProtectedDataDirRoots('linux', {
    resourcesPath: '/opt/paperlens/resources',
    env: {},
  })
  assert.deepEqual(linuxRoots, ['/opt/paperlens', '/usr', '/bin', '/sbin', '/etc'])
})

test('resolveWindowIcon picks icon.ico on win32 and icon.png elsewhere', () => {
  const assetsDir = path.join('desktop', 'assets')
  assert.equal(resolveWindowIcon(assetsDir, 'win32'), path.join(assetsDir, 'icon.ico'))
  assert.equal(resolveWindowIcon(assetsDir, 'darwin'), path.join(assetsDir, 'icon.png'))
  assert.equal(resolveWindowIcon(assetsDir, 'linux'), path.join(assetsDir, 'icon.png'))
})

test('buildMacMenuTemplate includes App quit, Edit roles, View, Window, and Help callbacks', () => {
  let docsOpened = 0
  let dataOpened = 0
  const template = buildMacMenuTemplate('PaperLens', {
    onOpenDocs: () => { docsOpened += 1 },
    onOpenDataDir: () => { dataOpened += 1 },
  })

  const appMenu = template.find((m) => m.label === 'PaperLens')
  assert.ok(appMenu)
  const appRoles = appMenu.submenu.map((i) => i.role).filter(Boolean)
  for (const role of ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit']) {
    assert.equal(appRoles.includes(role), true, `missing App role ${role}`)
  }

  const editMenu = template.find((m) => m.label === 'Edit')
  assert.ok(editMenu)
  const editRoles = editMenu.submenu.map((i) => i.role).filter(Boolean)
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll']) {
    assert.equal(editRoles.includes(role), true, `missing Edit role ${role}`)
  }

  const viewMenu = template.find((m) => m.label === 'View')
  assert.ok(viewMenu)
  assert.equal(viewMenu.submenu.some((i) => i.role === 'togglefullscreen'), true)

  const windowMenu = template.find((m) => m.label === 'Window')
  assert.ok(windowMenu)
  const windowRoles = windowMenu.submenu.map((i) => i.role).filter(Boolean)
  for (const role of ['minimize', 'zoom', 'close', 'front']) {
    assert.equal(windowRoles.includes(role), true, `missing Window role ${role}`)
  }

  const helpMenu = template.find((m) => m.label === 'Help')
  assert.ok(helpMenu)
  const userGuide = helpMenu.submenu.find((i) => i.label === 'User Guide')
  const openData = helpMenu.submenu.find((i) => i.label === 'Open Data Folder')
  assert.equal(typeof userGuide?.click, 'function')
  assert.equal(typeof openData?.click, 'function')
  userGuide.click()
  openData.click()
  assert.equal(docsOpened, 1)
  assert.equal(dataOpened, 1)
})
