import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPaperFind } from '../src/utils/paperFind.ts'

test('Enter continues at the cursor, retry preserves highlights, then wraps', async () => {
  const cursor = { page: 3, offset: 5 }
  const calls = []
  const jumps = []
  let current
  const session = createPaperFind(async (position) => {
    calls.push(position)
    if (!position) return { hits: [{ id: 'a' }, { id: 'b' }], nextCursor: cursor }
    if (calls.length === 2) throw Error('offline')
    return { hits: [{ id: 'c' }], nextCursor: null }
  }, (state, hit) => {
    current = state
    if (hit) jumps.push(hit.id)
  })
  await session.load()
  assert.equal(current.more, true)
  session.move(1)
  await session.move(1)
  assert.equal(current.failed, true)
  assert.equal(current.hits.length, 2)
  assert.equal(current.index, 1)
  await session.load()
  assert.equal(current.more, false)
  assert.equal(current.failed, false)
  assert.equal(current.index, 2)
  session.move(1)
  session.move(-1)
  assert.deepEqual(jumps, ['a', 'b', 'c', 'a', 'c'])
  assert.deepEqual(calls, [null, cursor, cursor])
})

test('duplicate requests and late responses after a change of query or paper are ignored', async () => {
  let resolve, signal
  const updates = []
  const session = createPaperFind((_, s) => {
    signal = s
    return new Promise((done) => { resolve = done })
  }, (state) => updates.push(state))
  const request = session.load()
  await session.load()
  session.dispose()
  assert.ok(signal.aborted)
  resolve({ hits: [{ id: 'old' }], nextCursor: null })
  await request
  assert.equal(updates.length, 1)
  assert.equal(updates[0].loading, true)
})

test('a failed first request can be retried and distinguished from no matches', async () => {
  let attempts = 0
  let current
  const session = createPaperFind(async () => {
    if (++attempts === 1) throw Error('failed')
    return { hits: [], nextCursor: null }
  }, (state) => { current = state })
  await session.load()
  assert.ok(current.failed)
  await session.load()
  session.move(-1)
  assert.equal(current.failed, false)
  assert.equal(current.loading, false)
  assert.equal(current.hits.length, 0)
})

test('page picker jumps to the first loaded hit and resumes normal navigation', async () => {
  const jumps = []
  const session = createPaperFind(async cursor => ({
    hits: cursor ? [{ id: 'd', pageNum: 8 }] :
      [{ id: 'a', pageNum: 1 }, { id: 'b', pageNum: 5 }, { id: 'c', pageNum: 5 }],
    nextCursor: cursor ? null : { page: 8, offset: 0 },
  }), (_, hit) => { if (hit) jumps.push(hit.id) })
  await session.load()
  session.jumpToPage(5)
  session.move(1)
  session.jumpToPage(7)
  await session.load()
  session.jumpToPage(5)
  session.move(-1)
  session.dispose()
  session.jumpToPage(8)
  assert.deepEqual(jumps, ['a', 'b', 'c', 'd', 'b', 'a'])
})
