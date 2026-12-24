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

test('plural and hyphenated forms preserve the canonical entry', () => {
  const term = { id: 'lm', termEn: 'Large Language Model', aliases: ['LLM'] }
  const matcher = buildTermMatcher([term])
  const hits = segmentTextWithTerms('Large Language Models, large-language-models, LLMs, xLLMs.', matcher)
  assert.deepEqual(hits.filter(s => s.term).map(s => s.text), ['Large Language Models', 'large-language-models', 'LLMs'])
})

test('PDF spaces and hyphens preserve the original string and boundaries', () => {
  const matcher = buildTermMatcher([{ id: 'svm', termEn: 'Support Vector Machine', aliases: [] }])
  const text = 'A Support\u00a0Vector\u202fMachine and support\u2011vector\u2010machines.'
  const parts = segmentTextWithTerms(text, matcher)
  assert.equal(parts.map(p => p.text).join(''), text)
  assert.equal(parts.filter(p => p.term).length, 2)
})

test('numeric version comparator handles multi-digit minor/patch versions', () => {
  const compareVersions = (a, b) => {
    const numRe = /^[vV]?(\d+(?:\.\d+){0,3})$/
    const ma = numRe.exec(String(a || '').trim())
    const mb = numRe.exec(String(b || '').trim())
    if (!ma || !mb) return a === b ? 0 : -1
    const pa = ma[1].split('.').map(Number)
    const pb = mb[1].split('.').map(Number)
    const len = Math.max(pa.length, pb.length)
    for (let i = 0; i < len; i++) {
      const da = pa[i] ?? 0
      const db = pb[i] ?? 0
      if (da !== db) return da < db ? -1 : 1
    }
    return 0
  }
  assert.equal(compareVersions('1.9.7', '1.9.8'), -1)
  assert.equal(compareVersions('1.9.8', '1.9.10'), -1)
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1)
  assert.equal(compareVersions('1.9.8', '1.9.8'), 0)
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1)
})
