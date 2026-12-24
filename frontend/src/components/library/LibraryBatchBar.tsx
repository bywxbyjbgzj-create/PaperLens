import { useEffect, useState } from 'react'
import { Clock, Pin, ShieldCheck, Sparkles, Star, Table2 } from 'lucide-react'
import { useI18n } from '../../i18n'
import type { Collection, Paper, ReadStatus } from '../../types'
import { CollectionPicker } from '../CollectionPicker'

export interface BatchActionPayload {
  paperIds: string[]
  action:
    | 'move'
    | 'add_collections'
    | 'remove_collection'
    | 'add_tags'
    | 'set_status'
    | 'pin'
    | 'unpin'
    | 'lock_delete'
    | 'unlock_delete'
    | 'mark_key'
    | 'unmark_key'
    | 'mark_to_read'
    | 'unmark_to_read'
    | 'soft_delete'
    | 'restore'
    | 'hard_delete'
  collectionIds?: string[]
  sourceCollectionId?: string
  tags?: string[]
  readStatus?: ReadStatus
}

interface LibraryBatchBarProps {
  selectedArray: string[]
  selectedCount: number
  isTrashView: boolean
  activeCollectionId: string
  collections: Collection[]
  papers: Paper[]
  onBatchAction: (payload: BatchActionPayload) => Promise<void> | void
  onCreateCollection: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onOpenMatrix?: (paperIds: string[], label: string, collectionId?: string | null) => void
  onOpenSmartOrganize: (paperIds: string[], label: string) => void
  onExportAllBib: () => void
  onClearSelection: () => void
}

export function LibraryBatchBar({
  selectedArray,
  selectedCount,
  isTrashView,
  activeCollectionId,
  collections,
  papers,
  onBatchAction,
  onCreateCollection,
  onOpenMatrix,
  onOpenSmartOrganize,
  onExportAllBib,
  onClearSelection,
}: LibraryBatchBarProps) {
  const { bi } = useI18n()
  const [batchPopover, setBatchPopover] = useState<'move' | 'add' | 'tag' | null>(null)
  const [batchTagInput, setBatchTagInput] = useState('')

  useEffect(() => {
    setBatchPopover(null)
  }, [activeCollectionId])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const target = e.target as HTMLElement | null
        const inInput = Boolean(
          target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.tagName === 'SELECT' ||
              target.isContentEditable),
        )
        if (inInput || e.isComposing) return
        setBatchPopover(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  if (selectedCount === 0) return null

  return (
    <div
      className="animate-bubble sticky bottom-2 self-center z-30 px-3 py-2 rounded-2xl flex flex-wrap items-center gap-1.5 text-xs relative"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-strong)',
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      <span className="font-semibold px-1.5">已选 {selectedCount} 篇</span>

      {isTrashView ? (
        <>
          <button
            onClick={() => {
              void onBatchAction({ paperIds: selectedArray, action: 'restore' })
              onClearSelection()
            }}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
          >
            全部恢复
          </button>
          <button
            onClick={() => {
              void onBatchAction({ paperIds: selectedArray, action: 'hard_delete' })
              onClearSelection()
            }}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{
              color: 'var(--accent)',
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
            }}
          >
            彻底删除
          </button>
        </>
      ) : (
        <>
          <div className="relative">
            <button
              onClick={() => setBatchPopover((v) => (v === 'move' ? null : 'move'))}
              className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
              style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
            >
              移动到
            </button>
            {batchPopover === 'move' && (
              <div className="absolute bottom-10 left-0 z-50">
                <CollectionPicker
                  collections={collections}
                  selectedIds={[]}
                  mode="single"
                  onChange={(cids) => {
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: 'move',
                      collectionIds: cids,
                      sourceCollectionId: activeCollectionId,
                    })
                    setBatchPopover(null)
                    onClearSelection()
                  }}
                  onCreateCollection={onCreateCollection}
                  onClose={() => setBatchPopover(null)}
                />
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setBatchPopover((v) => (v === 'add' ? null : 'add'))}
              className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
              style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
            >
              + 追加目录
            </button>
            {batchPopover === 'add' && (
              <div className="absolute bottom-10 left-0 z-50">
                <CollectionPicker
                  collections={collections}
                  selectedIds={[]}
                  mode="single"
                  onChange={(cids) => {
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: 'add_collections',
                      collectionIds: cids,
                    })
                    setBatchPopover(null)
                    onClearSelection()
                  }}
                  onCreateCollection={onCreateCollection}
                  onClose={() => setBatchPopover(null)}
                />
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setBatchPopover((v) => (v === 'tag' ? null : 'tag'))}
              className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
              style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
            >
              加标签
            </button>
            {batchPopover === 'tag' && (
              <div
                className="absolute bottom-10 left-0 z-50 p-2 rounded-xl flex items-center gap-1.5"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  boxShadow: 'var(--popover-shadow)',
                }}
              >
                <input
                  type="text"
                  autoFocus
                  value={batchTagInput}
                  onChange={(e) => setBatchTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && batchTagInput.trim()) {
                      void onBatchAction({
                        paperIds: selectedArray,
                        action: 'add_tags',
                        tags: batchTagInput
                          .split(/[,，\s]+/)
                          .map((t) => t.replace(/^#/, '').trim())
                          .filter(Boolean),
                      })
                      setBatchTagInput('')
                      setBatchPopover(null)
                    }
                  }}
                  placeholder="逗号分隔标签，回车"
                  className="w-40 px-2 py-1 rounded-md outline-none"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                  }}
                />
              </div>
            )}
          </div>

          <select
            value=""
            onChange={(e) => {
              if (!e.target.value) return
              void onBatchAction({
                paperIds: selectedArray,
                action: 'set_status',
                readStatus: e.target.value as ReadStatus,
              })
              onClearSelection()
            }}
            className="px-2 py-1 rounded-lg outline-none cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-primary)',
            }}
          >
            <option value="">{bi('改状态…', 'Status…')}</option>
            <option value="unread">{bi('设为未读', 'Set Unread')}</option>
            <option value="reading">{bi('设为在读', 'Set Reading')}</option>
            <option value="done">{bi('设为已读', 'Set Done')}</option>
          </select>

          {onOpenMatrix && (
            <button
              type="button"
              onClick={() =>
                onOpenMatrix(
                  selectedArray,
                  bi(`已选 ${selectedCount} 篇文献`, `${selectedCount} Selected Papers`),
                  null,
                )
              }
              className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Table2 className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              <span>{bi('对比矩阵', 'Matrix')}</span>
            </button>
          )}

          <button
            onClick={() => {
              onOpenSmartOrganize(
                selectedArray,
                bi(`已选 ${selectedCount} 篇文献`, `${selectedCount} Selected Papers`),
              )
            }}
            className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            <Sparkles className="w-3 h-3" />
            <span>{bi('智能整理', 'Organize')}</span>
          </button>

          <button
            onClick={onExportAllBib}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
          >
            {bi('导出 .bib', 'Export .bib')}
          </button>

          <button
            onClick={() => {
              const allKey = selectedArray.every(
                (id) => papers.find((p) => p.id === id)?.isKeyPaper,
              )
              void onBatchAction({
                paperIds: selectedArray,
                action: allKey ? 'unmark_key' : 'mark_key',
              })
            }}
            className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
          >
            <Star className="w-3 h-3" />
            <span>
              {selectedArray.every((id) => papers.find((p) => p.id === id)?.isKeyPaper)
                ? bi('取消关键', 'Unmark Key')
                : bi('关键论文', 'Key Paper')}
            </span>
          </button>

          <button
            onClick={() => {
              const allToRead = selectedArray.every(
                (id) => papers.find((p) => p.id === id)?.isToRead,
              )
              void onBatchAction({
                paperIds: selectedArray,
                action: allToRead ? 'unmark_to_read' : 'mark_to_read',
              })
            }}
            className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
          >
            <Clock className="w-3 h-3" />
            <span>
              {selectedArray.every((id) => papers.find((p) => p.id === id)?.isToRead)
                ? bi('移出待读', 'Unmark To-Read')
                : bi('标为待读', 'To Read')}
            </span>
          </button>

          <button
            onClick={() => {
              const allPinned = selectedArray.every(
                (id) => papers.find((p) => p.id === id)?.isPinned,
              )
              void onBatchAction({
                paperIds: selectedArray,
                action: allPinned ? 'unpin' : 'pin',
              })
            }}
            className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
          >
            <Pin className="w-3 h-3" />
            <span>
              {selectedArray.every((id) => papers.find((p) => p.id === id)?.isPinned)
                ? bi('取消置顶', 'Unpin')
                : bi('置顶', 'Pin')}
            </span>
          </button>

          <button
            onClick={() => {
              const allLocked = selectedArray.every(
                (id) => papers.find((p) => p.id === id)?.deleteLocked,
              )
              void onBatchAction({
                paperIds: selectedArray,
                action: allLocked ? 'unlock_delete' : 'lock_delete',
              })
            }}
            className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
          >
            <ShieldCheck className="w-3 h-3" />
            <span>
              {selectedArray.every((id) => papers.find((p) => p.id === id)?.deleteLocked)
                ? bi('解锁防删', 'Unlock')
                : bi('防误删锁', 'Lock')}
            </span>
          </button>

          <button
            onClick={() => {
              void onBatchAction({ paperIds: selectedArray, action: 'soft_delete' })
              onClearSelection()
            }}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{
              color: 'var(--accent)',
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
            }}
          >
            {bi('删入回收站', 'Move to Trash')}
          </button>
        </>
      )}

      <button
        onClick={onClearSelection}
        className="px-2 py-1 rounded-lg cursor-pointer opacity-75 hover:opacity-100"
        style={{ color: 'var(--text-muted)' }}
      >
        {bi('取消', 'Cancel')}
      </button>
    </div>
  )
}
