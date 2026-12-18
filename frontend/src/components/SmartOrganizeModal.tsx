import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BookmarkPlus,
  Check,
  FolderPlus,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react'
import { api, type BootstrapResponse } from '../api/client'
import type {
  ClassifyPreviewItem,
  ClassifyPreviewResponse,
  Collection,
  PaperUndoSnapshot,
} from '../types'
import { getCollectionPath } from '../utils/collections'
import { useI18n } from '../i18n'
import { CollectionPicker } from './CollectionPicker'

interface EditableDecision {
  checked: boolean
  collectionIds: string[]
  folderPaths: string[]
  tags: string[]
  manualFolderEdit: boolean
  rememberRule: boolean
  ruleKeyword: string
  editingFolder: boolean
}

interface SmartOrganizeModalProps {
  isOpen: boolean
  onClose: () => void
  paperIds: string[]
  scopeLabel?: string
  collections: Collection[]
  onApplied: (
    bootstrap: BootstrapResponse,
    summaryMsg: string,
    undoSnapshots: PaperUndoSnapshot[],
  ) => void
  onCreateCollection?: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onOpenRules?: () => void
}

export function SmartOrganizeModal({
  isOpen,
  onClose,
  paperIds,
  scopeLabel,
  collections,
  onApplied,
  onCreateCollection,
  onOpenRules,
}: SmartOrganizeModalProps) {
  const { bi } = useI18n()
  const [mode, setMode] = useState<'prefer_existing_or_create' | 'existing_only'>(
    'prefer_existing_or_create',
  )
  const [useAi, setUseAi] = useState(true)
  const [includeTags, setIncludeTags] = useState(true)
  const [skipOrganized, setSkipOrganized] = useState(true)
  const [preserveExistingFolders, setPreserveExistingFolders] = useState(true)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [preview, setPreview] = useState<ClassifyPreviewResponse | null>(null)
  const [approvedNewFolders, setApprovedNewFolders] = useState<string[]>([])
  const [decisions, setDecisions] = useState<Record<string, EditableDecision>>({})

  const wasOpenRef = useRef(false)
  const paperIdsRef = useRef(paperIds)
  paperIdsRef.current = paperIds
  const paperIdsKey = useMemo(() => paperIds.join(','), [paperIds])

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setSkipOrganized(true)
      setPreserveExistingFolders(true)
    }
    wasOpenRef.current = isOpen
  }, [isOpen])

  const loadPreview = useCallback(async () => {
    const targetIds = paperIdsRef.current
    if (!isOpen || targetIds.length === 0) return
    setLoading(true)
    setErrorMsg('')
    try {
      const res = await api.previewClassify({
        paperIds: targetIds,
        mode,
        useAi,
        includeTags: true,
        skipOrganized,
      })
      setPreview(res)
      setApprovedNewFolders(res.proposedNewFolders || [])
      const nextDecisions: Record<string, EditableDecision> = {}
      for (const item of res.items) {
        const hasSuggestion =
          item.matchedBy !== 'kept' &&
          (item.suggestedCollectionIds.length > 0 || item.suggestedPaths.length > 0)
        nextDecisions[item.paperId] = {
          checked: hasSuggestion,
          collectionIds: [...item.suggestedCollectionIds],
          folderPaths: [...item.suggestedPaths],
          tags: [...item.suggestedTags],
          manualFolderEdit: false,
          rememberRule: Boolean(item.rememberRule && item.suggestedKeyword),
          ruleKeyword: item.suggestedKeyword || '',
          editingFolder: false,
        }
      }
      setDecisions(nextDecisions)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '分类预览生成失败')
    } finally {
      setLoading(false)
    }
  }, [isOpen, paperIdsKey, mode, useAi, skipOrganized])

  useEffect(() => {
    if (!isOpen) return
    void loadPreview()
  }, [isOpen, loadPreview])

  if (!isOpen) return null

  const items: ClassifyPreviewItem[] = preview?.items || []
  const selectedCount = items.filter((item) => decisions[item.paperId]?.checked).length
  const rememberCount = items.filter(
    (item) =>
      decisions[item.paperId]?.checked &&
      decisions[item.paperId]?.rememberRule &&
      decisions[item.paperId]?.ruleKeyword.trim(),
  ).length

  const toggleNewFolderApproval = (folderPath: string) => {
    setApprovedNewFolders((prev) =>
      prev.includes(folderPath) ? prev.filter((p) => p !== folderPath) : [...prev, folderPath],
    )
  }

  const updateDecision = (paperId: string, patch: Partial<EditableDecision>) => {
    setDecisions((prev) => ({
      ...prev,
      [paperId]: {
        ...(prev[paperId] || {
          checked: false,
          collectionIds: [],
          folderPaths: [],
          tags: [],
          manualFolderEdit: false,
          rememberRule: false,
          ruleKeyword: '',
          editingFolder: false,
        }),
        ...patch,
      },
    }))
  }

  const handleApply = async () => {
    const payloadDecisions = items
      .filter((item) => decisions[item.paperId]?.checked)
      .map((item) => {
        const dec = decisions[item.paperId]
        return {
          paperId: item.paperId,
          collectionIds: dec.collectionIds,
          folderPaths: dec.folderPaths,
          tags: dec.tags,
          replaceFolders: dec.manualFolderEdit,
          rememberRule: dec.rememberRule,
          ruleKeyword: dec.ruleKeyword.trim() || undefined,
        }
      })

    if (payloadDecisions.length === 0) {
      setErrorMsg('请至少勾选 1 篇需要应用的论文。')
      return
    }

    setApplying(true)
    setErrorMsg('')
    try {
      const res = await api.applyClassify({
        decisions: payloadDecisions,
        approvedNewFolders,
        applyTags: includeTags,
        preserveExistingFolders,
      })
      const msg = `已整理 ${res.appliedCount} 篇论文${
        res.createdFoldersCount > 0 ? `，新建 ${res.createdFoldersCount} 个文件夹` : ''
      }${res.createdRulesCount > 0 ? `，记住 ${res.createdRulesCount} 条规则` : ''}`
      onApplied(res.bootstrap, msg, res.undoSnapshots || [])
      onClose()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '应用分类失败')
    } finally {
      setApplying(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5">
            <Sparkles className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <h2 className="text-[15px] font-semibold">{bi('智能整理', 'Smart Organize')}</h2>
            <span
              className="rounded-full px-2 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-secondary)',
              }}
            >
              {scopeLabel || bi(`${paperIds.length} 篇论文`, `${paperIds.length} papers`)}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {onOpenRules && (
              <button
                type="button"
                onClick={onOpenRules}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] transition-colors hover:opacity-85"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  color: 'var(--text-secondary)',
                }}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {bi('规则管理', 'Manage Rules')}
              </button>
            )}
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
        </div>

        {/* Options bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5 text-[12px]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border)',
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5">
              <span style={{ color: 'var(--text-muted)' }}>目录策略</span>
              <select
                value={mode}
                onChange={(e) =>
                  setMode(e.target.value as 'prefer_existing_or_create' | 'existing_only')
                }
                className="rounded-lg border px-2 py-1 text-[12px] outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="prefer_existing_or_create">优先匹配现有，必要时新建子目录</option>
                <option value="existing_only">仅归类到现有文件夹</option>
              </select>
            </div>

            <label
              className="flex cursor-pointer items-center gap-1.5 select-none"
              title="默认跳过已在文件夹中归类的论文，避免每次全部重新识别"
            >
              <input
                type="checkbox"
                data-smart-skip-organized="true"
                checked={skipOrganized}
                onChange={(e) => setSkipOrganized(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span style={{ color: 'var(--text-secondary)' }}>跳过已整理</span>
            </label>

            <label
              className="flex cursor-pointer items-center gap-1.5 select-none"
              title="应用归类时保留论文原有目录并在其基础上追加新目录"
            >
              <input
                type="checkbox"
                data-smart-preserve-folders="true"
                checked={preserveExistingFolders}
                onChange={(e) => setPreserveExistingFolders(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span style={{ color: 'var(--text-secondary)' }}>追加保留原目录</span>
            </label>

            <label className="flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={useAi}
                onChange={(e) => setUseAi(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span style={{ color: 'var(--text-secondary)' }}>启用 AI 语义分类</span>
            </label>

            <label className="flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={includeTags}
                onChange={(e) => setIncludeTags(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span style={{ color: 'var(--text-secondary)' }}>保留原标签并补充新标签</span>
            </label>
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadPreview()}
            className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition-colors disabled:opacity-50"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            重新分析
          </button>
        </div>

        {/* Notices & Proposed new folders */}
        {preview?.aiNotice && (
          <div
            className="border-b px-5 py-2 text-[12px]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {preview.aiNotice}
            {preview.aiModel ? `（模型：${preview.aiModel}）` : ''}
          </div>
        )}

        {preview && preview.proposedNewFolders.length > 0 && mode === 'prefer_existing_or_create' && (
          <div
            className="border-b px-5 py-2.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border)',
            }}
          >
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              <FolderPlus className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
              建议新建以下文件夹（勾选后将在应用时自动创建）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {preview.proposedNewFolders.map((folderPath) => {
                const approved = approvedNewFolders.includes(folderPath)
                return (
                  <button
                    key={folderPath}
                    type="button"
                    onClick={() => toggleNewFolderApproval(folderPath)}
                    className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition-colors"
                    style={{
                      backgroundColor: approved ? 'var(--bg-elevated)' : 'var(--bg-canvas)',
                      borderColor: approved ? 'var(--resize-active)' : 'var(--border)',
                      color: approved ? 'var(--text-primary)' : 'var(--text-muted)',
                    }}
                  >
                    <span
                      className="flex h-3.5 w-3.5 items-center justify-center rounded border"
                      style={{
                        borderColor: approved ? 'var(--accent)' : 'var(--border-strong)',
                        backgroundColor: approved ? 'var(--accent)' : 'transparent',
                        color: '#fff',
                      }}
                    >
                      {approved && <Check className="h-2.5 w-2.5" />}
                    </span>
                    <span>{folderPath}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Preview list */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="h-5 w-5 animate-spin" style={{ color: 'var(--accent)' }} />
              <span>正在分析文献主题并生成整理建议...</span>
            </div>
          ) : errorMsg ? (
            <div
              className="rounded-xl border p-4 text-[13px]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              {errorMsg}
            </div>
          ) : items.length === 0 ? (
            <div className="py-16 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              当前范围内没有待处理的论文。
            </div>
          ) : (
            <div className="space-y-2.5">
              {items.map((item) => {
                const dec = decisions[item.paperId]
                if (!dec) return null
                const targetLabels: string[] = [
                  ...dec.collectionIds.map((id) => getCollectionPath(collections, id)).filter(Boolean),
                  ...dec.folderPaths.filter(
                    (fp) =>
                      !dec.collectionIds.some(
                        (id) => getCollectionPath(collections, id).toLowerCase() === fp.toLowerCase(),
                      ),
                  ),
                ]
                const badgeText =
                  item.matchedBy === 'rule'
                    ? '离线规则'
                    : item.matchedBy === 'ai'
                      ? 'AI 建议'
                      : item.matchedBy === 'kept'
                        ? '已整理·跳过'
                        : '未自动匹配'

                return (
                  <div
                    key={item.paperId}
                    className={`rounded-xl border p-3 transition-colors ${
                      item.matchedBy === 'kept' && !dec.checked ? 'opacity-80' : ''
                    }`}
                    style={{
                      backgroundColor: dec.checked ? 'var(--bg-surface)' : 'var(--bg-canvas)',
                      borderColor: dec.checked ? 'var(--resize-active)' : 'var(--border)',
                    }}
                  >
                    <div className="flex items-start gap-3">
                      <input
                        type="checkbox"
                        checked={dec.checked}
                        onChange={(e) => updateDecision(item.paperId, { checked: e.target.checked })}
                        className="mt-1 accent-[var(--accent)]"
                      />

                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                            {item.title}
                          </span>
                          <span
                            className="rounded-md px-1.5 py-0.5 text-[10px]"
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              color:
                                item.matchedBy === 'none' || item.matchedBy === 'kept'
                                  ? 'var(--text-muted)'
                                  : 'var(--text-secondary)',
                            }}
                          >
                            {badgeText}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                          <span style={{ color: 'var(--text-muted)' }}>
                            当前：{item.currentPaths.length > 0 ? item.currentPaths.join('、') : '待整理'}
                          </span>
                          <span style={{ color: 'var(--text-muted)' }}>→</span>
                          {item.matchedBy === 'kept' && !dec.manualFolderEdit ? (
                            <span style={{ color: 'var(--text-muted)' }}>保持不变（已跳过）</span>
                          ) : targetLabels.length > 0 ? (
                            targetLabels.map((lbl) => (
                              <span
                                key={lbl}
                                className="rounded-md border px-2 py-0.5 text-[11px]"
                                style={{
                                  backgroundColor: 'var(--bg-elevated)',
                                  borderColor: 'var(--border)',
                                  color: 'var(--text-primary)',
                                }}
                              >
                                {lbl}
                              </span>
                            ))
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>暂不移动</span>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              updateDecision(item.paperId, { editingFolder: !dec.editingFolder })
                            }
                            className="ml-1 rounded px-1.5 py-0.5 text-[11px] hover:underline"
                            style={{ color: 'var(--accent)' }}
                          >
                            {dec.editingFolder ? '收起选择' : '调整文件夹'}
                          </button>
                        </div>

                        {dec.editingFolder && (
                          <div
                            className="mt-1.5 rounded-lg border p-2"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              borderColor: 'var(--border)',
                            }}
                          >
                            <CollectionPicker
                              collections={collections}
                              selectedIds={dec.collectionIds}
                              mode="multi"
                              onChange={(nextIds) =>
                                updateDecision(item.paperId, {
                                  collectionIds: nextIds,
                                  folderPaths: [],
                                  manualFolderEdit: true,
                                  checked: nextIds.length > 0 || dec.checked,
                                })
                              }
                              onCreateCollection={onCreateCollection}
                              onClose={() => updateDecision(item.paperId, { editingFolder: false })}
                            />
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
                          <div className="flex flex-wrap items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                            {item.reason && <span>{item.reason}</span>}
                            {(item.currentTags || []).map((t) => (
                              <span
                                key={`cur-${t}`}
                                title="已有标签（自动保留）"
                                className="rounded px-1.5 py-0.5 text-[10px]"
                                style={{
                                  backgroundColor: 'var(--bg-elevated)',
                                  border: '1px solid var(--border)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                #{t}
                              </span>
                            ))}
                            {includeTags &&
                              dec.tags.map((t) => (
                                <span
                                  key={`new-${t}`}
                                  title="建议补充的新标签"
                                  className="rounded px-1.5 py-0.5 text-[10px]"
                                  style={{
                                    backgroundColor: 'var(--accent-soft)',
                                    border: '1px solid var(--accent-border)',
                                    color: 'var(--accent)',
                                  }}
                                >
                                  +#{t}
                                </span>
                              ))}
                          </div>

                          {(dec.collectionIds.length > 0 || dec.folderPaths.length > 0) && (
                            <div className="flex items-center gap-1.5">
                              <label className="flex cursor-pointer items-center gap-1 select-none" style={{ color: 'var(--text-secondary)' }}>
                                <input
                                  type="checkbox"
                                  checked={dec.rememberRule}
                                  onChange={(e) =>
                                    updateDecision(item.paperId, { rememberRule: e.target.checked })
                                  }
                                  className="accent-[var(--accent)]"
                                />
                                <BookmarkPlus className="h-3 w-3" />
                                <span>记住为规则</span>
                              </label>
                              {dec.rememberRule && (
                                <input
                                  type="text"
                                  value={dec.ruleKeyword}
                                  onChange={(e) =>
                                    updateDecision(item.paperId, { ruleKeyword: e.target.value })
                                  }
                                  placeholder="关键词"
                                  className="w-28 rounded border px-1.5 py-0.5 text-[11px] outline-none"
                                  style={{
                                    backgroundColor: 'var(--bg-canvas)',
                                    borderColor: 'var(--border)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between border-t px-5 py-3"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border)',
          }}
        >
          <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            已选 <strong style={{ color: 'var(--text-primary)' }}>{selectedCount}</strong> /{' '}
            {items.length} 篇
            {(preview?.skippedOrganizedCount ?? 0) > 0
              ? ` · 已跳过 ${preview?.skippedOrganizedCount} 篇已整理`
              : ''}
            {approvedNewFolders.length > 0 && mode === 'prefer_existing_or_create'
              ? ` · 将新建 ${approvedNewFolders.length} 个文件夹`
              : ''}
            {rememberCount > 0 ? ` · 新增 ${rememberCount} 条离线规则` : ''}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border px-3.5 py-1.5 text-[12.5px] transition-colors"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={loading || applying || selectedCount === 0}
              onClick={() => void handleApply()}
              className="flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-[12.5px] font-medium text-white transition-opacity disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {applying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              应用归类建议
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
