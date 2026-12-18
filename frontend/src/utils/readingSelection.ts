import type { AnnotationColor, PaperAnnotation } from '../types'

export interface TextRun {
  str: string
  left: number
  top: number
  width: number
  fontSize: number
}

// Extend the selection hit area, never the ink. Work in PDF viewport units
// before scaleX so the same gaps are filled at every zoom level.
export function selectionGaps(runs: (TextRun & { column: number })[]): number[] {
  const gaps = runs.map(() => 0)
  const lines: { first: number; last: number; right: number; hasWideGap: boolean }[] = []
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    const line = lines.at(-1)
    const prev = runs[i - 1]
    if (line && prev.column === run.column &&
        Math.abs(run.top - runs[line.first].top) < run.fontSize * 0.4 &&
        run.left >= prev.left) {
      const gap = run.left - line.right
      // Avoid bridging separate table cells or columns.
      if (gap > run.fontSize * 1.25) line.hasWideGap = true
      else if (gap > 0) gaps[i - 1] = gap
      line.last = i
      line.right = Math.max(line.right, run.left + run.width)
    } else {
      lines.push({ first: i, last: i, right: run.left + run.width, hasWideGap: false })
    }
  }
  // A short final line can otherwise lose the caret to a longer line above
  // or below it. Infer a shared right edge only from nearby aligned prose.
  lines.forEach((line, i) => {
    const start = runs[line.first]
    const em = start.fontSize
    if (line.hasWideGap || line.right - start.left < 4 * em) return
    const edges: number[] = []
    for (const other of lines.slice(Math.max(0, i - 3), i + 4)) {
      const peer = runs[other.first]
      if (other.hasWideGap || peer.column !== start.column || Math.abs(peer.left - start.left) > em * 1.6 ||
          Math.abs(peer.top - start.top) > em * 5 || Math.abs(peer.fontSize - em) > em * 0.2 ||
          other.right <= line.right) continue
      edges.push(other.right)
    }
    const edge = edges.find(x => edges.filter(y => Math.abs(y - x) < em).length >= 2)
    if (edge !== undefined) gaps[line.last] = edge - line.right
  })
  return gaps
}

// A padded run may be wider than its printed text. Selection geometry, copy,
// panning and snip extraction must still use the original text bounds.
export function textBounds(el: Element): DOMRect {
  const box = el.getBoundingClientRect()
  const fraction = el.getAttribute('data-ink-fraction')
  if (fraction) box.width *= Number(fraction)
  return box
}

// PDF margin labels are real text, sometimes in the central gutter. Require
// a vertical series aligned with prose, not merely a number near an edge.
export function withoutLineNumbers<T extends TextRun>(items: T[]): T[] {
  const numbers = items.filter(i => /^\d{1,5}$/.test(i.str.trim())).sort((a, b) => a.top - b.top)
  const prose = items.filter(i => /\p{L}{2,}/u.test(i.str))
  const excluded = new Set<T>()
  const chains: T[][] = []
  for (const n of numbers) {
    const size = n.fontSize
    const adjacent = prose.filter(p =>
      Math.abs(p.top + p.fontSize - n.top - size) < Math.max(p.fontSize, size) * 0.65)
    if (!adjacent.length || adjacent.some(p =>
      p.left < n.left + n.width + size * 0.55 && p.left + p.width > n.left - size * 0.55)) continue
    const chain = chains.find(group => {
      const last = group[group.length - 1]
      const step = +n.str - +last.str
      return (step === 1 || step === 5) && n.top - last.top >= size * 0.7 &&
        n.top - last.top <= size * 5 * step && Math.abs(size - last.fontSize) < size * 0.2 &&
        Math.min(Math.abs(n.left - last.left), Math.abs(n.left + n.width - last.left - last.width)) < size * 0.6
    })
    if (chain) chain.push(n)
    else chains.push([n])
  }
  for (const group of chains) {
    if (group.length >= 3) group.forEach(n => excluded.add(n))
  }
  return items.filter(i => !excluded.has(i))
}

function sentenceEnds(s: string): number[] {
  const boundaries: number[] = []
  for (const m of s.matchAll(/[。！？!?]+[”’"')\]]*|\.+[”’"')\]]*(?=\s|$)/g)) {
    const end = m.index! + m[0].length
    if (m[0][0] === '.' && /\b(?:e\.g|i\.e|etc|vs|figs?|eqs?|dr|mr|mrs|prof|no|al|refs?|[a-z])\.$/i.test(s.slice(0, end))) continue
    boundaries.push(end)
  }
  return boundaries
}

// This candidate is sent only on an explicit click. Do not include a second
// sentence or offer the action when the selection already ends in this column.
export function continueInNextColumn(before: string, raw: string, after: string, next: string) {
  if (!raw.trim() || !next.trim() || raw.length > 1800 || /\n\s*\n/.test(raw + after)) return
  const here = (raw + after).trimEnd()
  if (sentenceEnds(here).some(i => i >= raw.trimEnd().length)) return
  const first = next.trimStart().split(/\n\s*\n/)[0]
  const end = sentenceEnds(first)[0]
  if (!end || /^(?:fig(?:ure)?\.?|table|algorithm)\s+\d/i.test(first)) return
  const left = before.split(/\n\s*\n/).pop() || ''
  const prefix = left.slice(sentenceEnds(left).at(-1) ?? 0).trimStart()
  const join = /[-‐\u3400-\u9fff]$/.test(here) ? '' : ' '
  const result = (prefix + here + join + first.slice(0, end)).trim()
  if (result.length - raw.trim().length <= 600) return result
}

// Complete only cut sentence boundaries. No model probe, adjacent page,
// paragraph or unbounded context. Leave standalone terms and equations alone.
export function completeSentence(before: string, selected: string, after: string): string {
  const text = selected.trim()
  if (selected.trimStart() !== selected) before += selected.slice(0, selected.length - selected.trimStart().length)
  if (selected.trimEnd() !== selected) after = selected.slice(selected.trimEnd().length) + after
  if (!text || text.length > 1800 || (!/\s/.test(text) && !/[\u3400-\u9fff]/.test(text))) return text
  const left = before.split(/\n\s*\n/).pop() || ''
  const right = after.split(/\n\s*\n/)[0]
  const stops = sentenceEnds(left)
  const prefix = left.slice(stops[stops.length - 1] ?? 0).trimStart()
  if (!prefix.trim() && /[。！？!?.][”’"')\]]*$/.test(text)) return text
  const last = sentenceEnds(text + right).find(idx => idx >= text.length)
  const suffix = last ? right.slice(0, last - text.length) : ''
  if (prefix.length + suffix.length > 600 || (!prefix.trim() && !suffix.trim())) return text
  // Never prepend a fragment if the other cut edge has no identifiable ending.
  if (!last && right.trim()) return text
  return (prefix + text + suffix).trim()
}

export function selectionSentence(range: Range, text: string): string {
  const start = range.startContainer
  const end = range.endContainer
  const parent = start.parentElement?.closest('p,li,blockquote,[data-demo-article] p') ?? start.parentElement
  if (!parent || !parent.contains(end) || parent.closest('.katex')) return text
  const before = document.createRange()
  before.selectNodeContents(parent)
  before.setEnd(start, range.startOffset)
  const after = document.createRange()
  after.selectNodeContents(parent)
  after.setStart(end, range.endOffset)
  return completeSentence(before.toString(), range.toString() || text, after.toString())
}

// Only toggle when one color covers the entire selection. A selection that
// includes blank text or mixed colors gets painted uniformly on the next click.
export function coveredColor(
  rects: PaperAnnotation['rects'],
  annotations: PaperAnnotation[],
): AnnotationColor | undefined {
  if (!rects.length) return
  const painted = annotations.filter(a => a.color !== 'none')
  for (const color of new Set(painted.map(a => a.color))) {
    const spans = painted.filter(a => a.color === color).flatMap(a => a.rects).sort((a, b) => a[0] - b[0])
    if (rects.every(([left, top, right, bottom]) => {
      let cursor = left
      for (const [x0, y0, x1, y1] of spans) {
        if (x0 > cursor + 0.001) break
        if (Math.min(bottom, y1) - Math.max(top, y0) < 0.5 * Math.min(bottom - top, y1 - y0)) continue
        cursor = Math.max(cursor, x1)
        if (cursor >= right - 0.001) return true
      }
      return false
    })) return color
  }
}
