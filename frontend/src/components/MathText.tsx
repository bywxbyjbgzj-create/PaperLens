import { Fragment, useMemo, useState } from 'react'
import katex from 'katex'
import { Check, Copy } from 'lucide-react'

const KATEX_MACROS: Record<string, string> = {
  '\\bm': '\\boldsymbol{#1}',
  '\\R': '\\mathbb{R}',
  '\\N': '\\mathbb{N}',
  '\\Z': '\\mathbb{Z}',
  '\\Q': '\\mathbb{Q}',
  '\\C': '\\mathbb{C}',
  '\\E': '\\mathbb{E}',
  '\\P': '\\mathbb{P}',
  '\\argmax': '\\operatorname*{arg\\,max}',
  '\\argmin': '\\operatorname*{arg\\,min}',
}

function renderKatexSafe(expr: string, displayMode: boolean): string {
  const cleaned = expr.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/g, ' ').trim()
  if (!cleaned) return ''
  try {
    return katex.renderToString(cleaned, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      errorColor: '#9c7a69',
      macros: KATEX_MACROS,
    })
  } catch {
    return ''
  }
}

interface MathBlockProps {
  latex: string
  compact?: boolean
  className?: string
}

export function MathBlock({ latex, compact = false, className = '' }: MathBlockProps) {
  const [copied, setCopied] = useState(false)

  const html = useMemo(() => renderKatexSafe(unwrapFormula(latex), true), [latex])

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(latex.trim())
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // ignore clipboard restriction
    }
  }

  return (
    <div
      className={`math-block-wrap group ${compact ? '!py-1.5 !px-2.5 text-[12px]' : 'text-[13px]'} ${className}`}
    >
      <button
        type="button"
        onClick={handleCopy}
        title="复制 LaTeX 源码"
        className="math-block-copy absolute top-1.5 right-1.5 z-10 px-1.5 py-0.5 rounded-md text-[10.5px] font-ui font-medium flex items-center gap-1 cursor-pointer"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          color: copied ? 'var(--status-ok)' : 'var(--text-secondary)',
          boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
        }}
      >
        {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
        <span>{copied ? '已复制' : 'LaTeX'}</span>
      </button>

      {html ? (
        <div dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <div className="font-mono-code text-xs text-center">{latex}</div>
      )}
    </div>
  )
}

export function extractPrimaryLatex(markdown: string): string {
  const normalized = (markdown || '').replace(/\r\n?/g, '\n')
  const displayMatch = normalized.match(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/)
  if (displayMatch) return (displayMatch[1] ?? displayMatch[2] ?? '').trim()
  const fenceMatch = normalized.match(/```(?:latex|tex|math)\s*\n([\s\S]+?)```/i)
  return fenceMatch ? fenceMatch[1].trim() : ''
}

type TopBlock =
  | { type: 'text'; value: string }
  | { type: 'display-math'; value: string }
  | { type: 'code'; lang: string; value: string }

function normalizeRawMarkdown(raw: string, streaming: boolean): string {
  let s = (raw || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/(\d)\s*×\s*(\d)/g, '$1×$2')

  if (streaming) {
    // Hold incomplete trailing display math delimiter while streaming so broken partial LaTeX doesn't flash raw
    const openDouble = findLastUnclosedDisplay(s)
    if (openDouble >= 0 && s.length - openDouble < 260) {
      s = s.slice(0, openDouble).trimEnd()
    }
  }
  return s
}

function findLastUnclosedDisplay(text: string): number {
  let inCode = false
  let i = 0
  let inDisplay: '$$' | '\\[' | null = null
  let displayStart = -1

  while (i < text.length) {
    if (text[i] === '`' && text.startsWith('```', i)) {
      inCode = !inCode
      i += 3
      continue
    }
    if (inCode) {
      i += 1
      continue
    }
    if (text[i] === '\\' && i + 1 < text.length) {
      if (text[i + 1] === '[' && inDisplay === null) {
        inDisplay = '\\['
        displayStart = i
        i += 2
        continue
      }
      if (text[i + 1] === ']' && inDisplay === '\\[') {
        inDisplay = null
        displayStart = -1
        i += 2
        continue
      }
      i += 2
      continue
    }
    if (text[i] === '$' && text[i + 1] === '$') {
      if (inDisplay === '$$') {
        inDisplay = null
        displayStart = -1
      } else if (inDisplay === null) {
        inDisplay = '$$'
        displayStart = i
      }
      i += 2
      continue
    }
    i += 1
  }
  return inDisplay ? displayStart : -1
}

export function unwrapFormula(raw: string): string {
  const value = stripOuterMathDelimiters(raw.trim().replace(/^```(?:latex|tex|math)?\s*([\s\S]*?)\s*```$/i, '$1'))
  if (value.startsWith('\\(') && value.endsWith('\\)')) return value.slice(2, -2).trim()
  if (value.startsWith('$') && value.endsWith('$')) return value.slice(1, -1).trim()
  return value
}

export function InlineFormula({ latex }: { latex: string }) {
  const html = renderKatexSafe(unwrapFormula(latex), false)
  return html ? <span className="inline-math" dangerouslySetInnerHTML={{ __html: html }} /> : <>{latex}</>
}

function stripOuterMathDelimiters(expr: string): string {
  const t = expr.trim()
  if (t.startsWith('$$') && t.endsWith('$$') && t.length >= 4) {
    return t.slice(2, -2).trim()
  }
  if (t.startsWith('\\[') && t.endsWith('\\]') && t.length >= 4) {
    return t.slice(2, -2).trim()
  }
  return t
}

function splitTopLevelBlocks(input: string): TopBlock[] {
  const blocks: TopBlock[] = []
  const lines = input.split('\n')
  const proseLines: string[] = []
  let inFence = false
  let fenceLang = ''
  let fenceBody: string[] = []

  const flushProse = () => {
    if (proseLines.length === 0) return
    const joined = proseLines.join('\n')
    proseLines.length = 0
    const regex =
      /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\begin\{(?:equation\*?|align\*?|aligned|gather\*?|cases)\}[\s\S]+?\\end\{(?:equation\*?|align\*?|aligned|gather\*?|cases)\})/g
    let lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = regex.exec(joined)) !== null) {
      if (m.index > lastIndex) {
        blocks.push({ type: 'text', value: joined.slice(lastIndex, m.index) })
      }
      const raw = m[0]
      if (raw.startsWith('\\begin{')) {
        blocks.push({ type: 'display-math', value: raw.trim() })
      } else {
        blocks.push({ type: 'display-math', value: stripOuterMathDelimiters(raw) })
      }
      lastIndex = m.index + raw.length
    }
    if (lastIndex < joined.length) {
      blocks.push({ type: 'text', value: joined.slice(lastIndex) })
    }
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (!inFence) {
      const openMatch = trimmed.match(/^```([A-Za-z0-9_+-]*)\s*$/)
      if (openMatch) {
        flushProse()
        inFence = true
        fenceLang = (openMatch[1] || '').toLowerCase()
        fenceBody = []
        continue
      }
      proseLines.push(line)
    } else {
      if (/^```\s*$/.test(trimmed)) {
        const bodyStr = fenceBody.join('\n').trim()
        const isMathLang = fenceLang === 'latex' || fenceLang === 'tex' || fenceLang === 'math'
        const isMathContent =
          (bodyStr.startsWith('$$') && bodyStr.endsWith('$$')) ||
          (bodyStr.startsWith('\\[') && bodyStr.endsWith('\\]'))
        if (bodyStr && (isMathLang || (!fenceLang && isMathContent))) {
          blocks.push({ type: 'display-math', value: stripOuterMathDelimiters(bodyStr) })
        } else if (bodyStr) {
          blocks.push({ type: 'code', lang: fenceLang, value: bodyStr })
        }
        inFence = false
        fenceLang = ''
        fenceBody = []
        continue
      }
      fenceBody.push(line)
    }
  }

  if (inFence && fenceBody.length > 0) {
    const bodyStr = fenceBody.join('\n').trim()
    if (fenceLang === 'latex' || fenceLang === 'tex' || fenceLang === 'math') {
      if (bodyStr) blocks.push({ type: 'display-math', value: stripOuterMathDelimiters(bodyStr) })
    } else if (bodyStr) {
      blocks.push({ type: 'code', lang: fenceLang, value: bodyStr })
    }
  }
  flushProse()
  return blocks
}

function isEscapedAt(text: string, idx: number): boolean {
  let slashCount = 0
  for (let p = idx - 1; p >= 0 && text[p] === '\\'; p -= 1) {
    slashCount += 1
  }
  return slashCount % 2 === 1
}

function shouldRenderAsInlineMath(rawInner: string): boolean {
  const trimmed = rawInner.trim()
  if (!trimmed) return false
  if (/[\u4e00-\u9fff]/.test(trimmed) && !trimmed.includes('\\')) return false
  const hasTeXOrOps = /[\\^_{}=+\-*/<>|()\[\]]/.test(trimmed)
  if (hasTeXOrOps) return true
  if (/^[A-Za-z][A-Za-z0-9']*(?:\s*,\s*[A-Za-z][A-Za-z0-9']*)+$/.test(trimmed)) return true
  if (/^[-+]?\d+(?:[.,]\d+)?%?$/.test(trimmed)) return true
  if (!/\s/.test(trimmed) && trimmed.length <= 24) return true
  return false
}

function findClosingInlineDollar(text: string, openIdx: number): number {
  let braceDepth = 0
  for (let j = openIdx + 1; j < text.length; j += 1) {
    const ch = text[j]
    if (ch === '\n') return -1
    if (ch === '\\') {
      j += 1
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      continue
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1
      continue
    }
    if (ch === '$' && braceDepth === 0) {
      if (text[j + 1] === '$') {
        j += 1
        continue
      }
      const inner = text.slice(openIdx + 1, j)
      return shouldRenderAsInlineMath(inner) ? j : -1
    }
  }
  return -1
}

function findNextDoubleStarOutsideCode(text: string, fromIdx: number): number {
  for (let j = fromIdx; j < text.length - 1; j += 1) {
    if (text[j] === '\\') {
      j += 1
      continue
    }
    if (text[j] === '`') {
      const endTick = text.indexOf('`', j + 1)
      if (endTick > j) {
        j = endTick
        continue
      }
    }
    if (text[j] === '*' && text[j + 1] === '*') {
      return j
    }
  }
  return -1
}

function findNextSingleStar(text: string, fromIdx: number): number {
  for (let j = fromIdx; j < text.length; j += 1) {
    if (text[j] === '\n') return -1
    if (text[j] === '\\') {
      j += 1
      continue
    }
    if (text[j] === '$' && !isEscapedAt(text, j)) {
      const closeDollar = findClosingInlineDollar(text, j)
      if (closeDollar > j) {
        j = closeDollar
        continue
      }
    }
    if (text[j] === '*' && text[j + 1] !== '*' && !/\s/.test(text[j - 1] || '')) {
      return j
    }
  }
  return -1
}

function highlightPlainText(text: string, query: string, keyPrefix: string): React.ReactNode {
  const q = query.trim()
  if (!q) return text
  const lower = text.toLowerCase()
  const ql = q.toLowerCase()
  if (!lower.includes(ql)) return text
  const out: React.ReactNode[] = []
  let from = 0
  let idx = lower.indexOf(ql, from)
  let key = 0
  while (idx >= 0) {
    if (idx > from) out.push(text.slice(from, idx))
    out.push(
      <mark
        key={`${keyPrefix}-hl-${key++}`}
        style={{ backgroundColor: 'var(--accent-soft)', color: 'inherit', borderRadius: 2, padding: '0 1px' }}
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    )
    from = idx + q.length
    idx = lower.indexOf(ql, from)
  }
  if (from < text.length) out.push(text.slice(from))
  return out
}

export function InlineMathText({ text, query = '' }: { text: string; query?: string }) {
  return <>{renderInlineTokens(text, 'inline', 0, query)}</>
}

function renderInlineTokens(text: string, keyPrefix: string, depth = 0, query = ''): React.ReactNode[] {
  if (!text) return []
  if (depth > 4) return [<Fragment key={`${keyPrefix}-d`}>{highlightPlainText(text, query, keyPrefix)}</Fragment>]

  const nodes: React.ReactNode[] = []
  let plainStart = 0
  let i = 0
  let idx = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      const slice = text.slice(plainStart, end)
      nodes.push(
        <Fragment key={`${keyPrefix}-t-${idx++}`}>
          {query ? highlightPlainText(slice, query, `${keyPrefix}-${idx}`) : slice}
        </Fragment>,
      )
    }
  }

  while (i < text.length) {
    const ch = text[i]

    // Unescape \$ -> $
    if (ch === '\\' && text[i + 1] === '$' && !isEscapedAt(text, i)) {
      flushPlain(i)
      nodes.push(<Fragment key={`${keyPrefix}-esc-${idx++}`}>$</Fragment>)
      i += 2
      plainStart = i
      continue
    }

    // Inline code: `...`
    if (ch === '`' && text[i + 1] !== '`') {
      const endTick = text.indexOf('`', i + 1)
      if (endTick > i + 1 && !text.slice(i + 1, endTick).includes('\n')) {
        flushPlain(i)
        nodes.push(
          <code
            key={`${keyPrefix}-k-${idx++}`}
            className="px-1 py-0.5 rounded text-[0.9em] font-mono-code"
            style={{ backgroundColor: 'var(--bg-canvas)' }}
          >
            {text.slice(i + 1, endTick)}
          </code>,
        )
        i = endTick + 1
        plainStart = i
        continue
      }
    }

    // Inline LaTeX \(...\)
    if (ch === '\\' && text[i + 1] === '(' && !isEscapedAt(text, i)) {
      const closeParen = text.indexOf('\\)', i + 2)
      if (closeParen > i + 2) {
        flushPlain(i)
        const expr = text.slice(i + 2, closeParen)
        const html = renderKatexSafe(expr, false)
        nodes.push(
          html ? (
            <span
              key={`${keyPrefix}-mp-${idx++}`}
              className="inline-math align-baseline"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            <Fragment key={`${keyPrefix}-mpf-${idx++}`}>{expr}</Fragment>
          ),
        )
        i = closeParen + 2
        plainStart = i
        continue
      }
    }

    // Inline LaTeX $...$
    if (ch === '$' && text[i + 1] !== '$' && !isEscapedAt(text, i)) {
      const closeDollar = findClosingInlineDollar(text, i)
      if (closeDollar > i) {
        flushPlain(i)
        const expr = text.slice(i + 1, closeDollar)
        const html = renderKatexSafe(expr, false)
        nodes.push(
          html ? (
            <span
              key={`${keyPrefix}-m-${idx++}`}
              className="inline-math align-baseline"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            <Fragment key={`${keyPrefix}-mf-${idx++}`}>{expr}</Fragment>
          ),
        )
        i = closeDollar + 1
        plainStart = i
        continue
      }
    }

    // Bold **...** (allows * inside inner $...$ expressions)
    if (ch === '*' && text[i + 1] === '*') {
      const closeBold = findNextDoubleStarOutsideCode(text, i + 2)
      if (closeBold > i + 2) {
        flushPlain(i)
        nodes.push(
          <strong
            key={`${keyPrefix}-b-${idx++}`}
            className="font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {renderInlineTokens(text.slice(i + 2, closeBold), `${keyPrefix}-bi-${idx}`, depth + 1, query)}
          </strong>,
        )
        i = closeBold + 2
        plainStart = i
        continue
      }
    }

    // Italic *...* (only outside math/multiplication spacing)
    if (
      ch === '*' &&
      text[i + 1] !== '*' &&
      !isEscapedAt(text, i) &&
      (i === 0 || /[\s(\[{\u4e00-\u9fff（【「]/.test(text[i - 1])) &&
      !/\s/.test(text[i + 1] || '')
    ) {
      const closeItalic = findNextSingleStar(text, i + 1)
      if (closeItalic > i + 1) {
        flushPlain(i)
        nodes.push(
          <em key={`${keyPrefix}-em-${idx++}`}>
            {renderInlineTokens(text.slice(i + 1, closeItalic), `${keyPrefix}-emi-${idx}`, depth + 1, query)}
          </em>,
        )
        i = closeItalic + 1
        plainStart = i
        continue
      }
    }

    i += 1
  }

  flushPlain(text.length)
  return nodes
}

type MarkdownSegment =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'bullet'; indent: number; text: string }
  | { kind: 'ordered'; indent: number; num: string; text: string }
  | { kind: 'paragraph'; text: string }

function splitTableRow(line: string): string[] {
  const cells: string[] = []
  let curr = ''
  let inCode = false
  let inDollar = false

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '\\' && i + 1 < line.length) {
      if (line[i + 1] === '|') {
        curr += '|'
      } else {
        curr += ch + line[i + 1]
      }
      i += 1
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      curr += ch
      continue
    }
    if (ch === '$' && !inCode) {
      inDollar = !inDollar
      curr += ch
      continue
    }
    if (ch === '|' && !inCode && !inDollar) {
      cells.push(curr.trim())
      curr = ''
      continue
    }
    curr += ch
  }
  cells.push(curr.trim())
  if (cells.length > 0 && cells[0] === '') cells.shift()
  if (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
  return cells
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/

function splitMarkdownBlocks(value: string): MarkdownSegment[] {
  const lines = value.split('\n')
  const out: MarkdownSegment[] = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push({ kind: 'hr' })
      continue
    }

    const headingM = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/)
    if (headingM) {
      out.push({ kind: 'heading', level: headingM[1].length, text: headingM[2].trim() })
      continue
    }

    if (
      i + 1 < lines.length &&
      line.includes('|') &&
      TABLE_SEP_RE.test(lines[i + 1])
    ) {
      const headers = splitTableRow(line)
      const rows: string[][] = []
      i += 1
      while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
        i += 1
        rows.push(splitTableRow(lines[i]))
      }
      out.push({ kind: 'table', headers, rows })
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = [line.replace(/^\s*>\s?/, '')]
      while (i + 1 < lines.length && /^\s*>\s?/.test(lines[i + 1])) {
        i += 1
        qLines.push(lines[i].replace(/^\s*>\s?/, ''))
      }
      out.push({ kind: 'quote', lines: qLines })
      continue
    }

    const bulletM = line.match(/^(\s*)[-*•]\s+(.*)$/)
    if (bulletM) {
      out.push({
        kind: 'bullet',
        indent: Math.min(20, Math.floor(bulletM[1].length / 2) * 10),
        text: bulletM[2],
      })
      continue
    }

    const orderedM = line.match(/^(\s*)(\d+)\.\s+(.*)$/)
    if (orderedM) {
      out.push({
        kind: 'ordered',
        indent: Math.min(20, Math.floor(orderedM[1].length / 2) * 10),
        num: orderedM[2],
        text: orderedM[3],
      })
      continue
    }

    out.push({ kind: 'paragraph', text: line })
  }

  return out
}

interface MathTextProps {
  text: string
  className?: string
  compactBlocks?: boolean
  streaming?: boolean
  /** Search keyword to highlight inside plain prose (math/code blocks are left untouched). */
  highlightQuery?: string
}

export function MathText({
  text,
  className = '',
  compactBlocks = false,
  streaming = false,
  highlightQuery = '',
}: MathTextProps) {
  if (!text) return null
  const normalized = normalizeRawMarkdown(text, streaming)
  const blocks = splitTopLevelBlocks(normalized)
  const hlQuery = highlightQuery.trim()

  return (
    <div className={`space-y-2 ${className}`}>
      {blocks.map((blk, bIdx) => {
        if (blk.type === 'display-math') {
          return <MathBlock key={`mb-${bIdx}`} latex={blk.value} compact={compactBlocks} />
        }
        if (blk.type === 'code') {
          return (
            <pre
              key={`cb-${bIdx}`}
              className="p-2.5 rounded-lg text-[11.5px] font-mono-code overflow-x-auto m-0 leading-relaxed"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border-soft)',
                color: 'var(--text-primary)',
              }}
            >
              <code>{blk.value}</code>
            </pre>
          )
        }

        const segments = splitMarkdownBlocks(blk.value)
        if (segments.length === 0) return null

        return (
          <div key={`tb-${bIdx}`} className="space-y-1.5">
            {segments.map((seg, sIdx) => {
              const segKey = `${bIdx}-${sIdx}`
              if (seg.kind === 'hr') {
                return (
                  <hr
                    key={`hr-${segKey}`}
                    className="my-1.5 border-0"
                    style={{ borderTop: '1px solid var(--border-soft)' }}
                  />
                )
              }
              if (seg.kind === 'heading') {
                return (
                  <div
                    key={`hd-${segKey}`}
                    className={`font-semibold pt-0.5 ${
                      seg.level <= 2 ? 'text-[13.5px]' : 'text-[12.5px]'
                    }`}
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {renderInlineTokens(seg.text, segKey, 0, hlQuery)}
                  </div>
                )
              }
              if (seg.kind === 'quote') {
                return (
                  <div
                    key={`qt-${segKey}`}
                    className="pl-2.5 py-0.5 space-y-1 text-[12px]"
                    style={{
                      borderLeft: '2px solid var(--accent-border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {seg.lines.map((ql, qi) => (
                      <p key={`ql-${qi}`} className="m-0">
                        {renderInlineTokens(ql, `${segKey}-q-${qi}`, 0, hlQuery)}
                      </p>
                    ))}
                  </div>
                )
              }
              if (seg.kind === 'table') {
                return (
                  <div
                    key={`tbl-${segKey}`}
                    className="overflow-x-auto rounded-lg"
                    style={{ border: '1px solid var(--border)' }}
                  >
                    <table className="w-full border-collapse text-[11.5px]">
                      <thead>
                        <tr style={{ backgroundColor: 'var(--bg-canvas)' }}>
                          {seg.headers.map((h, hi) => (
                            <th
                              key={`th-${hi}`}
                              className="px-2 py-1.5 text-left font-semibold align-top"
                              style={{
                                borderBottom: '1px solid var(--border)',
                                color: 'var(--text-primary)',
                              }}
                            >
                              {renderInlineTokens(h, `${segKey}-th-${hi}`, 0, hlQuery)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {seg.rows.map((row, ri) => (
                          <tr
                            key={`tr-${ri}`}
                            style={{
                              borderTop: ri > 0 ? '1px solid var(--border-soft)' : undefined,
                            }}
                          >
                            {seg.headers.map((_, ci) => (
                              <td
                                key={`td-${ri}-${ci}`}
                                className="px-2 py-1.5 align-top"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {renderInlineTokens(row[ci] ?? '', `${segKey}-td-${ri}-${ci}`, 0, hlQuery)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              }
              if (seg.kind === 'bullet') {
                return (
                  <div
                    key={`bl-${segKey}`}
                    className="flex items-start gap-1.5"
                    style={{ paddingLeft: `${4 + seg.indent}px` }}
                  >
                    <span
                      className="mt-[0.48em] w-1 h-1 rounded-full shrink-0"
                      style={{ backgroundColor: 'var(--accent)' }}
                    />
                    <span className="min-w-0 flex-1">
                      {renderInlineTokens(seg.text, segKey, 0, hlQuery)}
                    </span>
                  </div>
                )
              }
              if (seg.kind === 'ordered') {
                return (
                  <div
                    key={`ol-${segKey}`}
                    className="flex items-start gap-1.5"
                    style={{ paddingLeft: `${2 + seg.indent}px` }}
                  >
                    <span
                      className="font-mono-code text-[0.9em] tabular-nums shrink-0"
                      style={{ color: 'var(--accent)' }}
                    >
                      {seg.num}.
                    </span>
                    <span className="min-w-0 flex-1">
                      {renderInlineTokens(seg.text, segKey, 0, hlQuery)}
                    </span>
                  </div>
                )
              }
              return (
                <p key={`ln-${segKey}`} className="m-0">
                  {renderInlineTokens(seg.text, segKey, 0, hlQuery)}
                </p>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
