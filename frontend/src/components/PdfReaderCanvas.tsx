import { coveredColor, selectionSentence, textBounds } from '../utils/readingSelection'
import { extractTextItems, readHighlightFragment, readPdfSelection, textRunProps, type PositionedTextItem } from '../utils/pdfText'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import katex from 'katex'
import { ArrowLeft, ChevronDown, ChevronUp, Crop, FileUp, Loader2, Search, X } from 'lucide-react'
import { api } from '../api/client'
import { useOverflowDragPan } from '../hooks/useOverflowDragPan'
import { useI18n } from '../i18n'
import type {
  ActiveTermHover,
  ActiveXrefHover,
  HoverTriggerMode,
  PageTermOccurrence,
  PageXref,
  Paper,
  PaperAnnotation,
  PaperFindHit,
  ReaderViewMode,
  TermEntry,
} from '../types'
import { buildTermMatcher, segmentTextWithTerms } from '../utils/termMatcher'
import {
  computeFitWidthZoom,
  computeSafeCanvasDpr,
  consumeWheelZoomDelta,
  PDF_BASE_SCALE,
} from '../utils/zoom'
import { ContinuousPdfPage } from './ContinuousPdfPage'
import { MathBlock } from './MathText'
import {
  extractNormalizedSelectionRects,
  hitTestPageOccurrence,
  hitTestPageXref,
  PdfPageOverlays,
} from './PdfPageOverlays'
import type { TextSelectionState } from './SelectionFloatMenu'

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

export interface SnipCapturePayload {
  pageNum: number
  imageDataUrl?: string | null
  fallbackText?: string
  anchorRect: {
    left: number
    top: number
    bottom: number
    right: number
  }
}

interface PrerenderEntry {
  canvas: HTMLCanvasElement
  width: number
  height: number
  ptWidth: number
  ptHeight: number
  cssWidth: number
  cssHeight: number
  textItems: PositionedTextItem[]
}

interface PdfReaderCanvasProps {
  paper: Paper
  terms: TermEntry[]
  termsVersion?: number
  currentPage: number
  onPageChange: (page: number) => void
  onTotalPagesDetected?: (paperId: string, pageCount: number) => void
  zoom: number
  onZoomChange?: (nextZoom: number) => void
  onFitWidthZoomChange?: (fitZoom: number) => void
  viewMode: ReaderViewMode
  singlePageWheelFlip?: boolean
  jumpNonce?: number
  jumpTargetNy?: number | null
  showUnderlines: boolean
  triggerMode: HoverTriggerMode
  snipMode: boolean
  onExitSnipMode: () => void
  onSnipComplete: (payload: SnipCapturePayload) => void
  activeTermId: string | null
  highlightedTermId: string | null
  onTermHoverStart: (hover: ActiveTermHover, immediate?: boolean) => void
  onTermHoverEnd: () => void
  onTermClick: (hover: ActiveTermHover) => void
  hasSelection: boolean
  onCancelPendingHover: () => void
  onSelectionChange: (sel: TextSelectionState | null) => void
  onDropLocalPdf: (file: File) => void
  onPaperIndexed?: (paperId: string) => void
  onAttachPdfToPaper?: (paperId: string, file: File) => void
  // v1.3 features
  annotations: PaperAnnotation[]
  flashedAnnotationId?: string | null
  onFocusAnnotation?: (ann: PaperAnnotation) => void
  findOpen: boolean
  findQuery: string
  onFindQueryChange: (q: string) => void
  findHits: PaperFindHit[]
  activeFindIdx: number
  findLoading?: boolean
  findMore: boolean
  findFailed: boolean
  onFindRetry: () => void
  onFindPage: (page: number) => void
  onFindNext: () => void
  onFindPrev: () => void
  onCloseFind: () => void
  xrefsByPage: Record<number, PageXref[]>
  onEnsurePageXrefs: (pageNum: number) => void
  activeXrefId?: string | null
  onXrefHoverStart: (hover: ActiveXrefHover) => void
  onXrefHoverEnd: () => void
  onXrefClick: (xref: PageXref) => void
  jumpHistory: number[]
  onJumpBack: () => void
}

export function PdfReaderCanvas({
  paper,
  terms,
  termsVersion = 0,
  currentPage,
  onPageChange,
  onTotalPagesDetected,
  zoom,
  onZoomChange,
  onFitWidthZoomChange,
  viewMode,
  singlePageWheelFlip = false,
  jumpNonce = 0,
  jumpTargetNy = null,
  showUnderlines,
  triggerMode,
  snipMode,
  onExitSnipMode,
  onSnipComplete,
  activeTermId,
  highlightedTermId,
  onTermHoverStart,
  onTermHoverEnd,
  onTermClick,
  hasSelection,
  onCancelPendingHover,
  onSelectionChange,
  onDropLocalPdf,
  onPaperIndexed,
  onAttachPdfToPaper,
  annotations,
  flashedAnnotationId,
  onFocusAnnotation,
  findOpen,
  findQuery,
  onFindQueryChange,
  findHits,
  activeFindIdx,
  findLoading = false,
  findMore,
  findFailed,
  onFindRetry,
  onFindPage,
  onFindNext,
  onFindPrev,
  onCloseFind,
  xrefsByPage,
  onEnsurePageXrefs,
  activeXrefId,
  onXrefHoverStart,
  onXrefHoverEnd,
  onXrefClick,
  jumpHistory,
  onJumpBack,
}: PdfReaderCanvasProps) {
  const { bi } = useI18n()
  const matcher = useMemo(() => buildTermMatcher(terms), [terms])
  const [dragOver, setDragOver] = useState(false)

  const pdfSourceUrl = paper.pdfUrl || paper.localPdfUrl
  const mainRef = useRef<HTMLElement | null>(null)
  const dragPan = useOverflowDragPan(mainRef, {
    disabled: snipMode,
    onBlankClick: () => onSelectionChange(null),
  })
  const { refreshCanPan } = dragPan
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const pdfWrapRef = useRef<HTMLDivElement | null>(null)
  const demoArticleRef = useRef<HTMLElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null)
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => refreshCanPan())
    return () => window.cancelAnimationFrame(raf)
  }, [zoom, viewMode, currentPage, pdfDoc, paper.id, refreshCanPan])
  const [pdfLoading, setPdfLoading] = useState(false)
  const [pdfError, setPdfError] = useState<string | null>(null)
  const [singlePagePts, setSinglePagePts] = useState<{ width: number; height: number } | null>(null)
  const [singleTextMeta, setSingleTextMeta] = useState<{
    items: PositionedTextItem[]
    width: number
    height: number
  } | null>(null)
  const [pageOccurrences, setPageOccurrences] = useState<PageTermOccurrence[]>([])
  const [pageTermsMap, setPageTermsMap] = useState<Record<string, TermEntry>>({})
  const [hoveredXrefId, setHoveredXrefId] = useState<string | null>(null)
  const lastHitKeyRef = useRef<string | null>(null)

  // Continuous scroll & virtualization state
  const [defaultPagePts, setDefaultPagePts] = useState<{ width: number; height: number }>({
    width: 612,
    height: 792,
  })
  const [pagePtsMap, setPagePtsMap] = useState<Record<number, { width: number; height: number }>>({})
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]))
  const [continuousOccMap, setContinuousOccMap] = useState<
    Record<number, { occurrences: PageTermOccurrence[]; termsMap: Record<string, TermEntry> }>
  >({})
  const requestedOccPagesRef = useRef<Set<number>>(new Set())
  const isProgrammaticScrollRef = useRef(false)
  const programmaticTimerRef = useRef<number | null>(null)
  const isZoomAnchoringRef = useRef(false)
  const zoomAnchorRafRef = useRef<number | null>(null)
  const prevZoomRef = useRef(zoom)
  const scrollAnchorRef = useRef<{
    pageNum: number
    relY: number
    relX: number
    viewportOffsetY: number
  } | null>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const onZoomChangeRef = useRef(onZoomChange)
  onZoomChangeRef.current = onZoomChange
  const wheelAccumRef = useRef(0)
  const viewModeRef = useRef(viewMode)
  viewModeRef.current = viewMode
  const singlePageWheelFlipRef = useRef(singlePageWheelFlip)
  singlePageWheelFlipRef.current = singlePageWheelFlip
  const currentPageRef = useRef(currentPage)
  currentPageRef.current = currentPage
  const totalPagesRef = useRef(1)
  const snipModeRef = useRef(snipMode)
  snipModeRef.current = snipMode
  const onPageChangeRef = useRef(onPageChange)
  onPageChangeRef.current = onPageChange
  const pageWheelAccumRef = useRef(0)
  const pageWheelLastTsRef = useRef(0)
  const pageWheelLockUntilRef = useRef(0)
  const pendingScrollEdgeRef = useRef<'top' | 'bottom' | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)

  // Single-page adjacent pre-render cache (#7)
  const prerenderCacheRef = useRef<Map<string, PrerenderEntry>>(new Map())

  const [snipDrag, setSnipDrag] = useState<{
    startX: number
    startY: number
    currX: number
    currY: number
  } | null>(null)

  useEffect(() => {
    if (!snipMode) setSnipDrag(null)
  }, [snipMode])

  useLayoutEffect(() => {
    if (!findOpen) return
    findInputRef.current?.focus({ preventScroll: true })
    findInputRef.current?.select()
  }, [findOpen])

  // Reset per-paper caches on paper switch or terms update
  useEffect(() => {
    prerenderCacheRef.current.clear()
    setContinuousOccMap({})
    requestedOccPagesRef.current.clear()
    setPagePtsMap({})
    setSinglePagePts(null)
    setSingleTextMeta(null)
    scrollAnchorRef.current = null
    setHoveredXrefId(null)
    lastHitKeyRef.current = null
  }, [paper.id, termsVersion])

  useEffect(() => {
    prerenderCacheRef.current.clear()
  }, [zoom])

  // Track reader viewport width for Fit-Width zoom calculations
  useEffect(() => {
    const el = mainRef.current
    if (!el) return
    const updateWidth = () => setContainerWidth(el.clientWidth)
    updateWidth()
    const ro = new ResizeObserver(updateWidth)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Report live Fit-Width zoom for current page/paper
  useEffect(() => {
    if (!onFitWidthZoomChange || containerWidth <= 0) return
    if (pdfSourceUrl) {
      const pts = pagePtsMap[currentPage] ?? singlePagePts ?? defaultPagePts
      onFitWidthZoomChange(computeFitWidthZoom(containerWidth, pts.width, 56, PDF_BASE_SCALE))
    } else {
      onFitWidthZoomChange(computeFitWidthZoom(containerWidth, 780, 56, 1))
    }
  }, [
    onFitWidthZoomChange,
    containerWidth,
    pdfSourceUrl,
    currentPage,
    pagePtsMap,
    singlePagePts,
    defaultPagePts,
  ])

  // Ctrl/Cmd + Mouse Wheel smooth zoom & single-page edge wheel page flip
  useEffect(() => {
    const el = mainRef.current
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (!onZoomChangeRef.current) return
        e.preventDefault()
        e.stopPropagation()
        const next = consumeWheelZoomDelta(wheelAccumRef, e.deltaY, zoomRef.current)
        if (next !== null && next !== zoomRef.current) {
          onZoomChangeRef.current(next)
        }
        return
      }
      if (
        viewModeRef.current !== 'single' ||
        !singlePageWheelFlipRef.current ||
        snipModeRef.current
      ) {
        pageWheelAccumRef.current = 0
        return
      }
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.deltaY === 0) {
        return
      }
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
      const atTop = el.scrollTop <= 2
      const atBottom = maxScrollTop <= 2 || el.scrollTop >= maxScrollTop - 2
      const canFlipDown = e.deltaY > 0 && atBottom && currentPageRef.current < totalPagesRef.current
      const canFlipUp = e.deltaY < 0 && atTop && currentPageRef.current > 1
      if (!canFlipDown && !canFlipUp) {
        pageWheelAccumRef.current = 0
        return
      }
      e.preventDefault()
      const now = performance.now()
      if (now < pageWheelLockUntilRef.current) {
        return
      }
      if (
        now - pageWheelLastTsRef.current > 260 ||
        (pageWheelAccumRef.current !== 0 &&
          Math.sign(pageWheelAccumRef.current) !== Math.sign(e.deltaY))
      ) {
        pageWheelAccumRef.current = 0
      }
      pageWheelLastTsRef.current = now
      pageWheelAccumRef.current += e.deltaY
      if (Math.abs(pageWheelAccumRef.current) >= 60) {
        const dir = pageWheelAccumRef.current > 0 ? 1 : -1
        pageWheelAccumRef.current = 0
        pageWheelLockUntilRef.current = now + 340
        pendingScrollEdgeRef.current = dir > 0 ? 'top' : 'bottom'
        onPageChangeRef.current(
          Math.max(1, Math.min(totalPagesRef.current, currentPageRef.current + dir)),
        )
      }
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [])

  const syncVisiblePagesFromViewport = useCallback(() => {
    if (viewMode !== 'continuous' || !pdfDoc || !mainRef.current) return
    const root = mainRef.current
    const nodes = root.querySelectorAll<HTMLElement>('[data-pdf-page]')
    if (nodes.length === 0) return

    const cRect = root.getBoundingClientRect()
    const mountTop = cRect.top - 1050
    const mountBottom = cRect.bottom + 1050
    const retainTop = cRect.top - 1750
    const retainBottom = cRect.bottom + 1750

    const mustMount: number[] = []
    const retainSet = new Set<number>()

    nodes.forEach((node) => {
      const pn = Number(node.dataset.pdfPage)
      if (!pn) return
      const r = node.getBoundingClientRect()
      if (r.bottom >= mountTop && r.top <= mountBottom) {
        mustMount.push(pn)
      } else if (r.bottom >= retainTop && r.top <= retainBottom) {
        retainSet.add(pn)
      }
    })

    if (mustMount.length === 0) {
      for (let d = -1; d <= 1; d += 1) {
        const np = currentPage + d
        if (np >= 1 && np <= pdfDoc.numPages) mustMount.push(np)
      }
    }

    const minMount = Math.min(...mustMount)
    const maxMount = Math.max(...mustMount)
    for (let d = -1; d <= 1; d += 1) {
      const pLow = minMount + d
      const pHigh = maxMount + d
      if (pLow >= 1 && pLow <= pdfDoc.numPages) mustMount.push(pLow)
      if (pHigh >= 1 && pHigh <= pdfDoc.numPages) mustMount.push(pHigh)
    }

    setVisiblePages((prev) => {
      const next = new Set<number>()
      for (const p of mustMount) next.add(p)
      for (const p of prev) {
        if (retainSet.has(p)) next.add(p)
      }
      if (next.size === prev.size && Array.from(next).every((p) => prev.has(p))) {
        return prev
      }
      return next
    })
  }, [viewMode, pdfDoc, currentPage])

  const captureScrollAnchor = useCallback(() => {
    const container = mainRef.current
    if (!container) return
    if (container.scrollTop <= 2 && container.scrollLeft <= 2) {
      scrollAnchorRef.current = null
      return
    }
    const cRect = container.getBoundingClientRect()
    const targetY = cRect.top + Math.min(cRect.height * 0.35, 220)
    const centerX = cRect.left + cRect.width * 0.5
    const nodes = container.querySelectorAll<HTMLElement>('[data-pdf-page]')
    let picked: HTMLElement | null = null
    let bestDist = Infinity
    nodes.forEach((node) => {
      const r = node.getBoundingClientRect()
      const dist =
        targetY >= r.top && targetY <= r.bottom
          ? 0
          : Math.min(Math.abs(r.top - targetY), Math.abs(r.bottom - targetY))
      if (dist < bestDist) {
        bestDist = dist
        picked = node
      }
    })
    if (!picked) return
    const pickedEl = picked as HTMLElement
    const pn = Number(pickedEl.dataset.pdfPage)
    if (!pn) return
    const pRect = pickedEl.getBoundingClientRect()
    scrollAnchorRef.current = {
      pageNum: pn,
      relY: Math.max(0, Math.min(1, (targetY - pRect.top) / Math.max(1, pRect.height))),
      relX: Math.max(0, Math.min(1, (centerX - pRect.left) / Math.max(1, pRect.width))),
      viewportOffsetY: targetY - cRect.top,
    }
  }, [])

  // Preserve reading point & re-evaluate mounted continuous pages synchronously after zoom changes
  useLayoutEffect(() => {
    if (prevZoomRef.current === zoom) return
    prevZoomRef.current = zoom

    const container = mainRef.current
    const anchor = scrollAnchorRef.current
    if (container && anchor && (container.scrollTop > 2 || container.scrollLeft > 2)) {
      const targetEl = container.querySelector<HTMLElement>(
        `[data-pdf-page="${anchor.pageNum}"]`,
      )
      if (targetEl) {
        const cRect = container.getBoundingClientRect()
        const pRect = targetEl.getBoundingClientRect()
        const nextTop =
          container.scrollTop +
          (pRect.top - cRect.top) +
          anchor.relY * pRect.height -
          anchor.viewportOffsetY
        const nextLeft =
          container.scrollWidth > container.clientWidth
            ? container.scrollLeft +
              (pRect.left - cRect.left) +
              anchor.relX * pRect.width -
              cRect.width * 0.5
            : 0
        isZoomAnchoringRef.current = true
        if (zoomAnchorRafRef.current !== null) window.cancelAnimationFrame(zoomAnchorRafRef.current)
        container.scrollTop = Math.max(0, nextTop)
        container.scrollLeft = Math.max(0, nextLeft)
        zoomAnchorRafRef.current = window.requestAnimationFrame(() => {
          zoomAnchorRafRef.current = null
          isZoomAnchoringRef.current = false
        })
      }
    }

    syncVisiblePagesFromViewport()
  }, [zoom, viewMode, syncVisiblePagesFromViewport])

  // Single-page scroll on page switch (continuous mode handled by jumpNonce effect)
  useEffect(() => {
    if (viewMode === 'single') {
      scrollAnchorRef.current = null
      const edge = pendingScrollEdgeRef.current
      pendingScrollEdgeRef.current = null
      if (jumpTargetNy != null && mainRef.current) {
        const pts = singlePagePts ?? pagePtsMap[currentPage] ?? defaultPagePts
        const h = Math.max(240, Math.round(pts.height * ((zoom / 100) * PDF_BASE_SCALE)))
        const yPx = Math.max(0, jumpTargetNy * h - 90)
        mainRef.current.scrollTo({ top: yPx, behavior: 'smooth' })
      } else if (edge === 'bottom' && mainRef.current) {
        window.requestAnimationFrame(() => {
          const el = mainRef.current
          if (!el) return
          el.scrollTo({ top: Math.max(0, el.scrollHeight - el.clientHeight), left: 0 })
        })
      } else {
        mainRef.current?.scrollTo({ top: 0, left: 0 })
      }
    }
  }, [paper.id, currentPage, jumpNonce, viewMode])

  // Scroll to target page/offset in continuous mode on jumpNonce or mode toggle
  useEffect(() => {
    if (viewMode !== 'continuous' || !pdfDoc) return
    setVisiblePages((prev) => {
      const next = new Set(prev)
      for (let d = -1; d <= 1; d += 1) {
        const p = currentPage + d
        if (p >= 1 && p <= pdfDoc.numPages) next.add(p)
      }
      return next
    })
    const container = mainRef.current
    if (!container) return
    const targetEl = container.querySelector<HTMLElement>(`[data-pdf-page="${currentPage}"]`)
    if (!targetEl) return
    isProgrammaticScrollRef.current = true
    if (programmaticTimerRef.current) window.clearTimeout(programmaticTimerRef.current)
    programmaticTimerRef.current = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false
      captureScrollAnchor()
      syncVisiblePagesFromViewport()
    }, 520)

    const cRect = container.getBoundingClientRect()
    const tRect = targetEl.getBoundingClientRect()
    const nyOffset = jumpTargetNy != null ? jumpTargetNy * tRect.height - 80 : 0
    const nextTop = container.scrollTop + (tRect.top - cRect.top) - 16 + nyOffset
    container.scrollTo({ top: Math.max(0, nextTop), behavior: jumpNonce > 0 ? 'smooth' : 'auto' })
    window.requestAnimationFrame(() => syncVisiblePagesFromViewport())
  }, [viewMode, jumpNonce, pdfDoc?.numPages])

  // Scroll to active Ctrl+F hit on same page if needed
  const activeFindHit = findHits[activeFindIdx]
  useEffect(() => {
    if (!findOpen || !activeFindHit || !mainRef.current) return
    const container = mainRef.current
    const wrap = container.querySelector<HTMLElement>(
      `[data-pdf-page="${activeFindHit.pageNum}"]`,
    )
    if (!wrap) return
    const cRect = container.getBoundingClientRect()
    const wRect = wrap.getBoundingClientRect()
    const [x0, y0, x1, y1] = activeFindHit.rect
    const hitCenterY = wRect.top + ((y0 + y1) * 0.5) * wRect.height
    const hitLeft = wRect.left + x0 * wRect.width
    const hitRight = wRect.left + x1 * wRect.width
    const top = hitCenterY < cRect.top + 60 || hitCenterY > cRect.bottom - 60
      ? hitCenterY - (cRect.top + cRect.height * 0.35) : 0
    const left = hitLeft < cRect.left || hitRight > cRect.left + container.clientWidth
      ? (hitLeft + hitRight) / 2 - cRect.left - container.clientWidth / 2 : 0
    if (top || left) container.scrollBy({ top, left, behavior: 'smooth' })
  }, [findOpen, activeFindHit?.id, viewMode, singlePagePts?.height, zoom])

  // Load real PDF document with bundled offline CMap & standard math font assets
  useEffect(() => {
    if (!pdfSourceUrl) {
      setPdfDoc(null)
      setPdfError(null)
      setSinglePagePts(null)
      setSingleTextMeta(null)
      setPageOccurrences([])
      setPageTermsMap({})
      return
    }

    let cancelled = false
    setPdfLoading(true)
    setPdfError(null)

    const loadingTask = pdfjsLib.getDocument({
      url: pdfSourceUrl,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
    })
    loadingTask.promise
      .then(async (doc) => {
        if (cancelled) return
        setPdfDoc(doc)
        setPdfLoading(false)
        onTotalPagesDetected?.(paper.id, doc.numPages)
        try {
          const p1 = await doc.getPage(1)
          const vp1 = p1.getViewport({ scale: 1 })
          if (!cancelled) {
            setDefaultPagePts({ width: vp1.width, height: vp1.height })
          }
        } catch {
          // keep default letter size
        }
      })
      .catch((err) => {
        if (cancelled) return
        setPdfLoading(false)
        setPdfError(`无法解析该 PDF 文件：${err?.message ?? '未知错误'}`)
      })

    return () => {
      cancelled = true
      loadingTask.destroy().catch(() => {})
    }
  }, [paper.id, pdfSourceUrl])

  // Single-page mode: fetch PyMuPDF term boxes + cross-references for currentPage
  useEffect(() => {
    if (viewMode !== 'single') return
    if (!paper.pdfUrl) {
      setPageOccurrences([])
      setPageTermsMap({})
      return
    }
    onEnsurePageXrefs(currentPage)
    let cancelled = false
    api
      .getPaperTerms(paper.id, currentPage)
      .then((res) => {
        if (cancelled) return
        setPageOccurrences(res.occurrences)
        setPageTermsMap(res.termsMap)
        if (res.pageCount && res.pageCount > 0) {
          onTotalPagesDetected?.(paper.id, res.pageCount)
        }
        if (res.justIndexed) {
          onPaperIndexed?.(paper.id)
        }
      })
      .catch(() => {
        if (!cancelled) setPageOccurrences([])
      })
    return () => {
      cancelled = true
    }
  }, [viewMode, paper.id, paper.pdfUrl, paper.summary.updatedAt, currentPage, terms.length, termsVersion])

  // Single-page mode render + adjacent-page idle offscreen pre-render cache (#7)
  const lastRenderedSinglePageKeyRef = useRef<string>('')
  useEffect(() => {
    if (viewMode !== 'single' || !pdfDoc || !canvasRef.current) return
    let cancelled = false
    let renderTask: pdfjsLib.RenderTask | null = null
    let idleHandle: number | null = null
    let idleUsesRic = false
    let debounceTimer: number | null = null

    const safePage = Math.min(Math.max(1, currentPage), pdfDoc.numPages)
    const pageIdentity = `${paper.id}:${safePage}`
    const isSamePageZoomUpdate = lastRenderedSinglePageKeyRef.current === pageIdentity
    const scale = (zoom / 100) * PDF_BASE_SCALE
    const cacheKey = `${paper.id}:${safePage}:${zoom}`

    if (!isSamePageZoomUpdate) {
      setSingleTextMeta(null)
    }

    const scheduleAdjacentPrerender = () => {
      const candidates = [safePage + 1, safePage - 1].filter(
        (p) => p >= 1 && p <= pdfDoc.numPages && !prerenderCacheRef.current.has(`${paper.id}:${p}:${zoom}`),
      )
      if (candidates.length === 0) return

      const runOne = async () => {
        for (const pNum of candidates) {
          if (cancelled) return
          const k = `${paper.id}:${pNum}:${zoom}`
          if (prerenderCacheRef.current.has(k)) continue
          try {
            const p = await pdfDoc.getPage(pNum)
            if (cancelled) return
            const vp1 = p.getViewport({ scale: 1 })
            const vp = p.getViewport({ scale })
            const dpr = computeSafeCanvasDpr(vp.width, vp.height)
            const off = document.createElement('canvas')
            off.width = Math.max(1, Math.floor(vp.width * dpr))
            off.height = Math.max(1, Math.floor(vp.height * dpr))
            const offCtx = off.getContext('2d')
            if (!offCtx) continue
            offCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
            const t = p.render({ canvas: off, canvasContext: offCtx, viewport: vp })
            await t.promise
            if (cancelled) {
              off.width = 0
              off.height = 0
              return
            }
            const items = await extractTextItems(p, vp, scale)
            if (cancelled) {
              off.width = 0
              off.height = 0
              return
            }
            const cache = prerenderCacheRef.current
            cache.set(k, {
              canvas: off,
              width: off.width,
              height: off.height,
              ptWidth: vp1.width,
              ptHeight: vp1.height,
              cssWidth: vp.width,
              cssHeight: vp.height,
              textItems: items,
            })
            while (cache.size > 4) {
              const oldest = cache.keys().next().value
              if (oldest) cache.delete(oldest)
              else break
            }
          } catch {
            // ignore cancelled pre-render
          }
        }
      }

      const w = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
        cancelIdleCallback?: (id: number) => void
      }
      if (typeof w.requestIdleCallback === 'function') {
        idleUsesRic = true
        idleHandle = w.requestIdleCallback(() => void runOne(), { timeout: 500 })
      } else {
        idleUsesRic = false
        idleHandle = window.setTimeout(() => void runOne(), 180)
      }
    }

    const cached = prerenderCacheRef.current.get(cacheKey)
    if (cached && canvasRef.current) {
      const canvas = canvasRef.current
      canvas.width = cached.width
      canvas.height = cached.height
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.drawImage(cached.canvas, 0, 0)
      }
      lastRenderedSinglePageKeyRef.current = pageIdentity
      setSinglePagePts({ width: cached.ptWidth, height: cached.ptHeight })
      setSingleTextMeta({
        items: cached.textItems,
        width: cached.cssWidth,
        height: cached.cssHeight,
      })
      scheduleAdjacentPrerender()
    } else {
      const runSingleRender = async () => {
        try {
          const page = await pdfDoc.getPage(safePage)
          if (cancelled || !canvasRef.current) return
          const vp1 = page.getViewport({ scale: 1 })
          setSinglePagePts({ width: vp1.width, height: vp1.height })

          const viewport = page.getViewport({ scale })
          const dpr = computeSafeCanvasDpr(viewport.width, viewport.height)
          const off = document.createElement('canvas')
          off.width = Math.max(1, Math.floor(viewport.width * dpr))
          off.height = Math.max(1, Math.floor(viewport.height * dpr))
          const offCtx = off.getContext('2d')
          if (!offCtx) return

          offCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
          renderTask = page.render({ canvas: off, canvasContext: offCtx, viewport })
          try {
            await renderTask.promise
          } catch {
            off.width = 0
            off.height = 0
            return
          }

          const visible = canvasRef.current
          if (cancelled || !visible) {
            off.width = 0
            off.height = 0
            return
          }
          visible.width = off.width
          visible.height = off.height
          const visCtx = visible.getContext('2d')
          if (visCtx) {
            visCtx.setTransform(1, 0, 0, 1, 0, 0)
            visCtx.drawImage(off, 0, 0)
          }
          off.width = 0
          off.height = 0
          lastRenderedSinglePageKeyRef.current = pageIdentity

          const positioned = await extractTextItems(page, viewport, scale)
          if (cancelled) return
          setSingleTextMeta({
            items: positioned,
            width: viewport.width,
            height: viewport.height,
          })
          scheduleAdjacentPrerender()
        } catch {
          // ignore transient cancel or page errors
        }
      }

      if (isSamePageZoomUpdate) {
        debounceTimer = window.setTimeout(() => {
          void runSingleRender()
        }, 55)
      } else {
        void runSingleRender()
      }
    }

    return () => {
      cancelled = true
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      renderTask?.cancel()
      if (idleHandle !== null) {
        const w = window as Window & { cancelIdleCallback?: (id: number) => void }
        if (idleUsesRic && typeof w.cancelIdleCallback === 'function') {
          w.cancelIdleCallback(idleHandle)
        } else {
          window.clearTimeout(idleHandle)
        }
      }
    }
  }, [viewMode, pdfDoc, paper.id, currentPage, zoom])

  // Continuous mode IntersectionObserver for virtualized page mounting
  useEffect(() => {
    if (viewMode !== 'continuous' || !pdfDoc || !mainRef.current) return
    const root = mainRef.current
    const els = Array.from(root.querySelectorAll<HTMLElement>('[data-pdf-page]'))
    if (els.length === 0) return

    syncVisiblePagesFromViewport()

    const io = new IntersectionObserver(
      () => {
        syncVisiblePagesFromViewport()
      },
      { root, rootMargin: '1050px 0px', threshold: 0.01 },
    )

    els.forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [viewMode, pdfDoc, paper.id, syncVisiblePagesFromViewport])

  const ensureContinuousPageData = useCallback(
    (pageNum: number) => {
      onEnsurePageXrefs(pageNum)
      if (!paper.pdfUrl || requestedOccPagesRef.current.has(pageNum)) return
      requestedOccPagesRef.current.add(pageNum)
      api
        .getPaperTerms(paper.id, pageNum)
        .then((res) => {
          setContinuousOccMap((prev) => ({
            ...prev,
            [pageNum]: { occurrences: res.occurrences, termsMap: res.termsMap },
          }))
          if (res.justIndexed) onPaperIndexed?.(paper.id)
        })
        .catch(() => {
          requestedOccPagesRef.current.delete(pageNum)
        })
    },
    [paper.id, paper.pdfUrl, onEnsurePageXrefs, onPaperIndexed],
  )

  const handleMeasuredPage = useCallback((pageNum: number, ptW: number, ptH: number) => {
    setPagePtsMap((prev) => {
      const old = prev[pageNum]
      if (old && Math.abs(old.width - ptW) < 0.5 && Math.abs(old.height - ptH) < 0.5) return prev
      return { ...prev, [pageNum]: { width: ptW, height: ptH } }
    })
  }, [])

  const scrollRafRef = useRef<number | null>(null)
  const handleMainScroll = () => {
    if (!mainRef.current) return
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      const container = mainRef.current
      if (!container) return

      if (!isZoomAnchoringRef.current && !isProgrammaticScrollRef.current) {
        captureScrollAnchor()
      }

      if (viewMode !== 'continuous') return
      syncVisiblePagesFromViewport()

      if (isProgrammaticScrollRef.current || isZoomAnchoringRef.current) return
      const cRect = container.getBoundingClientRect()
      const focusY = cRect.top + Math.min(220, cRect.height * 0.28)
      const nodes = container.querySelectorAll<HTMLElement>('[data-pdf-page]')
      let bestPage = currentPage
      let bestDist = Infinity
      nodes.forEach((node) => {
        const r = node.getBoundingClientRect()
        const dist =
          focusY >= r.top && focusY <= r.bottom
            ? 0
            : Math.min(Math.abs(r.top - focusY), Math.abs(r.bottom - focusY))
        if (dist < bestDist) {
          bestDist = dist
          const pn = Number(node.dataset.pdfPage)
          if (pn > 0) bestPage = pn
        }
      })
      if (bestPage !== currentPage) {
        onPageChange(bestPage)
      }
    })
  }

  const buildHoverPayload = (term: TermEntry, surfaceText: string, el: HTMLElement, senses?: TermEntry[]): ActiveTermHover => {
    const r = el.getBoundingClientRect()
    return {
      term,
      senses,
      contextNote: paper.termContexts[term.id],
      surfaceText,
      pageNum: currentPage,
      anchorRect: { left: r.left, top: r.top, bottom: r.bottom, right: r.right },
    }
  }

  const hasNativeTextSelection = () => {
    const sel = window.getSelection()
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
  }

  const isHoverSuppressed = (buttons = 0) =>
    snipMode ||
    dragPan.isPanning ||
    dragPan.spacePressed ||
    hasSelection ||
    buttons !== 0 ||
    hasNativeTextSelection()

  const renderInteractiveText = (text: string, keyPrefix: string) => {
    const inlineMathRe = /(\$(?!\s)(?:\\.|[^$\n\\])+?(?<!\s)\$)/g
    const chunks: { kind: 'text' | 'math'; value: string }[] = []
    let last = 0
    let match: RegExpExecArray | null
    while ((match = inlineMathRe.exec(text)) !== null) {
      if (match.index > last) {
        chunks.push({ kind: 'text', value: text.slice(last, match.index) })
      }
      chunks.push({ kind: 'math', value: match[0].slice(1, -1) })
      last = match.index + match[0].length
    }
    if (last < text.length) {
      chunks.push({ kind: 'text', value: text.slice(last) })
    }

    return chunks.map((chunk, cIdx) => {
      if (chunk.kind === 'math') {
        let html = ''
        try {
          html = katex.renderToString(chunk.value.trim(), {
            displayMode: false,
            throwOnError: false,
            strict: 'ignore',
          })
        } catch {
          html = chunk.value
        }
        return (
          <span
            key={`${keyPrefix}-km-${cIdx}`}
            className="align-baseline"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )
      }

      const segments = segmentTextWithTerms(chunk.value, matcher)
      return (
        <Fragment key={`${keyPrefix}-tx-${cIdx}`}>
          {segments.map((seg, idx) => {
            if (!seg.term) return <span key={`${keyPrefix}-${cIdx}-${idx}`}>{seg.text}</span>
            const term = seg.term
            const isActive = activeTermId === term.id
            const isFlashed = highlightedTermId === term.id
            return (
              <span
                key={`${keyPrefix}-${cIdx}-${idx}`}
                data-term-id={term.id}
                className={`term-token ${isActive ? 'term-active' : ''} ${isFlashed ? 'term-flash' : ''}`}
                onMouseEnter={(e) => {
                  if (isHoverSuppressed(e.buttons)) return
                  if (triggerMode === 'auto') {
                    onTermHoverStart(buildHoverPayload(term, seg.text, e.currentTarget, seg.senses), false)
                  } else if (triggerMode === 'alt' && e.altKey) {
                    onTermHoverStart(buildHoverPayload(term, seg.text, e.currentTarget, seg.senses), true)
                  }
                }}
                onMouseMove={(e) => {
                  if (isHoverSuppressed(e.buttons)) return
                  if (triggerMode === 'alt' && e.altKey) {
                    onTermHoverStart(buildHoverPayload(term, seg.text, e.currentTarget, seg.senses), true)
                  }
                }}
                onMouseLeave={() => {
                  if (triggerMode !== 'click') {
                    onTermHoverEnd()
                  }
                }}
                onClick={(e) => {
                  if (snipMode || hasNativeTextSelection()) return
                  e.stopPropagation()
                  onTermClick(buildHoverPayload(term, seg.text, e.currentTarget, seg.senses))
                }}
              >
                {seg.text}
              </span>
            )
          })}
        </Fragment>
      )
    })
  }

  const handleMouseUp = () => {
    if (dragPan.isPanning) return
    const sel = window.getSelection()
    const text = sel && !sel.isCollapsed ? sel.toString().trim() : ''
    if (text && sel?.rangeCount) {
      const range = sel.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      if (rect.width > 4 || rect.height > 4) {
        const ancestor = range.commonAncestorContainer
        const ancestorEl =
          ancestor.nodeType === Node.ELEMENT_NODE
            ? (ancestor as HTMLElement)
            : ancestor.parentElement
        const pageWrap = ancestorEl?.closest<HTMLElement>('[data-pdf-page]')
        const pageNum = pageWrap ? Number(pageWrap.dataset.pdfPage) || currentPage : currentPage
        const layer = ancestorEl?.closest('.pdf-text-layer')
        const picked = layer ? readPdfSelection(range, layer) : null
        const quote = picked?.text ?? text
        const normRects = pageWrap
          ? extractNormalizedSelectionRects(range, pageWrap.getBoundingClientRect())
          : []
        const highlightColor = coveredColor(normRects, annotations.filter(a => a.pageNum === pageNum))
        onSelectionChange({
          text: quote,
          sentence: picked?.sentence ?? selectionSentence(range, quote),
          nextColumn: picked?.nextColumn,
          highlightColor,
          pageNum,
          rects: normRects,
          rect: { left: rect.left, top: rect.top, bottom: rect.bottom },
        })
        return
      }
    }
    if (text) {
      onCancelPendingHover()
      if (hasSelection) onSelectionChange(null)
    }
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const file = e.dataTransfer.files?.[0]
    if (file && file.type === 'application/pdf') {
      onDropLocalPdf(file)
    }
  }

  const singlePageXrefs = xrefsByPage[currentPage] ?? []

  const handlePdfPointerMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const wrap = pdfWrapRef.current
    if (!wrap || isHoverSuppressed(e.buttons)) {
      lastHitKeyRef.current = null
      if (hoveredXrefId) {
        setHoveredXrefId(null)
        onXrefHoverEnd()
      }
      return
    }
    const wrapRect = wrap.getBoundingClientRect()

    const xrefHit = hitTestPageXref(e.clientX, e.clientY, wrapRect, singlePageXrefs)
    if (xrefHit) {
      if (lastHitKeyRef.current) {
        lastHitKeyRef.current = null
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

    if (pageOccurrences.length === 0) return
    const hit = hitTestPageOccurrence(
      e.clientX,
      e.clientY,
      wrapRect,
      pageOccurrences,
      terms,
      pageTermsMap,
    )
    if (!hit) {
      if (lastHitKeyRef.current) {
        lastHitKeyRef.current = null
        if (triggerMode !== 'click') onTermHoverEnd()
      }
      return
    }

    const hitKey = `${hit.occ.id}-${hit.term.id}`
    const payload: ActiveTermHover = {
      term: hit.term,
      senses: hit.senses,
      contextNote: hit.occ.contextNote || paper.termContexts[hit.term.id],
      surfaceText: hit.occ.surfaceText,
      pageNum: currentPage,
      anchorRect: hit.anchorRect,
    }

    if (triggerMode === 'auto' && lastHitKeyRef.current !== hitKey) {
      lastHitKeyRef.current = hitKey
      onTermHoverStart(payload, false)
    } else if (triggerMode === 'alt' && e.altKey) {
      lastHitKeyRef.current = hitKey
      onTermHoverStart(payload, true)
    }
  }

  const handlePdfPointerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const wrap = pdfWrapRef.current
    if (!wrap || snipMode || hasNativeTextSelection()) return
    const wrapRect = wrap.getBoundingClientRect()

    const xrefHit = hitTestPageXref(e.clientX, e.clientY, wrapRect, singlePageXrefs)
    if (xrefHit) {
      e.stopPropagation()
      onXrefClick(xrefHit.xref)
      return
    }

    if (pageOccurrences.length === 0) return
    const hit = hitTestPageOccurrence(
      e.clientX,
      e.clientY,
      wrapRect,
      pageOccurrences,
      terms,
      pageTermsMap,
    )
    if (hit) {
      e.stopPropagation()
      onTermClick({
        term: hit.term,
        senses: hit.senses,
        contextNote: hit.occ.contextNote || paper.termContexts[hit.term.id],
        surfaceText: hit.occ.surfaceText,
        pageNum: currentPage,
        anchorRect: hit.anchorRect,
      })
    }
  }

  const extractSnipFallbackText = (
    canvas: HTMLCanvasElement,
    anchorRect: { left: number; top: number; right: number; bottom: number },
  ): string | undefined => {
    const pageEl = canvas.closest('[data-pdf-page]')
    if (!pageEl) return undefined
    const spans = pageEl.querySelectorAll('.pdf-text-layer > span')
    if (!spans.length) return undefined

    const hits: { top: number; left: number; text: string }[] = []
    spans.forEach((el) => {
      const txt = (el.textContent || '')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/g, ' ')
        .trim()
      if (!txt) return
      const r = textBounds(el)
      if (r.width <= 0 || r.height <= 0) return
      if (
        r.right >= anchorRect.left - 2 &&
        r.left <= anchorRect.right + 2 &&
        r.bottom >= anchorRect.top - 2 &&
        r.top <= anchorRect.bottom + 2
      ) {
        hits.push({ top: r.top, left: r.left, text: txt })
      }
    })
    if (hits.length === 0) return undefined
    hits.sort((a, b) => (Math.abs(a.top - b.top) > 5 ? a.top - b.top : a.left - b.left))
    const lines: string[] = []
    let currTop = hits[0].top
    let row: string[] = []
    for (const h of hits) {
      if (Math.abs(h.top - currTop) > 5) {
        lines.push(row.join(' '))
        row = [h.text]
        currTop = h.top
      } else {
        row.push(h.text)
      }
    }
    if (row.length > 0) lines.push(row.join(' '))
    const joined = lines.join('\n').trim()
    return joined || undefined
  }

  const captureCanvasSnip = (
    pageNum: number,
    canvas: HTMLCanvasElement,
    containerRect: DOMRect,
    box: { left: number; top: number; width: number; height: number },
  ) => {
    const anchorRect = {
      left: containerRect.left + box.left,
      top: containerRect.top + box.top,
      right: containerRect.left + box.left + box.width,
      bottom: containerRect.top + box.top + box.height,
    }
    const scaleX = canvas.width / Math.max(1, containerRect.width)
    const scaleY = canvas.height / Math.max(1, containerRect.height)
    const sx = Math.max(0, Math.floor(box.left * scaleX))
    const sy = Math.max(0, Math.floor(box.top * scaleY))
    const sw = Math.min(canvas.width - sx, Math.max(1, Math.floor(box.width * scaleX)))
    const sh = Math.min(canvas.height - sy, Math.max(1, Math.floor(box.height * scaleY)))

    const off = document.createElement('canvas')
    off.width = sw
    off.height = sh
    const ctx = off.getContext('2d')
    if (ctx) {
      ctx.fillStyle = '#FFFFFF'
      ctx.fillRect(0, 0, sw, sh)
      ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh)
      const imageDataUrl = off.toDataURL('image/png')
      const fallbackText = extractSnipFallbackText(canvas, anchorRect)
      onExitSnipMode()
      onSnipComplete({
        pageNum,
        imageDataUrl,
        fallbackText,
        anchorRect,
      })
    }
  }

  const activeDemoPage =
    paper.demoPages?.find((p) => p.pageNum === currentPage) ?? paper.demoPages?.[0]

  const getSnipBox = () => {
    if (!snipDrag) return null
    const left = Math.min(snipDrag.startX, snipDrag.currX)
    const top = Math.min(snipDrag.startY, snipDrag.currY)
    const width = Math.abs(snipDrag.currX - snipDrag.startX)
    const height = Math.abs(snipDrag.currY - snipDrag.startY)
    return { left, top, width, height }
  }

  const startSnipDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!snipMode) return
    e.preventDefault()
    e.stopPropagation()
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    setSnipDrag({ startX: x, startY: y, currX: x, currY: y })
  }

  const moveSnipDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!snipMode || !snipDrag) return
    const rect = e.currentTarget.getBoundingClientRect()
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left))
    const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top))
    setSnipDrag((prev) => (prev ? { ...prev, currX: x, currY: y } : null))
  }

  const finishSnipDrag = (e: React.MouseEvent<HTMLDivElement>, isRealPdf: boolean) => {
    if (!snipMode || !snipDrag) return
    e.stopPropagation()
    const box = getSnipBox()
    const containerRect = e.currentTarget.getBoundingClientRect()
    setSnipDrag(null)

    if (!box || box.width < 16 || box.height < 12) return

    if (isRealPdf && canvasRef.current) {
      captureCanvasSnip(currentPage, canvasRef.current, containerRect, box)
      return
    }

    const anchorRect = {
      left: containerRect.left + box.left,
      top: containerRect.top + box.top,
      right: containerRect.left + box.left + box.width,
      bottom: containerRect.top + box.top + box.height,
    }
    const fallbackParts: string[] = []
    if (activeDemoPage) {
      const allCols = [...activeDemoPage.leftCol, ...activeDemoPage.rightCol]
      for (const sec of allCols) {
        if (sec.formula) fallbackParts.push(`$$${sec.formula}$$`)
      }
      if (demoArticleRef.current) {
        const blocks = demoArticleRef.current.querySelectorAll('section')
        const picked: string[] = []
        blocks.forEach((blk) => {
          const r = blk.getBoundingClientRect()
          const overlaps = !(
            r.right < anchorRect.left ||
            r.left > anchorRect.right ||
            r.bottom < anchorRect.top ||
            r.top > anchorRect.bottom
          )
          if (overlaps) picked.push(blk.textContent?.trim() || '')
        })
        if (picked.length > 0) fallbackParts.unshift(...picked)
      }
    }

    onExitSnipMode()
    onSnipComplete({
      pageNum: currentPage,
      fallbackText: fallbackParts.join('\n\n') || paper.title,
      anchorRect,
    })
  }

  const singlePageAnnots = useMemo(
    () => annotations.filter((a) => a.pageNum === currentPage),
    [annotations, currentPage],
  )
  const hitsByPage = useMemo(() => {
    const pages = new Map<number, PaperFindHit[]>()
    for (const hit of findHits) {
      const page = pages.get(hit.pageNum)
      if (page) page.push(hit)
      else pages.set(hit.pageNum, [hit])
    }
    return pages
  }, [findHits])

  const cssScale = (zoom / 100) * PDF_BASE_SCALE
  const totalPdfPages = pdfDoc?.numPages ?? Math.max(1, paper.pageCount || 1)
  totalPagesRef.current = totalPdfPages
  const singlePts = singlePagePts ?? pagePtsMap[currentPage] ?? defaultPagePts
  const singleDisplayW = Math.max(180, Math.round(singlePts.width * cssScale))
  const singleDisplayH = Math.max(240, Math.round(singlePts.height * cssScale))
  const singleTextScaleRatio =
    singleTextMeta && singleTextMeta.width > 0 ? singleDisplayW / singleTextMeta.width : 1

  return (
    <main
      ref={mainRef}
      data-pdf-viewport="true"
      data-can-pan={dragPan.canPan ? 'true' : 'false'}
      data-panning={dragPan.isPanning ? 'true' : 'false'}
      data-hover-zone={dragPan.hoverZone}
      data-space-pan={dragPan.spacePressed ? 'true' : 'false'}
      onScroll={handleMainScroll}
      onMouseMove={dragPan.onMouseMove}
      onMouseLeave={dragPan.onMouseLeave}
      onMouseEnter={dragPan.onMouseEnter}
      onClickCapture={(e) => {
        dragPan.onClickCapture(e)
        if (e.defaultPrevented || snipMode || hasNativeTextSelection() || e.detail !== 1) return
        const target = e.target as Element
        const page = target.closest<HTMLElement>('[data-pdf-page]')
        if (!page || target.closest('button, input, a')) return
        const bounds = page.getBoundingClientRect()
        const x = (e.clientX - bounds.left) / bounds.width
        const y = (e.clientY - bounds.top) / bounds.height
        const containsPoint = ([l, t, r, b]: number[]) => x >= l && x <= r && y >= t && y <= b
        const hit = [...annotations].reverse().find(a => a.pageNum === Number(page.dataset.pdfPage)
          && a.color !== 'none' && a.rects.some(containsPoint))
        if (!hit) return
        e.stopPropagation()
        const rects = hit.anchorRects ? hit.rects.filter(containsPoint) : hit.rects
        const picked = hit.anchorRects && readHighlightFragment(page, rects[0])
        onSelectionChange({
          pageNum: hit.pageNum, text: picked?.text || hit.quote, highlightColor: hit.color, rects,
          sentence: picked?.sentence, nextColumn: picked?.nextColumn,
          rect: { left: e.clientX, top: e.clientY, bottom: e.clientY },
        })
      }}
      onCopy={(e) => {
        const sel = window.getSelection()
        if (!sel?.rangeCount || sel.isCollapsed) return
        const range = sel.getRangeAt(0)
        const root = range.commonAncestorContainer
        const layer = (root instanceof Element ? root : root.parentElement)?.closest('.pdf-text-layer')
        const picked = layer && readPdfSelection(range, layer)
        if (picked) {
          e.clipboardData.setData('text/plain', picked.text)
          e.preventDefault()
        }
      }}
      className={`flex-1 min-w-0 overflow-auto relative flex flex-col px-5 sm:px-8 py-5 ${
        showUnderlines ? 'underlines-visible' : 'underlines-hidden'
      } ${dragPan.spacePressed || dragPan.isPanning ? 'select-none' : ''}`}
      style={{ backgroundColor: 'var(--bg-canvas)', cursor: dragPan.cursor }}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      onMouseDown={(e) => {
        if (!snipMode) {
          lastHitKeyRef.current = null
          onCancelPendingHover()
        }
        dragPan.onMouseDown(e)
      }}
      onMouseUp={handleMouseUp}
    >
      {/* Floating Ctrl+F Search Bar (only shown on demand) */}
      {findOpen && (
        <div
          data-find-bar="true"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="animate-bubble sticky top-2 left-2 max-w-full self-end z-30 -mb-10 flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border)',
            boxShadow: 'var(--popover-shadow)',
          }}
        >
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            ref={findInputRef}
            aria-label={bi('在本文内查找', 'Find in paper')}
            type="text"
            value={findQuery}
            onChange={(e) => onFindQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') {
                e.preventDefault()
                if (findFailed && !e.shiftKey) onFindRetry()
                else if (e.shiftKey) onFindPrev()
                else onFindNext()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                onCloseFind()
              }
            }}
            placeholder={bi('在本文内查找…', 'Find in paper…')}
            className="min-w-0 w-44 sm:w-52 text-xs bg-transparent outline-none"
            style={{ color: 'var(--text-primary)' }}
          />
          <span
            role="status"
            className="text-[11px] font-mono-code tabular-nums px-1 shrink-0"
            style={{ color: 'var(--text-muted)' }}
          >
            {findFailed ? (
              <button type="button" className="underline cursor-pointer" onClick={() => {
                findInputRef.current?.focus({ preventScroll: true })
                onFindRetry()
              }}>
                {bi('查找失败，重试', 'Search failed. Retry')}
              </button>
            ) : findLoading
              ? bi('检索中…', 'Searching…')
              : findQuery.trim()
                ? findHits.length > 0
                  ? `${activeFindIdx + 1}/${findHits.length}${findMore ? '+' : ''}`
                  : bi('无匹配', 'No match')
                : ''}
          </span>
          {activeFindHit && (hitsByPage.size > 1 || findMore) && (
            <select
              aria-label={bi('跳到匹配页', 'Jump to matching page')}
              title={bi('跳到该页第一处匹配，括号内为已加载的匹配数', 'Jump to first match on page (loaded match count)')}
              className="text-[11px] rounded-md max-w-28 min-w-12 py-1 cursor-pointer"
              style={{ background: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
              disabled={findLoading}
              value={activeFindHit.pageNum}
              onChange={e => {
                if (e.target.value === 'more') onFindRetry()
                else onFindPage(Number(e.target.value))
                findInputRef.current?.focus({ preventScroll: true })
              }}
            >
              {Array.from(hitsByPage, ([page, hits]) => (
                <option key={page} value={page}>{bi(`第 ${page} 页`, `Page ${page}`)} ({hits.length})</option>
              ))}
              {findMore && <option value="more">{bi('加载下一批', 'Load next batch')}</option>}
            </select>
          )}
          <button
            type="button"
            onClick={onFindPrev}
            disabled={findLoading || findHits.length === 0}
            title={bi('上一处 (Shift+Enter)', 'Previous match (Shift+Enter)')}
            className="p-1 rounded hover:opacity-80 disabled:opacity-30 cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onFindNext}
            disabled={findLoading || findHits.length === 0}
            title={bi('下一处 (Enter)', 'Next match (Enter)')}
            className="p-1 rounded hover:opacity-80 disabled:opacity-30 cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onCloseFind}
            title={bi('关闭 (Esc)', 'Close (Esc)')}
            className="p-1 rounded hover:opacity-80 cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Drag overlay for dropping real local PDFs directly */}
      {dragOver && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center backdrop-blur-[2px]"
          style={{ backgroundColor: 'rgba(34, 32, 30, 0.22)' }}
        >
          <div
            className="px-8 py-6 rounded-2xl flex flex-col items-center gap-2.5 text-center"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '2px dashed var(--accent)',
              boxShadow: 'var(--modal-shadow)',
            }}
          >
            <FileUp className="w-8 h-8" style={{ color: 'var(--accent)' }} />
            <div className="text-sm font-semibold">松开鼠标即可立即导入并渲染该 PDF</div>
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              自动匹配本地 AI/CS 术语库，直接支持光标悬停解释
            </div>
          </div>
        </div>
      )}

      {/* Snip mode banner */}
      {snipMode && (
        <div
          className="animate-bubble fixed top-[62px] left-1/2 -translate-x-1/2 z-[45] px-3.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-2"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--accent-border)',
            color: 'var(--accent)',
            boxShadow: 'var(--popover-shadow)',
          }}
        >
          <Crop className="w-3.5 h-3.5" />
          <span>
            {bi(
              '拖动鼠标框选公式或图表，松手即识别讲解 · 按 Esc 退出',
              'Drag to snip an equation or chart · Release to analyze · Esc to exit',
            )}
          </span>
          <button
            onClick={onExitSnipMode}
            className="p-0.5 rounded-full cursor-pointer hover:opacity-75"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Case 1: Real PDF */}
      {pdfSourceUrl ? (
        viewMode === 'continuous' && pdfDoc ? (
          <div className="flex flex-col items-center gap-5 pb-10 min-w-fit mx-auto">
            {pdfLoading && (
              <div className="py-16 flex flex-col items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
                <span>正在加载连续滚动页面…</span>
              </div>
            )}
            {Array.from({ length: totalPdfPages }, (_, idx) => {
              const pNum = idx + 1
              const pts = pagePtsMap[pNum] ?? defaultPagePts
              const estW = Math.max(180, Math.round(pts.width * cssScale))
              const estH = Math.max(240, Math.round(pts.height * cssScale))
              const occEntry = continuousOccMap[pNum]
              return (
                <ContinuousPdfPage
                  key={`${paper.id}-p-${pNum}`}
                  paperId={paper.id}
                  paperTermContexts={paper.termContexts}
                  pdfDoc={pdfDoc}
                  pageNum={pNum}
                  zoom={zoom}
                  isVisible={visiblePages.has(pNum)}
                  estimatedWidth={estW}
                  estimatedHeight={estH}
                  onMeasured={handleMeasuredPage}
                  onEnsurePageData={ensureContinuousPageData}
                  occurrences={occEntry?.occurrences ?? []}
                  terms={terms}
                  termsMap={occEntry?.termsMap ?? {}}
                  matcher={matcher}
                  annotations={annotations.filter((a) => a.pageNum === pNum)}
                  flashedAnnotationId={flashedAnnotationId}
                  onFocusAnnotation={onFocusAnnotation}
                  findHits={hitsByPage.get(pNum) ?? []}
                  activeFindHitId={activeFindHit?.id ?? null}
                  xrefs={xrefsByPage[pNum] ?? []}
                  activeXrefId={activeXrefId}
                  activeTermId={activeTermId}
                  highlightedTermId={highlightedTermId}
                  triggerMode={triggerMode}
                  snipMode={snipMode}
                  isHoverSuppressed={isHoverSuppressed}
                  hasNativeTextSelection={hasNativeTextSelection}
                  onTermHoverStart={onTermHoverStart}
                  onTermHoverEnd={onTermHoverEnd}
                  onTermClick={onTermClick}
                  onXrefHoverStart={onXrefHoverStart}
                  onXrefHoverEnd={onXrefHoverEnd}
                  onXrefClick={onXrefClick}
                  onSnipCaptureCanvas={captureCanvasSnip}
                  onExitSnipMode={onExitSnipMode}
                />
              )
            })}
          </div>
        ) : (
          /* Single-page mode */
          <div
            ref={pdfWrapRef}
            data-pdf-page={currentPage}
            onMouseMove={handlePdfPointerMove}
            onMouseLeave={() => {
              lastHitKeyRef.current = null
              if (hoveredXrefId) {
                setHoveredXrefId(null)
                onXrefHoverEnd()
              }
              if (triggerMode !== 'click') onTermHoverEnd()
            }}
            onClick={handlePdfPointerClick}
            className={`relative rounded-[4px] overflow-hidden select-text mx-auto shrink-0 ${
              hoveredXrefId ? 'pdf-wrap-xref-hover' : ''
            }`}
            style={{
              backgroundColor: 'var(--bg-paper)',
              boxShadow: 'var(--paper-shadow)',
              width: singleDisplayW,
              height: singleDisplayH,
              cursor: hoveredXrefId ? 'pointer' : undefined,
            }}
          >
            {pdfLoading && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
                <span>正在使用 PDF.js 解析页面并匹配专业术语…</span>
              </div>
            )}
            {pdfError && (
              <div className="p-10 text-center text-sm" style={{ color: 'var(--accent)' }}>
                {pdfError}
              </div>
            )}

            <canvas
              ref={canvasRef}
              className="block pdf-canvas-adaptive"
              style={{ width: '100%', height: '100%' }}
            />

            <PdfPageOverlays
              width={singleDisplayW}
              height={singleDisplayH}
              occurrences={pageOccurrences}
              annotations={singlePageAnnots}
              flashedAnnotationId={flashedAnnotationId}
              onFocusAnnotation={onFocusAnnotation}
              findHits={hitsByPage.get(currentPage) ?? []}
              activeFindHitId={activeFindHit?.id ?? null}
              xrefs={singlePageXrefs}
              hoveredXrefId={hoveredXrefId}
              activeXrefId={activeXrefId}
              activeTermId={activeTermId}
              highlightedTermId={highlightedTermId}
            />

            {/* Interactive transparent text layer aligned to canvas */}
            {singleTextMeta && (
              <div
                className="pdf-text-layer z-20"
                style={{
                  width: singleTextMeta.width,
                  height: singleTextMeta.height,
                  transform:
                    Math.abs(singleTextScaleRatio - 1) > 0.002
                      ? `scale(${singleTextScaleRatio})`
                      : undefined,
                  transformOrigin: '0 0',
                }}
              >
                {singleTextMeta.items.map((item, idx) => {
                  if (pageOccurrences.length > 0) {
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
                                className={`term-token ${activeTermId === seg.term.id ? 'term-active' : ''}`}
                                style={{ position: 'static', color: 'transparent' }}
                                onMouseEnter={(e) => {
                                  if (isHoverSuppressed(e.buttons)) return
                                  if (triggerMode === 'auto') {
                                    onTermHoverStart(buildHoverPayload(seg.term!, seg.text, e.currentTarget, seg.senses), false)
                                  } else if (triggerMode === 'alt' && e.altKey) {
                                    onTermHoverStart(buildHoverPayload(seg.term!, seg.text, e.currentTarget, seg.senses), true)
                                  }
                                }}
                                onMouseMove={(e) => {
                                  if (isHoverSuppressed(e.buttons)) return
                                  if (triggerMode === 'alt' && e.altKey) {
                                    onTermHoverStart(buildHoverPayload(seg.term!, seg.text, e.currentTarget, seg.senses), true)
                                  }
                                }}
                                onMouseLeave={() => {
                                  if (triggerMode !== 'click') onTermHoverEnd()
                                }}
                                onClick={(e) => {
                                  if (snipMode || hasNativeTextSelection()) return
                                  e.stopPropagation()
                                  onTermClick(buildHoverPayload(seg.term!, seg.text, e.currentTarget, seg.senses))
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

            {/* Crosshair Snip Overlay (Real PDF) */}
            {snipMode && (
              <div
                onMouseDown={startSnipDrag}
                onMouseMove={moveSnipDrag}
                onMouseUp={(e) => finishSnipDrag(e, true)}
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
          </div>
        )
      ) : activeDemoPage ? (
        /* Case 2: Built-in academic demo paper */
        <article
          ref={demoArticleRef}
          data-pdf-page={currentPage}
          data-demo-article="true"
          className="w-[780px] max-w-none mx-auto shrink-0 rounded-[5px] px-9 sm:px-12 py-10 sm:py-12 select-text relative mb-6"
          style={{
            backgroundColor: 'var(--bg-paper)',
            boxShadow: 'var(--paper-shadow)',
            color: 'var(--text-primary)',
            zoom: zoom / 100,
          }}
        >
          {currentPage === 1 && (
            <header
              className="text-center pb-6 mb-7 space-y-2.5"
              style={{ borderBottom: '1px solid var(--border-soft)' }}
            >
              <h1 className="font-editorial text-[21px] sm:text-[23px] font-semibold leading-[1.3] tracking-[-0.01em]">
                {paper.title}
              </h1>
              <div
                className="font-editorial text-[13px] leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                {paper.authors.join('  ·  ')}
              </div>
              <div className="text-[11.5px] font-mono-code" style={{ color: 'var(--text-muted)' }}>
                {paper.venue} · {paper.year}
                {paper.arxivId ? ` · arXiv:${paper.arxivId}` : ''}
              </div>
            </header>
          )}

          {activeDemoPage && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 text-[13.5px] leading-[1.74] font-editorial">
              <div className="space-y-5">
                {activeDemoPage.leftCol.map((sec, sIdx) => (
                  <section key={sIdx} className="space-y-2.5">
                    <h2 className="font-ui text-[12.5px] font-semibold tracking-wide uppercase">
                      {sec.heading}
                    </h2>
                    {sec.paragraphs.map((p, pIdx) => (
                      <p key={pIdx} className="text-justify">
                        {renderInteractiveText(p, `l-${sIdx}-${pIdx}`)}
                      </p>
                    ))}
                    {sec.formula && <MathBlock latex={sec.formula} className="my-2" />}
                  </section>
                ))}
              </div>

              <div className="space-y-5">
                {activeDemoPage.rightCol.map((sec, sIdx) => (
                  <section key={sIdx} className="space-y-2.5">
                    <h2 className="font-ui text-[12.5px] font-semibold tracking-wide uppercase">
                      {sec.heading}
                    </h2>
                    {sec.paragraphs.map((p, pIdx) => (
                      <p key={pIdx} className="text-justify">
                        {renderInteractiveText(p, `r-${sIdx}-${pIdx}`)}
                      </p>
                    ))}
                    {sec.formula && <MathBlock latex={sec.formula} className="my-2" />}
                  </section>
                ))}
              </div>
            </div>
          )}

          <footer
            className="mt-10 pt-3.5 flex items-center justify-between text-[11px]"
            style={{
              borderTop: '1px solid var(--border-soft)',
              color: 'var(--text-muted)',
            }}
          >
            <span>{activeDemoPage?.footerLeft ?? paper.venue}</span>
            <span className="font-mono-code">
              {currentPage} / {paper.pageCount}
            </span>
          </footer>

          {snipMode && (
            <div
              onMouseDown={startSnipDrag}
              onMouseMove={moveSnipDrag}
              onMouseUp={(e) => finishSnipDrag(e, false)}
              className="absolute inset-0 z-30 cursor-crosshair select-none rounded-[5px]"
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
        </article>
      ) : (
        /* Case 3: Metadata-only Zotero item without resolved PDF */
        <article
          className="w-full max-w-[780px] rounded-[5px] px-9 sm:px-12 py-10 sm:py-12 select-text space-y-6"
          style={{
            backgroundColor: 'var(--bg-paper)',
            boxShadow: 'var(--paper-shadow)',
            color: 'var(--text-primary)',
          }}
        >
          <header className="space-y-2.5 pb-5" style={{ borderBottom: '1px solid var(--border-soft)' }}>
            <div className="flex items-center gap-2 text-[11px] font-mono-code" style={{ color: 'var(--accent)' }}>
              <span>ZOTERO ENTRY</span>
              {paper.arxivId && <span>· arXiv:{paper.arxivId}</span>}
              {paper.doi && <span>· DOI:{paper.doi}</span>}
            </div>
            <h1 className="font-editorial text-[21px] sm:text-[23px] font-semibold leading-[1.3]">
              {paper.title}
            </h1>
            <div className="font-editorial text-[13px]" style={{ color: 'var(--text-secondary)' }}>
              {paper.authors.length > 0 ? paper.authors.join(' · ') : '未知作者'}
            </div>
            <div className="text-[11.5px] font-mono-code" style={{ color: 'var(--text-muted)' }}>
              {paper.venue} · {paper.year}
            </div>
          </header>

          {paper.abstractText && (
            <section className="space-y-2">
              <h2 className="font-ui text-xs font-semibold tracking-wider uppercase" style={{ color: 'var(--text-muted)' }}>
                摘要（支持术语悬停与划词翻译）
              </h2>
              <p className="font-editorial text-[14px] leading-[1.78] text-justify">
                {renderInteractiveText(paper.abstractText, 'zot-abs')}
              </p>
            </section>
          )}

          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              e.stopPropagation()
              const file = e.dataTransfer.files?.[0]
              if (file && file.type === 'application/pdf' && onAttachPdfToPaper) {
                onAttachPdfToPaper(paper.id, file)
              }
            }}
            className="p-6 rounded-xl text-center space-y-2"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1.5px dashed var(--border-strong)',
            }}
          >
            <FileUp className="w-7 h-7 mx-auto opacity-75" style={{ color: 'var(--accent)' }} />
            <div className="text-sm font-medium">该 Zotero 条目暂未关联本地 PDF 附件</div>
            <p className="text-xs m-0 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              可将对应 PDF 文件直接拖到此卡片上绑定阅读；或者在 Zotero 中下载附件后点击左侧刷新按钮重新同步。
            </p>
            {onAttachPdfToPaper && (
              <label
                className="inline-flex items-center gap-1.5 mt-2 px-3.5 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                <FileUp className="w-3.5 h-3.5" />
                <span>选择本地 PDF 绑定到本条目</span>
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) onAttachPdfToPaper(paper.id, f)
                  }}
                />
              </label>
            )}
          </div>
        </article>
      )}

      {/* Transient bottom-left jump back pill (shown ONLY when jumpHistory is non-empty) */}
      {jumpHistory.length > 0 && (
        <button
          type="button"
          data-jump-back-pill="true"
          onClick={(e) => {
            e.stopPropagation()
            onJumpBack()
          }}
          title="返回跳转前的位置 (快捷键 Alt+←)"
          className="animate-bubble sticky bottom-3 self-start z-40 mt-2 px-3 py-1.5 rounded-full text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-opacity hover:opacity-90"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border)',
            color: 'var(--text-primary)',
            boxShadow: 'var(--popover-shadow)',
          }}
        >
          <ArrowLeft className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
          <span>
            {bi(
              `返回第 ${jumpHistory[jumpHistory.length - 1]} 页`,
              `Back to P.${jumpHistory[jumpHistory.length - 1]}`,
            )}
          </span>
          <span className="text-[10.5px] font-mono-code" style={{ color: 'var(--text-muted)' }}>
            Alt+←
          </span>
        </button>
      )}
    </main>
  )
}
