import {useEffect,useState} from 'react'
import {useI18n} from './i18n'

const url='/api/settings/ui-prefs'
function snapshot(){
 return JSON.stringify(Object.fromEntries(Object.entries(localStorage).filter(([key])=>key.startsWith('pl_'))))
}

// Serialize in-flight saves so an older preference set cannot win a backup race.
let pending=Promise.resolve()
export function flushPreferences(body=snapshot()){
 pending=pending.catch(()=>{}).then(async()=>{
   const response=await fetch(url,{method:'PUT',headers:{'Content-Type':'application/json'},body})
   if(!response.ok)throw Error('Failed to save preferences ('+response.status+')')
 })
 return pending
}

export async function prepareDesktopPreferences(){
 if(!window.paperlensDesktop?.isDesktop)return
 const info=await window.paperlensDesktop.getDesktopInfo()
 const previous=localStorage.getItem('lastLibrary')
 const response=await fetch(url,{cache:'no-store'})
 if(!response.ok)return
 const {prefs,result}=await response.json()
 const restored=result?.ok&&localStorage.getItem('lastRestore')!==String(result.restoredAt)
 if(restored || (previous!==info.dataDir && Object.keys(prefs).length)){
   for(const key of Object.keys(localStorage))if(key.startsWith('pl_'))localStorage.removeItem(key)
   for(const [key,value] of Object.entries(prefs)){
     if(key.startsWith('pl_')&&typeof value==='string')localStorage.setItem(key,value)
   }
   if(restored)localStorage.setItem('lastRestore',String(result.restoredAt))
 }
 localStorage.setItem('lastLibrary',info.dataDir)
}

interface NoticeAction {
 label: string
 onClick: () => void
 accent?: boolean
}

export function DataNotice(){
 const {bi}=useI18n()
 const [notice,set]=useState('')
 const [actions,setActions]=useState<NoticeAction[]>([])
 const openSettingsTab=(target:string)=>{
   window.dispatchEvent(new CustomEvent('pl-settings',{detail:target}))
   set('')
 }
 useEffect(()=>{
   let disposed=false,interval=0
   Promise.all([
     fetch(url).then(r=>r.json()),
     window.paperlensDesktop?.isDesktop && window.paperlensDesktop.previous
       ? Promise.all([window.paperlensDesktop.previous(), window.paperlensDesktop.getDesktopInfo()]).catch(()=>[null,null] as const)
       : Promise.resolve([null,null] as const),
   ]).then(async ([{prefs,result,secrets,enabled},[prevDir,desktopInfo]])=>{
     if(disposed)return
     const id=String(result?.restoredAt)
     if(result?.ok&&localStorage.getItem('lastRestore')!==id){
       for(const k of Object.keys(localStorage))if(k.startsWith('pl_'))localStorage.removeItem(k)
       for(const [k,v] of Object.entries(prefs))if(k.startsWith('pl_')&&typeof v==='string')localStorage.setItem(k,v)
       localStorage.setItem('lastRestore',id)
       location.reload()
       return
     }
     const reauthList: string[] = Array.isArray(secrets) ? secrets : []
     const migKey = prevDir && desktopInfo?.dataDir ? `${prevDir}->${desktopInfo.dataDir}` : ''
     if(reauthList.length){
       const hasZotero=reauthList.includes('zotero')
       const hasProviders=reauthList.some(s=>s!=='zotero')
       const btns: NoticeAction[] = []
       if(hasProviders) btns.push({label:bi('API 端点设置','API Endpoints'),onClick:()=>openSettingsTab('providers'),accent:true})
       if(hasZotero) btns.push({label:bi('Zotero 设置','Zotero'),onClick:()=>openSettingsTab('zotero'),accent:!hasProviders})
       setActions(btns)
       set(bi(`${reauthList.length} 个密钥需要重新填写`,`${reauthList.length} keys need reauthorization`))
     }else if(result&&localStorage.getItem('restoreSeen')!==JSON.stringify(result)){
       let canUndo=false
       if(result.ok){
         try{
           const cfgResp=await fetch('/api/system/backup/config')
           if(cfgResp.ok){const cfg=await cfgResp.json();canUndo=Boolean(cfg?.undo)}
         }catch{/* ignore */}
       }
       if(disposed)return
       const btns: NoticeAction[] = []
       if(result.ok&&canUndo){
         btns.push({
           label:bi('撤销本次恢复','Undo restore'),
           accent:true,
           onClick:()=>{
             if(!window.confirm(bi('撤销本次恢复并重启？','Undo this restore and restart?')))return
             void fetch('/api/system/restore/undo',{method:'POST'}).then(async r=>{
               if(!r.ok)throw Error(r.statusText)
               if(window.paperlensDesktop?.relaunch)await window.paperlensDesktop.relaunch()
               else alert(bi('请手动重启后端','Restart the backend manually'))
             }).catch(e=>alert(String(e)))
           },
         })
       }
       btns.push({label:bi('查看设置','Settings'),onClick:()=>openSettingsTab('data')})
       setActions(btns)
       const when=result.date?` (${String(result.date).slice(0,10)})`:''
       set(result.ok?bi(`已从备份恢复${when}`,`Restored from backup${when}`):String(result.error||bi('恢复失败','Restore failed')))
       localStorage.setItem('restoreSeen',JSON.stringify(result))
     }else if(migKey&&localStorage.getItem('pl_migration_seen')!==migKey){
       setActions([
         {label:bi('打开旧目录','Open previous folder'),accent:true,onClick:()=>{void window.paperlensDesktop?.openPrevious()}},
         {label:bi('查看设置','Settings'),onClick:()=>openSettingsTab('data')},
       ])
       set(bi(`已切换到 ${desktopInfo!.dataDir}，旧目录仍保留在 ${prevDir}`,`Switched to ${desktopInfo!.dataDir}. Previous folder kept at ${prevDir}`))
       localStorage.setItem('pl_migration_seen',migKey)
     }else if(enabled&&!localStorage.getItem('autoSeen')){
       setActions([{label:bi('查看设置','Settings'),onClick:()=>openSettingsTab('data')}])
       set(bi('已开启每日自动备份（仅数据库，保留 7 份）','Daily database backups enabled. Keeps 7 copies.'))
       localStorage.setItem('autoSeen','1')
     }
     let saved=JSON.stringify(prefs)
     interval=window.setInterval(async()=>{
       const body=snapshot()
       if(body!==saved){
         try{await flushPreferences(body);saved=body}catch(error){console.warn(error)}
       }
     },800)
   }).catch(console.warn)
   return ()=>{disposed=true;clearInterval(interval)}
 },[])
 return notice?<div role="status" className="fixed top-2 left-1/2 -translate-x-1/2 z-50 max-w-[92vw] rounded-lg bg-slate-800 text-white shadow-md px-3.5 py-2.5 text-xs flex flex-wrap items-center gap-3">
 <span className="break-all">{notice}</span>
 {actions.map(a=><button key={a.label} onClick={a.onClick} className={`underline underline-offset-2 cursor-pointer shrink-0 ${a.accent?'text-amber-300 font-medium':''}`}>{a.label}</button>)}
 <button onClick={()=>set('')} className="opacity-80 hover:opacity-100 cursor-pointer shrink-0">{bi('知道了','Dismiss')}</button></div>:null
}
