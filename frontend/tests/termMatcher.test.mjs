// Run with Node 24: node --test tests/termMatcher.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTermMatcher, parseCsvRows, segmentTextWithTerms } from '../src/utils/termMatcher.ts'

test('V2 strictAcronym, caseSensitive, wholeWord and excludePatterns', () => {
  const matcher = buildTermMatcher([
    {
      id: 't-gan',
      termEn: 'GAN',
      aliases: ['Generative Adversarial Network'],
      termZh: '生成对抗网络',
      briefDef: 'GAN',
      detailDef: '',
      domain: 'AI / LLM',
      origin: 'l1',
      matching: { strictAcronym: true },
      updatedAt: '2026-12-18',
    },
    {
      id: 't-kernel',
      termEn: 'Kernel',
      aliases: [],
      termZh: '核函数',
      briefDef: 'Kernel method',
      detailDef: '',
      domain: 'Math',
      origin: 'l1',
      matching: { excludePatterns: ['Linux\\s+Kernel'] },
      updatedAt: '2026-12-18',
    },
  ])

  const segs1 = segmentTextWithTerms('gan Gan organ GAN and Generative adversarial network.', matcher)
  const hitTexts1 = segs1.filter((s) => s.term).map((s) => s.text)
  assert.deepEqual(hitTexts1, ['GAN', 'Generative adversarial network'])

  const segs2 = segmentTextWithTerms('Linux Kernel vs RBF Kernel density.', matcher)
  const hitTexts2 = segs2.filter((s) => s.term).map((s) => s.text)
  assert.deepEqual(hitTexts2, ['Kernel'])
})

test('polysemy matcher preserves multiple senses on a single span', () => {
  const matcher = buildTermMatcher([
    {
      id: 't-math',
      termEn: 'Kernel',
      aliases: [],
      termZh: '核空间',
      briefDef: 'Linear map nullspace',
      detailDef: '',
      domain: 'Math',
      origin: 'l1',
      updatedAt: '2026-12-18',
    },
    {
      id: 't-os',
      termEn: 'Kernel',
      aliases: [],
      termZh: '内核',
      briefDef: 'OS supervisor',
      detailDef: '',
      domain: 'Systems & GPU',
      origin: 'l1',
      updatedAt: '2026-12-18',
    },
  ])

  const segs = segmentTextWithTerms('The Kernel runs.', matcher)
  const hit = segs.find((s) => s.term)
  assert.ok(hit)
  assert.equal(hit.senses?.length, 2)
  assert.deepEqual(hit.senses?.map((s) => s.id), ['t-math', 't-os'])
})

test('parseCsvRows handles BOM, quoted commas, escaped quotes and CRLF', () => {
  const raw = '\uFEFFterm_en,term_zh,brief_def\r\n"Matrix, sparse","稀疏矩阵","He said ""hello""."\r\n'
  const rows = parseCsvRows(raw)
  assert.deepEqual(rows, [
    ['term_en', 'term_zh', 'brief_def'],
    ['Matrix, sparse', '稀疏矩阵', 'He said "hello".'],
  ])
})
