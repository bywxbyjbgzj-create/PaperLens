import type { PaperFindCursor, PaperFindHit } from '../types'

export interface FindState {
  hits: PaperFindHit[]
  index: number
  more: boolean
  loading: boolean
  failed: boolean
}

export const emptyFind: FindState = { hits: [], index: 0, more: false, loading: false, failed: false }

// One session per paper/query. Only the current session can publish results.
export function createPaperFind(
  fetchBatch: (cursor: PaperFindCursor | null, signal: AbortSignal) =>
    Promise<{ hits: PaperFindHit[]; nextCursor: PaperFindCursor | null }>,
  publish: (state: FindState, jump?: PaperFindHit) => void,
) {
  const controller = new AbortController()
  let cursor: PaperFindCursor | null = null
  let state = emptyFind

  async function load() {
    if (controller.signal.aborted || state.loading || (state.hits.length && !cursor)) return
    state = { ...state, loading: true, failed: false }
    publish(state)
    try {
      const batch = await fetchBatch(cursor, controller.signal)
      if (controller.signal.aborted) return
      cursor = batch.nextCursor
      state = {
        hits: state.hits.concat(batch.hits),
        index: batch.hits.length ? state.hits.length : state.index,
        more: Boolean(cursor),
        loading: false,
        failed: false,
      }
      publish(state, batch.hits[0])
    } catch {
      if (controller.signal.aborted) return
      state = { ...state, loading: false, failed: true }
      publish(state)
    }
  }

  function jumpToPage(page: number) {
    if (controller.signal.aborted || state.loading) return
    const index = state.hits.findIndex(hit => hit.pageNum === page)
    if (index < 0) return
    state = { ...state, index, failed: false }
    publish(state, state.hits[index])
  }

  function move(delta: 1 | -1) {
    const count = state.hits.length
    if (controller.signal.aborted || state.loading || !count) return
    if (delta === 1 && state.index === count - 1 && cursor) return load()
    const index = (state.index + delta + count) % count
    state = { ...state, index, failed: false }
    publish(state, state.hits[index])
  }

  return { load, move, jumpToPage, dispose: () => controller.abort() }
}
