import type { Collection, Paper } from '../types'

export const SYSTEM_COLLECTION_IDS = new Set([
  'col-all',
  'col-inbox',
  'col-key-papers',
  'col-to-read',
  'col-bookmarked-pages',
  'col-trash',
])

export function getPaperCollectionIds(paper: Paper): string[] {
  if (Array.isArray(paper.collectionIds)) {
    return paper.collectionIds.filter((c) => c && !SYSTEM_COLLECTION_IDS.has(c))
  }
  return paper.collectionId && !SYSTEM_COLLECTION_IDS.has(paper.collectionId)
    ? [paper.collectionId]
    : []
}

export function isPaperInInbox(paper: Paper): boolean {
  const cids = getPaperCollectionIds(paper)
  if (cids.length === 0) return true
  return cids.length === 1 && cids[0] === 'col-zotero-root'
}

export function getDescendantIds(collections: Collection[], colId: string): string[] {
  const children = collections.filter((c) => c.parentId === colId)
  return [colId, ...children.flatMap((c) => getDescendantIds(collections, c.id))]
}

export function getCollectionPath(collections: Collection[], colId: string): string {
  if (colId === 'col-all') return '全部文献'
  if (colId === 'col-inbox') return '待整理'
  if (colId === 'col-key-papers') return '关键论文'
  if (colId === 'col-to-read') return '待读论文'
  if (colId === 'col-bookmarked-pages') return '已设页书签'
  if (colId === 'col-trash') return '回收站'

  const byId = new Map(collections.map((c) => [c.id, c]))
  const parts: string[] = []
  let curr: string | null | undefined = colId
  const seen = new Set<string>()
  while (curr && !seen.has(curr)) {
    seen.add(curr)
    const node = byId.get(curr)
    if (!node) break
    parts.unshift(node.name)
    curr = node.parentId
  }
  return parts.join(' / ') || '未命名文件夹'
}

export function countUniquePapersInCollection(
  collections: Collection[],
  papers: Paper[],
  colId: string,
): number {
  if (colId === 'col-all') return papers.length
  if (colId === 'col-inbox') return papers.filter((p) => isPaperInInbox(p)).length
  if (colId === 'col-key-papers') return papers.filter((p) => Boolean(p.isKeyPaper)).length
  if (colId === 'col-to-read') return papers.filter((p) => Boolean(p.isToRead)).length
  if (colId === 'col-bookmarked-pages') {
    return papers.filter((p) => (p.pageBookmarkCount ?? 0) > 0).length
  }
  const allowed = new Set(getDescendantIds(collections, colId))
  const uniqueIds = new Set<string>()
  for (const p of papers) {
    const cids = getPaperCollectionIds(p)
    if (cids.some((c) => allowed.has(c))) {
      uniqueIds.add(p.id)
    }
  }
  return uniqueIds.size
}

export function flattenCollectionsWithDepth(
  collections: Collection[],
): Array<{ col: Collection; depth: number; path: string }> {
  const realCols = collections.filter((c) => !SYSTEM_COLLECTION_IDS.has(c.id))
  const childrenMap = new Map<string | null, Collection[]>()
  for (const c of realCols) {
    const pid = c.parentId && !SYSTEM_COLLECTION_IDS.has(c.parentId) ? c.parentId : null
    const list = childrenMap.get(pid) ?? []
    list.push(c)
    childrenMap.set(pid, list)
  }
  const out: Array<{ col: Collection; depth: number; path: string }> = []
  const walk = (parentId: string | null, depth: number, prefix: string[]) => {
    for (const c of childrenMap.get(parentId) ?? []) {
      const nextParts = [...prefix, c.name]
      out.push({ col: c, depth, path: nextParts.join(' / ') })
      walk(c.id, depth + 1, nextParts)
    }
  }
  walk(null, 0, [])
  return out
}

export function paperMatchesCollectionFilter(
  paper: Paper,
  collections: Collection[],
  activeCollectionId: string,
): boolean {
  if (activeCollectionId === 'col-all') return true
  if (activeCollectionId === 'col-inbox') return isPaperInInbox(paper)
  if (activeCollectionId === 'col-key-papers') return Boolean(paper.isKeyPaper)
  if (activeCollectionId === 'col-to-read') return Boolean(paper.isToRead)
  if (activeCollectionId === 'col-bookmarked-pages') return (paper.pageBookmarkCount ?? 0) > 0
  const allowed = new Set(getDescendantIds(collections, activeCollectionId))
  return getPaperCollectionIds(paper).some((c) => allowed.has(c))
}
