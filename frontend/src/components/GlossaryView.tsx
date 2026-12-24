import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Package,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import type { TermDomain, TermEntry, TermOrigin, TermPack } from '../types'
import { downloadTextFile, parseCsvRows } from '../utils/termMatcher'
import { MathText } from './MathText'

interface GlossaryViewProps {
  terms: TermEntry[]
  termsCount?: number
  termsRevision?: number
  termPacks?: TermPack[]
  onAddTerm: (entry: Omit<TermEntry, 'id' | 'updatedAt'>) => void
  onUpdateTerm: (entry: TermEntry) => void
  onDeleteTerm: (id: string) => void
  onImportTerms: (entries: Omit<TermEntry, 'id' | 'updatedAt'>[]) => void
  onOpenMarket?: () => void
  onInstallPackData?: (packData: Record<string, unknown>) => void
  onToggleIgnoreTerm?: (termId: string, ignored: boolean) => void
  onVerifyTerm?: (termId: string) => void
  onResetTermOverride?: (termId: string) => void
  onToast: (msg: string) => void
}

const DOMAINS: TermDomain[] = [
  'AI / LLM',
  'Systems & GPU',
  'Optimization',
  'RL & Alignment',
  'CV & Multimodal',
  'Math',
  'Biology',
]

const ORIGIN_LABEL: Record<TermOrigin, { zh: string; en: string; bg: string; fg: string }> = {
  l1: { zh: 'L1 本地库', en: 'L1 Local', bg: 'var(--badge-l1-bg)', fg: 'var(--badge-l1-fg)' },
  l2: { zh: 'L2 维基百科', en: 'L2 Wiki', bg: 'var(--badge-l2-bg)', fg: 'var(--badge-l2-fg)' },
  l3: { zh: 'L3 AI 沉淀', en: 'L3 AI', bg: 'var(--badge-l3-bg)', fg: 'var(--badge-l3-fg)' },
}

export function GlossaryView({
  terms,
  termsCount,
  termsRevision = 0,
  termPacks = [],
  onAddTerm,
  onUpdateTerm,
  onDeleteTerm,
  onImportTerms,
  onOpenMarket,
  onInstallPackData,
  onToggleIgnoreTerm,
  onVerifyTerm,
  onResetTermOverride,
  onToast,
}: GlossaryViewProps) {
  const { bi, isEn } = useI18n()
  const [query, setQuery] = useState('')
  const [domainFilter, setDomainFilter] = useState<'all' | TermDomain>('all')
  const [originFilter, setOriginFilter] = useState<'all' | TermOrigin>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'verified' | 'ai_draft' | 'ignored' | 'favorited' | 'unmastered' | 'mastered'>('all')
  const [packFilter, setPackFilter] = useState<string>('all')
  const [serverItems, setServerItems] = useState<TermEntry[]>([])
  const [serverTotal, setServerTotal] = useState<number | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const pageRequest = useRef<AbortController | null>(null)
  const [loadingPage, setLoadingPage] = useState(false)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<TermEntry | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const useServerPaging = (termsCount ?? terms.length) > 0 && terms.length === 0 || (termsCount ?? 0) > terms.length || true

  useEffect(() => {
    if (!useServerPaging) return
    const ctrl = new AbortController()
    setNextCursor(null)
    const timer = window.setTimeout(() => {
      setLoadingPage(true)
      api.searchTerms(
        {
          q: query,
          domain: domainFilter,
          origin: originFilter,
          status: statusFilter,
          packId: packFilter,
          limit: 24,
        },
        ctrl.signal,
      )
        .then((res) => {
          if (ctrl.signal.aborted) return
          setServerItems(res.items)
          setNextCursor(res.nextCursor)
          if (typeof res.total === 'number') setServerTotal(res.total)
          else setServerTotal(null)
        })
        .catch(() => {
          /* preserve previous view on transient abort/error */
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setLoadingPage(false)
        })
    }, 35)
    return () => {
      pageRequest.current?.abort()
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [useServerPaging, query, domainFilter, originFilter, statusFilter, packFilter, termsRevision])

  const loadMore = () => {
    if (!nextCursor || loadingPage) return
    const ctrl = new AbortController()
    pageRequest.current = ctrl
    setLoadingPage(true)
    api.searchTerms({
      q: query,
      domain: domainFilter,
      origin: originFilter,
      status: statusFilter,
      packId: packFilter,
      cursor: nextCursor,
      limit: 24,
    }, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return
        setServerItems((prev) => [...prev, ...res.items])
        setNextCursor(res.nextCursor)
      })
      .catch(() => {})
      .finally(() => { if (!ctrl.signal.aborted) setLoadingPage(false) })
  }

  // Form fields
  const [termEn, setTermEn] = useState('')
  const [termZh, setTermZh] = useState('')
  const [aliasesStr, setAliasesStr] = useState('')
  const [domain, setDomain] = useState<TermEntry['domain']>('AI / LLM')
  const [briefDef, setBriefDef] = useState('')
  const [detailDef, setDetailDef] = useState('')

  const domains = useMemo(() => [...new Set([...DOMAINS, ...terms.map(t => t.domain), ...serverItems.map(t => t.domain)])], [terms, serverItems])
  const filteredTerms = useMemo(() => {
    if (useServerPaging) return serverItems
    const q = query.trim().toLowerCase()
    return terms.filter((t) => {
      if (domainFilter !== 'all' && t.domain !== domainFilter) return false
      if (originFilter !== 'all' && t.origin !== originFilter) return false
      if (statusFilter === 'verified' && (t.ignored || !t.verified)) {
        return false
      }
      if (statusFilter === 'ai_draft' && !(t.isAiGenerated && !t.verified)) return false
      if (statusFilter === 'ignored' && !t.ignored) return false
      if (packFilter === 'personal' && (t.packId || (t.packIds && t.packIds.length > 0))) return false
      if (
        packFilter !== 'all' &&
        packFilter !== 'personal' &&
        t.packId !== packFilter &&
        !(t.packIds ?? []).includes(packFilter)
      ) {
        return false
      }
      if (!q) return true
      return (
        t.termEn.toLowerCase().includes(q) ||
        t.termZh.toLowerCase().includes(q) ||
        t.aliases.some((a) => a.toLowerCase().includes(q)) ||
        t.briefDef.toLowerCase().includes(q)
      )
    })
  }, [useServerPaging, serverItems, terms, domainFilter, originFilter, statusFilter, packFilter, query])

  const openCreate = () => {
    setEditing(null)
    setTermEn('')
    setTermZh('')
    setAliasesStr('')
    setDomain('AI / LLM')
    setBriefDef('')
    setDetailDef('')
    setEditorOpen(true)
  }

  const openEdit = (entry: TermEntry) => {
    setEditing(entry)
    setTermEn(entry.termEn)
    setTermZh(entry.termZh)
    setAliasesStr(entry.aliases.join(', '))
    setDomain(entry.domain)
    setBriefDef(entry.briefDef)
    setDetailDef(entry.detailDef)
    setEditorOpen(true)
  }

  const handleSave = () => {
    if (!termEn.trim() || !termZh.trim() || !briefDef.trim()) {
      onToast('请至少填写英文原词、中文译名和一句话简明定义')
      return
    }
    const aliases = aliasesStr
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)

    if (editing) {
      onUpdateTerm({
        ...editing,
        termEn: termEn.trim(),
        termZh: termZh.trim(),
        aliases,
        domain,
        briefDef: briefDef.trim(),
        detailDef: detailDef.trim(),
        updatedAt: new Date().toISOString().slice(0, 10),
      })
    } else {
      onAddTerm({
        termEn: termEn.trim(),
        termZh: termZh.trim(),
        aliases,
        domain,
        briefDef: briefDef.trim(),
        detailDef: detailDef.trim(),
        origin: 'l1',
      })
    }
    setEditorOpen(false)
  }

  const handleExportJson = () => {
    downloadTextFile(
      'paperlens_glossary.json',
      JSON.stringify(terms, null, 2),
      'application/json;charset=utf-8',
    )
    onToast(`已导出 ${terms.length} 条术语为 JSON`)
  }

  const handleExportCsv = () => {
    const header = 'term_en,term_zh,aliases,domain,brief_def,detail_def'
    const escapeCsv = (s: string) => `"${s.replace(/"/g, '""')}"`
    const rows = terms.map((t) =>
      [t.termEn, t.termZh, t.aliases.join('|'), t.domain, t.briefDef, t.detailDef]
        .map(escapeCsv)
        .join(','),
    )
    downloadTextFile('paperlens_glossary.csv', [header, ...rows].join('\n'), 'text/csv;charset=utf-8')
    onToast(`已导出 ${terms.length} 条术语为 CSV`)
  }

  const handleImportFile = async (file: File) => {
    try {
      const raw = await file.text()
      if (file.name.endsWith('.json')) {
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed) && parsed && typeof parsed === 'object' && Array.isArray(parsed.terms)) {
          if (onInstallPackData) {
            onInstallPackData(parsed as Record<string, unknown>)
            return
          }
        }
        if (!Array.isArray(parsed)) throw new Error('JSON 须为词条数组或标准术语包格式')
        const valid: Omit<TermEntry, 'id' | 'updatedAt'>[] = parsed
          .filter((x) => x.termEn && x.termZh)
          .map((x) => ({
            termEn: String(x.termEn),
            termZh: String(x.termZh),
            aliases: Array.isArray(x.aliases) ? x.aliases.map(String) : [],
            domain: DOMAINS.includes(x.domain) ? x.domain : 'AI / LLM',
            briefDef: String(x.briefDef ?? ''),
            detailDef: String(x.detailDef ?? ''),
            origin: 'l1',
          }))
        onImportTerms(valid)
      } else {
        const rows = parseCsvRows(raw)
        const imported: Omit<TermEntry, 'id' | 'updatedAt'>[] = []
        for (let i = 1; i < rows.length; i++) {
          const cols = rows[i]
          if (cols[0] && cols[1]) {
            imported.push({
              termEn: cols[0],
              termZh: cols[1],
              aliases: cols[2] ? cols[2].split('|').map((s) => s.trim()).filter(Boolean) : [],
              domain: DOMAINS.includes(cols[3] as TermEntry['domain'])
                ? (cols[3] as TermEntry['domain'])
                : 'AI / LLM',
              briefDef: cols[4] ?? '',
              detailDef: cols[5] ?? '',
              origin: 'l1',
            })
          }
        }
        onImportTerms(imported)
      }
    } catch (err) {
      onToast(`导入失败：${err instanceof Error ? err.message : '文件格式有误'}`)
    }
  }

  const displayTotal = termsCount ?? serverTotal ?? terms.length
  const l1Count = useServerPaging ? displayTotal : terms.filter((t) => t.origin === 'l1').length
  const l2Count = useServerPaging ? serverItems.filter((t) => t.origin === 'l2').length : terms.filter((t) => t.origin === 'l2').length
  const l3Count = useServerPaging ? serverItems.filter((t) => t.origin === 'l3').length : terms.filter((t) => t.origin === 'l3').length

  return (
    <div className="flex-1 overflow-y-auto p-6" style={{ backgroundColor: 'var(--bg-canvas)' }}>
      <div className="max-w-[1160px] mx-auto space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-editorial text-2xl font-semibold tracking-tight">
              {bi('个人专业术语知识库', 'Terminology Knowledge Base')}
            </h1>
            <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '所有已收录词条将在导入论文时毫秒级自动匹配并支持光标悬停解释 · 越读越全',
                'Indexed terms auto-match in milliseconds with in-place hover tooltips across every paper',
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.csv"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) handleImportFile(f)
                e.target.value = ''
              }}
            />
            {onOpenMarket && (
              <button
                onClick={onOpenMarket}
                className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <Package className="w-3.5 h-3.5" />
                <span>{bi('术语包市场', 'Term Pack Market')}</span>
                {termPacks.length > 0 && (
                  <span className="font-mono-code text-[10.5px] opacity-85">({termPacks.length})</span>
                )}
              </button>
            )}
            <button
              onClick={() => fileInputRef.current?.click()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{bi('导入 CSV / JSON', 'Import CSV / JSON')}</span>
            </button>
            <button
              onClick={handleExportCsv}
              className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Download className="w-3.5 h-3.5" />
              <span>{bi('导出 CSV', 'Export CSV')}</span>
            </button>
            <button
              onClick={handleExportJson}
              className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Download className="w-3.5 h-3.5" />
              <span>JSON</span>
            </button>
            <button
              onClick={openCreate}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{bi('新建术语', 'New Term')}</span>
            </button>
          </div>
        </div>

        {/* Clean Stats Row */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: bi('词库总计', 'Total Terms'), value: displayTotal, sub: bi('服务端分页按需检索', 'Server-paginated lookup') },
            { label: bi('L1 本地核心库', 'L1 Local Glossary'), value: l1Count, sub: bi('离线零成本毫秒命中', 'Offline instant lookup') },
            { label: bi('L2 公开百科缓存', 'L2 Wiki Cache'), value: l2Count, sub: bi('Wikipedia 客观释义', 'Authoritative encyclopedia') },
            { label: bi('L3 AI 语境沉淀', 'L3 AI Context'), value: l3Count, sub: bi('论文新词自动提取', 'Extracted in paper context') },
          ].map((stat) => (
            <div
              key={stat.label}
              className="p-3.5 rounded-xl"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {stat.label}
              </div>
              <div className="font-mono-code text-2xl font-semibold mt-1">{stat.value}</div>
              <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                {stat.sub}
              </div>
            </div>
          ))}
        </div>

        {/* Search + Domain & Origin Filters */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div
              className="flex-1 min-w-[240px] flex items-center gap-2 px-3 py-2 rounded-xl"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <Search className="w-4 h-4 shrink-0" style={{ color: 'var(--text-muted)' }} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={bi(
                  '搜索英文术语、缩写、中文译名或释义关键词...',
                  'Search term, abbreviation, translation, or definition...',
                )}
                className="w-full text-xs bg-transparent outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div
                className="inline-flex items-center p-1 rounded-xl text-xs"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                }}
              >
                {(
                  [
                    { id: 'all', label: bi('全部来源', 'All') },
                    { id: 'l1', label: bi('L1 本地', 'L1 Local') },
                    { id: 'l2', label: bi('L2 百科', 'L2 Wiki') },
                    { id: 'l3', label: 'L3 AI' },
                  ] as const
                ).map((o) => {
                  const active = originFilter === o.id
                  return (
                    <button
                      key={o.id}
                      onClick={() => setOriginFilter(o.id)}
                      className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                      style={{
                        backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                        color: active ? 'var(--accent)' : 'var(--text-secondary)',
                      }}
                    >
                      {o.label}
                    </button>
                  )
                })}
              </div>

              <select
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'all' | 'verified' | 'ai_draft' | 'ignored' | 'favorited' | 'unmastered' | 'mastered')
                }
                className="px-2.5 py-1.5 rounded-xl text-xs outline-none cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                <option value="all">{bi('全部状态', 'All Status')}</option>
                <option value="verified">{bi('权威 / 已核验', 'Verified / Authoritative')}</option>
                <option value="favorited">{bi('已收藏', 'Favorited')}</option>
                <option value="unmastered">{bi('未掌握', 'Unmastered')}</option>
                <option value="mastered">{bi('已掌握', 'Mastered')}</option>
                <option value="ai_draft">{bi('AI 草稿（待核验）', 'AI Draft (Unverified)')}</option>
                <option value="ignored">{bi('已屏蔽高亮', 'Muted')}</option>
              </select>

              {termPacks.length > 0 && (
                <select
                  value={packFilter}
                  onChange={(e) => setPackFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-xl text-xs outline-none cursor-pointer max-w-[180px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <option value="all">{bi('全部术语包', 'All Packs')}</option>
                  <option value="personal">{bi('个人手写词条', 'Personal Terms')}</option>
                  {termPacks.map((pk) => (
                    <option key={pk.id} value={pk.id}>
                      {pk.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5 text-xs">
            <button
              onClick={() => setDomainFilter('all')}
              className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
              style={{
                backgroundColor: domainFilter === 'all' ? 'var(--accent-soft)' : 'var(--bg-surface)',
                border: `1px solid ${domainFilter === 'all' ? 'var(--accent-border)' : 'var(--border)'}`,
                color: domainFilter === 'all' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              {bi('全部学科', 'All Domains')}
            </button>
            {domains.map((d) => {
              const active = domainFilter === d
              return (
                <button
                  key={d}
                  onClick={() => setDomainFilter(d)}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  {d}
                </button>
              )
            })}
          </div>
        </div>

        {/* Clean Term Cards Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {filteredTerms.map((term) => {
            const origin = ORIGIN_LABEL[term.origin]
            const isAiDraft = Boolean(term.isAiGenerated && !term.verified)
            return (
              <div
                key={term.id}
                className="p-4 rounded-xl flex flex-col justify-between gap-3 group"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  opacity: term.ignored ? 0.6 : 1,
                }}
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold leading-tight">{term.termEn}</div>
                      <div className="text-xs font-medium mt-0.5" style={{ color: 'var(--accent)' }}>
                        {term.termZh}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {term.verified === false && (
                        <span
                          className="px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                          style={{ backgroundColor: 'var(--badge-l3-bg)', color: 'var(--badge-l3-fg)' }}
                        >
                          {isAiDraft ? bi('AI 草稿', 'AI Draft') : bi('待核验', 'Unverified')}
                        </span>
                      )}
                      {term.ignored && (
                        <span
                          className="px-1.5 py-0.5 rounded-full text-[10px]"
                          style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-muted)' }}
                        >
                          {bi('已屏蔽', 'Muted')}
                        </span>
                      )}
                      <span
                        className="px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0"
                        style={{ backgroundColor: origin.bg, color: origin.fg }}
                      >
                        {isEn ? origin.en : origin.zh}
                      </span>
                    </div>
                  </div>

                  <div
                    className="font-editorial text-[12.5px] leading-[1.65]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <MathText text={term.briefDef} compactBlocks />
                  </div>

                  {term.aliases.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {term.aliases.map((a) => (
                        <span
                          key={a}
                          className="px-1.5 py-0.5 rounded text-[10.5px] font-mono-code"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--text-muted)',
                          }}
                        >
                          {a}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div
                  className="pt-2.5 flex items-center justify-between gap-2 text-[11px]"
                  style={{
                    borderTop: '1px solid var(--border-soft)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <div className="min-w-0 flex items-center gap-1.5 truncate">
                    <span className="truncate">
                      {term.sourceName ? `${term.domain} · ${term.sourceName}` : term.domain}
                    </span>
                    {term.sourceUrl && /^https?:\/\//i.test(term.sourceUrl) && (
                      <a
                        href={term.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 hover:opacity-80"
                        title={bi('查看出处', 'View source')}
                        style={{ color: 'var(--accent)' }}
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0 opacity-80 group-hover:opacity-100">
                    <button
                      onClick={() => {
                        const next = !term.favorited
                        void api.patchTermLearning(term.id, { favorited: next }).then(() => {
                          setServerItems((prev) => prev.map((it) => it.id === term.id ? { ...it, favorited: next } : it))
                        }).catch(() => {})
                      }}
                      className="p-1 rounded hover:opacity-80 cursor-pointer"
                      style={{ color: term.favorited ? 'var(--accent)' : undefined }}
                      title={term.favorited ? bi('取消收藏', 'Unfavorite') : bi('收藏术语', 'Favorite')}
                    >
                      <Star className="w-3.5 h-3.5" fill={term.favorited ? 'currentColor' : 'none'} />
                    </button>
                    {term.verified === false && onVerifyTerm && (
                      <button
                        onClick={() => onVerifyTerm(term.id)}
                        className="p-1 rounded hover:opacity-80 cursor-pointer"
                        style={{ color: 'var(--status-ok)' }}
                        title="标记为已核验"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {onToggleIgnoreTerm && (
                      <button
                        onClick={() => onToggleIgnoreTerm(term.id, !term.ignored)}
                        className="p-1 rounded hover:opacity-80 cursor-pointer"
                        title={term.ignored ? '恢复高亮显示' : '屏蔽此术语高亮'}
                      >
                        {term.ignored ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                      </button>
                    )}
                    {onResetTermOverride && term.hasPersonalOverride && (term.packId || (term.packIds && term.packIds.length > 0)) && (
                      <button
                        onClick={() => onResetTermOverride(term.id)}
                        className="p-1 rounded hover:opacity-80 cursor-pointer"
                        title={bi('还原为术语包原始定义', 'Reset to pack base definition')}
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      onClick={() => openEdit(term)}
                      className="p-1 rounded hover:opacity-80 cursor-pointer"
                      title="编辑词条"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => onDeleteTerm(term.id)}
                      className="p-1 rounded hover:opacity-80 cursor-pointer"
                      title="删除词条"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
        {useServerPaging && (loadingPage || nextCursor || !filteredTerms.length) && (
          <div className="flex items-center justify-center py-3 text-xs" style={{ color: 'var(--text-muted)' }}>
            {loadingPage ? (
              <span>{bi('正在加载…', 'Loading…')}</span>
            ) : nextCursor ? (
              <button
                type="button"
                onClick={loadMore}
                className="px-4 py-1.5 rounded-lg font-medium cursor-pointer"
                style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)', color: 'var(--text-primary)' }}
              >
                {bi('加载更多词条', 'Load more terms')}
              </button>
            ) : (
              <span>{bi('没有找到匹配的词条', 'No matching terms found')}</span>
            )}
          </div>
        )}
      </div>

      {/* Add / Edit Term Modal */}
      {editorOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-[2px]"
          style={{ backgroundColor: 'rgba(24, 21, 18, 0.42)' }}
          onClick={() => setEditorOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-bubble w-full max-w-[480px] rounded-2xl p-5 space-y-4"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--modal-shadow)',
            }}
          >
            <div className="flex items-center justify-between">
              <h2 className="font-editorial text-lg font-semibold">
                {editing ? bi('编辑术语词条', 'Edit Term') : bi('新建本地术语', 'New Local Term')}
              </h2>
              <button
                onClick={() => setEditorOpen(false)}
                className="p-1 rounded-lg cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span style={{ color: 'var(--text-secondary)' }}>{bi('英文规范词 *', 'Canonical Term (EN) *')}</span>
                  <input
                    type="text"
                    value={termEn}
                    onChange={(e) => setTermEn(e.target.value)}
                    placeholder="如: Grouped-Query Attention"
                    className="w-full px-3 py-2 rounded-lg outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </label>
                <label className="space-y-1">
                  <span style={{ color: 'var(--text-secondary)' }}>{bi('中文规范译名 *', 'Translation / Short Label *')}</span>
                  <input
                    type="text"
                    value={termZh}
                    onChange={(e) => setTermZh(e.target.value)}
                    placeholder="如: 分组查询注意力"
                    className="w-full px-3 py-2 rounded-lg outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span style={{ color: 'var(--text-secondary)' }}>{bi('缩写 / 别名（逗号分隔）', 'Aliases / Abbr (comma-separated)')}</span>
                  <input
                    type="text"
                    value={aliasesStr}
                    onChange={(e) => setAliasesStr(e.target.value)}
                    placeholder="如: GQA, grouped query attention"
                    className="w-full px-3 py-2 rounded-lg outline-none font-mono-code"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </label>
                <label className="space-y-1">
                  <span style={{ color: 'var(--text-secondary)' }}>{bi('所属领域', 'Domain')}</span>
                  <select
                    value={domain}
                    onChange={(e) => setDomain(e.target.value as TermEntry['domain'])}
                    className="w-full px-3 py-2 rounded-lg outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {domains.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span style={{ color: 'var(--text-secondary)' }}>
                  {bi('一句话核心定义（悬停紧凑气泡默认显示） *', 'Brief Definition (shown in compact hover bubble) *')}
                </span>
                <textarea
                  rows={2}
                  value={briefDef}
                  onChange={(e) => setBriefDef(e.target.value)}
                  placeholder="尽量精炼在 40–65 字以内，让悬停气泡清爽不挡正文"
                  className="w-full px-3 py-2 rounded-lg outline-none resize-none font-editorial"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>

              <label className="block space-y-1">
                <span style={{ color: 'var(--text-secondary)' }}>
                  {bi('补充细节（点「展开详情」时显示，可选）', 'Extended Notes (optional)')}
                </span>
                <textarea
                  rows={3}
                  value={detailDef}
                  onChange={(e) => setDetailDef(e.target.value)}
                  placeholder="补充数学直觉、工程优缺点或与其他概念的区别"
                  className="w-full px-3 py-2 rounded-lg outline-none resize-none font-editorial"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setEditorOpen(false)}
                className="px-3.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                {bi('取消', 'Cancel')}
              </button>
              <button
                onClick={handleSave}
                className="px-4 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                {bi('保存词条', 'Save Term')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
