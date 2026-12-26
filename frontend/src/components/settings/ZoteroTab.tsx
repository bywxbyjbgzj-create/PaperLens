import { useState, type Dispatch, type SetStateAction } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { api, type BootstrapResponse } from '../../api/client'
import { useI18n } from '../../i18n'
import { isMacPlatform } from '../../utils/platform'
import type { ZoteroConfig, ZoteroProbeResult } from '../../types'

interface ZoteroTabProps {
  zotDataDir: string
  setZotDataDir: Dispatch<SetStateAction<string>>
  zotUserId: string
  setZotUserId: Dispatch<SetStateAction<string>>
  zotApiKey: string
  setZotApiKey: Dispatch<SetStateAction<string>>
  zotHasApiKey: boolean
  zotApiKeyMasked: string
  zotKeyEncrypted: boolean
  zotApiKeyInvalid?: boolean
  zotAutoSync: boolean
  setZotAutoSync: Dispatch<SetStateAction<boolean>>
  zotLastSync: string | null
  setZotLastSync: Dispatch<SetStateAction<string | null>>
  zotLastSummary: string
  setZotLastSummary: Dispatch<SetStateAction<string>>
  zotProbe: ZoteroProbeResult | null
  setZotProbe: Dispatch<SetStateAction<ZoteroProbeResult | null>>
  syncZotKeyMeta: (cfg: ZoteroConfig) => void
  onZoteroSynced: (bootstrap: BootstrapResponse, summaryText: string) => void
  onZoteroStatusUpdated?: (probe: ZoteroProbeResult, config: ZoteroConfig) => void
  onToast: (msg: string) => void
}

export function ZoteroTab({
  zotDataDir,
  setZotDataDir,
  zotUserId,
  setZotUserId,
  zotApiKey,
  setZotApiKey,
  zotHasApiKey,
  zotApiKeyMasked,
  zotKeyEncrypted,
  zotApiKeyInvalid,
  zotAutoSync,
  setZotAutoSync,
  zotLastSync,
  setZotLastSync,
  zotLastSummary,
  setZotLastSummary,
  zotProbe,
  setZotProbe,
  syncZotKeyMeta,
  onZoteroSynced,
  onZoteroStatusUpdated,
  onToast,
}: ZoteroTabProps) {
  const { bi } = useI18n()
  const isMac = isMacPlatform()
  const [probingZotero, setProbingZotero] = useState(false)
  const [syncingZotero, setSyncingZotero] = useState(false)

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
      onToast(
        err instanceof Error ? err.message : bi('保存 Zotero 配置失败', 'Failed to save Zotero config'),
      )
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

  return (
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
                isMac
                  ? '留空自动探测，或填如 ~/Zotero'
                  : '留空自动探测，或填如 C:\\Users\\<用户名>\\Zotero',
                isMac
                  ? 'Leave blank to auto-detect, e.g. ~/Zotero'
                  : 'Leave blank to auto-detect, e.g. C:\\Users\\<user>\\Zotero',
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
            {zotApiKeyInvalid && (
              <span
                data-zotero-reauth-badge="true"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--status-warn)',
                  color: 'var(--status-warn)',
                }}
              >
                <AlertCircle className="w-3 h-3" />
                <span>{bi('密钥失效，需重新填写', 'Key invalid — re-enter')}</span>
              </span>
            )}
            {zotHasApiKey && !zotApiKeyInvalid && (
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
                  {zotKeyEncrypted ? bi('已加密', isMac ? 'Keychain' : 'DPAPI') : bi('已保存', 'Saved')} ·{' '}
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

        {zotApiKeyInvalid && (
          <div
            role="alert"
            className="px-3 py-2 rounded-lg text-[11.5px] flex items-center gap-2"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--status-warn)',
              color: 'var(--status-warn)',
            }}
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>
              {bi(
                '已保存的 Zotero API Key 在当前设备或账户下无法解密，请重新输入并点击「保存密钥并测试连通性」。',
                'The stored Zotero API key could not be decrypted on this device/account. Please re-enter it and click "Save Key & Test".',
              )}
            </span>
          </div>
        )}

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
  )
}
