export interface Command {
  id: string
  zh: string
  en: string
  run: () => unknown
  keywords: string
  ai: boolean
}
export function command(
  id: string,
  zh: string,
  en: string,
  run: () => unknown,
  keywords = '',
  ai = false,
): Command {
  return { id, zh, en, run, keywords, ai }
}
export function score(text: string, q: string) {
  const s = text.toLowerCase()
  const start = s.indexOf(q)
  if (start >= 0) return 100 + (start === 0 ? 30 : 0)
  let pos = -1
  for (const c of q) {
    pos = s.indexOf(c, pos + 1)
    if (pos < 0) return 0
  }
  return 40 / (1 + pos - q.length + 1)
}
export function rank(list: Command[], q: string, recent: string[]) {
  const term = q.trim().toLowerCase()
  return list
    .map((item) => {
      const index = recent.indexOf(item.id)
      const match = Math.max(
        score(item.zh, term),
        score(item.en, term),
        score(item.keywords, term) * 0.85,
      )
      return { item, value: match ? match + (index < 0 ? 0 : 20 - index) : 0 }
    })
    .filter((x) => x.value)
    .sort((a, b) => b.value - a.value)
    .map((x) => x.item)
}
export function paperResults<T extends { text: string }>(items: T[], q: string) {
  const result: T[] = []
  const term = q.toLowerCase()
  for (const p of items) {
    if (p.text.includes(term)) result.push(p)
    if (result.length === 8) break
  }
  return result
}
