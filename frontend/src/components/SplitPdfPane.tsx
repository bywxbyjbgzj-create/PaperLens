import { extractTextItems, textRunProps, type PositionedTextItem } from '../utils/pdfText'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { ChevronDown, ChevronLeft, ChevronRight, Link2, Maximize2, Minus, Plus, X } from 'lucide-react'
import { useOverflowDragPan } from '../hooks/useOverflowDragPan'
import { useI18n } from '../i18n'
import type { Paper } from '../types'
import {
  computeFitWidthZoom,
  computeSafeCanvasDpr,
  consumeWheelZoomDelta,
  MAX_ZOOM,
  MIN_ZOOM,
  SPLIT_BASE_SCALE,
  ZOOM_PRESETS,
  ZOOM_STEP,
} from '../utils/zoom'

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

interface SplitPdfPaneProps {
  paper: Paper
  mainPage: number
  initialPage?: number
  onClose: () => void
}

interface SplitPageProps {
  paperId: string
  pdfDoc: pdfjsLib.PDFDocumentProxy
  pageNum: number
  zoom: number
  isVisible: boolean
  estimatedWidth: number
  estimatedHeight: number
  onMeasured: (pageNum: number, ptW: number, ptH: number) => void
}

function SplitPdfPage({
  paperId,
  pdfDoc,
  pageNum,
  zoom,
  isVisible,
  estimatedWidth,
  estimatedHeight,
  onMeasured,
}: SplitPageProps) {
  const { bi } = useI18n()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hasPaintedRef = useRef(false)
  const onMeasuredRef = useRef(onMeasured)
  onMeasuredRef.current = onMeasured

  const [measuredPts, setMeasuredPts] = useState<{ width: number; height: number } | null>(null)
  const [hasPainted, setHasPainted] = useState(false)
  const [textMeta, setTextMeta] = useState<{
    items: PositionedTextItem[]
    width: number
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
    if (!isVisible) {
      if (canvasRef.current) {
        canvasRef.current.width = 0
        canvasRef.current.height = 0
      }
      hasPaintedRef.current = false
      setHasPainted(false)
      setTextMeta(null)
      return
    }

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

        const scale = (zoom / 100) * SPLIT_BASE_SCALE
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

        hasPaintedRef.current = true
        setHasPainted(true)

        const items = await extractTextItems(page, viewport, scale)
        if (cancelled) return
        setTextMeta({ items, width: viewport.width })
      } catch {
        // ignore transient errors or cancels
      }
    }

    if (hasPaintedRef.current) {
      timerId = window.setTimeout(() => {
        void runRender()
      }, 65)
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

  const cssScale = (zoom / 100) * SPLIT_BASE_SCALE
  const displayW = measuredPts ? Math.max(150, Math.round(measuredPts.width * cssScale)) : estimatedWidth
  const displayH = measuredPts ? Math.max(200, Math.round(measuredPts.height * cssScale)) : estimatedHeight
  const textScaleRatio = textMeta && textMeta.width > 0 ? displayW / textMeta.width : 1

  return (
    <div
      data-split-page={pageNum}
      className="relative rounded-[4px] overflow-hidden select-text shrink-0"
      style={{
        backgroundColor: 'var(--bg-paper)',
        boxShadow: 'var(--paper-shadow)',
        width: displayW,
        height: displayH,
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
          {textMeta && (
            <div
              className="pdf-text-layer z-10"
              style={{
                width: textMeta.width,
                height: displayH / textScaleRatio,
                transform:
                  Math.abs(textScaleRatio - 1) > 0.002 ? `scale(${textScaleRatio})` : undefined,
                transformOrigin: '0 0',
              }}
            >
              {textMeta.items.map((item, idx) => (
                <span
                  key={idx}
                  {...textRunProps(item)}
                >
                  {item.str}
                </span>
              ))}
            </div>
          )}
        </>
      )}

      <div
        className="pointer-events-none absolute right-2 bottom-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono-code opacity-55"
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

export function SplitPdfPane({
  paper,
  mainPage,
  initialPage,
  onClose,
}: SplitPdfPaneProps) {
  const { bi } = useI18n()
  const [panePage, setPanePage] = useState(initialPage ?? Math.min(paper.pageCount || 1, mainPage))
  const [totalPages, setTotalPages] = useState(Math.max(1, paper.pageCount || 1))
  const [paneZoom, setPaneZoom] = useState(90)
  const [autoFit, setAutoFit] = useState(true)
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false)
  const [editingPage, setEditingPage] = useState(false)
  const [pageInput, setPageInput] = useState('')
  const [loadingDoc, setLoadingDoc] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null)
  const [defaultPagePts, setDefaultPagePts] = useState<{ width: number; height: number }>({
    width: 612,
    height: 792,
  })
  const [pagePtsMap, setPagePtsMap] = useState<Record<number, { width: number; height: number }>>({})
  const [visiblePages, setVisiblePages] = useState<Set<number>>(
    () => new Set([initialPage ?? mainPage]),
  )
  const [viewportWidth, setViewportWidth] = useState(0)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const splitPan = useOverflowDragPan(viewportRef)
  const { refreshCanPan: refreshSplitPan } = splitPan

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => refreshSplitPan())
    return () => window.cancelAnimationFrame(raf)
  }, [paneZoom, pdfDoc, paper.id, viewportWidth, refreshSplitPan])
  const zoomMenuRef = useRef<HTMLDivElement | null>(null)
  const isProgrammaticScrollRef = useRef(false)
  const progTimerRef = useRef<number | null>(null)
  const isZoomAnchoringRef = useRef(false)
  const zoomAnchorRafRef = useRef<number | null>(null)
  const prevZoomRef = useRef(paneZoom)
  const scrollAnchorRef = useRef<{
    pageNum: number
    relY: number
    relX: number
    viewportOffsetY: number
  } | null>(null)
  const zoomRef = useRef(paneZoom)
  zoomRef.current = paneZoom
  const wheelAccumRef = useRef(0)
  const didInitialScrollRef = useRef(false)

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (zoomMenuRef.current && !zoomMenuRef.current.contains(e.target as Node)) {
        setZoomMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  useEffect(() => {
    const startPage = Math.min(paper.pageCount || 1, Math.max(1, initialPage ?? mainPage))
    setPanePage(startPage)
    setTotalPages(Math.max(1, paper.pageCount || 1))
    setPagePtsMap({})
    scrollAnchorRef.current = null
    didInitialScrollRef.current = false
  }, [paper.id])

  useEffect(() => {
    let cancelled = false
    let task: pdfjsLib.PDFDocumentLoadingTask | null = null

    const pdfSourceUrl =
      paper.pdfUrl ||
      paper.localPdfUrl ||
      (paper.externalKey ? `/api/papers/${encodeURIComponent(paper.id)}/pdf` : '')
    if (!pdfSourceUrl) {
      setPdfDoc(null)
      setErrorMsg(bi('演示文章仅支持单屏阅读', 'Demo papers support single-pane view only'))
      return
    }

    setLoadingDoc(true)
    setErrorMsg(null)
    task = pdfjsLib.getDocument({
      url: pdfSourceUrl,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
    })

    task.promise
      .then(async (doc) => {
        if (cancelled) {
          void doc.destroy()
          return
        }
        setPdfDoc(doc)
        setTotalPages(doc.numPages)
        setPanePage((p) => Math.max(1, Math.min(doc.numPages, p)))
        try {
          const p1 = await doc.getPage(1)
          const vp1 = p1.getViewport({ scale: 1 })
          if (!cancelled) {
            setDefaultPagePts({ width: vp1.width, height: vp1.height })
          }
        } catch {
          // keep default
        }
        if (!cancelled) setLoadingDoc(false)
      })
      .catch((err) => {
        if (cancelled) return
        setPdfDoc(null)
        setLoadingDoc(false)
        setErrorMsg(err instanceof Error ? err.message : bi('PDF 加载失败', 'Failed to load PDF'))
      })

    return () => {
      cancelled = true
      setPdfDoc(null)
      void task?.destroy()
    }
  }, [paper.id, paper.pdfUrl, paper.localPdfUrl, paper.externalKey])

  // Track viewport width for Fit Width & responsive header
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const update = () => setViewportWidth(el.clientWidth)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const activePts = pagePtsMap[panePage] ?? defaultPagePts
  const fitWidthZoom =
    viewportWidth > 0
      ? computeFitWidthZoom(viewportWidth, activePts.width, 30, SPLIT_BASE_SCALE)
      : 90

  useEffect(() => {
    if (!autoFit || viewportWidth <= 0) return
    if (paneZoom !== fitWidthZoom) {
      setPaneZoom(fitWidthZoom)
    }
  }, [autoFit, viewportWidth, fitWidthZoom, paneZoom])

  // Ctrl/Cmd + Wheel zoom inside split pane
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      e.stopPropagation()
      const next = consumeWheelZoomDelta(wheelAccumRef, e.deltaY, zoomRef.current)
      if (next !== null && next !== zoomRef.current) {
        setAutoFit(false)
        setPaneZoom(next)
      }
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [])

  const syncVisiblePages = useCallback(() => {
    if (!pdfDoc || !viewportRef.current) return
    const root = viewportRef.current
    const nodes = root.querySelectorAll<HTMLElement>('[data-split-page]')
    if (nodes.length === 0) return

    const cRect = root.getBoundingClientRect()
    const mountTop = cRect.top - 900
    const mountBottom = cRect.bottom + 900
    const retainTop = cRect.top - 1500
    const retainBottom = cRect.bottom + 1500

    const mustMount: number[] = []
    const retainSet = new Set<number>()

    nodes.forEach((node) => {
      const pn = Number(node.dataset.splitPage)
      if (!pn) return
      const r = node.getBoundingClientRect()
      if (r.bottom >= mountTop && r.top <= mountBottom) mustMount.push(pn)
      else if (r.bottom >= retainTop && r.top <= retainBottom) retainSet.add(pn)
    })

    if (mustMount.length === 0) {
      for (let d = -1; d <= 1; d += 1) {
        const np = panePage + d
        if (np >= 1 && np <= pdfDoc.numPages) mustMount.push(np)
      }
    }

    const minM = Math.min(...mustMount)
    const maxM = Math.max(...mustMount)
    for (let d = -1; d <= 1; d += 1) {
      if (minM + d >= 1 && minM + d <= pdfDoc.numPages) mustMount.push(minM + d)
      if (maxM + d >= 1 && maxM + d <= pdfDoc.numPages) mustMount.push(maxM + d)
    }

    setVisiblePages((prev) => {
      const next = new Set<number>()
      for (const p of mustMount) next.add(p)
      for (const p of prev) {
        if (retainSet.has(p)) next.add(p)
      }
      if (next.size === prev.size && Array.from(next).every((p) => prev.has(p))) return prev
      return next
    })
  }, [pdfDoc, panePage])

  const captureScrollAnchor = useCallback(() => {
    const container = viewportRef.current
    if (!container) return
    if (container.scrollTop <= 2 && container.scrollLeft <= 2) {
      scrollAnchorRef.current = null
      return
    }
    const cRect = container.getBoundingClientRect()
    const targetY = cRect.top + Math.min(cRect.height * 0.35, 200)
    const centerX = cRect.left + cRect.width * 0.5
    const nodes = container.querySelectorAll<HTMLElement>('[data-split-page]')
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
    const pn = Number(pickedEl.dataset.splitPage)
    if (!pn) return
    const pRect = pickedEl.getBoundingClientRect()
    scrollAnchorRef.current = {
      pageNum: pn,
      relY: Math.max(0, Math.min(1, (targetY - pRect.top) / Math.max(1, pRect.height))),
      relX: Math.max(0, Math.min(1, (centerX - pRect.left) / Math.max(1, pRect.width))),
      viewportOffsetY: targetY - cRect.top,
    }
  }, [])

  useLayoutEffect(() => {
    if (prevZoomRef.current === paneZoom) return
    prevZoomRef.current = paneZoom

    const container = viewportRef.current
    const anchor = scrollAnchorRef.current
    if (container && anchor && (container.scrollTop > 2 || container.scrollLeft > 2)) {
      const targetEl = container.querySelector<HTMLElement>(
        `[data-split-page="${anchor.pageNum}"]`,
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
    syncVisiblePages()
  }, [paneZoom, syncVisiblePages])

  const jumpToSplitPage = useCallback(
    (targetPage: number, smooth = true) => {
      const clamped = Math.max(1, Math.min(totalPages, targetPage))
      setPanePage(clamped)
      setVisiblePages((prev) => {
        const next = new Set(prev)
        for (let d = -1; d <= 1; d += 1) {
          const p = clamped + d
          if (p >= 1 && p <= totalPages) next.add(p)
        }
        return next
      })
      const container = viewportRef.current
      if (!container) return
      const targetEl = container.querySelector<HTMLElement>(`[data-split-page="${clamped}"]`)
      if (!targetEl) return
      isProgrammaticScrollRef.current = true
      if (progTimerRef.current) window.clearTimeout(progTimerRef.current)
      progTimerRef.current = window.setTimeout(() => {
        isProgrammaticScrollRef.current = false
        captureScrollAnchor()
        syncVisiblePages()
      }, smooth ? 420 : 60)

      const cRect = container.getBoundingClientRect()
      const tRect = targetEl.getBoundingClientRect()
      const nextTop = container.scrollTop + (tRect.top - cRect.top) - 12
      container.scrollTo({ top: Math.max(0, nextTop), behavior: smooth ? 'smooth' : 'auto' })
      window.requestAnimationFrame(() => syncVisiblePages())
    },
    [totalPages, captureScrollAnchor, syncVisiblePages],
  )

  useEffect(() => {
    if (!pdfDoc || loadingDoc) return
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true
      jumpToSplitPage(panePage, false)
    } else {
      syncVisiblePages()
    }
  }, [pdfDoc, loadingDoc])

  const scrollRafRef = useRef<number | null>(null)
  const handleViewportScroll = () => {
    if (!viewportRef.current) return
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      const container = viewportRef.current
      if (!container) return
      if (!isZoomAnchoringRef.current && !isProgrammaticScrollRef.current) {
        captureScrollAnchor()
      }
      syncVisiblePages()
      if (isProgrammaticScrollRef.current || isZoomAnchoringRef.current) return
      const cRect = container.getBoundingClientRect()
      const focusY = cRect.top + Math.min(180, cRect.height * 0.28)
      const nodes = container.querySelectorAll<HTMLElement>('[data-split-page]')
      let bestPage = panePage
      let bestDist = Infinity
      nodes.forEach((node) => {
        const r = node.getBoundingClientRect()
        const dist =
          focusY >= r.top && focusY <= r.bottom
            ? 0
            : Math.min(Math.abs(r.top - focusY), Math.abs(r.bottom - focusY))
        if (dist < bestDist) {
          bestDist = dist
          const pn = Number(node.dataset.splitPage)
          if (pn > 0) bestPage = pn
        }
      })
      if (bestPage !== panePage) setPanePage(bestPage)
    })
  }

  const handleMeasuredPage = useCallback((pageNum: number, ptW: number, ptH: number) => {
    setPagePtsMap((prev) => {
      const old = prev[pageNum]
      if (old && Math.abs(old.width - ptW) < 0.5 && Math.abs(old.height - ptH) < 0.5) return prev
      return { ...prev, [pageNum]: { width: ptW, height: ptH } }
    })
  }, [])

  const commitPageInput = () => {
    const parsed = parseInt(pageInput.trim(), 10)
    if (!Number.isNaN(parsed)) {
      jumpToSplitPage(parsed)
    }
    setEditingPage(false)
  }

  const isCompactHeader = viewportWidth > 0 && viewportWidth < 410
  const cssScale = (paneZoom / 100) * SPLIT_BASE_SCALE

  return (
    <div
      data-split-pane="true"
      className="h-full flex flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderLeft: '1px solid var(--border)',
      }}
    >
      {/* Clean Split Header */}
      <div
        className="px-2.5 py-1.5 shrink-0 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs select-none"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-soft)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {!isCompactHeader && (
            <span className="font-medium text-[11.5px] shrink-0" style={{ color: 'var(--text-secondary)' }}>
              {bi('同篇对照', 'Split')}
            </span>
          )}
          <button
            type="button"
            onClick={() => jumpToSplitPage(mainPage)}
            title={bi(`同步跳到主屏第 ${mainPage} 页`, `Sync to main page ${mainPage}`)}
            className="px-1.5 py-0.5 rounded text-[11px] flex items-center gap-1 cursor-pointer hover:opacity-80 shrink-0"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            <Link2 className="w-3 h-3" />
            <span>{isCompactHeader ? `P.${mainPage}` : bi(`跟随 P.${mainPage}`, `Sync P.${mainPage}`)}</span>
          </button>
        </div>

        <div className="flex items-center gap-0.5 font-mono-code ml-auto">
          <button
            type="button"
            onClick={() => jumpToSplitPage(panePage - 1)}
            disabled={panePage <= 1}
            className="p-1 rounded disabled:opacity-30 cursor-pointer"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          {editingPage ? (
            <input
              type="text"
              autoFocus
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={commitPageInput}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitPageInput()
                if (e.key === 'Escape') setEditingPage(false)
              }}
              className="w-10 text-center text-[11px] rounded px-1 outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--accent-border)',
                color: 'var(--text-primary)',
              }}
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                setPageInput(String(panePage))
                setEditingPage(true)
              }}
              title={bi('点击输入页码直跳', 'Click to jump to page')}
              className="px-1 text-[11px] tabular-nums cursor-pointer hover:underline"
              style={{ color: 'var(--text-primary)' }}
            >
              {panePage}/{totalPages}
            </button>
          )}
          <button
            type="button"
            onClick={() => jumpToSplitPage(panePage + 1)}
            disabled={panePage >= totalPages}
            className="p-1 rounded disabled:opacity-30 cursor-pointer"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>

          <span className="mx-0.5" style={{ color: 'var(--border-strong)' }}>
            |
          </span>

          <button
            type="button"
            onClick={() => {
              setAutoFit(false)
              setPaneZoom((z) => Math.max(MIN_ZOOM, z - ZOOM_STEP))
            }}
            disabled={paneZoom <= MIN_ZOOM}
            className="p-1 rounded cursor-pointer hover:opacity-80 disabled:opacity-30"
            title={bi(`缩小对照窗 (最低 ${MIN_ZOOM}%)`, `Zoom out (min ${MIN_ZOOM}%)`)}
          >
            <Minus className="w-3 h-3" />
          </button>

          <div className="relative" ref={zoomMenuRef}>
            <button
              type="button"
              data-split-zoom-pill="true"
              onClick={() => setZoomMenuOpen((v) => !v)}
              title={bi('选择分屏缩放比例或自动适应宽度', 'Choose split zoom or Fit Width')}
              className="text-[11px] tabular-nums px-1 py-0.5 rounded cursor-pointer hover:opacity-80 flex items-center gap-0.5"
              style={{ color: zoomMenuOpen ? 'var(--accent)' : 'var(--text-primary)' }}
            >
              <span>{paneZoom}%</span>
              <ChevronDown className="w-2.5 h-2.5 opacity-60" />
            </button>

            {zoomMenuOpen && (
              <div
                className="animate-bubble absolute right-0 top-7 w-[198px] p-2 rounded-xl z-50 space-y-2 text-xs font-ui"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  boxShadow: 'var(--popover-shadow)',
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setAutoFit(true)
                    setPaneZoom(fitWidthZoom)
                    setZoomMenuOpen(false)
                  }}
                  className="w-full px-2 py-1.5 rounded-lg font-medium flex items-center justify-between cursor-pointer"
                  style={{
                    backgroundColor: autoFit ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                    border: `1px solid ${autoFit ? 'var(--accent-border)' : 'var(--border)'}`,
                    color: autoFit ? 'var(--accent)' : 'var(--text-primary)',
                  }}
                >
                  <span>{bi('自动适应分屏宽度', 'Auto Fit Pane Width')}</span>
                  <span className="font-mono-code text-[10.5px]">{fitWidthZoom}%</span>
                </button>
                <div className="grid grid-cols-4 gap-1">
                  {ZOOM_PRESETS.map((preset) => {
                    const active = !autoFit && paneZoom === preset
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          setAutoFit(false)
                          setPaneZoom(preset)
                          setZoomMenuOpen(false)
                        }}
                        className="py-1 rounded-md text-[10.5px] font-mono-code tabular-nums cursor-pointer"
                        style={{
                          backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                          border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-soft)'}`,
                          color: active ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                      >
                        {preset}%
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setAutoFit(false)
              setPaneZoom((z) => Math.min(MAX_ZOOM, z + ZOOM_STEP))
            }}
            disabled={paneZoom >= MAX_ZOOM}
            className="p-1 rounded cursor-pointer hover:opacity-80 disabled:opacity-30"
            title={bi(`放大对照窗 (最高 ${MAX_ZOOM}%)`, `Zoom in (max ${MAX_ZOOM}%)`)}
          >
            <Plus className="w-3 h-3" />
          </button>

          <button
            type="button"
            onClick={() => {
              setAutoFit((prev) => {
                const next = !prev
                if (next) setPaneZoom(fitWidthZoom)
                return next
              })
            }}
            title={bi(
              autoFit ? '当前自动适应宽度（点击取消锁定）' : '自动适应分屏宽度',
              autoFit ? 'Auto Fit Width enabled (click to unlock)' : 'Fit Width',
            )}
            className="px-1.5 py-0.5 rounded text-[10.5px] font-ui flex items-center gap-0.5 cursor-pointer"
            style={{
              backgroundColor: autoFit ? 'var(--accent-soft)' : 'transparent',
              color: autoFit ? 'var(--accent)' : 'var(--text-muted)',
            }}
          >
            <Maximize2 className="w-3 h-3" />
            {!isCompactHeader && <span>{bi('适宽', 'Fit')}</span>}
          </button>

          <button
            type="button"
            onClick={onClose}
            title={bi('关闭对照分屏', 'Close split view')}
            className="ml-0.5 p-1 rounded cursor-pointer hover:opacity-75"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Continuous Multi-Page Viewport */}
      <div
        ref={viewportRef}
        data-split-viewport="true"
        data-can-pan={splitPan.canPan ? 'true' : 'false'}
        data-panning={splitPan.isPanning ? 'true' : 'false'}
        data-hover-zone={splitPan.hoverZone}
        data-space-pan={splitPan.spacePressed ? 'true' : 'false'}
        onScroll={handleViewportScroll}
        onMouseDown={splitPan.onMouseDown}
        onMouseMove={splitPan.onMouseMove}
        onMouseLeave={splitPan.onMouseLeave}
        onMouseEnter={splitPan.onMouseEnter}
        onClickCapture={splitPan.onClickCapture}
        className={`flex-1 overflow-auto p-3.5 flex flex-col ${
          splitPan.spacePressed || splitPan.isPanning ? 'select-none' : ''
        }`}
        style={{ cursor: splitPan.cursor }}
      >
        {errorMsg ? (
          <div
            className="mt-10 mx-auto max-w-xs p-4 rounded-xl text-xs text-center"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {errorMsg}
          </div>
        ) : !pdfDoc ? (
          <div
            className="mt-12 mx-auto text-xs font-mono-code"
            style={{ color: 'var(--text-muted)' }}
          >
            {bi('正在加载对照文档…', 'Loading split PDF…')}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-4 pb-6 min-w-fit mx-auto">
            {Array.from({ length: totalPages }, (_, idx) => {
              const pNum = idx + 1
              const pts = pagePtsMap[pNum] ?? defaultPagePts
              const estW = Math.max(150, Math.round(pts.width * cssScale))
              const estH = Math.max(200, Math.round(pts.height * cssScale))
              return (
                <SplitPdfPage
                  key={`${paper.id}-sp-${pNum}`}
                  paperId={paper.id}
                  pdfDoc={pdfDoc}
                  pageNum={pNum}
                  zoom={paneZoom}
                  isVisible={visiblePages.has(pNum)}
                  estimatedWidth={estW}
                  estimatedHeight={estH}
                  onMeasured={handleMeasuredPage}
                />
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
