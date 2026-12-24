// Run with Node 24: node --test tests/mindmap.test.mjs
import { localizeMindmap } from '../src/components/mindmap/mindmapLanguage.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  searchMindmap, revealSearchPath,
  addChildNode,
  addSiblingNode,
  computeTidyTreeLayout,
  deleteNodeSubtree,
  findNodesForPage,
  reparentNode,
  updateNode,
} from '../src/components/mindmap/mindmapLayout.ts'

function makeBaseTree() {
  return {
    rootId: 'n_root',
    nodes: {
      n_root: {
        id: 'n_root',
        parentId: null,
        order: 0,
        title: 'FlashAttention: IO-Aware Exact Attention',
        summary: '通过分块与 Online Softmax 实现 $O(N)$ 显存精确注意力。',
        kind: 'root',
        provenance: 'skeleton',
        userLocked: false,
        collapsed: false,
        readState: 'unread',
        pageStart: 1,
        pageEnd: 12,
        evidence: null,
        attachedRefs: [],
      },
      n_p1: {
        id: 'n_p1',
        parentId: 'n_root',
        order: 0,
        title: '核心研究问题',
        summary: '标准注意力受限于 HBM 访存带宽而非 FLOPs。',
        kind: 'problem',
        provenance: 'ai',
        userLocked: false,
        collapsed: false,
        readState: 'unread',
        pageStart: 1,
        pageEnd: 2,
        evidence: { pageNum: 1, quote: 'attention algorithms IO-aware', verified: true },
        attachedRefs: [],
      },
      n_p2: {
        id: 'n_p2',
        parentId: 'n_root',
        order: 1,
        title: '核心方法与公式推导',
        summary: '$\\operatorname{Attention}(Q,K,V)=\\operatorname{softmax}(\\frac{QK^\\top}{\\sqrt{d_k}})V$',
        kind: 'formula',
        provenance: 'ai',
        userLocked: false,
        collapsed: false,
        readState: 'unread',
        pageStart: 3,
        pageEnd: 5,
        evidence: { pageNum: 4, quote: 'online softmax rescaling', verified: true },
        attachedRefs: [],
      },
    },
  }
}

function boxesOverlap(a, b) {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  )
}

test('computeTidyTreeLayout produces non-overlapping boxes across multi-level CJK+KaTeX trees', () => {
  let tree = makeBaseTree()
  const c1 = addChildNode(tree, 'n_p1', { title: 'HBM 与 SRAM 带宽差', summary: 'SRAM 19TB/s vs HBM 1.5TB/s', pageStart: 2, pageEnd: 2 })
  tree = c1.tree
  const c2 = addChildNode(tree, 'n_p2', { title: '分块 Tiling 与算子融合', summary: '片上分块累计归一化统计量 $(m(x), l(x))$', pageStart: 4, pageEnd: 4 })
  tree = c2.tree
  const c3 = addChildNode(tree, c2.createdId, { title: '反向重计算 $\\Theta(N^2 d^2 M^{-1})$', pageStart: 5, pageEnd: 5 })
  tree = c3.tree

  const layout = computeTidyTreeLayout(tree, { [tree.nodes[c2.createdId].id]: 112 })
  assert.equal(layout.nodes.length, 6)
  for (let i = 0; i < layout.nodes.length; i++) {
    for (let j = i + 1; j < layout.nodes.length; j++) {
      assert.equal(
        boxesOverlap(layout.nodes[i], layout.nodes[j]),
        false,
        `Nodes ${layout.nodes[i].node.id} and ${layout.nodes[j].node.id} should not overlap`,
      )
    }
  }
  assert.ok(layout.nodeById[c2.createdId].height >= 112)
})

test('reparentNode blocks cycles while moving valid subtrees cleanly', () => {
  let tree = makeBaseTree()
  const c1 = addChildNode(tree, 'n_p2', { title: 'Child A' })
  tree = c1.tree
  const g1 = addChildNode(tree, c1.createdId, { title: 'Grandchild B' })
  tree = g1.tree

  // Cannot drop parent onto descendant or self
  assert.equal(reparentNode(tree, 'n_p2', g1.createdId), null)
  assert.equal(reparentNode(tree, 'n_p2', 'n_p2'), null)
  assert.equal(reparentNode(tree, 'n_root', 'n_p1'), null)

  // Valid move: move Child A under n_p1
  const moved = reparentNode(tree, c1.createdId, 'n_p1')
  assert.ok(moved)
  assert.equal(moved.nodes[c1.createdId].parentId, 'n_p1')
  assert.equal(moved.nodes[c1.createdId].userLocked, true)

})

test('tree edits auto-set userLocked, delete refuses root, and findNodesForPage ranks deepest exact hit first', () => {
  let tree = makeBaseTree()
  const sib = addSiblingNode(tree, 'n_p1', { title: '相关工作对比', pageStart: 2, pageEnd: 2 })
  tree = sib.tree
  assert.equal(tree.nodes[sib.createdId].parentId, 'n_root')

  tree = updateNode(tree, 'n_p1', { title: '已人工修订的问题节点' })
  assert.equal(tree.nodes.n_p1.userLocked, true)
  assert.equal(tree.nodes.n_p1.provenance, 'user')

  const leaf = addChildNode(tree, 'n_p2', {
    title: '精准第 4 页公式',
    evidence: { pageNum: 4, quote: 'eq', verified: true },
    pageStart: 4,
    pageEnd: 4,
  })
  tree = leaf.tree

  const hits = findNodesForPage(tree, 4)
  assert.equal(hits[0].id, leaf.createdId)

  const afterRootDel = deleteNodeSubtree(tree, 'n_root')
  assert.ok(afterRootDel.nodes.n_root)
  const afterLeafDel = deleteNodeSubtree(tree, leaf.createdId)
  assert.equal(afterLeafDel.nodes[leaf.createdId], undefined)
})


import { queueMindmapSave, waitForMindmapSave } from '../src/components/mindmap/mindmapSave.ts'

test('search reveals folded branches in outline order without changing stored folds', () => {
  const {tree, createdId} = addChildNode(makeBaseTree(), 'n_p1', { title: 'Hidden' })
  tree.nodes.n_p1.collapsed = true
  tree.nodes[createdId].attachedRefs = [{id: 'note', label: 'online memo', type: 'stored_note', pageNum: 9}]
  assert.deepEqual([...searchMindmap(tree, 'online', 'all')], ['n_root', createdId, 'n_p2'])
  assert.deepEqual([...searchMindmap(tree, 'online', 'notes')], [createdId])
  assert.deepEqual([...searchMindmap(tree, 'P.9', 'all')], [createdId])
  assert.deepEqual([...searchMindmap(tree, '第4页', 'formula')], ['n_p2'])
  assert.equal(searchMindmap(tree, '  ', 'all'), null)
  const view = revealSearchPath(tree, createdId)
  assert.ok(computeTidyTreeLayout(view).nodeById[createdId])
  assert.equal(tree.nodes.n_p1.collapsed, true)
  assert.equal(revealSearchPath(tree, null), tree)
})

test('rapid saves serialize per map, preserve independent editor checks and wait for final write', async () => {
  const owner = {}
  const gate = Promise.withResolvers()
  const revisions = []
  const save = async revision => {
    revisions.push(revision)
    await gate.promise
    return { revision: revision + 1 }
  }
  const first = queueMindmapSave('a', owner, 1, save)
  const next = queueMindmapSave('a', owner, 1, save)
  await Promise.resolve()
  assert.deepEqual(revisions, [1])
  assert.equal(waitForMindmapSave('a'), next)
  queueMindmapSave('a', {}, 1, save)
  gate.resolve()
  await Promise.all([first, next, waitForMindmapSave('a')])
  assert.deepEqual(revisions, [1, 2, 1])
  assert.equal(waitForMindmapSave('a'), undefined)
})

test('a rejected write does not force the next revision or block retries', async () => {
  const owner = {}
  const fail = queueMindmapSave('b', owner, 4, async () => { throw Error('conflict') })
  const retry = queueMindmapSave('b', owner, 4, async revision => ({ revision }))
  await assert.rejects(fail, /conflict/)
  assert.equal((await retry).revision, 4)
})

test('localized headings keep numbering, source search and original data', () => {
  const tree = makeBaseTree()
  const id = 'n_toc_1'
  tree.nodes[id] = { ...tree.nodes.n_p1, id, provenance: 'skeleton', title: '2.1 RELATED WORK' }
  const view = localizeMindmap(tree, 'zh-CN')
  assert.equal(view.nodes[id].title, '2.1 相关工作')
  assert.equal(localizeMindmap(tree, 'zh-CN', 'original').nodes[id].title, '2.1 RELATED WORK')
  assert.equal(localizeMindmap(tree, 'zh-CN', 'both').nodes[id].title, '2.1 RELATED WORK · 相关工作')
  assert.equal(tree.nodes[id].title, '2.1 RELATED WORK')
  for (const query of ['related work', '相关工作']) {
    assert.ok(searchMindmap(view, query, 'all', tree).has(id))
  }
  assert.equal(localizeMindmap(tree, 'en').nodes[id].title, '2.1 RELATED WORK')
  for (const patch of [{ userLocked: true }, { provenance: 'ai' }, { provenance: 'user' },
    { title: 'Methods for $Q$' }]) {
    const variant = { ...tree, nodes: { ...tree.nodes, [id]: { ...tree.nodes[id], ...patch } } }
    assert.equal(localizeMindmap(variant, 'zh-CN').nodes[id], variant.nodes[id])
  }
})

test('saved system titles follow the interface language without replacing edits', () => {
  const tree = makeBaseTree()
  const id = 'n_pillar_method'
  tree.nodes[id] = { ...tree.nodes.n_p1, id, provenance: 'skeleton', title: '核心方法与架构' }
  assert.equal(localizeMindmap(tree, 'en').nodes[id].title, 'Core Method & Architecture')
  tree.nodes[id].title = '自定义'
  assert.equal(localizeMindmap(tree, 'en').nodes[id].title, '自定义')
})

test('display formulas render inline once while preserving subsequent symbols', async () => {
  const { compactMath, compactSummary } = await import('../src/components/mindmap/mindmapMath.ts')
  assert.equal(compactSummary('$x$', '$$x$$ **说明** $X$'), '**说明** $X$')
  assert.equal(compactSummary('$x$', '$$y$$'), '\\(y\\)')
  assert.equal(compactMath('\\[\\frac{1}{2}\\]'), '\\(\\frac{1}{2}\\)')
  assert.equal(compactMath('普通文字 $x$'), '普通文字 $x$')
})

test('300-node mindmap layout completes quickly without NaN bounds', () => {
  let tree = makeBaseTree()
  const branches = ['n_p1', 'n_p2']
  let created = 0
  while (created < 297) {
    const parentId = branches[created % branches.length]
    const res = addChildNode(tree, parentId, {
      title: `Node ${created} $\\alpha_{${created}} + \\beta$`,
      summary: 'Synthetic node for layout stress test.',
      pageStart: (created % 10) + 1,
      pageEnd: (created % 10) + 1,
    })
    tree = res.tree
    if (created < 40) branches.push(res.createdId)
    created++
  }
  const t0 = performance.now()
  const layout = computeTidyTreeLayout(tree, {})
  const elapsedMs = performance.now() - t0
  assert.equal(layout.nodes.length, 300)
  assert.ok(Number.isFinite(layout.bounds.width) && layout.bounds.width > 0)
  assert.ok(Number.isFinite(layout.bounds.height) && layout.bounds.height > 0)
  assert.ok(elapsedMs < 2000, `300-node layout took too long: ${elapsedMs}ms`)
})
