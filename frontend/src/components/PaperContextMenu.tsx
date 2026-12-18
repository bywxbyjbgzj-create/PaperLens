import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  BookOpen,
  Check,
  ChevronRight,
  Clock,
  Copy,
  FolderInput,
  Lock,
  Pin,
  PinOff,
  ShieldCheck,
  Star,
  Trash2,
} from 'lucide-react'
import { useI18n } from '../i18n'
import type { Collection, Paper } from '../types'
import { flattenCollectionsWithDepth, getPaperCollectionIds } from '../utils/collections'

interface PaperContextMenuProps {
  paper: Paper | null
  anchor: { x: number; y: number } | null
  collections: Collection[]
  onClose: () => void
  onOpenPaper?: (paperId: string) => void
  onToggleKeyPaper: (paper: Paper) => void
  onToggleToRead: (paper: Paper) => void
  onToggleDeleteLock: (paper: Paper) => void
  onTogglePaperCollection?: (paperId: string, colId: string) => void
  onTogglePin: (paper: Paper) => void
  onCopyBibtex: (paper: Paper) => void
  onDeletePaper: (paperId: string) => void
}

export function PaperContextMenu({
  paper,
  anchor,
  collections,
  onClose,
  onOpenPaper,
  onToggleKeyPaper,
  onToggleToRead,
  onToggleDeleteLock,
  onTogglePaperCollection,
  onTogglePin,
  onCopyBibtex,
  onDeletePaper,
}: PaperContextMenuProps) {
  const { bi } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  const [openSub, setOpenSub] = useState<'collections-protect' | 'folders' | null>(null)
  const openSubRef = useRef<'collections-protect' | 'folders' | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const switchTimerRef = useRef<number | null>(null)

  const setSubImmediate = (next: 'collections-protect' | 'folders' | null) => {
    openSubRef.current = next
    setOpenSub(next)
  }

  const clearSubTimers = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    if (switchTimerRef.current !== null) {
      window.clearTimeout(switchTimerRef.current)
      switchTimerRef.current = null
    }
  }

  const handleSubTriggerEnter = (id: 'collections-protect' | 'folders') => {
    clearSubTimers()
    const curr = openSubRef.current
    if (curr === null || curr === id) {
      setSubImmediate(id)
      return
    }
    // Brief grace delay avoids flipping mid-diagonal travel across an adjacent trigger row
    switchTimerRef.current = window.setTimeout(() => {
      switchTimerRef.current = null
      setSubImmediate(id)
    }, 120)
  }

  const handleSubPanelEnter = () => {
    clearSubTimers()
  }

  const handleSubLeave = () => {
    clearSubTimers()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setSubImmediate(null)
    }, 220)
  }

  useEffect(() => {
    clearSubTimers()
    setSubImmediate(null)
  }, [paper?.id, anchor?.x, anchor?.y])

  useEffect(() => () => clearSubTimers(), [])

  useEffect(() => {
    if (!paper || !anchor) return
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onScrollOrResize = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return
      }
      onClose()
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onClose)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [paper, anchor, onClose])

  if (!paper || !anchor) return null

  const menuW = 210
  const estMenuH = onOpenPaper ? 248 : 216
  const left = Math.min(Math.max(10, anchor.x), window.innerWidth - menuW - 10)
  const top = Math.min(Math.max(10, anchor.y), window.innerHeight - estMenuH - 10)
  const subW = 224
  const flipSubLeft = left + menuW + subW > window.innerWidth - 10
  const flatCols = flattenCollectionsWithDepth(collections)
  const assignedSet = new Set(getPaperCollectionIds(paper))

  const collectionsRowTop = top + (onOpenPaper ? 38 : 6)
  const foldersRowTop = top + (onOpenPaper ? 70 : 38)
  const estCollectionsH = 132
  const estFoldersH = Math.min(256, Math.max(48, flatCols.length * 32 + 16))
  const flipCollectionsUp = collectionsRowTop + estCollectionsH > window.innerHeight - 10
  const flipFoldersUp = foldersRowTop + estFoldersH > window.innerHeight - 10
  const flyoutSideStyle = flipSubLeft
    ? { right: 'calc(100% - 4px)', paddingRight: 8 }
    : { left: 'calc(100% - 4px)', paddingLeft: 8 }
  const foldersMaxH = Math.min(
    240,
    Math.max(
      100,
      flipFoldersUp
        ? foldersRowTop + 28 - 10
        : window.innerHeight - foldersRowTop - 10,
    ),
  )

  return createPortal(
    <div
      ref={menuRef}
      data-paper-context-menu="true"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="animate-bubble fixed z-[80] w-[210px] p-1.5 rounded-xl text-xs space-y-0.5 select-none"
      style={{
        left,
        top,
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border)',
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      {onOpenPaper && (
        <button
          type="button"
          data-ctx-action="open"
          onMouseEnter={handleSubLeave}
          onClick={() => {
            onOpenPaper(paper.id)
            onClose()
          }}
          className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
          style={{ color: 'var(--text-primary)' }}
        >
          <BookOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <span>{bi('打开阅读', 'Open in Reader')}</span>
        </button>
      )}

      {/* Submenu 1: Collections & Protection */}
      <div
        className="relative"
        onMouseEnter={() => handleSubTriggerEnter('collections-protect')}
        onMouseLeave={handleSubLeave}
      >
        <button
          type="button"
          data-ctx-submenu="collections-protect"
          onClick={() => {
            clearSubTimers()
            setSubImmediate(
              openSubRef.current === 'collections-protect' ? null : 'collections-protect',
            )
          }}
          className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
          style={{
            backgroundColor:
              openSub === 'collections-protect' ? 'var(--bg-hover)' : 'transparent',
            color: 'var(--text-primary)',
          }}
        >
          <span className="flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
            <span>{bi('集合与保护', 'Reading Sets & Lock')}</span>
          </span>
          <ChevronRight className="w-3.5 h-3.5 opacity-60 shrink-0" />
        </button>

        {openSub === 'collections-protect' && (
          <div
            data-ctx-submenu-panel="collections-protect"
            onMouseEnter={handleSubPanelEnter}
            className="animate-bubble absolute w-[220px] z-20"
            style={{
              ...flyoutSideStyle,
              ...(flipCollectionsUp ? { bottom: 0 } : { top: 0 }),
            }}
          >
            <div
              className="p-1.5 rounded-xl space-y-0.5"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                boxShadow: 'var(--popover-shadow)',
              }}
            >
              <button
                type="button"
                data-ctx-action="toggle-key"
                onClick={() => {
                  onToggleKeyPaper(paper)
                  onClose()
                }}
                className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                style={{ color: paper.isKeyPaper ? 'var(--accent)' : 'var(--text-primary)' }}
              >
                <span className="flex items-center gap-2">
                  <Star
                    className="w-3.5 h-3.5 shrink-0"
                    fill={paper.isKeyPaper ? 'currentColor' : 'none'}
                  />
                  <span>{bi('关键论文', 'Key Paper')}</span>
                  <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    {bi('自动锁定', 'Auto-lock')}
                  </span>
                </span>
                {paper.isKeyPaper && <Check className="w-3.5 h-3.5 shrink-0" />}
              </button>

              <button
                type="button"
                data-ctx-action="toggle-toread"
                onClick={() => {
                  onToggleToRead(paper)
                  onClose()
                }}
                className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                style={{ color: paper.isToRead ? 'var(--accent)' : 'var(--text-primary)' }}
              >
                <span className="flex items-center gap-2">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span>{bi('待读论文', 'To Read')}</span>
                </span>
                {paper.isToRead && <Check className="w-3.5 h-3.5 shrink-0" />}
              </button>

              <div className="my-1" style={{ borderTop: '1px solid var(--border-soft)' }} />

              <button
                type="button"
                data-ctx-action="toggle-lock"
                onClick={() => {
                  onToggleDeleteLock(paper)
                  onClose()
                }}
                className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                style={{
                  color: paper.deleteLocked ? 'var(--status-ok)' : 'var(--text-primary)',
                }}
              >
                <span className="flex items-center gap-2">
                  <Lock className="w-3.5 h-3.5 shrink-0" />
                  <span>{bi('锁定防误删', 'Delete Lock')}</span>
                </span>
                {paper.deleteLocked && <Check className="w-3.5 h-3.5 shrink-0" />}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Submenu 2: Folders */}
      {onTogglePaperCollection && (
        <div
          className="relative"
          onMouseEnter={() => handleSubTriggerEnter('folders')}
          onMouseLeave={handleSubLeave}
        >
          <button
            type="button"
            data-ctx-submenu="folders"
            onClick={() => {
              clearSubTimers()
              setSubImmediate(openSubRef.current === 'folders' ? null : 'folders')
            }}
            className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
            style={{
              backgroundColor: openSub === 'folders' ? 'var(--bg-hover)' : 'transparent',
              color: 'var(--text-primary)',
            }}
          >
            <span className="flex items-center gap-2">
              <FolderInput
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: 'var(--text-secondary)' }}
              />
              <span>{bi('整理到文件夹', 'Move to Folder')}</span>
            </span>
            <ChevronRight className="w-3.5 h-3.5 opacity-60 shrink-0" />
          </button>

          {openSub === 'folders' && (
            <div
              data-ctx-submenu-panel="folders"
              onMouseEnter={handleSubPanelEnter}
              className="animate-bubble absolute w-[224px] z-20"
              style={{
                ...flyoutSideStyle,
                ...(flipFoldersUp ? { bottom: 0 } : { top: 0 }),
              }}
            >
              <div
                className="p-1.5 rounded-xl overflow-y-auto space-y-0.5"
                style={{
                  maxHeight: foldersMaxH,
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  boxShadow: 'var(--popover-shadow)',
                }}
              >
                {flatCols.length === 0 ? (
                  <div
                    className="px-2.5 py-2 text-[11px] text-center"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {bi('暂无自定义文件夹', 'No custom folders')}
                  </div>
                ) : (
                  flatCols.map(({ col, depth, path }) => {
                    const checked = assignedSet.has(col.id)
                    return (
                      <button
                        key={col.id}
                        type="button"
                        data-ctx-folder={col.id}
                        title={path}
                        onClick={() => onTogglePaperCollection(paper.id, col.id)}
                        className="w-full py-1.5 pr-2 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                        style={{
                          paddingLeft: `${10 + Math.min(depth, 4) * 10}px`,
                          color: checked ? 'var(--accent)' : 'var(--text-primary)',
                          fontWeight: checked ? 600 : 400,
                        }}
                      >
                        <span className="truncate">{col.name}</span>
                        {checked && <Check className="w-3.5 h-3.5 shrink-0" />}
                      </button>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        data-ctx-action="toggle-pin"
        onMouseEnter={handleSubLeave}
        onClick={() => {
          onTogglePin(paper)
          onClose()
        }}
        className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
        style={{ color: paper.isPinned ? 'var(--accent)' : 'var(--text-primary)' }}
      >
        {paper.isPinned ? (
          <PinOff className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <Pin className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>{paper.isPinned ? bi('取消置顶', 'Unpin') : bi('置顶', 'Pin to Top')}</span>
      </button>

      <button
        type="button"
        data-ctx-action="copy-bibtex"
        onMouseEnter={handleSubLeave}
        onClick={() => {
          onCopyBibtex(paper)
          onClose()
        }}
        className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
        style={{ color: 'var(--text-primary)' }}
      >
        <Copy className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
        <span>{bi('复制 BibTeX', 'Copy BibTeX')}</span>
      </button>

      <div className="my-1" style={{ borderTop: '1px solid var(--border-soft)' }} />

      <button
        type="button"
        data-ctx-action="delete"
        onMouseEnter={handleSubLeave}
        onClick={() => {
          onDeletePaper(paper.id)
          onClose()
        }}
        className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)] transition-colors ${
          paper.deleteLocked ? 'opacity-65' : ''
        }`}
        style={{ color: paper.deleteLocked ? 'var(--text-muted)' : 'var(--accent)' }}
      >
        <span className="flex items-center gap-2">
          <Trash2 className="w-3.5 h-3.5 shrink-0" />
          <span>{bi('移入回收站', 'Move to Trash')}</span>
        </span>
        {paper.deleteLocked && <Lock className="w-3 h-3 shrink-0" />}
      </button>
    </div>,
    document.body,
  )
}
