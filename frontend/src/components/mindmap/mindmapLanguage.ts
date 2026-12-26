import type { MindmapNode, MindmapTree } from '../../types'
import { altKeyLabel, isMacPlatform } from '../../utils/platform.ts'

type Pair = readonly [string, string]

const labels = new Map<string, Pair>([
  ['n_pillar_problem', ['研究问题与动机', 'Problem & Motivation']],
  ['n_pillar_method', ['核心方法与架构', 'Core Method & Architecture']],
  ['n_pillar_formula', ['关键公式与机制', 'Key Formulas & Mechanisms']],
  ['n_pillar_experiment', ['实验与核心结果', 'Experiments & Key Results']],
  ['n_pillar_limitation', ['局限与未来方向', 'Limitations & Future Work']],
  ['n_empty_notes', ['暂未记录批注、公式或笔记', 'No highlights or notes yet']],
])

const emptyHint: Pair = [
  '在左侧 PDF 划选高亮/批注、按 Alt+Q 框选公式或保存译文后，可在此自动聚拢成复习导图。',
  'Highlight text in the PDF, snip formulas with Alt+Q, or attach notes from the right panel.',
]

// Only match whole headings. Partial substitutions can change the meaning of technical terms.
const headings: Pair[] = [
  ['摘要', 'Abstract'], ['引言', 'Introduction'], ['绪论', 'Introduction'],
  ['背景', 'Background'], ['研究背景', 'Background'], ['研究动机', 'Motivation'],
  ['相关工作', 'Related Work'], ['相关研究', 'Related Work'], ['文献综述', 'Literature Review'],
  ['预备知识', 'Preliminaries'], ['问题定义', 'Problem Definition'], ['问题描述', 'Problem Formulation'],
  ['概述', 'Overview'], ['方法', 'Method'], ['方法', 'Methods'], ['研究方法', 'Methodology'],
  ['材料与方法', 'Materials and Methods'], ['模型架构', 'Model Architecture'],
  ['方法概述', 'Method Overview'], ['所提方法', 'Proposed Method'], ['实现细节', 'Implementation Details'],
  ['理论分析', 'Theoretical Analysis'], ['分析', 'Analysis'], ['复杂度分析', 'Complexity Analysis'],
  ['实验', 'Experiments'], ['实验', 'Experiment'], ['实验设置', 'Experimental Setup'],
  ['数据集', 'Datasets'], ['数据集', 'Dataset'], ['评估', 'Evaluation'], ['评估指标', 'Evaluation Metrics'],
  ['基线方法', 'Baselines'], ['结果', 'Results'], ['主要结果', 'Main Results'],
  ['实验结果', 'Experimental Results'], ['消融实验', 'Ablation Study'], ['消融实验', 'Ablation Studies'],
  ['结果与讨论', 'Results and Discussion'], ['讨论', 'Discussion'], ['局限性', 'Limitations'],
  ['未来工作', 'Future Work'], ['结论', 'Conclusion'], ['结论', 'Conclusions'],
  ['结论与展望', 'Conclusion and Future Work'], ['总结', 'Summary'], ['附录', 'Appendix'],
  ['致谢', 'Acknowledgments'], ['致谢', 'Acknowledgements'], ['参考文献', 'References'],
  ['方法与精确分块注意力', 'Method & Exact Tiled Attention'],
  ['算子融合与在线 Softmax', 'Kernel Fusion & Online Softmax'],
  ['分析：I/O 复杂度', 'Analysis: IO Complexity'], ['实验与实际运行加速比', 'Experiments & Wall-Clock Speedup'],
  ['大语言模型推理服务的内存瓶颈', 'Memory Bottleneck in LLM Serving'],
  ['PagedAttention 与写时复制', 'PagedAttention & Copy-on-Write'],
  ['从 RLHF 到闭式对齐', 'From RLHF to Closed-Form Alignment'],
  ['消去配分函数', 'Eliminating the Partition Function'],
  ['通过旋转编码相对位置', 'Encoding Relative Positions by Rotation'], ['数学性质', 'Mathematical Properties'],
]

const key = (text: string) => text.toLowerCase().replace(/\s*&\s*/g, ' and ').replace(/\s+/g, ' ').trim()
const zh = new Map<string, string>()
const en = new Map<string, string>()
for (const [chinese, english] of headings) {
  if (!zh.has(key(english))) zh.set(key(english), chinese)
  if (!en.has(chinese)) en.set(chinese, english)
}

function displayTitle(node: MindmapNode, english: boolean, mode: 'auto' | 'original' | 'both') {
  const { id, title } = node
  if (/^n_toc_\d+$/.test(id)) {
    const prefix = /^(?:(?:\d+(?:\.\d+)*|[IVXLCDM]+)[.、:]?\s+|第[一二三四五六七八九十0-9]+章\s*)/i.exec(title)?.[0] ?? ''
    const heading = key(title.slice(prefix.length).replace(/[.。:]$/, ''))
    if (mode === 'original') return title
    if (mode === 'both') {
      const alternative = en.get(heading) ?? zh.get(heading)
      return alternative ? title + ' · ' + alternative : title
    }
    const translated = (english ? en : zh).get(heading)
    return translated ? prefix + translated : title
  }
  const page = /^n_(note_)?pg_(\d+)$/.exec(id)
  const pair = page ? [`第 ${page[2]} 页${page[1] ? '笔记' : ''}`, `Page ${page[2]}`] : labels.get(id)
  return pair?.includes(title) ? pair[english ? 1 : 0] : title
}

// Stored nodes remain the source for editing, undo and persistence.
export function localizeMindmap(tree: MindmapTree, lang: 'zh-CN' | 'en', mode: 'auto' | 'original' | 'both' = 'auto'): MindmapTree {
  const english = lang === 'en'
  const snipHint = isMacPlatform() ? `${altKeyLabel(true)}Q` : 'Alt+Q'
  let nodes: MindmapTree['nodes'] | undefined
  for (const node of Object.values(tree.nodes)) {
    if (node.provenance !== 'skeleton' || node.userLocked) continue
    const title = displayTitle(node, english, mode)
    const isDefaultEmptyHint =
      emptyHint.includes(node.summary) ||
      emptyHint.some((h) => h.replace('Alt+Q', '⌥Q') === node.summary)
    const summary =
      node.id === 'n_empty_notes' && isDefaultEmptyHint
        ? emptyHint[english ? 1 : 0].replace('Alt+Q', snipHint)
        : node.summary
    if (title === node.title && summary === node.summary) continue
    nodes ??= { ...tree.nodes }
    nodes[node.id] = { ...node, title, summary }
  }
  return nodes ? { ...tree, nodes } : tree
}
