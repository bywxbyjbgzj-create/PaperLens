// Run with Node 24: node --test tests/readingSelection.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { completeSentence, continueInNextColumn, coveredColor, selectionGaps, textBounds, withoutLineNumbers } from '../src/utils/readingSelection.ts'

test('skip numbered gutters while retaining references, measurements and equation tags', () => {
  const items = []
  for (let i = 0; i < 7; i++) {
    const top = i * 17
    items.push(
      { str: 'Methods [7], [20]', top, fontSize: 12, width: 120, left: 36 },
      { str: String(40 + i), top: top + 5, fontSize: 7, width: 9, left: 225 },
      { str: 'Second column', top, fontSize: 12, width: 140, left: 256 },
      { str: String(47 + i), top: top + 5, fontSize: 7, width: 9, left: 456 },
    )
  }
  items.push(
    { str: '2026', top: 17, fontSize: 12, width: 22, left: 158 },
    { str: '(6)', top: 34, fontSize: 12, width: 17, left: 195 },
  )
  const body = withoutLineNumbers(items)
  assert.equal(body.length, 16)
  assert.equal(body.filter(i => i.str.includes('[7]')).length, 7)
  assert.deepEqual(body.slice(-2).map(i => i.str), ['2026', '(6)'])
})

test('extend only the incomplete sentence, including spaces trimmed by selection', () => {
  assert.equal(completeSentence('Previous. We', ' infer a ', 'value. Next.'),
    'We infer a value.')
  assert.equal(completeSentence('Previous. ', 'We infer a value.', ' Next.'), 'We infer a value.')
  assert.equal(completeSentence('上一句。该模型', '保留', '图像纹理。下一句。'), '该模型保留图像纹理。')
})

test('preserve decimal points, abbreviations, single terms and paragraph boundaries', () => {
  assert.equal(completeSentence('In Fig. 2, ', 'the score', ' reaches 0.96. Next.'),
    'In Fig. 2, the score reaches 0.96.')
  assert.equal(completeSentence('Use ', 'attention', ' here.'), 'attention')
  assert.equal(completeSentence('Left column\n\n', 'Try this', '\n\nRight column.'), 'Try this')
  assert.equal(completeSentence('x'.repeat(650), 'a long phrase', ' ends.'), 'a long phrase')
})

test('offer only the nearest sentence ending in the next column', () => {
  const next = 'image quality (Fig. 2). Other methods follow.'
  assert.equal(continueInNextColumn('Prior. We ', 'compare methods', ' for', next),
    'We compare methods for image quality (Fig. 2).')
  assert.equal(continueInNextColumn('', '采用', '相同', '参数。下一句。'), '采用相同参数。')
  assert.equal(continueInNextColumn('', 'The method', ' works.', next), undefined)
  assert.equal(continueInNextColumn('', 'The method', '', 'Table 2. Results.'), undefined)
  assert.equal(continueInNextColumn('', 'The method', '', 'no end'), undefined)
  assert.equal(continueInNextColumn('', 'The method', '', 'x'.repeat(605) + '.'), undefined)
})

test('same-color eraser requires full coverage even across fragments', () => {
  const line = (x0, x1) => [x0, .1, x1, .13]
  const amber = { color: 'amber', rects: [line(.1, .3), line(.5, .8)] }
  const middle = { color: 'sage', rects: [line(.3, .5)] }
  assert.equal(coveredColor([line(.1, .2)], [amber]), 'amber')
  assert.equal(coveredColor([line(.2, .7)], [amber, middle]), undefined)
  assert.equal(coveredColor([line(.2, .7)], [amber, {...middle, color: 'amber'}]), 'amber')
  assert.equal(coveredColor([line(.2, .7)], [amber]), undefined)
  assert.equal(coveredColor([[.1, .13, .2, .16]], [amber]), undefined)
})

test('bridge word spaces and short line endings at each zoom without changing text runs', () => {
  for (const zoom of [1, 1.4, 2]) {
    const run = (left, width, top) => ({
      left: left * zoom, width: width * zoom, top: top * zoom, fontSize: 10 * zoom, column: 2, str: 'text',
    })
    const runs = [run(300, 210, 0), run(300, 57, 13), run(362, 148, 13), run(300, 140, 26)]
    const original = structuredClone(runs)
    const gaps = selectionGaps(runs)
    assert.deepEqual(gaps.map(n => Math.round(n / zoom)), [0, 5, 0, 70])
    assert.deepEqual(runs, original)
  }
})

test('never infer a prose edge across a column, sparse cells or a single longer line', () => {
  const run = (top, left, width, column = 1) => ({ top, left, width, fontSize: 10, column, str: 'text' })
  const table = [run(0, 0, 60), run(0, 120, 60), run(12, 0, 60), run(12, 120, 60), run(24, 0, 60)]
  assert.deepEqual(selectionGaps(table), [0, 0, 0, 0, 0])
  assert.deepEqual(selectionGaps([run(0, 0, 60), run(0, 65, 70, 2)]), [0, 0])
  assert.deepEqual(selectionGaps([run(0, 0, 120), run(12, 0, 60)]), [0, 0])
})

test('padded selection targets keep highlights and copy geometry at the printed edge', () => {
  const span = fraction => ({
    getBoundingClientRect: () => ({ left: 24, width: 150, get right() { return this.left + this.width } }),
    getAttribute: name => name === 'data-ink-fraction' ? fraction : null,
  })
  assert.equal(textBounds(span('0.6')).right, 114)
  assert.equal(textBounds(span(null)).right, 174)
})
