// One-to-one substitutions keep selection offsets and the displayed PDF text intact.
function matchText(text: string) {
  return text.replace(/[\u2010\u2011]/g, '-').replace(/[\u00a0\u202f]/g, ' ')
}

function englishForms(raw: string) {
  const text = matchText(raw.trim())
  const forms = [text]
  if (!/^[A-Za-z][A-Za-z0-9 -]{1,119}$/.test(text)) return forms
  const last = text.split(/[- ]/).at(-1)!
  if (/^[A-Z]{2,8}$/.test(last)) forms.push(text + 's')
  else if (last.length >= 3 && !/(?:s|ing|tional|ism|data|ware|ed)$/i.test(last)) {
    forms.push(/[^aeiou]y$/i.test(last) ? text.slice(0, -1) + 'ies' : text + (/(ch|sh|x|z)$/i.test(last) ? 'es' : 's'))
  }
  return [...new Set(forms.flatMap(f => [f, f.replaceAll('-', ' '), f.replaceAll(' ', '-')]))]
}

import type {
  FormulaNote,
  Paper,
  PaperAnnotation,
  PaperNotation,
  StoredNote,
  TermEntry,
} from '../types'

export interface TextSegment {
  text: string
  term?: TermEntry
  senses?: TermEntry[]
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface CandidateSpec {
  phrase: string
  term: TermEntry
  isAlias: boolean
  caseSensitive: boolean
  excludePatterns: RegExp[]
}

interface MatcherBucket {
  caseSensitive: boolean
  regex: RegExp
  lookup: Map<string, CandidateSpec[]>
}

export interface CompiledTermMatcher {
  regex: RegExp | null
  lookup: Map<string, TermEntry>
  sensesLookup: Map<string, TermEntry[]>
  buckets: MatcherBucket[]
}

function compileBucket(phrases: string[], wholeWord: boolean, caseSensitive: boolean): RegExp | null {
  if (phrases.length === 0) return null
  const unique = [...new Set(phrases)].sort((a, b) => b.length - a.length)
  const pattern = unique.map(escapeRegex).join('|')
  const flags = caseSensitive ? 'g' : 'gi'
  if (wholeWord) {
    return new RegExp(`(?<![A-Za-z0-9_])(${pattern})(?![A-Za-z0-9_])`, flags)
  }
  return new RegExp(`(${pattern})`, flags)
}

/**
 * Compiles all terms + aliases into V2 matching buckets (strict acronym, case sensitivity,
 * whole-word boundaries, exclude patterns) and supports polysemy multi-sense grouping.
 */
export function buildTermMatcher(terms: TermEntry[]): CompiledTermMatcher {
  const lookup = new Map<string, TermEntry>()
  const sensesLookup = new Map<string, TermEntry[]>()
  const bucketPhrases: Record<string, string[]> = {
    cs_word: [],
    ci_word: [],
    cs_sub: [],
    ci_sub: [],
  }
  const bucketMaps: Record<string, Map<string, CandidateSpec[]>> = {
    cs_word: new Map(),
    ci_word: new Map(),
    cs_sub: new Map(),
    ci_sub: new Map(),
  }

  for (const entry of terms) {
    if (entry.ignored) continue
    const rule = entry.matching ?? {}
    const baseCs = Boolean(rule.caseSensitive)
    const strictAcr = Boolean(rule.strictAcronym)
    const wholeWord = rule.wholeWord !== false
    const minLen = Math.max(1, Math.min(32, Number(rule.minLength ?? 2)))
    const excludeRes: RegExp[] = []
    for (const pat of rule.excludePatterns ?? []) {
      try {
        excludeRes.push(new RegExp(pat, baseCs ? 'g' : 'gi'))
      } catch {
        // Ignore malformed user regex
      }
    }

    const candidates: Array<{ raw: string; isAlias: boolean }> = [
      { raw: entry.termEn, isAlias: false },
      ...entry.aliases.map((a) => ({ raw: a, isAlias: true })),
    ]
    for (const original of candidates.slice()) {
      for (const raw of englishForms(original.raw).slice(1)) candidates.push({ raw, isAlias: true })
    }
    for (const { raw, isAlias } of candidates) {
      const cleaned = matchText(raw.trim())
      if (cleaned.length < minLen) continue
      const isAcrToken = !isAlias || (!cleaned.includes(' ') && /[A-Z]/.test(cleaned))
      const candCs = baseCs || (strictAcr && isAcrToken)
      const candWw = wholeWord || strictAcr
      const bKey = `${candCs ? 'cs' : 'ci'}_${candWw ? 'word' : 'sub'}`
      const lKey = candCs ? cleaned : cleaned.toLowerCase()

      const bMap = bucketMaps[bKey]
      const existingList = bMap.get(lKey)
      const spec: CandidateSpec = {
        phrase: cleaned,
        term: entry,
        isAlias,
        caseSensitive: candCs,
        excludePatterns: excludeRes,
      }
      if (!existingList) {
        bMap.set(lKey, [spec])
        bucketPhrases[bKey].push(cleaned)
      } else {
        existingList.push(spec)
      }

      const lowKey = cleaned.toLowerCase()
      if (!lookup.has(lowKey)) lookup.set(lowKey, entry)
      const sList = sensesLookup.get(lowKey) ?? []
      if (!sList.some((t) => t.id === entry.id)) {
        sList.push(entry)
        sensesLookup.set(lowKey, sList)
      }
    }
  }

  const buckets: MatcherBucket[] = []
  for (const [bKey, phrases] of Object.entries(bucketPhrases)) {
    const cs = bKey.startsWith('cs_')
    const ww = bKey.endsWith('_word')
    const rx = compileBucket(phrases, ww, cs)
    if (rx) {
      buckets.push({ caseSensitive: cs, regex: rx, lookup: bucketMaps[bKey] })
    }
  }

  return {
    regex: buckets.find((b) => !b.caseSensitive)?.regex ?? buckets[0]?.regex ?? null,
    lookup,
    sensesLookup,
    buckets,
  }
}

export function segmentTextWithTerms(text: string, matcher: CompiledTermMatcher): TextSegment[] {
  if (!text || (!matcher.buckets.length && !matcher.regex)) {
    return [{ text }]
  }

  const normalized = matchText(text)
  const rawSpans = new Map<string, { start: number; end: number; surface: string; specs: CandidateSpec[] }>()
  for (const bucket of matcher.buckets) {
    bucket.regex.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = bucket.regex.exec(normalized)) !== null) {
      const surface = m[0]
      if (!surface) continue
      const specs = bucket.lookup.get(bucket.caseSensitive ? surface : surface.toLowerCase())
      if (!specs?.length) continue
      const start = m.index
      const end = start + surface.length
      const k = `${start}:${end}`
      const existing = rawSpans.get(k)
      if (existing) {
        existing.specs.push(...specs)
      } else {
        rawSpans.set(k, { start, end, surface, specs: [...specs] })
      }
    }
  }

  if (rawSpans.size === 0) {
    return [{ text }]
  }

  const ordered = [...rawSpans.values()].sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const segments: TextSegment[] = []
  let cursor = 0

  for (const span of ordered) {
    if (span.start < cursor) continue
    const winStart = Math.max(0, span.start - 48)
    const winEnd = Math.min(text.length, span.end + 48)
    const ctx = text.slice(winStart, winEnd)
    const relStart = span.start - winStart
    const relEnd = span.end - winStart

    const surviving: TermEntry[] = []
    const seenIds = new Set<string>()
    const sortedSpecs = [...span.specs].sort(
      (a, b) => (a.isAlias ? 1 : 0) - (b.isAlias ? 1 : 0) || a.term.id.localeCompare(b.term.id),
    )
    for (const spec of sortedSpecs) {
      if (seenIds.has(spec.term.id)) continue
      if (spec.caseSensitive && span.surface !== spec.phrase) continue
      let excluded = false
      for (const exRx of spec.excludePatterns) {
        exRx.lastIndex = 0
        let exMatch: RegExpExecArray | null
        while ((exMatch = exRx.exec(ctx)) !== null) {
          if (!(exMatch.index + exMatch[0].length <= relStart || exMatch.index >= relEnd)) {
            excluded = true
            break
          }
          if (!exMatch[0]) break
        }
        if (excluded) break
      }
      if (excluded) continue
      seenIds.add(spec.term.id)
      surviving.push(spec.term)
    }

    if (surviving.length === 0) continue

    if (span.start > cursor) {
      segments.push({ text: text.slice(cursor, span.start) })
    }
    segments.push({
      text: text.slice(span.start, span.end),
      term: surviving[0],
      senses: surviving,
    })
    cursor = span.end
  }

  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor) })
  }
  return segments
}

/**
 * RFC-4180 CSV parser supporting quoted fields, escaped quotes (""), BOM, and custom delimiters.
 */
export function parseCsvRows(rawText: string, delimiter = ','): string[][] {
  const text = rawText.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field.trim())
      field = ''
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      row.push(field.trim())
      if (row.some((c) => c.length > 0)) rows.push(row)
      row = []
      field = ''
    } else if (ch === '\n') {
      row.push(field.trim())
      if (row.some((c) => c.length > 0)) rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  row.push(field.trim())
  if (row.some((c) => c.length > 0)) rows.push(row)
  return rows
}

const EXPORT_COLOR_LABEL: Record<string, string> = {
  none: '批注',
  amber: '淡麦黄',
  sage: '鼠尾草绿',
  rose: '浅陶红',
}

const TRANSLATION_LANG_LABEL: Record<string, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function inlineText(value: unknown): string {
  return cleanText(value).replace(/\s+/g, ' ')
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function positivePage(value: unknown): number {
  let page = Number.NaN
  if (typeof value === 'number') page = value
  else if (typeof value === 'string' && value.trim()) page = Number(value)
  return Number.isFinite(page) && page > 0 ? Math.trunc(page) : 0
}

function sortByPageThenTime<T>(
  items: readonly T[],
  pageOf: (item: T) => number,
  timeOf: (item: T) => string,
): T[] {
  return items
    .map((item, index) => ({ item, index, page: pageOf(item), time: timeOf(item) }))
    .sort((a, b) => {
      const pageA = a.page > 0 ? a.page : Number.MAX_SAFE_INTEGER
      const pageB = b.page > 0 ? b.page : Number.MAX_SAFE_INTEGER
      if (pageA !== pageB) return pageA - pageB
      if (a.time !== b.time) return a.time < b.time ? -1 : 1
      return a.index - b.index
    })
    .map((entry) => entry.item)
}

function maxBacktickRun(text: string): number {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length)
  }
  return longest
}

function fencedCodeBlock(text: string, language: string): string[] {
  const fence = '`'.repeat(Math.max(3, maxBacktickRun(text) + 1))
  return [`${fence}${language}`, text, fence]
}

function inlineCode(text: string): string {
  const fence = '`'.repeat(maxBacktickRun(text) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

function quoteBlock(text: string): string[] {
  return text.split(/\r\n|\r|\n/).map((line) => (line.trim() ? `> ${line}` : '>'))
}

function storedNotePage(note: StoredNote): number {
  const anchor = asRecord(note.anchor)
  const raw = asRecord(note)
  return positivePage(anchor?.pageNum) || positivePage(raw?.pageNum)
}

function storedNoteQuote(note: StoredNote): string {
  return cleanText(asRecord(note.anchor)?.quote)
}

function termNoteLabel(note: StoredNote): string {
  const label = inlineText(note.sourceLabel)
  if (label) return label
  const anchor = asRecord(note.anchor)
  const fromAnchor = [inlineText(anchor?.termEn), inlineText(anchor?.termZh)]
    .filter(Boolean)
    .join(' · ')
  return fromAnchor || '术语'
}

function translationLanguageLabel(note: StoredNote): string {
  const anchor = asRecord(note.anchor)
  let target = inlineText(anchor?.targetLang)
  if (!target) {
    const match = /^translation:([^:]+):/.exec(cleanText(note.sourceKey))
    if (match) target = match[1].trim()
  }
  if (!target) return ''
  return TRANSLATION_LANG_LABEL[target] ?? target
}

function buildFormulaNotesSection(formulaNotes: readonly FormulaNote[]): string[] {
  const items = sortByPageThenTime(
    formulaNotes
      .map((note) => {
        const anchor = asRecord(note.anchor)
        const page = positivePage(note.pageNum) || positivePage(anchor?.pageNum)
        const latex = cleanText(note.latex)
        const explanation = cleanText(note.explanation)
        const symbols = (Array.isArray(note.symbols) ? note.symbols : [])
          .map((raw) => {
            const symbol = cleanText(asRecord(raw)?.symbol)
            const definition =
              cleanText(asRecord(raw)?.definition) || cleanText(asRecord(raw)?.meaning)
            return symbol ? { symbol, definition } : null
          })
          .filter((item): item is { symbol: string; definition: string } => item !== null)
        return { note, page, latex, explanation, symbols }
      })
      .filter((item) => item.latex || item.explanation || item.symbols.length > 0),
    (item) => item.page,
    (item) => cleanText(item.note.createdAt),
  )

  if (items.length === 0) return []

  const blocks = items.map((item, index) => {
    const pageSuffix = item.page > 0 ? `（第 ${item.page} 页）` : ''
    const lines = [`### 公式 #${index + 1}${pageSuffix}`, '']
    if (item.latex) {
      lines.push(...fencedCodeBlock(item.latex, 'latex'), '')
    }
    if (item.explanation) {
      lines.push(`**讲解**：${item.explanation}`, '')
    }
    if (item.symbols.length > 0) {
      lines.push('**符号说明**')
      for (const symbol of item.symbols) {
        lines.push(
          `- ${inlineCode(symbol.symbol)}${symbol.definition ? `：${symbol.definition}` : ''}`,
        )
      }
      lines.push('')
    }
    while (lines[lines.length - 1] === '') lines.pop()
    return lines
  })

  return ['', '## 公式笔记', ...blocks.flatMap((block) => ['', ...block])]
}

function buildTermNotesSection(notes: readonly StoredNote[]): string[] {
  const items = sortByPageThenTime(
    notes
      .filter((note) => note.kind === 'term')
      .map((note) => ({
        note,
        page: storedNotePage(note),
        label: termNoteLabel(note),
        quote: storedNoteQuote(note),
        question: cleanText(note.question),
        content: cleanText(note.content),
      }))
      .filter((item) => item.content.length > 0),
    (item) => item.page,
    (item) => cleanText(item.note.createdAt),
  )

  if (items.length === 0) return []

  const blocks = items.map((item) => {
    const lines = [`### ${item.label}${item.page > 0 ? `（P.${item.page}）` : ''}`]
    if (item.quote) lines.push('', ...quoteBlock(item.quote))
    if (item.question) {
      lines.push('', `**问**：${item.question}`, '', `**答**：${item.content}`)
    } else {
      lines.push('', item.content)
    }
    return lines
  })

  return ['', '## 术语笔记', ...blocks.flatMap((block) => ['', ...block])]
}

function buildTranslationNotesSection(notes: readonly StoredNote[]): string[] {
  const items = sortByPageThenTime(
    notes
      .filter((note) => note.kind === 'translation')
      .map((note) => ({
        note,
        page: storedNotePage(note),
        quote: storedNoteQuote(note),
        sourceLabel: inlineText(note.sourceLabel),
        content: cleanText(note.content),
        modelUsed: inlineText(note.modelUsed),
      }))
      .filter((item) => item.content.length > 0),
    (item) => item.page,
    (item) => cleanText(item.note.createdAt),
  )

  if (items.length === 0) return []

  const blocks = items.map((item) => {
    const title =
      translationLanguageLabel(item.note) || item.sourceLabel || item.quote.slice(0, 40) || '译文'
    const lines = [`### ${title}${item.page > 0 ? `（P.${item.page}）` : ''}`]
    const sourceText = item.quote || item.sourceLabel
    if (sourceText) {
      lines.push('', '**原文**：', '', ...quoteBlock(sourceText))
    }
    lines.push('', '**译文**：', '', item.content)
    if (item.modelUsed) {
      lines.push('', `*模型：${item.modelUsed}*`)
    }
    return lines
  })

  return ['', '## 翻译笔记', ...blocks.flatMap((block) => ['', ...block])]
}

export function buildPaperSummaryMarkdown(
  paper: Paper,
  terms: TermEntry[],
  annotations?: PaperAnnotation[],
  notations?: PaperNotation[],
  storedNotes?: StoredNote[],
  formulaNotes?: FormulaNote[],
): string {
  const termMap = new Map(terms.map((t) => [t.id, t]))
  const termLines = paper.summary.keyTermIds
    .map((id) => {
      const t = termMap.get(id)
      if (!t) return null
      const ctx = paper.termContexts[id]
      return `- **${t.termEn}**（${t.termZh}）：${t.briefDef}${ctx ? `\n  - *本文语境*：${ctx}` : ''}`
    })
    .filter(Boolean)
    .join('\n')

  const notationLines =
    notations && notations.length > 0
      ? [
          '',
          '## 本篇数学符号速查',
          ...notations.map(
            (n) =>
              `- \`${n.symbol}\`（P.${n.pageNum}）：${n.definition}${n.sourceSentence ? `\n  > ${n.sourceSentence}` : ''}`,
          ),
        ]
      : []

  const annotationLines =
    annotations && annotations.length > 0
      ? [
          '',
          '## 高亮与批注',
          ...annotations.map((a) => {
            const cname = EXPORT_COLOR_LABEL[a.color] ?? '高亮'
            return `- **[${cname} · P.${a.pageNum}]**${a.quote ? ` “${a.quote}”` : ''}${
              a.note ? `\n  - 批注：${a.note}` : ''
            }`
          }),
        ]
      : []

  const formulaNoteLines = buildFormulaNotesSection(formulaNotes ?? paper.formulaNotes ?? [])
  const termNoteLines = buildTermNotesSection(storedNotes ?? [])
  const translationNoteLines = buildTranslationNotesSection(storedNotes ?? [])

  return [
    `# ${paper.title}`,
    '',
    `- **作者**：${paper.authors.join(', ')}`,
    `- **发表 / 年份**：${paper.venue} (${paper.year})`,
    paper.arxivId ? `- **arXiv**：\`${paper.arxivId}\`` : null,
    `- **导读生成模型**：${paper.summary.modelUsed}`,
    '',
    '## 一句话核心贡献',
    paper.summary.oneLiner,
    '',
    '## 研究痛点',
    paper.summary.problem,
    '',
    '## 核心方法',
    paper.summary.method,
    '',
    '## 主要实验结论',
    paper.summary.results,
    '',
    '## 局限与启发',
    paper.summary.limitations,
    '',
    '## 本篇核心术语速查',
    termLines || '- 暂无已提取术语',
    ...notationLines,
    ...annotationLines,
    ...formulaNoteLines,
    ...termNoteLines,
    ...translationNoteLines,
    '',
    '## BibTeX',
    '```bibtex',
    paper.bibtex,
    '```',
  ]
    .filter((line) => line !== null)
    .join('\n')
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}
