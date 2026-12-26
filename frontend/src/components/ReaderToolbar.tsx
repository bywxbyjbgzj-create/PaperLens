import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Bookmark,
  Check,
  ChevronDown,
  Clock,
  Eye,
  Lock,
  Minus,
  MoreHorizontal,
  Plus,
  Search,
  Star,
} from 'lucide-react'
import { useI18n } from '../i18n'
import type { HoverTriggerMode, ReaderViewMode } from '../types'
import { MAX_ZOOM, MIN_ZOOM, ZOOM_PRESETS, ZOOM_STEP } from '../utils/zoom'
import { altKeyLabel, isMacPlatform, modKeyLabel } from '../utils/platform'

type ToolbarMenuId = 'zoom' | 'mark' | 'view' | 'more'

interface ReaderToolbarProps {
  showUnderlines: boolean
  onToggleUnderlines: () => void
  triggerMode: HoverTriggerMode
  onTriggerModeChange: (mode: HoverTriggerMode) => void
  currentPage: number
  totalPages: number
  onPageChange: (page: number) => void
  zoom: number
  fitWidthZoom?: number
  onZoomChange: (zoom: number) => void
  viewMode: ReaderViewMode
  onViewModeChange: (mode: ReaderViewMode) => void
  singlePageWheelFlip?: boolean
  onToggleSinglePageWheelFlip?: () => void
  splitOpen: boolean
  onToggleSplit: () => void
  mindmapOpen?: boolean
  onToggleMindmap?: () => void
  findOpen: boolean
  onToggleFind: () => void
  isCurrentPageBookmarked?: boolean
  onTogglePageBookmark?: () => void
  isActivePaperKey?: boolean
  onToggleActivePaperKey?: () => void
  isActivePaperToRead?: boolean
  onToggleActivePaperToRead?: () => void
  isActivePaperDeleteLocked?: boolean
  onToggleActivePaperDeleteLocked?: () => void
}

export function ReaderToolbar({
  showUnderlines,
  onToggleUnderlines,
  triggerMode,
  onTriggerModeChange,
  currentPage,
  totalPages,
  onPageChange,
  zoom,
  fitWidthZoom = 100,
  onZoomChange,
  viewMode,
  onViewModeChange,
  singlePageWheelFlip = false,
  onToggleSinglePageWheelFlip,
  splitOpen,
  onToggleSplit,
  mindmapOpen = false,
  onToggleMindmap,
  findOpen,
  onToggleFind,
  isCurrentPageBookmarked = false,
  onTogglePageBookmark,
  isActivePaperKey = false,
  onToggleActivePaperKey,
  isActivePaperToRead = false,
  onToggleActivePaperToRead,
  isActivePaperDeleteLocked = false,
  onToggleActivePaperDeleteLocked,
}: ReaderToolbarProps) {
  const { bi } = useI18n()
  const isMac = isMacPlatform()
  const mod = modKeyLabel(isMac)
  const alt = altKeyLabel(isMac)
  const findHint = isMac ? `${mod}F` : `${mod}+F`
  const barRef = useRef<HTMLDivElement>(null)
  const zoomBtnRef = useRef<HTMLButtonElement>(null)
  const markBtnRef = useRef<HTMLButtonElement>(null)
  const viewBtnRef = useRef<HTMLButtonElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const [isCompact, setIsCompact] = useState(false)
  const [isUltraCompact, setIsUltraCompact] = useState(false)
  const [openMenu, setOpenMenu] = useState<ToolbarMenuId | null>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)
  const [editingPage, setEditingPage] = useState(false)
  const [pageInput, setPageInput] = useState('')

  useEffect(() => {
    const el = barRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const checkWidth = (w: number) => {
      if (w <= 0) return
      setIsCompact((prev) => (prev ? w < 684 : w < 660))
      setIsUltraCompact((prev) => (prev ? w < 464 : w < 440))
    }
    checkWidth(el.getBoundingClientRect().width)
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width
      checkWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (!isCompact && openMenu === 'more') {
      setOpenMenu(null)
    }
  }, [isCompact, openMenu])

  useEffect(() => {
    if (!openMenu) return
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (
        popoverRef.current?.contains(target) ||
        zoomBtnRef.current?.contains(target) ||
        markBtnRef.current?.contains(target) ||
        viewBtnRef.current?.contains(target) ||
        moreBtnRef.current?.contains(target)
      ) {
        return
      }
      setOpenMenu(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null)
      }
    }
    const onResize = () => setOpenMenu(null)
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [openMenu])

  const toggleAnchoredMenu = (
    id: ToolbarMenuId,
    btn: HTMLButtonElement | null,
    menuW: number,
    align: 'center' | 'right',
  ) => {
    if (openMenu === id || !btn) {
      setOpenMenu(null)
      return
    }
    const r = btn.getBoundingClientRect()
    const rawLeft = align === 'center' ? r.left + r.width / 2 - menuW / 2 : r.right - menuW
    const left = Math.round(Math.max(8, Math.min(rawLeft, window.innerWidth - menuW - 8)))
    const top = Math.round(r.bottom + 6)
    setMenuPos({ left, top })
    setOpenMenu(id)
  }

  const commitPageInput = () => {
    const num = parseInt(pageInput.trim(), 10)
    if (!Number.isNaN(num)) {
      onPageChange(Math.max(1, Math.min(totalPages, num)))
    }
    setEditingPage(false)
  }

  const activeMarkCount =
    (isCurrentPageBookmarked ? 1 : 0) +
    (isActivePaperKey ? 1 : 0) +
    (isActivePaperToRead ? 1 : 0)
  const markHighlighted = isCurrentPageBookmarked || isActivePaperKey || isActivePaperToRead

  const underlineControl = (fullWidth = false) => (
    <button
      type="button"
      onClick={onToggleUnderlines}
      title={bi(
        '开启/关闭 PDF 正文术语极淡虚线下划线（关闭后悬停仍有效）',
        'Toggle faint dashed term underlines (hover still works when hidden)',
      )}
      className={`h-7 ${
        fullWidth ? 'w-full px-2.5' : 'w-[92px] px-2'
      } rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors shrink-0 whitespace-nowrap`}
      style={{
        backgroundColor: showUnderlines ? 'var(--accent-soft)' : 'var(--bg-canvas)',
        border: `1px solid ${showUnderlines ? 'var(--accent-border)' : 'var(--border)'}`,
        color: showUnderlines ? 'var(--accent)' : 'var(--text-secondary)',
      }}
    >
      <span
        className="w-1.5 h-1.5 rounded-full shrink-0"
        style={{ backgroundColor: showUnderlines ? 'var(--accent)' : 'var(--text-muted)' }}
      />
      <span>{bi('术语下划线', 'Underlines')}</span>
    </button>
  )

  const triggerSwitcherControl = (fullWidth = false) => (
    <div
      className={`${
        fullWidth ? 'w-full' : 'shrink-0'
      } h-7 grid grid-cols-3 p-0.5 rounded-lg text-xs`}
      style={{
        backgroundColor: 'var(--bg-canvas)',
        border: '1px solid var(--border)',
      }}
      title={bi('切换术语卡片的触发方式', 'Switch term card trigger mode')}
    >
      {(
        [
          { id: 'auto', label: bi('自动', 'Auto') },
          { id: 'alt', label: alt },
          { id: 'click', label: bi('点击', 'Click') },
        ] as { id: HoverTriggerMode; label: string }[]
      ).map((m) => {
        const active = triggerMode === m.id
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => onTriggerModeChange(m.id)}
            className={`${
              fullWidth ? 'w-full' : 'w-[42px]'
            } h-6 rounded-[6px] font-medium flex items-center justify-center cursor-pointer transition-colors whitespace-nowrap`}
            style={{
              backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
              color: active ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            {m.label}
          </button>
        )
      })}
    </div>
  )

  return (
    <>
      <div
        ref={barRef}
        data-reader-toolbar="true"
        onScroll={() => {
          if (openMenu) setOpenMenu(null)
        }}
        className={`h-[42px] shrink-0 ${
          isUltraCompact ? 'px-1' : 'px-3'
        } flex items-center select-none whitespace-nowrap relative z-40 min-w-0 overflow-x-auto`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-soft)',
          scrollbarWidth: 'none',
        }}
      >
        <div
          className={`mx-auto flex items-center shrink-0 ${
            isUltraCompact ? 'gap-1' : 'gap-1.5'
          }`}
        >
          {!isCompact && (
            <>
              {underlineControl(false)}
              {triggerSwitcherControl(false)}
            </>
          )}

          {/* Fixed-slot Page & Zoom cluster */}
          <div
            className={`h-7 ${
              isUltraCompact ? 'px-1 gap-0.5 text-[11px]' : 'px-1.5 gap-1 text-xs'
            } rounded-lg font-mono-code inline-flex items-center shrink-0 whitespace-nowrap`}
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            <button
              type="button"
              onClick={() => onPageChange(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
              className={`${
                isUltraCompact ? 'w-4' : 'w-5'
              } h-5 rounded flex items-center justify-center hover:opacity-80 disabled:opacity-30 cursor-pointer shrink-0`}
              title={bi('上一页 (←)', 'Previous page (←)')}
            >
              ‹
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
                className="w-[54px] h-5 text-center text-xs rounded px-1 outline-none tabular-nums"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--text-primary)',
                }}
              />
            ) : (
              <button
                type="button"
                data-page-pill="true"
                onClick={() => {
                  setPageInput(String(currentPage))
                  setEditingPage(true)
                }}
                title={bi('点击输入页码直跳', 'Click to jump to page')}
                className={`${
                  isUltraCompact ? 'min-w-[32px] px-0.5' : 'min-w-[54px] px-1'
                } h-5 text-center tabular-nums cursor-pointer hover:underline flex items-center justify-center shrink-0`}
              >
                {currentPage}/{totalPages}
              </button>
            )}
            <button
              type="button"
              onClick={() => onPageChange(Math.min(totalPages, currentPage + 1))}
              disabled={currentPage >= totalPages}
              className={`${
                isUltraCompact ? 'w-4' : 'w-5'
              } h-5 rounded flex items-center justify-center hover:opacity-80 disabled:opacity-30 cursor-pointer shrink-0`}
              title={bi('下一页 (→)', 'Next page (→)')}
            >
              ›
            </button>

            <span
              className={`${isUltraCompact ? 'mx-0' : 'mx-0.5'} shrink-0`}
              style={{ color: 'var(--border-strong)' }}
            >
              |
            </span>

            <button
              type="button"
              onClick={() => onZoomChange(Math.max(MIN_ZOOM, zoom - ZOOM_STEP))}
              disabled={zoom <= MIN_ZOOM}
              className={`${
                isUltraCompact ? 'w-4' : 'w-5'
              } h-5 rounded flex items-center justify-center hover:opacity-80 disabled:opacity-30 cursor-pointer shrink-0`}
              title={bi(
                `缩小 (PgDn / ${mod}+滚轮，最低 ${MIN_ZOOM}%)`,
                `Zoom out (PgDn / ${mod}+Wheel, min ${MIN_ZOOM}%)`,
              )}
            >
              <Minus className="w-3 h-3" />
            </button>

            <button
              ref={zoomBtnRef}
              type="button"
              data-zoom-pill="true"
              onClick={() => toggleAnchoredMenu('zoom', zoomBtnRef.current, 212, 'center')}
              title={bi('点击选择缩放比例或适合宽度', 'Choose zoom preset or Fit Width')}
              className={`${
                isUltraCompact ? 'w-[46px] px-0.5' : 'w-[56px] px-1'
              } h-5 tabular-nums rounded hover:opacity-85 cursor-pointer flex items-center justify-center gap-0.5 shrink-0`}
              style={{
                color: openMenu === 'zoom' ? 'var(--accent)' : 'var(--text-primary)',
              }}
            >
              <span>{zoom}%</span>
              <ChevronDown className="w-2.5 h-2.5 opacity-60 shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => onZoomChange(Math.min(MAX_ZOOM, zoom + ZOOM_STEP))}
              disabled={zoom >= MAX_ZOOM}
              className={`${
                isUltraCompact ? 'w-4' : 'w-5'
              } h-5 rounded flex items-center justify-center hover:opacity-80 disabled:opacity-30 cursor-pointer shrink-0`}
              title={bi(
                `放大 (PgUp / ${mod}+滚轮，最高 ${MAX_ZOOM}%)`,
                `Zoom in (PgUp / ${mod}+Wheel, max ${MAX_ZOOM}%)`,
              )}
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>

          {/* Find (Ctrl+F) */}
          <button
            type="button"
            onClick={onToggleFind}
            title={bi(`文内搜索 (${findHint})`, `Find in paper (${findHint})`)}
            className={`${
              isUltraCompact ? 'w-[26px]' : 'w-7'
            } h-7 rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0`}
            style={{
              backgroundColor: findOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              border: `1px solid ${findOpen ? 'var(--accent-border)' : 'var(--border)'}`,
              color: findOpen ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            <Search className="w-3.5 h-3.5" />
          </button>

          {/* Grouped Mark Dropdown: Bookmark / Key Paper / To-Read / Lock */}
          <button
            ref={markBtnRef}
            type="button"
            data-reader-mark-menu-btn="true"
            onClick={() => toggleAnchoredMenu('mark', markBtnRef.current, 228, 'right')}
            title={bi('页书签、关键论文、待读与防误删保护', 'Bookmarks, Reading Sets & Lock')}
            className={`h-7 ${
              isUltraCompact ? 'w-[38px] gap-0.5' : 'w-[76px] gap-1'
            } rounded-lg text-xs font-medium flex items-center justify-center cursor-pointer transition-colors shrink-0 whitespace-nowrap`}
            style={{
              backgroundColor:
                openMenu === 'mark' || markHighlighted ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              border: `1px solid ${
                openMenu === 'mark' || markHighlighted ? 'var(--accent-border)' : 'var(--border)'
              }`,
              color:
                openMenu === 'mark' || markHighlighted ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            <Bookmark
              className="w-3.5 h-3.5 shrink-0"
              fill={markHighlighted ? 'currentColor' : 'none'}
            />
            {!isUltraCompact && <span>{bi('标记', 'Mark')}</span>}
            {activeMarkCount > 0 ? (
              <span className="font-mono-code text-[10px] tabular-nums opacity-85">
                {activeMarkCount}
              </span>
            ) : (
              <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
            )}
          </button>

          {/* View Mode Dropdown */}
          <button
            ref={viewBtnRef}
            type="button"
            data-view-menu-btn="true"
            onClick={() => toggleAnchoredMenu('view', viewBtnRef.current, 236, 'right')}
            title={bi('切换连续滚动或同篇分屏对照', 'Switch scroll mode or split view')}
            className={`h-7 ${
              isUltraCompact ? 'w-[36px] gap-0.5' : 'w-[76px] gap-1'
            } rounded-lg text-xs font-medium flex items-center justify-center cursor-pointer transition-colors shrink-0 whitespace-nowrap`}
            style={{
              backgroundColor:
                openMenu === 'view' || viewMode === 'continuous' || splitOpen || mindmapOpen
                  ? 'var(--accent-soft)'
                  : 'var(--bg-canvas)',
              border: `1px solid ${
                openMenu === 'view' || viewMode === 'continuous' || splitOpen || mindmapOpen
                  ? 'var(--accent-border)'
                  : 'var(--border)'
              }`,
              color:
                openMenu === 'view' || viewMode === 'continuous' || splitOpen || mindmapOpen
                  ? 'var(--accent)'
                  : 'var(--text-secondary)',
            }}
          >
            <Eye className="w-3.5 h-3.5 shrink-0" />
            {!isUltraCompact && <span>{bi('视图', 'View')}</span>}
            <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
          </button>

          {/* Narrow overflow popover for Underline & Hover Trigger */}
          {isCompact && (
            <button
              ref={moreBtnRef}
              type="button"
              data-reader-toolbar-more="true"
              onClick={() => toggleAnchoredMenu('more', moreBtnRef.current, 216, 'right')}
              title={bi('术语下划线与悬停触发设置', 'Underlines & Hover trigger')}
              className={`${
                isUltraCompact ? 'w-[26px]' : 'w-7'
              } h-7 rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0`}
              style={{
                backgroundColor: openMenu === 'more' ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                border: `1px solid ${openMenu === 'more' ? 'var(--accent-border)' : 'var(--border)'}`,
                color: openMenu === 'more' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {openMenu &&
        menuPos &&
        createPortal(
          <div
            ref={popoverRef}
            data-zoom-menu={openMenu === 'zoom' ? 'true' : undefined}
            data-reader-mark-menu={openMenu === 'mark' ? 'true' : undefined}
            data-view-menu={openMenu === 'view' ? 'true' : undefined}
            data-reader-more-menu={openMenu === 'more' ? 'true' : undefined}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={`animate-bubble fixed z-[75] rounded-xl text-xs whitespace-normal ${
              openMenu === 'zoom'
                ? 'w-[212px] p-2 space-y-2 font-ui'
                : openMenu === 'mark'
                  ? 'w-[228px] p-1.5 space-y-1'
                  : openMenu === 'view'
                    ? 'w-[236px] p-2.5 space-y-2.5'
                    : 'w-[216px] p-2.5 space-y-2.5'
            }`}
            style={{
              left: menuPos.left,
              top: menuPos.top,
              maxHeight: 'calc(100vh - 64px)',
              overflowY: 'auto',
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--popover-shadow)',
            }}
          >
            {openMenu === 'zoom' && (
              <>
                <button
                  type="button"
                  data-zoom-fit-width="true"
                  onClick={() => {
                    onZoomChange(fitWidthZoom)
                    setOpenMenu(null)
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg font-medium flex items-center justify-between cursor-pointer transition-colors"
                  style={{
                    backgroundColor: zoom === fitWidthZoom ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                    border: `1px solid ${zoom === fitWidthZoom ? 'var(--accent-border)' : 'var(--border)'}`,
                    color: zoom === fitWidthZoom ? 'var(--accent)' : 'var(--text-primary)',
                  }}
                >
                  <span>{bi('适合页面宽度', 'Fit Page Width')}</span>
                  <span className="font-mono-code text-[11px] opacity-85">{fitWidthZoom}%</span>
                </button>

                <div className="grid grid-cols-4 gap-1">
                  {ZOOM_PRESETS.map((preset) => {
                    const active = zoom === preset
                    return (
                      <button
                        key={preset}
                        type="button"
                        data-zoom-preset={preset}
                        onClick={() => {
                          onZoomChange(preset)
                          setOpenMenu(null)
                        }}
                        className="py-1 rounded-md text-[11px] font-mono-code tabular-nums cursor-pointer transition-colors"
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

                <div
                  className="pt-1.5 text-[10.5px] text-center"
                  style={{ borderTop: '1px solid var(--border-soft)', color: 'var(--text-muted)' }}
                >
                  {bi(`支持 ${mod} + 滚轮与 PgUp/PgDn`, `${mod} + Wheel or PgUp/PgDn`)}
                </div>
              </>
            )}

            {openMenu === 'mark' && (
              <>
                {onTogglePageBookmark && (
                  <button
                    type="button"
                    data-toggle-page-bookmark="true"
                    onClick={onTogglePageBookmark}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      color: isCurrentPageBookmarked ? 'var(--accent)' : 'var(--text-primary)',
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Bookmark
                        className="w-3.5 h-3.5 shrink-0"
                        fill={isCurrentPageBookmarked ? 'currentColor' : 'none'}
                      />
                      <span>{bi(`收藏当前第 ${currentPage} 页`, `Bookmark Page ${currentPage}`)}</span>
                    </span>
                    {isCurrentPageBookmarked && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                )}

                <div className="my-1" style={{ borderTop: '1px solid var(--border-soft)' }} />

                {onToggleActivePaperKey && (
                  <button
                    type="button"
                    data-toggle-key-paper="true"
                    onClick={onToggleActivePaperKey}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      color: isActivePaperKey ? 'var(--accent)' : 'var(--text-primary)',
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Star
                        className="w-3.5 h-3.5 shrink-0"
                        fill={isActivePaperKey ? 'currentColor' : 'none'}
                      />
                      <span>{bi('关键论文', 'Key Paper')}</span>
                      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {bi('自动锁定', 'Auto-lock')}
                      </span>
                    </span>
                    {isActivePaperKey && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                )}

                {onToggleActivePaperToRead && (
                  <button
                    type="button"
                    data-toggle-toread-paper="true"
                    onClick={onToggleActivePaperToRead}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      color: isActivePaperToRead ? 'var(--accent)' : 'var(--text-primary)',
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Clock className="w-3.5 h-3.5 shrink-0" />
                      <span>{bi('待读论文', 'To Read')}</span>
                    </span>
                    {isActivePaperToRead && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                )}

                {onToggleActivePaperDeleteLocked && (
                  <button
                    type="button"
                    data-toggle-lock-paper="true"
                    onClick={onToggleActivePaperDeleteLocked}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      color: isActivePaperDeleteLocked ? 'var(--status-ok)' : 'var(--text-primary)',
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Lock className="w-3.5 h-3.5 shrink-0" />
                      <span>{bi('锁定防误删', 'Delete Lock')}</span>
                    </span>
                    {isActivePaperDeleteLocked && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                )}
              </>
            )}

            {openMenu === 'view' && (
              <>
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    {bi('翻页方式', 'Scroll Mode')}
                  </div>
                  <div
                    className="grid grid-cols-2 p-0.5 rounded-lg"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    {(
                      [
                        { id: 'single', label: bi('单页阅读', 'Single Page') },
                        { id: 'continuous', label: bi('连续滚动', 'Continuous') },
                      ] as const
                    ).map((opt) => {
                      const active = viewMode === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onViewModeChange(opt.id)}
                          className="py-1 rounded-[6px] font-medium cursor-pointer transition-all"
                          style={{
                            backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                            color: active ? 'var(--accent)' : 'var(--text-secondary)',
                            boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                          }}
                        >
                          {opt.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {onToggleSinglePageWheelFlip && (
                  <div
                    className="pt-2 flex items-center justify-between gap-2"
                    style={{ borderTop: '1px solid var(--border-soft)' }}
                  >
                    <div className={viewMode === 'continuous' ? 'opacity-65' : ''}>
                      <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {bi('单页滚轮换页', 'Wheel Page Flip')}
                      </div>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {viewMode === 'single'
                          ? bi('滚到页顶/页底时继续滚轮翻页', 'Flip page at top/bottom edge')
                          : bi('切换到单页阅读后生效', 'Active in Single Page mode')}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-toggle-single-wheel-flip="true"
                      onClick={onToggleSinglePageWheelFlip}
                      className="px-2 py-1 rounded-md text-[11px] font-medium cursor-pointer shrink-0 transition-colors"
                      style={{
                        backgroundColor: singlePageWheelFlip ? 'var(--accent)' : 'var(--bg-canvas)',
                        border: `1px solid ${singlePageWheelFlip ? 'var(--accent)' : 'var(--border)'}`,
                        color: singlePageWheelFlip ? '#fff' : 'var(--text-secondary)',
                      }}
                    >
                      {singlePageWheelFlip ? bi('已开启', 'On') : bi('关闭', 'Off')}
                    </button>
                  </div>
                )}

                <div
                  className="pt-2 flex items-center justify-between gap-2"
                  style={{ borderTop: '1px solid var(--border-soft)' }}
                >
                  <div>
                    <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                      {bi('同篇分屏对照', 'Split-Pane View')}
                    </div>
                    <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                      {bi('多页对照，自动适应宽度与划选', 'Scrollable split view with Fit Width')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onToggleSplit()
                      setOpenMenu(null)
                    }}
                    className="px-2 py-1 rounded-md text-[11px] font-medium cursor-pointer shrink-0"
                    style={{
                      backgroundColor: splitOpen ? 'var(--accent)' : 'var(--bg-canvas)',
                      border: `1px solid ${splitOpen ? 'var(--accent)' : 'var(--border)'}`,
                      color: splitOpen ? '#fff' : 'var(--text-secondary)',
                    }}
                  >
                    {splitOpen ? bi('已开启', 'On') : bi('开启', 'Open')}
                  </button>
                </div>

                {onToggleMindmap && (
                  <div
                    className="pt-2 flex items-center justify-between gap-2"
                    style={{ borderTop: '1px solid var(--border-soft)' }}
                  >
                    <div>
                      <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {bi('思维导图对照', 'Mind Map Split')}
                      </div>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {bi('单篇可溯源导图，点击节点直跳 PDF', 'Grounded map with PDF page jump')}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-toggle-mindmap-split="true"
                      onClick={() => {
                        onToggleMindmap()
                        setOpenMenu(null)
                      }}
                      className="px-2 py-1 rounded-md text-[11px] font-medium cursor-pointer shrink-0"
                      style={{
                        backgroundColor: mindmapOpen ? 'var(--accent)' : 'var(--bg-canvas)',
                        border: `1px solid ${mindmapOpen ? 'var(--accent)' : 'var(--border)'}`,
                        color: mindmapOpen ? '#fff' : 'var(--text-secondary)',
                      }}
                    >
                      {mindmapOpen ? bi('已开启', 'On') : bi('开启', 'Open')}
                    </button>
                  </div>
                )}
              </>
            )}

            {openMenu === 'more' && (
              <>
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    {bi('术语高亮', 'Term Underlines')}
                  </div>
                  {underlineControl(true)}
                </div>
                <div
                  className="pt-2 space-y-1.5"
                  style={{ borderTop: '1px solid var(--border-soft)' }}
                >
                  <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    {bi('悬停触发方式', 'Hover Trigger')}
                  </div>
                  {triggerSwitcherControl(true)}
                </div>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  )
}
