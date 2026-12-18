import type { ActiveTermHover, NoteTurn, StoredNote } from '../types'

/**
 * 术语卡「未保存问答」的会话级草稿（只存在内存里，不写 localStorage / sessionStorage）：
 * - 关闭卡片、切走再切回同一术语的同一原文位置，可以继续上次的问答与输入；
 * - 刷新页面（JS 运行时重建）或重启应用后自动清空，只恢复已经保存到后端的笔记。
 */
export interface TermCardDraftSnapshot {
  turns: NoteTurn[]
  draft: string
  expanded: boolean
  /** 首次追问时后端自动落库的语境讲解笔记（用于「已保存到笔记 · 查看」） */
  autoNote: StoredNote | null
  /** 通过「存到笔记」手动保存/更新的术语笔记 */
  savedNote: StoredNote | null
  savedDirty: boolean
  /** 最后一轮追问仍在生成中（用于识别被关闭卡片时中断的半截回答） */
  streaming: boolean
}

export function createEmptyTermCardDraft(): TermCardDraftSnapshot {
  return {
    turns: [],
    draft: '',
    expanded: false,
    autoNote: null,
    savedNote: null,
    savedDirty: false,
    streaming: false,
  }
}

/**
 * 用「论文 + 原文位置（页码、被悬停的原词）+ 术语」标识一份草稿。
 * 刻意不使用视口像素坐标（anchorRect 随缩放/滚动变化），只取相对论文稳定的原文特征。
 */
export function termCardDraftKey(
  paperId: string,
  hover: Pick<ActiveTermHover, 'term' | 'surfaceText' | 'pageNum'>,
): string {
  const termKey = hover.term.id || hover.term.termEn || hover.term.termZh || 'term'
  const page = hover.pageNum ?? 0
  return `${paperId}|${termKey}|p${page}|${(hover.surfaceText ?? '').trim()}`
}

const MAX_DRAFTS = 60
const drafts = new Map<string, TermCardDraftSnapshot>()

function normalizeTurns(raw: unknown): NoteTurn[] {
  if (!Array.isArray(raw)) return []
  const out: NoteTurn[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const role = (item as { role?: unknown }).role
    const content = (item as { content?: unknown }).content
    if ((role === 'user' || role === 'assistant') && typeof content === 'string') {
      out.push({ role, content })
    }
  }
  return out
}

/** 重新打开卡片时整理快照：被中断的半截回答不恢复，未得到回答的问题回到输入框。 */
function hydrateSnapshot(raw: TermCardDraftSnapshot): TermCardDraftSnapshot {
  let turns = normalizeTurns(raw.turns)
  let draft = typeof raw.draft === 'string' ? raw.draft : ''
  if (raw.streaming) {
    // 关闭卡片/切换术语时回答还在生成：丢掉这轮的回答（可能为空或只有半截），
    // 下面会把紧挨着的那条用户提问放回输入框，用户可以直接重新发送。
    while (turns.length && turns[turns.length - 1].role === 'assistant') {
      turns = turns.slice(0, -1)
    }
  }
  while (turns.length && turns[turns.length - 1].role === 'assistant' && !turns[turns.length - 1].content.trim()) {
    turns = turns.slice(0, -1)
  }
  // 末尾悬空的用户提问（AI 报错或回答被中断）：问答记录只保留完整轮次，问题本身放回输入框。
  if (turns.length && turns[turns.length - 1].role === 'user' && !draft.trim()) {
    draft = turns[turns.length - 1].content
    turns = turns.slice(0, -1)
  }
  return {
    turns,
    draft,
    expanded: Boolean(raw.expanded),
    autoNote: raw.autoNote ?? null,
    savedNote: raw.savedNote ?? null,
    savedDirty: Boolean(raw.savedDirty),
    streaming: false,
  }
}

function isEmptyDraft(s: TermCardDraftSnapshot): boolean {
  return !s.turns.length && !s.draft && !s.expanded && !s.autoNote && !s.savedNote && !s.savedDirty && !s.streaming
}

export function loadTermCardDraft(key: string): TermCardDraftSnapshot | null {
  const hit = drafts.get(key)
  if (!hit) return null
  // LRU：最近打开过的排到最后
  drafts.delete(key)
  drafts.set(key, hit)
  return hydrateSnapshot(hit)
}

export function saveTermCardDraft(key: string, snapshot: TermCardDraftSnapshot): void {
  drafts.delete(key)
  if (isEmptyDraft(snapshot)) return
  drafts.set(key, {
    ...snapshot,
    turns: snapshot.turns.map((t) => ({ ...t })),
    streaming: Boolean(snapshot.streaming),
  })
  while (drafts.size > MAX_DRAFTS) {
    const oldest = drafts.keys().next()
    if (oldest.done) break
    drafts.delete(oldest.value)
  }
}

export function clearTermCardDraft(key: string): void {
  drafts.delete(key)
}
