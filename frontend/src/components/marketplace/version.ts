/** Numeric dotted version comparator (e.g. 1.9.7 < 1.9.8 < 1.9.10). */
export function compareVersions(a: string, b: string): number {
  const numRe = /^[vV]?(\d+(?:\.\d+){0,3})$/
  const ma = numRe.exec(String(a || '').trim())
  const mb = numRe.exec(String(b || '').trim())
  if (!ma || !mb) return a === b ? 0 : -1
  const pa = ma[1].split('.').map(Number)
  const pb = mb[1].split('.').map(Number)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da < db ? -1 : 1
  }
  return 0
}

