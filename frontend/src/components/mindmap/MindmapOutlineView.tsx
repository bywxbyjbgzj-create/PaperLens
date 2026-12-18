import { compactMath, compactSummary } from './mindmapMath'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  HelpCircle,
  Lock,
  Paperclip,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import type { MindmapNode, MindmapNodeKind, MindmapTree } from '../../types'
import { InlineMathText } from '../MathText'
import { BRANCH_PALETTE, buildChildrenMap, isDescendant } from './mindmapLayout'

interface FlatOutlineRow {
  node: MindmapNode
  depth: number
  branchKind: MindmapNodeKind
  hasChildren: boolean
}

interface MindmapOutlineViewProps {
  tree: MindmapTree
  selectedNodeId: string | null
  editingNodeId: string | null
  activePageMatchIds: Set<string>
  matchedFilterIds: Set<string> | null
  resultId: string | null
  searchQuery: string
  generating: boolean
  onSelectNode: (nodeId: string | null, jumpIfGrounded?: boolean) => void
  onStartEdit: (nodeId: string) => void
  onCommitEdit: (nodeId: string, newTitle: string) => void
  onCancelEdit: () => void
  onAddChild: (parentId: string) => void
  onAddSibling: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
  onReparent: (dragId: string, targetParentId: string) => void
  onToggleCollapse: (nodeId: string) => void
  onJumpToPage: (pageNum: number, ny?: number | null) => void
  onFocusExpandNode: (nodeId: string) => void
  onOpenDrawer: (nodeId: string) => void
}

export function MindmapOutlineView({
  tree,
  selectedNodeId,
  editingNodeId,
  activePageMatchIds,
  matchedFilterIds,
  resultId,
  searchQuery,
  generating,
  onSelectNode,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onAddChild,
  onAddSibling,
  onDeleteNode,
  onReparent,
  onToggleCollapse,
  onJumpToPage,
  onFocusExpandNode,
  onOpenDrawer,
}: MindmapOutlineViewProps) {
  const { bi } = useI18n()
  const [draftTitle, setDraftTitle] = useState('')
  const [dragNodeId, setDragNodeId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (resultId) containerRef.current?.querySelector('[data-mm-hit]')?.scrollIntoView({ block: 'center' })
  }, [resultId])

  const childrenMap = useMemo(() => buildChildrenMap(tree), [tree])

  const rows = useMemo(() => {
    const out: FlatOutlineRow[] = []
    const visited = new Set<string>()

    const walk = (nid: string, depth: number, inheritedBranch: MindmapNodeKind) => {
      if (visited.has(nid)) return
      visited.add(nid)
      const node = tree.nodes[nid]
      if (!node) return
      const branchKind =
        depth === 0
          ? 'root'
          : depth === 1
            ? node.kind === 'root'
              ? 'section'
              : node.kind
            : inheritedBranch === 'section' && node.kind !== 'section'
              ? node.kind
              : inheritedBranch
      const kids = childrenMap[nid] ?? []
      out.push({ node, depth, branchKind, hasChildren: kids.length > 0 })
      if (!node.collapsed) {
        for (const k of kids) {
          walk(k.id, depth + 1, branchKind)
        }
      }
    }

    if (tree.nodes[tree.rootId]) {
      walk(tree.rootId, 0, 'root')
    }
    return out
  }, [childrenMap, tree.nodes, tree.rootId])

  useEffect(() => {
    if (editingNodeId && tree.nodes[editingNodeId]) {
      setDraftTitle(tree.nodes[editingNodeId].title)
      window.requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
  }, [editingNodeId, tree.nodes])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (editingNodeId) return
    const target = e.target as HTMLElement | null
    if (target?.closest('input, textarea, select')) return
    const idx = rows.findIndex((r) => r.node.id === selectedNodeId)

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = rows[Math.min(rows.length - 1, idx + 1)]
      if (next) onSelectNode(next.node.id, false)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = rows[Math.max(0, idx - 1)]
      if (prev) onSelectNode(prev.node.id, false)
    } else if (e.key === 'ArrowRight' && idx >= 0) {
      e.preventDefault()
      const row = rows[idx]
      if (row.hasChildren && row.node.collapsed) onToggleCollapse(row.node.id)
      else if (rows[idx + 1]) onSelectNode(rows[idx + 1].node.id, false)
    } else if (e.key === 'ArrowLeft' && idx >= 0) {
      e.preventDefault()
      const row = rows[idx]
      if (row.hasChildren && !row.node.collapsed) onToggleCollapse(row.node.id)
      else if (row.node.parentId) onSelectNode(row.node.parentId, false)
    } else if (e.key === 'Tab' && selectedNodeId) {
      e.preventDefault()
      onAddChild(selectedNodeId)
    } else if (e.key === 'Enter' && selectedNodeId) {
      e.preventDefault()
      const cur = tree.nodes[selectedNodeId]
      const page = cur?.evidence?.pageNum ?? cur?.pageStart ?? null
      if (page) onJumpToPage(page, cur?.evidence?.ny ?? null)
      else if (selectedNodeId !== tree.rootId) onAddSibling(selectedNodeId)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodeId && selectedNodeId !== tree.rootId) {
      e.preventDefault()
      onDeleteNode(selectedNodeId)
    }
  }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="flex-1 h-full overflow-y-auto px-4 py-4 outline-none"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      <div className="max-w-3xl mx-auto space-y-1">
        {rows.map(({ node, depth, branchKind, hasChildren }) => {
          const pal = BRANCH_PALETTE[branchKind] ?? BRANCH_PALETTE.section
          const isSelected = selectedNodeId === node.id
          const isActivePage = activePageMatchIds.has(node.id)
          const isDimmed =
            matchedFilterIds !== null && !matchedFilterIds.has(node.id) && depth > 0
          const jumpPage = node.evidence?.pageNum ?? node.pageStart ?? null
          const summary = compactSummary(node.title, node.summary)
          const isUnverified = Boolean(node.evidence && !node.evidence.verified && node.provenance === 'ai')
          const validDrop =
            Boolean(dragNodeId) &&
            dragNodeId !== node.id &&
            !isDescendant(tree, dragNodeId!, node.id) &&
            dropTargetId === node.id

          return (
            <div
              key={node.id}
              draggable={depth > 0 && editingNodeId !== node.id}
              onClick={() => onSelectNode(node.id, true)}
              onDoubleClick={() => onStartEdit(node.id)}
              onDragStart={(e) => {
                if (depth === 0) {
                  e.preventDefault()
                  return
                }
                e.dataTransfer.effectAllowed = 'move'
                setDragNodeId(node.id)
              }}
              onDragOver={(e) => {
                e.preventDefault()
                if (dragNodeId && dragNodeId !== node.id && !isDescendant(tree, dragNodeId, node.id)) {
                  setDropTargetId(node.id)
                }
              }}
              onDragLeave={() => setDropTargetId((cur) => (cur === node.id ? null : cur))}
              onDrop={(e) => {
                e.preventDefault()
                if (dragNodeId) onReparent(dragNodeId, node.id)
                setDragNodeId(null)
                setDropTargetId(null)
              }}
              onDragEnd={() => {
                setDragNodeId(null)
                setDropTargetId(null)
              }}
              data-mm-hit={node.id === resultId || undefined}
              data-mm-selected={isSelected ? 'true' : undefined}
              className={`group rounded-xl px-2.5 py-2 transition-[background,border-color,box-shadow,opacity] cursor-pointer ${
                isDimmed ? 'opacity-35' : 'opacity-100'
              }`}
              style={{
                marginLeft: `${Math.min(depth, 5) * 18}px`,
                background: isSelected
                  ? 'linear-gradient(90deg, color-mix(in srgb, var(--accent) 9%, var(--bg-elevated)) 0%, var(--bg-elevated) 75%)'
                  : isActivePage
                    ? 'var(--bg-surface)'
                    : depth === 0
                      ? 'var(--bg-elevated)'
                      : 'transparent',
                border: `1px solid ${
                  validDrop || isSelected || node.id === resultId
                    ? 'var(--accent)'
                    : isActivePage
                      ? 'var(--accent-border)'
                      : depth === 0
                        ? 'var(--border)'
                        : 'transparent'
                }`,
                boxShadow: isSelected
                  ? 'inset 3px 0 0 var(--accent), 0 0 0 2.5px color-mix(in srgb, var(--accent) 16%, transparent), var(--paper-shadow)'
                  : 'none',
              }}
            >
              <div className="flex items-start gap-2">
                {hasChildren ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onToggleCollapse(node.id)
                    }}
                    className="mt-0.5 w-4 h-4 rounded flex items-center justify-center shrink-0 cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {node.collapsed ? (
                      <ChevronRight className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                ) : (
                  <span
                    className="mt-1.5 ml-1.5 mr-1 w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: pal.colorVar }}
                  />
                )}

                <div className="flex-1 min-w-0">
                  <div className="flex items-center flex-wrap gap-1.5">
                    {editingNodeId === node.id ? (
                      <input
                        ref={inputRef}
                        type="text"
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          e.stopPropagation()
                          if (e.key === 'Enter') onCommitEdit(node.id, draftTitle.trim() || node.title)
                          if (e.key === 'Escape') onCancelEdit()
                        }}
                        onBlur={() => onCommitEdit(node.id, draftTitle.trim() || node.title)}
                        className="flex-1 min-w-[160px] px-1.5 py-0.5 rounded text-[13px] outline-none"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--accent-border)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    ) : (
                      <span
                        className={`${
                          depth <= 1
                            ? 'font-editorial font-semibold text-[13.5px]'
                            : 'font-ui font-medium text-[13px]'
                        }`}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <span className="mm-formula-text"><InlineMathText text={compactMath(node.title)} query={searchQuery} /></span>
                      </span>
                    )}

                    {jumpPage && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          onJumpToPage(jumpPage, node.evidence?.ny ?? null)
                        }}
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono-code font-medium cursor-pointer"
                        style={{
                          backgroundColor: isUnverified ? 'var(--bg-canvas)' : 'var(--badge-l2-bg)',
                          color: isUnverified ? 'var(--status-warn)' : 'var(--badge-l2-fg)',
                          border: isUnverified ? '1px dashed var(--status-warn)' : 'none',
                        }}
                      >
                        {isUnverified && <AlertCircle className="w-2.5 h-2.5" />}
                        <span>{bi(`第 ${jumpPage} 页`, `P.${jumpPage}`)}</span>
                      </button>
                    )}

                    {node.attachedRefs.length > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium"
                        style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        <Paperclip className="w-2.5 h-2.5" />
                        {node.attachedRefs.length}
                      </span>
                    )}

                    {node.userLocked && depth > 0 && (
                      <Lock className="w-2.5 h-2.5" style={{ color: 'var(--text-muted)' }} />
                    )}

                    {node.readState === 'read' && (
                      <Check className="w-3 h-3" style={{ color: 'var(--status-ok)' }} />
                    )}
                    {node.readState === 'question' && (
                      <HelpCircle className="w-3 h-3" style={{ color: 'var(--status-warn)' }} />
                    )}

                    {isActivePage && (
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium"
                        style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        {bi('当前页', 'Current')}
                      </span>
                    )}
                  </div>

                  {summary && (
                    <div
                      className="mt-0.5 text-[12px] leading-relaxed"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span className="mm-formula-text"><InlineMathText text={summary} query={searchQuery} /></span>
                    </div>
                  )}
                </div>

                {/* Hover quick actions */}
                <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 shrink-0 transition-opacity">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onAddChild(node.id)
                    }}
                    title={bi('添加子节点 (Tab)', 'Add child (Tab)')}
                    className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <CornerDownRight className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={generating}
                    onClick={(e) => {
                      e.stopPropagation()
                      onFocusExpandNode(node.id)
                    }}
                    title={bi('AI 展开此分支', 'AI expand branch')}
                    className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer hover:bg-[var(--accent-soft)] disabled:opacity-40"
                    style={{ color: 'var(--accent)' }}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpenDrawer(node.id)
                    }}
                    title={bi('详情与挂载笔记', 'Details & notes')}
                    className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                  </button>
                  {depth > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        onDeleteNode(node.id)
                      }}
                      title={bi('删除节点', 'Delete node')}
                      className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer hover:bg-[var(--accent-soft)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
