import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronsDownUp,
  ChevronsUpDown,
  CornerDownRight,
  Crosshair,
  Maximize2,
  Minus,
  Paperclip,
  Pencil,
  Plus,
  Redo2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Undo2,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import { formatShortcutLabel, isMacPlatform } from '../../utils/platform'
import type { MindmapReadState, MindmapTree } from '../../types'
import {
  BRANCH_PALETTE,
  buildChildrenMap,
  computeTidyTreeLayout,
  getAncestorIds,
  isDescendant,
} from './mindmapLayout'
import { MindmapNodeCard } from './MindmapNodeCard'

interface MindmapCanvasProps {
  tree: MindmapTree
  selectedNodeId: string | null
  editingNodeId: string | null
  activePageMatchIds: Set<string>
  matchedFilterIds: Set<string> | null
  resultId: string | null
  searchQuery: string
  followCurrentPage: boolean
  focusTargetNodeId: string | null
  generating: boolean
  canUndo: boolean
  canRedo: boolean
  drawerOpen: boolean
  onSelectNode: (nodeId: string | null, jumpIfGrounded?: boolean) => void
  onStartEdit: (nodeId: string) => void
  onCommitEdit: (nodeId: string, newTitle: string) => void
  onCancelEdit: () => void
  onAddChild: (parentId: string) => void
  onAddSibling: (nodeId: string) => void
  onDeleteNode: (nodeId: string) => void
  onReparent: (dragId: string, targetParentId: string) => void
  onToggleCollapse: (nodeId: string) => void
  onSetAllCollapsed: (collapsed: boolean) => void
  onCycleReadState: (nodeId: string, next: MindmapReadState) => void
  onJumpToPage: (pageNum: number, ny?: number | null) => void
  onFocusExpandNode: (nodeId: string) => void
  onOpenDrawer: (nodeId: string) => void
  onUndo: () => void
  onRedo: () => void
  onLayoutReady?: (layout: ReturnType<typeof computeTidyTreeLayout>) => void
}

export function MindmapCanvas({
  tree,
  selectedNodeId,
  editingNodeId,
  activePageMatchIds,
  matchedFilterIds,
  resultId,
  searchQuery,
  followCurrentPage,
  focusTargetNodeId,
  generating,
  canUndo,
  canRedo,
  drawerOpen,
  onSelectNode,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onAddChild,
  onAddSibling,
  onDeleteNode,
  onReparent,
  onToggleCollapse,
  onSetAllCollapsed,
  onCycleReadState,
  onJumpToPage,
  onFocusExpandNode,
  onOpenDrawer,
  onUndo,
  onRedo,
  onLayoutReady,
}: MindmapCanvasProps) {
  const { bi } = useI18n()
  const isMac = isMacPlatform()
  const undoHint = isMac ? formatShortcutLabel('Meta+Z', true) : 'Ctrl+Z'
  const redoHint = isMac ? formatShortcutLabel('Shift+Meta+Z', true) : 'Ctrl+Shift+Z'
  const viewportRef = useRef<HTMLDivElement>(null)
  const [measuredHeights, setMeasuredHeights] = useState<Record<string, number>>({})
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [dragNodeId, setDragNodeId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)

  const [pan, setPan] = useState({ x: 24, y: 24 })
  const [zoom, setZoom] = useState(0.92)
  const [isPanning, setIsPanning] = useState(false)
  const panStartRef = useRef<{
    x: number
    y: number
    panX: number
    panY: number
    moved: boolean
  } | null>(null)
  const hasAutoFittedKeyRef = useRef<string>('')
  const prevFollowFocusRef = useRef<string | null>(null)
  const userInteractedRef = useRef(false)
  const selectedNodeIdRef = useRef(selectedNodeId)
  selectedNodeIdRef.current = selectedNodeId
  const onSelectNodeRef = useRef(onSelectNode)
  onSelectNodeRef.current = onSelectNode

  const handleMeasuredHeight = useCallback((nodeId: string, h: number) => {
    setMeasuredHeights((prev) => {
      const old = prev[nodeId]
      if (old !== undefined && Math.abs(old - h) < 2) return prev
      return { ...prev, [nodeId]: h }
    })
  }, [])

  // Reset measured heights when switching root / paper
  const nodeCount = Object.keys(tree.nodes).length
  const treeSignature = `${tree.rootId}::${tree.nodes[tree.rootId]?.title ?? ''}`

  const layout = useMemo(
    () => computeTidyTreeLayout(tree, measuredHeights),
    [tree, measuredHeights],
  )

  useEffect(() => {
    onLayoutReady?.(layout)
  }, [layout, onLayoutReady])

  const childrenMap = useMemo(() => buildChildrenMap(tree), [tree])

  const selectedAncestors = useMemo(
    () => getAncestorIds(tree, selectedNodeId),
    [tree, selectedNodeId],
  )
  const selectedDirectChildren = useMemo(
    () => new Set((selectedNodeId ? childrenMap[selectedNodeId] ?? [] : []).map((c) => c.id)),
    [childrenMap, selectedNodeId],
  )
  const hoveredAncestors = useMemo(
    () => getAncestorIds(tree, hoveredNodeId),
    [tree, hoveredNodeId],
  )
  const hasBranchFocus = Boolean(selectedNodeId && selectedNodeId !== tree.rootId)
  const highlightedAncestors = useMemo(
    () => new Set([...selectedAncestors, ...hoveredAncestors]),
    [hoveredAncestors, selectedAncestors],
  )

  const fitToView = useCallback(() => {
    const el = viewportRef.current
    if (!el || layout.nodes.length === 0) return
    const rect = el.getBoundingClientRect()
    if (rect.width < 80 || rect.height < 80) return
    const padX = 24
    const padY = 24
    const scaleX = (rect.width - padX * 2) / layout.bounds.width
    const scaleY = (rect.height - padY * 2) / layout.bounds.height
    const isCompactViewport = rect.width < 600
    const nextZoom = isCompactViewport
      ? Math.max(0.66, Math.min(0.95, scaleY))
      : Math.max(0.48, Math.min(1.05, Math.min(scaleX, scaleY)))
    const drawnW = layout.bounds.width * nextZoom
    const drawnH = layout.bounds.height * nextZoom
    setZoom(nextZoom)
    setPan({
      x: isCompactViewport ? 16 : Math.round(Math.max(16, (rect.width - drawnW) / 2)),
      y: Math.round(Math.max(20, (rect.height - drawnH) / 2)),
    })
  }, [layout.bounds.height, layout.bounds.width, layout.nodes.length])

  // Keep selected node visible when Inspector Drawer opens or viewport resizes
  useEffect(() => {
    if (!drawerOpen || !selectedNodeId) return
    const id = window.requestAnimationFrame(() => {
      const el = viewportRef.current
      const pos = layout.nodeById[selectedNodeId]
      if (!el || !pos) return
      const rect = el.getBoundingClientRect()
      const rightEdge = (pos.x + pos.width) * zoom + pan.x
      const leftEdge = pos.x * zoom + pan.x
      if (rightEdge > rect.width - 24) {
        const shift = rightEdge - (rect.width - 28)
        setPan((p) => ({ ...p, x: p.x - shift }))
      } else if (leftEdge < 16) {
        setPan((p) => ({ ...p, x: p.x + (20 - leftEdge) }))
      }
    })
    return () => window.cancelAnimationFrame(id)
  }, [drawerOpen, selectedNodeId])

  const centerOnNode = useCallback(
    (nodeId: string) => {
      const el = viewportRef.current
      const pos = layout.nodeById[nodeId]
      if (!el || !pos) return
      const rect = el.getBoundingClientRect()
      const cx = pos.x + pos.width / 2
      const cy = pos.y + pos.height / 2
      setPan({
        x: Math.round(rect.width / 2 - cx * zoom),
        y: Math.round(rect.height / 2 - cy * zoom),
      })
    },
    [layout.nodeById, zoom],
  )

  // Auto-fit once per loaded mind map
  useEffect(() => {
    if (nodeCount === 0) return
    if (hasAutoFittedKeyRef.current === treeSignature) return
    prevFollowFocusRef.current = focusTargetNodeId
    userInteractedRef.current = false
    const id = window.requestAnimationFrame(() => {
      hasAutoFittedKeyRef.current = treeSignature
      fitToView()
    })
    return () => window.cancelAnimationFrame(id)
  }, [treeSignature, nodeCount, fitToView, focusTargetNodeId])

  const resultPosition = resultId ? layout.nodeById[resultId] : null
  useEffect(() => {
    if (!resultId || !resultPosition) return
    centerOnNode(resultId)
  }, [resultId, resultPosition?.x, resultPosition?.y, zoom])

  // Follow current PDF page smoothly only when active-page target changes (not overriding initial fitToView)
  useEffect(() => {
    if (prevFollowFocusRef.current === focusTargetNodeId) return
    prevFollowFocusRef.current = focusTargetNodeId
    if (!followCurrentPage || !focusTargetNodeId || userInteractedRef.current || isPanning) return
    const el = viewportRef.current
    const pos = layout.nodeById[focusTargetNodeId]
    if (!el || !pos) return
    const rect = el.getBoundingClientRect()
    const screenX = pos.x * zoom + pan.x
    const screenY = pos.y * zoom + pan.y
    const screenR = (pos.x + pos.width) * zoom + pan.x
    const screenB = (pos.y + pos.height) * zoom + pan.y
    const inView =
      screenX >= 24 &&
      screenY >= 24 &&
      screenR <= rect.width - 24 &&
      screenB <= rect.height - 24
    if (!inView) {
      centerOnNode(focusTargetNodeId)
    }
  }, [
    followCurrentPage,
    focusTargetNodeId,
    isPanning,
    layout.nodeById,
    pan.x,
    pan.y,
    zoom,
    centerOnNode,
  ])

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault()
    userInteractedRef.current = true
    const el = viewportRef.current
    if (!el) return
    if (e.shiftKey && !e.ctrlKey && !e.metaKey) {
      setPan((p) => ({ x: p.x - e.deltaY, y: p.y }))
      return
    }
    const rect = el.getBoundingClientRect()
    const mouseX = e.clientX - rect.left
    const mouseY = e.clientY - rect.top
    const factor = e.deltaY < 0 ? 1.09 : 0.915
    const nextZoom = Math.max(0.42, Math.min(1.85, zoom * factor))
    if (Math.abs(nextZoom - zoom) < 0.001) return
    const ratio = nextZoom / zoom
    setPan({
      x: mouseX - (mouseX - pan.x) * ratio,
      y: mouseY - (mouseY - pan.y) * ratio,
    })
    setZoom(nextZoom)
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return
    userInteractedRef.current = true
    setIsPanning(true)
    panStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y, moved: false }
  }

  useEffect(() => {
    if (!isPanning) return
    const onMove = (e: MouseEvent) => {
      const st = panStartRef.current
      if (!st) return
      const dx = e.clientX - st.x
      const dy = e.clientY - st.y
      if (!st.moved && Math.hypot(dx, dy) > 4) {
        st.moved = true
      }
      setPan({
        x: st.panX + dx,
        y: st.panY + dy,
      })
    }
    const onUp = () => {
      const didMove = panStartRef.current?.moved ?? false
      setIsPanning(false)
      panStartRef.current = null
      if (!didMove && selectedNodeIdRef.current !== null) {
        onSelectNodeRef.current(null, false)
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [isPanning])

  // Keyboard shortcuts on focused canvas
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (editingNodeId) return
    const target = e.target as HTMLElement | null
    if (target?.closest('input, textarea, select')) return

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      if (e.shiftKey) onRedo()
      else onUndo()
      return
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault()
      onRedo()
      return
    }

    if (!selectedNodeId || !tree.nodes[selectedNodeId]) return
    if (e.key === 'Tab') {
      e.preventDefault()
      onAddChild(selectedNodeId)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (selectedNodeId === tree.rootId) onAddChild(selectedNodeId)
      else onAddSibling(selectedNodeId)
    } else if (e.key === 'F2') {
      e.preventDefault()
      onStartEdit(selectedNodeId)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodeId !== tree.rootId) {
      e.preventDefault()
      onDeleteNode(selectedNodeId)
    }
  }

  const selectedPos = selectedNodeId ? layout.nodeById[selectedNodeId] : undefined
  const selectedScreenPos = useMemo(() => {
    if (!selectedPos || !viewportRef.current || editingNodeId === selectedNodeId) return null
    const rect = viewportRef.current.getBoundingClientRect()
    const rawLeft = selectedPos.x * zoom + pan.x
    const rawTop = selectedPos.y * zoom + pan.y - 42
    const clampedTop = rawTop < 12 ? (selectedPos.y + selectedPos.height) * zoom + pan.y + 10 : rawTop
    const approxBarW = Math.min(344, rect.width - 20)
    const clampedLeft = Math.max(10, Math.min(rect.width - approxBarW - 10, rawLeft))
    return {
      left: clampedLeft,
      top: Math.max(10, Math.min(rect.height - 46, clampedTop)),
    }
  }, [editingNodeId, pan.x, pan.y, selectedNodeId, selectedPos, zoom])

  const allCollapsed = useMemo(() => {
    const parentIds = Object.keys(childrenMap).filter(
      (id) => id !== tree.rootId && (childrenMap[id]?.length ?? 0) > 0,
    )
    return parentIds.length > 0 && parentIds.every((id) => tree.nodes[id]?.collapsed)
  }, [childrenMap, tree.nodes, tree.rootId])

  return (
    <div
      ref={viewportRef}
      tabIndex={0}
      onWheel={handleWheel}
      onMouseDown={handleMouseDown}
      onKeyDown={handleKeyDown}
      className={`mm-dot-canvas relative flex-1 h-full overflow-hidden outline-none select-none ${
        isPanning ? 'cursor-grabbing' : 'cursor-grab'
      }`}
    >
      {/* Transformed Stage: SVG Curves + HTML Cards */}
      <div
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: '0 0',
          width: `${layout.bounds.width}px`,
          height: `${layout.bounds.height}px`,
          position: 'relative',
          transition: isPanning ? 'none' : 'transform 120ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        <svg
          width={layout.bounds.width}
          height={layout.bounds.height}
          className="absolute inset-0 pointer-events-none overflow-visible"
        >
          {layout.edges.map((edge) => {
            const pal = BRANCH_PALETTE[edge.branchKind] ?? BRANCH_PALETTE.section
            const isSelectedAncestorEdge =
              selectedAncestors.has(edge.toId) && selectedAncestors.has(edge.fromId)
            const isSelectedChildEdge = Boolean(selectedNodeId && edge.fromId === selectedNodeId)
            const isHoveredEdge =
              hoveredAncestors.has(edge.toId) && hoveredAncestors.has(edge.fromId)
            const isPageActive = activePageMatchIds.has(edge.toId)
            const edgeStroke = isSelectedAncestorEdge ? 'var(--accent)' : pal.colorVar
            return (
              <g key={edge.id}>
                {(isSelectedAncestorEdge || isSelectedChildEdge) && (
                  <path
                    d={edge.pathD}
                    fill="none"
                    stroke={edgeStroke}
                    strokeOpacity={0.16}
                    strokeWidth={6}
                    strokeLinecap="round"
                  />
                )}
                <path
                  d={edge.pathD}
                  fill="none"
                  stroke={edgeStroke}
                  strokeOpacity={
                    isSelectedAncestorEdge
                      ? 0.96
                      : isSelectedChildEdge || isHoveredEdge
                        ? 0.88
                        : isPageActive
                          ? 0.72
                          : hasBranchFocus
                            ? 0.22
                            : 0.38
                  }
                  strokeWidth={
                    isSelectedAncestorEdge
                      ? 2.6
                      : isSelectedChildEdge || isHoveredEdge
                        ? 2.3
                        : isPageActive
                          ? 2.0
                          : hasBranchFocus
                            ? 1.4
                            : 1.7
                  }
                  strokeLinecap="round"
                  style={{ transition: 'stroke-opacity 150ms ease, stroke-width 150ms ease' }}
                />
              </g>
            )
          })}

          {/* Precision connection port anchors on the selected node */}
          {selectedPos && (
            <g>
              {selectedPos.depth > 0 && (
                <circle
                  cx={selectedPos.x}
                  cy={selectedPos.y + selectedPos.height / 2}
                  r={3.5}
                  fill="var(--bg-elevated)"
                  stroke="var(--accent)"
                  strokeWidth={1.8}
                />
              )}
              {(childrenMap[selectedPos.node.id]?.length ?? 0) > 0 && !selectedPos.node.collapsed && (
                <circle
                  cx={selectedPos.x + selectedPos.width}
                  cy={selectedPos.y + selectedPos.height / 2}
                  r={3.4}
                  fill="var(--bg-elevated)"
                  stroke="var(--accent)"
                  strokeWidth={1.8}
                />
              )}
            </g>
          )}
        </svg>

        {layout.nodes.map((item) => {
          const nid = item.node.id
          const hasKids = (childrenMap[nid]?.length ?? 0) > 0
          const isSelectedCard = selectedNodeId === nid
          const isOnSelectedPath =
            !isSelectedCard && (selectedAncestors.has(nid) || selectedDirectChildren.has(nid))
          const isContextMuted =
            hasBranchFocus &&
            matchedFilterIds === null &&
            !selectedAncestors.has(nid) &&
            !selectedDirectChildren.has(nid) &&
            !hoveredAncestors.has(nid)
          const isDimmed =
            matchedFilterIds !== null &&
            !matchedFilterIds.has(nid) &&
            nid !== tree.rootId &&
            !highlightedAncestors.has(nid)
          const validDrop =
            Boolean(dragNodeId) &&
            dragNodeId !== nid &&
            !isDescendant(tree, dragNodeId!, nid) &&
            dropTargetId === nid

          return (
            <div
              key={nid}
              onMouseEnter={() => setHoveredNodeId(nid)}
              onMouseLeave={() => setHoveredNodeId((cur) => (cur === nid ? null : cur))}
            >
              <MindmapNodeCard
                item={item}
                isSelected={isSelectedCard}
                isOnSelectedPath={isOnSelectedPath}
                isContextMuted={isContextMuted}
                isSearchResult={nid === resultId}
                isActivePageMatch={activePageMatchIds.has(nid)}
                isEditing={editingNodeId === nid}
                isDimmed={isDimmed}
                isDropTarget={validDrop}
                hasChildren={hasKids}
                searchQuery={searchQuery}
                onSelect={(id) => onSelectNode(id, true)}
                onStartEdit={onStartEdit}
                onCommitEdit={onCommitEdit}
                onCancelEdit={onCancelEdit}
                onToggleCollapse={onToggleCollapse}
                onJumpToPage={onJumpToPage}
                onCycleReadState={onCycleReadState}
                onOpenRefs={onOpenDrawer}
                onMeasuredHeight={handleMeasuredHeight}
                onDragStartNode={(id) => setDragNodeId(id)}
                onDragOverNode={(id) => {
                  if (dragNodeId && dragNodeId !== id && !isDescendant(tree, dragNodeId, id)) {
                    setDropTargetId(id)
                  }
                }}
                onDragLeaveNode={(id) => {
                  setDropTargetId((cur) => (cur === id ? null : cur))
                }}
                onDropOnNode={(targetId) => {
                  if (dragNodeId) {
                    onReparent(dragNodeId, targetId)
                  }
                  setDragNodeId(null)
                  setDropTargetId(null)
                }}
                onDragEndNode={() => {
                  setDragNodeId(null)
                  setDropTargetId(null)
                }}
              />
            </div>
          )
        })}
      </div>

      {/* Selected Node Floating Action Capsule */}
      {selectedPos && selectedScreenPos && (
        <div
          data-mm-action-capsule="true"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="animate-bubble absolute z-30 h-8 max-w-[calc(100%-20px)] px-1.5 rounded-xl flex items-center gap-0.5 text-[11px] font-medium whitespace-nowrap backdrop-blur-md overflow-x-auto"
          style={{
            left: `${selectedScreenPos.left}px`,
            top: `${selectedScreenPos.top}px`,
            backgroundColor: 'color-mix(in srgb, var(--bg-elevated) 94%, transparent)',
            border: '1px solid var(--accent-border)',
            boxShadow: 'var(--popover-shadow)',
          }}
        >
          <button
            type="button"
            onClick={() => onStartEdit(selectedPos.node.id)}
            title={bi('编辑节点标题 (F2 / 双击)', 'Rename node (F2 / Double-click)')}
            className="h-6 px-2 rounded-lg inline-flex items-center gap-1 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <Pencil className="w-3 h-3" />
            <span className="hidden sm:inline">{bi('编辑', 'Edit')}</span>
          </button>

          <button
            type="button"
            onClick={() => onAddChild(selectedPos.node.id)}
            title={bi('添加子节点 (Tab)', 'Add child (Tab)')}
            className="h-6 px-2 rounded-lg inline-flex items-center gap-1 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <CornerDownRight className="w-3 h-3" />
            <span>{bi('子节点', 'Child')}</span>
          </button>

          {selectedPos.depth > 0 && (
            <button
              type="button"
              onClick={() => onAddSibling(selectedPos.node.id)}
              title={bi('添加同级节点 (Enter)', 'Add sibling (Enter)')}
              className="h-6 px-2 rounded-lg inline-flex items-center gap-1 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Plus className="w-3 h-3" />
              <span className="hidden md:inline">{bi('同级', 'Sibling')}</span>
            </button>
          )}

          <span className="w-px h-3.5 mx-0.5 shrink-0" style={{ backgroundColor: 'var(--border)' }} />

          <button
            type="button"
            disabled={generating}
            onClick={() => onFocusExpandNode(selectedPos.node.id)}
            title={bi('仅用 AI 深入展开当前分支', 'Expand this branch with AI')}
            className="h-6 px-2 rounded-lg inline-flex items-center gap-1 cursor-pointer transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-45"
            style={{ color: 'var(--accent)' }}
          >
            <Sparkles className="w-3 h-3" />
            <span>{bi('深挖', 'Expand')}</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenDrawer(selectedPos.node.id)}
            title={bi('节点详情与挂载笔记', 'Node details & attach notes')}
            className="h-6 px-2 rounded-lg inline-flex items-center gap-1 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              color: drawerOpen ? 'var(--accent)' : 'var(--text-secondary)',
              backgroundColor: drawerOpen ? 'var(--accent-soft)' : 'transparent',
            }}
          >
            {selectedPos.node.attachedRefs.length > 0 ? (
              <Paperclip className="w-3 h-3" />
            ) : (
              <SlidersHorizontal className="w-3 h-3" />
            )}
            <span className="hidden sm:inline">{bi('详情', 'Details')}</span>
          </button>

          {selectedPos.depth > 0 && (
            <>
              <span className="w-px h-3.5 mx-0.5 shrink-0" style={{ backgroundColor: 'var(--border)' }} />
              <button
                type="button"
                onClick={() => onDeleteNode(selectedPos.node.id)}
                title={bi('删除节点及分支 (Delete)', 'Delete node (Delete)')}
                className="w-6 h-6 rounded-lg inline-flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--accent-soft)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </>
          )}
        </div>
      )}

      {/* Bottom-Left Warm Floating Controls Capsule */}
      <div
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className="absolute left-3.5 bottom-3.5 z-30 h-8 px-1.5 rounded-xl flex items-center gap-0.5 text-xs backdrop-blur-md"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--bg-elevated) 92%, transparent)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--popover-shadow)',
          color: 'var(--text-secondary)',
        }}
      >
        <button
          type="button"
          onClick={() => {
            userInteractedRef.current = true
            setZoom((z) => Math.max(0.42, Number((z - 0.12).toFixed(2))))
          }}
          title={bi('缩小画布', 'Zoom out')}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>
        <span className="px-1 font-mono-code text-[11px] tabular-nums min-w-[40px] text-center">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => {
            userInteractedRef.current = true
            setZoom((z) => Math.min(1.85, Number((z + 0.12).toFixed(2))))
          }}
          title={bi('放大画布', 'Zoom in')}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>

        <span className="w-px h-4 mx-0.5" style={{ backgroundColor: 'var(--border)' }} />

        <button
          type="button"
          onClick={() => {
            userInteractedRef.current = false
            fitToView()
          }}
          title={bi('居中适配整张导图', 'Fit entire mind map to view')}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          <Maximize2 className="w-3.5 h-3.5" />
        </button>

        {focusTargetNodeId && (
          <button
            type="button"
            onClick={() => {
              userInteractedRef.current = false
              centerOnNode(focusTargetNodeId)
            }}
            title={bi('定位到当前 PDF 页对应节点', 'Center on current PDF page node')}
            className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--accent)' }}
          >
            <Crosshair className="w-3.5 h-3.5" />
          </button>
        )}

        <button
          type="button"
          onClick={() => onSetAllCollapsed(!allCollapsed)}
          title={allCollapsed ? bi('展开全部层级', 'Expand all') : bi('收起一级分支', 'Collapse branches')}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
        >
          {allCollapsed ? (
            <ChevronsUpDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronsDownUp className="w-3.5 h-3.5" />
          )}
        </button>

        <span className="w-px h-4 mx-0.5" style={{ backgroundColor: 'var(--border)' }} />

        <button
          type="button"
          disabled={!canUndo}
          onClick={onUndo}
          title={bi(`撤销 (${undoHint})`, `Undo (${undoHint})`)}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)] disabled:opacity-30"
        >
          <Undo2 className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={!canRedo}
          onClick={onRedo}
          title={bi(`重做 (${redoHint})`, `Redo (${redoHint})`)}
          className="w-6 h-6 rounded-lg flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)] disabled:opacity-30"
        >
          <Redo2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  )
}
