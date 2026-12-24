import { useState } from 'react'
import {
  FolderPlus,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Settings2,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import type {
  Collection,
  Paper,
  SavedFilter,
  ZoteroConfig,
  ZoteroProbeResult,
} from '../../types'
import { getCollectionPath, paperMatchesCollectionFilter } from '../../utils/collections'
import { CollectionTree } from '../CollectionTree'
import { ResizeHandle } from '../ResizeHandle'

interface LibrarySidebarProps {
  leftOpen: boolean
  setLeftOpen: (open: boolean) => void
  leftWidth: number
  setLeftWidth: React.Dispatch<React.SetStateAction<number>>
  collections: Collection[]
  papers: Paper[]
  trashCount: number
  savedFilters: SavedFilter[]
  activeCollectionId: string
  activeSavedFilterId: string | null
  renamingColId: string | null
  onClearRenamingCol: () => void
  onSelectCollection: (id: string) => void
  onSelectSavedFilter: (sf: SavedFilter) => void
  onDeleteSavedFilter: (id: string) => void
  onCreateCollection: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onRenameCollection: (colId: string, name: string) => void
  onMoveCollectionParent: (colId: string, newParentId: string | null) => void
  onDeleteCollection: (colId: string) => void
  onOpenSmartOrganize: (paperIds: string[], label: string) => void
  onOpenMatrix?: (paperIds: string[], label: string, collectionId?: string | null) => void
  onDropPapersToCollection: (paperIds: string[], targetColId: string, appendMode: boolean) => void
  zoteroProbe?: ZoteroProbeResult | null
  zoteroConfig?: ZoteroConfig | null
  syncingZotero: boolean
  onSyncZotero: () => void
  onOpenZoteroSettings: () => void
}

export function LibrarySidebar({
  leftOpen,
  setLeftOpen,
  leftWidth,
  setLeftWidth,
  collections,
  papers,
  trashCount,
  savedFilters,
  activeCollectionId,
  activeSavedFilterId,
  renamingColId,
  onClearRenamingCol,
  onSelectCollection,
  onSelectSavedFilter,
  onDeleteSavedFilter,
  onCreateCollection,
  onRenameCollection,
  onMoveCollectionParent,
  onDeleteCollection,
  onOpenSmartOrganize,
  onOpenMatrix,
  onDropPapersToCollection,
  zoteroProbe,
  zoteroConfig,
  syncingZotero,
  onSyncZotero,
  onOpenZoteroSettings,
}: LibrarySidebarProps) {
  const { bi } = useI18n()
  const [addingCol, setAddingCol] = useState(false)
  const [newColName, setNewColName] = useState('')

  if (!leftOpen) {
    return (
      <button
        onClick={() => setLeftOpen(true)}
        title={bi('展开文献目录栏', 'Expand folders')}
        className="absolute left-3 top-3 z-20 w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          color: 'var(--text-secondary)',
          boxShadow: 'var(--popover-shadow)',
        }}
      >
        <PanelLeftOpen className="w-4 h-4" />
      </button>
    )
  }

  return (
    <>
      <aside
        className="shrink-0 p-3.5 flex flex-col justify-between overflow-y-auto"
        style={{
          width: `${leftWidth}px`,
          backgroundColor: 'var(--bg-sidebar)',
          borderRight: '1px solid var(--border)',
        }}
      >
        <div className="space-y-3">
          <div className="px-1.5 flex items-center justify-between">
            <span
              className="text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--text-muted)' }}
            >
              我的文献目录
            </span>
            <div className="flex items-center gap-0.5">
              <button
                onClick={() => setAddingCol((v) => !v)}
                className="p-1 rounded cursor-pointer hover:opacity-80"
                style={{ color: 'var(--text-muted)' }}
                title="新建一级文件夹"
              >
                <FolderPlus className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setLeftOpen(false)}
                className="p-1 rounded cursor-pointer hover:opacity-80"
                style={{ color: 'var(--text-muted)' }}
                title={bi('收起目录栏', 'Collapse folders')}
              >
                <PanelLeftClose className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {addingCol && (
            <div className="px-1 pb-1">
              <input
                autoFocus
                type="text"
                value={newColName}
                onChange={(e) => setNewColName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newColName.trim()) {
                    void onCreateCollection(newColName.trim(), null)
                    setNewColName('')
                    setAddingCol(false)
                  }
                  if (e.key === 'Escape') setAddingCol(false)
                }}
                placeholder={bi('输入文件夹名回车...', 'Folder name, press Enter...')}
                className="w-full px-2.5 py-1.5 rounded-lg text-xs outline-none"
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
            trashCount={trashCount}
            savedFilters={savedFilters}
            activeCollectionId={activeCollectionId}
            activeSavedFilterId={activeSavedFilterId}
            renamingColId={renamingColId}
            onClearRenamingCol={onClearRenamingCol}
            onSelectCollection={onSelectCollection}
            onSelectSavedFilter={onSelectSavedFilter}
            onDeleteSavedFilter={onDeleteSavedFilter}
            onCreateCollection={onCreateCollection}
            onRenameCollection={onRenameCollection}
            onMoveCollectionParent={onMoveCollectionParent}
            onDeleteCollection={onDeleteCollection}
            onSmartOrganizeCollection={(cid) => {
              const subset = papers
                .filter((p) => paperMatchesCollectionFilter(p, collections, cid))
                .map((p) => p.id)
              onOpenSmartOrganize(subset, getCollectionPath(collections, cid))
            }}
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
        </div>

        {/* Hybrid Zotero Bridge Card */}
        <div
          className="mt-5 p-3 rounded-xl space-y-2"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border)',
          }}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-xs font-semibold">{bi('Zotero 混合联动', 'Zotero Bridge')}</span>
            <span
              className="px-1.5 py-0.5 rounded-full text-[10px] font-medium"
              style={{
                backgroundColor:
                  zoteroProbe?.sqliteFound ||
                  zoteroProbe?.localApiOnline ||
                  zoteroProbe?.webApiOnline
                    ? 'var(--badge-l1-bg)'
                    : 'var(--bg-canvas)',
                color:
                  zoteroProbe?.sqliteFound ||
                  zoteroProbe?.localApiOnline ||
                  zoteroProbe?.webApiOnline
                    ? 'var(--badge-l1-fg)'
                    : 'var(--text-muted)',
              }}
            >
              {zoteroProbe?.sqliteFound
                ? bi('本地库就绪', 'SQLite Ready')
                : zoteroProbe?.localApiOnline
                  ? bi('本地端口在线', 'Local API')
                  : zoteroProbe?.webApiOnline
                    ? bi('云端就绪', 'Cloud Ready')
                    : bi('待配置/建库', 'Not Set')}
            </span>
          </div>
          <p className="text-[11px] leading-relaxed m-0" style={{ color: 'var(--text-muted)' }}>
            {zoteroConfig?.lastSyncSummary
              ? `${bi('上次：', 'Last: ')}${zoteroConfig.lastSyncSummary}`
              : zoteroProbe?.hint ??
                bi(
                  '只读快照同步本地目录与 PDF（不锁库，本地整理防覆盖）。',
                  'Read-only snapshot sync (never locks Zotero or alters original PDFs).',
                )}
          </p>
          <div className="flex items-center gap-1.5">
            <button
              onClick={onSyncZotero}
              disabled={syncingZotero}
              className="flex-1 py-1.5 rounded-lg text-xs font-medium text-white flex items-center justify-center gap-1 cursor-pointer disabled:opacity-60"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              <RefreshCw className={`w-3 h-3 ${syncingZotero ? 'animate-spin' : ''}`} />
              <span>{syncingZotero ? bi('同步中', 'Syncing') : bi('立即同步', 'Sync Now')}</span>
            </button>
            <button
              onClick={onOpenZoteroSettings}
              title={bi('配置 Zotero 数据目录与 Web API Key', 'Configure Zotero directory & Web API key')}
              className="px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              <Settings2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </aside>
      <ResizeHandle
        side="left"
        onResize={(d) => setLeftWidth((w) => Math.min(400, Math.max(200, w + d)))}
        onReset={() => setLeftWidth(264)}
      />
    </>
  )
}
