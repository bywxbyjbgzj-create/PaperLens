export interface BibtexField {
  key: string
  rawValue: string
  value: string
  delimiter: 'braces' | 'quotes' | 'bare'
}

export interface ParsedBibtexEntry {
  entryType: string
  citeKey: string
  fields: BibtexField[]
}

function skipWsAndCommas(src: string, idx: number, skipCommas = false): number {
  let i = idx
  while (i < src.length) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || (skipCommas && ch === ',')) {
      i += 1
    } else {
      break
    }
  }
  return i
}

function cleanBibtexValue(rawInner: string): string {
  return rawInner
    .replace(/\r?\n\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseBibtexEntry(raw: string): ParsedBibtexEntry | null {
  const src = (raw || '').trim()
  if (!src) return null

  const headerMatch = src.match(/^@([A-Za-z]+)\s*\{\s*([^,\s{}]+)\s*,?/)
  if (!headerMatch) return null

  const entryType = headerMatch[1]
  const citeKey = headerMatch[2]
  let pos = headerMatch[0].length
  const fields: BibtexField[] = []
  let closed = false

  while (pos < src.length) {
    pos = skipWsAndCommas(src, pos, true)
    if (pos >= src.length) return null
    if (src[pos] === '}') {
      pos += 1
      closed = true
      break
    }

    const keyMatch = src.slice(pos).match(/^([A-Za-z0-9_-]+)/)
    if (!keyMatch) return null
    const key = keyMatch[1]
    pos += key.length
    pos = skipWsAndCommas(src, pos, false)
    if (src[pos] !== '=') return null
    pos += 1
    pos = skipWsAndCommas(src, pos, false)
    if (pos >= src.length) return null

    const ch = src[pos]
    let delimiter: BibtexField['delimiter'] = 'bare'
    let rawValue = ''
    let inner = ''

    if (ch === '{') {
      delimiter = 'braces'
      const start = pos
      let depth = 0
      while (pos < src.length) {
        const c = src[pos]
        if (c === '\\') {
          pos += 2
          continue
        }
        if (c === '{') {
          depth += 1
        } else if (c === '}') {
          depth -= 1
          if (depth === 0) {
            pos += 1
            break
          }
        }
        pos += 1
      }
      if (depth !== 0) return null
      rawValue = src.slice(start, pos)
      inner = rawValue.slice(1, -1)
    } else if (ch === '"') {
      delimiter = 'quotes'
      const start = pos
      pos += 1
      let depth = 0
      let closedQuote = false
      while (pos < src.length) {
        const c = src[pos]
        if (c === '\\') {
          pos += 2
          continue
        }
        if (c === '{') {
          depth += 1
        } else if (c === '}' && depth > 0) {
          depth -= 1
        } else if (c === '"' && depth === 0) {
          pos += 1
          closedQuote = true
          break
        }
        pos += 1
      }
      if (!closedQuote) return null
      rawValue = src.slice(start, pos)
      inner = rawValue.slice(1, -1)
    } else {
      delimiter = 'bare'
      const start = pos
      let depth = 0
      while (pos < src.length) {
        const c = src[pos]
        if (c === '\\') {
          pos += 2
          continue
        }
        if (c === '{') {
          depth += 1
        } else if (c === '}') {
          if (depth === 0) break
          depth -= 1
        } else if (c === ',' && depth === 0) {
          break
        }
        pos += 1
      }
      rawValue = src.slice(start, pos).trim()
      inner = rawValue
    }

    fields.push({
      key,
      rawValue,
      value: cleanBibtexValue(inner),
      delimiter,
    })

    pos = skipWsAndCommas(src, pos, false)
    if (pos < src.length && src[pos] !== ',' && src[pos] !== '}') {
      return null
    }
  }

  if (!closed || fields.length === 0) return null
  if (src.slice(pos).trim().length > 0) return null

  return { entryType, citeKey, fields }
}

export function normalizeBibtexEntry(
  entry: ParsedBibtexEntry,
  opts?: { arxivId?: string | null },
): ParsedBibtexEntry {
  const fields: BibtexField[] = []
  let eprintVal = (opts?.arxivId || '').trim()

  for (const f of entry.fields) {
    if (!f.key.trim()) continue
    if (f.key.toLowerCase() === 'eprint' && f.value.trim()) {
      eprintVal = f.value.trim()
    }
    fields.push({ ...f })
  }

  let inferredClass = ''
  const hasPrimaryClass = fields.some((f) => f.key.toLowerCase() === 'primaryclass')

  const normalizedFields = fields.map((f) => {
    const lowKey = f.key.toLowerCase()
    if ((lowKey === 'journal' || lowKey === 'howpublished') && eprintVal) {
      const m = f.value.match(/^arxiv(?:\s*\(([^)]+)\)|\s*preprint)?$/i)
      if (m) {
        if (m[1]?.trim() && !inferredClass) {
          inferredClass = m[1].trim()
        }
        const nextVal = `arXiv preprint arXiv:${eprintVal}`
        return {
          ...f,
          value: nextVal,
          rawValue: `{${nextVal}}`,
          delimiter: 'braces' as const,
        }
      }
    }
    return f
  })

  if (inferredClass && eprintVal && !hasPrimaryClass) {
    const classField: BibtexField = {
      key: 'primaryClass',
      value: inferredClass,
      rawValue: `{${inferredClass}}`,
      delimiter: 'braces',
    }
    const archiveIdx = normalizedFields.findIndex(
      (f) => f.key.toLowerCase() === 'archiveprefix',
    )
    const eprintIdx = normalizedFields.findIndex((f) => f.key.toLowerCase() === 'eprint')
    const insertIdx =
      archiveIdx >= 0 ? archiveIdx + 1 : eprintIdx >= 0 ? eprintIdx + 1 : normalizedFields.length
    normalizedFields.splice(insertIdx, 0, classField)
  }

  return {
    entryType: entry.entryType,
    citeKey: entry.citeKey,
    fields: normalizedFields,
  }
}

export function formatBibtex(
  raw: string,
  opts?: { arxivId?: string | null },
): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return ''

  const parsed = parseBibtexEntry(trimmed)
  if (!parsed) {
    return trimmed.replace(/,(\s*\n\s*\})/g, '$1')
  }

  const norm = normalizeBibtexEntry(parsed, opts)
  const lines = [`@${norm.entryType}{${norm.citeKey},`]
  norm.fields.forEach((f, idx) => {
    const wrapped =
      f.delimiter === 'bare'
        ? f.value
        : f.delimiter === 'quotes'
          ? `"${f.value}"`
          : `{${f.value}}`
    const comma = idx < norm.fields.length - 1 ? ',' : ''
    lines.push(`  ${f.key} = ${wrapped}${comma}`)
  })
  lines.push('}')
  return lines.join('\n')
}
