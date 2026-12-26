import { ShortcutsTab } from './settings/ShortcutsTab'
import { DataTab } from './settings/DataTab'
import { UsageTab } from './settings/UsageTab'
import { Database, Keyboard, ChartColumn } from 'lucide-react'
import { useEffect, useState } from 'react'
import { BookOpen, Cloud, Cpu, Sliders, X } from 'lucide-react'
import { api, type BootstrapResponse } from '../api/client'
import { useI18n } from '../i18n'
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
import { AppearanceTab } from './settings/AppearanceTab'
import { ProvidersTab } from './settings/ProvidersTab'
import { RoutingTab } from './settings/RoutingTab'
import { ZoteroTab } from './settings/ZoteroTab'

interface SettingsModalProps {
  onOpenPaper:(id:string)=>void
  open: boolean
  initialTab?: 'routing' | 'providers' | 'appearance' | 'zotero' | 'usage' | 'data' | 'shortcuts'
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
  confirmBeforeDelete: boolean
  onSetConfirmBeforeDelete: (v: boolean) => void
  ingestPrefs: IngestPreferences
  onUpdateIngestPrefs: (patch: Partial<IngestPreferences>) => Promise<void> | void
  onZoteroSynced: (bootstrap: BootstrapResponse, summaryText: string) => void
  onZoteroStatusUpdated?: (probe: ZoteroProbeResult, config: ZoteroConfig) => void
  onToast: (msg: string) => void
}

export function SettingsModal({
  open,
  onOpenPaper,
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
  confirmBeforeDelete,
  onSetConfirmBeforeDelete,
  ingestPrefs,
  onUpdateIngestPrefs,
  onZoteroSynced,
  onZoteroStatusUpdated,
  onToast,
}: SettingsModalProps) {
  const { bi } = useI18n()
  const [tab, setTab] = useState<'routing' | 'providers' | 'appearance' | 'zotero' | 'usage' | 'data' | 'shortcuts'>(initialTab)
  const [zotDataDir, setZotDataDir] = useState('')
  const [zotUserId, setZotUserId] = useState('')
  const [zotApiKey, setZotApiKey] = useState('')
  const [zotHasApiKey, setZotHasApiKey] = useState(false)
  const [zotApiKeyMasked, setZotApiKeyMasked] = useState('')
  const [zotKeyEncrypted, setZotKeyEncrypted] = useState(false)
  const [zotApiKeyInvalid, setZotApiKeyInvalid] = useState(false)
  const [zotAutoSync, setZotAutoSync] = useState(false)
  const [zotLastSync, setZotLastSync] = useState<string | null>(null)
  const [zotLastSummary, setZotLastSummary] = useState('')
  const [zotProbe, setZotProbe] = useState<ZoteroProbeResult | null>(null)
  const [netConfig, setNetConfig] = useState<NetworkProxyConfig>({
    mode: 'auto',
    proxyUrl: '',
    effectiveProxy: null,
    detectedSystemProxy: null,
  })
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null)

  const syncZotKeyMeta = (cfg: ZoteroConfig) => {
    setZotHasApiKey(Boolean(cfg.hasApiKey))
    setZotApiKeyMasked(cfg.apiKeyMasked ?? '')
    setZotKeyEncrypted(Boolean(cfg.keyEncrypted))
    setZotApiKeyInvalid(Boolean(cfg.apiKeyInvalid))
  }

  useEffect(() => {
    if (open) {
      setTab(initialTab)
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

  if (!open) return null

  return (
    <div
      data-settings-modal="true"
      className="fixed inset-0 z-[85] flex items-center justify-center p-4 backdrop-blur-[2px]"
      style={{ backgroundColor: 'rgba(24, 21, 18, 0.42)' }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-bubble w-full max-w-[830px] max-h-[86vh] rounded-2xl flex flex-col overflow-hidden"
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
            {id:'data' as const,label:bi('数据与备份','Data & backup'),icon:Database},
            {id:'usage' as const,label:bi('用量与费用','Usage & costs'),icon:ChartColumn},
            {id:'shortcuts' as const,label:bi('快捷键','Shortcuts'),icon:Keyboard},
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
          {tab==='data' && <DataTab en={bi('zh','en')==='en'}/>}
          {tab==='usage' && <UsageTab providers={providers} onOpenPaper={onOpenPaper}/>}
          {tab==='shortcuts' && <ShortcutsTab/>}
          {tab === 'routing' && (
            <RoutingTab
              providers={providers}
              taskRoutes={taskRoutes}
              onUpdateRoute={onUpdateRoute}
              onToast={onToast}
            />
          )}

          {tab === 'providers' && (
            <ProvidersTab
              open={open}
              providers={providers}
              systemInfo={systemInfo}
              onUpdateProvider={onUpdateProvider}
              onAddProvider={onAddProvider}
              onSaveProviderHeaders={onSaveProviderHeaders}
              onDeleteProvider={onDeleteProvider}
              onProbeProvider={onProbeProvider}
              onToast={onToast}
            />
          )}

          {tab === 'appearance' && (
            <AppearanceTab
              open={open}
              theme={theme}
              onSetTheme={onSetTheme}
              showUnderlines={showUnderlines}
              onSetShowUnderlines={onSetShowUnderlines}
              triggerMode={triggerMode}
              onSetTriggerMode={onSetTriggerMode}
              confirmBeforeDelete={confirmBeforeDelete}
              onSetConfirmBeforeDelete={onSetConfirmBeforeDelete}
              ingestPrefs={ingestPrefs}
              onUpdateIngestPrefs={onUpdateIngestPrefs}
              systemInfo={systemInfo}
              netConfig={netConfig}
              setNetConfig={setNetConfig}
              onToast={onToast}
            />
          )}

          {tab === 'zotero' && (
            <ZoteroTab
              zotDataDir={zotDataDir}
              setZotDataDir={setZotDataDir}
              zotUserId={zotUserId}
              setZotUserId={setZotUserId}
              zotApiKey={zotApiKey}
              setZotApiKey={setZotApiKey}
              zotHasApiKey={zotHasApiKey}
              zotApiKeyMasked={zotApiKeyMasked}
              zotKeyEncrypted={zotKeyEncrypted}
              zotApiKeyInvalid={zotApiKeyInvalid}
              zotAutoSync={zotAutoSync}
              setZotAutoSync={setZotAutoSync}
              zotLastSync={zotLastSync}
              setZotLastSync={setZotLastSync}
              zotLastSummary={zotLastSummary}
              setZotLastSummary={setZotLastSummary}
              zotProbe={zotProbe}
              setZotProbe={setZotProbe}
              syncZotKeyMeta={syncZotKeyMeta}
              onZoteroSynced={onZoteroSynced}
              onZoteroStatusUpdated={onZoteroStatusUpdated}
              onToast={onToast}
            />
          )}
        </div>
      </div>
    </div>
  )
}
