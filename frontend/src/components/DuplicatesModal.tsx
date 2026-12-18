import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, CopyCheck, FileText, GitMerge, Loader2, X } from 'lucide-react'
import { api, type BootstrapResponse } from '../api/client'
import { useI18n } from '../i18n'
import type { Collection, DuplicateGroup } from '../types'
import { getCollectionPath, getPaperCollectionIds } from '../utils/collections'

interface DuplicatesModalProps {
  isOpen: boolean
  onClose: () => void
  collections: Collection[]
  onMerged: (bootstrap: BootstrapResponse, summaryMsg: string) => void
}

export function DuplicatesModal({
  isOpen,
  onClose,
  collections,
  onMerged,
}: DuplicatesModalProps) {
  const { bi } = useI18n()
  const [groups, setGroups] = useState<DuplicateGroup[]>([])
  const [selectedKeep, setSelectedKeep] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [mergingGroupId, setMergingGroupId] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState('')

  const loadDuplicates = useCallback(async () => {
    if (!isOpen) return
    setLoading(true)
    setErrorMsg('')
    try {
      const res = await api.listDuplicates()
      const list = res.groups || []
      setGroups(list)
      const defaults: Record<string, string> = {}
      for (const g of list) {
        defaults[g.groupId] = g.recommendedKeepId || g.papers[0]?.id || ''
      }
      setSelectedKeep(defaults)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '扫描重复文献失败')
    } finally {
      setLoading(false)
    }
  }, [isOpen])

  useEffect(() => {
    void loadDuplicates()
  }, [loadDuplicates])

  if (!isOpen) return null

  const handleMergeGroup = async (group: DuplicateGroup) => {
    const keepId = selectedKeep[group.groupId] || group.recommendedKeepId
    const dropIds = group.papers.map((p) => p.id).filter((id) => id !== keepId)
    if (!keepId || dropIds.length === 0) return

    setMergingGroupId(group.groupId)
    setErrorMsg('')
    try {
      const res = await api.mergePapers(keepId, dropIds)
      onMerged(res.bootstrap, `已合并重复文献《${res.paper.shortTitle || res.paper.title}》`)
      await loadDuplicates()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '合并重复文献失败')
    } finally {
      setMergingGroupId(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2">
            <CopyCheck className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <h2 className="text-[15px] font-semibold">
              {bi('重复文献检测与安全合并', 'Duplicate Detection & Safe Merge')}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 transition-colors hover:opacity-75"
            style={{ color: 'var(--text-muted)' }}
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {errorMsg && (
            <div
              className="rounded-lg border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border)',
              }}
            >
              {errorMsg}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-14 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="h-4 w-4 animate-spin" style={{ color: 'var(--accent)' }} />
              {bi(
                '正在比对哈希、arXiv ID、DOI 与标题...',
                'Comparing file hashes, arXiv IDs, DOIs, and titles...',
              )}
            </div>
          ) : groups.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-14 text-center">
              <CheckCircle2 className="h-8 w-8" style={{ color: 'var(--accent)' }} />
              <p className="text-[13.5px] font-medium">{bi('未发现重复文献', 'No duplicates found')}</p>
              <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                {bi(
                  '所有条目的文件哈希、arXiv ID、DOI 和标题均已保持唯一。',
                  'All papers have unique file hashes, arXiv IDs, DOIs, and titles.',
                )}
              </p>
            </div>
          ) : (
            groups.map((group) => {
              const keepId = selectedKeep[group.groupId] || group.recommendedKeepId
              const isMerging = mergingGroupId === group.groupId
              return (
                <div
                  key={group.groupId}
                  className="overflow-hidden rounded-xl border"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <div
                    className="flex items-center justify-between border-b px-4 py-2.5"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border)',
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="rounded-md px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {group.reason}
                      </span>
                      <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                        共 {group.papers.length} 条记录
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={isMerging}
                      onClick={() => void handleMergeGroup(group)}
                      className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      {isMerging ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <GitMerge className="h-3.5 w-3.5" />
                      )}
                      保留选中并合并
                    </button>
                  </div>

                  <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                    {group.papers.map((paper) => {
                      const isKeep = paper.id === keepId
                      const colPaths = getPaperCollectionIds(paper)
                        .map((id) => getCollectionPath(collections, id))
                        .filter(Boolean)
                      return (
                        <label
                          key={paper.id}
                          className="flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors"
                          style={{
                            backgroundColor: isKeep ? 'var(--bg-surface)' : 'transparent',
                          }}
                        >
                          <input
                            type="radio"
                            name={`keep-${group.groupId}`}
                            checked={isKeep}
                            onChange={() =>
                              setSelectedKeep((prev) => ({ ...prev, [group.groupId]: paper.id }))
                            }
                            className="mt-1 accent-[var(--accent)]"
                          />

                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13px] font-medium">{paper.title}</span>
                              <span
                                className="rounded px-1.5 py-0.5 text-[10px]"
                                style={{
                                  backgroundColor: 'var(--bg-elevated)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {paper.source === 'zotero' ? 'Zotero' : '本地'}
                              </span>
                              {paper.id === group.recommendedKeepId && (
                                <span
                                  className="rounded px-1.5 py-0.5 text-[10px]"
                                  style={{
                                    backgroundColor: 'var(--bg-elevated)',
                                    color: 'var(--accent)',
                                  }}
                                >
                                  推荐保留
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                              <span>
                                {paper.authors.slice(0, 2).join(', ') || '未知作者'} · {paper.year || '-'} ·{' '}
                                {paper.venue || '未标注来源'}
                              </span>
                              <span className="inline-flex items-center gap-1">
                                <FileText className="h-3 w-3" />
                                {paper.pdfUrl ? '有 PDF 全文' : '缺少 PDF'}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                              {colPaths.length > 0 ? (
                                colPaths.map((p) => (
                                  <span
                                    key={p}
                                    className="rounded border px-1.5 py-0.5"
                                    style={{
                                      backgroundColor: 'var(--bg-elevated)',
                                      borderColor: 'var(--border)',
                                      color: 'var(--text-secondary)',
                                    }}
                                  >
                                    {p}
                                  </span>
                                ))
                              ) : (
                                <span style={{ color: 'var(--text-muted)' }}>待整理</span>
                              )}
                            </div>
                          </div>
                        </label>
                      )
                    })}
                  </div>

                  <div
                    className="border-t px-4 py-2 text-[11px]"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    合并会保留所选主条目的信息，并把其余条目的所属文件夹、标签、公式笔记和 PDF 安全并入主条目，绝不删除 Zotero 原始磁盘文件。
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
