import { useMemo, type Dispatch, type SetStateAction } from 'react'
import { api } from '../api/client'
import type { ActiveTermHover, Collection, Paper, TermEntry, TermPack } from '../types'
import { getDescendantIds, getPaperCollectionIds } from '../utils/collections'

interface UseTermGlossaryActionsParams {
  terms: TermEntry[]
  setTerms: Dispatch<SetStateAction<TermEntry[]>>
  termPacks: TermPack[]
  setTermsVersion: Dispatch<SetStateAction<number>>
  collections: Collection[]
  activePaper: Paper | undefined
  activeHover: ActiveTermHover | null
  setActiveHover: Dispatch<SetStateAction<ActiveTermHover | null>>
  setPinnedHover: Dispatch<SetStateAction<boolean>>
  setHighlightedTermId: Dispatch<SetStateAction<string | null>>
  setMarketImport: Dispatch<SetStateAction<Record<string, unknown> | undefined>>
  setMarketOpen: Dispatch<SetStateAction<boolean>>
  showToast: (msg: string) => void
}

export function useTermGlossaryActions({
  terms,
  setTerms,
  termPacks,
  setTermsVersion,
  collections,
  activePaper,
  activeHover,
  setActiveHover,
  setPinnedHover,
  setHighlightedTermId,
  setMarketImport,
  setMarketOpen,
  showToast,
}: UseTermGlossaryActionsParams) {
  const activeTermsForPaper = useMemo(() => {
    const packMap = new Map(termPacks.map((p) => [p.id, p]))
    const paperColSet = activePaper
      ? new Set(getPaperCollectionIds(activePaper))
      : new Set<string>()
    return terms.filter((t) => {
      if (t.ignored) return false
      const memberPackIds =
        t.packIds && t.packIds.length > 0 ? t.packIds : t.packId ? [t.packId] : []
      if (memberPackIds.length === 0) return true
      let anyKnown = false
      for (const pid of memberPackIds) {
        const pack = packMap.get(pid)
        if (!pack) {
          anyKnown = true
          continue
        }
        if (!pack.enabled) continue
        if (pack.boundCollectionIds.length === 0) return true
        for (const boundId of pack.boundCollectionIds) {
          for (const desc of getDescendantIds(collections, boundId)) {
            if (paperColSet.has(desc)) return true
          }
        }
      }
      return anyKnown && memberPackIds.every((pid) => !packMap.has(pid))
    })
  }, [terms, termPacks, collections, activePaper])

  const isHoverTermInL1 = Boolean(
    activeHover &&
      terms.some(
        (t) =>
          (t.id === activeHover.term.id ||
            t.termEn.toLowerCase() === activeHover.term.termEn.toLowerCase()) &&
          t.origin === 'l1',
      ),
  )

  const handleJumpToTerm = (termId: string) => {
    const el = document.querySelector(`[data-term-id="${termId}"]`) as HTMLElement | null
    const term = terms.find((t) => t.id === termId)
    if (!term) return

    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightedTermId(termId)
      window.setTimeout(() => setHighlightedTermId(null), 1500)
      window.setTimeout(() => {
        const r = el.getBoundingClientRect()
        setActiveHover({
          term,
          contextNote: activePaper?.termContexts?.[term.id],
          surfaceText: el.textContent ?? term.termEn,
          pageNum: activePaper?.lastReadPage || 1,
          anchorRect: { left: r.left, top: r.top, bottom: r.bottom, right: r.right },
        })
        setPinnedHover(true)
      }, 220)
    } else {
      showToast(`「${term.termEn}」不在当前页，可翻页定位`)
    }
  }

  const handleSaveTermToL1 = async (hover: ActiveTermHover) => {
    try {
      const payload: Omit<TermEntry, 'id' | 'updatedAt'> = {
        termEn: hover.term.termEn,
        aliases: hover.term.aliases,
        termZh: hover.term.termZh,
        briefDef: hover.term.briefDef,
        detailDef: hover.term.detailDef,
        domain: hover.term.domain,
        origin: 'l1',
      }
      const saved = await api.createTerm(payload)
      setTerms((prev) => {
        const exists = prev.some((t) => t.id === saved.id)
        return exists ? prev.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...prev]
      })
      setActiveHover({ ...hover, term: saved })
      showToast(`已将「${saved.termEn}」沉淀至 L1 本地术语库`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存术语失败')
    }
  }

  const handleToggleIgnoreTerm = async (termId: string, ignored: boolean) => {
    try {
      const saved = await api.patchTerm(termId, { ignored })
      setTerms((prev) => prev.map((t) => (t.id === saved.id ? saved : t)))
      setTermsVersion((v) => v + 1)
      if (ignored) {
        setActiveHover((curr) => (curr?.term.id === termId ? null : curr))
        setPinnedHover(false)
      }
      showToast(
        ignored
          ? `已屏蔽「${saved.termEn}」高亮显示`
          : `已恢复「${saved.termEn}」高亮显示`,
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新术语状态失败')
    }
  }

  const handleVerifyTerm = async (termId: string) => {
    try {
      const saved = await api.patchTerm(termId, { verified: true })
      setTerms((prev) => prev.map((t) => (t.id === saved.id ? saved : t)))
      setTermsVersion((v) => v + 1)
      showToast(`已将「${saved.termEn}」标记为已核验`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '核验更新失败')
    }
  }

  const handleResetTermOverride = async (termId: string) => {
    try {
      const reset = await api.resetTermOverride(termId)
      setTerms((prev) => prev.map((t) => (t.id === reset.id ? reset : t)))
      setTermsVersion((v) => v + 1)
      showToast(`已将「${reset.termEn}」还原为术语包原始释义`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '还原术语失败')
    }
  }

  const handleInstallPackData = (packData: Record<string, unknown>) => {
    setMarketImport(packData)
    setMarketOpen(true)
  }

  return {
    activeTermsForPaper,
    isHoverTermInL1,
    handleJumpToTerm,
    handleSaveTermToL1,
    handleToggleIgnoreTerm,
    handleVerifyTerm,
    handleResetTermOverride,
    handleInstallPackData,
  }
}
