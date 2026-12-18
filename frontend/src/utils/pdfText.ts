import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { completeSentence, continueInNextColumn, selectionGaps, textBounds, withoutLineNumbers, type TextRun } from './readingSelection'

export interface PositionedTextItem extends TextRun {
  scaleX: number
  fontFamily: string
  column: number
  hitGap?: number
}

export async function extractTextItems(
  page: pdfjsLib.PDFPageProxy,
  viewport: pdfjsLib.PageViewport,
  scale: number,
): Promise<PositionedTextItem[]> {
  const content = await page.getTextContent()
  const ctx = document.createElement('canvas').getContext('2d')
  const items: PositionedTextItem[] = []
  for (const raw of content.items) {
    if (!('str' in raw) || !raw.str.trim()) continue
    const tx = pdfjsLib.Util.transform(viewport.transform, raw.transform)
    const fontSize = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12
    const font = content.styles[raw.fontName]
    const fontFamily = font?.fontFamily || 'serif'
    const top = tx[5] - fontSize * (font?.ascent || 0.85)
    const width = raw.width ? raw.width * scale : raw.str.length * fontSize * 0.52
    if (ctx) ctx.font = String(fontSize) + 'px ' + fontFamily
    const measured = ctx?.measureText(raw.str).width || width
    items.push({ str: raw.str, left: tx[4], top, fontSize, width, scaleX: width / measured, fontFamily, column: 0 })
  }
  const body = orderColumns(withoutLineNumbers(items), viewport.width / 2)
  const gaps = selectionGaps(body)
  body.forEach((item, i) => { item.hitGap = gaps[i] })
  return body
}

function orderColumns(body: PositionedTextItem[], mid: number) {
  // Reorder interleaved lines only where both columns have a repeated gutter.
  const leftLines = body.filter(i => i.width > mid * 0.32 && i.left + i.width < mid)
  const paired = body.filter(i => i.width > mid * 0.32 && i.left > mid && i.left < mid * 1.25 &&
    leftLines.some(l => Math.abs(l.top - i.top) < Math.max(l.fontSize, i.fontSize) * 0.65))
  if (paired.length < 3) return body
  const result: PositionedTextItem[] = []
  let right: PositionedTextItem[] = []
  for (const run of body) {
    if (run.left >= mid) {
      run.column = 2
      right.push(run)
    } else if (run.left + run.width <= mid) {
      run.column = 1
      result.push(run)
    } else {
      result.push(...right, run)
      right = []
    }
  }
  return result.concat(right)
}

export function textRunProps(item: PositionedTextItem) {
  const gap = item.hitGap ?? 0
  return {
    'data-column': item.column,
    'data-ink-fraction': gap ? item.width / (item.width + gap) : undefined,
    style: {
      left: item.left, top: item.top, fontSize: item.fontSize, fontFamily: item.fontFamily,
      transform: 'scaleX(' + item.scaleX + ')',
      paddingRight: gap ? gap / item.scaleX : undefined,
    },
  }
}

function separator(a: HTMLElement, b: HTMLElement) {
  if (a.dataset.column !== b.dataset.column) return '\n\n'
  const r = textBounds(a)
  const s = b.getBoundingClientRect()
  const h = Math.max(r.height, s.height)
  if (Math.abs(s.top - r.top) > h * 1.9) return '\n\n'
  if (/\s$/.test(a.textContent || '') || /^\s/.test(b.textContent || '')) return ''
  if (s.top - r.top > h * 0.6) return /[-‐]$/.test(a.textContent || '') ? '' : ' '
  return s.left - r.right > h * 0.14 ? ' ' : ''
}

// Range.toString() loses word breaks between absolutely positioned spans.
// Walk the same runs used to draw the selection and keep context local.
export function readPdfSelection(range: Range, layer: Element) {
  const runs = Array.from(layer.querySelectorAll<HTMLElement>(':scope > span'))
  const selected = runs.filter(el => range.intersectsNode(el))
  if (!selected.length) return null
  const first = selected[0]
  const last = selected[selected.length - 1]
  const head = document.createRange()
  head.selectNodeContents(first)
  if (first.contains(range.startContainer)) head.setEnd(range.startContainer, range.startOffset)
  else head.collapse(true)
  const tail = document.createRange()
  tail.selectNodeContents(last)
  if (last.contains(range.endContainer)) tail.setStart(range.endContainer, range.endOffset)
  else tail.collapse(false)
  let before = head.toString()
  let after = tail.toString()
  const full = selected.map((el, i) => (i ? separator(selected[i - 1], el) : '') + el.textContent).join('')
  const raw = full.slice(before.length, full.length - after.length)
  const text = raw.trim()
  if (!text) return null
  for (let i = runs.indexOf(first) - 1; i >= 0 && before.length < 700; i--) {
    const gap = separator(runs[i], runs[i + 1])
    if (gap === '\n\n') break
    before = runs[i].textContent + gap + before
  }
  let i = runs.indexOf(last) + 1
  for (; i < runs.length && after.length < 700; i++) {
    const gap = separator(runs[i - 1], runs[i])
    if (gap === '\n\n') break
    after += gap + runs[i].textContent
  }
  let nextColumn: string | undefined
  if (first.dataset.column === '1' && last.dataset.column === '1' && runs[i]?.dataset.column === '2' &&
      after.length <= 600 && runs[i].getBoundingClientRect().top < last.getBoundingClientRect().bottom) {
    let next = runs[i].textContent || ''
    for (let j = i + 1; j < runs.length && next.length < 700; j++) {
      const gap = separator(runs[j - 1], runs[j])
      if (gap === '\n\n') break
      next += gap + runs[j].textContent
    }
    nextColumn = continueInNextColumn(before, raw, after, next)
  }
  return { text, sentence: text.includes('\n\n') ? text : completeSentence(before, raw, after), nextColumn }
}

// A split highlight retains the full quotation in Notes, but clicking a
// remaining fragment should act on just its own text.
export function readHighlightFragment(page: HTMLElement, box: number[]) {
  const layer = page.querySelector('.pdf-text-layer')
  if (!layer || !document.caretRangeFromPoint) return null
  const bounds = page.getBoundingClientRect()
  const [left, top, right, bottom] = box
  const y = bounds.top + (top + bottom) * bounds.height / 2
  const start = document.caretRangeFromPoint(bounds.left + left * bounds.width + 0.5, y)
  const end = document.caretRangeFromPoint(bounds.left + right * bounds.width - 0.5, y)
  if (!start || !end || !layer.contains(start.startContainer) || !layer.contains(end.startContainer)) return null
  start.setEnd(end.startContainer, end.startOffset)
  return start.collapsed ? null : readPdfSelection(start, layer)
}
