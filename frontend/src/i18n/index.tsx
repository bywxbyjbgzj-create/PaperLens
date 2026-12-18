import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { MatrixCellSource, ReadStatus, TaskKey, UiLang } from '../types'

const STORAGE_KEY = 'pl_lang'

export function getStoredLang(): UiLang {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return 'zh-CN'
    const cleaned = raw.trim().replace(/^"|"$/g, '')
    return cleaned === 'en' ? 'en' : 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}

const SYSTEM_COL_EN: Record<string, string> = {
  'col-all': 'All Papers',
  'col-inbox': 'Inbox',
  'col-trash': 'Trash',
  'col-zotero-root': 'Zotero Library',
}

const TASK_ROUTE_EN: Record<TaskKey, { label: string; desc: string }> = {
  summary: {
    label: 'Full-Paper Guide & Matrix',
    desc: 'Structured summary, new term extraction & comparison matrix',
  },
  term_l3: {
    label: 'L3 Term Completion',
    desc: 'Contextual term explanation when local glossary & encyclopedia miss',
  },
  translate: {
    label: 'Selection Translation',
    desc: 'Fast streaming translation of highlighted academic sentences',
  },
  explain: {
    label: 'Deep Passage Explain',
    desc: 'Context-aware explanation referencing notation and equations',
  },
  vision_formula: {
    label: 'Formula / Chart Vision',
    desc: 'Box-snip screenshot OCR to LaTeX & step-by-step derivation',
  },
  classify: {
    label: 'Smart Classification',
    desc: 'Auto-assign folders & suggest new sub-collections when rules miss',
  },
  mindmap: {
    label: 'Paper Mind Map',
    desc: 'Extract grounded paper structure with verbatim page evidence (section-chunked for local VRAM)',
  },
}

const MATRIX_PRESET_EN: Record<string, { name: string; desc: string }> = {
  general: {
    name: 'General Research',
    desc: 'Universal columns covering problem, method, datasets, metrics & limitations',
  },
  cv_restoration: {
    name: 'Vision / Restoration',
    desc: 'Tailored for denoising, deblurring, SR, deraining & visual backbones',
  },
  llm_method: {
    name: 'LLM / Systems',
    desc: 'Tailored for attention, alignment, inference optimization & reasoning',
  },
  bio_med: {
    name: 'Biomed / Genomics',
    desc: 'Tailored for genomics, structural biology, assays & clinical cohorts',
  },
}

const MATRIX_COL_EN: Record<string, string> = {
  'col-problem': 'Problem / Bottleneck',
  'col-method': 'Core Method',
  'col-datasets': 'Datasets / Benchmarks',
  'col-metrics': 'Key Results',
  'col-limits': 'Limitations',
  'col-task': 'Degradation / Task',
  'col-arch': 'Architecture / Modules',
  'col-loss': 'Loss & Training',
  'col-cost': 'Params / FLOPs / Speed',
  'col-algo': 'Core Algorithm',
  'col-setup': 'Base Model & Setup',
  'col-gains': 'Benchmark Gains',
  'col-assumptions': 'Assumptions & Limits',
  'col-hypothesis': 'Hypothesis / Question',
  'col-assay': 'Assay / Cohort',
  'col-findings': 'Findings & Stats',
  'col-validation': 'Validation / Controls',
}

export interface I18nContextValue {
  lang: UiLang
  isEn: boolean
  setLang: (next: UiLang) => void
  bi: (zh: string, en: string) => string
  colName: (col: { id: string; name: string }) => string
  statusLabel: (status: ReadStatus) => string
  routeLabel: (taskKey: TaskKey, fallback?: string) => string
  routeDesc: (taskKey: TaskKey, fallback?: string) => string
  providerName: (prov: { id: string; name: string }) => string
  presetName: (presetId: string, fallback: string) => string
  presetDesc: (presetId: string, fallback: string) => string
  matrixColLabel: (colId: string, fallback: string) => string
  matrixSourceLabel: (source: MatrixCellSource) => string
}

const I18nContext = createContext<I18nContextValue | null>(null)

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<UiLang>(() => getStoredLang())

  const setLang = useCallback((next: UiLang) => {
    setLangState(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // ignore storage failure
    }
  }, [])

  useEffect(() => {
    document.documentElement.lang = lang
  }, [lang])

  const value = useMemo<I18nContextValue>(() => {
    const isEn = lang === 'en'
    return {
      lang,
      isEn,
      setLang,
      bi: (zh, en) => (isEn ? en : zh),
      colName: (col) => (isEn ? SYSTEM_COL_EN[col.id] ?? col.name : col.name),
      statusLabel: (status) => {
        if (status === 'reading') return isEn ? 'Reading' : '在读'
        if (status === 'done') return isEn ? 'Done' : '已读'
        return isEn ? 'Unread' : '未读'
      },
      routeLabel: (taskKey, fallback) =>
        isEn ? TASK_ROUTE_EN[taskKey]?.label ?? fallback ?? taskKey : fallback ?? taskKey,
      routeDesc: (taskKey, fallback) =>
        isEn ? TASK_ROUTE_EN[taskKey]?.desc ?? fallback ?? '' : fallback ?? '',
      providerName: (prov) => {
        if (!isEn) return prov.name
        if (prov.id === 'prov-deepseek' && prov.name.includes('官方')) return 'DeepSeek Official API'
        if (prov.id === 'prov-ollama' && prov.name.includes('本机 Ollama')) {
          return prov.name.replace('本机 Ollama', 'Local Ollama')
        }
        if (prov.name.includes('本机 llama.cpp')) {
          return prov.name.replace('本机 llama.cpp', 'Local llama.cpp')
        }
        return prov.name
      },
      presetName: (presetId, fallback) => (isEn ? MATRIX_PRESET_EN[presetId]?.name ?? fallback : fallback),
      presetDesc: (presetId, fallback) => (isEn ? MATRIX_PRESET_EN[presetId]?.desc ?? fallback : fallback),
      matrixColLabel: (colId, fallback) => (isEn ? MATRIX_COL_EN[colId] ?? fallback : fallback),
      matrixSourceLabel: (source) => {
        switch (source) {
          case 'manual':
            return isEn ? 'Manual' : '人工修订'
          case 'ai_verified':
            return isEn ? 'AI Verified' : 'AI 已核验'
          case 'ai_unverified':
            return isEn ? 'AI Draft' : 'AI 待核验'
          case 'offline':
            return isEn ? 'Rule Match' : '离线规则'
          default:
            return isEn ? 'Empty' : '待填充'
        }
      },
    }
  }, [lang, setLang])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext)
  if (!ctx) {
    throw new Error('useI18n must be used within LanguageProvider')
  }
  return ctx
}

export function isLocalProvider(prov: { type: 'cloud' | 'ollama' | 'local' } | null | undefined): boolean {
  return prov?.type === 'ollama' || prov?.type === 'local'
}

export function isProviderKeyReady(prov: {
  type: 'cloud' | 'ollama' | 'local'
  apiKey?: string
  hasApiKey?: boolean
}): boolean {
  if (isLocalProvider(prov)) return true
  return Boolean(prov.hasApiKey || (prov.apiKey && prov.apiKey.trim().length > 0))
}
