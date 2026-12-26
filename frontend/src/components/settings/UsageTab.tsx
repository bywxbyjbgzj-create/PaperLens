import { useEffect, useState } from 'react'
import type { ModelProvider } from '../../types'
import { useI18n } from '../../i18n'

type Price = {currency:'CNY'|'USD',inputPerM:number,cachedInputPerM:number,outputPerM:number}
type Prices = Record<string,Price>
type Row = {key:string,title?:string,calls:number,failed:number,input:number,cached:number,output:number,missing:number,unpriced:number,cost:Record<string,number>}
const routes = {
  summary:['导读','Summary'],term_l3:['术语','Terms'],translate:['翻译','Translate'],
  explain:['解释','Explain'],vision_formula:['识图','Vision'],classify:['整理','Classify'],mindmap:['思维导图','Mind map']
}
const empty:Price={currency:'CNY',inputPerM:0,cachedInputPerM:0,outputPerM:0}
const tokens = (r:Row)=>r.input+r.output
const money = (rows:Row[])=>['CNY','USD'].flatMap(c=>rows.some(r=>c in r.cost)
  ? [c+' '+rows.reduce((s,r)=>s+(r.cost[c]||0),0).toLocaleString(undefined,{maximumFractionDigits:8})] : []).join(' · ')||'—'

async function request<T>(path:string,method='GET',data?:Prices):Promise<T>{
  const response=await fetch('/api/usage'+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
  if(!response.ok)throw Error(String(response.status))
  return response.json()
}

export function UsageTab({providers,onOpenPaper}:{providers:ModelProvider[],onOpenPaper?:(id:string)=>void,en?:boolean}){
  const {bi}=useI18n()
  const [prices,setPrices]=useState<Prices>({})
  const [state,setState]=useState<Row[][]>([[],[],[],[],[]])
  const [feedback,setFeedback]=useState('')
  const [currency,setCurrency]=useState('CNY')
  const [today,month,days,papers,models]=state
  const [daily,setDaily]=useState(false)
  const date=new Date()
  const start=(d:number)=>new Date(date.getFullYear(),date.getMonth(),d).toISOString()
  async function load(){
    const query=(group:string,from:string)=>request<Row[]>('/summary?groupBy='+group+'&from='+from)
    const [saved,...rows]=await Promise.all([request<Prices>('/prices'),query('task',start(date.getDate())),
      query('task',start(1)),query('day',start(date.getDate()-29)),query('paper',start(1)),query('model',start(1))])
    setPrices(saved)
    setState(rows)
  }
  const fail=(err:unknown)=>setFeedback(bi('操作失败 ','Request failed ')+String(err))
  useEffect(()=>{void load().catch(fail)},[])
  async function update(clear=false){
    if(clear&&!confirm(bi('永久清空所有用量记录？','Permanently delete all usage records?')))return
    try{
      if(clear)await request('','DELETE')
      else await request('/prices','PUT',prices)
      await load()
      setFeedback(bi('已更新','Updated'))
    }catch(err){fail(err)}
  }
  const sum=(key:keyof Pick<Row,'input'|'cached'|'missing'|'unpriced'>)=>(daily?today:month).reduce((s,r)=>s+r[key],0)
  const max=Math.max(1,...days.map(tokens))
  const keys=new Set([...providers.flatMap(p=>p.models.map(m=>p.id+'::'+m)),...Object.keys(prices),...models.map(r=>r.key)])
  const field='min-w-0 rounded border border-current/20 bg-transparent p-1'
  return <div className="space-y-4 text-xs" style={{color:'var(--text-primary)'}}>
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      {[[bi('今日 Token','Tokens today'),today.reduce((s,r)=>s+tokens(r),0).toLocaleString()],
        [bi('今日费用','Cost today'),money(today)],[bi('本月费用','Cost this month'),money(month)],
        [bi('本月缓存命中','Monthly cache hits'),month.some(r=>r.input)?(100*month.reduce((s,r)=>s+r.cached,0)/month.reduce((s,r)=>s+r.input,0)).toFixed(1)+'%':'—']
      ].map(([label,value])=><div className="rounded-xl border border-current/15 p-3" key={label}>
        <span className="opacity-70">{label}</span><div className="mt-1 text-sm font-semibold">{value}</div>
      </div>)}
    </div>
    <h3 className="font-semibold">{bi('路由明细','Task breakdown')} <select className={field} value={daily?'day':'month'} onChange={e=>setDaily(e.target.value==='day')}><option value="month">{bi('本月','This month')}</option><option value="day">{bi('今日','Today')}</option></select></h3>
    <div className="overflow-auto"><table className="w-full whitespace-nowrap text-right">
      <thead><tr>{bi('路由 调用 失败 输入 缓存 输出 未上报 费用','Task Calls Failed Input Cached Output Missing Cost').split(' ').map(h=><th key={h} className="p-1">{h}</th>)}</tr></thead>
      <tbody>{Object.entries(routes).map(([key,label])=>{
        const row=(daily?today:month).find(r=>r.key===key)
        return <tr key={key} className="border-t border-current/10"><td className="py-2">{bi(label[0],label[1])}</td>
          {[row?.calls,row?.failed,row?.input,row?.cached,row?.output,row?.missing].map((n,i)=><td key={i}>{n||0}</td>)}
          <td>{money(row?[row]:[])}</td></tr>
      })}</tbody>
    </table></div>
    <p className="opacity-70">{bi('未上报 '+sum('missing')+' 次，未定价 '+sum('unpriced')+' 次，均不计费。本地端点默认免费。',
      sum('missing')+' unreported and '+sum('unpriced')+' unpriced calls excluded. Local endpoints default to free.')}</p>
    <h3 className="font-semibold">{bi('近 30 天 Token','Tokens over 30 days')}</h3>
    <div className="flex h-20 items-end gap-1 border-b border-current/15">
      {Array.from({length:30},(_,i)=>{
        const d=new Date(date.getFullYear(),date.getMonth(),date.getDate()-29+i)
        const key=[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
        const day=days.find(r=>r.key===key)
        const n=day?tokens(day):0
        return <div key={key} title={key+' · '+n} className="flex-1 rounded-t bg-teal-500" style={{height:n?Math.max(2,n/max*100)+'%':0}}/>
      })}
    </div>
    <h3 className="font-semibold">{bi('本月论文费用前十','Top 10 papers this month')} <select className={field} value={currency} onChange={e=>setCurrency(e.target.value)}><option>CNY</option><option>USD</option></select></h3>
    {papers.filter(p=>p.title&&p.cost[currency]>0).sort((a,b)=>b.cost[currency]-a.cost[currency]).slice(0,10).map(p=>
      <button key={p.key} className="flex w-full justify-between gap-3 hover:underline" onClick={()=>onOpenPaper?.(p.key)}>
        <span className="truncate">{p.title}</span><span className="shrink-0">{money([p])}</span></button>)}
    <h3 className="font-semibold">{bi('每百万 Token 单价','Price per million tokens')}</h3>
    <p>{bi('按输入、缓存输入、输出顺序填写。保存后历史费用将一起重算，币种分别统计。','Enter input, cached input and output rates. Saving recalculates past costs by currency.')}</p>
    {Array.from(keys).map(k=>{
      const price=prices[k]||empty
      const change=(patch:Partial<Price>)=>setPrices({...prices,[k]:{...price,...patch}})
      const [id,...model]=k.split('::')
      return <div key={k} className="grid grid-cols-[2fr_65px_1fr_1fr_1fr_20px] items-center gap-2">
        <span className="truncate" title={k}>{providers.find(p=>p.id===id)?.name||id} · {model.join('::')}</span>
        <select className={field} value={price.currency} onChange={e=>change({currency:e.target.value as Price['currency']})}><option>CNY</option><option>USD</option></select>
        {(['inputPerM','cachedInputPerM','outputPerM'] as const).map(name=>
          <input key={name} className={field} aria-label={k+' '+name} type="number" min="0" step="any" placeholder="—"
            value={prices[k]?.[name]??''} onChange={e=>change({[name]:Math.max(0,Number(e.target.value))})}/>)}
        <button title={bi('移除单价','Remove price')} onClick={()=>{const next={...prices};delete next[k];setPrices(next)}}>×</button>
      </div>
    })}
    <div className="flex items-center gap-3">
      <button className="rounded-lg bg-teal-700 px-3 py-2 text-white" onClick={()=>update()}>{bi('保存价格','Save prices')}</button>
      <span role="status">{feedback}</span>
      <button className="ml-auto text-red-500" onClick={()=>update(true)}>{bi('清空用量记录','Clear usage')}</button>
    </div>
  </div>
}
