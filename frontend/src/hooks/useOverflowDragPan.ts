import { textBounds } from '../utils/readingSelection'
import { useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react'

export type PanHoverZone = 'default' | 'text' | 'pan'

interface UseOverflowDragPanOptions {
  disabled?: boolean
  onBlankClick?: () => void
}

function hasScrollableOverflow(el: HTMLElement | null): boolean {
  if (!el) return false
  return el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const el = target as HTMLElement
  return Boolean(
    el.tagName === 'INPUT' ||
      el.tagName === 'TEXTAREA' ||
      el.tagName === 'SELECT' ||
      el.isContentEditable ||
      el.closest('input, textarea, select, [contenteditable="true"]'),
  )
}

function isInteractiveTarget(target: HTMLElement | null): boolean {
  if (!target) return false
  return Boolean(
    target.closest(
      'button, input, textarea, select, a, .xref-hotspot, [data-xref-id], [data-find-bar], [data-no-pan]',
    ),
  )
}

function getPointerZone(
  target: HTMLElement | null,
  clientX: number,
  clientY: number,
): PanHoverZone {
  if (!target) return 'default'
  if (isInteractiveTarget(target)) return 'default'
  if (target.closest('.pdf-text-layer span, .pdf-text-layer br, [data-term-span]')) {
    const padded = target.closest('[data-ink-fraction]')
    if (!padded || clientX <= textBounds(padded).right) return 'text'
  }

  const pageEl = target.closest('[data-pdf-page], [data-split-page]') as HTMLElement | null
  if (!pageEl) {
    return 'pan'
  }
  if (pageEl.hasAttribute('data-demo-article')) {
    return target.closest('p, li, h1, h2, h3, h4, blockquote, pre, code, span') ? 'text' : 'pan'
  }

  const textLayer = pageEl.querySelector('.pdf-text-layer') as HTMLElement | null
  if (!textLayer) {
    return 'pan'
  }

  const pageRect = pageEl.getBoundingClientRect()
  const spans = textLayer.getElementsByTagName('span')
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (!span.textContent || !span.textContent.trim()) continue
    const r = textBounds(span)
    if (r.width <= 1 || r.height <= 1) continue
    if (r.width > pageRect.width * 0.92 && r.height > pageRect.height * 0.25) continue
    const padX = Math.max(4, Math.min(10, r.height * 0.38))
    const padY = Math.max(3, Math.min(7, r.height * 0.28))
    if (
      clientX >= r.left - padX &&
      clientX <= r.right + padX &&
      clientY >= r.top - padY &&
      clientY <= r.bottom + padY
    ) {
      return 'text'
    }
  }

  return 'pan'
}

export function useOverflowDragPan(
  scrollRef: RefObject<HTMLElement | null>,
  { disabled = false, onBlankClick }: UseOverflowDragPanOptions = {},
) {
  const [canPan, setCanPan] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [spacePressed, setSpacePressed] = useState(false)
  const [hoverZone, setHoverZone] = useState<PanHoverZone>('default')

  const isPanningRef = useRef(false)
  const spacePressedRef = useRef(false)
  const suppressNextClickRef = useRef(false)
  const lastProbeTsRef = useRef(0)
  const lastProbeXRef = useRef(-1)
  const lastProbeYRef = useRef(-1)
  const onBlankClickRef = useRef(onBlankClick)
  onBlankClickRef.current = onBlankClick

  const refreshCanPan = useCallback(() => {
    const next = !disabled && hasScrollableOverflow(scrollRef.current)
    setCanPan((prev) => (prev === next ? prev : next))
  }, [disabled, scrollRef])

  useEffect(() => {
    refreshCanPan()
    const el = scrollRef.current
    if (!el) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => refreshCanPan()) : null
    if (ro) {
      ro.observe(el)
      if (el.firstElementChild) {
        ro.observe(el.firstElementChild)
      }
    }
    const onResize = () => refreshCanPan()
    window.addEventListener('resize', onResize)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [refreshCanPan, scrollRef])

  useEffect(() => {
    if (disabled) {
      spacePressedRef.current = false
      setSpacePressed(false)
      setHoverZone('default')
      return
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || isEditableTarget(e.target)) return
      if (hasScrollableOverflow(scrollRef.current)) {
        e.preventDefault()
      }
      if (!spacePressedRef.current) {
        spacePressedRef.current = true
        setSpacePressed(true)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return
      if (spacePressedRef.current) {
        spacePressedRef.current = false
        setSpacePressed(false)
      }
    }
    const onBlur = () => {
      if (spacePressedRef.current) {
        spacePressedRef.current = false
        setSpacePressed(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [disabled, scrollRef])

  const shouldStartPan = useCallback(
    (e: MouseEvent<HTMLElement>): boolean => {
      if (disabled) return false
      const el = scrollRef.current
      if (!el || !hasScrollableOverflow(el)) return false

      const target = e.target as HTMLElement | null
      if (isInteractiveTarget(target)) {
        return false
      }

      if (e.button === 1) return true
      if (e.button !== 0) return false
      if (spacePressedRef.current) return true
      return getPointerZone(target, e.clientX, e.clientY) === 'pan'
    },
    [disabled, scrollRef],
  )

  const onMouseDown = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      refreshCanPan()
      if (!shouldStartPan(e)) return
      const el = scrollRef.current
      if (!el) return

      e.preventDefault()
      suppressNextClickRef.current = false
      const button = e.button
      const startX = e.clientX
      const startY = e.clientY
      const startLeft = el.scrollLeft
      const startTop = el.scrollTop
      let moved = false
      isPanningRef.current = true
      setIsPanning(true)

      const onMove = (ev: globalThis.MouseEvent) => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (!moved && Math.hypot(dx, dy) >= 4) {
          moved = true
        }
        el.scrollLeft = startLeft - dx
        el.scrollTop = startTop - dy
      }

      const finish = () => {
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', finish)
        window.removeEventListener('blur', finish)
        isPanningRef.current = false
        setIsPanning(false)
        if (moved) {
          suppressNextClickRef.current = true
          window.setTimeout(() => {
            suppressNextClickRef.current = false
          }, 80)
        } else if (button === 0) {
          const sel = window.getSelection()
          if (sel && !sel.isCollapsed) {
            sel.removeAllRanges()
          }
          onBlankClickRef.current?.()
        }
      }

      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', finish)
      window.addEventListener('blur', finish)
    },
    [refreshCanPan, scrollRef, shouldStartPan],
  )

  const onMouseMove = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (disabled || isPanningRef.current) return
      const el = scrollRef.current
      if (!el || !hasScrollableOverflow(el)) {
        setHoverZone((prev) => (prev === 'default' ? prev : 'default'))
        return
      }
      const now = performance.now()
      if (
        now - lastProbeTsRef.current < 40 &&
        Math.hypot(e.clientX - lastProbeXRef.current, e.clientY - lastProbeYRef.current) < 4
      ) {
        return
      }
      lastProbeTsRef.current = now
      lastProbeXRef.current = e.clientX
      lastProbeYRef.current = e.clientY
      const next = getPointerZone(e.target as HTMLElement | null, e.clientX, e.clientY)
      setHoverZone((prev) => (prev === next ? prev : next))
    },
    [disabled, scrollRef],
  )

  const onMouseLeave = useCallback(() => {
    setHoverZone('default')
  }, [])

  const onClickCapture = useCallback((e: MouseEvent<HTMLElement>) => {
    if (!suppressNextClickRef.current) return
    suppressNextClickRef.current = false
    e.stopPropagation()
    e.preventDefault()
  }, [])

  const cursor = disabled
    ? undefined
    : isPanning
      ? 'grabbing'
      : canPan && spacePressed
        ? 'grab'
        : canPan && hoverZone === 'pan'
          ? 'grab'
          : hoverZone === 'text'
            ? 'text'
            : undefined

  return {
    canPan,
    isPanning,
    spacePressed,
    hoverZone,
    cursor,
    onMouseDown,
    onMouseMove,
    onMouseLeave,
    onMouseEnter: refreshCanPan,
    onClickCapture,
    refreshCanPan,
  }
}
