import {useEffect,useRef,useState} from 'react'
import {AlertCircle,Download,RefreshCw,Trash2} from 'lucide-react'
import {flushPreferences} from '../../DataNotice'
import {api} from '../../api/client'
import {useI18n} from '../../i18n'
import type {SystemInfo} from '../../types'

type TranslationCacheStatsState =
  | { status: 'loading' }
  | { status: 'ready'; count: number }
  | { status: 'error'; message: string }


const desktop = window.paperlensDesktop
const STAT_LABELS_ZH: Record<string, string> = {
  papers: '论文',
  notes: '笔记',
  mindmaps: '导图',
  matrices: '矩阵',
  terms: '术语',
}

function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
async function call(path:string, body?:object,method=body?'POST':'GET'){
 const r=await fetch('/api/system/'+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
 const data=await r.json()
 if(!r.ok) throw Error(data.detail||r.statusText)
 return data
}
export function DataTab({en}:{en:boolean}){
 const {bi}=useI18n()
 const open=true
 const [systemInfo,info]=useState<SystemInfo|null>(null)
 const [previous,remember]=useState('')
 const [cfg,set]=useState<any>()
 const [list,show]=useState<string[]>([])
 const [msg,onToast]=useState('')
 const [progress,track]=useState('')
 const [includeBackups,include]=useState(false)
 const [preview,view]=useState<any>()
 const run=(f:()=>Promise<unknown>)=>void f().catch(e=>onToast(String(e)))
 async function reload(){
    if(desktop?.previous)remember((await desktop.previous()) || '')
    info(await api.getSystemInfo())
    set(await call('backup/config'))
    show(await call('backup/list'))
 }
 useEffect(()=>run(reload),[])
 async function restart(){
    if(desktop)await desktop.relaunch()
    else alert(bi('请手动重启后端','Restart the backend manually'))
 }
 async function inspect(path?:string){
    const chosen = path || (desktop ? await desktop.selectFile() : prompt(bi('本地 ZIP 文件路径','Local ZIP path')))
    if(chosen)view(await call('restore/inspect',{path:chosen}))
 }
 async function migrate(){
    if(!desktop)return
    const target=await desktop.selectDirectory()
    if(!target)return
    const body={target,includeBackups}
    const check=await call('datadir/check',body)
    if(!confirm([check.mode==='switch'?bi('切换到已有目录，不合并','Switch without merging'):bi('复制资料，保留旧目录','Copy library and retain original'),target,
      bi('需要 / 可用 (字节) ','Required / free bytes ')+check.required+' / '+check.free,
      check.warning?bi('同步冲突可能损坏数据库，建议只同步备份','Sync conflicts may damage SQLite. Sync backups only.'):''].join('\n')))return
    await flushPreferences()
    let job=await call('datadir/migrate',body)
    try{
      while(job.state==='running'){
        track(job.bytes+' / '+job.required+' B')
        await new Promise(r=>setTimeout(r,400))
        job=await call('datadir/migrate/status')
      }
      if(job.state!=='done')throw Error(job.error)
      await desktop.setDataDir({target:job.target,mode:job.mode})
    }finally{track('')}
 }
  const [backingUp, setBackingUp] = useState(false)
  const [stripKeysOnBackup, setStripKeysOnBackup] = useState(false)
  const [resettingOverride, setResettingOverride] = useState(false)
  const [translationCache, setTranslationCache] = useState<TranslationCacheStatsState>({
    status: 'loading',
  })
  const [clearingTranslationCache, setClearingTranslationCache] = useState(false)
  const [translationCacheClearError, setTranslationCacheClearError] = useState<string | null>(null)
  const cacheStatsReqId = useRef(0)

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
    if (!open) return
    void loadTranslationCacheStats()
  }, [open])



  const handleDownloadBackup = async () => {
    setBackingUp(true)
    try {
      await flushPreferences()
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
      await loadTranslationCacheStats()
    } finally {
      setClearingTranslationCache(false)
    }
  }


 return <div className="space-y-4 text-xs">
 {msg&&<button role="status" onClick={()=>onToast('')} className="sticky top-0 p-3 rounded-xl bg-amber-100 text-black">{msg} ×</button>}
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
            {systemInfo?.secretEncryption === 'keychain'
              ? bi(
                  '升级或重装不会覆盖此处数据；密钥默认受 macOS 钥匙串 (Keychain) 加密保护',
                  'Upgrades preserve this folder; keys are protected at rest via macOS Keychain',
                )
              : systemInfo?.secretEncryption === 'none'
                ? bi(
                    '升级或重装不会覆盖此处数据；当前平台未启用系统密钥库加密',
                    'Upgrades preserve this folder; system keychain encryption is unavailable on this platform',
                  )
                : bi(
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
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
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


 {cfg&&<section className="space-y-3 border rounded-xl p-4 [&_button]:border [&_button]:rounded-lg [&_button]:p-2 [&_input]:border [&_input]:rounded [&_input]:p-1" style={{borderColor:'var(--border)'}}>
 <h3 className="font-semibold text-sm">{bi('自动备份','Automatic backups')}</h3>
 <p>{bi('仅备份托管文件，不含 Zotero 外部 PDF。','External Zotero PDFs are excluded.')}</p>
 <div className="flex flex-wrap gap-3">
 {['enabled','includePdfs','stripKeys'].map((k,i)=><label key={k}><input type="checkbox" checked={cfg[k]} onChange={e=>set({...cfg,[k]:e.target.checked})}/> {(en?['Enabled','Include PDFs','Strip API keys']:['启用','包含 PDF','剔除密钥'])[i]}</label>)}
 <select value={cfg.intervalHours} onChange={e=>set({...cfg,intervalHours:+e.target.value})}><option value={24}>{bi('每天','Daily')}</option><option value={168}>{bi('每周','Weekly')}</option></select>
 <label>{bi('保留份数','Keep')} <input type="number" min={1} max={365} value={cfg.keep} onChange={e=>set({...cfg,keep:+e.target.value})}/></label></div>
 <input aria-label="Backup folder" className="w-full" value={cfg.dir} onChange={e=>set({...cfg,dir:e.target.value})}/>
 {desktop&&<button onClick={()=>run(async()=>{const dir=await desktop.selectDirectory();if(dir)set({...cfg,dir})})}>{bi('选择目录','Browse')}</button>}
 <button onClick={()=>run(async()=>{set(await call('backup/config',cfg,'PUT'));await reload();onToast(bi('已保存','Saved'))})}>{bi('保存设置','Save')}</button>
 <button onClick={()=>run(async()=>{await call('backup/config',cfg,'PUT');await flushPreferences();await call('backup/run',{});await reload()})}>{bi('立即备份','Back up now')}</button>
 {cfg.sameDrive&&<p>{bi('同盘备份无法防范硬盘损坏，建议选择其他磁盘。','Choose another drive to protect against disk failure.')}</p>}
 <p style={{color:'var(--text-muted)'}}>
   {cfg.lastRunAt
     ? [
         bi('上次备份：','Last backup: ') + cfg.lastRunAt,
         cfg.lastResult ? String(cfg.lastResult) : '',
         formatBytes(cfg.lastSizeBytes),
       ].filter(Boolean).join(' · ')
     : bi('尚未运行过自动备份','No automatic backups yet')}
 </p>
 <h3 className="font-semibold text-sm">{bi('恢复','Restore')}</h3>
 <button onClick={()=>run(()=>inspect())}>{bi('从备份文件恢复…','Restore from ZIP…')}</button>
 {cfg.undo&&<button onClick={()=>run(async()=>{if(confirm(bi('撤销恢复并重启？','Undo and restart?'))){await call('restore/undo',{});await restart()}})}>{bi('撤销上次恢复','Undo restore')}</button>}
 {list.map(p=><button className="block" key={p} onClick={()=>run(()=>inspect(p))}>{p.split(/[\\/]/).pop()}</button>)}
 {preview&&<div role="dialog" className="rounded-xl p-4 space-y-3 border">
 <b>{bi('恢复预览','Restore preview')} · {preview.version} · {preview.createdAt}</b>
 <p>{preview.legacy?bi('旧版备份，无完整性摘要','Legacy archive without integrity digest'):'SHA-256 ✓'} · {preview.stripKeys?bi('已剔除密钥','Keys stripped'):bi('可能含密钥','May contain keys')}</p>
 <p>{Object.entries(preview.stats).map(([k,v])=>(en?k:(STAT_LABELS_ZH[k] ?? k))+' '+v).join(' · ')}</p>
 <p>{preview.pdfs?bi('将替换资料库与 PDF','Replaces database and PDFs'):bi('仅替换数据库，保留当前 PDF','Replaces database only. Keeps current PDFs.')}</p>
 <button onClick={()=>run(async()=>{await flushPreferences();await call('restore/stage',{token:preview.token});view(null);await restart()})}>{bi('确认恢复并重启','Restore and restart')}</button>
 <button onClick={()=>view(null)}>{bi('取消','Cancel')}</button></div>}
 <h3 className="font-semibold text-sm">{bi('数据目录','Data directory')} · {formatBytes(cfg.size) || '0 B'}</h3>
 {desktop&&!desktop.development?<><label><input type="checkbox" checked={includeBackups} onChange={e=>include(e.target.checked)}/>{bi('复制 backups','Copy backups')}</label>
 <button disabled={!!progress} onClick={()=>run(migrate)}>{bi('更改…','Change…')}</button>
 {previous&&<div className="flex flex-wrap items-center gap-2 pt-1" style={{color:'var(--text-secondary)'}}>
   <span className="break-all">{bi(`旧目录 ${previous} 仍保留，确认无误后可手动删除`,`Previous folder ${previous} is preserved and can be deleted manually after verification`)}</span>
   <button onClick={()=>run(async()=>{
     const res=await desktop.openPrevious()
     if(res&&typeof res==='object'&&'ok' in res&&!res.ok)throw Error(res.error||bi('旧目录不存在或无法打开','Previous folder unavailable'))
   })}>{bi('打开旧目录','Open previous folder')}</button>
 </div>}
 {progress&&<button onClick={()=>run(()=>call('datadir/migrate/cancel',{}))}>{progress} · {bi('取消','Cancel')}</button>}</>:bi('开发模式不支持更改数据目录','Changing folders is unavailable in development')}
 </section>}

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

</div>
}
