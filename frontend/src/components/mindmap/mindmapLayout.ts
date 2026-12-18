import type {
  MindmapAttachedRef,
  MindmapNode,
  MindmapNodeKind,
  MindmapTree,
} from '../../types'

export interface PositionedMindmapNode {
  node: MindmapNode
  x: number
  y: number
  width: number
  height: number
  depth: number
  branchKind: MindmapNodeKind
  hiddenChildCount: number
}

export interface MindmapEdgeLayout {
  id: string
  fromId: string
  toId: string
  sx: number
  sy: number
  tx: number
  ty: number
  pathD: string
  branchKind: MindmapNodeKind
}

export interface MindmapLayoutResult {
  nodes: PositionedMindmapNode[]
  nodeById: Record<string, PositionedMindmapNode>
  edges: MindmapEdgeLayout[]
  bounds: { width: number; height: number }
}

export const BRANCH_PALETTE: Record<
  MindmapNodeKind,
  {
    colorVar: string
    softVar: string
    lightHex: string
    lightBg: string
    darkHex: string
    darkBg: string
  }
> = {
  root: {
    colorVar: 'var(--accent)',
    softVar: 'var(--accent-soft)',
    lightHex: '#C96442',
    lightBg: 'rgba(201, 100, 66, 0.10)',
    darkHex: '#DF7B59',
    darkBg: 'rgba(223, 123, 89, 0.16)',
  },
  problem: {
    colorVar: 'var(--mm-problem)',
    softVar: 'var(--mm-problem-soft)',
    lightHex: '#C96442',
    lightBg: 'rgba(201, 100, 66, 0.09)',
    darkHex: '#DF7B59',
    darkBg: 'rgba(223, 123, 89, 0.16)',
  },
  method: {
    colorVar: 'var(--mm-method)',
    softVar: 'var(--mm-method-soft)',
    lightHex: '#4A6B7C',
    lightBg: 'rgba(74, 107, 124, 0.10)',
    darkHex: '#7EA8BE',
    darkBg: 'rgba(126, 168, 190, 0.16)',
  },
  formula: {
    colorVar: 'var(--mm-formula)',
    softVar: 'var(--mm-formula-soft)',
    lightHex: '#6D5B84',
    lightBg: 'rgba(109, 91, 132, 0.10)',
    darkHex: '#A996C4',
    darkBg: 'rgba(169, 150, 196, 0.16)',
  },
  experiment: {
    colorVar: 'var(--mm-experiment)',
    softVar: 'var(--mm-experiment-soft)',
    lightHex: '#2D7A56',
    lightBg: 'rgba(45, 122, 86, 0.10)',
    darkHex: '#52B788',
    darkBg: 'rgba(82, 183, 136, 0.16)',
  },
  limitation: {
    colorVar: 'var(--mm-limitation)',
    softVar: 'var(--mm-limitation-soft)',
    lightHex: '#B8732A',
    lightBg: 'rgba(184, 115, 42, 0.10)',
    darkHex: '#E2A25B',
    darkBg: 'rgba(226, 162, 91, 0.16)',
  },
  section: {
    colorVar: 'var(--mm-neutral)',
    softVar: 'var(--mm-neutral-soft)',
    lightHex: '#787166',
    lightBg: 'rgba(120, 113, 102, 0.09)',
    darkHex: '#A29B90',
    darkBg: 'rgba(162, 155, 144, 0.15)',
  },
  note: {
    colorVar: 'var(--mm-neutral)',
    softVar: 'var(--mm-neutral-soft)',
    lightHex: '#787166',
    lightBg: 'rgba(120, 113, 102, 0.09)',
    darkHex: '#A29B90',
    darkBg: 'rgba(162, 155, 144, 0.15)',
  },
}

const CANVAS_PADDING = 56
const LEVEL_GAP_X = 68
const SIBLING_GAP_Y = 16
const SUBTREE_GAP_Y = 24

function visualUnits(text: string): number {
  let units = 0
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) {
      units += 1.82
    } else {
      units += 1.0
    }
  }
  return units
}

function hasComplexMath(text: string): boolean {
  return /\\(?:frac|sum|prod|int|sqrt|operatorname|left|right|mathbb)|[_^]\{/.test(text)
}

export function estimateNodeSize(
  node: MindmapNode,
  depth: number,
): { width: number; height: number } {
  const titleStr = (node.title || '').replace(/\$/g, '')
  const summaryStr = (node.summary || '').replace(/\$/g, '')
  const titleUnits = visualUnits(titleStr)
  const summaryUnits = visualUnits(summaryStr)

  let width = 236
  if (depth === 0) {
    width = 264
  } else if (depth === 1) {
    width = titleUnits > 26 || summaryUnits > 20 ? 242 : 216
  } else {
    width = titleUnits > 32 || summaryUnits > 44 ? 260 : 234
  }

  const innerW = width - 28
  const charsPerTitleLine = Math.max(14, Math.floor(innerW / (depth === 0 ? 7.4 : 6.7)))
  const charsPerSummaryLine = Math.max(18, Math.floor(innerW / 5.9))

  const titleLines = Math.min(3, Math.max(1, Math.ceil(titleUnits / charsPerTitleLine)))
  const summaryLines = summaryStr
    ? Math.min(2, Math.max(1, Math.ceil(summaryUnits / charsPerSummaryLine)))
    : 0

  const hasFooter =
    Boolean(node.evidence?.pageNum) ||
    Boolean(node.pageStart) ||
    node.attachedRefs.length > 0 ||
    node.userLocked ||
    node.readState !== 'unread' ||
    node.provenance === 'ai'

  const basePad = depth === 0 ? 24 : 20
  const titleH = titleLines * (depth === 0 ? 20 : 18)
  const summaryH = summaryLines > 0 ? 5 + summaryLines * 17 : 0
  const mathExtra = hasComplexMath(`${node.title} ${node.summary}`) ? 12 : 0
  const footerH = hasFooter ? 24 : 0
  const minH = depth === 0 ? 64 : depth === 1 ? 46 : 44

  const height = Math.max(minH, basePad + titleH + summaryH + mathExtra + footerH)
  return { width, height }
}

export function buildChildrenMap(tree: MindmapTree): Record<string, MindmapNode[]> {
  const map: Record<string, MindmapNode[]> = {}
  for (const id of Object.keys(tree.nodes)) {
    map[id] = []
  }
  for (const node of Object.values(tree.nodes)) {
    if (node.parentId && map[node.parentId]) {
      map[node.parentId].push(node)
    }
  }
  for (const id of Object.keys(map)) {
    map[id].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }
  return map
}

function countHiddenDescendants(
  nodeId: string,
  childrenMap: Record<string, MindmapNode[]>,
): number {
  const kids = childrenMap[nodeId] ?? []
  let total = kids.length
  for (const k of kids) {
    total += countHiddenDescendants(k.id, childrenMap)
  }
  return total
}

export function computeTidyTreeLayout(
  tree: MindmapTree,
  measuredHeights?: Record<string, number>,
): MindmapLayoutResult {
  const root = tree.nodes[tree.rootId]
  if (!root) {
    return { nodes: [], nodeById: {}, edges: [], bounds: { width: 400, height: 300 } }
  }

  const childrenMap = buildChildrenMap(tree)
  const sizes: Record<string, { width: number; height: number }> = {}
  const depths: Record<string, number> = {}
  const branchKinds: Record<string, MindmapNodeKind> = {}
  const visibleChildren: Record<string, MindmapNode[]> = {}
  const subtreeH: Record<string, number> = {}
  const hiddenCounts: Record<string, number> = {}

  const visited = new Set<string>()

  const measure = (nid: string, depth: number, inheritedBranch: MindmapNodeKind): number => {
    if (visited.has(nid)) return 44
    visited.add(nid)
    const node = tree.nodes[nid]
    if (!node) return 44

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

    depths[nid] = depth
    branchKinds[nid] = branchKind
    const est = estimateNodeSize(node, depth)
    const measured = measuredHeights?.[nid]
    sizes[nid] =
      typeof measured === 'number' && measured > 20
        ? { width: est.width, height: Math.max(est.height, Math.ceil(measured)) }
        : est

    const allKids = childrenMap[nid] ?? []
    if (node.collapsed && allKids.length > 0) {
      visibleChildren[nid] = []
      hiddenCounts[nid] = countHiddenDescendants(nid, childrenMap)
      subtreeH[nid] = sizes[nid].height
      return subtreeH[nid]
    }

    hiddenCounts[nid] = 0
    visibleChildren[nid] = allKids
    if (allKids.length === 0) {
      subtreeH[nid] = sizes[nid].height
      return subtreeH[nid]
    }

    let kidsSpan = 0
    allKids.forEach((child, idx) => {
      kidsSpan += measure(child.id, depth + 1, branchKind)
      if (idx + 1 < allKids.length) {
        const hasGrand = (childrenMap[child.id]?.length ?? 0) > 0 || (childrenMap[allKids[idx + 1].id]?.length ?? 0) > 0
        kidsSpan += hasGrand ? SUBTREE_GAP_Y : SIBLING_GAP_Y
      }
    })

    subtreeH[nid] = Math.max(sizes[nid].height, kidsSpan)
    return subtreeH[nid]
  }

  const totalTreeH = measure(root.id, 0, 'root')

  // Column-aligned X coordinates per depth so each level aligns like an editorial diagram
  const maxWidthAtDepth: Record<number, number> = {}
  for (const nid of visited) {
    const d = depths[nid]
    maxWidthAtDepth[d] = Math.max(maxWidthAtDepth[d] ?? 0, sizes[nid].width)
  }
  const maxDepth = Math.max(0, ...Object.keys(maxWidthAtDepth).map(Number))
  const columnX: Record<number, number> = { 0: CANVAS_PADDING }
  for (let d = 1; d <= maxDepth; d += 1) {
    columnX[d] = columnX[d - 1] + (maxWidthAtDepth[d - 1] ?? 220) + LEVEL_GAP_X
  }

  const positioned: PositionedMindmapNode[] = []
  const nodeById: Record<string, PositionedMindmapNode> = {}
  const edges: MindmapEdgeLayout[] = []

  const place = (nid: string, topY: number) => {
    const node = tree.nodes[nid]
    if (!node) return
    const depth = depths[nid]
    const { width, height } = sizes[nid]
    const span = subtreeH[nid]
    const x = columnX[depth] ?? CANVAS_PADDING
    const y = topY + (span - height) / 2

    const item: PositionedMindmapNode = {
      node,
      x,
      y,
      width,
      height,
      depth,
      branchKind: branchKinds[nid],
      hiddenChildCount: hiddenCounts[nid] ?? 0,
    }
    positioned.push(item)
    nodeById[nid] = item

    const kids = visibleChildren[nid] ?? []
    if (kids.length === 0) return

    let kidsTotal = 0
    kids.forEach((child, idx) => {
      kidsTotal += subtreeH[child.id]
      if (idx + 1 < kids.length) {
        const hasGrand =
          (childrenMap[child.id]?.length ?? 0) > 0 ||
          (childrenMap[kids[idx + 1].id]?.length ?? 0) > 0
        kidsTotal += hasGrand ? SUBTREE_GAP_Y : SIBLING_GAP_Y
      }
    })

    let cursorY = topY + (span - kidsTotal) / 2
    kids.forEach((child, idx) => {
      place(child.id, cursorY)
      const childPos = nodeById[child.id]
      if (childPos) {
        const sx = item.x + item.width
        const sy = item.y + item.height / 2
        const tx = childPos.x
        const ty = childPos.y + childPos.height / 2
        const cx = sx + (tx - sx) * 0.52
        edges.push({
          id: `${item.node.id}__${childPos.node.id}`,
          fromId: item.node.id,
          toId: childPos.node.id,
          sx,
          sy,
          tx,
          ty,
          pathD: `M ${sx} ${sy} C ${cx} ${sy}, ${cx} ${ty}, ${tx} ${ty}`,
          branchKind: childPos.branchKind,
        })
      }
      const hasGrand =
        idx + 1 < kids.length &&
        ((childrenMap[child.id]?.length ?? 0) > 0 ||
          (childrenMap[kids[idx + 1].id]?.length ?? 0) > 0)
      cursorY += subtreeH[child.id] + (hasGrand ? SUBTREE_GAP_Y : SIBLING_GAP_Y)
    })
  }

  place(root.id, CANVAS_PADDING)

  let maxRight = 0
  let maxBottom = totalTreeH + CANVAS_PADDING * 2
  for (const p of positioned) {
    maxRight = Math.max(maxRight, p.x + p.width + CANVAS_PADDING)
    maxBottom = Math.max(maxBottom, p.y + p.height + CANVAS_PADDING)
  }

  return {
    nodes: positioned,
    nodeById,
    edges,
    bounds: {
      width: Math.max(480, Math.ceil(maxRight)),
      height: Math.max(360, Math.ceil(maxBottom)),
    },
  }
}

// ---------- Pure Tree Mutation & Navigation Helpers ----------

function cloneNodes(tree: MindmapTree): Record<string, MindmapNode> {
  const out: Record<string, MindmapNode> = {}
  for (const [k, v] of Object.entries(tree.nodes)) {
    out[k] = {
      ...v,
      attachedRefs: [...(v.attachedRefs ?? [])],
      evidence: v.evidence ? { ...v.evidence } : null,
    }
  }
  return out
}

function makeNodeId(prefix = 'n_usr'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`
}

function normalizeChildOrders(nodes: Record<string, MindmapNode>, parentId: string): void {
  const siblings = Object.values(nodes)
    .filter((n) => n.parentId === parentId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  siblings.forEach((s, idx) => {
    nodes[s.id] = { ...s, order: idx }
  })
}

export function addChildNode(
  tree: MindmapTree,
  parentId: string,
  partial: Partial<MindmapNode> = {},
): { tree: MindmapTree; createdId: string } {
  const parent = tree.nodes[parentId]
  if (!parent) return { tree, createdId: '' }
  const nodes = cloneNodes(tree)
  const siblings = Object.values(nodes).filter((n) => n.parentId === parentId)
  const createdId = partial.id || makeNodeId()
  const inheritedKind =
    partial.kind ?? (parent.kind === 'root' ? 'method' : parent.kind)
  nodes[parentId] = { ...nodes[parentId], collapsed: false }
  nodes[createdId] = {
    id: createdId,
    parentId,
    order: siblings.length,
    title: partial.title ?? '新分支节点',
    summary: partial.summary ?? '',
    kind: inheritedKind,
    provenance: partial.provenance ?? 'user',
    userLocked: partial.userLocked ?? true,
    collapsed: false,
    readState: partial.readState ?? 'unread',
    pageStart: partial.pageStart ?? parent.pageStart ?? null,
    pageEnd: partial.pageEnd ?? parent.pageEnd ?? null,
    evidence: partial.evidence ?? null,
    attachedRefs: partial.attachedRefs ?? [],
  }
  return { tree: { ...tree, nodes }, createdId }
}

export function addSiblingNode(
  tree: MindmapTree,
  nodeId: string,
  partial: Partial<MindmapNode> = {},
): { tree: MindmapTree; createdId: string } {
  const target = tree.nodes[nodeId]
  if (!target || !target.parentId) {
    return addChildNode(tree, tree.rootId, partial)
  }
  const nodes = cloneNodes(tree)
  const parentId = target.parentId
  const siblings = Object.values(nodes)
    .filter((n) => n.parentId === parentId)
    .sort((a, b) => a.order - b.order)
  const createdId = partial.id || makeNodeId()
  const insertAt = siblings.findIndex((s) => s.id === nodeId) + 1
  siblings.forEach((s, idx) => {
    nodes[s.id] = { ...s, order: idx >= insertAt ? idx + 1 : idx }
  })
  nodes[createdId] = {
    id: createdId,
    parentId,
    order: insertAt,
    title: partial.title ?? '同级节点',
    summary: partial.summary ?? '',
    kind: partial.kind ?? target.kind,
    provenance: partial.provenance ?? 'user',
    userLocked: partial.userLocked ?? true,
    collapsed: false,
    readState: partial.readState ?? 'unread',
    pageStart: partial.pageStart ?? target.pageStart ?? null,
    pageEnd: partial.pageEnd ?? target.pageEnd ?? null,
    evidence: partial.evidence ?? null,
    attachedRefs: partial.attachedRefs ?? [],
  }
  return { tree: { ...tree, nodes }, createdId }
}

export function updateNode(
  tree: MindmapTree,
  nodeId: string,
  patch: Partial<MindmapNode>,
  options: { markUserEdit?: boolean } = {},
): MindmapTree {
  const cur = tree.nodes[nodeId]
  if (!cur) return tree
  const markEdit =
    options.markUserEdit ??
    (patch.title !== undefined || patch.summary !== undefined || patch.kind !== undefined)
  const nodes = cloneNodes(tree)
  nodes[nodeId] = {
    ...cur,
    ...patch,
    ...(markEdit
      ? {
          userLocked: patch.userLocked ?? true,
          provenance: cur.provenance === 'note' ? 'note' : 'user',
        }
      : {}),
  }
  return { ...tree, nodes }
}

export function deleteNodeSubtree(tree: MindmapTree, nodeId: string): MindmapTree {
  if (nodeId === tree.rootId || !tree.nodes[nodeId]) return tree
  const nodes = cloneNodes(tree)
  const parentId = nodes[nodeId].parentId
  const toDelete = new Set<string>()
  const queue = [nodeId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (toDelete.has(cur)) continue
    toDelete.add(cur)
    for (const n of Object.values(nodes)) {
      if (n.parentId === cur) queue.push(n.id)
    }
  }
  for (const id of toDelete) {
    delete nodes[id]
  }
  if (parentId && nodes[parentId]) {
    normalizeChildOrders(nodes, parentId)
  }
  return { ...tree, nodes }
}

export function isDescendant(tree: MindmapTree, ancestorId: string, candidateId: string): boolean {
  let cur: string | null = candidateId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true
    seen.add(cur)
    cur = tree.nodes[cur]?.parentId ?? null
  }
  return false
}

export function reparentNode(
  tree: MindmapTree,
  dragId: string,
  targetParentId: string,
): MindmapTree | null {
  if (
    dragId === tree.rootId ||
    !tree.nodes[dragId] ||
    !tree.nodes[targetParentId] ||
    dragId === targetParentId
  ) {
    return null
  }
  // Prevent cycles: cannot drop a node onto one of its own descendants
  if (isDescendant(tree, dragId, targetParentId)) {
    return null
  }

  const nodes = cloneNodes(tree)
  const oldParent = nodes[dragId].parentId
  const targetKids = Object.values(nodes).filter((n) => n.parentId === targetParentId)
  nodes[targetParentId] = { ...nodes[targetParentId], collapsed: false }
  nodes[dragId] = {
    ...nodes[dragId],
    parentId: targetParentId,
    order: targetKids.length,
    userLocked: true,
    provenance: nodes[dragId].provenance === 'note' ? 'note' : 'user',
  }
  if (oldParent && nodes[oldParent]) {
    normalizeChildOrders(nodes, oldParent)
  }
  normalizeChildOrders(nodes, targetParentId)
  return { ...tree, nodes }
}

export function toggleCollapseNode(tree: MindmapTree, nodeId: string): MindmapTree {
  const cur = tree.nodes[nodeId]
  if (!cur) return tree
  const nodes = cloneNodes(tree)
  nodes[nodeId] = { ...cur, collapsed: !cur.collapsed }
  return { ...tree, nodes }
}

export function setAllCollapsed(tree: MindmapTree, collapsed: boolean): MindmapTree {
  const nodes = cloneNodes(tree)
  const hasChildren = new Set(
    Object.values(nodes)
      .map((n) => n.parentId)
      .filter((pid): pid is string => Boolean(pid)),
  )
  for (const [id, n] of Object.entries(nodes)) {
    if (id !== tree.rootId && hasChildren.has(id)) {
      nodes[id] = { ...n, collapsed }
    } else if (id === tree.rootId && !collapsed) {
      nodes[id] = { ...n, collapsed: false }
    }
  }
  return { ...tree, nodes }
}

export function attachRefToNode(
  tree: MindmapTree,
  nodeId: string,
  ref: MindmapAttachedRef,
): MindmapTree {
  const cur = tree.nodes[nodeId]
  if (!cur) return tree
  if (cur.attachedRefs.some((r) => r.type === ref.type && r.id === ref.id)) {
    return tree
  }
  const nodes = cloneNodes(tree)
  nodes[nodeId] = {
    ...cur,
    userLocked: true,
    attachedRefs: [...cur.attachedRefs, ref],
    pageStart: cur.pageStart ?? ref.pageNum ?? null,
    pageEnd: cur.pageEnd ?? ref.pageNum ?? null,
  }
  return { ...tree, nodes }
}

export function detachRefFromNode(
  tree: MindmapTree,
  nodeId: string,
  refType: MindmapAttachedRef['type'],
  refId: string,
): MindmapTree {
  const cur = tree.nodes[nodeId]
  if (!cur) return tree
  const nodes = cloneNodes(tree)
  nodes[nodeId] = {
    ...cur,
    userLocked: true,
    attachedRefs: cur.attachedRefs.filter((r) => !(r.type === refType && r.id === refId)),
  }
  return { ...tree, nodes }
}

export function getAncestorIds(tree: MindmapTree, nodeId: string | null): Set<string> {
  const set = new Set<string>()
  let cur = nodeId
  while (cur && !set.has(cur) && tree.nodes[cur]) {
    set.add(cur)
    cur = tree.nodes[cur].parentId
  }
  return set
}

export function findNodesForPage(tree: MindmapTree, pageNum: number): MindmapNode[] {
  if (!pageNum || pageNum < 1) return []
  const depthOf = (id: string): number => {
    let d = 0
    let cur: string | null = id
    const seen = new Set<string>()
    while (cur && cur !== tree.rootId && !seen.has(cur) && tree.nodes[cur]) {
      seen.add(cur)
      cur = tree.nodes[cur].parentId
      d += 1
    }
    return d
  }

  const scored: { node: MindmapNode; score: number; depth: number }[] = []
  for (const node of Object.values(tree.nodes)) {
    if (node.id === tree.rootId) continue
    const evPage = node.evidence?.pageNum ?? null
    const pStart = node.pageStart ?? evPage
    const pEnd = node.pageEnd ?? pStart
    if (evPage === pageNum) {
      scored.push({ node, score: 3, depth: depthOf(node.id) })
    } else if (pStart && pEnd && pageNum >= pStart && pageNum <= pEnd) {
      const span = Math.max(1, pEnd - pStart + 1)
      scored.push({ node, score: span === 1 ? 2 : 1 / span, depth: depthOf(node.id) })
    }
  }

  scored.sort((a, b) => b.score - a.score || b.depth - a.depth || a.node.order - b.node.order)
  return scored.map((s) => s.node)
}

export type NodeFilterKind = 'all' | 'notes' | 'formula' | 'unverified'

// Walk in outline order, including descendants hidden by saved folds.
export function searchMindmap(tree: MindmapTree, query: string, kind: NodeFilterKind, source?: MindmapTree) {
  const q = query.trim().toLowerCase()
  if (!q && kind === 'all') return null
  const children = buildChildrenMap(tree)
  const hits = new Set<string>()
  const visited = new Set<string>()
  const pending = [tree.rootId]
  while (pending.length) {
    const id = pending.pop()!
    const n = tree.nodes[id]
    if (!n || visited.has(id)) continue
    visited.add(id)
    const kids = children[id] ?? []
    for (let i = kids.length - 1; i >= 0; i--) pending.push(kids[i].id)
    if (kind === 'notes' && !n.attachedRefs.length && n.provenance !== 'note') continue
    if (kind === 'formula' && n.kind !== 'formula' && !n.title.includes('$') && !n.summary.includes('$')) continue
    if (kind === 'unverified' && !(n.evidence && !n.evidence.verified && n.provenance === 'ai')) continue
    const pages = [n.evidence?.pageNum, n.pageStart, ...n.attachedRefs.map(r => r.pageNum)]
    const page = /^(?:p\.?\s*|第\s*)?(\d+)\s*页?$/.exec(q)
    if (page && pages.includes(Number(page[1]))) hits.add(id)
    else if ((!page || /^\d+$/.test(q)) && [n.title, n.summary, n.evidence?.quote,
      ...n.attachedRefs.map(r => r.label), source?.nodes[id]?.title].join(' ').toLowerCase().includes(q)) hits.add(id)
  }
  return hits
}

export function revealSearchPath(tree: MindmapTree, id: string | null): MindmapTree {
  if (!id) return tree
  const folded = [...getAncestorIds(tree, id)].filter(key => key !== id && tree.nodes[key].collapsed)
  if (!folded.length) return tree
  const nodes = { ...tree.nodes }
  for (const key of folded) nodes[key] = { ...nodes[key], collapsed: false }
  return { ...tree, nodes }
}
