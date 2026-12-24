import { BatchInstall } from './marketplace/BatchInstall'
import { trialItems, previewRequestFor } from './marketplace/trial'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  LibraryBig,
  FolderPlus,
  Layers3,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Globe,
  History,
  Link2,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { api, type BootstrapResponse } from '../api/client'
import type {
  CsvInspectResponse,
  PackPreview,
  PackRequest,
  Collection,
  FolderPackCandidate,
  FolderPackPreviewResponse,
  TermDomain,
  TermPack,
  TermPackCatalogResponse,
  TermPackSnapshot,
} from '../types'
import { useI18n } from '../i18n'
import { getCollectionPath } from '../utils/collections'
import { CollectionPicker } from './CollectionPicker'

import { Catalog, categoriesFor, type CatalogFilter } from './marketplace/Catalog'
import { Coverage } from './marketplace/Coverage'
import { CsvImportMapper } from './marketplace/CsvImportMapper'
import { PackDetail } from './marketplace/PackDetail'
import './marketplace/market.css'

interface TermPackMarketModalProps {
  papers: import('../types').Paper[]
  currentId?: string
  initialImport?: Record<string, unknown>
  isOpen: boolean
  onClose: () => void
  collections: Collection[]
  activeCollectionId: string
  onApplied: (bootstrap: BootstrapResponse, toastMsg: string) => void
  onTermPacksUpdated: (termPacks: TermPack[], msg?: string) => void
  onToast: (msg: string) => void
}

const DOMAIN_OPTIONS: TermDomain[] = [
  'AI / LLM',
  'CV & Multimodal',
  'Systems & GPU',
  'Optimization',
  'RL & Alignment',
  'Math',
  'Biology',
]

const RESOLUTION_STYLE: Record<
  FolderPackCandidate['resolution'],
  { label: string; bg: string; fg: string }
> = {
  authoritative_web: { label: '权威百科', bg: 'var(--badge-l2-bg)', fg: 'var(--badge-l2-fg)' },
  builtin_pack: { label: '预置词库', bg: 'var(--badge-l1-bg)', fg: 'var(--badge-l1-fg)' },
  paper_definition: { label: '论文原文', bg: 'var(--badge-l2-bg)', fg: 'var(--badge-l2-fg)' },
  existing_l1: { label: '已在本地库', bg: 'var(--bg-canvas)', fg: 'var(--text-muted)' },
  ai_draft: { label: 'AI 草稿（待核验）', bg: 'var(--badge-l3-bg)', fg: 'var(--badge-l3-fg)' },
  unresolved: { label: '待补充', bg: 'var(--bg-canvas)', fg: 'var(--text-muted)' },
}

export function TermPackMarketModal({
  papers, currentId,
  initialImport,
  isOpen,
  onClose,
  collections,
  activeCollectionId,
  onApplied,
  onTermPacksUpdated,
  onToast,
}: TermPackMarketModalProps) {
  const { bi } = useI18n()
  const [tab, setTab] = useState<'discover' | 'installed' | 'generate' | 'sources' | 'coverage'>('discover')
  const [analysisId, setAnalysisId] = useState(currentId || papers[0]?.id || '')
  const [catalog, setCatalog] = useState<TermPackCatalogResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyPackId, setBusyPackId] = useState<string | null>(null)

  // Discover filters & subscription UI
  const [categoryFilter, setCategoryFilter] = useState('')
  const [installedQuery, setInstalledQuery] = useState('')
  const [onlyImported, setOnlyImported] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>('all')
  const [showEmpty, setShowEmpty] = useState(false)
  const [error, setError] = useState('')
  const [directPackUrl, setDirectPackUrl] = useState('')
  const [regName, setRegName] = useState('')
  const [regUrl, setRegUrl] = useState('')
  const [addingReg, setAddingReg] = useState(false)
  const [refreshingRegId, setRefreshingRegId] = useState<string | null>(null)

  const [preview, setPreview] = useState<PackPreview | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [csvState, setCsvState] = useState<{ inspected: CsvInspectResponse; csvText: string } | null>(null)
  const [csvBusy, setCsvBusy] = useState(false)
  const [syncJobId, setSyncJobId] = useState<string | null>(null)
  const [syncJobText, setSyncJobText] = useState('')
  const [historyPackId, setHistoryPackId] = useState<string | null>(null)
  const [snapshotsByPack, setSnapshotsByPack] = useState<Record<string, TermPackSnapshot[]>>({})
  const [loadingHistoryId, setLoadingHistoryId] = useState<string | null>(null)
  const previewRequest = useRef(0)
  const imported = useRef(false)

  // Installed tab binding state
  const [editingBindPackId, setEditingBindPackId] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // Phase 2 Folder Generator state
  const [genFolderId, setGenFolderId] = useState<string | null>(() =>
    activeCollectionId && !['all', 'col-all', 'col-inbox', 'col-trash'].includes(activeCollectionId)
      ? activeCollectionId
      : null,
  )
  const [genFolderPickerOpen, setGenFolderPickerOpen] = useState(false)
  const [genDomainHint, setGenDomainHint] = useState<TermDomain>('AI / LLM')
  const [genMaxTerms, setGenMaxTerms] = useState(25)
  const [genUseOnline, setGenUseOnline] = useState(true)
  const [genLoading, setGenLoading] = useState(false)
  const [genPreview, setGenPreview] = useState<FolderPackPreviewResponse | null>(null)
  const [genItems, setGenItems] = useState<FolderPackCandidate[]>([])
  const [genPackName, setGenPackName] = useState('')
  const [genBindToFolder, setGenBindToFolder] = useState(false)
  const [genAiLoading, setGenAiLoading] = useState(false)
  const [genSaving, setGenSaving] = useState(false)

  const loadCatalog = useCallback(async (refresh = false) => {
    setLoading(true)
    setError('')
    try {
      const res = await api.getTermPackCatalog(refresh)
      setCatalog(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载术语包市场失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!isOpen) return
    void loadCatalog(false)
    if (activeCollectionId && !['all', 'col-all', 'col-inbox', 'col-trash'].includes(activeCollectionId)) {
      setGenFolderId(activeCollectionId)
    }
  }, [isOpen, activeCollectionId, loadCatalog])

  const allCatalogPacks = useMemo(() => catalog ? [
    ...catalog.official, ...trialItems(catalog.installed, catalog.officialConfigured).filter(t => !catalog.official.some(o => o.id === t.id)), ...catalog.builtIn, ...catalog.registries.flatMap(r => r.cachedPacks),
  ] : [], [catalog])
  const groups = useMemo(() => categoriesFor(catalog?.categories || [], allCatalogPacks), [catalog, allCatalogPacks])
  const installedPacks = catalog?.installed ?? []
  const visibleInstalled = installedPacks.filter(pack =>
    (!onlyImported || pack.sourceType === 'local_file') &&
    [pack.name, pack.author, pack.domain, pack.description].join(' ').toLowerCase().includes(installedQuery.trim().toLowerCase()))
  const unresolvedCount = genItems.filter((it) => it.resolution === 'unresolved').length

  const triggerDownloadExport = async (packId: string, filenameBase: string) => {
    try {
      const resp = await fetch(api.exportTermPackUrl(packId), { credentials: 'same-origin' })
      if (!resp.ok) {
        if (resp.status === 401) throw new Error('未授权 (401)，请重启应用以刷新访问令牌')
        throw new Error(`导出术语包失败 (${resp.status})`)
      }
      const blob = await resp.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${filenameBase}.paperlens-pack.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      onToast('已导出标准 .paperlens-pack.json 术语包')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导出失败')
    }
  }

  const openPreview = useCallback(async (source: PackRequest) => {
    const id = ++previewRequest.current
    setLoadingPreview(true)
    setError('')
    try {
      const result = await api.previewTermPack({ ...source, summaryOnly: source.registryId === 'official' })
      if (id === previewRequest.current) {
        setPreview(result)
        if (result.pack.integrity?.cached && source.registryId === 'official') {
          setCatalog(prev => prev && ({
            ...prev,
            official: prev.official.map(item => item.downloadUrl === source.remoteUrl
              ? { ...item, cached: true } : item),
          }))
        }
      }
    } catch (err) {
      if (id === previewRequest.current) setError(err instanceof Error ? err.message : '读取预览失败')
    } finally {
      if (id === previewRequest.current) setLoadingPreview(false)
    }
  }, [])

  useEffect(() => {
    if (initialImport && !imported.current) {
      imported.current = true
      void openPreview({ packData: initialImport })
    }
  }, [initialImport, openPreview])

  const handleImportPackFile = async (file: File) => {
    setError('')
    try {
      const text = await file.text()
      if (/\.csv$|\.tsv$/i.test(file.name)) {
        setCsvBusy(true)
        const inspected = await api.inspectCsvPack({ csvText: text, filename: file.name })
        setPreview(null)
        setCsvState({ inspected, csvText: text })
        return
      }
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      setCsvState(null)
      await openPreview({ packData: parsed })
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : bi('无法解析文件，请选择有效的 JSON / CSV 术语包', 'Select a valid JSON or CSV pack.'),
      )
    } finally {
      setCsvBusy(false)
    }
  }

  const startIndexSync = useCallback(async () => {
    if (syncJobId) return
    setError('')
    try {
      const job = await api.createTermJob('sync_indexes', {})
      setSyncJobId(job.id)
      setSyncJobText(bi('正在同步推荐索引…', 'Syncing recommendation indexes…'))
      const poll = async () => {
        try {
          const st = await api.getTermJob(job.id)
          if (st.total > 0) {
            setSyncJobText(bi(`同步索引 ${st.completed} / ${st.total}`, `Syncing indexes ${st.completed} / ${st.total}`))
          }
          if (st.status === 'completed' || st.status === 'cancelled' || st.status === 'failed' || st.status === 'interrupted') {
            setSyncJobId(null)
            setSyncJobText('')
            if (st.status === 'completed') {
              const failures = Array.isArray(st.result?.failed) ? st.result.failed : []
              const failed = Math.max(st.failed, failures.length)
              await loadCatalog(false)
              if (failed > 0 || st.completed !== st.total) {
                const reason = typeof failures[0]?.error === 'string' ? failures[0].error : ''
                setError(bi(
                  `已同步 ${st.completed}/${st.total} 个索引，失败 ${failed} 个。请重试。${reason}`,
                  `Synced ${st.completed}/${st.total} indexes. ${failed} failed. Please retry. ${reason}`,
                ))
              } else if (st.total === 0) {
                onToast(bi('当前目录没有可同步的索引', 'No indexes in this catalog'))
              } else {
                onToast(bi('推荐索引已同步，可离线分析论文覆盖率', 'Indexes synced for offline coverage'))
              }
            } else if (st.status === 'cancelled') {
              onToast(bi('已取消索引同步', 'Index sync cancelled'))
            } else {
              setError(st.error || bi('索引同步失败', 'Index sync failed'))
            }
            return
          }
          window.setTimeout(() => void poll(), 400)
        } catch {
          setError(bi('无法读取同步状态，请重试', 'Could not read sync status. Please retry.'))
          setSyncJobId(null)
          setSyncJobText('')
        }
      }
      window.setTimeout(() => void poll(), 250)
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('启动索引同步失败', 'Failed to start index sync'))
    }
  }, [syncJobId, bi, onToast, loadCatalog])

  const handleSubmitCsvMapping = async (payload: {
    csvText: string
    mapping: Record<string, string>
    packMeta: Record<string, unknown>
    delimiter: string
    aliasDelimiter: string
    importMode: 'standard' | 'bilingual_basic'
  }) => {
    setCsvBusy(true)
    setError('')
    try {
      const result = await api.previewCsvPack(payload)
      setCsvState(null)
      setPreview(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('生成 CSV 预览失败', 'Failed to preview CSV pack'))
    } finally {
      setCsvBusy(false)
    }
  }

  const installPreview = async (
    conflictMode: 'keep_local' | 'coexist' | 'overwrite_pack_only' | 'overwrite_all',
    boundCollectionIds?: string[],
    syncRemoved?: boolean,
  ) => {
    if (!preview?.previewId || busyPackId) return
    setBusyPackId(preview.pack.id)
    setError('')
    try {
      const res = await api.installTermPack({
        previewId: preview.previewId,
        conflictMode,
        boundCollectionIds,
        syncRemoved,
      })
      if (res.installed === false) {
        setError(
          bi(
            `未安装「${res.pack.name}」：全部 ${res.skippedCount} 条与本地同名已跳过，如需并存请选择「多义词共存」`,
            `${res.pack.name} was not installed: all ${res.skippedCount} terms overlapped and were skipped. Choose “Coexist” to keep both.`,
          ),
        )
        setPreview(null)
        await loadCatalog()
        return
      }
      onApplied(res.bootstrap, bi(
        `已安装「${res.pack.name}」，新增 ${res.addedCount} 条，更新 ${res.updatedCount} 条，保留本地 ${res.skippedCount} 条`,
        `Installed ${res.pack.name} · ${res.addedCount} added · ${res.updatedCount} updated · ${res.skippedCount} kept`,
      ))
      setPreview(null)
      setInstalledQuery('')
      setOnlyImported(false)
      if (tab !== 'coverage') setTab('installed')
      await loadCatalog()
    } catch (err) {
      setError(err instanceof Error ? err.message : '安装失败')
    } finally {
      setBusyPackId(null)
    }
  }

  const togglePackHistory = async (packId: string) => {
    if (historyPackId === packId) {
      setHistoryPackId(null)
      return
    }
    setHistoryPackId(packId)
    setLoadingHistoryId(packId)
    try {
      const res = await api.listTermPackSnapshots(packId)
      setSnapshotsByPack((prev) => ({ ...prev, [packId]: res.snapshots }))
    } catch (err) {
      onToast(err instanceof Error ? err.message : bi('读取版本历史失败', 'Failed to load snapshots'))
    } finally {
      setLoadingHistoryId(null)
    }
  }

  const handleRollbackPack = async (pack: TermPack, snap: TermPackSnapshot) => {
    if (!window.confirm(bi(
      `确定将「${pack.name}」回滚到 v${snap.version}（${snap.createdAt}）？个人修改过的词条仍会保留。`,
      `Roll back “${pack.name}” to v${snap.version} (${snap.createdAt})? Personal edits will be preserved.`,
    ))) return
    setBusyPackId(pack.id)
    try {
      const res = await api.rollbackTermPack(pack.id, snap.id)
      onApplied(
        res.bootstrap,
        bi(
          `已将「${pack.name}」回滚至 v${res.restoredVersion}（恢复 ${res.addedCount + res.updatedCount} 条）`,
          `Rolled back ${pack.name} to v${res.restoredVersion}`,
        ),
      )
      await loadCatalog(false)
      const hist = await api.listTermPackSnapshots(pack.id)
      setSnapshotsByPack((prev) => ({ ...prev, [pack.id]: hist.snapshots }))
    } catch (err) {
      onToast(err instanceof Error ? err.message : bi('回滚失败', 'Rollback failed'))
    } finally {
      setBusyPackId(null)
    }
  }

  const handleAddRegistry = async () => {
    if (!regUrl.trim()) return
    setAddingReg(true)
    try {
      const res = await api.createTermRegistry(regName.trim() || '社区订阅源', regUrl.trim())
      setRegName('')
      setRegUrl('')
      await loadCatalog(false)
      onToast(
        res.registry.lastError
          ? `已保存订阅源，暂未连上：${res.registry.lastError}`
          : `已订阅并缓存 ${res.registry.cachedPacks.length} 个远程术语包`,
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : '添加订阅源失败')
    } finally {
      setAddingReg(false)
    }
  }

  const handleRefreshRegistry = async (regId: string) => {
    setRefreshingRegId(regId)
    try {
      const res = await api.refreshTermRegistry(regId)
      await loadCatalog(false)
      onToast(
        res.registry.lastError
          ? res.registry.lastError
          : `订阅源已刷新（共 ${res.registry.cachedPacks.length} 个术语包）`,
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : '刷新订阅源失败')
    } finally {
      setRefreshingRegId(null)
    }
  }

  const handleDeleteRegistry = async (regId: string) => {
    try {
      await api.deleteTermRegistry(regId)
      await loadCatalog(false)
      onToast('已移除订阅源')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '移除订阅源失败')
    }
  }

  const handleTogglePackEnabled = async (pack: TermPack) => {
    try {
      const res = await api.updateTermPack(pack.id, { enabled: !pack.enabled })
      onTermPacksUpdated(
        res.termPacks,
        res.pack.enabled ? `已启用「${pack.name}」` : `已停用「${pack.name}」（阅读器即时隐藏）`,
      )
      await loadCatalog(false)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新状态失败')
    }
  }

  const handleChangeBoundFolders = async (pack: TermPack, folderIds: string[]) => {
    try {
      const res = await api.updateTermPack(pack.id, { boundCollectionIds: folderIds })
      onTermPacksUpdated(
        res.termPacks,
        folderIds.length === 0 ? `「${pack.name}」已设为全局生效` : `已绑定到 ${folderIds.length} 个文件夹`,
      )
      await loadCatalog(false)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新绑定文件夹失败')
    }
  }

  const handleUninstallPack = async (pack: TermPack) => {
    if (!window.confirm(bi(
      `卸载「${pack.name}」？已编辑的个人词条会保留。`,
      `Uninstall “${pack.name}”? Your edited entries will be kept.`,
    ))) return
    setBusyPackId(pack.id)
    try {
      const res = await api.uninstallTermPack(pack.id)
      const msg = `已卸载「${pack.name}」（移除 ${res.removedCount} 条${
        res.preservedCount > 0 ? `，保留 ${res.preservedCount} 条个人编辑词条` : ''
      }）`
      onApplied(res.bootstrap, msg)
      await loadCatalog(false)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '卸载术语包失败')
    } finally {
      setBusyPackId(null)
    }
  }

  const handleRunFolderExtract = async () => {
    setGenLoading(true)
    try {
      const res = await api.previewFolderPack({
        collectionId: genFolderId ?? 'col-all',
        includeSubfolders: true,
        domainHint: genDomainHint,
        maxTerms: genMaxTerms,
        useOnlineLookup: genUseOnline,
      })
      setGenPreview(res)
      setGenItems(res.items)
      setGenPackName(res.suggestedPackName)
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提取候选术语失败')
    } finally {
      setGenLoading(false)
    }
  }

  const handleGenerateAiDrafts = async () => {
    const unresolved = genItems.filter((it) => it.resolution === 'unresolved')
    if (unresolved.length === 0) return
    setGenAiLoading(true)
    try {
      const res = await api.generateFolderPackAiDrafts({
        items: unresolved.map((u) => ({ ...u })),
        domainHint: genDomainHint,
      })
      const byTemp = new Map(res.items.map((d) => [d.tempId, d]))
      setGenItems((prev) =>
        prev.map((it) => {
          const hit = byTemp.get(it.tempId)
          return hit ? { ...it, ...hit, selected: true } : it
        }),
      )
      onToast(`已为 ${res.items.length} 条未命中词生成 AI 草稿（已标为待核验）`)
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'AI 草稿生成失败')
    } finally {
      setGenAiLoading(false)
    }
  }

  const handleSaveGeneratedPack = async () => {
    const chosen = genItems.filter((it) => it.selected && (it.briefDef.trim() || it.termZh.trim()))
    if (chosen.length === 0) {
      onToast('请至少勾选 1 条已填写释义的术语')
      return
    }
    setGenSaving(true)
    try {
      const packName = genPackName.trim() || '自定义论文术语包'
      const res = await api.installTermPack({
        packData: {
          schemaVersion: 1,
          name: packName,
          category: genDomainHint === 'Biology' ? 'Biology' : genDomainHint === 'Math' ? 'Math' : 'AI',
          domain: genDomainHint,
          version: '1.0.0',
          author: 'PaperLens 本地提炼',
          description: `从文件夹提炼的严谨专业术语包（共 ${chosen.length} 条）`,
          sourceType: 'folder_gen',
          terms: chosen.map((c) => ({
            termEn: c.termEn,
            aliases: c.aliases,
            termZh: c.termZh || c.termEn,
            briefDef: c.briefDef || c.termZh || c.termEn,
            detailDef: c.detailDef,
            domain: c.domain || genDomainHint,
            sourceRights: c.sourceRights,
            sourceName: c.sourceName || packName,
            sourceUrl: c.sourceUrl || '',
            verified: c.verified,
            isAiGenerated: c.isAiGenerated,
          })),
        },
        conflictMode: 'keep_local',
        boundCollectionIds: genBindToFolder && genFolderId ? [genFolderId] : [],
      })
      onApplied(
        res.bootstrap,
        `已生成并安装「${res.pack.name}」（新增 ${res.addedCount} 条）`,
      )
      await loadCatalog(false)
      setInstalledQuery('')
      setOnlyImported(false)
      if (tab !== 'coverage') setTab('installed')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存术语包失败')
    } finally {
      setGenSaving(false)
    }
  }

  const navigate = (next: typeof tab, category = '') => {
    previewRequest.current++
    setLoadingPreview(false)
    setPreview(null)
    setCsvState(null)
    setCategoryFilter(category)
    setSearchQuery('')
    setCatalogFilter('all')
    setError('')
    setTab(next)
  }

  return (
    <div className="fixed inset-0 z-[85] flex items-center justify-center bg-black/35 p-3 backdrop-blur-[2px]" onClick={onClose}>
      <div className="market" role="dialog" aria-modal="true" aria-label={bi('术语包市场', 'Term pack market')}
        onClick={e => e.stopPropagation()}>
        <header className="mk-head">
          <LibraryBig size={19} color="var(--accent)" />
          <h2 className="mr-auto text-base font-semibold">{bi('术语包市场', 'Term pack market')}</h2>
          <input ref={fileInputRef} type="file" accept=".json,.csv,.tsv" hidden onChange={e => {
            const file = e.target.files?.[0]
            if (file) void handleImportPackFile(file)
            e.target.value = ''
          }} />
          <button className="mk-btn" disabled={loading} onClick={() => void loadCatalog(true)}>
            <RefreshCw className={loading ? 'animate-spin' : ''} size={14} />{bi('刷新目录', 'Refresh')}
          </button>
          {catalog?.indexes && catalog.indexes.length > 0 && (
            <button className="mk-btn" disabled={Boolean(syncJobId)} onClick={() => void startIndexSync()}>
              {syncJobId ? <Loader2 className="animate-spin" size={14} /> : <Download size={14} />}
              {syncJobId ? (syncJobText || bi('同步中…', 'Syncing…')) : bi('同步推荐索引', 'Sync indexes')}
            </button>
          )}
          {syncJobId && (
            <button className="mk-btn" onClick={() => void api.cancelTermJob(syncJobId)}>
              {bi('取消', 'Cancel')}
            </button>
          )}
          <button className="mk-btn mk-primary" onClick={() => fileInputRef.current?.click()}>
            <Upload size={14} />{bi('导入 JSON / CSV', 'Import JSON / CSV')}
          </button>
          <button className="cursor-pointer p-1" aria-label={bi('关闭', 'Close')} onClick={onClose}><X size={18} /></button>
        </header>

        <div className="mk-workspace">
          <aside className="mk-side">
            <button aria-pressed={tab === 'discover' && !categoryFilter} onClick={() => navigate('discover')}>
              <Layers3 size={15} />{bi('全部学科', 'Browse')}<span>{allCatalogPacks.length}</span>
            </button>
            <button aria-pressed={tab === 'coverage'} onClick={() => navigate('coverage')}>
              <Sparkles size={15} />{bi('论文覆盖率', 'Paper coverage')}
            </button>
            <button aria-pressed={tab === 'installed'} onClick={() => navigate('installed')}>
              <Package size={15} />{bi('已安装', 'Installed')}<span>{installedPacks.length}</span>
            </button>
            <button aria-pressed={tab === 'sources'} onClick={() => navigate('sources')}>
              <Globe size={15} />{bi('订阅源与链接', 'Sources & links')}
            </button>
            <button aria-pressed={tab === 'generate'} onClick={() => navigate('generate')}>
              <FolderPlus size={15} />{bi('从文件夹建包', 'Build from folder')}
            </button>
            <div className="mk-label">{bi('学科分类', 'Disciplines')}</div>
            {groups.options.filter(g => showEmpty || g.count > 0).map(g =>
              <button key={g.id} aria-pressed={tab === 'discover' && g.id === categoryFilter}
                style={{ paddingLeft: 10 + Math.min(4, g.depth) * 14 }}
                onClick={() => navigate('discover', g.id)}>
                {bi(g.name, g.nameEn || g.name)}<span>{g.count}</span>
              </button>)}
            <button className="mk-muted" onClick={() => setShowEmpty(!showEmpty)}>
              {showEmpty ? bi('隐藏空分类', 'Hide empty') : bi('显示全部分类', 'Show all categories')}
            </button>
          </aside>
          <section className="flex min-h-0 min-w-0 flex-col">
            {(error || catalog?.officialError || (catalog?.warnings?.length ?? 0) > 0) && (
              <div className="mk-warning mx-4" role="alert">
                {error || catalog?.officialError || catalog?.warnings?.join(' / ')}
              </div>
            )}
            {loadingPreview ? <div className="mk-empty">{bi('正在读取预览…', 'Loading preview…')}</div> :
            csvState ? <CsvImportMapper inspected={csvState.inspected} csvText={csvState.csvText} busy={csvBusy}
              onBack={() => { setCsvState(null); setError('') }}
              onSubmit={(payload) => void handleSubmitCsvMapping(payload)} /> :
            preview ? <PackDetail key={preview.previewId || preview.pack.id} preview={preview}
              installed={installedPacks.find(p => p.id === preview.pack.id)} collections={collections}
              activeId={activeCollectionId} busy={!!busyPackId} onInstall={installPreview}
              onBack={() => { setPreview(null); setError('') }} /> :
            <div className="market-body">
              {tab === 'coverage' && <Coverage papers={papers} id={analysisId} select={setAnalysisId}
                items={allCatalogPacks} loading={loading} installed={() => navigate('installed')}
                preview={item => void openPreview(previewRequestFor(item))}
                onSyncIndexes={catalog?.indexes?.length ? () => void startIndexSync() : undefined}
                syncingIndexes={Boolean(syncJobId)} />}
              {tab === 'discover' && catalog?.officialConfigured && (
                <div className="mk-muted mb-3" role="status">
                  {loading ? bi('正在读取术语包目录…', 'Loading catalog…') :
                    catalog.official.length
                      ? <>
                          {bi(`已验签的在线目录 · ${catalog.official.length} 个包`, `Signed catalog · ${catalog.official.length} packs`)}
                          {catalog.officialFetchedAt && <span> · {bi('上次刷新', 'Last refreshed')} {catalog.officialFetchedAt}</span>}
                          <span> · {bi('首次预览需联网，确认后安装', 'First preview requires a connection. Confirm to install.')}</span>
                        </>
                      : bi('点击上方「刷新目录」获取在线术语包。已安装的词条可离线使用。', 'Click Refresh to fetch online packs. Installed terms work offline.')}
                </div>
              )}
              {tab === 'discover' && !!catalog?.groups?.length && (
                <BatchInstall key={catalog.generation} catalog={catalog} applied={async message => {
                  onApplied(await api.bootstrap(), message)
                  await loadCatalog(false)
                }} />
              )}
              {tab === 'discover' && <Catalog filter={catalogFilter} onFilter={setCatalogFilter} items={allCatalogPacks} category={categoryFilter} groups={groups}
                loading={loading} query={searchQuery} onSearch={setSearchQuery}
                indexSynced={catalog?.indexStatus?.status === 'synced' || catalog?.indexStatus?.status === 'partial'}
                onSelect={item => {
                  if (item.requiresUpgrade) {
                    onToast(bi('该词包需要更新版客户端，请升级后再预览安装', 'This pack requires a newer PaperLens version'))
                    return
                  }
                  void openPreview(previewRequestFor(item))
                }} />}
              {tab === 'sources' && <>
                <h2 className="text-lg font-semibold">{bi('订阅源与链接', 'Sources & links')}</h2>
                <p className="mk-muted my-3">{catalog?.officialConfigured ? bi('官方远程目录已配置', 'Official catalog configured') :
                  bi('正在使用随软件提供的离线目录。仅在手动刷新或读取链接时联网。', 'Bundled catalog. Network access only on refresh or explicit URL requests.')}</p>
                <div
                  className="space-y-3 rounded-xl p-3.5 text-[12px]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Link2 className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                    <input
                      type="text"
                      value={directPackUrl}
                      onChange={(e) => setDirectPackUrl(e.target.value)}
                      placeholder={bi('粘贴单个 .paperlens-pack.json 远程链接预览...', 'Paste a .paperlens-pack.json URL')}
                      className="min-w-[220px] flex-1 rounded-lg px-2.5 py-1.5 text-[12px] outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <button
                      type="button"
                      disabled={loadingPreview || !directPackUrl.trim()}
                      onClick={() => void openPreview({ remoteUrl: directPackUrl.trim() })}
                      className="cursor-pointer rounded-lg px-3 py-1.5 font-medium text-white disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      {bi('预览链接', 'Preview URL')}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1" style={{ borderTop: '1px solid var(--border-soft)' }}>
                    <Plus className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <input
                      type="text"
                      value={regName}
                      onChange={(e) => setRegName(e.target.value)}
                      placeholder={bi('订阅源名称（如 课题组词库）', 'Source name (e.g. Lab)')}
                      className="w-40 rounded-lg px-2.5 py-1.5 text-[12px] outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <input
                      type="text"
                      value={regUrl}
                      onChange={(e) => setRegUrl(e.target.value)}
                      placeholder={bi('社区源 index.json 链接（如 https://.../index.json）', 'Registry URL (https://.../index.json)')}
                      className="min-w-[220px] flex-1 rounded-lg px-2.5 py-1.5 text-[12px] outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <button
                      type="button"
                      disabled={addingReg || !regUrl.trim()}
                      onClick={() => void handleAddRegistry()}
                      className="cursor-pointer rounded-lg px-3 py-1.5 font-medium disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {addingReg ? bi('订阅中…', 'Subscribing…') : bi('添加订阅源', 'Add source')}
                    </button>
                  </div>

                  {(catalog?.registries?.length ?? 0) > 0 && (
                    <div className="space-y-1.5 pt-1">
                      {catalog?.registries.map((reg) => (
                        <div
                          key={reg.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11.5px]"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-medium">{reg.name}</span>
                              <span className="truncate font-mono-code text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                                {reg.url}
                              </span>
                            </div>
                            {reg.lastError ? (
                              <div className="text-[11px]" style={{ color: 'var(--accent)' }}>
                                {reg.lastError}（已缓存 {reg.cachedPacks.length} 个）
                              </div>
                            ) : (
                              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {bi('上次同步：', 'Synced · ')}{reg.lastFetchedAt || '—'} · {reg.cachedPacks.length} {bi('个词包', 'packs')}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleRefreshRegistry(reg.id)}
                              className="cursor-pointer rounded p-1 hover:opacity-75"
                              title={bi('刷新此源', 'Refresh source')}
                            >
                              <RefreshCw
                                className={`h-3.5 w-3.5 ${refreshingRegId === reg.id ? 'animate-spin' : ''}`}
                              />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteRegistry(reg.id)}
                              className="cursor-pointer rounded p-1 hover:opacity-75"
                              style={{ color: 'var(--text-muted)' }}
                              title={bi('删除订阅源', 'Remove source')}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>}

          {tab === 'installed' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <span style={{ color: 'var(--text-muted)' }}>
                  {bi('停用包会立即隐藏其下划线与悬停提示（不删数据）；绑定文件夹后仅在该文件夹及其子目录内生效；卸载包时自动保留你修改过的词条。', 'Disabled packs retain their data. Folder bindings include subfolders. Uninstalling keeps your edits.')}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void triggerDownloadExport('personal', 'paperlens-personal')}
                    className="flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Download className="h-3.5 w-3.5" />
                    {bi('导出个人词条', 'Export personal')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void triggerDownloadExport('all', 'paperlens-all-terms')}
                    className="flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Download className="h-3.5 w-3.5" />
                    {bi('导出全库 (.json)', 'Export all (.json)')}
                  </button>
                </div>
              </div>

              <p className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                {bi('导出个人词条或全库不会授予新许可。原始来源的条款仍适用，分享前请逐条核实授权和署名。', 'Exports grant no new license. Check the terms and attribution for each source before sharing.')}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <input className="mk-input" placeholder={bi('搜索已安装术语包', 'Search installed packs')}
                  value={installedQuery} onChange={e => setInstalledQuery(e.target.value)} />
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={onlyImported} onChange={e => setOnlyImported(e.target.checked)} />
                  {bi('仅本地导入', 'Local imports only')}
                </label>
              </div>
              {!visibleInstalled.length && installedPacks.length ? <p className="mk-empty">{bi('未找到匹配的术语包', 'No matching packs')}</p> : null}
              {installedPacks.length === 0 ? (
                <div
                  className="rounded-xl py-14 text-center text-[13px]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-muted)',
                  }}
                >
                  {bi('尚未安装术语包。请前往「全部学科」浏览或导入本地文件。', 'Browse the catalog or import a local pack to begin.')}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {visibleInstalled.map((pack) => {
                    const bindOpen = editingBindPackId === pack.id
                    const historyOpen = historyPackId === pack.id
                    const snapshots = snapshotsByPack[pack.id] ?? []
                    const catalogUpdate = allCatalogPacks.find((c) => c.id === pack.id && c.updateAvailable)
                    const boundNames = pack.boundCollectionIds
                      .map((id) => getCollectionPath(collections, id))
                      .filter(Boolean)
                    return (
                      <div
                        key={pack.id}
                        className="rounded-xl p-3.5 space-y-2.5"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          opacity: pack.enabled ? 1 : 0.72,
                        }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13.5px] font-semibold">{pack.name}</span>
                              <span className="mk-muted">v{pack.version}</span>
                              <span
                                className="rounded px-1.5 py-0.5 text-[10.5px]"
                                style={{
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {pack.termCount} {bi('条', 'entries')}
                              </span>
                              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {pack.sourceType === 'builtin'
                                  ? bi('内置精选', 'Bundled')
                                  : pack.sourceType === 'folder_gen'
                                    ? bi('文件夹生成', 'From folder')
                                    : pack.sourceType === 'official' ? bi('官方签名', 'Signed') : pack.sourceType === 'remote_url'
                                      ? bi('远程订阅', 'Remote')
                                      : bi('本地导入', 'Local import')}
                              </span>
                            </div>
                            <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                              {bi('许可：', 'License · ')}{pack.legacyLicense ? `旧标注 ${pack.legacyLicense} 待核实，请核对原包后重新导入` : pack.license === 'NOASSERTION' ? bi('未声明许可', 'Not declared') : pack.license}
                            </div>
                            <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                              {bi('作用域：', 'Scope · ')}
                              {boundNames.length > 0
                                ? `仅 ${boundNames.join('、')} 及其子目录`
                                : bi('全局生效（全部论文）', 'All papers')}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                            {catalogUpdate && (
                              <button
                                type="button"
                                className="mk-btn mk-primary"
                                onClick={() => void openPreview(
                                  previewRequestFor(catalogUpdate),
                                )}
                              >
                                {bi(`更新 v${catalogUpdate.version}`, `Update v${catalogUpdate.version}`)}
                              </button>
                            )}
                            <button
                              type="button"
                              className="mk-btn"
                              onClick={() => void openPreview({ installedPackId: pack.id })}>
                              <Eye size={13} />{bi('查看词条', 'Entries')}
                            </button>
                            <button
                              type="button"
                              className="mk-btn"
                              onClick={() => void togglePackHistory(pack.id)}>
                              <History size={13} />{bi('历史', 'History')}
                            </button>
                            <button type="button"
                              onClick={() => void handleTogglePackEnabled(pack)}
                              className="cursor-pointer rounded-lg px-2.5 py-1 font-medium"
                              style={{
                                backgroundColor: pack.enabled ? 'var(--badge-l2-bg)' : 'var(--bg-surface)',
                                color: pack.enabled ? 'var(--badge-l2-fg)' : 'var(--text-muted)',
                                border: '1px solid var(--border)',
                              }}
                            >
                              {pack.enabled ? bi('已启用', 'Enabled') : bi('已停用', 'Disabled')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingBindPackId(bindOpen ? null : pack.id)}
                              className="flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              <FolderOpen className="h-3 w-3" />
                              {bi('绑定文件夹', 'Bind folders')}
                            </button>
                            <button
                              type="button"
                              onClick={() => void triggerDownloadExport(pack.id, pack.id)}
                              className="flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              <Download className="h-3 w-3" />
                              {bi('导出', 'Export')}
                            </button>
                            <button
                              type="button"
                              disabled={busyPackId === pack.id}
                              onClick={() => void handleUninstallPack(pack)}
                              className="flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 disabled:opacity-50"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border)',
                                color: 'var(--accent)',
                              }}
                            >
                              <Trash2 className="h-3 w-3" />
                              {bi('卸载', 'Uninstall')}
                            </button>
                          </div>
                        </div>

                        {bindOpen && (
                          <div
                            className="rounded-lg p-2.5 space-y-2"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-muted)' }}>
                              <span>{bi('选择此术语包仅在哪几个文件夹内高亮（不选则全局生效）', 'Select folders for this pack. Leave empty to use globally.')}</span>
                              {pack.boundCollectionIds.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => void handleChangeBoundFolders(pack, [])}
                                  className="cursor-pointer hover:underline"
                                  style={{ color: 'var(--accent)' }}
                                >
                                  {bi('设为全局生效', 'Use globally')}
                                </button>
                              )}
                            </div>
                            <CollectionPicker
                              collections={collections}
                              selectedIds={pack.boundCollectionIds}
                              mode="multi"
                              onChange={(nextIds) => void handleChangeBoundFolders(pack, nextIds)}
                              onClose={() => setEditingBindPackId(null)}
                            />
                          </div>
                        )}

                        {historyOpen && (
                          <div
                            className="rounded-lg p-2.5 space-y-2 text-[11.5px]"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-medium">{bi('版本快照与单包回滚', 'Pack snapshots & rollback')}</span>
                              <span className="mk-muted">{bi('仅影响此包，个人编辑始终保留', 'Only affects this pack; personal edits stay intact')}</span>
                            </div>
                            {loadingHistoryId === pack.id ? (
                              <div className="mk-muted">{bi('加载快照中…', 'Loading snapshots…')}</div>
                            ) : snapshots.length === 0 ? (
                              <div className="mk-muted">{bi('暂无历史快照（更新或首次安装后自动记录）', 'No snapshots yet')}</div>
                            ) : (
                              <div className="space-y-1.5">
                                {snapshots.map((snap) => (
                                  <div
                                    key={snap.id}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1.5"
                                    style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border-soft)' }}
                                  >
                                    <div>
                                      <strong>v{snap.version}</strong>
                                      <span className="mk-muted ml-2">
                                        {snap.termCount} {bi('条', 'entries')} · {snap.reason} · {snap.createdAt}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      disabled={busyPackId === pack.id}
                                      onClick={() => void handleRollbackPack(pack, snap)}
                                      className="mk-btn"
                                    >
                                      <RotateCcw size={12} />
                                      {bi('回滚到此版本', 'Roll back')}
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {tab === 'generate' && (
            <div className="space-y-4 text-[12px]">
              <div
                className="space-y-3 rounded-xl p-4"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => setGenFolderPickerOpen((v) => !v)}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <FolderOpen className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                      <span>
                        {genFolderId
                          ? getCollectionPath(collections, genFolderId) || '所选文件夹'
                          : '全部文献库'}
                      </span>
                    </button>

                    <select
                      value={genDomainHint}
                      onChange={(e) => setGenDomainHint(e.target.value as TermDomain)}
                      className="rounded-lg px-2.5 py-1.5 outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {DOMAIN_OPTIONS.map((d) => (
                        <option key={d} value={d}>
                          学科倾向：{d}
                        </option>
                      ))}
                    </select>

                    <select
                      value={genMaxTerms}
                      onChange={(e) => setGenMaxTerms(Number(e.target.value))}
                      className="rounded-lg px-2 py-1.5 outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <option value={20}>提取 20 条</option>
                      <option value={25}>提取 25 条</option>
                      <option value={40}>提取 40 条</option>
                      <option value={60}>提取 60 条</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={genLoading}
                    onClick={() => void handleRunFolderExtract()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-medium text-white disabled:opacity-50"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    {genLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                    {genLoading ? '提取并查证中…' : '开始提取与查证（零 AI）'}
                  </button>
                </div>

                {genFolderPickerOpen && (
                  <div
                    className="rounded-lg p-2"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <CollectionPicker
                      collections={collections}
                      selectedIds={genFolderId ? [genFolderId] : []}
                      mode="single"
                      allowRootOption
                      rootSelected={!genFolderId}
                      onSelectRoot={() => {
                        setGenFolderId(null)
                        setGenFolderPickerOpen(false)
                      }}
                      onChange={(ids) => {
                        setGenFolderId(ids[0] || null)
                        setGenFolderPickerOpen(false)
                      }}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  <label className="flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={genUseOnline}
                      onChange={(e) => setGenUseOnline(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                    <span>联网查询权威词库（Wikipedia 中英文 / Wikidata / EBI OLS），严格不自动调用 AI</span>
                  </label>
                  <span>优先级：本地 L1 → 预置精选 → 权威百科 → 论文原文缩写定义句</span>
                </div>
              </div>

              {genPreview && (
                <div className="space-y-3">
                  {(genPreview.networkNotice || genPreview.unindexedPaperCount > 0) && (
                    <div
                      className="rounded-xl px-3.5 py-2 text-[11.5px]"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span>共扫描 {genPreview.paperCount} 篇文献</span>
                      {genPreview.unindexedPaperCount > 0 && (
                        <span>（其中 {genPreview.unindexedPaperCount} 篇尚未打开建全文索引，已基于标题/摘要提取）</span>
                      )}
                      {genPreview.networkNotice && (
                        <div className="mt-1" style={{ color: 'var(--accent)' }}>
                          {genPreview.networkNotice}
                        </div>
                      )}
                    </div>
                  )}

                  {unresolvedCount > 0 && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <span style={{ color: 'var(--text-secondary)' }}>
                        有 <strong>{unresolvedCount}</strong> 个候选词在权威库与原文展开中均未命中，可手动填写或按需让 AI 生成草稿。
                      </span>
                      <button
                        type="button"
                        disabled={genAiLoading}
                        onClick={() => void handleGenerateAiDrafts()}
                        className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          border: '1px solid var(--accent-border)',
                          color: 'var(--accent)',
                        }}
                      >
                        {genAiLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                        {genAiLoading ? '生成草稿中…' : `对未命中词生成 AI 草稿 (${unresolvedCount})`}
                      </button>
                    </div>
                  )}

                  {genItems.length === 0 ? (
                    <div className="py-10 text-center" style={{ color: 'var(--text-muted)' }}>
                      该范围内暂未提取到高频专业术语。
                    </div>
                  ) : (
                    <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                      {genItems.map((it, idx) => {
                        const badge = RESOLUTION_STYLE[it.resolution]
                        return (
                          <div
                            key={it.tempId}
                            className="flex items-start gap-2.5 rounded-xl p-3"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={it.selected}
                              onChange={(e) =>
                                setGenItems((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, selected: e.target.checked } : row,
                                  ),
                                )
                              }
                              className="mt-1 accent-[var(--accent)]"
                            />
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[13px] font-semibold">{it.termEn}</span>
                                  <span
                                    className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                                    style={{ backgroundColor: badge.bg, color: badge.fg }}
                                  >
                                    {badge.label}
                                  </span>
                                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                    频次 {it.frequency} · {it.paperTitle}
                                  </span>
                                </div>
                                {it.sourceUrl && (
                                  <a
                                    href={it.sourceUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1 text-[11px] hover:underline"
                                    style={{ color: 'var(--accent)' }}
                                  >
                                    {it.sourceName || '权威出处'}
                                    <ExternalLink className="h-3 w-3" />
                                  </a>
                                )}
                              </div>

                              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                                <input
                                  type="text"
                                  value={it.termZh}
                                  onChange={(e) =>
                                    setGenItems((prev) =>
                                      prev.map((row, i) =>
                                        i === idx ? { ...row, termZh: e.target.value } : row,
                                      ),
                                    )
                                  }
                                  placeholder="中文译名"
                                  className="rounded-lg px-2 py-1 text-[11.5px] outline-none"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                                <input
                                  type="text"
                                  value={it.briefDef}
                                  onChange={(e) =>
                                    setGenItems((prev) =>
                                      prev.map((row, i) =>
                                        i === idx
                                          ? { ...row, briefDef: e.target.value, selected: true }
                                          : row,
                                      ),
                                    )
                                  }
                                  placeholder="核心释义（可手动填写）"
                                  className="sm:col-span-2 rounded-lg px-2 py-1 text-[11.5px] outline-none"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--text-primary)',
                                  }}
                                />
                              </div>

                              {it.contextSnippet && (
                                <div className="line-clamp-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  上下文：{it.contextSnippet}
                                </div>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl p-3"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-2.5">
                      <input
                        type="text"
                        value={genPackName}
                        onChange={(e) => setGenPackName(e.target.value)}
                        placeholder="新术语包名称"
                        className="w-52 rounded-lg px-2.5 py-1.5 text-[12px] outline-none"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      {genFolderId && (
                        <label className="flex cursor-pointer items-center gap-1.5 select-none">
                          <input
                            type="checkbox"
                            checked={genBindToFolder}
                            onChange={(e) => setGenBindToFolder(e.target.checked)}
                            className="accent-[var(--accent)]"
                          />
                          <span style={{ color: 'var(--text-secondary)' }}>仅绑定当前文件夹生效</span>
                        </label>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={genSaving}
                      onClick={() => void handleSaveGeneratedPack()}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg px-4 py-1.5 font-medium text-white disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      {genSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      保存并安装（{genItems.filter((it) => it.selected && (it.briefDef.trim() || it.termZh.trim())).length} 条）
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
            </div>}
          </section>
        </div>
      </div>
    </div>
  )
}
