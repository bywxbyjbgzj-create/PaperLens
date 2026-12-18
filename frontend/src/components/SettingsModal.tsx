import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Cloud,
  Cpu,
  Download,
  FolderOpen,
  Globe,
  KeyRound,
  Languages,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Trash2,
  X,
} from 'lucide-react'
import { api, type BootstrapResponse } from '../api/client'
import { isLocalProvider, useI18n } from '../i18n'
import type {
  CustomHeader,
  HoverTriggerMode,
  IngestPreferences,
  ModelProvider,
  NetworkProxyConfig,
  SystemInfo,
  TaskKey,
  TaskRouteConfig,
  ThemeMode,
  ZoteroConfig,
  ZoteroProbeResult,
} from '../types'
import { formatShortcutEvent } from '../utils/shortcut'
import {
  CustomHeadersEditor,
  CustomHeadersFields,
  buildHeaderPayload,
  type CustomHeaderDraft,
} from './CustomHeadersEditor'

interface SettingsModalProps {
  open: boolean
  initialTab?: 'routing' | 'providers' | 'appearance' | 'zotero'
  onClose: () => void
  providers: ModelProvider[]
  taskRoutes: TaskRouteConfig[]
  onUpdateRoute: (taskKey: TaskKey, providerId: string, modelName: string) => void
  onUpdateProvider: (provider: ModelProvider) => void
  onAddProvider: (provider: ModelProvider) => void
  onSaveProviderHeaders: (
    provider: ModelProvider,
    customHeaders: CustomHeader[],
  ) => Promise<ModelProvider | null>
  onDeleteProvider: (providerId: string) => Promise<void>
  onProbeProvider: (provider: ModelProvider, apiKeyDraft?: string) => Promise<boolean>
  theme: ThemeMode
  onSetTheme: (t: ThemeMode) => void
  showUnderlines: boolean
  onSetShowUnderlines: (v: boolean) => void
  triggerMode: HoverTriggerMode
  onSetTriggerMode: (m: HoverTriggerMode) => void
  snipShortcut: string
  onSetSnipShortcut: (shortcut: string) => void
  confirmBeforeDelete: boolean
  onSetConfirmBeforeDelete: (v: boolean) => void
  ingestPrefs: IngestPreferences
  onUpdateIngestPrefs: (patch: Partial<IngestPreferences>) => Promise<void> | void
  onZoteroSynced: (bootstrap: BootstrapResponse, summaryText: string) => void
  onZoteroStatusUpdated?: (probe: ZoteroProbeResult, config: ZoteroConfig) => void
  onToast: (msg: string) => void
}

type TranslationCacheStatsState =
  | { status: 'loading' }
  | { status: 'ready'; count: number }
  | { status: 'error'; message: string }

export function SettingsModal({
  open,
  initialTab = 'routing',
  onClose,
  providers,
  taskRoutes,
  onUpdateRoute,
  onUpdateProvider,
  onAddProvider,
  onSaveProviderHeaders,
  onDeleteProvider,
  onProbeProvider,
  theme,
  onSetTheme,
  showUnderlines,
  onSetShowUnderlines,
  triggerMode,
  onSetTriggerMode,
  snipShortcut,
  onSetSnipShortcut,
  confirmBeforeDelete,
  onSetConfirmBeforeDelete,
  ingestPrefs,
  onUpdateIngestPrefs,
  onZoteroSynced,
  onZoteroStatusUpdated,
  onToast,
}: SettingsModalProps) {
  const { lang, setLang, bi, routeLabel, routeDesc, providerName } = useI18n()
  const [tab, setTab] = useState<'routing' | 'providers' | 'appearance' | 'zotero'>(initialTab)
  const [probingProvId, setProbingProvId] = useState<string | null>(null)
  const [probingNewProv, setProbingNewProv] = useState(false)
  const [recordingShortcut, setRecordingShortcut] = useState(false)
  const [addingProv, setAddingProv] = useState(false)
  const [newProvType, setNewProvType] = useState<'local' | 'cloud'>('local')
  const [newProvName, setNewProvName] = useState('')
  const [newProvUrl, setNewProvUrl] = useState('')
  const [newProvKey, setNewProvKey] = useState('')
  const [newProvModels, setNewProvModels] = useState('')
  const [newProvHeaders, setNewProvHeaders] = useState<CustomHeaderDraft[]>([])
  const [newProvHeadersOpen, setNewProvHeadersOpen] = useState(false)
  const newHeaderDraftCount = newProvHeaders.filter((h) => h.key.trim() || h.value.trim()).length
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({})
  const [modelDrafts, setModelDrafts] = useState<Record<string, string>>({})

  const [zotDataDir, setZotDataDir] = useState('')
  const [zotUserId, setZotUserId] = useState('')
  const [zotApiKey, setZotApiKey] = useState('')
  const [zotHasApiKey, setZotHasApiKey] = useState(false)
  const [zotApiKeyMasked, setZotApiKeyMasked] = useState('')
  const [zotKeyEncrypted, setZotKeyEncrypted] = useState(false)
  const [zotAutoSync, setZotAutoSync] = useState(false)
  const [zotLastSync, setZotLastSync] = useState<string | null>(null)
  const [zotLastSummary, setZotLastSummary] = useState('')
  const [zotProbe, setZotProbe] = useState<ZoteroProbeResult | null>(null)
  const [probingZotero, setProbingZotero] = useState(false)
  const [syncingZotero, setSyncingZotero] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [stripKeysOnBackup, setStripKeysOnBackup] = useState(false)
  const [netConfig, setNetConfig] = useState<NetworkProxyConfig>({
    mode: 'auto',
    proxyUrl: '',
    effectiveProxy: null,
    detectedSystemProxy: null,
  })
  const [savingNet, setSavingNet] = useState(false)
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null)
  const [resettingOverride, setResettingOverride] = useState(false)
  const [translationCache, setTranslationCache] = useState<TranslationCacheStatsState>({
    status: 'loading',
  })
  const [clearingTranslationCache, setClearingTranslationCache] = useState(false)
  const [translationCacheClearError, setTranslationCacheClearError] = useState<string | null>(null)
  const cacheStatsReqId = useRef(0)

  const syncZotKeyMeta = (cfg: ZoteroConfig) => {
    setZotHasApiKey(Boolean(cfg.hasApiKey))
    setZotApiKeyMasked(cfg.apiKeyMasked ?? '')
    setZotKeyEncrypted(Boolean(cfg.keyEncrypted))
  }

  const loadTranslationCacheStats = async () => {
    const reqId = ++cacheStatsReqId.current
    setTranslationCache({ status: 'loading' })
    setTranslationCacheClearError(null)
    try {
      const stats = await api.getTranslationCacheStats()
      if (cacheStatsReqId.current !== reqId) return
      setTranslationCache({ status: 'ready', count: stats.count })
    } catch (err) {
      if (cacheStatsReqId.current !== reqId) return
      setTranslationCache({
        status: 'error',
        message:
          err instanceof Error && err.message
            ? err.message
            : bi('读取翻译缓存条数失败', 'Failed to read translation cache'),
      })
    }
  }

  useEffect(() => {
    if (open) {
      setTab(initialTab)
      setKeyDrafts({})
      setZotApiKey('')
      api
        .getSystemInfo()
        .then((info) => setSystemInfo(info))
        .catch(() => {})
      api
        .getNetworkConfig()
        .then((nc) => setNetConfig(nc))
        .catch(() => {})
      api
        .getZoteroConfig()
        .then((res) => {
          setZotDataDir(res.config.dataDir)
          setZotUserId(res.config.userId)
          syncZotKeyMeta(res.config)
          setZotAutoSync(Boolean(res.config.autoSyncOnStartup))
          setZotLastSync(res.config.lastSyncAt)
          setZotLastSummary(res.config.lastSyncSummary)
          setZotProbe(res.probe)
          onZoteroStatusUpdated?.(res.probe, res.config)
        })
        .catch(() => {})
    }
  }, [open, initialTab])

  useEffect(() => {
    if (!open || tab !== 'appearance') return
    void loadTranslationCacheStats()
  }, [open, tab])

  useEffect(() => {
    if (!recordingShortcut) return
    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingShortcut(false)
        return
      }
      const formatted = formatShortcutEvent(e)
      if (!formatted) return
      onSetSnipShortcut(formatted)
      setRecordingShortcut(false)
      onToast(
        bi(
          `已将公式/图表框选快捷键设为 ${formatted}`,
          `Formula/chart snip shortcut set to ${formatted}`,
        ),
      )
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [recordingShortcut, onSetSnipShortcut, onToast, bi])

  if (!open) return null

  const applyPreset = (mode: 'hybrid' | 'cloud' | 'local') => {
    const cloudProv = providers.find((p) => p.type === 'cloud') ?? providers[0]
    const localProviders = providers.filter((p) => isLocalProvider(p))
    const llamacppProv = localProviders.find(
      (p) => p.id === 'prov-llamacpp' || p.type === 'local',
    )
    const ollamaProv = localProviders.find((p) => p.type === 'ollama')
    const preferredTextLocal = llamacppProv ?? ollamaProv ?? providers[0]
    if (!cloudProv || !preferredTextLocal) return

    const findVisionLocal = () => {
      const ordered = [ollamaProv, ...localProviders].filter(
        (p, idx, arr): p is ModelProvider => Boolean(p) && arr.indexOf(p) === idx,
      )
      for (const p of ordered) {
        const vm = p.models.find((m) => /vl|vision|qwen3\.5|minicpm-v|llava/i.test(m))
        if (vm) return { providerId: p.id, modelName: vm }
      }
      const fallbackProv = ollamaProv ?? preferredTextLocal
      return { providerId: fallbackProv.id, modelName: fallbackProv.models[0] ?? 'qwen3.5:9b' }
    }

    if (mode === 'cloud') {
      taskRoutes.forEach((r) => onUpdateRoute(r.taskKey, cloudProv.id, cloudProv.models[0]))
      onToast(
        bi(
          '已一键切换全部环节为云端模型（前缀缓存优化）',
          'Switched all routes to cloud provider (prefix-cache friendly)',
        ),
      )
    } else if (mode === 'local') {
      const visionLocal = findVisionLocal()
      taskRoutes.forEach((r) => {
        if (r.taskKey === 'vision_formula') {
          onUpdateRoute(r.taskKey, visionLocal.providerId, visionLocal.modelName)
        } else {
          onUpdateRoute(
            r.taskKey,
            preferredTextLocal.id,
            r.taskKey === 'explain' && preferredTextLocal.models[1]
              ? preferredTextLocal.models[1]
              : preferredTextLocal.models[0],
          )
        }
      })
      onToast(
        bi(
          '已一键切换全部环节为本机推理（100% 离线隐私模式）',
          'Switched all routes to local models (100% offline privacy)',
        ),
      )
    } else {
      onUpdateRoute('summary', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('term_l3', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('translate', preferredTextLocal.id, preferredTextLocal.models[0])
      onUpdateRoute('explain', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('vision_formula', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('classify', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('mindmap', cloudProv.id, cloudProv.models[0])
      onToast(
        bi(
          '已应用推荐混合路由（导读/精解/分类走云端，划句翻译走本机推理）',
          'Applied recommended hybrid routing (cloud for guide/explain/classify, local model for translation)',
        ),
      )
    }
  }

  const handleProbeProvider = async (prov: ModelProvider) => {
    setProbingProvId(prov.id)
    try {
      const draft = (keyDrafts[prov.id] ?? '').trim()
      const ok = await onProbeProvider(prov, draft || undefined)
      if (ok && draft) {
        setKeyDrafts((prev) => ({ ...prev, [prov.id]: '' }))
      }
    } finally {
      setProbingProvId(null)
    }
  }

  const handleProbeNewProvider = async () => {
    const cleanUrl = newProvUrl.trim()
    if (!cleanUrl) {
      onToast(bi('请先填写 Base URL', 'Enter Base URL first'))
      return
    }
    const builtHeaders = buildHeaderPayload(newProvHeaders, [], bi)
    if ('error' in builtHeaders) {
      onToast(builtHeaders.error)
      setNewProvHeadersOpen(true)
      return
    }
    setProbingNewProv(true)
    try {
      const res = await api.probeProvider({
        baseUrl: cleanUrl,
        apiKey: newProvKey.trim() || undefined,
        type: newProvType,
        persist: false,
        customHeaders: builtHeaders.headers,
      })
      if (res.models.length > 0) {
        setNewProvModels(res.models.join(', '))
        onToast(
          bi(
            `已自动获取 ${res.models.length} 个可用模型`,
            `Fetched ${res.models.length} available models`,
          ),
        )
      } else {
        onToast(bi('接口在线，但暂未返回模型列表', 'Endpoint online but returned no models'))
      }
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : bi('自动获取模型列表失败', 'Failed to fetch model list'),
      )
    } finally {
      setProbingNewProv(false)
    }
  }

  const handleAddModelToProvider = (prov: ModelProvider) => {
    const draft = (modelDrafts[prov.id] ?? '').trim()
    if (!draft) return
    if (prov.models.includes(draft)) {
      onToast(bi(`模型「${draft}」已存在`, `Model "${draft}" already listed`))
      setModelDrafts((prev) => ({ ...prev, [prov.id]: '' }))
      return
    }
    onUpdateProvider({
      ...prov,
      models: [...prov.models, draft],
      apiKey: '',
      clearApiKey: false,
    })
    setModelDrafts((prev) => ({ ...prev, [prov.id]: '' }))
  }

  const handleRemoveModelFromProvider = (prov: ModelProvider, modelName: string) => {
    if (prov.models.length <= 1) {
      onToast(bi('每个端点至少保留 1 个可用模型', 'Keep at least 1 model per endpoint'))
      return
    }
    onUpdateProvider({
      ...prov,
      models: prov.models.filter((m) => m !== modelName),
      apiKey: '',
      clearApiKey: false,
    })
  }

  const handleSaveProviderKey = (prov: ModelProvider) => {
    const draft = (keyDrafts[prov.id] ?? '').trim()
    if (!draft) {
      onToast(bi('请先输入新的 API Key', 'Enter a new API key first'))
      return
    }
    onUpdateProvider({ ...prov, apiKey: draft, clearApiKey: false })
    setKeyDrafts((prev) => ({ ...prev, [prov.id]: '' }))
    onToast(
      bi(
        systemInfo?.secretEncryption === 'dpapi'
          ? 'API Key 已通过本机 DPAPI 加密保存'
          : 'API Key 已安全保存至本地数据库',
        systemInfo?.secretEncryption === 'dpapi'
          ? 'API key encrypted via Windows DPAPI and saved'
          : 'API key saved locally',
      ),
    )
  }

  const handleClearProviderKey = (prov: ModelProvider) => {
    if (
      !window.confirm(
        bi(
          `确定清除「${prov.name}」已保存的 API Key 吗？`,
          `Clear the saved API key for "${providerName(prov)}"?`,
        ),
      )
    ) {
      return
    }
    onUpdateProvider({ ...prov, apiKey: '', clearApiKey: true })
    setKeyDrafts((prev) => ({ ...prev, [prov.id]: '' }))
    onToast(bi('已清除该端点的 API Key', 'API key cleared'))
  }

  const handleCreateProvider = () => {
    if (!newProvName.trim() || !newProvUrl.trim()) {
      onToast(bi('请填写端点名称和 Base URL', 'Please provide endpoint name and Base URL'))
      return
    }
    const models = newProvModels
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const builtHeaders = buildHeaderPayload(newProvHeaders, [], bi)
    if ('error' in builtHeaders) {
      onToast(builtHeaders.error)
      return
    }
    const isLocal = newProvType === 'local'
    onAddProvider({
      id: `prov-${Date.now()}`,
      name: newProvName.trim(),
      type: isLocal ? 'local' : 'cloud',
      baseUrl: newProvUrl.trim(),
      apiKey: newProvKey.trim(),
      customHeaders: builtHeaders.headers,
      supportsPrefixCache: false,
      models: models.length > 0 ? models : ['custom-model'],
      status: isLocal ? 'local-ready' : newProvKey.trim() ? 'connected' : 'unconfigured',
    })
    setAddingProv(false)
    setNewProvType('local')
    setNewProvName('')
    setNewProvUrl('')
    setNewProvKey('')
    setNewProvModels('')
    setNewProvHeaders([])
    setNewProvHeadersOpen(false)
    onToast(bi('已添加自定义模型端点', 'Custom model endpoint added'))
  }

  const handleSaveAndProbeZotero = async (silentToast = false, clearKey = false) => {
    setProbingZotero(true)
    try {
      const payload: Partial<ZoteroConfig> = {
        dataDir: zotDataDir.trim(),
        userId: zotUserId.trim(),
        autoSyncOnStartup: zotAutoSync,
      }
      if (clearKey) {
        payload.apiKey = ''
        payload.clearApiKey = true
      } else if (zotApiKey.trim()) {
        payload.apiKey = zotApiKey.trim()
      }
      const res = await api.saveZoteroConfig(payload)
      setZotDataDir(res.config.dataDir)
      syncZotKeyMeta(res.config)
      setZotApiKey('')
      setZotProbe(res.probe)
      onZoteroStatusUpdated?.(res.probe, res.config)
      if (!silentToast) {
        if (clearKey) {
          onToast(bi('已清除 Zotero Private API Key', 'Zotero Private API key cleared'))
        } else {
          onToast(
            res.probe.sqliteFound || res.probe.localApiOnline || res.probe.webApiOnline
              ? bi('Zotero 配置已保存且状态正常', 'Zotero config saved & ready')
              : bi('Zotero 配置已保存，请留意上方路径提示', 'Zotero config saved — check path hint above'),
          )
        }
      }
      return res
    } catch (err) {
      onToast(err instanceof Error ? err.message : bi('保存 Zotero 配置失败', 'Failed to save Zotero config'))
      return null
    } finally {
      setProbingZotero(false)
    }
  }

  const handleSyncZoteroClick = async (mode: 'auto' | 'local' | 'local_api' | 'web' = 'auto') => {
    setSyncingZotero(true)
    try {
      const payload: Partial<ZoteroConfig> = {
        dataDir: zotDataDir.trim(),
        userId: zotUserId.trim(),
        autoSyncOnStartup: zotAutoSync,
      }
      if (zotApiKey.trim()) {
        payload.apiKey = zotApiKey.trim()
      }
      await api.saveZoteroConfig(payload)
      setZotApiKey('')
      const res = await api.syncZotero(mode)
      setZotLastSync(res.config.lastSyncAt)
      setZotLastSummary(res.summaryText)
      syncZotKeyMeta(res.config)
      onZoteroSynced(res.bootstrap, res.summaryText)
      const fresh = await api.getZoteroConfig().catch(() => null)
      if (fresh) {
        syncZotKeyMeta(fresh.config)
        setZotProbe(fresh.probe)
        onZoteroStatusUpdated?.(fresh.probe, fresh.config)
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : bi('Zotero 同步失败', 'Zotero sync failed'))
    } finally {
      setSyncingZotero(false)
    }
  }

  const handleDownloadBackup = async () => {
    setBackingUp(true)
    try {
      const resp = await fetch(`/api/system/backup${stripKeysOnBackup ? '?stripKeys=true' : ''}`)
      if (!resp.ok) throw new Error(bi('生成备份失败', 'Backup failed'))
      const blob = await resp.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const suffix = stripKeysOnBackup ? '-nokeys' : ''
      a.download = `PaperLens-backup-${new Date().toISOString().slice(0, 10)}${suffix}.zip`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      onToast(
        stripKeysOnBackup
          ? bi('已导出脱敏备份包（已剔除 API Key）', 'Sanitized backup ZIP exported (API keys stripped)')
          : bi('文献库快照备份包（ZIP）已开始下载', 'Library backup ZIP download started'),
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : bi('备份导出失败', 'Backup export failed'))
    } finally {
      setBackingUp(false)
    }
  }

  const handleClearTranslationCache = async () => {
    if (clearingTranslationCache) return
    const confirmed = window.confirm(
      bi(
        '确定清空全部翻译缓存吗？只清空翻译缓存，不会删除已保存的翻译笔记。',
        'Clear all translation cache entries? This only clears cached translations and will not delete saved translation notes.',
      ),
    )
    if (!confirmed) return
    setClearingTranslationCache(true)
    setTranslationCacheClearError(null)
    let deleted = 0
    try {
      const res = await api.clearTranslationCache()
      deleted = res.deleted
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : bi('清空翻译缓存失败', 'Failed to clear translation cache')
      setTranslationCacheClearError(message)
      onToast(bi(`清空翻译缓存失败：${message}`, `Failed to clear translation cache: ${message}`))
      setClearingTranslationCache(false)
      return
    }
    onToast(
      bi(
        `已清空 ${deleted} 条翻译缓存，已保存的翻译笔记不受影响`,
        `Cleared ${deleted} translation cache ${deleted === 1 ? 'entry' : 'entries'}; saved translation notes are untouched`,
      ),
    )
    try {
      // 清空成功后以服务端重新读取的条数为准，不在本地直接置 0
      await loadTranslationCacheStats()
    } finally {
      setClearingTranslationCache(false)
    }
  }

  return (
    <div
      data-settings-modal="true"
      className="fixed inset-0 z-[85] flex items-center justify-center p-4 backdrop-blur-[2px]"
      style={{ backgroundColor: 'rgba(24, 21, 18, 0.42)' }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-bubble w-full max-w-[690px] max-h-[86vh] rounded-2xl flex flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--modal-shadow)',
        }}
      >
        {/* Modal Header */}
        <div
          className="px-5 py-4 flex items-center justify-between shrink-0"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <div>
            <h2 className="font-editorial text-lg font-semibold">
              {bi('设置与模型路由', 'Settings & Model Routing')}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '所有配置本地保存 · 统一 OpenAI 兼容协议，云端与本机推理（Ollama / llama.cpp）随时切换',
                'Stored locally · OpenAI-compatible protocol for seamless cloud + local switching',
              )}
            </p>
          </div>
          <button
            onClick={onClose}
            title={bi('关闭', 'Close')}
            className="p-1.5 rounded-lg cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Sub Tabs */}
        <div
          className="px-5 pt-2.5 flex flex-wrap items-center gap-1.5 shrink-0 text-xs font-medium"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          {[
            { id: 'routing' as const, label: bi('分环节模型路由', 'Model Routing'), icon: Cpu },
            { id: 'providers' as const, label: bi('API 与本地端点', 'API & Endpoints'), icon: Cloud },
            { id: 'zotero' as const, label: bi('Zotero 联动', 'Zotero Sync'), icon: BookOpen },
            { id: 'appearance' as const, label: bi('外观与阅读偏好', 'Appearance'), icon: Sliders },
          ].map(({ id, label, icon: Icon }) => {
            const active = tab === id
            return (
              <button
                key={id}
                data-settings-tab={id}
                onClick={() => setTab(id)}
                className="px-3 py-2 flex items-center gap-1.5 cursor-pointer border-b-2 transition-colors"
                style={{
                  borderColor: active ? 'var(--accent)' : 'transparent',
                  color: active ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
              </button>
            )
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {tab === 'routing' && (
            <>
              {/* One-click Presets */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                  {bi('一键场景预设：', 'Quick Presets:')}
                </span>
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <button
                    onClick={() => applyPreset('hybrid')}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }}
                  >
                    {bi('推荐混合模式', 'Recommended Hybrid')}
                  </button>
                  <button
                    onClick={() => applyPreset('cloud')}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {bi('全云端（省本机显存）', 'All Cloud (Zero VRAM)')}
                  </button>
                  <button
                    onClick={() => applyPreset('local')}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {bi('全本地推理（隐私离线）', 'All Local Models')}
                  </button>
                </div>
              </div>

              {/* Independent Task Routes */}
              <div className="space-y-2.5">
                {taskRoutes.map((route) => {
                  const provider = providers.find((p) => p.id === route.providerId)
                  const isLocal = isLocalProvider(provider)
                  return (
                    <div
                      key={route.taskKey}
                      className="p-3.5 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[13px] font-semibold">
                            {routeLabel(route.taskKey, route.label)}
                          </span>
                          <span
                            className="px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                            style={{
                              backgroundColor: isLocal ? 'var(--badge-l2-bg)' : 'var(--accent-soft)',
                              color: isLocal ? 'var(--badge-l2-fg)' : 'var(--accent)',
                            }}
                          >
                            {isLocal ? bi('本机显存', 'Local VRAM') : bi('云端缓存', 'Cloud Cache')}
                          </span>
                        </div>
                        <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                          {routeDesc(route.taskKey, route.description)}
                        </p>
                      </div>

                      <select
                        value={`${route.providerId}::${route.modelName}`}
                        onChange={(e) => {
                          const [pid, m] = e.target.value.split('::')
                          onUpdateRoute(route.taskKey, pid, m)
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-xs font-mono-code outline-none shrink-0 cursor-pointer"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {providers.map((p) => {
                          const hasCurrentMissing =
                            route.providerId === p.id &&
                            Boolean(route.modelName) &&
                            !p.models.includes(route.modelName)
                          const models = hasCurrentMissing
                            ? [route.modelName, ...p.models]
                            : p.models
                          return (
                            <optgroup key={p.id} label={providerName(p)}>
                              {models.map((m) => (
                                <option key={`${p.id}::${m}`} value={`${p.id}::${m}`}>
                                  {isLocalProvider(p)
                                    ? `${bi('本地', 'Local')} · ${m}`
                                    : `${bi('云端', 'Cloud')} · ${m}`}
                                </option>
                              ))}
                            </optgroup>
                          )
                        })}
                      </select>
                    </div>
                  )
                })}
              </div>

              <div
                className="p-3 rounded-xl text-[11.5px] leading-relaxed"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  color: 'var(--text-secondary)',
                }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>
                  {bi('成本与显存提示：', 'Cost & VRAM Tip: ')}
                </strong>
                {bi(
                  '支持前缀缓存的云端模型可在同一篇论文的多轮问答与精读中显著降本，且不占用本机 GPU 显存；切至本机 Ollama / llama.cpp 时，导读会自动启用章节切分保护本地显存。',
                  'Cloud models with prompt prefix caching significantly lower cost across multi-turn reading without consuming local GPU VRAM. Local Ollama / llama.cpp automatically chunks long papers to stay within VRAM limits.',
                )}
              </div>
            </>
          )}

          {tab === 'providers' && (
            <div className="space-y-3.5">
              {/* Key Protection Banner */}
              <div
                className="px-3.5 py-2.5 rounded-xl flex items-center justify-between gap-2 text-[11.5px]"
                style={{
                  backgroundColor: 'var(--badge-l1-bg)',
                  color: 'var(--badge-l1-fg)',
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>
                    {systemInfo?.secretEncryption === 'dpapi'
                      ? bi(
                          'API Key 与自定义请求头已启用 Windows DPAPI 本机账户加密存储；接口仅返回脱敏掩码，绝不明文回传前端。',
                          'API keys and custom request headers are encrypted at rest via Windows DPAPI; backend endpoints only return masked previews.',
                        )
                      : bi(
                          '接口已启用全链路脱敏保护，绝不明文回传已保存的 API Key 与自定义请求头值。',
                          'Backend endpoints redact stored API keys and custom header values, never returning plaintext secrets to the UI.',
                        )}
                  </span>
                </div>
              </div>

              {providers.map((prov) => {
                const draft = keyDrafts[prov.id] ?? ''
                const modelDraft = modelDrafts[prov.id] ?? ''
                const isCloud = prov.type === 'cloud'
                const isLocal = isLocalProvider(prov)
                const isBuiltin = prov.id === 'prov-deepseek' || prov.id === 'prov-ollama'
                const hasSaved = Boolean(prov.hasApiKey)
                const isDummyMasked = ['ollama', 'local', 'none'].includes(
                  (prov.apiKeyMasked ?? '').trim().toLowerCase(),
                )
                const hasRealSavedKey = isCloud
                  ? hasSaved
                  : Boolean(prov.keyEncrypted || (prov.apiKeyMasked && !isDummyMasked))
                return (
                  <div
                    key={prov.id}
                    data-provider-card={prov.id}
                    className="p-4 rounded-xl space-y-3"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold">{providerName(prov)}</span>
                        <span
                          className="inline-flex items-center gap-1 text-[11px]"
                          style={{
                            color:
                              isLocal || hasSaved
                                ? 'var(--status-ok)'
                                : 'var(--text-muted)',
                          }}
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          {isLocal
                            ? prov.type === 'local'
                              ? bi('本地 OpenAI 服务', 'Local OpenAI')
                              : bi('本地 Ollama', 'Local Ollama')
                            : hasSaved
                              ? bi('密钥已配置', 'Key Configured')
                              : bi('待配置密钥', 'Key Needed')}
                        </span>
                        {hasRealSavedKey && (
                          <span
                            data-provider-key-badge={prov.id}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-mono-code"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <ShieldCheck className="w-3 h-3" style={{ color: 'var(--status-ok)' }} />
                            <span>
                              {prov.keyEncrypted ? bi('已加密', 'DPAPI') : bi('已保存', 'Saved')} ·{' '}
                              {prov.apiKeyMasked || '••••'}
                            </span>
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-probe-provider={prov.id}
                          disabled={probingProvId === prov.id}
                          onClick={() => void handleProbeProvider(prov)}
                          title={bi(
                            '请求该端点的 /v1/models 自动获取并更新可用模型列表（支持直接读取输入框中的新 Key）',
                            'Fetch available models from /v1/models using saved or drafted key',
                          )}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-55"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            border: '1px solid var(--border)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${probingProvId === prov.id ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {isLocal
                              ? bi('探测模型', 'Fetch Models')
                              : bi('自动获取模型', 'Fetch Models')}
                          </span>
                        </button>
                        {!isBuiltin && (
                          <button
                            type="button"
                            data-delete-provider={prov.id}
                            onClick={() => void onDeleteProvider(prov.id)}
                            title={bi('删除此自定义端点', 'Delete custom endpoint')}
                            className="p-1.5 rounded-lg cursor-pointer hover:opacity-80"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      <label className="space-y-1">
                        <span style={{ color: 'var(--text-muted)' }}>Base URL</span>
                        <input
                          type="text"
                          value={prov.baseUrl}
                          onChange={(e) =>
                            onUpdateProvider({
                              ...prov,
                              baseUrl: e.target.value,
                              apiKey: '',
                              clearApiKey: false,
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            border: '1px solid var(--border)',
                            color: 'var(--text-primary)',
                          }}
                        />
                      </label>
                      <div className="space-y-1">
                        <span className="block" style={{ color: 'var(--text-muted)' }}>
                          API Key{' '}
                          {isLocal
                            ? bi('(本地无需真实密钥，可选)', '(optional locally)')
                            : hasSaved
                              ? bi('(留空保持现有密钥)', '(leave blank to keep)')
                              : ''}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={draft}
                            placeholder={
                              prov.type === 'ollama'
                                ? 'ollama'
                                : isLocal
                                  ? bi('未设 --api-key 可留空', 'Optional unless --api-key set')
                                  : hasSaved
                                    ? bi('输入新密钥以替换…', 'Paste new key to replace…')
                                    : 'sk-...'
                            }
                            onChange={(e) =>
                              setKeyDrafts((prev) => ({ ...prev, [prov.id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && draft.trim()) {
                                handleSaveProviderKey(prov)
                              }
                            }}
                            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          />
                          {draft.trim() && (
                            <button
                              type="button"
                              onClick={() => handleSaveProviderKey(prov)}
                              className="px-2.5 py-1.5 rounded-lg text-[11px] font-medium text-white cursor-pointer shrink-0"
                              style={{ backgroundColor: 'var(--accent)' }}
                            >
                              {bi('保存', 'Save')}
                            </button>
                          )}
                          {hasRealSavedKey && (
                            <button
                              type="button"
                              onClick={() => handleClearProviderKey(prov)}
                              title={bi('清除已保存的 API Key', 'Clear saved API key')}
                              className="p-1.5 rounded-lg cursor-pointer shrink-0 hover:opacity-80"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-muted)',
                              }}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1.5 text-[11px]">
                      <div className="flex flex-wrap items-center gap-1.5 max-h-36 overflow-y-auto pr-1">
                        <span style={{ color: 'var(--text-muted)' }}>
                          {bi(`可用模型 (${prov.models.length})：`, `Models (${prov.models.length}):`)}
                        </span>
                        {prov.models.map((m) => (
                          <span
                            key={m}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-mono-code"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              color: 'var(--text-secondary)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <span>{m}</span>
                            {prov.models.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleRemoveModelFromProvider(prov, m)}
                                title={bi('移除该模型', 'Remove model')}
                                className="opacity-60 hover:opacity-100 cursor-pointer leading-none"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </span>
                        ))}
                        <div className="inline-flex items-center gap-1 ml-1">
                          <input
                            type="text"
                            data-add-model-input={prov.id}
                            value={modelDraft}
                            placeholder={bi('添加模型名…', 'Add model…')}
                            onChange={(e) =>
                              setModelDrafts((prev) => ({ ...prev, [prov.id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                handleAddModelToProvider(prov)
                              }
                            }}
                            className="w-32 px-2 py-0.5 rounded-md font-mono-code text-[11px] outline-none"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          />
                          <button
                            type="button"
                            data-add-model-btn={prov.id}
                            onClick={() => handleAddModelToProvider(prov)}
                            title={bi('加入可用模型', 'Add model')}
                            className="px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer inline-flex items-center gap-0.5"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <Plus className="w-3 h-3" />
                            <span>{bi('添加', 'Add')}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                    <div className="pt-2.5" style={{ borderTop: '1px solid var(--border)' }}>
                      <CustomHeadersEditor
                        providerId={prov.id}
                        headers={prov.customHeaders ?? []}
                        onSave={(headers) => onSaveProviderHeaders(prov, headers)}
                        onToast={onToast}
                      />
                    </div>
                  </div>
                )
              })}

              {!addingProv ? (
                <button
                  onClick={() => setAddingProv(true)}
                  className="w-full py-2.5 rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                  style={{
                    border: '1px dashed var(--border-strong)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>
                    {bi(
                      '添加自定义 OpenAI 兼容端点（如 llama.cpp / vLLM / SiliconFlow / OpenAI）',
                      'Add custom OpenAI-compatible endpoint (llama.cpp / vLLM / OpenRouter / OpenAI)',
                    )}
                  </span>
                </button>
              ) : (
                <div
                  className="p-4 rounded-xl space-y-3 text-xs"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--accent-border)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold">
                      {bi('新建自定义端点', 'New Custom Endpoint')}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-preset-llamacpp
                        onClick={() => {
                          setNewProvType('local')
                          setNewProvName(bi('本机 llama.cpp', 'Local llama.cpp'))
                          setNewProvUrl('http://127.0.0.1:8080/v1')
                          setNewProvModels('qwen4-35b-a3b')
                          setNewProvKey('')
                          setNewProvHeaders([])
                        }}
                        className="px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent)',
                          border: '1px solid var(--accent-border)',
                        }}
                      >
                        {bi('一键填入 llama.cpp (:8080)', 'Quick-fill llama.cpp (:8080)')}
                      </button>
                      <div
                        className="inline-flex rounded-md overflow-hidden text-[11px]"
                        style={{ border: '1px solid var(--border)' }}
                      >
                        <button
                          type="button"
                          onClick={() => setNewProvType('local')}
                          className="px-2 py-0.5 cursor-pointer"
                          style={{
                            backgroundColor:
                              newProvType === 'local' ? 'var(--accent)' : 'var(--bg-canvas)',
                            color: newProvType === 'local' ? '#fff' : 'var(--text-secondary)',
                          }}
                        >
                          {bi('本地 Local', 'Local')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setNewProvType('cloud')}
                          className="px-2 py-0.5 cursor-pointer"
                          style={{
                            backgroundColor:
                              newProvType === 'cloud' ? 'var(--accent)' : 'var(--bg-canvas)',
                            color: newProvType === 'cloud' ? '#fff' : 'var(--text-secondary)',
                          }}
                        >
                          {bi('云端 Cloud', 'Cloud')}
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      placeholder={
                        newProvType === 'local'
                          ? bi('名称，如 本机 llama.cpp', 'Name, e.g. Local llama.cpp')
                          : bi('名称，如 SiliconFlow', 'Name, e.g. OpenAI')
                      }
                      value={newProvName}
                      onChange={(e) => setNewProvName(e.target.value)}
                      className="px-2.5 py-1.5 rounded-lg outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <input
                      placeholder={
                        newProvType === 'local'
                          ? 'Base URL, e.g. http://127.0.0.1:8080/v1'
                          : 'Base URL, e.g. https://api.openai.com/v1'
                      }
                      value={newProvUrl}
                      onChange={(e) => setNewProvUrl(e.target.value)}
                      className="px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={
                        newProvType === 'local'
                          ? bi('API Key（本地可留空）', 'API Key (optional locally)')
                          : 'API Key'
                      }
                      value={newProvKey}
                      onChange={(e) => setNewProvKey(e.target.value)}
                      className="px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <div className="flex items-center gap-1.5">
                      <input
                        placeholder={bi('模型列表（逗号分隔或自动获取）', 'Models (comma-separated or fetch)')}
                        value={newProvModels}
                        onChange={(e) => setNewProvModels(e.target.value)}
                        className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      <button
                        type="button"
                        data-probe-new-provider="true"
                        disabled={probingNewProv || !newProvUrl.trim()}
                        onClick={() => void handleProbeNewProvider()}
                        title={bi(
                          '请求 /v1/models 自动填充可用模型列表',
                          'Fetch models automatically from /v1/models',
                        )}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <RefreshCw className={`w-3 h-3 ${probingNewProv ? 'animate-spin' : ''}`} />
                        <span>{bi('自动获取', 'Fetch')}</span>
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <button
                      type="button"
                      data-custom-headers-toggle="new"
                      aria-expanded={newProvHeadersOpen}
                      aria-controls="new-provider-custom-headers"
                      onClick={() => setNewProvHeadersOpen((v) => !v)}
                      className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium cursor-pointer text-left"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <ChevronRight
                        className={`w-3.5 h-3.5 shrink-0 transition-transform ${newProvHeadersOpen ? 'rotate-90' : ''}`}
                        style={{ color: 'var(--text-muted)' }}
                      />
                      <ShieldCheck className="w-3.5 h-3.5" style={{ color: 'var(--status-ok)' }} />
                      <span>{bi('自定义请求头（可选）', 'Custom Headers (optional)')}</span>
                      <span className="text-[10px] font-normal" style={{ color: 'var(--text-muted)' }}>
                        {newHeaderDraftCount > 0
                          ? bi(`已添加 ${newHeaderDraftCount} 项`, `${newHeaderDraftCount} added`)
                          : bi('未添加', 'None added')}
                      </span>
                    </button>
                    <div
                      id="new-provider-custom-headers"
                      hidden={!newProvHeadersOpen}
                      className="space-y-1.5"
                      data-custom-headers-body="new"
                    >
                      <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                        {bi(
                          '随该端点的模型请求一并发送；值保存后加密存储，之后仅显示掩码。',
                          'Sent with model requests to this endpoint; values are encrypted on save and only shown masked afterwards.',
                        )}
                      </p>
                      <CustomHeadersFields
                        rows={newProvHeaders}
                        onChange={setNewProvHeaders}
                        idPrefix="new"
                        disabled={probingNewProv}
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      onClick={() => {
                        setAddingProv(false)
                        setNewProvHeaders([])
                        setNewProvHeadersOpen(false)
                      }}
                      className="px-3 py-1 rounded-lg cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {bi('取消', 'Cancel')}
                    </button>
                    <button
                      onClick={handleCreateProvider}
                      className="px-3 py-1 rounded-lg text-white font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      {bi('保存端点', 'Save Endpoint')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'appearance' && (
            <div className="space-y-4 text-xs">
              {/* Interface Language Switcher */}
              <div
                className="p-4 rounded-xl flex flex-wrap items-center justify-between gap-4"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex items-start gap-2.5">
                  <Languages className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <div>
                    <div className="text-[13px] font-semibold">
                      {bi('界面语言 · Interface Language', 'Interface Language · 界面语言')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '即时切换中英文界面文案（不影响你的论文原文、笔记与自定义文件夹名）',
                        'Instantly switch UI language without altering papers, notes, or custom folders',
                      )}
                    </div>
                  </div>
                </div>
                <div
                  className="inline-flex p-1 rounded-lg shrink-0"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <button
                    type="button"
                    data-lang-zh="true"
                    onClick={() => {
                      setLang('zh-CN')
                      onToast('界面语言已切换为简体中文')
                    }}
                    className="px-3 py-1 rounded-md font-medium cursor-pointer transition-colors"
                    style={{
                      backgroundColor: lang === 'zh-CN' ? 'var(--bg-surface)' : 'transparent',
                      color: lang === 'zh-CN' ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    简体中文
                  </button>
                  <button
                    type="button"
                    data-lang-en="true"
                    onClick={() => {
                      setLang('en')
                      onToast('Interface language switched to English')
                    }}
                    className="px-3 py-1 rounded-md font-medium cursor-pointer transition-colors"
                    style={{
                      backgroundColor: lang === 'en' ? 'var(--bg-surface)' : 'transparent',
                      color: lang === 'en' ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    English
                  </button>
                </div>
              </div>

              {/* Theme */}
              <div
                className="p-4 rounded-xl flex flex-wrap items-center justify-between gap-4"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div>
                  <div className="text-[13px] font-semibold">
                    {bi('界面主题（温润人文纸感）', 'Appearance Theme (Warm Editorial)')}
                  </div>
                  <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    {bi(
                      '暖米白纸感与暖深色护眼模式一键切换（深色下 PDF 自动柔和反色）',
                      'Warm cream paper light mode & charcoal eye-care dark mode (auto soft PDF invert)',
                    )}
                  </div>
                </div>
                <div
                  className="inline-flex p-1 rounded-lg shrink-0"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <button
                    onClick={() => onSetTheme('light')}
                    className="px-3 py-1 rounded-md font-medium cursor-pointer"
                    style={{
                      backgroundColor: theme === 'light' ? 'var(--bg-surface)' : 'transparent',
                      color: theme === 'light' ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    {bi('暖米白浅色', 'Warm Light')}
                  </button>
                  <button
                    onClick={() => onSetTheme('dark')}
                    className="px-3 py-1 rounded-md font-medium cursor-pointer"
                    style={{
                      backgroundColor: theme === 'dark' ? 'var(--bg-surface)' : 'transparent',
                      color: theme === 'dark' ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    {bi('暖深色护眼', 'Warm Dark')}
                  </button>
                </div>
              </div>

              {/* Reading interaction prefs */}
              <div
                className="p-4 rounded-xl space-y-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold">
                      {bi('术语极淡虚线下划线', 'Subtle Term Underlines')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '关闭后进入纯无痕原貌模式，但光标移到术语上依然正常触发解释',
                        'Hide dashed underlines for distraction-free reading; hovering still triggers definitions',
                      )}
                    </div>
                  </div>
                  <button
                    onClick={() => onSetShowUnderlines(!showUnderlines)}
                    className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
                    style={{
                      backgroundColor: showUnderlines ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                      border: `1px solid ${showUnderlines ? 'var(--accent-border)' : 'var(--border)'}`,
                      color: showUnderlines ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    {showUnderlines ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                  </button>
                </div>

                <label className="pt-3 flex items-center justify-between gap-3 cursor-pointer"
                  style={{ borderTop: '1px solid var(--border-soft)' }}>
                  <span>
                    <span className="block text-[13px] font-semibold">
                      {bi('翻译时补齐残句', 'Complete partial sentences')}
                    </span>
                    <span className="block mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi('只补到当前句边界。关闭后仅翻译划选文字。', 'Extend incomplete selections to sentence boundaries. Turn off to translate only selected text.')}
                    </span>
                  </span>
                  <input type="checkbox" data-translate-complete="true"
                    style={{ accentColor: 'var(--accent)' }}
                    defaultChecked={localStorage.getItem('pl_translate_complete') !== 'false'}
                    onChange={e => localStorage.setItem('pl_translate_complete', String(e.target.checked))} />
                </label>

                <div
                  className="pt-3 flex flex-wrap items-center justify-between gap-2"
                  style={{ borderTop: '1px solid var(--border-soft)' }}
                >
                  <div>
                    <div className="text-[13px] font-semibold">
                      {bi('默认悬停触发方式', 'Term Hover Trigger')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '也可随时在阅读器顶栏一键切换',
                        'Also switchable anytime in the reader top bar',
                      )}
                    </div>
                  </div>
                  <div
                    className="inline-flex p-1 rounded-lg shrink-0"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    {(
                      [
                        { id: 'auto', label: bi('自动 (~280ms)', 'Auto (~280ms)') },
                        { id: 'alt', label: bi('Alt + 悬停', 'Alt + Hover') },
                        { id: 'click', label: bi('单击触发', 'Click') },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        onClick={() => onSetTriggerMode(m.id)}
                        className="px-2.5 py-1 rounded-md font-medium cursor-pointer"
                        style={{
                          backgroundColor: triggerMode === m.id ? 'var(--bg-surface)' : 'transparent',
                          color: triggerMode === m.id ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div
                  className="pt-3 flex flex-wrap items-center justify-between gap-3"
                  style={{ borderTop: '1px solid var(--border-soft)' }}
                >
                  <div>
                    <div className="text-[13px] font-semibold">
                      {bi('框选公式 / 图表快捷键', 'Formula / Chart Snip Shortcut')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '阅读时按下快捷键即可拉框截取公式或图表（需包含 Ctrl / Alt / Shift 或功能键）',
                        'Press during reading to capture an equation or chart (include Ctrl / Alt / Shift or F-key)',
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => setRecordingShortcut((v) => !v)}
                      className="px-3 py-1.5 rounded-lg font-mono-code font-medium cursor-pointer transition-colors"
                      style={{
                        backgroundColor: recordingShortcut ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                        border: `1px solid ${recordingShortcut ? 'var(--accent-border)' : 'var(--border)'}`,
                        color: recordingShortcut ? 'var(--accent)' : 'var(--text-primary)',
                      }}
                    >
                      {recordingShortcut
                        ? bi('请按下组合键 (Esc 取消)…', 'Press shortcut (Esc to cancel)…')
                        : snipShortcut}
                    </button>
                    {snipShortcut !== 'Alt+Q' && (
                      <button
                        onClick={() => {
                          onSetSnipShortcut('Alt+Q')
                          setRecordingShortcut(false)
                          onToast(bi('已恢复默认快捷键 Alt+Q', 'Reset shortcut to Alt+Q'))
                        }}
                        className="px-2 py-1.5 rounded-lg cursor-pointer"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {bi('恢复默认', 'Reset')}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Library & Import Preferences */}
              <div
                className="p-4 rounded-xl space-y-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="text-[13px] font-semibold">
                  {bi('文献库与导入自动化', 'Library & Import Preferences')}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[12.5px] font-medium">
                      {bi('删除论文前弹窗确认', 'Confirm Before Deleting Papers')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '如果在删除弹窗中勾选了「下次不再询问」，可随时在此处重新开启',
                        'Re-enable here anytime if you previously checked "Don\'t ask again"',
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-toggle-confirm-delete="true"
                    onClick={() => {
                      const next = !confirmBeforeDelete
                      onSetConfirmBeforeDelete(next)
                      onToast(
                        next
                          ? bi('已开启删除论文前确认弹窗', 'Delete confirmation enabled')
                          : bi('已关闭删除论文前确认弹窗', 'Delete confirmation disabled'),
                      )
                    }}
                    className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
                    style={{
                      backgroundColor: confirmBeforeDelete
                        ? 'var(--accent-soft)'
                        : 'var(--bg-canvas)',
                      border: `1px solid ${confirmBeforeDelete ? 'var(--accent-border)' : 'var(--border)'}`,
                      color: confirmBeforeDelete ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    {confirmBeforeDelete ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                  </button>
                </div>

                <div
                  className="pt-3 flex flex-wrap items-center justify-between gap-2"
                  style={{ borderTop: '1px solid var(--border-soft)' }}
                >
                  <div>
                    <div className="text-[12.5px] font-medium">
                      {bi('文档加入后默认生成全文导读', 'Auto-Generate Full-Text Summary on Import')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '上传 PDF、文件夹导入、arXiv 导入或 Zotero 新同步带 PDF 论文时，在后台排队生成中文导读',
                        'Queue background AI summary generation for newly imported or synced PDFs (off by default)',
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-toggle-auto-summary="true"
                    onClick={() =>
                      void onUpdateIngestPrefs({
                        autoSummaryOnImport: !ingestPrefs.autoSummaryOnImport,
                      })
                    }
                    className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
                    style={{
                      backgroundColor: ingestPrefs.autoSummaryOnImport
                        ? 'var(--accent-soft)'
                        : 'var(--bg-canvas)',
                      border: `1px solid ${ingestPrefs.autoSummaryOnImport ? 'var(--accent-border)' : 'var(--border)'}`,
                      color: ingestPrefs.autoSummaryOnImport
                        ? 'var(--accent)'
                        : 'var(--text-secondary)',
                    }}
                  >
                    {ingestPrefs.autoSummaryOnImport ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                  </button>
                </div>

                <div
                  className="pt-3 flex flex-wrap items-center justify-between gap-2"
                  style={{ borderTop: '1px solid var(--border-soft)' }}
                >
                  <div>
                    <div className="text-[12.5px] font-medium">
                      {bi(
                        '文档加入后默认建立关键词 / 术语检索索引',
                        'Auto-Build Keyword & Term Index on Import',
                      )}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '关闭后导入速度更快，仅在首次打开阅读该 PDF 时按需建立全文检索与术语定位索引',
                        'When off, imports skip full-text/term indexing until the PDF is first opened',
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-toggle-auto-index="true"
                    onClick={() =>
                      void onUpdateIngestPrefs({
                        autoIndexOnImport: !ingestPrefs.autoIndexOnImport,
                      })
                    }
                    className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
                    style={{
                      backgroundColor: ingestPrefs.autoIndexOnImport
                        ? 'var(--accent-soft)'
                        : 'var(--bg-canvas)',
                      border: `1px solid ${ingestPrefs.autoIndexOnImport ? 'var(--accent-border)' : 'var(--border)'}`,
                      color: ingestPrefs.autoIndexOnImport
                        ? 'var(--accent)'
                        : 'var(--text-secondary)',
                    }}
                  >
                    {ingestPrefs.autoIndexOnImport ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                  </button>
                </div>
              </div>

              {/* Font Stack */}
              <div
                className="p-4 rounded-xl space-y-1.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="text-[13px] font-semibold">
                  {bi('当前字体栈（已离线打包）', 'Bundled Offline Typography')}
                </div>
                <div className="font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {bi('界面控件：Inter + Noto Sans SC', 'UI Controls: Inter + Noto Sans SC')}
                </div>
                <div className="font-editorial text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                  {bi(
                    '导读与术语释义：Source Serif 4 + 思源宋体 — 温润清晰、久读舒缓。',
                    'Editorial & Glossary: Source Serif 4 — calm, crisp typography built for deep reading.',
                  )}
                </div>
                <div className="font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {bi('公式与编号：JetBrains Mono', 'Code & IDs: JetBrains Mono')}
                </div>
              </div>

              {/* Data Dir & Backup */}
              <div
                className="p-4 rounded-xl space-y-2.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[13px] font-semibold">
                    {bi('数据目录、备份与安全', 'Data Directory, Backup & Security')}
                  </div>
                  {systemInfo && (
                    <span className="font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      v{systemInfo.version}
                    </span>
                  )}
                </div>
                <div
                  className="px-2.5 py-1.5 rounded-lg font-mono-code text-[11px] break-all"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-soft)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {bi('当前数据目录：', 'Data directory: ')}
                  {systemInfo?.dataDir ?? bi('加载中…', 'Loading…')}
                </div>
                <label className="flex items-center gap-2 text-[11.5px] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={stripKeysOnBackup}
                    onChange={(e) => setStripKeysOnBackup(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span style={{ color: 'var(--text-secondary)' }}>
                    {bi(
                      '导出备份时剔除 API Key（适合跨机迁移或分享文献库）',
                      'Strip API keys from backup snapshot (recommended for sharing or migration)',
                    )}
                  </span>
                </label>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {bi(
                      '升级或重装不会覆盖此处数据；密钥默认受本机 DPAPI 加密保护',
                      'Upgrades preserve this folder; keys are protected at rest via Windows DPAPI',
                    )}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      onClick={() => void handleDownloadBackup()}
                      disabled={backingUp}
                      className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer disabled:opacity-60"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>
                        {backingUp
                          ? bi('正在打包…', 'Exporting…')
                          : bi('一键备份 (.zip)', 'Backup (.zip)')}
                      </span>
                    </button>
                    {window.paperlensDesktop?.isDesktop && (
                      <>
                        {systemInfo?.dataDir && (
                          <button
                            onClick={() => void window.paperlensDesktop?.openPath(systemInfo.dataDir)}
                            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            {bi('打开数据目录', 'Open Folder')}
                          </button>
                        )}
                        <button
                          onClick={() => void window.paperlensDesktop?.openDocs()}
                          className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                          style={{
                            backgroundColor: 'var(--accent-soft)',
                            border: '1px solid var(--accent-border)',
                            color: 'var(--accent)',
                          }}
                        >
                          {bi('查看使用说明书', 'Open Guide')}
                        </button>
                        <button
                          onClick={() => void window.paperlensDesktop?.openLicenses?.()}
                          className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                          style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}
                        >
                          {bi('许可与源码', 'Licenses & Source')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {systemInfo?.staticSource === 'override' && window.paperlensDesktop?.isDesktop && (
                  <div
                    className="pt-2.5 mt-1 flex flex-wrap items-center justify-between gap-2 text-[11.5px]"
                    style={{ borderTop: '1px solid var(--border-soft)' }}
                  >
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {bi('当前启用本机前端热更版', 'Active local frontend override')}
                      {systemInfo.overrideBuiltAt ? ` (${systemInfo.overrideBuiltAt})` : ''}
                    </span>
                    <button
                      onClick={() => {
                        if (
                          !window.confirm(
                            bi(
                              '确定移除本机 frontend_override 热更目录并重启恢复安装包内置前端？',
                              'Remove local frontend_override and restart with the built-in bundle?',
                            ),
                          )
                        ) {
                          return
                        }
                        setResettingOverride(true)
                        void window.paperlensDesktop
                          ?.resetFrontendOverride()
                          .catch(() => setResettingOverride(false))
                      }}
                      disabled={resettingOverride}
                      className="px-2.5 py-1 rounded-lg font-medium cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {resettingOverride
                        ? bi('正在重启恢复…', 'Restarting…')
                        : bi('恢复内置前端', 'Restore Built-in UI')}
                    </button>
                  </div>
                )}
              </div>

              {/* Translation Cache */}
              <div
                data-translation-cache-card="true"
                className="p-4 rounded-xl space-y-2.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-[13px] font-semibold">
                      {bi('翻译缓存', 'Translation Cache')}
                    </div>
                    <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        '只清空翻译缓存，不会删除已保存的翻译笔记',
                        'Only clears cached translations — saved translation notes are never deleted',
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <span
                      data-translation-cache-stats="true"
                      aria-live="polite"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color:
                          translationCache.status === 'error'
                            ? 'var(--status-warn)'
                            : 'var(--text-secondary)',
                      }}
                    >
                      {(translationCache.status === 'loading' || clearingTranslationCache) && (
                        <RefreshCw className="w-3 h-3 animate-spin" />
                      )}
                      <span>
                        {translationCache.status === 'loading'
                          ? bi('翻译缓存加载中…', 'Loading translation cache…')
                          : translationCache.status === 'ready'
                            ? bi(
                                `翻译缓存 ${translationCache.count} 条`,
                                `Translation cache: ${translationCache.count} ${translationCache.count === 1 ? 'entry' : 'entries'}`,
                              )
                            : bi('翻译缓存读取失败', 'Failed to load translation cache')}
                      </span>
                    </span>
                    <button
                      type="button"
                      data-clear-translation-cache="true"
                      disabled={clearingTranslationCache}
                      onClick={() => void handleClearTranslationCache()}
                      title={bi(
                        '清空全部翻译缓存（不会删除已保存的翻译笔记）',
                        'Clear all cached translations (saved translation notes are kept)',
                      )}
                      className="px-3 py-1.5 rounded-lg font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>
                        {clearingTranslationCache
                          ? bi('清空中…', 'Clearing…')
                          : bi('清空缓存', 'Clear Cache')}
                      </span>
                    </button>
                  </div>
                </div>

                {translationCache.status === 'error' && (
                  <div
                    role="alert"
                    data-translation-cache-load-error="true"
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-[11.5px]"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-soft)',
                      color: 'var(--status-warn)',
                    }}
                  >
                    <span className="inline-flex items-start gap-1.5 min-w-0">
                      <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
                      <span className="break-all">
                        {bi('读取翻译缓存条数失败：', 'Failed to read translation cache: ')}
                        {translationCache.message}
                      </span>
                    </span>
                    <button
                      type="button"
                      data-retry-translation-cache="true"
                      disabled={clearingTranslationCache}
                      onClick={() => void loadTranslationCacheStats()}
                      className="px-2.5 py-1 rounded-lg font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-55 disabled:cursor-not-allowed"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>{bi('重试', 'Retry')}</span>
                    </button>
                  </div>
                )}

                {translationCacheClearError && (
                  <div
                    role="alert"
                    data-translation-cache-clear-error="true"
                    className="flex items-start gap-1.5 text-[11.5px]"
                    style={{ color: 'var(--status-warn)' }}
                  >
                    <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
                    <span className="break-all">
                      {bi('清空翻译缓存失败：', 'Failed to clear translation cache: ')}
                      {translationCacheClearError}
                    </span>
                  </div>
                )}
              </div>

              {/* Network Proxy */}
              <div
                className="p-4 rounded-xl space-y-2.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold">
                    <Globe className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span>
                      {bi(
                        '网络与代理（权威词典 / 术语包社区源）',
                        'Network & Proxy (Wikipedia / Term Pack Feeds)',
                      )}
                    </span>
                  </div>
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {netConfig.detectedSystemProxy
                      ? `${bi('系统代理：', 'System proxy: ')}${netConfig.detectedSystemProxy}`
                      : bi('未检测到系统代理', 'No system proxy detected')}
                  </span>
                </div>

                <div className="flex flex-wrap gap-2 text-xs">
                  {(
                    [
                      { id: 'auto', label: bi('自动跟随系统代理（推荐）', 'Follow System Proxy (Recommended)') },
                      { id: 'direct', label: bi('直连（不使用代理）', 'Direct Connection') },
                      { id: 'custom', label: bi('自定义代理地址', 'Custom Proxy URL') },
                    ] as const
                  ).map((opt) => {
                    const active = netConfig.mode === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setNetConfig((prev) => ({ ...prev, mode: opt.id }))
                          if (opt.id !== 'custom') {
                            void api
                              .saveNetworkConfig({ mode: opt.id })
                              .then((saved) => {
                                setNetConfig(saved)
                                onToast(bi('网络代理策略已更新', 'Proxy policy updated'))
                              })
                              .catch(() => {})
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg font-medium cursor-pointer"
                        style={{
                          backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                          border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                          color: active ? 'var(--accent)' : 'var(--text-secondary)',
                        }}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>

                {netConfig.mode === 'custom' && (
                  <div className="flex items-center gap-2 pt-1">
                    <input
                      type="text"
                      value={netConfig.proxyUrl}
                      onChange={(e) =>
                        setNetConfig((prev) => ({ ...prev, proxyUrl: e.target.value }))
                      }
                      placeholder={bi('例如 http://127.0.0.1:7890', 'e.g. http://127.0.0.1:7890')}
                      className="flex-1 px-2.5 py-1.5 rounded-lg font-mono-code text-xs outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <button
                      type="button"
                      disabled={savingNet}
                      onClick={() => {
                        setSavingNet(true)
                        void api
                          .saveNetworkConfig({ mode: 'custom', proxyUrl: netConfig.proxyUrl })
                          .then((saved) => {
                            setNetConfig(saved)
                            onToast(bi('已保存自定义代理地址', 'Custom proxy URL saved'))
                          })
                          .catch((err) =>
                            onToast(err instanceof Error ? err.message : bi('保存失败', 'Save failed')),
                          )
                          .finally(() => setSavingNet(false))
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      {savingNet ? bi('保存中…', 'Saving…') : bi('保存', 'Save')}
                    </button>
                  </div>
                )}

                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {bi(
                    '开代理时自动通过代理加速访问 Wikipedia / Wikidata / GitHub 社区源；未开代理连续超时会自动降级为离线模式并保留历史缓存。',
                    'Automatically routes Wikipedia, Wikidata, and term pack feeds through your proxy when active; gracefully falls back to local cache if offline.',
                  )}
                </p>
              </div>
            </div>
          )}

          {tab === 'zotero' && (
            <div className="space-y-4 text-xs">
              {/* Local Directory Snapshot Card */}
              <div
                className="p-4 rounded-xl space-y-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <FolderOpen className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span className="text-[13px] font-semibold">
                      {bi('本地 Zotero 数据目录（只读快照）', 'Local Zotero Data Directory (Read-Only Snapshot)')}
                    </span>
                  </div>
                  {zotProbe && (
                    <span
                      className="px-2 py-0.5 rounded-full text-[10.5px] font-medium inline-flex items-center gap-1"
                      style={{
                        backgroundColor: zotProbe.sqliteFound
                          ? 'var(--badge-l1-bg)'
                          : zotProbe.localApiOnline
                            ? 'var(--badge-l2-bg)'
                            : 'var(--accent-soft)',
                        color: zotProbe.sqliteFound
                          ? 'var(--badge-l1-fg)'
                          : zotProbe.localApiOnline
                            ? 'var(--badge-l2-fg)'
                            : 'var(--accent)',
                      }}
                    >
                      {zotProbe.sqliteFound || zotProbe.localApiOnline ? (
                        <CheckCircle2 className="w-3 h-3" />
                      ) : (
                        <AlertCircle className="w-3 h-3" />
                      )}
                      <span>
                        {zotProbe.sqliteFound
                          ? bi('zotero.sqlite 已就绪', 'zotero.sqlite ready')
                          : zotProbe.localApiOnline
                            ? bi('本地 API 在线', 'Local API online')
                            : bi('未检测到数据库', 'Database not found')}
                      </span>
                    </span>
                  )}
                </div>

                <label className="block space-y-1">
                  <span style={{ color: 'var(--text-muted)' }}>
                    {bi(
                      '数据目录路径（留空自动探测系统默认路径；临时副本只读打开，绝不锁库或修改原库）',
                      'Data directory (leave blank to auto-detect; opened via temp snapshot — never locks or modifies Zotero)',
                    )}
                  </span>
                  <div className="flex flex-wrap sm:flex-nowrap gap-2">
                    <input
                      type="text"
                      value={zotDataDir}
                      onChange={(e) => setZotDataDir(e.target.value)}
                      placeholder={bi(
                        '留空自动探测，或填如 C:\\Users\\<用户名>\\Zotero',
                        'Leave blank to auto-detect, e.g. C:\\Users\\<user>\\Zotero',
                      )}
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    {window.paperlensDesktop?.isDesktop && (
                      <button
                        onClick={() => {
                          void window.paperlensDesktop
                            ?.selectDirectory(zotDataDir)
                            .then((picked) => {
                              if (picked) setZotDataDir(picked)
                            })
                        }}
                        className="px-2.5 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {bi('选择文件夹', 'Browse')}
                      </button>
                    )}
                    <button
                      onClick={() => void handleSaveAndProbeZotero(false)}
                      disabled={probingZotero}
                      className="px-3 py-1.5 rounded-lg font-medium flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${probingZotero ? 'animate-spin' : ''}`} />
                      <span>{bi('保存并探测', 'Save & Probe')}</span>
                    </button>
                  </div>
                </label>

                {zotProbe && (
                  <div
                    className="p-2.5 rounded-lg text-[11.5px] leading-relaxed"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-soft)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <div>{zotProbe.hint}</div>
                    {zotProbe.resolvedDataDir && (
                      <div className="mt-1 font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {bi('实际解析目录：', 'Resolved path: ')}
                        {zotProbe.resolvedDataDir} · PDF storage:{' '}
                        {zotProbe.storageExists ? bi('存在', 'found') : bi('暂未创建', 'missing')}
                      </div>
                    )}
                  </div>
                )}

                <label className="flex items-center gap-2 cursor-pointer select-none pt-1">
                  <input
                    type="checkbox"
                    checked={zotAutoSync}
                    onChange={(e) => {
                      const next = e.target.checked
                      setZotAutoSync(next)
                      void api
                        .saveZoteroConfig({ autoSyncOnStartup: next })
                        .then((r) => {
                          syncZotKeyMeta(r.config)
                          onZoteroStatusUpdated?.(r.probe, r.config)
                        })
                        .catch(() => {})
                    }}
                    className="accent-[var(--accent)]"
                  />
                  <span style={{ color: 'var(--text-secondary)' }}>
                    {bi(
                      '启动 PaperLens 时自动在后台增量同步 Zotero（保留本地自定义目录）',
                      'Auto-sync Zotero incrementally on startup (preserves local folder overrides)',
                    )}
                  </span>
                </label>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {zotLastSync
                      ? `${bi('上次同步：', 'Last sync: ')}${zotLastSync} (${zotLastSummary})`
                      : bi(
                          '同步策略：秒拉目录与元信息，打开 PDF 时再按需建立术语索引',
                          'Strategy: instant metadata sync; PDFs are indexed on demand when opened',
                        )}
                  </div>
                  <button
                    onClick={() => void handleSyncZoteroClick('auto')}
                    disabled={syncingZotero}
                    className="px-3.5 py-1.5 rounded-lg font-medium text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingZotero ? 'animate-spin' : ''}`} />
                    <span>
                      {syncingZotero
                        ? bi('正在增量同步…', 'Syncing…')
                        : bi('立即增量同步 Zotero', 'Sync Zotero Now')}
                    </span>
                  </button>
                </div>
              </div>

              {/* Optional Cloud Web API Card */}
              <div
                className="p-4 rounded-xl space-y-3"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                    <span className="text-[13px] font-semibold">
                      {bi(
                        'Zotero 云端 Web API（可选 · 手动回写笔记与云端拉取）',
                        'Zotero Cloud Web API (Optional · Manual Note Pushback)',
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {zotHasApiKey && (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-mono-code"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <ShieldCheck className="w-3 h-3" style={{ color: 'var(--status-ok)' }} />
                        <span>
                          {zotKeyEncrypted ? bi('已加密', 'DPAPI') : bi('已保存', 'Saved')} ·{' '}
                          {zotApiKeyMasked || '••••'}
                        </span>
                      </span>
                    )}
                    {zotProbe?.webApiConfigured && (
                      <span
                        className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                        style={{
                          backgroundColor: zotProbe.webApiOnline
                            ? 'var(--badge-l1-bg)'
                            : 'var(--accent-soft)',
                          color: zotProbe.webApiOnline ? 'var(--badge-l1-fg)' : 'var(--accent)',
                        }}
                      >
                        {zotProbe.webApiOnline
                          ? zotProbe.webApiWriteAccess
                            ? bi('云端已连通（可写笔记）', 'Connected (write enabled)')
                            : bi('云端已连通（只读 Key）', 'Connected (read-only)')
                          : bi('云端未连通', 'Offline')}
                      </span>
                    )}
                  </div>
                </div>

                <p className="text-[11.5px] leading-relaxed m-0" style={{ color: 'var(--text-muted)' }}>
                  {bi(
                    '绝对不会自动写回 Zotero。仅当你在右侧导读栏主动点击「回写 Zotero」时，才会通过官方 Web API（请求头鉴权）生成/更新一条带 ',
                    'PaperLens never auto-writes to Zotero. Notes are only pushed when you explicitly click "Push to Zotero", tagged with ',
                  )}
                  <code className="font-mono-code">PaperLens</code>
                  {bi(' 标签的子笔记。', '.')}
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="space-y-1">
                    <span style={{ color: 'var(--text-muted)' }}>
                      {bi('Zotero User ID（数字 ID）', 'Zotero User ID (numeric)')}
                    </span>
                    <input
                      type="text"
                      value={zotUserId}
                      onChange={(e) => setZotUserId(e.target.value)}
                      placeholder={bi('例如 12345678', 'e.g. 12345678')}
                      className="w-full px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                  </label>
                  <div className="space-y-1">
                    <span className="block" style={{ color: 'var(--text-muted)' }}>
                      {bi(
                        'Private API Key（需勾选 Allow notes access）',
                        'Private API Key (enable "Allow notes access")',
                      )}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={zotApiKey}
                        onChange={(e) => setZotApiKey(e.target.value)}
                        placeholder={
                          zotHasApiKey
                            ? bi('留空保持现有密钥，或粘贴替换…', 'Leave blank to keep saved key…')
                            : bi('在 zotero.org/settings/keys 生成', 'Create at zotero.org/settings/keys')
                        }
                        className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg font-mono-code outline-none"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      {zotHasApiKey && (
                        <button
                          type="button"
                          onClick={() => void handleSaveAndProbeZotero(false, true)}
                          title={bi('清除已保存的 Zotero API Key', 'Clear saved Zotero API key')}
                          className="p-1.5 rounded-lg cursor-pointer shrink-0 hover:opacity-80"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            border: '1px solid var(--border)',
                            color: 'var(--text-muted)',
                          }}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    onClick={() => void handleSaveAndProbeZotero(false)}
                    disabled={probingZotero}
                    className="px-3 py-1.5 rounded-lg font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {bi('保存密钥并测试连通性', 'Save Key & Test')}
                  </button>
                  <button
                    onClick={() => void handleSyncZoteroClick('web')}
                    disabled={syncingZotero || !zotUserId.trim() || (!zotHasApiKey && !zotApiKey.trim())}
                    className="px-3 py-1.5 rounded-lg font-medium cursor-pointer disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }}
                  >
                    {bi('仅从云端 API 拉取同步', 'Sync via Cloud API Only')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
