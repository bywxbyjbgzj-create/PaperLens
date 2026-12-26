import { applyKeys, keys, conflict, preset, type Bindings } from './registry'
const url = '/api/settings/shortcuts'
function update(next: Bindings) {
  applyKeys(next)
  localStorage.setItem('pl_shortcuts', JSON.stringify(next))
  window.dispatchEvent(new CustomEvent('pl-shortcuts', { detail: keys['reader.snip'].join(' / ') }))
}
export async function saveKeys(next: Bindings) {
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(next),
  })
  if (!response.ok) throw new Error(response.statusText)
  update(next)
}
export function migrate(combo: string) {
  const initial = preset()
  const hit = conflict(initial, 'reader.snip', combo)
  if (hit) initial[hit.id] = initial[hit.id].filter((k) => k !== combo)
  initial['reader.snip'] = combo ? [combo] : []
  return initial
}
let loading: Promise<void> | undefined
export function loadKeys(combo: string) {
  if (!loading) {
    try {
      applyKeys(JSON.parse(localStorage.getItem('pl_shortcuts') || 'null') || migrate(combo))
    } catch {
      applyKeys(migrate(combo))
    }
    loading = fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(res.statusText)
        const data = await res.json()
        if (data) update(data)
        else await saveKeys(migrate(combo))
      })
      .catch((err) => {
        loading = undefined
        console.warn(err)
      })
  }
  return loading
}
