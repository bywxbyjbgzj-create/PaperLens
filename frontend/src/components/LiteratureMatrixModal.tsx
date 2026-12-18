import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { api, consumeSseJsonEvents } from '../api/client'
import { useI18n } from '../i18n'
import type {
  LiteratureMatrix,
  MatrixCell,
  MatrixColumn,
  MatrixPreset,
  MatrixSummaryItem,
  Paper,
} from '../types'
import { MathText } from './MathText'

interface LiteratureMatrixModalProps {
  open: boolean
  onClose: () => void
  initialPaperIds: string[]
  initialCollectionId?: string | null
  initialTitle: string
  allPapers: Paper[]
  summaryModelLabel: string
  onJumpToPaperPage: (paperId: string, pageNum: number) => void
  onToast: (msg: string) => void
}

type MatrixExtractEvent =
  | { type: 'start'; totalPapers: number }
  | {
      type: 'paper_done'
      paperId: string
      index: number
      total: number
      cells: MatrixCell[]
    }
  | {
      type: 'paper_error'
      paperId: string
      index: number
      total: number
      error: string
    }
  | { type: 'done'; matrix: LiteratureMatrix | null }

function isPredominantlyEnglish(text: string): boolean {
  const s = (text || '').trim()
  if (!s) return false
  const latin = (s.match(/[A-Za-z]/g) || []).length
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  return latin >= 20 && cjk / latin < 0.12
}

function sanitizeMatrixText(raw: string): string {
  let s = (raw || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/g, ' ')
    .replace(/(\d)\s*×\s*(\d)/g, '$1×$2')
    .trim()
  let inDisplay = false
  let displayOpen = -1
  let inInline = false
  let inlineOpen = -1
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\\' && i + 1 < s.length) {
      i += 1
      continue
    }
    if (s[i] === '$' && s[i + 1] === '$') {
      if (inDisplay) {
        inDisplay = false
        displayOpen = -1
      } else if (!inInline) {
        inDisplay = true
        displayOpen = i
      }
      i += 1
      continue
    }
    if (s[i] === '$' && !inDisplay) {
      if (inInline) {
        inInline = false
        inlineOpen = -1
      } else {
        inInline = true
        inlineOpen = i
      }
    }
  }
  if (inDisplay && displayOpen >= 0) {
    s = s.slice(0, displayOpen).trim()
  } else if (inInline && inlineOpen >= 0) {
    s = s.slice(0, inlineOpen).trim()
  }
  return s
}

export function LiteratureMatrixModal({
  open,
  onClose,
  initialPaperIds,
  initialCollectionId = null,
  initialTitle,
  allPapers,
  summaryModelLabel,
  onJumpToPaperPage,
  onToast,
}: LiteratureMatrixModalProps) {
  const { lang, bi, presetName, presetDesc, matrixColLabel, matrixSourceLabel } = useI18n()
  const [presets, setPresets] = useState<MatrixPreset[]>([])
  const [savedList, setSavedList] = useState<MatrixSummaryItem[]>([])
  const [matrix, setMatrix] = useState<LiteratureMatrix | null>(null)
  const [loading, setLoading] = useState(false)
  const [expandCells, setExpandCells] = useState(false)
  const [showRawEnglish, setShowRawEnglish] = useState(false)

  // Editing title / adding columns / managing papers / export menu
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [addingColOpen, setAddingColOpen] = useState(false)
  const [newColLabel, setNewColLabel] = useState('')
  const [newColPrompt, setNewColPrompt] = useState('')
  const [editingColId, setEditingColId] = useState<string | null>(null)
  const [editColLabel, setEditColLabel] = useState('')
  const [papersPickerOpen, setPapersPickerOpen] = useState(false)
  const [paperFilterQ, setPaperFilterQ] = useState('')
  const [exportOpen, setExportOpen] = useState(false)

  // Selected cell inspector drawer
  const [selectedCellKey, setSelectedCellKey] = useState<{
    paperId: string
    columnId: string
  } | null>(null)
  const [cellValDraft, setCellValDraft] = useState('')
  const [cellPageDraft, setCellPageDraft] = useState('')
  const [cellQuoteDraft, setCellQuoteDraft] = useState('')
  const [savingCell, setSavingCell] = useState(false)

  // Extraction streaming state
  const [extractingMode, setExtractingMode] = useState<'offline' | 'ai' | null>(null)
  const [extractProgress, setExtractProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  })
  const abortRef = useRef<AbortController | null>(null)

  const cellMap = useMemo(() => {
    const m = new Map<string, MatrixCell>()
    for (const c of matrix?.cells ?? []) {
      m.set(`${c.paperId}::${c.columnId}`, c)
    }
    return m
  }, [matrix?.cells])

  const rawEnglishOfflineCount = useMemo(() => {
    if (!matrix?.cells) return 0
    return matrix.cells.filter(
      (c) => c.source === 'offline' && c.value !== '—' && isPredominantlyEnglish(c.value),
    ).length
  }, [matrix?.cells])

  const loadMatrixById = async (mid: string) => {
    setLoading(true)
    try {
      const full = await api.getMatrix(mid)
      setMatrix(full)
      setSelectedCellKey(null)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载矩阵失败')
    } finally {
      setLoading(false)
    }
  }

  const createFreshMatrix = async (
    name: string,
    presetId: string,
    paperIds: string[],
    colId: string | null,
  ) => {
    setLoading(true)
    try {
      const created = await api.createMatrix({
        name,
        collectionId: colId,
        presetId,
        paperIds,
      })
      setMatrix(created)
      setSelectedCellKey(null)
      const lst = await api.listMatrices()
      setSavedList(lst.items ?? [])
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建对比矩阵失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort()
      setExtractingMode(null)
      setExportOpen(false)
      setAddingColOpen(false)
      setPapersPickerOpen(false)
      setSelectedCellKey(null)
      return
    }

    let cancelled = false
    setLoading(true)
    Promise.all([api.getMatrixPresets(), api.listMatrices()])
      .then(async ([pRes, lRes]) => {
        if (cancelled) return
        setPresets(pRes.presets ?? [])
        const list = lRes.items ?? []
        setSavedList(list)

        const baseName = initialTitle ? `${initialTitle} · 文献对比` : '文献横向对比矩阵'
        const candidates = (
          initialCollectionId
            ? list.filter((item) => item.collectionId === initialCollectionId)
            : list.filter((item) => !item.collectionId && item.name === baseName)
        ).slice().sort((a, b) => {
          const fillDiff = (b.filledCellCount > 0 ? 1 : 0) - (a.filledCellCount > 0 ? 1 : 0)
          if (fillDiff !== 0) return fillDiff
          return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
        })
        if (candidates.length > 0) {
          const full = await api.getMatrix(candidates[0].id)
          if (!cancelled) setMatrix(full)
        } else {
          const targetIds =
            initialPaperIds.length > 0
              ? initialPaperIds
              : allPapers.slice(0, 8).map((p) => p.id)
          const created = await api.createMatrix({
            name: baseName,
            collectionId: initialCollectionId,
            presetId: 'general',
            paperIds: targetIds,
          })
          if (!cancelled) {
            setMatrix(created)
            const freshList = await api.listMatrices()
            if (!cancelled) setSavedList(freshList.items ?? [])
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          onToast(err instanceof Error ? err.message : '初始化对比矩阵失败')
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [open])

  // Sync inspector draft when clicking a cell
  useEffect(() => {
    if (!selectedCellKey) return
    const existing = cellMap.get(`${selectedCellKey.paperId}::${selectedCellKey.columnId}`)
    setCellValDraft(existing && existing.value !== '—' ? existing.value : '')
    setCellPageDraft(existing?.pageNum ? String(existing.pageNum) : '')
    setCellQuoteDraft(existing?.quote ?? '')
  }, [selectedCellKey?.paperId, selectedCellKey?.columnId])

  if (!open) return null

  const runExtraction = async (
    mode: 'offline' | 'ai',
    opts?: { paperIds?: string[]; force?: boolean },
  ) => {
    if (!matrix || extractingMode) return
    if (matrix.papers.length === 0 || matrix.columns.length === 0) {
      onToast('请先添加至少 1 篇论文与 1 个对比维度')
      return
    }

    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl

    setExtractingMode(mode)
    const targetCount = opts?.paperIds?.length ?? matrix.papers.length
    setExtractProgress({ done: 0, total: targetCount })

    let errors = 0
    await consumeSseJsonEvents<MatrixExtractEvent>(
      `/api/matrices/${encodeURIComponent(matrix.id)}/extract`,
      {
        mode,
        paperIds: opts?.paperIds ?? null,
        force: Boolean(opts?.force),
        overwriteManual: false,
        language: lang,
      },
      (evt) => {
        if (evt.type === 'start') {
          setExtractProgress({ done: 0, total: evt.totalPapers })
        } else if (evt.type === 'paper_done') {
          setExtractProgress({ done: evt.index, total: evt.total })
          if (evt.cells && evt.cells.length > 0) {
            setMatrix((prev) => {
              if (!prev) return prev
              const map = new Map(prev.cells.map((c) => [`${c.paperId}::${c.columnId}`, c]))
              for (const c of evt.cells) {
                map.set(`${c.paperId}::${c.columnId}`, c)
              }
              return { ...prev, cells: Array.from(map.values()) }
            })
          }
        } else if (evt.type === 'paper_error') {
          errors += 1
          setExtractProgress({ done: evt.index, total: evt.total })
        } else if (evt.type === 'done' && evt.matrix) {
          setMatrix(evt.matrix)
          void api.listMatrices().then((r) => setSavedList(r.items ?? [])).catch(() => {})
        }
      },
      (errMsg) => {
        onToast(errMsg)
      },
      ctrl.signal,
    )

    setExtractingMode(null)
    if (!ctrl.signal.aborted) {
      onToast(
        mode === 'offline'
          ? bi(
              '已完成离线规则快速填充（含原文页码与依据句）',
              'Offline rule-based extraction finished with source page anchors',
            )
          : errors > 0
            ? bi(
                `AI 抽取完成（${errors} 篇出错，已保留其余结果）`,
                `AI extraction finished (${errors} failed, remaining saved)`,
              )
            : bi(
                '已完成 AI 严谨抽取与逐页原文核验',
                'Grounded AI extraction and page verification completed',
              ),
      )
    }
  }

  const handleApplyPreset = async (preset: MatrixPreset) => {
    if (!matrix) return
    const hasFilled = matrix.cells.some((c) => c.source !== 'empty' && c.value !== '—')
    if (
      hasFilled &&
      !window.confirm(`切换到「${preset.name}」将替换当前列模板，确定继续吗？`)
    ) {
      return
    }
    try {
      const updated = await api.updateMatrix(matrix.id, {
        presetId: preset.id,
        columns: preset.columns,
      })
      setMatrix(updated)
      setSelectedCellKey(null)
      onToast(`已应用「${preset.name}」预设列`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '切换预设失败')
    }
  }

  const handleAddColumn = async () => {
    if (!matrix) return
    const label = newColLabel.trim()
    if (!label) return
    const col: MatrixColumn = {
      id: `col-${Date.now().toString(36)}`,
      key: `custom_${Date.now().toString(36)}`,
      label,
      prompt: newColPrompt.trim() || label,
    }
    try {
      const updated = await api.updateMatrix(matrix.id, {
        columns: [...matrix.columns, col],
      })
      setMatrix(updated)
      setNewColLabel('')
      setNewColPrompt('')
      setAddingColOpen(false)
      onToast(`已添加列「${label}」`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '添加列失败')
    }
  }

  const handleRenameColumn = async (colId: string) => {
    if (!matrix) return
    const lbl = editColLabel.trim()
    setEditingColId(null)
    if (!lbl) return
    const nextCols = matrix.columns.map((c) => (c.id === colId ? { ...c, label: lbl } : c))
    try {
      const updated = await api.updateMatrix(matrix.id, { columns: nextCols })
      setMatrix(updated)
    } catch {
      onToast('修改列名失败')
    }
  }

  const handleDeleteColumn = async (colId: string) => {
    if (!matrix || matrix.columns.length <= 1) {
      onToast('矩阵至少需保留 1 个对比维度')
      return
    }
    try {
      const updated = await api.updateMatrix(matrix.id, {
        columns: matrix.columns.filter((c) => c.id !== colId),
      })
      setMatrix(updated)
      if (selectedCellKey?.columnId === colId) setSelectedCellKey(null)
    } catch {
      onToast('删除列失败')
    }
  }

  const handleTogglePaperInMatrix = async (pid: string) => {
    if (!matrix) return
    const exists = matrix.paperIds.includes(pid)
    const nextIds = exists
      ? matrix.paperIds.filter((id) => id !== pid)
      : [...matrix.paperIds, pid]
    try {
      const updated = await api.updateMatrix(matrix.id, { paperIds: nextIds })
      setMatrix(updated)
      if (exists && selectedCellKey?.paperId === pid) setSelectedCellKey(null)
    } catch {
      onToast('更新论文清单失败')
    }
  }

  const handleSaveManualCell = async () => {
    if (!matrix || !selectedCellKey) return
    setSavingCell(true)
    const parsedPage = parseInt(cellPageDraft.trim(), 10)
    try {
      const saved = await api.patchMatrixCell(matrix.id, {
        paperId: selectedCellKey.paperId,
        columnId: selectedCellKey.columnId,
        value: cellValDraft.trim() || '—',
        pageNum: !Number.isNaN(parsedPage) && parsedPage > 0 ? parsedPage : null,
        quote: cellQuoteDraft.trim(),
        verified: true,
      })
      setMatrix((prev) => {
        if (!prev) return prev
        const rest = prev.cells.filter(
          (c) => !(c.paperId === saved.paperId && c.columnId === saved.columnId),
        )
        return { ...prev, cells: [...rest, saved] }
      })
      onToast('已保存人工修订结果（重抽时受保护）')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存单元格失败')
    } finally {
      setSavingCell(false)
    }
  }

  const handleMarkVerified = async () => {
    if (!matrix || !selectedCellKey) return
    try {
      const saved = await api.patchMatrixCell(matrix.id, {
        paperId: selectedCellKey.paperId,
        columnId: selectedCellKey.columnId,
        verified: true,
      })
      setMatrix((prev) => {
        if (!prev) return prev
        const rest = prev.cells.filter(
          (c) => !(c.paperId === saved.paperId && c.columnId === saved.columnId),
        )
        return { ...prev, cells: [...rest, saved] }
      })
      onToast('已标记为人工核验通过')
    } catch {
      onToast('更新核验状态失败')
    }
  }

  const handleDownloadExport = (fmt: 'md' | 'csv') => {
    if (!matrix) return
    const url = api.getMatrixExportUrl(matrix.id, fmt)
    const a = document.createElement('a')
    a.href = url
    a.download = `${matrix.name}.${fmt}`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setExportOpen(false)
    onToast(fmt === 'csv' ? '正在导出 Excel CSV（UTF-8 BOM）…' : '正在导出 Markdown 表格与原文依据…')
  }

  const handleDeleteCurrentMatrix = async () => {
    if (!matrix) return
    if (!window.confirm(`确定删除对比矩阵「${matrix.name}」吗？`)) return
    try {
      await api.deleteMatrix(matrix.id)
      const lRes = await api.listMatrices()
      const items = lRes.items ?? []
      setSavedList(items)
      if (items.length > 0) {
        await loadMatrixById(items[0].id)
      } else {
        await createFreshMatrix('新建文献对比矩阵', 'general', initialPaperIds, initialCollectionId)
      }
      onToast('已删除对比矩阵')
    } catch {
      onToast('删除矩阵失败')
    }
  }

  const selectedCell = selectedCellKey
    ? cellMap.get(`${selectedCellKey.paperId}::${selectedCellKey.columnId}`)
    : undefined
  const selectedPaper = selectedCellKey
    ? matrix?.papers.find((p) => p.id === selectedCellKey.paperId)
    : undefined
  const selectedCol = selectedCellKey
    ? matrix?.columns.find((c) => c.id === selectedCellKey.columnId)
    : undefined

  const filteredCandidatePapers = allPapers.filter((p) => {
    const q = paperFilterQ.trim().toLowerCase()
    if (!q) return true
    return (
      p.title.toLowerCase().includes(q) ||
      p.authors.some((a) => a.toLowerCase().includes(q)) ||
      (p.venue?.toLowerCase().includes(q) ?? false)
    )
  })

  return (
    <div
      data-matrix-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-[85] flex items-center justify-center p-3 sm:p-5 backdrop-blur-[2px]"
      style={{ backgroundColor: 'rgba(24, 21, 18, 0.45)' }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-bubble w-[96vw] max-w-[1440px] h-[88vh] rounded-2xl flex flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--modal-shadow)',
        }}
      >
        {/* Top Modal Header */}
        <div
          className="px-4 py-3 flex flex-wrap items-center justify-between gap-2.5 shrink-0"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderBottom: '1px solid var(--border-soft)',
          }}
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Table2 className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            {editingTitle && matrix ? (
              <input
                type="text"
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => {
                  setEditingTitle(false)
                  if (titleDraft.trim() && titleDraft.trim() !== matrix.name) {
                    void api.updateMatrix(matrix.id, { name: titleDraft.trim() }).then(setMatrix)
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                  if (e.key === 'Escape') setEditingTitle(false)
                }}
                className="px-2 py-1 rounded-lg text-sm font-semibold outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--text-primary)',
                }}
              />
            ) : (
              <button
                onClick={() => {
                  if (!matrix) return
                  setTitleDraft(matrix.name)
                  setEditingTitle(true)
                }}
                title={bi('点击重命名矩阵', 'Click to rename matrix')}
                className="font-editorial text-base font-semibold flex items-center gap-1.5 cursor-pointer hover:opacity-80 truncate max-w-[260px]"
              >
                <span className="truncate">{matrix?.name ?? bi('文献横向对比矩阵', 'Literature Matrix')}</span>
                <Pencil className="w-3 h-3 opacity-55 shrink-0" />
              </button>
            )}

            {/* Saved Matrix Switcher */}
            {savedList.length > 0 && (
              <select
                value={matrix?.id ?? ''}
                onChange={(e) => {
                  if (e.target.value) void loadMatrixById(e.target.value)
                }}
                className="px-2 py-1 rounded-lg text-xs outline-none cursor-pointer max-w-[190px] truncate"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
                title={bi('切换已保存的对比矩阵', 'Switch saved matrix')}
              >
                {savedList.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} ({item.paperCount} {bi('篇', 'papers')})
                  </option>
                ))}
              </select>
            )}

            <button
              onClick={() =>
                void createFreshMatrix(
                  `${bi('新建对比', 'New Matrix')} · ${new Date().toLocaleDateString()}`,
                  matrix?.presetId ?? 'general',
                  initialPaperIds.length > 0 ? initialPaperIds : allPapers.slice(0, 6).map((p) => p.id),
                  initialCollectionId,
                )
              }
              title={bi('新建一张空白对比矩阵', 'Create new comparison matrix')}
              className="px-2 py-1 rounded-lg text-xs flex items-center gap-1 cursor-pointer hover:opacity-85"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{bi('新建', 'New')}</span>
            </button>

            {matrix && (
              <button
                onClick={() => void handleDeleteCurrentMatrix()}
                title={bi('删除当前矩阵', 'Delete current matrix')}
                className="p-1.5 rounded-lg cursor-pointer hover:opacity-80"
                style={{ color: 'var(--text-muted)' }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 ml-auto relative">
            <button
              data-matrix-offline-btn="true"
              onClick={() => void runExtraction('offline')}
              disabled={!matrix || Boolean(extractingMode)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
              title={bi(
                '不消耗 AI Token：优先复用已有中文导读，未做导读的英文论文标记待提炼',
                'Zero AI tokens: reuse Chinese guides & PDF anchors without heavy AI calls',
              )}
            >
              {extractingMode === 'offline' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" style={{ color: 'var(--text-secondary)' }} />
              )}
              <span>
                {extractingMode === 'offline'
                  ? `${bi('离线填充', 'Filling')} (${extractProgress.done}/${extractProgress.total})`
                  : bi('离线快填', 'Offline Quick Fill')}
              </span>
            </button>

            {extractingMode === 'ai' ? (
              <button
                type="button"
                data-matrix-ai-btn="true"
                onClick={() => abortRef.current?.abort()}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>
                  {bi('停止提炼', 'Stop')} ({extractProgress.done}/{extractProgress.total})
                </span>
              </button>
            ) : (
              <button
                type="button"
                data-matrix-ai-btn="true"
                onClick={() => void runExtraction('ai')}
                disabled={!matrix || Boolean(extractingMode)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)' }}
                title={bi(
                  `使用「${summaryModelLabel}」结合原文页码严格提炼中文对比结论与依据句`,
                  `Extract with ${summaryModelLabel} using strict page-grounded quote verification`,
                )}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{bi('AI 中文提炼', 'AI Extract')}</span>
              </button>
            )}

            <div className="relative">
              <button
                onClick={() => setExportOpen((v) => !v)}
                disabled={!matrix}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Download className="w-3.5 h-3.5" />
                <span>{bi('导出', 'Export')}</span>
                <ChevronDown className="w-3 h-3" />
              </button>
              {exportOpen && (
                <div
                  className="animate-bubble absolute right-0 top-9 z-40 w-[176px] p-1 rounded-xl text-xs space-y-0.5"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border)',
                    boxShadow: 'var(--popover-shadow)',
                  }}
                >
                  <button
                    onClick={() => handleDownloadExport('md')}
                    className="w-full px-2.5 py-1.5 rounded-lg text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                  >
                    {bi('Markdown 表格 (.md)', 'Markdown Table (.md)')}
                  </button>
                  <button
                    onClick={() => handleDownloadExport('csv')}
                    className="w-full px-2.5 py-1.5 rounded-lg text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                  >
                    {bi('Excel 表格 (.csv)', 'Excel / CSV (.csv)')}
                  </button>
                </div>
              )}
            </div>

            <button
              onClick={onClose}
              className="p-1.5 rounded-lg cursor-pointer hover:opacity-75"
              style={{ color: 'var(--text-muted)' }}
              title={bi('关闭对比矩阵', 'Close matrix')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Secondary Sleek Toolbar: Presets, Add Column, Manage Papers, Provenance Legend */}
        <div
          className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0 relative"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-soft)',
          }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] mr-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi('领域预设：', 'Preset:')}
            </span>
            {presets.map((pr) => {
              const active = matrix?.presetId === pr.id
              return (
                <button
                  key={pr.id}
                  onClick={() => void handleApplyPreset(pr)}
                  title={presetDesc(pr.id, pr.description)}
                  className="px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  {presetName(pr.id, pr.name)}
                </button>
              )
            })}

            <span className="h-3.5 w-px mx-1" style={{ backgroundColor: 'var(--border)' }} />

            <button
              onClick={() => {
                setPapersPickerOpen(false)
                setAddingColOpen((v) => !v)
              }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: addingColOpen ? 'var(--accent-soft)' : 'var(--bg-surface)',
                border: `1px solid ${addingColOpen ? 'var(--accent-border)' : 'var(--border)'}`,
                color: addingColOpen ? 'var(--accent)' : 'var(--text-primary)',
              }}
            >
              <Plus className="w-3 h-3" />
              <span>{bi('自定义列', 'Add Column')}</span>
            </button>

            <button
              onClick={() => {
                setAddingColOpen(false)
                setPapersPickerOpen((v) => !v)
              }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: papersPickerOpen ? 'var(--accent-soft)' : 'var(--bg-surface)',
                border: `1px solid ${papersPickerOpen ? 'var(--accent-border)' : 'var(--border)'}`,
                color: papersPickerOpen ? 'var(--accent)' : 'var(--text-primary)',
              }}
            >
              <Users className="w-3 h-3" />
              <span>{bi('增减论文', 'Papers')} ({matrix?.papers.length ?? 0})</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--status-ok)' }} />
              {bi('原文已核验', 'Verified')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--status-warn)' }} />
              {bi('待人工核验', 'Needs Review')}
            </span>
            <span>{bi('点击 [P.x] 直接跳至原页核对', 'Click [P.x] to jump straight to source page')}</span>
            <button
              type="button"
              data-matrix-expand-toggle="true"
              onClick={() => setExpandCells((v) => !v)}
              className="px-2 py-0.5 rounded-md font-medium cursor-pointer transition-colors"
              style={{
                backgroundColor: expandCells ? 'var(--accent-soft)' : 'var(--bg-surface)',
                border: `1px solid ${expandCells ? 'var(--accent-border)' : 'var(--border)'}`,
                color: expandCells ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              {expandCells ? bi('紧凑显示', 'Compact') : bi('展开全文', 'Expand')}
            </button>
          </div>

          {/* Inline Add Column Bar */}
          {addingColOpen && (
            <div
              className="animate-bubble w-full mt-1 p-2.5 rounded-xl flex flex-wrap items-center gap-2"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <input
                type="text"
                autoFocus
                value={newColLabel}
                onChange={(e) => setNewColLabel(e.target.value)}
                placeholder={bi('新列名称（如：损失函数 / 开源地址）', 'Column name (e.g. Loss / Code URL)')}
                className="w-52 px-2.5 py-1 rounded-lg text-xs outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              />
              <input
                type="text"
                value={newColPrompt}
                onChange={(e) => setNewColPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAddColumn()
                }}
                placeholder={bi(
                  '抽取要求说明（可选，用于指导离线/AI 提取）',
                  'Extraction instruction / keywords (optional)',
                )}
                className="flex-1 min-w-[200px] px-2.5 py-1 rounded-lg text-xs outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              />
              <button
                onClick={() => void handleAddColumn()}
                className="px-3 py-1 rounded-lg text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                {bi('添加列', 'Add')}
              </button>
              <button
                onClick={() => setAddingColOpen(false)}
                className="px-2 py-1 text-xs cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
              >
                {bi('取消', 'Cancel')}
              </button>
            </div>
          )}

          {/* Papers Picker Dropdown */}
          {papersPickerOpen && matrix && (
            <div
              className="animate-bubble w-full mt-1 p-2.5 rounded-xl space-y-2"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <div className="flex items-center gap-2">
                <div
                  className="flex-1 flex items-center gap-1.5 px-2.5 py-1 rounded-lg"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <Search className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  <input
                    type="text"
                    value={paperFilterQ}
                    onChange={(e) => setPaperFilterQ(e.target.value)}
                    placeholder={bi('搜索库内论文加入或移出当前对比表…', 'Search library papers to include or remove…')}
                    className="flex-1 bg-transparent outline-none text-xs"
                  />
                </div>
                <button
                  onClick={() => setPapersPickerOpen(false)}
                  className="px-2.5 py-1 rounded-lg text-xs cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {bi('完成', 'Done')}
                </button>
              </div>
              <div className="max-h-40 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                {filteredCandidatePapers.slice(0, 60).map((p) => {
                  const checked = matrix.paperIds.includes(p.id)
                  return (
                    <button
                      key={p.id}
                      onClick={() => void handleTogglePaperInMatrix(p.id)}
                      className="px-2.5 py-1.5 rounded-lg text-left text-xs flex items-center gap-2 cursor-pointer transition-colors"
                      style={{
                        backgroundColor: checked ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                        border: `1px solid ${checked ? 'var(--accent-border)' : 'var(--border)'}`,
                        color: checked ? 'var(--accent)' : 'var(--text-primary)',
                      }}
                    >
                      <span className="w-4 h-4 rounded flex items-center justify-center shrink-0 border border-[var(--border)]">
                        {checked && <Check className="w-3 h-3" />}
                      </span>
                      <span className="truncate">{p.shortTitle || p.title}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {/* Mixed-language notice when raw English offline excerpts exist under zh-CN UI */}
        {lang === 'zh-CN' && rawEnglishOfflineCount > 0 && (
          <div
            data-matrix-mixed-lang-banner="true"
            className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] shrink-0"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderBottom: '1px solid var(--border-soft)',
              color: 'var(--text-secondary)',
            }}
          >
            <span>
              当前有 <strong>{rawEnglishOfflineCount}</strong> 格尚缺中文导读（离线模式下已隐藏英文长句，可一键转为中文结论，亦保留页码锚点）。
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-matrix-raw-en-toggle="true"
                onClick={() => setShowRawEnglish((v) => !v)}
                className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                style={{
                  backgroundColor: showRawEnglish ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  border: `1px solid ${showRawEnglish ? 'var(--accent-border)' : 'var(--border)'}`,
                  color: showRawEnglish ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                {showRawEnglish ? '隐藏英文原句' : '预览英文原句'}
              </button>
              <button
                type="button"
                data-matrix-refill-offline-btn="true"
                disabled={!matrix || Boolean(extractingMode)}
                onClick={() => void runExtraction('offline', { force: true })}
                className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                重刷离线
              </button>
              <button
                type="button"
                data-matrix-upgrade-ai-btn="true"
                disabled={!matrix || Boolean(extractingMode)}
                onClick={() => void runExtraction('ai')}
                className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                AI 统一提炼中文
              </button>
            </div>
          </div>
        )}

        {/* Main Table Area */}
        <div className="flex-1 min-h-0 overflow-auto relative">
          {loading ? (
            <div className="h-full flex flex-col items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
              <span>{bi('正在加载对比矩阵…', 'Loading comparison matrix…')}</span>
            </div>
          ) : !matrix || matrix.papers.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center gap-2.5 p-8 text-center">
              <Table2 className="w-8 h-8 opacity-45" style={{ color: 'var(--accent)' }} />
              <div className="text-sm font-medium">
                {bi('当前对比矩阵暂无待对比文献', 'No papers in this matrix yet')}
              </div>
              <p className="text-xs max-w-md m-0" style={{ color: 'var(--text-muted)' }}>
                {bi(
                  '点击上方「增减论文」从文献库选取要横向对比的多篇论文，支持零 AI 离线填充或 AI 逐页核验抽取。',
                  'Click "Papers" above to add papers for side-by-side offline rule fill or grounded AI extraction.',
                )}
              </p>
            </div>
          ) : (
            <table className="w-full border-collapse text-left">
              <thead className="sticky top-0 z-20" style={{ backgroundColor: 'var(--bg-surface)' }}>
                <tr style={{ borderBottom: '1px solid var(--border)' }}>
                  <th
                    className="sticky left-0 z-30 w-[240px] min-w-[210px] px-3.5 py-2.5 text-xs font-semibold"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderRight: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {bi('论文', 'Paper')} ({matrix.papers.length})
                  </th>
                  {matrix.columns.map((col) => (
                    <th
                      key={col.id}
                      className="min-w-[220px] max-w-[340px] px-3 py-2.5 text-xs font-semibold group align-top"
                      style={{
                        borderRight: '1px solid var(--border-soft)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {editingColId === col.id ? (
                        <input
                          type="text"
                          autoFocus
                          value={editColLabel}
                          onChange={(e) => setEditColLabel(e.target.value)}
                          onBlur={() => void handleRenameColumn(col.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleRenameColumn(col.id)
                            if (e.key === 'Escape') setEditingColId(null)
                          }}
                          className="w-full px-1.5 py-0.5 rounded text-xs outline-none"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            border: '1px solid var(--accent-border)',
                          }}
                        />
                      ) : (
                        <div className="flex items-start justify-between gap-1.5">
                          <span title={col.prompt}>{matrixColLabel(col.id, col.label)}</span>
                          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                            <button
                              onClick={() => {
                                setEditingColId(col.id)
                                setEditColLabel(col.label)
                              }}
                              title={bi('重命名列', 'Rename column')}
                              className="p-0.5 rounded cursor-pointer hover:opacity-75"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() => void handleDeleteColumn(col.id)}
                              title={bi('删除该列', 'Delete column')}
                              className="p-0.5 rounded cursor-pointer hover:opacity-75"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrix.papers.map((p) => (
                  <tr
                    key={p.id}
                    className="group/row"
                    style={{ borderBottom: '1px solid var(--border-soft)' }}
                  >
                    <td
                      className="sticky left-0 z-10 w-[240px] min-w-[210px] px-3.5 py-3 align-top"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        borderRight: '1px solid var(--border)',
                      }}
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <button
                          onClick={() => onJumpToPaperPage(p.id, 1)}
                          className="text-left text-[12.5px] font-semibold leading-snug line-clamp-2 cursor-pointer hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                          title={p.title}
                        >
                          {p.shortTitle || p.title}
                        </button>
                        <button
                          onClick={() => void handleTogglePaperInMatrix(p.id)}
                          title={bi('从对比表移出该论文', 'Remove paper from matrix')}
                          className="opacity-0 group-hover/row:opacity-100 p-0.5 rounded cursor-pointer shrink-0"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                      <div className="mt-1 text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                        {p.authors[0] || bi('未知作者', 'Unknown')} · {p.year}
                        {p.venue ? ` · ${p.venue}` : ''}
                      </div>
                    </td>

                    {matrix.columns.map((col) => {
                      const cell = cellMap.get(`${p.id}::${col.id}`)
                      const isSelected =
                        selectedCellKey?.paperId === p.id &&
                        selectedCellKey?.columnId === col.id
                      const isEmpty = !cell || cell.source === 'empty' || cell.value === '—'
                      const isRawEnExcerpt =
                        !isEmpty &&
                        lang === 'zh-CN' &&
                        cell.source === 'offline' &&
                        isPredominantlyEnglish(cell.value)

                      return (
                        <td
                          key={col.id}
                          data-matrix-cell={`${p.id}::${col.id}`}
                          onClick={() => setSelectedCellKey({ paperId: p.id, columnId: col.id })}
                          className="min-w-[220px] max-w-[340px] px-3 py-2.5 align-top cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                          style={{
                            borderRight: '1px solid var(--border-soft)',
                            backgroundColor: isSelected ? 'var(--accent-soft)' : undefined,
                          }}
                        >
                          {isEmpty ? (
                            <div className="text-xs py-1" style={{ color: 'var(--text-muted)' }}>
                              —
                            </div>
                          ) : isRawEnExcerpt && !showRawEnglish ? (
                            <div
                              data-matrix-pending-ai="true"
                              className="py-1 space-y-1.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span
                                  className="text-[11.5px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  待 AI 提炼中文
                                </span>
                                <button
                                  type="button"
                                  data-matrix-cell-ai-btn="true"
                                  disabled={Boolean(extractingMode)}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void runExtraction('ai', { paperIds: [p.id] })
                                  }}
                                  className="px-2 py-0.5 rounded-md text-[10.5px] font-medium cursor-pointer disabled:opacity-50"
                                  style={{
                                    backgroundColor: 'var(--accent-soft)',
                                    border: '1px solid var(--accent-border)',
                                    color: 'var(--accent)',
                                  }}
                                >
                                  提炼此行
                                </button>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {cell.pageNum && (
                                  <button
                                    data-matrix-page-jump="true"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onJumpToPaperPage(p.id, cell.pageNum!)
                                    }}
                                    title={bi(`跳转到原文第 ${cell.pageNum} 页核对`, `Jump to page ${cell.pageNum}`)}
                                    className="px-1.5 py-0.5 rounded text-[10.5px] font-mono-code font-medium cursor-pointer hover:opacity-85"
                                    style={{
                                      backgroundColor: 'var(--bg-canvas)',
                                      border: '1px solid var(--border)',
                                      color: 'var(--accent)',
                                    }}
                                  >
                                    [P.{cell.pageNum}]
                                  </button>
                                )}
                                <span
                                  data-matrix-source-badge={cell.source}
                                  className="text-[10px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  已锁定英文原文页
                                </span>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1.5">
                              <div
                                className={
                                  expandCells
                                    ? 'whitespace-pre-wrap'
                                    : 'max-h-[108px] overflow-hidden'
                                }
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <MathText
                                  compactBlocks
                                  text={sanitizeMatrixText(cell.value)}
                                  className="text-[12.5px] leading-[1.6] font-editorial break-words [overflow-wrap:anywhere]"
                                />
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {cell.pageNum && (
                                  <button
                                    data-matrix-page-jump="true"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onJumpToPaperPage(p.id, cell.pageNum!)
                                    }}
                                    title={bi(`跳转到原文第 ${cell.pageNum} 页核对`, `Jump to page ${cell.pageNum}`)}
                                    className="px-1.5 py-0.5 rounded text-[10.5px] font-mono-code font-medium cursor-pointer hover:opacity-85"
                                    style={{
                                      backgroundColor: 'var(--bg-canvas)',
                                      border: '1px solid var(--border)',
                                      color: 'var(--accent)',
                                    }}
                                  >
                                    [P.{cell.pageNum}]
                                  </button>
                                )}
                                <span
                                  data-matrix-source-badge={cell.source}
                                  className="inline-flex items-center gap-1 text-[10px]"
                                  style={{
                                    color:
                                      cell.source === 'ai_unverified' || isRawEnExcerpt
                                        ? 'var(--status-warn)'
                                        : cell.verified
                                          ? 'var(--status-ok)'
                                          : 'var(--text-muted)',
                                  }}
                                >
                                  <span
                                    className="w-1.5 h-1.5 rounded-full"
                                    style={{
                                      backgroundColor:
                                        cell.source === 'ai_unverified' || isRawEnExcerpt
                                          ? 'var(--status-warn)'
                                          : cell.verified
                                            ? 'var(--status-ok)'
                                            : 'var(--text-muted)',
                                    }}
                                  />
                                  {isRawEnExcerpt ? '离线·原文摘录' : matrixSourceLabel(cell.source)}
                                </span>
                              </div>
                            </div>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Bottom Evidence & Manual Edit Drawer (Shown ONLY when a cell is clicked) */}
        {selectedCellKey && selectedPaper && selectedCol && (
          <div
            data-matrix-inspector="true"
            className="animate-bubble px-4 py-3 shrink-0 space-y-2.5 text-xs"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderTop: '1px solid var(--border)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-semibold truncate max-w-[300px]">
                  {selectedPaper.shortTitle}
                </span>
                <span style={{ color: 'var(--text-muted)' }}>·</span>
                <span className="font-medium" style={{ color: 'var(--accent)' }}>
                  {matrixColLabel(selectedCol.id, selectedCol.label)}
                </span>
                {selectedCell && selectedCell.source !== 'empty' && (
                  <span
                    className="px-2 py-0.5 rounded-full text-[10.5px] inline-flex items-center gap-1"
                    style={{
                      backgroundColor: selectedCell.verified
                        ? 'var(--badge-l2-bg)'
                        : 'var(--accent-soft)',
                      color: selectedCell.verified ? 'var(--badge-l2-fg)' : 'var(--status-warn)',
                    }}
                  >
                    {selectedCell.verified ? (
                      <CheckCircle2 className="w-3 h-3" />
                    ) : (
                      <AlertTriangle className="w-3 h-3" />
                    )}
                    {selectedCell.source === 'manual'
                      ? bi('人工锁定', 'Locked (Manual)')
                      : selectedCell.verified
                        ? bi('已匹配原文页', 'Quote matched on page')
                        : bi('引文未精确匹配，建议点页码复核', 'Quote not exact — review source page')}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {selectedCell?.pageNum && (
                  <button
                    onClick={() => onJumpToPaperPage(selectedPaper.id, selectedCell.pageNum!)}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }}
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>
                      {bi(`跳至第 ${selectedCell.pageNum} 页核对原文`, `Jump to P.${selectedCell.pageNum}`)}
                    </span>
                  </button>
                )}
                {selectedCell && !selectedCell.verified && selectedCell.value !== '—' && (
                  <button
                    onClick={() => void handleMarkVerified()}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--badge-l2-bg)',
                      color: 'var(--badge-l2-fg)',
                    }}
                  >
                    {bi('标记已核验', 'Mark Verified')}
                  </button>
                )}
                <button
                  onClick={() =>
                    void runExtraction('offline', { paperIds: [selectedPaper.id], force: true })
                  }
                  disabled={Boolean(extractingMode)}
                  className="px-2 py-1 rounded-lg text-[11px] cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {bi('重抽此篇(离线)', 'Re-fill Row (Offline)')}
                </button>
                <button
                  type="button"
                  data-matrix-row-ai-btn="true"
                  onClick={() =>
                    void runExtraction('ai', { paperIds: [selectedPaper.id], force: true })
                  }
                  disabled={Boolean(extractingMode)}
                  className="px-2 py-1 rounded-lg text-[11px] cursor-pointer disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  {bi('重抽此篇(AI)', 'Re-extract Row (AI)')}
                </button>
                <button
                  onClick={() => setSelectedCellKey(null)}
                  className="p-1 rounded cursor-pointer hover:opacity-75"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {selectedCell && selectedCell.source !== 'empty' && selectedCell.value !== '—' && (
              <div
                className="p-2.5 rounded-lg grid grid-cols-1 lg:grid-cols-2 gap-2.5 text-xs"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                <div className="space-y-1 min-w-0">
                  <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    {bi('公式 / 结论渲染预览', 'Rendered Conclusion')}
                  </div>
                  <MathText
                    compactBlocks
                    text={sanitizeMatrixText(selectedCell.value)}
                    className="font-editorial text-[12px] leading-[1.55] break-words [overflow-wrap:anywhere]"
                  />
                </div>
                {selectedCell.quote && (
                  <div className="space-y-1 min-w-0">
                    <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                      {bi('依据原文片段', 'Rendered Quote')}
                    </div>
                    <MathText
                      compactBlocks
                      text={sanitizeMatrixText(selectedCell.quote)}
                      className="font-editorial text-[11.5px] leading-[1.55] break-words [overflow-wrap:anywhere]"
                    />
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5">
              <div className="lg:col-span-5 space-y-1">
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {bi('提炼结论（留空或填 — 表示未提及）', 'Summary Value (leave blank or — if unmentioned)')}
                </span>
                <textarea
                  rows={2}
                  value={cellValDraft}
                  onChange={(e) => setCellValDraft(e.target.value)}
                  placeholder={bi('输入提炼结论…', 'Enter extracted conclusion…')}
                  className="w-full px-2.5 py-1.5 rounded-lg text-xs outline-none resize-none"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              <div className="lg:col-span-5 space-y-1">
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {bi('原文逐字依据句（防编造锚点）', 'Verbatim Evidence Quote')}
                </span>
                <textarea
                  rows={2}
                  value={cellQuoteDraft}
                  onChange={(e) => setCellQuoteDraft(e.target.value)}
                  placeholder={bi('来自 PDF 原文的原句…', 'Exact quote from source PDF…')}
                  className="w-full px-2.5 py-1.5 rounded-lg text-xs font-editorial outline-none resize-none"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                />
              </div>

              <div className="lg:col-span-2 flex flex-col justify-between gap-1.5">
                <label className="space-y-1">
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {bi('页码 [P.x]', 'Page [P.x]')}
                  </span>
                  <input
                    type="text"
                    value={cellPageDraft}
                    onChange={(e) => setCellPageDraft(e.target.value)}
                    placeholder={bi('如 4', 'e.g. 4')}
                    className="w-full px-2.5 py-1 rounded-lg text-xs font-mono-code outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </label>
                <button
                  data-matrix-save-cell="true"
                  onClick={() => void handleSaveManualCell()}
                  disabled={savingCell}
                  className="w-full py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {savingCell ? bi('保存中…', 'Saving…') : bi('保存人工修订', 'Save Manual Edit')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
