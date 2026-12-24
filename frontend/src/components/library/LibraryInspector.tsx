import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Clock,
  Lock,
  LockOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ShieldCheck,
  Star,
  Trash2,
  Wand2,
  X,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import type { Collection, Paper, ReadStatus } from '../../types'
import { formatBibtex } from '../../utils/bibtex'
import { getCollectionPath, getPaperCollectionIds } from '../../utils/collections'
import { downloadTextFile } from '../../utils/termMatcher'
import { BibtexBlock } from '../BibtexBlock'
import { CollectionPicker } from '../CollectionPicker'
import { ResizeHandle } from '../ResizeHandle'

const STATUS_OPTIONS: { value: ReadStatus; label: string; color: string }[] = [
  { value: 'unread', label: '未读', color: 'var(--text-muted)' },
  { value: 'reading', label: '在读', color: 'var(--accent)' },
  { value: 'done', label: '已读', color: 'var(--status-ok)' },
]

interface LibraryInspectorProps {
  inspectedPaper: Paper
  activeCollectionId: string
  isTrashView: boolean
  rightOpen: boolean
  setRightOpen: (open: boolean) => void
  rightWidth: number
  setRightWidth: React.Dispatch<React.SetStateAction<number>>
  collections: Collection[]
  allTags: string[]
  onCreateCollection: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onOpenPaperInReader: (paperId: string) => void
  onDeletePaper: (paperId: string, permanent?: boolean) => void
  onUpdatePaperStatus: (paperId: string, status: ReadStatus) => void
  onUpdatePaperCollections: (
    paperId: string,
    collectionIds: string[],
    opts?: { lockZotero?: boolean },
  ) => void
  onUpdatePaperMeta: (paperId: string, patch: Partial<Paper>) => Promise<void> | void
  onEnrichPaper: (paperId: string) => Promise<void> | void
  onCopyBibtex: (paper: Paper) => void
  onToast: (msg: string) => void
}

export function LibraryInspector({
  inspectedPaper,
  activeCollectionId,
  isTrashView,
  rightOpen,
  setRightOpen,
  rightWidth,
  setRightWidth,
  collections,
  allTags,
  onCreateCollection,
  onOpenPaperInReader,
  onDeletePaper,
  onUpdatePaperStatus,
  onUpdatePaperCollections,
  onUpdatePaperMeta,
  onEnrichPaper,
  onCopyBibtex,
  onToast,
}: LibraryInspectorProps) {
  const { bi, statusLabel } = useI18n()
  const [inspectorColPickerOpen, setInspectorColPickerOpen] = useState(false)
  const [newTagText, setNewTagText] = useState('')
  const [editingMeta, setEditingMeta] = useState(false)
  const [enrichingId, setEnrichingId] = useState<string | null>(null)
  const [bibtexWrap, setBibtexWrap] = useState(true)
  const [bibtexViewMode, setBibtexViewMode] = useState<'card' | 'source'>('card')
  const [copiedBibId, setCopiedBibId] = useState<string | null>(null)
  const [metaDraft, setMetaDraft] = useState<{
    title: string
    shortTitle: string
    authors: string
    year: string
    venue: string
    doi: string
    arxivId: string
    bibtex: string
  } | null>(null)
  const colPickerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const closeMenus = (e: MouseEvent) => {
      if (colPickerRef.current && !colPickerRef.current.contains(e.target as Node)) {
        setInspectorColPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', closeMenus)
    return () => document.removeEventListener('mousedown', closeMenus)
  }, [])

  // Reset editing state when switching folders or inspected paper
  useEffect(() => {
    setEditingMeta(false)
    setMetaDraft(null)
    setInspectorColPickerOpen(false)
  }, [inspectedPaper.id, activeCollectionId])

  const handleStartEditMeta = (p: Paper) => {
    setMetaDraft({
      title: p.title,
      shortTitle: p.shortTitle,
      authors: p.authors.join(', '),
      year: String(p.year),
      venue: p.venue,
      doi: p.doi ?? '',
      arxivId: p.arxivId ?? '',
      bibtex: formatBibtex(p.bibtex, { arxivId: p.arxivId }),
    })
    setEditingMeta(true)
  }

  const handleSaveMeta = async () => {
    if (!metaDraft) return
    const parsedYear = parseInt(metaDraft.year, 10)
    await onUpdatePaperMeta(inspectedPaper.id, {
      title: metaDraft.title.trim() || inspectedPaper.title,
      shortTitle: metaDraft.shortTitle.trim() || metaDraft.title.trim() || inspectedPaper.shortTitle,
      authors: metaDraft.authors
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      year: Number.isFinite(parsedYear) ? parsedYear : inspectedPaper.year,
      venue: metaDraft.venue.trim(),
      doi: metaDraft.doi.trim(),
      arxivId: metaDraft.arxivId.trim(),
      bibtex: metaDraft.bibtex,
    })
    setEditingMeta(false)
    setMetaDraft(null)
  }

  const handleAddInspectorTag = () => {
    const tag = newTagText.trim().replace(/^#/, '')
    if (!tag) return
    if (!inspectedPaper.tags.includes(tag)) {
      void onUpdatePaperMeta(inspectedPaper.id, { tags: [...inspectedPaper.tags, tag] })
    }
    setNewTagText('')
  }

  if (!rightOpen) {
    return (
      <button
        onClick={() => setRightOpen(true)}
        title="展开文献详情栏"
        className="absolute right-3 top-3 z-20 w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          color: 'var(--text-secondary)',
          boxShadow: 'var(--popover-shadow)',
        }}
      >
        <PanelRightOpen className="w-4 h-4" />
      </button>
    )
  }

  return (
    <>
      <ResizeHandle
        side="right"
        onResize={(d) => setRightWidth((w) => Math.min(520, Math.max(260, w + d)))}
        onReset={() => setRightWidth(332)}
      />
      <aside
        className="flex shrink-0 flex-col p-4 gap-3.5 overflow-y-auto"
        style={{
          width: `${rightWidth}px`,
          backgroundColor: 'var(--bg-surface)',
          borderLeft: '1px solid var(--border)',
        }}
      >
        <div
          data-library-inspector-header="true"
          className="flex flex-wrap items-center gap-1.5"
        >
          <span
            className={`text-xs font-semibold uppercase tracking-wider shrink-0 ${
              rightWidth < 290 ? '' : 'mr-auto'
            }`}
            style={{ color: 'var(--text-muted)' }}
          >
            {bi('文献详情', 'Details')}
          </span>
          {!isTrashView && (
            <>
              <button
                type="button"
                data-inspector-key-paper="true"
                onClick={() =>
                  void onUpdatePaperMeta(inspectedPaper.id, {
                    isKeyPaper: !inspectedPaper.isKeyPaper,
                  })
                }
                className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                style={{
                  color: inspectedPaper.isKeyPaper ? 'var(--accent)' : 'var(--text-muted)',
                }}
                title={
                  inspectedPaper.isKeyPaper
                    ? bi('取消关键论文书签', 'Remove key paper bookmark')
                    : bi('标记为关键论文书签', 'Mark as key paper')
                }
              >
                <Star
                  className="w-3.5 h-3.5"
                  fill={inspectedPaper.isKeyPaper ? 'currentColor' : 'none'}
                />
              </button>
              <button
                type="button"
                data-inspector-toread="true"
                onClick={() =>
                  void onUpdatePaperMeta(inspectedPaper.id, {
                    isToRead: !inspectedPaper.isToRead,
                  })
                }
                className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                style={{
                  color: inspectedPaper.isToRead ? 'var(--accent)' : 'var(--text-muted)',
                }}
                title={
                  inspectedPaper.isToRead
                    ? bi('移出「待读论文」文件夹', 'Remove from To-Read folder')
                    : bi('加入「待读论文」专属文件夹', 'Add to To-Read folder')
                }
              >
                <Clock className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                data-inspector-pin="true"
                onClick={() =>
                  void onUpdatePaperMeta(inspectedPaper.id, {
                    isPinned: !inspectedPaper.isPinned,
                  })
                }
                className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                style={{ color: inspectedPaper.isPinned ? 'var(--accent)' : 'var(--text-muted)' }}
                title={
                  inspectedPaper.isPinned
                    ? bi('取消置顶', 'Unpin paper')
                    : bi('置顶论文', 'Pin paper to top')
                }
              >
                {inspectedPaper.isPinned ? (
                  <PinOff className="w-3.5 h-3.5" />
                ) : (
                  <Pin className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                data-inspector-lock="true"
                onClick={() =>
                  void onUpdatePaperMeta(inspectedPaper.id, {
                    deleteLocked: !inspectedPaper.deleteLocked,
                  })
                }
                className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                style={{
                  color: inspectedPaper.deleteLocked ? 'var(--status-ok)' : 'var(--text-muted)',
                }}
                title={
                  inspectedPaper.deleteLocked
                    ? bi('已锁定防误删（点击解锁）', 'Locked against deletion (click to unlock)')
                    : bi('锁定防误删', 'Lock against deletion')
                }
              >
                {inspectedPaper.deleteLocked ? (
                  <Lock className="w-3.5 h-3.5" />
                ) : (
                  <LockOpen className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                data-inspector-delete="true"
                onClick={() => onDeletePaper(inspectedPaper.id, false)}
                className={`p-1 rounded cursor-pointer hover:opacity-80 shrink-0 ${
                  inspectedPaper.deleteLocked ? 'opacity-45' : ''
                }`}
                style={{
                  color: inspectedPaper.deleteLocked ? 'var(--text-muted)' : 'var(--accent)',
                }}
                title={
                  inspectedPaper.deleteLocked
                    ? bi('已锁定防误删，请先解锁', 'Locked against deletion')
                    : bi('移入回收站', 'Move to Trash')
                }
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => {
                  if (editingMeta) setEditingMeta(false)
                  else handleStartEditMeta(inspectedPaper)
                }}
                className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                style={{ color: editingMeta ? 'var(--accent)' : 'var(--text-muted)' }}
                title={bi('编辑文献元信息', 'Edit metadata')}
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => onOpenPaperInReader(inspectedPaper.id)}
                className="text-xs font-medium flex items-center gap-0.5 cursor-pointer hover:underline shrink-0"
                style={{ color: 'var(--accent)' }}
              >
                <span>{rightWidth < 295 ? bi('阅读', 'Open') : bi('打开阅读', 'Open Reader')}</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </>
          )}
          <button
            onClick={() => setRightOpen(false)}
            className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title={bi('收起详情栏', 'Collapse inspector')}
          >
            <PanelRightClose className="w-3.5 h-3.5" />
          </button>
        </div>

        {editingMeta && metaDraft ? (
          <div className="space-y-2 text-xs">
            <label className="block space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>论文标题</span>
              <input
                value={metaDraft.title}
                onChange={(e) => setMetaDraft({ ...metaDraft, title: e.target.value })}
                className="w-full px-2.5 py-1.5 rounded-lg outline-none"
                style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
              />
            </label>
            <label className="block space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>简称（用于侧栏列表）</span>
              <input
                value={metaDraft.shortTitle}
                onChange={(e) => setMetaDraft({ ...metaDraft, shortTitle: e.target.value })}
                className="w-full px-2.5 py-1.5 rounded-lg outline-none"
                style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
              />
            </label>
            <label className="block space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>作者（逗号分隔）</span>
              <input
                value={metaDraft.authors}
                onChange={(e) => setMetaDraft({ ...metaDraft, authors: e.target.value })}
                className="w-full px-2.5 py-1.5 rounded-lg outline-none"
                style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span style={{ color: 'var(--text-muted)' }}>年份</span>
                <input
                  value={metaDraft.year}
                  onChange={(e) => setMetaDraft({ ...metaDraft, year: e.target.value })}
                  className="w-full px-2 py-1.5 rounded-lg font-mono-code outline-none"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                />
              </label>
              <label className="space-y-1">
                <span style={{ color: 'var(--text-muted)' }}>会议 / 期刊</span>
                <input
                  value={metaDraft.venue}
                  onChange={(e) => setMetaDraft({ ...metaDraft, venue: e.target.value })}
                  className="w-full px-2 py-1.5 rounded-lg outline-none"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span style={{ color: 'var(--text-muted)' }}>arXiv ID</span>
                <input
                  value={metaDraft.arxivId}
                  onChange={(e) => setMetaDraft({ ...metaDraft, arxivId: e.target.value })}
                  className="w-full px-2 py-1.5 rounded-lg font-mono-code outline-none"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                />
              </label>
              <label className="space-y-1">
                <span style={{ color: 'var(--text-muted)' }}>DOI</span>
                <input
                  value={metaDraft.doi}
                  onChange={(e) => setMetaDraft({ ...metaDraft, doi: e.target.value })}
                  className="w-full px-2 py-1.5 rounded-lg font-mono-code outline-none"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span style={{ color: 'var(--text-muted)' }}>BibTeX</span>
              <textarea
                rows={4}
                value={metaDraft.bibtex}
                onChange={(e) => setMetaDraft({ ...metaDraft, bibtex: e.target.value })}
                className="w-full px-2.5 py-1.5 rounded-lg font-mono-code text-[11px] outline-none"
                style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
              />
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={() => setEditingMeta(false)}
                className="px-3 py-1 rounded-lg cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
              >
                取消
              </button>
              <button
                onClick={() => void handleSaveMeta()}
                className="px-3 py-1 rounded-lg text-white font-medium cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                保存修改
              </button>
            </div>
          </div>
        ) : (
          <>
            <h2 className="font-editorial text-[15px] font-semibold leading-snug m-0">
              {inspectedPaper.title}
            </h2>

            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span style={{ color: 'var(--text-muted)' }}>{bi('阅读状态', 'Read Status')}</span>
                <select
                  value={inspectedPaper.readStatus}
                  onChange={(e) =>
                    onUpdatePaperStatus(inspectedPaper.id, e.target.value as ReadStatus)
                  }
                  className="px-2 py-1 rounded-md outline-none cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {STATUS_OPTIONS.map((s) => (
                    <option key={s.value} value={s.value}>
                      {statusLabel(s.value)}
                    </option>
                  ))}
                </select>
              </div>

              {/* Multi-collection Folder Chips */}
              <div className="space-y-1.5 relative" ref={colPickerRef}>
                <div className="flex items-center justify-between">
                  <span style={{ color: 'var(--text-muted)' }}>
                    {bi('所属文件夹（支持多分类）', 'Folders (Multi-Assign)')}
                  </span>
                  <button
                    onClick={() => setInspectorColPickerOpen((v) => !v)}
                    className="text-[11px] flex items-center gap-0.5 cursor-pointer hover:underline"
                    style={{ color: 'var(--accent)' }}
                  >
                    <Plus className="w-3 h-3" />
                    <span>{bi('增减目录', 'Assign')}</span>
                  </button>
                </div>

                <div className="flex flex-wrap gap-1">
                  {getPaperCollectionIds(inspectedPaper).map((cid) => {
                    const path = getCollectionPath(collections, cid)
                    const leaf = path.split(' / ').pop() ?? path
                    return (
                      <span
                        key={cid}
                        title={path}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px]"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span className="truncate max-w-[170px]">{leaf}</span>
                        <button
                          onClick={() => {
                            const next = getPaperCollectionIds(inspectedPaper).filter(
                              (id) => id !== cid,
                            )
                            onUpdatePaperCollections(inspectedPaper.id, next)
                          }}
                          className="opacity-60 hover:opacity-100 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    )
                  })}
                  {getPaperCollectionIds(inspectedPaper).length === 0 && (
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {bi('待整理（未归入文件夹）', 'Inbox (unassigned)')}
                    </span>
                  )}
                </div>

                {inspectorColPickerOpen && (
                  <div className="absolute right-0 top-6 z-40">
                    <CollectionPicker
                      collections={collections}
                      selectedIds={getPaperCollectionIds(inspectedPaper)}
                      mode="multi"
                      onChange={(nextIds) =>
                        onUpdatePaperCollections(inspectedPaper.id, nextIds)
                      }
                      onCreateCollection={onCreateCollection}
                      onClose={() => setInspectorColPickerOpen(false)}
                    />
                  </div>
                )}
              </div>

              {/* Anti-accidental deletion lock toggle (all papers) */}
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}>
                  {bi('防误删保护', 'Deletion Lock')}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void onUpdatePaperMeta(inspectedPaper.id, {
                      deleteLocked: !inspectedPaper.deleteLocked,
                    })
                  }
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: `1px solid ${inspectedPaper.deleteLocked ? 'var(--status-ok)' : 'var(--border)'}`,
                    color: inspectedPaper.deleteLocked
                      ? 'var(--status-ok)'
                      : 'var(--text-muted)',
                  }}
                >
                  {inspectedPaper.deleteLocked ? (
                    <>
                      <ShieldCheck className="w-3 h-3" />
                      <span>{bi('已锁定（禁止删除）', 'Locked')}</span>
                    </>
                  ) : (
                    <>
                      <LockOpen className="w-3 h-3" />
                      <span>{bi('未锁定（可删除）', 'Unlocked')}</span>
                    </>
                  )}
                </button>
              </div>

              {/* Zotero lock indicator & quick toggle */}
              {inspectedPaper.source === 'zotero' && (
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--text-muted)' }}>
                    {bi('Zotero 目录策略', 'Zotero Sync Lock')}
                  </span>
                  <button
                    onClick={() =>
                      void onUpdatePaperMeta(inspectedPaper.id, {
                        collectionLocked: !inspectedPaper.collectionLocked,
                      })
                    }
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: inspectedPaper.collectionLocked
                        ? 'var(--text-primary)'
                        : 'var(--text-muted)',
                    }}
                    title={bi(
                      '本地调整分类后自动锁定，避免再次同步 Zotero 时被覆盖',
                      'Locks local folder assignments so future Zotero syncs will not overwrite them',
                    )}
                  >
                    {inspectedPaper.collectionLocked ? (
                      <>
                        <Lock className="w-3 h-3" />
                        <span>{bi('已锁定本地分类', 'Local Locked')}</span>
                      </>
                    ) : (
                      <>
                        <LockOpen className="w-3 h-3" />
                        <span>{bi('跟随 Zotero 同步', 'Follow Zotero')}</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              {/* Inline Tags Editor */}
              <div className="space-y-1.5">
                <span style={{ color: 'var(--text-muted)' }}>{bi('标签', 'Tags')}</span>
                <div className="flex flex-wrap gap-1">
                  {inspectedPaper.tags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border-soft)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span>#{tag}</span>
                      <button
                        onClick={() =>
                          void onUpdatePaperMeta(inspectedPaper.id, {
                            tags: inspectedPaper.tags.filter((t) => t !== tag),
                          })
                        }
                        className="opacity-55 hover:opacity-100 cursor-pointer"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  ))}
                  <input
                    type="text"
                    list="pl-tag-suggestions"
                    value={newTagText}
                    onChange={(e) => setNewTagText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleAddInspectorTag()
                    }}
                    placeholder="+ 添加标签"
                    className="w-20 px-1.5 py-0.5 rounded-full text-[11px] bg-transparent outline-none"
                    style={{
                      border: '1px dashed var(--border-strong)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <datalist id="pl-tag-suggestions">
                    {allTags.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </div>
              </div>

              <div className="flex items-center justify-between">
                <span style={{ color: 'var(--text-muted)' }}>阅读进度</span>
                <span className="font-mono-code">
                  第 {inspectedPaper.lastReadPage} / {inspectedPaper.pageCount} 页
                </span>
              </div>
            </div>

            {/* One-line Chinese summary preview */}
            <div
              className="p-3 rounded-xl space-y-1"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border-soft)',
              }}
            >
              <div className="text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
                中文一句话导读
              </div>
              <p
                className="font-editorial text-xs leading-relaxed m-0"
                style={{ color: 'var(--text-secondary)' }}
              >
                {inspectedPaper.summary.oneLiner}
              </p>
            </div>

            {/* BibTeX & Enrich Block */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium">{bi('引用与元数据', 'Citation & Metadata')}</span>
                <div className="flex flex-wrap items-center gap-2">
                  {!isTrashView && (
                    <button
                      onClick={() => {
                        setEnrichingId(inspectedPaper.id)
                        void Promise.resolve(onEnrichPaper(inspectedPaper.id)).finally(() =>
                          setEnrichingId(null),
                        )
                      }}
                      disabled={enrichingId === inspectedPaper.id}
                      className="text-[11px] flex items-center gap-0.5 cursor-pointer hover:underline disabled:opacity-50"
                      style={{ color: 'var(--text-secondary)' }}
                      title="从 PDF 首页/文件名识别 arXiv ID 或 DOI 并联网补全作者、年份、会议和 BibTeX"
                    >
                      <Wand2 className="w-3 h-3" />
                      <span>{enrichingId === inspectedPaper.id ? '补全中…' : '自动补全'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    data-bibtex-source-toggle="true"
                    onClick={() =>
                      setBibtexViewMode((v) => (v === 'card' ? 'source' : 'card'))
                    }
                    className="text-[11px] cursor-pointer hover:underline"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {bibtexViewMode === 'card'
                      ? bi('查看源码', 'Source')
                      : bi('字段卡片', 'Card')}
                  </button>
                  {bibtexViewMode === 'source' && (
                    <button
                      type="button"
                      data-bibtex-wrap-toggle="true"
                      onClick={() => setBibtexWrap((v) => !v)}
                      className="text-[11px] cursor-pointer hover:underline"
                      style={{ color: 'var(--text-muted)' }}
                      title={
                        bibtexWrap
                          ? bi('切换为不折行横向滚动视图', 'Switch to single-line horizontal scroll')
                          : bi('切换为自动折行视图', 'Switch to wrapped view')
                      }
                    >
                      {bibtexWrap ? bi('单行滚动', 'No wrap') : bi('自动折行', 'Wrap')}
                    </button>
                  )}
                  <button
                    type="button"
                    data-bibtex-copy-btn="true"
                    onClick={() => {
                      onCopyBibtex(inspectedPaper)
                      setCopiedBibId(inspectedPaper.id)
                      window.setTimeout(() => {
                        setCopiedBibId((curr) => (curr === inspectedPaper.id ? null : curr))
                      }, 1600)
                    }}
                    className="text-[11px] cursor-pointer hover:underline"
                    style={{ color: 'var(--accent)' }}
                  >
                    {copiedBibId === inspectedPaper.id
                      ? bi('已复制', 'Copied')
                      : bi('复制 BibTeX', 'Copy BibTeX')}
                  </button>
                  <button
                    type="button"
                    data-bibtex-export-btn="true"
                    onClick={() => {
                      const formatted = formatBibtex(inspectedPaper.bibtex, {
                        arxivId: inspectedPaper.arxivId,
                      })
                      const fname = `${(inspectedPaper.arxivId || inspectedPaper.id).replace(/[^a-zA-Z0-9._-]+/g, '_')}.bib`
                      downloadTextFile(fname, formatted)
                      onToast(bi(`已导出 ${fname}`, `Exported ${fname}`))
                    }}
                    className="text-[11px] cursor-pointer hover:underline"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {bi('导出 .bib', 'Export .bib')}
                  </button>
                </div>
              </div>
              <BibtexBlock
                raw={inspectedPaper.bibtex}
                arxivId={inspectedPaper.arxivId}
                wrap={bibtexWrap}
                viewMode={bibtexViewMode}
              />
            </div>
          </>
        )}
      </aside>
    </>
  )
}
