import test from 'node:test'
import assert from 'node:assert/strict'
import { command, rank, paperResults } from '../src/commands/registry.ts'
test('bilingual, keyword, subsequence, recent boosts and no AI execution', () => {
  let count = 0
  const list = [
    command('guide', '生成导读', 'Generate guide', () => count++, '', true),
    command('export', '导出 Markdown', 'Export Markdown', () => {}, 'dc daochu'),
  ]
  for (const q of ['导出', 'export', 'dc', 'xprt']) assert.equal(rank(list, q, [])[0].id, 'export')
  assert.equal(rank(list, '', ['export'])[0].id, 'export')
  assert.equal(rank(list, 'guide', [])[0].id, 'guide')
  assert.equal(count, 0)
})
test('5,000 synthetic records, paper cap and arXiv ID', () => {
  const items = Array.from({ length: 5000 }, (_, i) => ({
    text: 'paper title ' + i + ' demo author arxiv:2601.' + i + ' keyword',
  }))
  const times = []
  for (let i = 0; i < 100; i++) {
    const start = performance.now()
    assert.equal(paperResults(items, 'arXiv:2601.4999').length, 1)
    times.push(performance.now() - start)
  }
  assert.equal(paperResults(items, 'paper').length, 8)
  console.log('5000 records, 100 searches, worst matching time ms (no DOM)', Math.max(...times))
})
