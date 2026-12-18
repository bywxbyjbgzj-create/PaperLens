import { extractTextItems, textRunProps, type PositionedTextItem } from '../utils/pdfText'
import { useEffect, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { useI18n } from '../i18n'
import type {
  ActiveTermHover,
  ActiveXrefHover,
  HoverTriggerMode,
  PageTermOccurrence,
  PageXref,
  PaperAnnotation,
  PaperFindHit,
  TermEntry,
} from '../types'
import { buildTermMatcher, segmentTextWithTerms } from '../utils/termMatcher'
import { computeSafeCanvasDpr, PDF_BASE_SCALE } from '../utils/zoom'
import {
  hitTestPageOccurrence,
  hitTestPageXref,
  PdfPageOverlays,
} from './PdfPageOverlays'

interface TextLayerMeta {
  items: PositionedTextItem[]
  scale: number
  width: number
  height: number
}

interface ContinuousPdfPageProps {
  paperId: string
  paperTermContexts: Record<string, string>
  pdfDoc: pdfjsLib.PDFDocumentProxy
  pageNum: number
  zoom: number
  isVisible: boolean
  estimatedWidth: number
  estimatedHeight: number
  onMeasured: (pageNum: number, ptWidth: number, ptHeight: number) => void
  onEnsurePageData: (pageNum: number) => void
  occurrences: PageTermOccurrence[]
  terms: TermEntry[]
  termsMap: Record<string, TermEntry>
  matcher: ReturnType<typeof buildTermMatcher>
  annotations: PaperAnnotation[]
  flashedAnnotationId?: string | null
  onFocusAnnotation?: (ann: PaperAnnotation) => void
  findHits: PaperFindHit[]
  activeFindHitId?: string | null
  xrefs: PageXref[]
  activeXrefId?: string | null
  activeTermId: string | null
  highlightedTermId: string | null
  triggerMode: HoverTriggerMode
  snipMode: boolean
  isHoverSuppressed: (buttons?: number) => boolean
  hasNativeTextSelection: () => boolean
  onTermHoverStart: (hover: ActiveTermHover, immediate?: boolean) => void
  onTermHoverEnd: () => void
  onTermClick: (hover: ActiveTermHover) => void
  onXrefHoverStart: (hover: ActiveXrefHover) => void
  onXrefHoverEnd: () => void
  onXrefClick: (xref: PageXref) => void
  onSnipCaptureCanvas: (
    pageNum: number,
    canvas: HTMLCanvasElement,
    containerRect: DOMRect,
    box: { left: number; top: number; width: number; height: number },
  ) => void
  onExitSnipMode: () => void
}

export function ContinuousPdfPage({
  paperId,
  paperTermContexts,
  pdfDoc,
  pageNum,
  zoom,
  isVisible,
  estimatedWidth,
  estimatedHeight,
  onMeasured,
  onEnsurePageData,
  occurrences,
  terms,
  termsMap,
  matcher,
  annotations,
  flashedAnnotationId,
  onFocusAnnotation,
  findHits,
  activeFindHitId,
  xrefs,
  activeXrefId,
  activeTermId,
  highlightedTermId,
  triggerMode,
  snipMode,
  isHoverSuppressed,
  hasNativeTextSelection,
  onTermHoverStart,
  onTermHoverEnd,
  onTermClick,
  onXrefHoverStart,
  onXrefHoverEnd,
  onXrefClick,
  onSnipCaptureCanvas,
}: ContinuousPdfPageProps) {
  const { bi } = useI18n()
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hasPaintedRef = useRef(false)
  const onMeasuredRef = useRef(onMeasured)
  onMeasuredRef.current = onMeasured
  const onEnsurePageDataRef = useRef(onEnsurePageData)
  onEnsurePageDataRef.current = onEnsurePageData

  const [measuredPts, setMeasuredPts] = useState<{ width: number; height: number } | null>(null)
  const [hasPainted, setHasPainted] = useState(false)
  const [textMeta, setTextMeta] = useState<TextLayerMeta | null>(null)
  const [hoveredXrefId, setHoveredXrefId] = useState<string | null>(null)
  const lastTermHitRef = useRef<string | null>(null)
  const [snipDrag, setSnipDrag] = useState<{
    startX: number
    startY: number
    currX: number
    currY: number
  } | null>(null)

  useEffect(() => {
    setMeasuredPts(null)
    hasPaintedRef.current = false
    setHasPainted(false)
    setTextMeta(null)
    if (canvasRef.current) {
      canvasRef.current.width = 0
      canvasRef.current.height = 0
    }
  }, [pdfDoc, paperId, pageNum])

  useEffect(() => {
    if (!snipMode) setSnipDrag(null)
  }, [snipMode])

  useEffect(() => {
    if (!isVisible) {
      // Release offscreen canvas backing pixels cleanly so 50+ page PDFs stay lean
      if (canvasRef.current) {
        canvasRef.current.width = 0
        canvasRef.current.height = 0
      }
      hasPaintedRef.current = false
      setHasPainted(false)
      setTextMeta(null)
      return
    }

    onEnsurePageDataRef.current(pageNum)

    let cancelled = false
    let renderTask: pdfjsLib.RenderTask | null = null
    let timerId: number | null = null

    const runRender = async () => {
      try {
        const page = await pdfDoc.getPage(pageNum)
        if (cancelled) return

        const vp1 = page.getViewport({ scale: 1 })
        setMeasuredPts((prev) =>
          prev && Math.abs(prev.width - vp1.width) < 0.5 && Math.abs(prev.height - vp1.height) < 0.5
            ? prev
            : { width: vp1.width, height: vp1.height },
        )
        onMeasuredRef.current(pageNum, vp1.width, vp1.height)

        const scale = (zoom / 100) * PDF_BASE_SCALE
        const viewport = page.getViewport({ scale })
        const dpr = computeSafeCanvasDpr(viewport.width, viewport.height)

        // Render offscreen so visible canvas keeps showing scaled previous bitmap without white flash
        const offscreen = document.createElement('canvas')
        offscreen.width = Math.max(1, Math.floor(viewport.width * dpr))
        offscreen.height = Math.max(1, Math.floor(viewport.height * dpr))
        const offCtx = offscreen.getContext('2d')
        if (!offCtx) return

        offCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
        renderTask = page.render({ canvas: offscreen, canvasContext: offCtx, viewport })
        try {
          await renderTask.promise
        } catch {
          offscreen.width = 0
          offscreen.height = 0
          return
        }

        const visible = canvasRef.current
        if (cancelled || !visible) {
          offscreen.width = 0
          offscreen.height = 0
          return
        }

        visible.width = offscreen.width
        visible.height = offscreen.height
        const visCtx = visible.getContext('2d')
        if (visCtx) {
          visCtx.setTransform(1, 0, 0, 1, 0, 0)
          visCtx.drawImage(offscreen, 0, 0)
        }
        offscreen.width = 0
        offscreen.height = 0

        hasPaintedRef.current = true
        setHasPainted(true)

        const items = await extractTextItems(page, viewport, scale)
        if (cancelled) return
        setTextMeta({
          items,
          scale,
          width: viewport.width,
          height: viewport.height,
        })
      } catch {
        // ignore transient cancel or page errors
      }
    }

    // First paint runs immediately; subsequent zoom-in-place re-renders debounce 60ms while CSS scales smoothly
    if (hasPaintedRef.current) {
      timerId = window.setTimeout(() => {
        void runRender()
      }, 60)
    } else {
      void runRender()
    }

    return () => {
      cancelled = true
      if (timerId !== null) window.clearTimeout(timerId)
      try {
        renderTask?.cancel()
      } catch {
        // ignore
      }
    }
  }, [pdfDoc, paperId, pageNum, zoom, isVisible])

  const cssScale = (zoom / 100) * PDF_BASE_SCALE
  const displayW = measuredPts ? Math.max(180, Math.round(measuredPts.width * cssScale)) : estimatedWidth
  const displayH = measuredPts ? Math.max(240, Math.round(measuredPts.height * cssScale)) : estimatedHeight
  const textScaleRatio = textMeta && textMeta.width > 0 ? displayW / textMeta.width : 1

  const handlePointerMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const wrap = wrapRef.current
    if (!wrap || isHoverSuppressed(e.buttons)) {
      lastTermHitRef.current = null
      if (hoveredXrefId) {
        setHoveredXrefId(null)
        onXrefHoverEnd()
      }
      return
    }
    const rect = wrap.getBoundingClientRect()
    const xrefHit = hitTestPageXref(e.clientX, e.clientY, rect, xrefs)
    if (xrefHit) {
      if (lastTermHitRef.current) {
        lastTermHitRef.current = null
        onTermHoverEnd()
      }
      if (hoveredXrefId !== xrefHit.xref.id) {
        setHoveredXrefId(xrefHit.xref.id)
      }
      onXrefHoverStart(xrefHit)
      return
    }
    if (hoveredXrefId) {
      setHoveredXrefId(null)
      onXrefHoverEnd()
    }

    const hit = hitTestPageOccurrence(
      e.clientX,
      e.clientY,
      rect,
      occurrences,
      terms,
      termsMap,
    )
    if (!hit) {
      if (lastTermHitRef.current) {
        lastTermHitRef.current = null
        if (triggerMode !== 'click') onTermHoverEnd()
      }
      return
    }
    const hitKey = `${hit.occ.id}-${hit.term.id}`
    const payload: ActiveTermHover = {
      term: hit.term,
      senses: hit.senses,
      contextNote: hit.occ.contextNote || paperTermContexts[hit.term.id],
      surfaceText: hit.occ.surfaceText,
      pageNum,
      anchorRect: hit.anchorRect,
    }
    if (triggerMode === 'auto' && lastTermHitRef.current !== hitKey) {
      lastTermHitRef.current = hitKey
      onTermHoverStart(payload, false)
    } else if (triggerMode === 'alt' && e.altKey) {
      lastTermHitRef.current = hitKey
      onTermHoverStart(payload, true)
    }
  }

  const handlePointerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const wrap = wrapRef.current
    if (!wrap || snipMode || hasNativeTextSelection()) return
    const rect = wrap.getBoundingClientRect()
    const xrefHit = hitTestPageXref(e.clientX, e.clientY, rect, xrefs)
    if (xrefHit) {
      e.stopPropagation()
      onXrefClick(xrefHit.xref)
      return
    }
    const hit = hitTestPageOccurrence(
      e.clientX,
      e.clientY,
      rect,
      occurrences,
      terms,
      termsMap,
    )
    if (hit) {
      e.stopPropagation()
      onTermClick({
        term: hit.term,
        senses: hit.senses,
        contextNote: hit.occ.contextNote || paperTermContexts[hit.term.id],
        surfaceText: hit.occ.surfaceText,
        pageNum,
        anchorRect: hit.anchorRect,
      })
    }
  }

  const getSnipBox = () => {
    if (!snipDrag) return null
    return {
      left: Math.min(snipDrag.startX, snipDrag.currX),
      top: Math.min(snipDrag.startY, snipDrag.currY),
      width: Math.abs(snipDrag.currX - snipDrag.startX),
      height: Math.abs(snipDrag.currY - snipDrag.startY),
    }
  }

  return (
    <div
      ref={wrapRef}
      data-pdf-page={pageNum}
      onMouseMove={handlePointerMove}
      onMouseLeave={() => {
        lastTermHitRef.current = null
        if (hoveredXrefId) {
          setHoveredXrefId(null)
          onXrefHoverEnd()
        }
        if (triggerMode !== 'click') onTermHoverEnd()
      }}
      onClick={handlePointerClick}
      className={`relative rounded-[4px] overflow-hidden select-text shrink-0 ${
        hoveredXrefId ? 'pdf-wrap-xref-hover' : ''
      }`}
      style={{
        backgroundColor: 'var(--bg-paper)',
        boxShadow: 'var(--paper-shadow)',
        width: displayW,
        height: displayH,
        cursor: hoveredXrefId ? 'pointer' : undefined,
      }}
    >
      {isVisible && (
        <>
          <canvas
            ref={canvasRef}
            className="block pdf-canvas-adaptive"
            style={{ width: '100%', height: '100%' }}
          />

          {!hasPainted && (
            <div
              className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs font-mono-code"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>
                P.{pageNum} · {bi('加载中…', 'Loading…')}
              </span>
            </div>
          )}

          <PdfPageOverlays
            width={displayW}
            height={displayH}
            occurrences={occurrences}
            annotations={annotations}
            flashedAnnotationId={flashedAnnotationId}
            onFocusAnnotation={onFocusAnnotation}
            findHits={findHits}
            activeFindHitId={activeFindHitId}
            xrefs={xrefs}
            hoveredXrefId={hoveredXrefId}
            activeXrefId={activeXrefId}
            activeTermId={activeTermId}
            highlightedTermId={highlightedTermId}
          />

          {textMeta && (
            <div
              className="pdf-text-layer z-20"
              style={{
                width: textMeta.width,
                height: textMeta.height,
                transform: Math.abs(textScaleRatio - 1) > 0.002 ? `scale(${textScaleRatio})` : undefined,
                transformOrigin: '0 0',
                cursor: hoveredXrefId ? 'pointer' : undefined,
              }}
            >
              {textMeta.items.map((item, idx) => {
                if (occurrences.length > 0) {
                  return (
                    <span
                      key={idx}
                      {...textRunProps(item)}
                    >
                      {item.str}
                    </span>
                  )
                }

                const segs = segmentTextWithTerms(item.str, matcher)
                const hasTerm = segs.some((s) => s.term)
                return (
                  <span
                    key={idx}
                    {...textRunProps(item)}
                  >
                    {hasTerm
                      ? segs.map((seg, sIdx) =>
                          seg.term ? (
                            <span
                              key={sIdx}
                              data-term-id={seg.term.id}
                              className={`term-token ${
                                activeTermId === seg.term.id ? 'term-active' : ''
                              }`}
                              style={{ position: 'static', color: 'transparent' }}
                              onMouseEnter={(e) => {
                                if (isHoverSuppressed(e.buttons)) return
                                const r = e.currentTarget.getBoundingClientRect()
                                const payload: ActiveTermHover = {
                                  term: seg.term!,
                                  senses: seg.senses,
                                  contextNote: paperTermContexts[seg.term!.id],
                                  surfaceText: seg.text,
                                  pageNum,
                                  anchorRect: {
                                    left: r.left,
                                    top: r.top,
                                    bottom: r.bottom,
                                    right: r.right,
                                  },
                                }
                                if (triggerMode === 'auto') onTermHoverStart(payload, false)
                                else if (triggerMode === 'alt' && e.altKey) onTermHoverStart(payload, true)
                              }}
                              onMouseLeave={() => {
                                if (triggerMode !== 'click') onTermHoverEnd()
                              }}
                              onClick={(e) => {
                                if (snipMode || hasNativeTextSelection()) return
                                e.stopPropagation()
                                const r = e.currentTarget.getBoundingClientRect()
                                onTermClick({
                                  term: seg.term!,
                                  senses: seg.senses,
                                  contextNote: paperTermContexts[seg.term!.id],
                                  surfaceText: seg.text,
                                  pageNum,
                                  anchorRect: {
                                    left: r.left,
                                    top: r.top,
                                    bottom: r.bottom,
                                    right: r.right,
                                  },
                                })
                              }}
                            >
                              {seg.text}
                            </span>
                          ) : (
                            <span key={sIdx} style={{ position: 'static', color: 'transparent' }}>
                              {seg.text}
                            </span>
                          ),
                        )
                      : item.str}
                  </span>
                )
              })}
            </div>
          )}

          {snipMode && hasPainted && (
            <div
              onMouseDown={(e) => {
                e.preventDefault()
                e.stopPropagation()
                const rect = e.currentTarget.getBoundingClientRect()
                const x = e.clientX - rect.left
                const y = e.clientY - rect.top
                setSnipDrag({ startX: x, startY: y, currX: x, currY: y })
              }}
              onMouseMove={(e) => {
                if (!snipDrag) return
                const rect = e.currentTarget.getBoundingClientRect()
                const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left))
                const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top))
                setSnipDrag((prev) => (prev ? { ...prev, currX: x, currY: y } : null))
              }}
              onMouseUp={(e) => {
                if (!snipDrag) return
                e.stopPropagation()
                const box = getSnipBox()
                const rect = e.currentTarget.getBoundingClientRect()
                setSnipDrag(null)
                if (!box || box.width < 16 || box.height < 12 || !canvasRef.current) return
                onSnipCaptureCanvas(pageNum, canvasRef.current, rect, box)
              }}
              className="absolute inset-0 z-30 cursor-crosshair select-none"
              style={{ backgroundColor: 'rgba(34, 32, 30, 0.08)' }}
            >
              {(() => {
                const box = getSnipBox()
                if (!box) return null
                return (
                  <div
                    className="absolute pointer-events-none"
                    style={{
                      left: box.left,
                      top: box.top,
                      width: box.width,
                      height: box.height,
                      border: '1.5px dashed var(--accent)',
                      backgroundColor: 'var(--accent-soft)',
                    }}
                  />
                )
              })()}
            </div>
          )}
        </>
      )}

      {/* Subtle page number watermark inside placeholder/footer */}
      <div
        className="pointer-events-none absolute right-2.5 bottom-2 px-1.5 py-0.5 rounded text-[10px] font-mono-code opacity-55"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-muted)',
        }}
      >
        P.{pageNum}
      </div>
    </div>
  )
}
