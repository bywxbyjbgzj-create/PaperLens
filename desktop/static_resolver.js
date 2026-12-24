const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const FRONTEND_API_VERSION = '1.9.9'

function computeSha256(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex').toLowerCase()
}

function validateFrontendOverride(overrideDir) {
  const resolvedRoot = path.resolve(overrideDir)
  const indexPath = path.join(resolvedRoot, 'index.html')
  const manifestPath = path.join(resolvedRoot, 'manifest.json')

  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return { ok: false, reason: 'override directory does not exist' }
  }
  if (!fs.existsSync(indexPath) || !fs.statSync(indexPath).isFile()) {
    return { ok: false, reason: 'index.html missing in frontend_override' }
  }
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    return { ok: false, reason: 'manifest.json missing in frontend_override' }
  }

  let manifest
  try {
    const raw = fs.readFileSync(manifestPath, 'utf-8').replace(/^\uFEFF/, '')
    manifest = JSON.parse(raw)
  } catch (err) {
    return { ok: false, reason: `manifest.json invalid JSON: ${err.message}` }
  }

  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, reason: 'manifest is not an object' }
  }
  if (manifest.apiVersion !== FRONTEND_API_VERSION) {
    return {
      ok: false,
      reason: `apiVersion mismatch: expected ${FRONTEND_API_VERSION}, got ${String(manifest.apiVersion)}`,
    }
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    return { ok: false, reason: 'manifest.files missing or invalid' }
  }
  if (!Object.prototype.hasOwnProperty.call(manifest.files, 'index.html')) {
    return { ok: false, reason: 'manifest.files must include index.html' }
  }

  const entries = Object.entries(manifest.files)
  if (entries.length === 0) {
    return { ok: false, reason: 'manifest.files is empty' }
  }

  for (const [relKey, expectedHex] of entries) {
    if (
      typeof relKey !== 'string' ||
      !relKey ||
      relKey.startsWith('/') ||
      relKey.includes('\\') ||
      relKey.includes(':')
    ) {
      return { ok: false, reason: `unsafe manifest path key: ${String(relKey)}` }
    }
    const segments = relKey.split('/')
    if (segments.some((s) => !s || s === '.' || s === '..')) {
      return { ok: false, reason: `invalid path traversal segment in ${relKey}` }
    }
    const targetPath = path.resolve(resolvedRoot, ...segments)
    if (
      targetPath !== resolvedRoot &&
      !targetPath.startsWith(resolvedRoot + path.sep)
    ) {
      return { ok: false, reason: `path escapes override root: ${relKey}` }
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return { ok: false, reason: `missing file listed in manifest: ${relKey}` }
    }
    const actualHex = computeSha256(targetPath)
    if (actualHex !== String(expectedHex || '').trim().toLowerCase()) {
      return { ok: false, reason: `sha256 mismatch for ${relKey}` }
    }
  }

  return {
    ok: true,
    staticDir: resolvedRoot,
    source: 'override',
    builtAt: typeof manifest.builtAt === 'string' && manifest.builtAt.trim() ? manifest.builtAt.trim() : null,
  }
}

function resolveStaticDir({ dataDir, isPackaged, resourcesPath, devDistDir, log }) {
  const bundledDir = isPackaged ? path.join(resourcesPath, 'frontend') : devDistDir
  if (dataDir) {
    const overrideDir = path.join(dataDir, 'frontend_override')
    if (fs.existsSync(overrideDir)) {
      const check = validateFrontendOverride(overrideDir)
      if (check.ok) {
        log?.(`Using validated frontend_override (builtAt=${check.builtAt || 'unknown'})`)
        return {
          staticDir: check.staticDir,
          source: 'override',
          builtAt: check.builtAt,
        }
      }
      log?.(`Ignoring invalid frontend_override (${check.reason}); falling back to builtin frontend`)
    }
  }
  return {
    staticDir: bundledDir,
    source: 'builtin',
    builtAt: null,
  }
}

module.exports = {
  FRONTEND_API_VERSION,
  validateFrontendOverride,
  resolveStaticDir,
}
