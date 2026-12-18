import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  Bookmark,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  Inbox,
  MoreHorizontal,
  Pencil,
  Sparkles,
  Star,
  Table2,
  Trash2,
} from 'lucide-react'
import { useI18n } from '../i18n'
import type { Collection, Paper, SavedFilter } from '../types'
import {
  countUniquePapersInCollection,
  getDescendantIds,
  SYSTEM_COLLECTION_IDS,
} from '../utils/collections'
import { CollectionPicker } from './CollectionPicker'

interface CollectionTreeProps {
  collections: Collection[]
  papers: Paper[]
  trashCount?: number
  savedFilters?: SavedFilter[]
  activeCollectionId: string
  activeSavedFilterId?: string | null
  compact?: boolean
  renamingColId?: string | null
  onClearRenamingCol?: () => void
  onSelectCollection: (id: string) => void
  onSelectSavedFilter?: (filter: SavedFilter) => void
  onDeleteSavedFilter?: (filterId: string) => void
  onCreateCollection: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onRenameCollection?: (colId: string, name: string) => void
  onMoveCollectionParent?: (colId: string, newParentId: string | null) => void
  onDeleteCollection?: (colId: string) => void
  onSmartOrganizeCollection?: (colId: string) => void
  onOpenMatrixCollection?: (colId: string) => void
  onDropPapersToCollection?: (paperIds: string[], targetColId: string, appendMode: boolean) => void
}

function loadExpanded(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem('pl_expanded_cols')
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

export function CollectionTree({
  collections,
  papers,
  trashCount = 0,
  savedFilters = [],
  activeCollectionId,
  activeSavedFilterId = null,
  compact = false,
  renamingColId = null,
  onClearRenamingCol,
  onSelectCollection,
  onSelectSavedFilter,
  onDeleteSavedFilter,
  onCreateCollection,
  onRenameCollection,
  onMoveCollectionParent,
  onDeleteCollection,
  onSmartOrganizeCollection,
  onOpenMatrixCollection,
  onDropPapersToCollection,
}: CollectionTreeProps) {
  const { bi, colName } = useI18n()
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => loadExpanded())
  const [readingColsOpen, setReadingColsOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pl_reading_cols_open') !== 'false'
    } catch {
      return true
    }
  })
  const [addingUnderId, setAddingUnderId] = useState<string | null>(null)
  const [newSubName, setNewSubName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [menuAnchor, setMenuAnchor] = useState<{
    colId: string
    rect: { left: number; right: number; top: number; bottom: number }
  } | null>(null)
  const [movingColId, setMovingColId] = useState<string | null>(null)
  const [dragTargetId, setDragTargetId] = useState<string | null>(null)
  const [dragAppendMode, setDragAppendMode] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  const closeMenu = () => {
    setMenuAnchor(null)
    setMovingColId(null)
  }

  useEffect(() => {
    localStorage.setItem('pl_expanded_cols', JSON.stringify(expanded))
  }, [expanded])

  useEffect(() => {
    try {
      localStorage.setItem('pl_reading_cols_open', String(readingColsOpen))
    } catch {
      // ignore
    }
  }, [readingColsOpen])

  useEffect(() => {
    if (renamingColId && !SYSTEM_COLLECTION_IDS.has(renamingColId)) {
      const col = collections.find((c) => c.id === renamingColId)
      if (col) {
        setEditingId(col.id)
        setEditName(col.name)
      }
      onClearRenamingCol?.()
    }
  }, [renamingColId, collections, onClearRenamingCol])

  useEffect(() => {
    if (!menuAnchor) return
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeMenu()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu()
    }
    const onScrollOrResize = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return
      }
      closeMenu()
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', closeMenu)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', closeMenu)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [menuAnchor])

  const isExpanded = (id: string) => expanded[id] !== false

  const toggleExpand = (id: string) => {
    setExpanded((prev) => ({ ...prev, [id]: !isExpanded(id) }))
  }

  const inboxCount = useMemo(
    () => countUniquePapersInCollection(collections, papers, 'col-inbox'),
    [collections, papers],
  )
  const keyPaperCount = useMemo(
    () => countUniquePapersInCollection(collections, papers, 'col-key-papers'),
    [collections, papers],
  )
  const toReadCount = useMemo(
    () => countUniquePapersInCollection(collections, papers, 'col-to-read'),
    [collections, papers],
  )
  const bookmarkedPagesCount = useMemo(
    () => countUniquePapersInCollection(collections, papers, 'col-bookmarked-pages'),
    [collections, papers],
  )

  const rootCollections = useMemo(
    () =>
      collections.filter(
        (c) => !SYSTEM_COLLECTION_IDS.has(c.id) && (c.parentId === null || c.parentId === 'col-all'),
      ),
    [collections],
  )

  const handleStartAddSub = (parentId: string | null) => {
    if (parentId) {
      setExpanded((prev) => ({ ...prev, [parentId]: true }))
    }
    closeMenu()
    setAddingUnderId(parentId ?? '__ROOT__')
    setNewSubName('')
  }

  const handleConfirmAddSub = async () => {
    const trimmed = newSubName.trim()
    if (!trimmed) {
      setAddingUnderId(null)
      return
    }
    const parentId = addingUnderId === '__ROOT__' ? null : addingUnderId
    await onCreateCollection(trimmed, parentId)
    setNewSubName('')
    setAddingUnderId(null)
  }

  const handleConfirmRename = () => {
    if (!editingId) return
    const trimmed = editName.trim()
    if (trimmed) {
      onRenameCollection?.(editingId, trimmed)
    }
    setEditingId(null)
  }

  const renderNode = (col: Collection, depth: number): ReactNode => {
    const children = collections.filter((c) => c.parentId === col.id)
    const hasChildren = children.length > 0
    const open = isExpanded(col.id)
    const active = activeCollectionId === col.id && !activeSavedFilterId
    const count = countUniquePapersInCollection(collections, papers, col.id)
    const isDropTarget = dragTargetId === col.id
    const rowPadLeft = 6 + Math.min(depth, 5) * (compact ? 10 : 12)

    return (
      <div key={col.id} className="space-y-0.5 relative">
        {editingId === col.id ? (
          <div
            className="flex items-center gap-1 pr-1.5 py-0.5"
            style={{ paddingLeft: `${rowPadLeft + 2}px` }}
          >
            <input
              type="text"
              autoFocus
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleConfirmRename()
                if (e.key === 'Escape') setEditingId(null)
              }}
              onBlur={handleConfirmRename}
              className="flex-1 min-w-0 px-2 py-1 rounded-md text-xs outline-none"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            />
          </div>
        ) : (
          <div
            onClick={() => onSelectCollection(col.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMovingColId(null)
              setMenuAnchor({
                colId: col.id,
                rect: {
                  left: e.clientX,
                  right: e.clientX,
                  top: e.clientY,
                  bottom: e.clientY,
                },
              })
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('application/x-paperlens-papers')) return
              e.preventDefault()
              setDragTargetId(col.id)
              setDragAppendMode(e.ctrlKey || e.metaKey)
            }}
            onDragLeave={() => {
              if (dragTargetId === col.id) setDragTargetId(null)
            }}
            onDrop={(e) => {
              const raw = e.dataTransfer.getData('application/x-paperlens-papers')
              setDragTargetId(null)
              if (!raw || !onDropPapersToCollection) return
              e.preventDefault()
              try {
                const pids = JSON.parse(raw) as string[]
                if (Array.isArray(pids) && pids.length > 0) {
                  onDropPapersToCollection(pids, col.id, e.ctrlKey || e.metaKey)
                }
              } catch {
                // ignore malformed drag payload
              }
            }}
            className="group w-full pr-1.5 py-1.5 rounded-lg flex items-center justify-between gap-1 cursor-pointer transition-colors"
            style={{
              paddingLeft: `${rowPadLeft}px`,
              backgroundColor: isDropTarget
                ? 'var(--bg-hover)'
                : active
                  ? 'var(--accent-soft)'
                  : 'transparent',
              border: isDropTarget
                ? '1px dashed var(--resize-active)'
                : '1px solid transparent',
              color: active ? 'var(--accent)' : 'var(--text-secondary)',
              fontWeight: active ? 600 : depth === 0 ? 500 : 400,
              fontSize: compact ? '12.5px' : depth === 0 ? '13px' : '12.5px',
            }}
          >
            <span className="flex items-center gap-1 min-w-0 flex-1">
              {hasChildren ? (
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleExpand(col.id)
                  }}
                  className="p-0.5 rounded hover:opacity-80 shrink-0 cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {open ? (
                    <ChevronDown className="w-3 h-3" />
                  ) : (
                    <ChevronRight className="w-3 h-3" />
                  )}
                </button>
              ) : (
                <span className="w-4 shrink-0" />
              )}

              {depth === 0 ? (
                active ? (
                  <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <Folder className="w-3.5 h-3.5 shrink-0 opacity-75" />
                )
              ) : (
                <span className="opacity-45 text-[11px] shrink-0">↳</span>
              )}

              <span className="truncate">{colName(col)}</span>

              {col.source === 'zotero' && depth === 0 && (
                <span
                  className="px-1 rounded text-[9.5px] font-mono-code shrink-0"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--accent)',
                  }}
                >
                  Z
                </span>
              )}
            </span>

            <span className="flex items-center gap-0.5 shrink-0">
              {isDropTarget ? (
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-strong)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {dragAppendMode ? bi('+ 追加', '+ Add') : bi('移入', 'Move')}
                </span>
              ) : (
                <>
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      handleStartAddSub(col.id)
                    }}
                    title={bi('新建子文件夹', 'New subfolder')}
                    className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer transition-opacity"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <FolderPlus className="w-3 h-3" />
                  </button>
                  <button
                    data-col-more-btn={col.id}
                    onClick={(e) => {
                      e.stopPropagation()
                      const rect = e.currentTarget.getBoundingClientRect()
                      setMovingColId(null)
                      setMenuAnchor((curr) =>
                        curr?.colId === col.id
                          ? null
                          : {
                              colId: col.id,
                              rect: {
                                left: rect.left,
                                right: rect.right,
                                top: rect.top,
                                bottom: rect.bottom,
                              },
                            },
                      )
                    }}
                    title={bi('文件夹操作', 'Folder actions')}
                    className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer transition-opacity"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <MoreHorizontal className="w-3 h-3" />
                  </button>
                  <span className="font-mono-code text-[11px] opacity-70 pl-0.5 tabular-nums">
                    {count}
                  </span>
                </>
              )}
            </span>
          </div>
        )}

        {/* Inline subfolder creator */}
        {addingUnderId === col.id && (
          <div
            className="flex items-center gap-1 pr-1.5 py-0.5"
            style={{ paddingLeft: `${rowPadLeft + 16}px` }}
          >
            <input
              type="text"
              autoFocus
              value={newSubName}
              onChange={(e) => setNewSubName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleConfirmAddSub()
                if (e.key === 'Escape') setAddingUnderId(null)
              }}
              onBlur={() => {
                if (!newSubName.trim()) setAddingUnderId(null)
              }}
              placeholder={bi('子文件夹名，回车创建', 'Subfolder name, press Enter')}
              className="flex-1 min-w-0 px-2 py-1 rounded-md text-xs outline-none"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            />
          </div>
        )}

        {hasChildren && open && (
          <div className="space-y-0.5">{children.map((ch) => renderNode(ch, depth + 1))}</div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-0.5">
      {/* All Papers */}
      <button
        onClick={() => onSelectCollection('col-all')}
        className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors"
        style={{
          backgroundColor:
            activeCollectionId === 'col-all' && !activeSavedFilterId
              ? 'var(--accent-soft)'
              : 'transparent',
          color:
            activeCollectionId === 'col-all' && !activeSavedFilterId
              ? 'var(--accent)'
              : 'var(--text-secondary)',
          fontWeight: activeCollectionId === 'col-all' && !activeSavedFilterId ? 600 : 500,
          fontSize: compact ? '12.5px' : '13px',
        }}
      >
        <span className="flex items-center gap-2 truncate">
          <FolderOpen className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{bi('全部文献', 'All Papers')}</span>
        </span>
        <span className="font-mono-code text-[11px] opacity-75 tabular-nums">{papers.length}</span>
      </button>

      {/* Virtual Inbox (shown when non-empty or active) */}
      {(inboxCount > 0 || activeCollectionId === 'col-inbox') && (
        <button
          onClick={() => onSelectCollection('col-inbox')}
          className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors"
          style={{
            backgroundColor:
              activeCollectionId === 'col-inbox' && !activeSavedFilterId
                ? 'var(--accent-soft)'
                : 'transparent',
            color:
              activeCollectionId === 'col-inbox' && !activeSavedFilterId
                ? 'var(--accent)'
                : 'var(--text-secondary)',
            fontWeight: activeCollectionId === 'col-inbox' && !activeSavedFilterId ? 600 : 500,
            fontSize: compact ? '12.5px' : '13px',
          }}
        >
          <span className="flex items-center gap-2 truncate">
            <Inbox className="w-3.5 h-3.5 shrink-0 opacity-80" />
            <span className="truncate">{bi('待整理', 'Inbox')}</span>
          </span>
          <span className="font-mono-code text-[11px] opacity-75 tabular-nums">{inboxCount}</span>
        </button>
      )}

      {/* Collapsible Reading Sets Group: Key Papers, To Read & Bookmarked Pages */}
      <div
        className="mt-1.5 pt-1.5 space-y-0.5"
        style={{ borderTop: '1px solid var(--border-soft)' }}
      >
        <button
          type="button"
          data-reading-collections-toggle="true"
          onClick={() => setReadingColsOpen((v) => !v)}
          className="w-full px-2 py-1 rounded-md flex items-center justify-between text-[10.5px] font-semibold tracking-wider uppercase cursor-pointer hover:opacity-85"
          style={{ color: 'var(--text-muted)' }}
        >
          <span>{bi('阅读集合', 'Reading Sets')}</span>
          {readingColsOpen ? (
            <ChevronDown className="w-3 h-3 shrink-0" />
          ) : (
            <ChevronRight className="w-3 h-3 shrink-0" />
          )}
        </button>

        {readingColsOpen && (
          <div data-reading-collections-group="true" className="space-y-0.5">
            <button
              type="button"
              data-collection-id="col-key-papers"
              onClick={() => onSelectCollection('col-key-papers')}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes('application/x-paperlens-papers')) return
                e.preventDefault()
                setDragTargetId('col-key-papers')
                setDragAppendMode(false)
              }}
              onDragLeave={() => {
                if (dragTargetId === 'col-key-papers') setDragTargetId(null)
              }}
              onDrop={(e) => {
                const raw = e.dataTransfer.getData('application/x-paperlens-papers')
                setDragTargetId(null)
                if (!raw || !onDropPapersToCollection) return
                e.preventDefault()
                try {
                  const pids = JSON.parse(raw) as string[]
                  if (Array.isArray(pids) && pids.length > 0) {
                    onDropPapersToCollection(pids, 'col-key-papers', false)
                  }
                } catch {
                  // ignore malformed drag payload
                }
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors"
              style={{
                backgroundColor:
                  dragTargetId === 'col-key-papers'
                    ? 'var(--bg-hover)'
                    : activeCollectionId === 'col-key-papers' && !activeSavedFilterId
                      ? 'var(--accent-soft)'
                      : 'transparent',
                border:
                  dragTargetId === 'col-key-papers'
                    ? '1px dashed var(--resize-active)'
                    : '1px solid transparent',
                color:
                  activeCollectionId === 'col-key-papers' && !activeSavedFilterId
                    ? 'var(--accent)'
                    : 'var(--text-secondary)',
                fontWeight:
                  activeCollectionId === 'col-key-papers' && !activeSavedFilterId ? 600 : 500,
                fontSize: compact ? '12.5px' : '13px',
              }}
            >
              <span className="flex items-center gap-2 truncate">
                <Star className="w-3.5 h-3.5 shrink-0 opacity-85" />
                <span className="truncate">{bi('关键论文', 'Key Papers')}</span>
              </span>
              <span className="font-mono-code text-[11px] opacity-75 tabular-nums">
                {keyPaperCount}
              </span>
            </button>

            <button
              type="button"
              data-collection-id="col-to-read"
              onClick={() => onSelectCollection('col-to-read')}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes('application/x-paperlens-papers')) return
                e.preventDefault()
                setDragTargetId('col-to-read')
                setDragAppendMode(false)
              }}
              onDragLeave={() => {
                if (dragTargetId === 'col-to-read') setDragTargetId(null)
              }}
              onDrop={(e) => {
                const raw = e.dataTransfer.getData('application/x-paperlens-papers')
                setDragTargetId(null)
                if (!raw || !onDropPapersToCollection) return
                e.preventDefault()
                try {
                  const pids = JSON.parse(raw) as string[]
                  if (Array.isArray(pids) && pids.length > 0) {
                    onDropPapersToCollection(pids, 'col-to-read', false)
                  }
                } catch {
                  // ignore malformed drag payload
                }
              }}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors"
              style={{
                backgroundColor:
                  dragTargetId === 'col-to-read'
                    ? 'var(--bg-hover)'
                    : activeCollectionId === 'col-to-read' && !activeSavedFilterId
                      ? 'var(--accent-soft)'
                      : 'transparent',
                border:
                  dragTargetId === 'col-to-read'
                    ? '1px dashed var(--resize-active)'
                    : '1px solid transparent',
                color:
                  activeCollectionId === 'col-to-read' && !activeSavedFilterId
                    ? 'var(--accent)'
                    : 'var(--text-secondary)',
                fontWeight:
                  activeCollectionId === 'col-to-read' && !activeSavedFilterId ? 600 : 500,
                fontSize: compact ? '12.5px' : '13px',
              }}
            >
              <span className="flex items-center gap-2 truncate">
                <Clock className="w-3.5 h-3.5 shrink-0 opacity-85" />
                <span className="truncate">{bi('待读论文', 'To Read')}</span>
              </span>
              <span className="font-mono-code text-[11px] opacity-75 tabular-nums">
                {toReadCount}
              </span>
            </button>

            <button
              type="button"
              data-collection-id="col-bookmarked-pages"
              onClick={() => onSelectCollection('col-bookmarked-pages')}
              className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors"
              style={{
                backgroundColor:
                  activeCollectionId === 'col-bookmarked-pages' && !activeSavedFilterId
                    ? 'var(--accent-soft)'
                    : 'transparent',
                border: '1px solid transparent',
                color:
                  activeCollectionId === 'col-bookmarked-pages' && !activeSavedFilterId
                    ? 'var(--accent)'
                    : 'var(--text-secondary)',
                fontWeight:
                  activeCollectionId === 'col-bookmarked-pages' && !activeSavedFilterId
                    ? 600
                    : 500,
                fontSize: compact ? '12.5px' : '13px',
              }}
            >
              <span className="flex items-center gap-2 truncate">
                <Bookmark className="w-3.5 h-3.5 shrink-0 opacity-85" />
                <span className="truncate">{bi('已设页书签', 'Bookmarked Pages')}</span>
              </span>
              <span className="font-mono-code text-[11px] opacity-75 tabular-nums">
                {bookmarkedPagesCount}
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Custom Folders Separator */}
      {(rootCollections.length > 0 || addingUnderId === '__ROOT__') && (
        <div className="mt-1.5 pt-1.5" style={{ borderTop: '1px solid var(--border-soft)' }} />
      )}

      {/* Inline root folder creator */}
      {addingUnderId === '__ROOT__' && (
        <div className="px-1.5 py-0.5">
          <input
            type="text"
            autoFocus
            value={newSubName}
            onChange={(e) => setNewSubName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleConfirmAddSub()
              if (e.key === 'Escape') setAddingUnderId(null)
            }}
            placeholder={bi('新文件夹名，回车创建', 'Folder name, press Enter')}
            className="w-full px-2 py-1 rounded-md text-xs outline-none"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-strong)',
              color: 'var(--text-primary)',
            }}
          />
        </div>
      )}

      {/* Real multi-level collection tree */}
      {rootCollections.map((col) => renderNode(col, 0))}

      {/* Saved filter views (only visible when at least 1 saved) */}
      {!compact && savedFilters.length > 0 && onSelectSavedFilter && (
        <div className="pt-2.5 space-y-0.5">
          <div
            className="px-2 pb-0.5 text-[10.5px] font-semibold tracking-wider uppercase"
            style={{ color: 'var(--text-muted)' }}
          >
            {bi('智能视图', 'Saved Views')}
          </div>
          {savedFilters.map((sf) => {
            const active = activeSavedFilterId === sf.id
            return (
              <div
                key={sf.id}
                onClick={() => onSelectSavedFilter(sf)}
                className="group w-full px-2.5 py-1 rounded-lg flex items-center justify-between gap-1 cursor-pointer text-[12px]"
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                  color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  fontWeight: active ? 600 : 400,
                }}
              >
                <span className="truncate"># {sf.name}</span>
                {onDeleteSavedFilter && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      onDeleteSavedFilter(sf.id)
                    }}
                    className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:opacity-75 cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                    title={bi('移除此视图', 'Delete view')}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Soft-delete Trash (only visible when non-empty or active) */}
      {!compact && (trashCount > 0 || activeCollectionId === 'col-trash') && (
        <div className="pt-2">
          <button
            onClick={() => onSelectCollection('col-trash')}
            className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors text-[12.5px]"
            style={{
              backgroundColor:
                activeCollectionId === 'col-trash' ? 'var(--accent-soft)' : 'transparent',
              color: activeCollectionId === 'col-trash' ? 'var(--accent)' : 'var(--text-muted)',
              fontWeight: activeCollectionId === 'col-trash' ? 600 : 400,
            }}
          >
            <span className="flex items-center gap-2 truncate">
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{bi('回收站（30 天保留）', 'Trash (30-day retention)')}</span>
            </span>
            <span className="font-mono-code text-[11px] opacity-75 tabular-nums">{trashCount}</span>
          </button>
        </div>
      )}

      {/* Viewport-clamped Portal context / move popover (never clipped by narrow sidebars) */}
      {menuAnchor && (() => {
        const menuCol = collections.find((c) => c.id === menuAnchor.colId)
        if (!menuCol) return null
        const isMoving = movingColId === menuCol.id
        const popoverWidth = isMoving
          ? Math.min(264, Math.max(204, window.innerWidth - 20))
          : Math.min(196, window.innerWidth - 20)
        const estHeight = isMoving ? 320 : 220
        const left = Math.max(
          8,
          Math.min(menuAnchor.rect.left, window.innerWidth - popoverWidth - 8),
        )
        const placeAbove =
          menuAnchor.rect.bottom + 6 + estHeight > window.innerHeight - 12 &&
          menuAnchor.rect.top > 180
        const top = Math.max(12, menuAnchor.rect.bottom + 6)
        const bottom = Math.max(12, window.innerHeight - menuAnchor.rect.top + 6)

        return createPortal(
          <div
            ref={menuRef}
            data-col-tree-menu="true"
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className="animate-bubble fixed z-[75] rounded-xl p-1.5 text-xs space-y-0.5"
            style={{
              left,
              ...(placeAbove ? { bottom } : { top }),
              width: popoverWidth,
              maxWidth: 'calc(100vw - 16px)',
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--popover-shadow)',
            }}
          >
            {isMoving ? (
              <div data-col-move-picker="true" className="space-y-1.5">
                <div
                  className="flex items-center justify-between gap-1.5 px-1 pb-1"
                  style={{ borderBottom: '1px solid var(--border-soft)' }}
                >
                  <button
                    onClick={() => setMovingColId(null)}
                    className="flex items-center gap-1 text-[11px] font-medium cursor-pointer hover:opacity-80 shrink-0"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <ArrowLeft className="w-3 h-3" />
                    <span>{bi('返回', 'Back')}</span>
                  </button>
                  <span className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                    {bi(`移动「${menuCol.name}」`, `Move "${colName(menuCol)}"`)}
                  </span>
                </div>
                <CollectionPicker
                  embedded
                  collections={collections}
                  selectedIds={menuCol.parentId ? [menuCol.parentId] : []}
                  mode="single"
                  allowRootOption
                  rootSelected={!menuCol.parentId}
                  excludeIds={getDescendantIds(collections, menuCol.id)}
                  onSelectRoot={() => {
                    onMoveCollectionParent?.(menuCol.id, null)
                    closeMenu()
                  }}
                  onChange={(ids) => {
                    if (ids[0]) {
                      onMoveCollectionParent?.(menuCol.id, ids[0])
                    }
                    closeMenu()
                  }}
                  placeholder={bi('移动到哪个目录...', 'Move into folder...')}
                />
              </div>
            ) : (
              <>
                <button
                  onClick={() => handleStartAddSub(menuCol.id)}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <FolderPlus className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  <span>{bi('新建子文件夹', 'New subfolder')}</span>
                </button>
                {onRenameCollection && (
                  <button
                    onClick={() => {
                      closeMenu()
                      setEditingId(menuCol.id)
                      setEditName(menuCol.name)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                  >
                    <Pencil className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                    <span>{bi('重命名', 'Rename')}</span>
                  </button>
                )}
                {onMoveCollectionParent && (
                  <button
                    data-col-move-btn="true"
                    onClick={() => setMovingColId(menuCol.id)}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                  >
                    <Folder className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                    <span>{bi('移动到…', 'Move to…')}</span>
                  </button>
                )}
                {onSmartOrganizeCollection && (
                  <button
                    onClick={() => {
                      const targetId = menuCol.id
                      closeMenu()
                      onSmartOrganizeCollection(targetId)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                  >
                    <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                    <span>{bi('智能整理此目录', 'Smart organize folder')}</span>
                  </button>
                )}
                {onOpenMatrixCollection && (
                  <button
                    onClick={() => {
                      const targetId = menuCol.id
                      closeMenu()
                      onOpenMatrixCollection(targetId)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                  >
                    <Table2 className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                    <span>{bi('横向对比矩阵', 'Comparison matrix')}</span>
                  </button>
                )}
                {onDeleteCollection && (
                  <button
                    onClick={() => {
                      const targetId = menuCol.id
                      closeMenu()
                      onDeleteCollection(targetId)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                    style={{ color: 'var(--accent)' }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{bi('删除目录（保留文献）', 'Delete folder (keep papers)')}</span>
                  </button>
                )}
              </>
            )}
          </div>,
          document.body,
        )
      })()}
    </div>
  )
}
