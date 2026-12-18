import { textBounds } from '../utils/readingSelection'
import type {
  PageTermOccurrence,
  PageXref,
  PaperAnnotation,
  PaperFindHit,
  TermEntry,
} from '../types'

interface PdfPageOverlaysProps {
  width: number
  height: number
  occurrences: PageTermOccurrence[]
  annotations: PaperAnnotation[]
  flashedAnnotationId?: string | null
  onFocusAnnotation?: (ann: PaperAnnotation) => void
  findHits: PaperFindHit[]
  activeFindHitId?: string | null
  xrefs: PageXref[]
  hoveredXrefId?: string | null
  activeXrefId?: string | null
  activeTermId: string | null
  highlightedTermId: string | null
}

const HL_BG: Record<string, string> = {
  none: 'transparent',
  amber: 'var(--hl-amber)',
  sage: 'var(--hl-sage)',
  rose: 'var(--hl-rose)',
}

const HL_DOT: Record<string, string> = {
  none: 'var(--accent)',
  amber: '#C8A24A',
  sage: '#6B9970',
  rose: '#C57B68',
}

export function PdfPageOverlays({
  width,
  height,
  occurrences,
  annotations,
  flashedAnnotationId,
  onFocusAnnotation,
  findHits,
  activeFindHitId,
  xrefs,
  hoveredXrefId,
  activeXrefId,
  activeTermId,
  highlightedTermId,
}: PdfPageOverlaysProps) {
  return (
    <div
      className="absolute inset-0 pointer-events-none z-10"
      style={{ width, height }}
    >
      {/* 1. Read-only warm highlighter overlays */}
      {annotations.map((ann) => {
        const bg = HL_BG[ann.color] ?? HL_BG.amber
        const isFlashed = flashedAnnotationId === ann.id
        // Keep the comment marker attached to its original text even when
        // the leading part of the highlight was erased or painted over.
        const anchor = ann.anchorRects?.[0]
        return ann.rects.map((box, bIdx) => {
          const [nx0, ny0, nx1, ny1] = box
          return (
            <div
              key={`${ann.id}-${bIdx}`}
              data-annot-id={ann.id}
              className={`pdf-annot-rect absolute ${isFlashed ? 'annot-flash' : ''}`}
              style={{
                left: `${nx0 * 100}%`,
                top: `${ny0 * 100}%`,
                width: `${Math.max(0, (nx1 - nx0) * 100)}%`,
                height: `${Math.max(0, (ny1 - ny0) * 100)}%`,
                backgroundColor: bg,
              }}
            >
              {bIdx === 0 && ann.note && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onFocusAnnotation?.(ann)
                  }}
                  title={`批注：${ann.note}`}
                  className="pointer-events-auto absolute -right-1.5 -top-1.5 w-2.5 h-2.5 rounded-full cursor-pointer transition-transform hover:scale-125"
                  style={{
                    ...(anchor && {
                      right: `calc(${(nx1 - anchor[2]) / (nx1 - nx0) * 100}% - 6px)`,
                      top: `calc(${(anchor[1] - ny0) / (ny1 - ny0) * 100}% - 6px)`,
                    }),
                    backgroundColor: HL_DOT[ann.color] ?? HL_DOT.amber,
                    border: '1px solid var(--bg-paper)',
                  }}
                />
              )}
            </div>
          )
        })
      })}

      {/* 2. Ctrl+F in-paper search highlight boxes */}
      {findHits.map((hit) => {
        const [nx0, ny0, nx1, ny1] = hit.rect
        const isActive = hit.id === activeFindHitId
        return (
          <div
            key={hit.id}
            data-find-hit-id={hit.id}
            className={`find-hit-box absolute ${isActive ? 'find-hit-active' : ''}`}
            style={{
              left: `${nx0 * 100}%`,
              top: `${ny0 * 100}%`,
              width: `${Math.max(0, (nx1 - nx0) * 100)}%`,
              height: `${Math.max(0.9, (ny1 - ny0) * 100)}%`,
            }}
          />
        )
      })}

      {/* 3. Cross-reference hotspots (invisible at rest; dotted highlight on hover) */}
      {xrefs.map((xr) => {
        const [nx0, ny0, nx1, ny1] = xr.rect
        const active = hoveredXrefId === xr.id || activeXrefId === xr.id
        return (
          <div
            key={xr.id}
            data-xref-id={xr.id}
            className={`xref-hotspot absolute ${active ? 'xref-active' : ''}`}
            style={{
              left: `${nx0 * 100}%`,
              top: `${ny0 * 100}%`,
              width: `${Math.max(0.6, (nx1 - nx0) * 100)}%`,
              height: `${Math.max(1.0, (ny1 - ny0) * 100)}%`,
            }}
          />
        )
      })}

      {/* 4. PyMuPDF term bounding boxes */}
      {occurrences.map((occ) =>
        occ.bboxes.map((box, bIdx) => {
          const [nx0, ny0, nx1, ny1] = box
          const isActive = activeTermId === occ.termId
          const isFlashed = highlightedTermId === occ.termId
          return (
            <div
              key={`${occ.id}-${bIdx}`}
              data-term-id={occ.termId}
              className={`term-overlay-box absolute ${isActive ? 'term-active' : ''} ${
                isFlashed ? 'term-flash' : ''
              }`}
              style={{
                left: `${nx0 * 100}%`,
                top: `${ny0 * 100}%`,
                width: `${Math.max(0, (nx1 - nx0) * 100)}%`,
                height: `${Math.max(1.0, (ny1 - ny0) * 100)}%`,
              }}
            />
          )
        }),
      )}
    </div>
  )
}

export function hitTestPageXref(
  clientX: number,
  clientY: number,
  wrapperRect: DOMRect,
  xrefs: PageXref[],
) {
  if (wrapperRect.width <= 0 || wrapperRect.height <= 0 || xrefs.length === 0) return null
  const nx = (clientX - wrapperRect.left) / wrapperRect.width
  const ny = (clientY - wrapperRect.top) / wrapperRect.height
  for (const xr of xrefs) {
    const [bx0, by0, bx1, by1] = xr.rect
    if (nx >= bx0 - 0.003 && nx <= bx1 + 0.003 && ny >= by0 - 0.004 && ny <= by1 + 0.004) {
      return {
        xref: xr,
        anchorRect: {
          left: wrapperRect.left + bx0 * wrapperRect.width,
          top: wrapperRect.top + by0 * wrapperRect.height,
          right: wrapperRect.left + bx1 * wrapperRect.width,
          bottom: wrapperRect.top + by1 * wrapperRect.height,
        },
      }
    }
  }
  return null
}

export function hitTestPageOccurrence(
  clientX: number,
  clientY: number,
  wrapperRect: DOMRect,
  occurrences: PageTermOccurrence[],
  terms: TermEntry[],
  pageTermsMap: Record<string, TermEntry>,
) {
  if (wrapperRect.width <= 0 || wrapperRect.height <= 0 || occurrences.length === 0) return null
  const nx = (clientX - wrapperRect.left) / wrapperRect.width
  const ny = (clientY - wrapperRect.top) / wrapperRect.height
  for (const occ of occurrences) {
    for (const box of occ.bboxes) {
      const [bx0, by0, bx1, by1] = box
      if (nx >= bx0 - 0.002 && nx <= bx1 + 0.002 && ny >= by0 - 0.003 && ny <= by1 + 0.003) {
        const resolveTerm = (id: string) => terms.find((t) => t.id === id) ?? pageTermsMap[id]
        const term = resolveTerm(occ.termId)
        if (!term) continue
        const senseIds = occ.senseTermIds && occ.senseTermIds.length > 0 ? occ.senseTermIds : [occ.termId]
        const senses: TermEntry[] = []
        const seen = new Set<string>()
        for (const sid of [term.id, ...senseIds]) {
          if (seen.has(sid)) continue
          const found = resolveTerm(sid)
          if (found) {
            seen.add(sid)
            senses.push(found)
          }
        }
        return {
          occ,
          term,
          senses,
          anchorRect: {
            left: wrapperRect.left + bx0 * wrapperRect.width,
            top: wrapperRect.top + by0 * wrapperRect.height,
            right: wrapperRect.left + bx1 * wrapperRect.width,
            bottom: wrapperRect.top + by1 * wrapperRect.height,
          },
        }
      }
    }
  }
  return null
}

export function extractNormalizedSelectionRects(
  range: Range,
  wrapperRect: DOMRect,
): [number, number, number, number][] {
  if (wrapperRect.width <= 0 || wrapperRect.height <= 0) return []
  // The browser includes enclosing span boxes as well as glyph boxes.
  // Clip glyphs to the fitted PDF run and ignore nested term wrappers.
  const root = range.commonAncestorContainer
  const layer = (root instanceof Element ? root : root.parentElement)?.closest('.pdf-text-layer')
  const glyphs: DOMRect[] = []
  if (layer) {
    for (const span of layer.querySelectorAll(':scope > span')) {
      if (!range.intersectsNode(span)) continue
      const part = document.createRange()
      part.selectNodeContents(span)
      if (span.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset)
      if (span.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset)
      if (part.collapsed || !part.toString().trim()) continue
      const box = textBounds(span)
      const ink = part.getBoundingClientRect()
      const left = Math.max(box.left, ink.left)
      const right = Math.min(box.right, ink.right)
      if (right > left) glyphs.push(new DOMRect(left, box.top, right - left, box.height))
    }
  }
  const rawRects = (layer ? glyphs : Array.from(range.getClientRects()))
    .map((r) => ({
      nx0: Math.max(0, Math.min(1, (r.left - wrapperRect.left) / wrapperRect.width)),
      ny0: Math.max(0, Math.min(1, (r.top - wrapperRect.top) / wrapperRect.height)),
      nx1: Math.max(0, Math.min(1, (r.right - wrapperRect.left) / wrapperRect.width)),
      ny1: Math.max(0, Math.min(1, (r.bottom - wrapperRect.top) / wrapperRect.height)),
    }))
    .filter((r) => {
      const w = r.nx1 - r.nx0
      const h = r.ny1 - r.ny0
      if (w < 0.003 || h < 0.003) return false
      // Reject accidental container-wide line boxes
      if (h > 0.22 && w > 0.75) return false
      return true
    })

  if (rawRects.length === 0) return []
  rawRects.sort((a, b) => a.ny0 - b.ny0 || a.nx0 - b.nx0)

  const merged: typeof rawRects = []
  for (const r of rawRects) {
    const prev = merged[merged.length - 1]
    if (prev) {
      const prevH = prev.ny1 - prev.ny0
      const currH = r.ny1 - r.ny0
      const overlapY = Math.min(prev.ny1, r.ny1) - Math.max(prev.ny0, r.ny0)
      const sameLine = overlapY > 0.45 * Math.min(prevH, currH)
      if (sameLine && r.nx0 <= prev.nx1 + 0.008 && r.nx1 >= prev.nx0 - 0.005) {
        prev.nx0 = Math.min(prev.nx0, r.nx0)
        prev.ny0 = Math.min(prev.ny0, r.ny0)
        prev.nx1 = Math.max(prev.nx1, r.nx1)
        prev.ny1 = Math.max(prev.ny1, r.ny1)
        continue
      }
    }
    merged.push({ ...r })
  }

  return merged.slice(0, 80).map((r) => [
    Number(r.nx0.toFixed(5)),
    Number(r.ny0.toFixed(5)),
    Number(r.nx1.toFixed(5)),
    Number(r.ny1.toFixed(5)),
  ])
}
