import { useState } from 'react'
import { ArrowLeft, FileSpreadsheet } from 'lucide-react'
import { useI18n } from '../../i18n'
import type { CsvInspectResponse } from '../../types'

interface CsvImportMapperProps {
  inspected: CsvInspectResponse
  csvText: string
  busy: boolean
  onBack: () => void
  onSubmit: (payload: {
    csvText: string
    mapping: Record<string, string>
    packMeta: Record<string, unknown>
    delimiter: string
    aliasDelimiter: string
    importMode: 'standard' | 'bilingual_basic'
  }) => void
}

const TARGET_FIELDS: Array<{ key: string; zh: string; en: string; required?: boolean }> = [
  { key: 'termEn', zh: '英文原词 *', en: 'Term (EN) *', required: true },
  { key: 'briefDef', zh: '简明释义 *', en: 'Brief Definition *', required: true },
  { key: 'termZh', zh: '中文译名', en: 'Chinese Name' },
  { key: 'aliases', zh: '别名 / 缩写', en: 'Aliases / Abbr' },
  { key: 'detailDef', zh: '详细释义', en: 'Full Definition' },
  { key: 'domain', zh: '学科领域', en: 'Domain' },
  { key: 'formula', zh: '公式 (LaTeX)', en: 'Formula' },
  { key: 'relatedTerms', zh: '关联词', en: 'Related Terms' },
  { key: 'sourceName', zh: '来源名称', en: 'Source Name' },
  { key: 'sourceUrl', zh: '来源链接', en: 'Source URL' },
  { key: 'caseSensitive', zh: '区分大小写', en: 'Case Sensitive' },
  { key: 'strictAcronym', zh: '严格缩写', en: 'Strict Acronym' },
  { key: 'sections', zh: '限定章节', en: 'Sections Scope' },
  { key: 'excludeSections', zh: '排除章节', en: 'Exclude Sections' },
]

export function CsvImportMapper({ inspected, csvText, busy, onBack, onSubmit }: CsvImportMapperProps) {
  const { bi } = useI18n()
  const [mapping, setMapping] = useState<Record<string, string>>(() => ({ ...inspected.suggestedMapping }))
  const [name, setName] = useState(inspected.suggestedPackName || 'CSV 导入术语包')
  const [version, setVersion] = useState('1.0.0')
  const [domain, setDomain] = useState('AI / LLM')
  const [author, setAuthor] = useState('')
  const [license, setLicense] = useState('')
  const [aliasDelimiter, setAliasDelimiter] = useState('|')
  const [importMode, setImportMode] = useState<'standard' | 'bilingual_basic'>('standard')

  const requiredFields = importMode === 'bilingual_basic' ? ['termEn', 'termZh'] : ['termEn', 'briefDef']
  const canSubmit = requiredFields.every((k) => Boolean(mapping[k])) && !busy

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="market-body flex-1 space-y-4 overflow-y-auto">
        <button className="mk-back" onClick={onBack}>
          <ArrowLeft size={14} />
          {bi('返回市场', 'Back')}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <FileSpreadsheet size={18} color="var(--accent)" />
          <h2 className="text-lg font-semibold">{bi('CSV 术语包字段映射', 'CSV Field Mapping')}</h2>
          <span className="mk-muted ml-auto">
            {bi(`共检测到 ${inspected.totalRows} 行数据 · ${inspected.headers.length} 列`, `${inspected.totalRows} rows · ${inspected.headers.length} columns`)}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-5">
          <label className="space-y-1 sm:col-span-2">
            <span className="mk-muted">{bi('术语包名称', 'Pack name')}</span>
            <input
              className="mk-input w-full !max-w-none"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="space-y-1">
            <span className="mk-muted">{bi('版本号', 'Version')}</span>
            <input
              className="mk-input w-full !max-w-none"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
            />
          </label>
          <label className="space-y-1">
            <span className="mk-muted">{bi('学科领域', 'Domain')}</span>
            <input
              className="mk-input w-full !max-w-none"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
            />
          </label>
          <label className="space-y-1">
            <span className="mk-muted">{bi('授权许可', 'License')}</span>
            <input
              className="mk-input w-full !max-w-none"
              value={license}
              placeholder="NOASSERTION"
              onChange={(e) => setLicense(e.target.value)}
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="mk-muted">{bi('作者 / 来源机构（可选）', 'Author (optional)')}</span>
            <input
              className="mk-input w-full !max-w-none"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
            />
          </label>
          <label className="space-y-1">
            <span className="mk-muted">{bi('列表字段分隔符（别名 / 章节）', 'List delimiter (aliases / sections)')}</span>
            <select
              className="mk-input w-full !max-w-none"
              value={aliasDelimiter}
              onChange={(e) => setAliasDelimiter(e.target.value)}
            >
              <option value="|">{bi('竖线 |（推荐）', 'Pipe | (recommended)')}</option>
              <option value=";">{bi('分号 ;', 'Semicolon ;')}</option>
              <option value=",">{bi('逗号 ,', 'Comma ,')}</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-xl p-2.5 text-xs" style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}>
          <span className="font-semibold">{bi('导入模式：', 'Import mode:')}</span>
          <button
            type="button"
            className="mk-btn"
            aria-pressed={importMode === 'standard'}
            style={importMode === 'standard' ? { background: 'var(--accent-soft)', color: 'var(--accent)', borderColor: 'var(--accent)' } : undefined}
            onClick={() => setImportMode('standard')}
          >
            {bi('标准模式（英文 + 释义）', 'Standard (EN + definition)')}
          </button>
          <button
            type="button"
            className="mk-btn"
            aria-pressed={importMode === 'bilingual_basic'}
            style={importMode === 'bilingual_basic' ? { background: 'var(--accent-soft)', color: 'var(--accent)', borderColor: 'var(--accent)' } : undefined}
            onClick={() => setImportMode('bilingual_basic')}
          >
            {bi('双语基础表（英文 + 中文，可无释义）', 'Bilingual basic (EN + ZH, optional def)')}
          </button>
          <span className="mk-muted ml-auto">{bi('上限 5 MiB / 5,000 行，超大表格请分批导入', 'Limit: 5 MiB / 5,000 rows; split larger files')}</span>
        </div>

        <div className="space-y-2">
          <div className="text-xs font-semibold">{bi('字段映射（带 * 为必填）', 'Column Mapping (* required)')}</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {TARGET_FIELDS.map((field) => {
              const isReq = requiredFields.includes(field.key)
              const labelZh = field.key === 'briefDef' && importMode === 'bilingual_basic' ? '简明释义（可选）' : field.key === 'termZh' && importMode === 'bilingual_basic' ? '中文译名 *' : field.zh
              const labelEn = field.key === 'briefDef' && importMode === 'bilingual_basic' ? 'Brief Definition (opt)' : field.key === 'termZh' && importMode === 'bilingual_basic' ? 'Chinese Name *' : field.en
              return (
              <label
                key={field.key}
                className="flex items-center justify-between gap-2 rounded-lg p-2 text-xs"
                style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
              >
                <span className={isReq ? 'font-semibold' : ''}>{bi(labelZh, labelEn)}</span>
                <select
                  className="mk-input !max-w-[140px]"
                  value={mapping[field.key] ?? ''}
                  onChange={(e) =>
                    setMapping((prev) => ({
                      ...prev,
                      [field.key]: e.target.value,
                    }))
                  }
                >
                  <option value="">{bi('— 忽略 —', '— Skip —')}</option>
                  {inspected.headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </label>
            )})}
          </div>
        </div>

        {inspected.sampleRows.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs font-semibold">{bi('原始数据前 5 行预览', 'Sample rows (first 5)')}</div>
            <div className="overflow-x-auto rounded-xl" style={{ border: '1px solid var(--border)' }}>
              <table className="w-full border-collapse text-left text-[11.5px]">
                <thead>
                  <tr style={{ backgroundColor: 'var(--bg-canvas)', borderBottom: '1px solid var(--border)' }}>
                    {inspected.headers.map((h, idx) => (
                      <th key={idx} className="px-2.5 py-1.5 font-medium whitespace-nowrap">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {inspected.sampleRows.slice(0, 5).map((row, rIdx) => (
                    <tr key={rIdx} style={{ borderBottom: '1px solid var(--border-soft)' }}>
                      {inspected.headers.map((_, cIdx) => (
                        <td key={cIdx} className="max-w-[200px] truncate px-2.5 py-1.5">
                          {row[cIdx] ?? ''}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      <footer className="mk-footer">
        <span className="mk-muted mr-auto">
          {!canSubmit && !busy
            ? importMode === 'bilingual_basic'
              ? bi('请先映射「英文原词」和「中文译名」列', 'Map both Term (EN) and Chinese Name')
              : bi('请先映射「英文原词」和「简明释义」列', 'Map both Term (EN) and Brief Definition')
            : bi('将按 V2 格式校验并在确认前进入预览页', 'Will validate as V2 pack and open preview before install')}
        </span>
        <button className="mk-btn" onClick={onBack}>
          {bi('取消', 'Cancel')}
        </button>
        <button
          disabled={!canSubmit}
          className="mk-btn mk-primary"
          onClick={() =>
            onSubmit({
              csvText,
              mapping,
              packMeta: {
                name: name.trim() || 'CSV 导入术语包',
                version: version.trim() || '1.0.0',
                domain: domain.trim() || 'AI / LLM',
                author: author.trim(),
                license: license.trim() || 'NOASSERTION',
              },
              delimiter: inspected.delimiter,
              aliasDelimiter,
              importMode,
            })
          }
        >
          {busy ? bi('生成预览中…', 'Generating preview…') : bi('生成术语包预览', 'Preview pack')}
        </button>
      </footer>
    </div>
  )
}
