import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { api } from '../../api/client'
import { isLocalProvider, useI18n } from '../../i18n'
import type { CustomHeader, ModelProvider, SystemInfo } from '../../types'
import {
  CustomHeadersEditor,
  CustomHeadersFields,
  buildHeaderPayload,
  type CustomHeaderDraft,
} from '../CustomHeadersEditor'

interface ProvidersTabProps {
  open: boolean
  providers: ModelProvider[]
  systemInfo: SystemInfo | null
  onUpdateProvider: (provider: ModelProvider) => void
  onAddProvider: (provider: ModelProvider) => void
  onSaveProviderHeaders: (
    provider: ModelProvider,
    customHeaders: CustomHeader[],
  ) => Promise<ModelProvider | null>
  onDeleteProvider: (providerId: string) => Promise<void>
  onProbeProvider: (provider: ModelProvider, apiKeyDraft?: string) => Promise<boolean>
  onToast: (msg: string) => void
}

export function ProvidersTab({
  open,
  providers,
  systemInfo,
  onUpdateProvider,
  onAddProvider,
  onSaveProviderHeaders,
  onDeleteProvider,
  onProbeProvider,
  onToast,
}: ProvidersTabProps) {
  const { bi, providerName } = useI18n()
  const [probingProvId, setProbingProvId] = useState<string | null>(null)
  const [probingNewProv, setProbingNewProv] = useState(false)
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

  useEffect(() => {
    if (open) {
      setKeyDrafts({})
    }
  }, [open])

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
        systemInfo?.secretEncryption === 'keychain'
          ? 'API Key 已通过 macOS 钥匙串 (Keychain) 加密保存'
          : systemInfo?.secretEncryption === 'dpapi'
            ? 'API Key 已通过本机 DPAPI 加密保存'
            : 'API Key 已安全保存至本地数据库',
        systemInfo?.secretEncryption === 'keychain'
          ? 'API key encrypted via macOS Keychain and saved'
          : systemInfo?.secretEncryption === 'dpapi'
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

  return (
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
            {systemInfo?.secretEncryption === 'keychain'
              ? bi(
                  'API Key 与自定义请求头已启用 macOS 钥匙串 (Keychain) 加密存储；接口仅返回脱敏掩码，绝不明文回传前端。',
                  'API keys and custom request headers are encrypted at rest via macOS Keychain; backend endpoints only return masked previews.',
                )
              : systemInfo?.secretEncryption === 'dpapi'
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
        const needsReauth = prov.status === 'needs_reauth'
        return (
          <div
            key={prov.id}
            data-provider-card={prov.id}
            className="p-4 rounded-xl space-y-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: `1px solid ${needsReauth ? 'var(--status-warn)' : 'var(--border)'}`,
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">{providerName(prov)}</span>
                {needsReauth ? (
                  <span
                    data-provider-reauth-badge={prov.id}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--status-warn)',
                      border: '1px solid var(--status-warn)',
                    }}
                  >
                    <AlertTriangle className="w-3 h-3" />
                    <span>{bi('密钥失效，需重新填写', 'Key invalid — re-enter')}</span>
                  </span>
                ) : (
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
                )}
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
                      {prov.keyEncrypted
                        ? bi(
                            '已加密',
                            systemInfo?.secretEncryption === 'keychain' ? 'Keychain' : 'DPAPI',
                          )
                        : bi('已保存', 'Saved')}{' '}
                      · {prov.apiKeyMasked || '••••'}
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

            {needsReauth && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg text-[11.5px] flex items-center gap-2"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--status-warn)',
                  color: 'var(--status-warn)',
                }}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {bi(
                    '此端点的加密密钥在当前设备或账户下无法解密（常见于跨机恢复备份），请重新填写 API Key 或自定义请求头并保存。',
                    'The stored encrypted key could not be decrypted on this device/account (e.g. after cross-machine restore). Please re-enter and save your API key or custom headers.',
                  )}
                </span>
              </div>
            )}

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
  )
}
