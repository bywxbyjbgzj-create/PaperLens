import { useMemo, useState } from 'react'
import {
  Bookmark,
  Clock,
  FolderOpen,
  FolderPlus,
  ListTree,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { useI18n } from '../i18n'
import { isMacPlatform, modKeyLabel } from '../utils/platform'
import type { Collection, PageBookmark, Paper, ReadStatus, TocItem } from '../types'
import { getCollectionPath, paperMatchesCollectionFilter } from '../utils/collections'
import { CollectionTree } from './CollectionTree'
import { PaperContextMenu } from './PaperContextMenu'

interface ReaderLibrarySidebarProps {
  width: number
  onCollapse: () => void
  collections: Collection[]
  papers: Paper[]
  activePaperId: string
  activeCollectionId: string
  onSelectCollection: (id: string) => void
  onSelectPaper: (id: string) => void
  onCreateCollection: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onRenameCollection?: (colId: string, name: string) => void
  onMoveCollectionParent?: (colId: string, newParentId: string | null) => void
  onDeleteCollection?: (colId: string) => void
  onDropPapersToCollection?: (paperIds: string[], targetColId: string, appendMode: boolean) => void
  onOpenMatrix?: (paperIds: string[], label: string, collectionId?: string | null) => void
  onCopyBibtex: (paper: Paper) => void
  onTogglePinPaper?: (paperId: string, nextPinned: boolean) => void
  onToggleDeleteLock?: (paperId: string, nextLocked: boolean) => void
  onToggleKeyPaper?: (paperId: string, nextKey: boolean) => void
  onToggleToRead?: (paperId: string, nextToRead: boolean) => void
  onTogglePaperCollection?: (paperId: string, colId: string) => void
  onDeletePaper?: (paperId: string) => void
  onSyncZotero?: () => void
  syncingZotero?: boolean
  tocItems?: TocItem[]
  pageBookmarks?: PageBookmark[]
  onTogglePageBookmark?: (pageNum: number) => void
  onUpdatePageBookmarkLabel?: (pageNum: number, label: string) => Promise<void> | void
  onDeletePageBookmark?: (pageNum: number) => void
  currentPage?: number
  onJumpToPage?: (pageNum: number) => void
}

const STATUS_DOT: Record<ReadStatus, { color: string; label: string }> = {
  unread: { color: 'var(--text-muted)', label: '未读' },
  reading: { color: 'var(--accent)', label: '在读' },
  done: { color: 'var(--status-ok)', label: '已读' },
}

export function ReaderLibrarySidebar({
  width,
  onCollapse,
  collections,
  papers,
  activePaperId,
  activeCollectionId,
  onSelectCollection,
  onSelectPaper,
  onCreateCollection,
  onRenameCollection,
  onMoveCollectionParent,
  onDeleteCollection,
  onDropPapersToCollection,
  onOpenMatrix,
  onCopyBibtex,
  onTogglePinPaper,
  onToggleDeleteLock,
  onToggleKeyPaper,
  onToggleToRead,
  onTogglePaperCollection,
  onDeletePaper,
  onSyncZotero,
  syncingZotero = false,
  tocItems = [],
  pageBookmarks = [],
  onTogglePageBookmark,
  onUpdatePageBookmarkLabel,
  onDeletePageBookmark,
  currentPage = 1,
  onJumpToPage,
}: ReaderLibrarySidebarProps) {
  const { bi, statusLabel } = useI18n()
  const findHint = isMacPlatform() ? `${modKeyLabel(true)}F` : `${modKeyLabel(false)}+F`
  const [sidebarTab, setSidebarTab] = useState<'library' | 'toc' | 'bookmarks'>('library')
  const [query, setQuery] = useState('')
  const [selectedTag, setSelectedTag] = useState<string | null>(null)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [editingBookmarkPage, setEditingBookmarkPage] = useState<number | null>(null)
  const [bookmarkLabelDraft, setBookmarkLabelDraft] = useState('')
  const [ctxMenu, setCtxMenu] = useState<{ paperId: string; x: number; y: number } | null>(null)

  const ctxPaper = useMemo(
    () => (ctxMenu ? papers.find((p) => p.id === ctxMenu.paperId) ?? null : null),
    [ctxMenu, papers],
  )

  const activeTocIndex = useMemo(() => {
    let bestIdx = -1
    for (let i = 0; i < tocItems.length; i += 1) {
      if (tocItems[i].pageNum <= currentPage) {
        bestIdx = i
      }
    }
    return bestIdx
  }, [tocItems, currentPage])

  const allTags = useMemo(() => {
    const set = new Set<string>()
    papers.forEach((p) => p.tags.forEach((t) => set.add(t)))
    return Array.from(set)
  }, [papers])

  const filteredPapers = useMemo(() => {
    const q = query.trim().toLowerCase()

    return papers
      .filter((p) => {
        if (!paperMatchesCollectionFilter(p, collections, activeCollectionId)) return false
        if (selectedTag && !p.tags.includes(selectedTag)) return false
        if (!q) return true
        return (
          p.title.toLowerCase().includes(q) ||
          p.authors.some((a) => a.toLowerCase().includes(q)) ||
          p.tags.some((t) => t.toLowerCase().includes(q)) ||
          (p.arxivId?.toLowerCase().includes(q) ?? false)
        )
      })
      .sort((a, b) => Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)))
  }, [papers, collections, activeCollectionId, selectedTag, query])

  const handleAddFolder = async () => {
    const trimmed = newFolderName.trim()
    if (!trimmed) return
    await onCreateCollection(trimmed, null)
    setNewFolderName('')
    setCreatingFolder(false)
  }

  return (
    <aside
      className="shrink-0 flex flex-col overflow-hidden select-none"
      style={{
        width: `${width}px`,
        backgroundColor: 'var(--bg-sidebar)',
        borderRight: '1px solid var(--border)',
      }}
    >
      {/* Top Switcher (文献 | 目录) + Collapse button */}
      <div
        className="px-3 py-2 shrink-0 flex items-center justify-between gap-2"
        style={{ borderBottom: '1px solid var(--border-soft)' }}
      >
        <div
          className="inline-flex items-center p-0.5 rounded-lg text-xs font-medium"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            data-sidebar-tab="library"
            onClick={() => setSidebarTab('library')}
            className="px-2 py-1 rounded-[6px] flex items-center gap-1 cursor-pointer transition-all"
            style={{
              backgroundColor: sidebarTab === 'library' ? 'var(--bg-surface)' : 'transparent',
              color: sidebarTab === 'library' ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: sidebarTab === 'library' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            <FolderOpen className="w-3 h-3" />
            <span>{bi('文献', 'Papers')}</span>
          </button>
          <button
            type="button"
            data-sidebar-tab="toc"
            onClick={() => setSidebarTab('toc')}
            className="px-2 py-1 rounded-[6px] flex items-center gap-1 cursor-pointer transition-all"
            style={{
              backgroundColor: sidebarTab === 'toc' ? 'var(--bg-surface)' : 'transparent',
              color: sidebarTab === 'toc' ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: sidebarTab === 'toc' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            <ListTree className="w-3 h-3" />
            <span>{bi('目录', 'TOC')}</span>
          </button>
          <button
            type="button"
            data-sidebar-tab="bookmarks"
            onClick={() => setSidebarTab('bookmarks')}
            className="px-2 py-1 rounded-[6px] flex items-center gap-1 cursor-pointer transition-all"
            style={{
              backgroundColor: sidebarTab === 'bookmarks' ? 'var(--bg-surface)' : 'transparent',
              color: sidebarTab === 'bookmarks' ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: sidebarTab === 'bookmarks' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            <Bookmark className="w-3 h-3" />
            <span>{bi('书签', 'Marks')}</span>
            {pageBookmarks.length > 0 && (
              <span className="font-mono-code text-[10px] opacity-80">{pageBookmarks.length}</span>
            )}
          </button>
        </div>

        <button
          onClick={onCollapse}
          title={bi('收起左侧栏', 'Collapse left sidebar')}
          className="w-7 h-7 rounded-lg shrink-0 flex items-center justify-center cursor-pointer transition-colors hover:opacity-80"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <PanelLeftClose className="w-3.5 h-3.5" />
        </button>
      </div>

      {sidebarTab === 'toc' ? (
        <div className="flex-1 overflow-y-auto px-2.5 py-3 space-y-1">
          {tocItems.length === 0 ? (
            <div className="py-12 px-3 text-center text-xs space-y-1.5" style={{ color: 'var(--text-muted)' }}>
              <ListTree className="w-5 h-5 mx-auto opacity-50" />
              <div>{bi('当前文档暂未检测到目录结构', 'No outline detected in this document')}</div>
              <div className="text-[11px] opacity-80">
                {bi(
                  `可在顶部直接点击页码跳转或使用 ${findHint} 搜索`,
                  `Click the page number above or press ${findHint} to search`,
                )}
              </div>
            </div>
          ) : (
            <>
              {tocItems.map((item, idx) => {
                const isActive = idx === activeTocIndex
                const indentPx = Math.max(0, Math.min(3, item.level - 1)) * 12
                return (
                  <button
                    key={item.id}
                    onClick={() => onJumpToPage?.(item.pageNum)}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-start justify-between gap-2 cursor-pointer transition-colors hover:opacity-90"
                    style={{
                      paddingLeft: `${10 + indentPx}px`,
                      backgroundColor: isActive ? 'var(--bg-surface)' : 'transparent',
                      border: `1px solid ${isActive ? 'var(--border)' : 'transparent'}`,
                      color: isActive ? 'var(--accent)' : item.level === 1 ? 'var(--text-primary)' : 'var(--text-secondary)',
                      fontWeight: isActive || item.level === 1 ? 500 : 400,
                    }}
                    title={item.title}
                  >
                    <span className="line-clamp-2 leading-snug">{item.title}</span>
                    <span
                      className="text-[10.5px] font-mono-code shrink-0 pt-0.5"
                      style={{ color: isActive ? 'var(--accent)' : 'var(--text-muted)' }}
                    >
                      P.{item.pageNum}
                    </span>
                  </button>
                )
              })}
              {tocItems[0]?.source === 'heuristic' && (
                <div className="pt-3 px-2 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                  {bi(
                    '此文档无内置书签，已按标题字号自动识别目录',
                    'No embedded PDF bookmarks; headings inferred by font size',
                  )}
                </div>
              )}
            </>
          )}
        </div>
      ) : sidebarTab === 'bookmarks' ? (
        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5">
          {onTogglePageBookmark && (() => {
            const currentMarked = pageBookmarks.some((b) => b.pageNum === currentPage)
            return (
              <button
                type="button"
                data-sidebar-toggle-page-bookmark="true"
                onClick={() => onTogglePageBookmark(currentPage)}
                className="w-full px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                style={{
                  backgroundColor: currentMarked ? 'var(--accent-soft)' : 'var(--bg-surface)',
                  border: `1px solid ${currentMarked ? 'var(--accent-border)' : 'var(--border)'}`,
                  color: currentMarked ? 'var(--accent)' : 'var(--text-primary)',
                }}
              >
                <Bookmark className="w-3.5 h-3.5" fill={currentMarked ? 'currentColor' : 'none'} />
                <span>
                  {currentMarked
                    ? bi(`取消当前页书签 (P.${currentPage})`, `Remove Bookmark (P.${currentPage})`)
                    : bi(`收藏当前页为关键页 (P.${currentPage})`, `Bookmark Page ${currentPage}`)}
                </span>
              </button>
            )
          })()}

          {pageBookmarks.length === 0 ? (
            <div className="py-10 px-2 text-center text-xs space-y-1.5" style={{ color: 'var(--text-muted)' }}>
              <Bookmark className="w-5 h-5 mx-auto opacity-50" />
              <div>{bi('本篇暂未添加关键页书签', 'No page bookmarks yet')}</div>
              <div className="text-[11px] opacity-80">
                {bi('可在阅读器顶栏或上方按钮一键标记重要页面', 'Click the bookmark icon to save key pages')}
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              {pageBookmarks.map((bm) => {
                const isEditing = editingBookmarkPage === bm.pageNum
                const isCurrent = bm.pageNum === currentPage
                return (
                  <div
                    key={bm.id}
                    data-page-bookmark-item={bm.pageNum}
                    onClick={() => {
                      if (!isEditing) onJumpToPage?.(bm.pageNum)
                    }}
                    className="group rounded-xl p-2.5 text-xs transition-colors cursor-pointer space-y-1"
                    style={{
                      backgroundColor: isCurrent ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      border: `1px solid ${isCurrent ? 'var(--accent-border)' : 'var(--border)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="font-mono-code font-semibold text-[11px]"
                        style={{ color: 'var(--accent)' }}
                      >
                        P.{bm.pageNum}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        {onUpdatePageBookmarkLabel && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setEditingBookmarkPage(bm.pageNum)
                              setBookmarkLabelDraft(bm.label || '')
                            }}
                            title={bi('编辑书签备注', 'Edit bookmark note')}
                            className="p-1 rounded opacity-70 group-hover:opacity-100 cursor-pointer"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        )}
                        {onDeletePageBookmark && (
                          <button
                            type="button"
                            data-bookmark-delete={bm.pageNum}
                            onClick={(e) => {
                              e.stopPropagation()
                              onDeletePageBookmark(bm.pageNum)
                            }}
                            title={bi('移除书签', 'Remove bookmark')}
                            className="p-1 rounded opacity-70 group-hover:opacity-100 cursor-pointer"
                            style={{ color: 'var(--accent)' }}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {isEditing ? (
                      <input
                        type="text"
                        autoFocus
                        data-bookmark-label-input={bm.pageNum}
                        value={bookmarkLabelDraft}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setBookmarkLabelDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            const nextLabel = bookmarkLabelDraft.trim()
                            setEditingBookmarkPage(null)
                            void onUpdatePageBookmarkLabel?.(bm.pageNum, nextLabel)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            setEditingBookmarkPage(null)
                          }
                        }}
                        onBlur={() => {
                          const nextLabel = bookmarkLabelDraft.trim()
                          setEditingBookmarkPage(null)
                          if (nextLabel !== (bm.label || '')) {
                            void onUpdatePageBookmarkLabel?.(bm.pageNum, nextLabel)
                          }
                        }}
                        placeholder={bi('输入关键页备注（如：核心架构图）', 'Bookmark note...')}
                        className="w-full px-2 py-1 rounded-md text-xs outline-none"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border-strong)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    ) : (
                      <div
                        className="text-[11.5px] leading-snug break-words"
                        style={{ color: bm.label ? 'var(--text-primary)' : 'var(--text-muted)' }}
                      >
                        {bm.label || bi(`关键页 · 第 ${bm.pageNum} 页`, `Key page ${bm.pageNum}`)}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Search Bar */}
          <div className="p-3 pb-2 shrink-0 flex items-center gap-1.5">
            <div
              className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-1.5 rounded-lg"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={bi('搜索标题、作者、arXiv...', 'Search title, author, arXiv...')}
                className="w-full text-xs bg-transparent outline-none placeholder:opacity-70"
                style={{ color: 'var(--text-primary)' }}
              />
              {query && (
                <button
                  onClick={() => setQuery('')}
                  className="p-0.5 cursor-pointer opacity-60 hover:opacity-100"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          {/* Scrollable Folders + Collapsible Tags + Papers */}
          <div className="flex-1 overflow-y-auto px-3 pb-4 space-y-4">
        <section className="space-y-1">
          <div className="px-1.5 flex items-center justify-between">
            <span
              className="text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              {bi('分类文件夹', 'Folders')}
            </span>
            <div className="flex items-center gap-0.5">
              {onSyncZotero && (
                <button
                  onClick={onSyncZotero}
                  disabled={syncingZotero}
                  title={bi('增量同步 Zotero 文献库', 'Sync Zotero library')}
                  className="p-1 rounded hover:opacity-80 cursor-pointer disabled:opacity-50"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingZotero ? 'animate-spin' : ''}`} />
                </button>
              )}
              <button
                onClick={() => setCreatingFolder((v) => !v)}
                title={bi('新建一级文件夹', 'New top-level folder')}
                className="p-1 rounded hover:opacity-80 cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
              >
                <FolderPlus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {creatingFolder && (
            <div className="flex items-center gap-1 px-1 pb-1">
              <input
                type="text"
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAddFolder()
                  if (e.key === 'Escape') setCreatingFolder(false)
                }}
                placeholder={bi('新文件夹名，回车创建', 'Folder name, press Enter')}
                className="flex-1 px-2 py-1 text-xs rounded-md outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-strong)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          )}

          <CollectionTree
            collections={collections}
            papers={papers}
            activeCollectionId={activeCollectionId}
            compact
            onSelectCollection={onSelectCollection}
            onCreateCollection={onCreateCollection}
            onRenameCollection={onRenameCollection}
            onMoveCollectionParent={onMoveCollectionParent}
            onDeleteCollection={onDeleteCollection}
            onOpenMatrixCollection={
              onOpenMatrix
                ? (cid) => {
                    const subset = papers
                      .filter((p) => paperMatchesCollectionFilter(p, collections, cid))
                      .map((p) => p.id)
                    onOpenMatrix(subset, getCollectionPath(collections, cid), cid)
                  }
                : undefined
            }
            onDropPapersToCollection={onDropPapersToCollection}
          />
        </section>

        {/* Collapsible Tag Filter Pills */}
        {allTags.length > 0 && (
          <section className="space-y-1.5">
            <div className="px-1.5 flex items-center justify-between">
              <button
                onClick={() => setTagsExpanded((v) => !v)}
                className="text-[11px] font-semibold tracking-wider uppercase flex items-center gap-1 cursor-pointer hover:opacity-80"
                style={{ color: selectedTag ? 'var(--accent)' : 'var(--text-muted)' }}
              >
                <Tag className="w-3 h-3" />
                <span>
                  {selectedTag
                    ? `${bi('标签', 'Tag')}: #${selectedTag}`
                    : `${bi('标签筛选', 'Tags')} (${allTags.length})`}
                </span>
              </button>
              {selectedTag && (
                <button
                  onClick={() => setSelectedTag(null)}
                  className="text-[11px] cursor-pointer hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  {bi('清除', 'Clear')}
                </button>
              )}
            </div>
            {(tagsExpanded || selectedTag) && (
              <div className="flex flex-wrap gap-1 px-0.5">
                {allTags.map((tag) => {
                  const active = selectedTag === tag
                  return (
                    <button
                      key={tag}
                      onClick={() => setSelectedTag(active ? null : tag)}
                      className="px-2 py-0.5 rounded-full text-[11px] cursor-pointer transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                        border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                        color: active ? 'var(--accent)' : 'var(--text-secondary)',
                      }}
                    >
                      #{tag}
                    </button>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* Papers List */}
        <section className="space-y-1.5">
          <div className="px-1.5 flex items-center justify-between">
            <span
              className="text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              {bi('文献列表', 'Papers')} ({filteredPapers.length})
            </span>
          </div>

          <div className="space-y-1.5">
            {filteredPapers.map((p) => {
              const active = p.id === activePaperId
              const status = STATUS_DOT[p.readStatus]
              return (
                <div
                  key={p.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/x-paperlens-papers', JSON.stringify([p.id]))
                    e.dataTransfer.effectAllowed = 'copyMove'
                  }}
                  onClick={() => onSelectPaper(p.id)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    setCtxMenu({ paperId: p.id, x: e.clientX, y: e.clientY })
                  }}
                  className="relative p-2.5 rounded-xl cursor-pointer transition-all group"
                  style={{
                    backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                    border: `1px solid ${active ? 'var(--border-strong)' : 'transparent'}`,
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div
                      className="text-[12.5px] leading-[1.42] line-clamp-2 flex items-start gap-1"
                      style={{
                        fontWeight: active ? 600 : 500,
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      {p.isPinned && (
                        <Pin
                          className="w-3 h-3 shrink-0 mt-0.5"
                          style={{ color: 'var(--accent)' }}
                        />
                      )}
                      <span>{p.shortTitle}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 mt-1">
                      {p.isKeyPaper && (
                        <span
                          title={bi('关键论文', 'Key Paper')}
                          style={{ color: 'var(--accent)' }}
                        >
                          <Star className="w-3 h-3" fill="currentColor" />
                        </span>
                      )}
                      {p.isToRead && (
                        <span
                          title={bi('待读论文', 'To Read')}
                          style={{ color: 'var(--accent)' }}
                        >
                          <Clock className="w-3 h-3" />
                        </span>
                      )}
                      {p.deleteLocked && (
                        <span
                          title={bi('已锁定防误删', 'Protected from deletion')}
                          style={{ color: 'var(--status-ok)' }}
                        >
                          <ShieldCheck className="w-3 h-3" />
                        </span>
                      )}
                      <span
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: status.color }}
                        title={statusLabel(p.readStatus)}
                      />
                    </div>
                  </div>

                  <div
                    className="mt-1.5 flex items-center justify-between gap-1.5 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span className="truncate flex items-center gap-1 min-w-0">
                      {p.source === 'zotero' && (
                        <span
                          className="px-1 rounded text-[9.5px] font-mono-code shrink-0"
                          style={{
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent)',
                          }}
                          title={bi('来自 Zotero 联动', 'Synced from Zotero')}
                        >
                          Z
                        </span>
                      )}
                      <span className="truncate">
                        {p.authors[0]?.split(' ').pop() || 'Zotero'} et al. · {p.year}
                      </span>
                    </span>
                  </div>

                  {/* Floating hover strip: Pin + Key Paper + Delete + More */}
                  <div
                    className={`absolute right-1.5 bottom-1.5 z-10 flex items-center gap-0.5 p-0.5 rounded-lg transition-opacity ${
                      ctxMenu?.paperId === p.id
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                    }`}
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border-soft)',
                      boxShadow: 'var(--popover-shadow)',
                    }}
                  >
                    {onTogglePinPaper && (
                      <button
                        type="button"
                        data-sidebar-pin={p.id}
                        onClick={(e) => {
                          e.stopPropagation()
                          onTogglePinPaper(p.id, !p.isPinned)
                        }}
                        className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ color: p.isPinned ? 'var(--accent)' : 'var(--text-muted)' }}
                        title={p.isPinned ? bi('取消置顶', 'Unpin') : bi('置顶论文', 'Pin to top')}
                      >
                        <Pin className="w-3 h-3" />
                      </button>
                    )}
                    {onToggleKeyPaper && (
                      <button
                        type="button"
                        data-sidebar-key-paper={p.id}
                        onClick={(e) => {
                          e.stopPropagation()
                          onToggleKeyPaper(p.id, !p.isKeyPaper)
                        }}
                        className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                        style={{ color: p.isKeyPaper ? 'var(--accent)' : 'var(--text-muted)' }}
                        title={
                          p.isKeyPaper
                            ? bi('取消关键论文', 'Remove key paper')
                            : bi('加入关键论文（自动锁定）', 'Mark key paper (auto-lock)')
                        }
                      >
                        <Star className="w-3 h-3" fill={p.isKeyPaper ? 'currentColor' : 'none'} />
                      </button>
                    )}
                    {onDeletePaper && (
                      <button
                        type="button"
                        data-sidebar-delete={p.id}
                        onClick={(e) => {
                          e.stopPropagation()
                          onDeletePaper(p.id)
                        }}
                        className={`w-6 h-6 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)] ${
                          p.deleteLocked ? 'opacity-45' : ''
                        }`}
                        style={{
                          color: p.deleteLocked ? 'var(--text-muted)' : 'var(--accent)',
                        }}
                        title={
                          p.deleteLocked
                            ? bi('已锁定防误删，请先解锁', 'Locked against deletion')
                            : bi('移入回收站', 'Move to Trash')
                        }
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      data-sidebar-menu-btn={p.id}
                      onClick={(e) => {
                        e.stopPropagation()
                        const r = e.currentTarget.getBoundingClientRect()
                        setCtxMenu({ paperId: p.id, x: r.left, y: r.bottom + 4 })
                      }}
                      className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-muted)' }}
                      title={bi('更多操作', 'More actions')}
                    >
                      <MoreHorizontal className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              )
            })}

            {filteredPapers.length === 0 && (
              <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                {bi('暂无匹配文献', 'No matching papers')}
              </div>
            )}
          </div>
        </section>
      </div>
        </>
      )}
      <PaperContextMenu
        paper={ctxPaper}
        anchor={ctxMenu ? { x: ctxMenu.x, y: ctxMenu.y } : null}
        collections={collections}
        onClose={() => setCtxMenu(null)}
        onOpenPaper={(pid) => onSelectPaper(pid)}
        onToggleKeyPaper={(p) => onToggleKeyPaper?.(p.id, !p.isKeyPaper)}
        onToggleToRead={(p) => onToggleToRead?.(p.id, !p.isToRead)}
        onToggleDeleteLock={(p) => onToggleDeleteLock?.(p.id, !p.deleteLocked)}
        onTogglePaperCollection={onTogglePaperCollection}
        onTogglePin={(p) => onTogglePinPaper?.(p.id, !p.isPinned)}
        onCopyBibtex={onCopyBibtex}
        onDeletePaper={(pid) => onDeletePaper?.(pid)}
      />
    </aside>
  )
}
