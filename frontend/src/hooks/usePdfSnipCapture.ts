import { useEffect, useState, type RefObject } from 'react'
import type { Paper } from '../types'
import { textBounds } from '../utils/readingSelection'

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

interface UsePdfSnipCaptureParams {
  snipMode: boolean
  currentPage: number
  paper: Paper
  activeDemoPage: NonNullable<Paper['demoPages']>[number] | undefined
  canvasRef: RefObject<HTMLCanvasElement | null>
  demoArticleRef: RefObject<HTMLElement | null>
  onExitSnipMode: () => void
  onSnipComplete: (payload: SnipCapturePayload) => void
}

export function usePdfSnipCapture({
  snipMode,
  currentPage,
  paper,
  activeDemoPage,
  canvasRef,
  demoArticleRef,
  onExitSnipMode,
  onSnipComplete,
}: UsePdfSnipCaptureParams) {
  const [snipDrag, setSnipDrag] = useState<{
    startX: number
    startY: number
    currX: number
    currY: number
  } | null>(null)

  useEffect(() => {
    if (!snipMode) setSnipDrag(null)
  }, [snipMode])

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

  return {
    getSnipBox,
    captureCanvasSnip,
    startSnipDrag,
    moveSnipDrag,
    finishSnipDrag,
  }
}
