export const MIN_ZOOM = 50
export const MAX_ZOOM = 300
export const ZOOM_STEP = 10
export const PDF_BASE_SCALE = 1.25
export const SPLIT_BASE_SCALE = 1.15
export const ZOOM_PRESETS = [50, 75, 100, 125, 150, 200, 250, 300] as const

const MAX_CANVAS_PIXELS = 12_000_000
const MAX_CANVAS_SIDE = 8192

export function clampZoom(next: number): number {
  if (!Number.isFinite(next)) return 100
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(next)))
}

export function computeSafeCanvasDpr(cssWidth: number, cssHeight: number): number {
  const desired = Math.min(3, Math.max(window.devicePixelRatio || 1, 2))
  const safeW = Math.max(1, cssWidth)
  const safeH = Math.max(1, cssHeight)
  const maxByArea = Math.sqrt(MAX_CANVAS_PIXELS / (safeW * safeH))
  const maxBySide = MAX_CANVAS_SIDE / Math.max(safeW, safeH)
  return Math.max(1, Math.min(desired, maxByArea, maxBySide))
}

export function computeFitWidthZoom(
  containerWidth: number,
  pagePtsWidth: number,
  paddingPx = 56,
  baseScale = PDF_BASE_SCALE,
): number {
  if (!Number.isFinite(containerWidth) || !Number.isFinite(pagePtsWidth) || pagePtsWidth <= 0) {
    return 100
  }
  const usable = Math.max(180, containerWidth - paddingPx)
  return clampZoom((usable / (pagePtsWidth * baseScale)) * 100)
}

/**
 * Normalizes both discrete mouse wheel notches (|deltaY| >= 40) and
 * fine trackpad pinch deltas into predictable zoom steps.
 */
export function consumeWheelZoomDelta(
  accumRef: { current: number },
  deltaY: number,
  currentZoom: number,
): number | null {
  if (!Number.isFinite(deltaY) || deltaY === 0) return null
  if (Math.abs(deltaY) >= 40) {
    accumRef.current = 0
    const dir = deltaY < 0 ? 1 : -1
    return clampZoom(currentZoom + dir * ZOOM_STEP)
  }
  accumRef.current += deltaY
  if (Math.abs(accumRef.current) < 22) return null
  const dir = accumRef.current < 0 ? 1 : -1
  accumRef.current = 0
  return clampZoom(currentZoom + dir * 5)
}
