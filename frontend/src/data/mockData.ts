import type { Collection, ModelProvider, Paper, TaskRouteConfig } from '../types'

export const INITIAL_COLLECTIONS: Collection[] = [
  { id: 'col-all', parentId: null, name: '全部文献', source: 'local' },
  { id: 'col-attn', parentId: null, name: '高效注意力与系统', source: 'local' },
  { id: 'col-kernel', parentId: 'col-attn', name: 'IO 感知与算子融合', source: 'local' },
  { id: 'col-align', parentId: null, name: '强化学习与对齐', source: 'local' },
  { id: 'col-pos', parentId: null, name: '长上下文与位置编码', source: 'local' },
]

export const INITIAL_PAPERS: Paper[] = [
  {
    id: 'paper-flashattention',
    title: 'FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness',
    shortTitle: 'FlashAttention: Fast and Memory-Efficient Exact Attention',
    authors: ['Tri Dao', 'Daniel Y. Fu', 'Stefano Ermon', 'Atri Rudra', 'Christopher Ré'],
    year: 2022,
    venue: 'NeurIPS 2022',
    arxivId: '2205.14135',
    doi: '10.48550/arXiv.2205.14135',
    bibtex: `@inproceedings{dao2022flashattention,\n  title={FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness},\n  author={Dao, Tri and Fu, Daniel Y. and Ermon, Stefano and Rudra, Atri and R{\\'e}, Christopher},\n  booktitle={Advances in Neural Information Processing Systems (NeurIPS)},\n  year={2022}\n}`,
    collectionId: 'col-kernel',
    tags: ['Transformer', 'GPU-Kernel', '精读'],
    readStatus: 'reading',
    pageCount: 2,
    lastReadPage: 1,
    addedAt: '2026-12-04',
    termContexts: {
      flashattention: '本文提出的核心算法：将精确注意力改造为单次融合 CUDA 内核，在 A100 上较标准实现提速 2–4 倍。',
      'io-awareness': '文章主旨：作者指出以往稀疏/低秩近似方法只削减 FLOPs 却忽略 HBM 读写，导致墙钟时间不降反升。',
      tiling: '将 Q、K、V 划分为适配片上 SRAM 大小的块（B_r × d 与 B_c × d），逐块完成局部注意力累加。',
      hbm: '文中测得 A100 HBM 带宽约 1.5–2.0 TB/s，是标准注意力将 N×N 矩阵反复写回时的核心瓶颈。',
      sram: '文中指出 A100 片上 SRAM 带宽高达 19 TB/s 但仅 20 MB，分块目的正是把热数据锁在 SRAM 中。',
      'online-softmax': '算法 1 的关键数学保障：通过维护逐块最大值 m(x) 与归一化因子 l(x)，合并不同分块结果时无需存储完整注意力矩阵。',
      recomputation: '反向传播时不从 HBM 读取 N×N 矩阵，直接利用保存的 O(N) 统计量在 SRAM 中快速重算，反而减少总访存。',
      'kv-cache': '配合高效精确注意力，可显著缓解长序列推理阶段 KV Cache 与中间矩阵争抢显存的问题。',
    },
    summary: {
      oneLiner: '通过分块（Tiling）与在线 Softmax 技巧重构注意力算子，在不牺牲任何数学精度的前提下大幅减少 HBM 显存读写，实现数倍实际提速与线性 $O(N)$ 显存占用。',
      problem: '标准自注意力的真实瓶颈往往不是 GPU 浮点算力（FLOPs），而是频繁将 $O(N^2)$ 大小的中间注意力矩阵在慢速 HBM 与高速片上 SRAM 之间反复搬运造成的访存受限（Memory-bound）。',
      method: '前向阶段将 $Q, K, V$ 切分为适配 SRAM 的小块并执行算子融合，用 Online Softmax 动态重标定分块输出；反向阶段不缓存 $N \\times N$ 矩阵，而是仅存 $O(N)$ 归一化统计量在片上快速重计算。',
      results: '在 BERT-large 上训练提速 15%，GPT-2 上提速 3 倍，首次把精确注意力上下文扩展到 64K 长度并在长程基准（Path-X / Path-256）取得突破。',
      limitations: '需要针对不同 GPU 架构的 SRAM 容量定制底层 CUDA 核函数，且后续在多头并行维度（FlashAttention-2）与 Hopper 异步指令（FlashAttention-3）上仍有优化空间。',
      keyTermIds: ['flashattention', 'io-awareness', 'tiling', 'hbm', 'sram', 'online-softmax', 'recomputation'],
      modelUsed: 'DeepSeek-V4.1-Flash · 前缀缓存命中',
      updatedAt: '2026-12-05 14:20',
    },
    demoPages: [
      {
        pageNum: 1,
        footerLeft: '36th Conference on Neural Information Processing Systems (NeurIPS 2022)',
        leftCol: [
          {
            heading: '1. Introduction',
            paragraphs: [
              'Transformers are slow and memory-hungry on long sequences, since the time and memory complexity of self-attention are quadratic in sequence length. Many approximate attention methods aim to reduce FLOPs, yet they often fail to achieve real wall-clock speedup because they ignore memory access overhead.',
              'We argue that a missing principle is making attention algorithms IO-aware—that is, carefully accounting for reads and writes to different levels of fast and slow GPU memory. Modern GPUs compute far faster than they move bytes across memory hierarchies.',
              'We propose FlashAttention, an IO-aware exact attention algorithm that uses tiling to reduce the number of memory reads and writes between GPU high bandwidth memory (HBM) and GPU on-chip SRAM.',
            ],
          },
        ],
        rightCol: [
          {
            heading: '2. Method & Exact Tiled Attention',
            paragraphs: [
              'Given query, key, and value matrices $Q, K, V \\in \\mathbb{R}^{N \\times d}$ in HBM, standard Scaled Dot-Product Attention computes the output by materializing the full $N \\times N$ attention score matrix in slow memory:',
            ],
            formula: '\\operatorname{Attention}(Q, K, V) = \\operatorname{softmax}\\!\\left(\\frac{Q K^\\top}{\\sqrt{d_k}}\\right) V',
          },
          {
            heading: '2.1 Kernel Fusion & Online Softmax',
            paragraphs: [
              'Through kernel fusion inside a single CUDA kernel, we keep intermediate blocks inside fast on-chip SRAM and apply online softmax rescaling to combine block outputs without ever writing the N×N matrix back to HBM.',
              'During the backward pass, we use recomputation from lightweight O(N) normalization statistics rather than storing attention weights, easing KV Cache and activation memory pressure on long contexts.',
            ],
          },
        ],
      },
      {
        pageNum: 2,
        footerLeft: '36th Conference on Neural Information Processing Systems (NeurIPS 2022)',
        leftCol: [
          {
            heading: '3. Analysis: IO Complexity',
            paragraphs: [
              'Standard self-attention requires Θ(Nd + N²) HBM accesses because the intermediate score and probability matrices must be written to HBM and read back for Layer Normalization and dropout.',
              'In contrast, FlashAttention requires only Θ(N² d² M⁻¹) HBM accesses where M is the SRAM capacity. For typical head dimensions d = 64 and modern SRAM sizes, this cuts HBM traffic by up to an order of magnitude.',
            ],
          },
        ],
        rightCol: [
          {
            heading: '4. Experiments & Wall-Clock Speedup',
            paragraphs: [
              'We benchmark our fused CUDA implementation across GPT-2, BERT-large, and long-document classification. Despite doing slightly more FLOPs due to backward recomputation, FlashAttention runs up to 3× faster than standard PyTorch attention.',
              'Furthermore, lower activation footprints unlock substantially larger batch sizes and higher training throughput without resorting to lossy approximations.',
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'paper-vllm',
    title: 'Efficient Memory Management for Large Language Model Serving with PagedAttention',
    shortTitle: 'vLLM: Efficient Memory Management with PagedAttention',
    authors: ['Woosuk Kwon', 'Zhuohan Li', 'Siyuan Zhuang', 'Ying Sheng', 'Ion Stoica'],
    year: 2023,
    venue: 'SOSP 2023',
    arxivId: '2309.06180',
    doi: '10.1145/3600006.3613165',
    bibtex: `@inproceedings{kwon2023efficient,\n  title={Efficient Memory Management for Large Language Model Serving with PagedAttention},\n  author={Kwon, Woosuk and Li, Zhuohan and Zhuang, Siyuan and Sheng, Ying and Stoica, Ion},\n  booktitle={ACM SIGOPS Symposium on Operating Systems Principles (SOSP)},\n  year={2023}\n}`,
    collectionId: 'col-attn',
    tags: ['推理系统', 'KV-Cache', '精读'],
    readStatus: 'done',
    pageCount: 1,
    lastReadPage: 1,
    addedAt: '2026-12-02',
    termContexts: {
      pagedattention: '本文提出的核心注意力变体：允许非连续物理显存块存放同一条请求的 KV Cache，将显存浪费压低至 4% 以内。',
      'kv-cache': '文章测得现有推理框架中高达 60%–80% 的显存因连续预分配 KV Cache 的内部与外部碎片而被白白浪费。',
      'copy-on-write': '在并行采样与 Beam Search 场景下，多条候选输出共享相同物理 KV 块，仅在分叉写入时按块复制。',
      throughput: 'vLLM 通过大幅提升有效批大小，在不改变模型精度的情况下实现 2–4 倍推理吞吐提升。',
    },
    summary: {
      oneLiner: '借鉴操作系统虚拟内存分页机制提出 PagedAttention 与 vLLM，彻底消除 LLM 推理中 KV Cache 显存碎片并支持前缀块级共享，吞吐提升 2–4 倍。',
      problem: '传统推理引擎必须为每条请求的 KV Cache 预留连续的最大长度显存，导致 60%–80% 显存因过度预留和碎片而浪费，严重限制并发批大小。',
      method: '将每个序列的 KV Cache 划分为固定 Token 数的非连续物理块，用块表（Block Table）做逻辑到物理映射，并在复杂解码（Beam Search / 并行采样）中引入块级 Copy-on-Write 共享。',
      results: '相比 FasterTransformer 与 Orca，vLLM 在同等延迟下带来 2–4 倍吞吐量提升，长序列与多候选解码场景收益更为显著。',
      limitations: '不连续内存访问对底层注意力核函数提出额外寻址开销，且仍需配合前缀缓存回收策略应对超长并发突发。',
      keyTermIds: ['pagedattention', 'kv-cache', 'copy-on-write', 'beam-search', 'throughput'],
      modelUsed: 'DeepSeek-V4.1-Flash',
      updatedAt: '2026-12-03 19:10',
    },
    demoPages: [
      {
        pageNum: 1,
        footerLeft: 'ACM SOSP 2023 · vLLM Serving Engine',
        leftCol: [
          {
            heading: '1. Memory Bottleneck in LLM Serving',
            paragraphs: [
              'High throughput serving of Large Language Models requires batching sufficiently many requests simultaneously. However, existing systems suffer from severe memory waste because the KV Cache of each request grows dynamically and is stored in contiguous GPU HBM.',
              'Our profiling reveals that 60% to 80% of KV Cache memory is lost to internal fragmentation and reservation overhead.',
            ],
          },
        ],
        rightCol: [
          {
            heading: '2. PagedAttention & Copy-on-Write',
            paragraphs: [
              'Inspired by classical virtual memory in operating systems, we design PagedAttention, which partitions each sequence KV Cache into fixed-size blocks that can live in non-contiguous physical memory.',
              'Furthermore, block-level sharing with Copy-on-Write allows beam search and parallel sampling trajectories to share identical prompt prefixes with near-zero memory duplication.',
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'paper-dpo',
    title: 'Direct Preference Optimization: Your Language Model is Secretly a Reward Model',
    shortTitle: 'DPO: Your Language Model is Secretly a Reward Model',
    authors: ['Rafael Rafailov', 'Archit Sharma', 'Eric Mitchell', 'Stefano Ermon', 'Christopher D. Manning'],
    year: 2023,
    venue: 'NeurIPS 2023',
    arxivId: '2305.18290',
    doi: '10.48550/arXiv.2305.18290',
    bibtex: `@inproceedings{rafailov2023direct,\n  title={Direct Preference Optimization: Your Language Model is Secretly a Reward Model},\n  author={Rafailov, Rafael and Sharma, Archit and Mitchell, Eric and Ermon, Stefano and Manning, Christopher D.},\n  booktitle={Advances in Neural Information Processing Systems (NeurIPS)},\n  year={2023}\n}`,
    collectionId: 'col-align',
    tags: ['对齐', 'RLHF', '精读'],
    readStatus: 'reading',
    pageCount: 1,
    lastReadPage: 1,
    addedAt: '2026-12-01',
    termContexts: {
      dpo: '本文提出的核心算法：将带 KL 约束的强化学习目标闭式改写为纯监督偏好分类损失，彻底去掉独立奖励模型。',
      rlhf: '传统对齐流水线需维护策略、参考、奖励、评论家四个模型；本文证明其最优解可直接由策略概率比表达。',
      'kl-divergence': '公式中的 β·D_KL(π || π_ref) 约束使最优策略存在解析闭式解，从而反推出隐式奖励函数。',
      'bradley-terry': '代入 Bradley-Terry 成对偏好模型后，难以计算的配分函数 Z(x) 恰好相消，得到可直接优化的 DPO 损失。',
    },
    summary: {
      oneLiner: '证明带 KL 约束的 RLHF 奖励模型可由语言模型自身的对数概率比闭式表示，从而用简单的二元交叉熵损失直接优化人类偏好，免去 PPO 采样。',
      problem: '标准 RLHF 流程繁琐且极不稳定，需要拟合单独的奖励模型并在训练时反复在线采样运行 PPO，调参和显存开销极高。',
      method: '从 KL 约束奖励最大化的闭式最优策略出发反解出隐式奖励函数，再代回 Bradley-Terry 模型消去配分函数，得到仅需偏好对数据的 DPO 损失。',
      results: '在情感控制、摘要生成和单轮对话任务中，DPO 稳定超越或持平基于 PPO 的 RLHF，且对采样温度与超参更鲁棒。',
      limitations: '纯离线数据分布外泛化可能弱于在线采样 RL，数据质量偏噪或 β 设置不当时容易出现「正负样本对数概率同时下降」现象。',
      keyTermIds: ['dpo', 'rlhf', 'kl-divergence', 'bradley-terry'],
      modelUsed: 'Ollama · qwen3.5:9b (本地)',
      updatedAt: '2026-12-04 11:05',
    },
    demoPages: [
      {
        pageNum: 1,
        footerLeft: '37th Conference on Neural Information Processing Systems (NeurIPS 2023)',
        leftCol: [
          {
            heading: '1. From RLHF to Closed-Form Alignment',
            paragraphs: [
              'While large unsupervised language models learn broad world knowledge, steering their behavior precisely requires alignment. Standard RLHF first fits a reward model on human comparisons and then optimizes the policy under a KL divergence constraint.',
              'We derive Direct Preference Optimization (DPO), showing that the optimal policy under the KL-constrained reward objective maps one-to-one with a closed-form implicit reward.',
            ],
          },
        ],
        rightCol: [
          {
            heading: '2. Eliminating the Partition Function',
            paragraphs: [
              'Substituting this reparameterization into the Bradley-Terry model cancels the intractable partition function cleanly, yielding a simple binary cross-entropy loss directly over preferred and dispreferred completions.',
            ],
            formula: '\\mathcal{L}_{\\text{DPO}}(\\pi_\\theta; \\pi_{\\text{ref}}) = -\\mathbb{E}_{(x, y_w, y_l)}\\!\\left[\\log \\sigma\\!\\left(\\beta \\log\\frac{\\pi_\\theta(y_w \\mid x)}{\\pi_{\\text{ref}}(y_w \\mid x)} - \\beta \\log\\frac{\\pi_\\theta(y_l \\mid x)}{\\pi_{\\text{ref}}(y_l \\mid x)}\\right)\\right]',
          },
        ],
      },
    ],
  },
  {
    id: 'paper-roformer',
    title: 'RoFormer: Enhanced Transformer with Rotary Position Embedding',
    shortTitle: 'RoFormer: Rotary Position Embedding (RoPE)',
    authors: ['Jianlin Su', 'Yu Lu', 'Shengfeng Pan', 'Ahmed Murtadha', 'Bo Wen', 'Yunfeng Liu'],
    year: 2021,
    venue: 'Neurocomputing / arXiv',
    arxivId: '2104.09864',
    bibtex: `@article{su2024roformer,\n  title={RoFormer: Enhanced Transformer with Rotary Position Embedding},\n  author={Su, Jianlin and Ahmed, Murtadha and Lu, Yu and Pan, Shengfeng and Bo, Wen and Liu, Yunfeng},\n  journal={Neurocomputing},\n  year={2024}\n}`,
    collectionId: 'col-pos',
    tags: ['位置编码', 'Transformer'],
    readStatus: 'unread',
    pageCount: 1,
    lastReadPage: 1,
    addedAt: '2026-11-29',
    termContexts: {
      rope: '本文核心贡献：以绝对位置的旋转变换实现内积的相对位置表达，兼顾线性注意力兼容性与外推能力。',
      'self-attention': '将旋转矩阵分别作用于 Q 与 K 后，自注意力点积天然只与相对偏移 (m − n) 有关。',
    },
    summary: {
      oneLiner: '提出旋转位置编码（RoPE），用绝对位置复数旋转实现注意力点积中的精确相对位置依赖，现已成为 LLaMA、Qwen、DeepSeek 等现代大模型标准组件。',
      problem: '传统加性绝对位置编码难以表达相对距离且长序列泛化差，而相对位置偏置又难以兼容高效线性注意力实现。',
      method: '将特征维度两两配对视为二维平面向量，按位置索引 m 与不同频率角速度进行旋转，使内积 <R_m q, R_n k> 仅依赖差值 m−n。',
      results: '在长文本分类、机器翻译和语言建模任务上显著优于正弦位置编码，并具备随相对距离增大而自然衰减的优良性质。',
      limitations: '原生 RoPE 超出训练长度后高频维度易外推失真，实际长窗口需配合位置插值、NTK 缩放或 YaRN 微调。',
      keyTermIds: ['rope', 'self-attention', 'transformer'],
      modelUsed: 'DeepSeek-V4.1-Flash',
      updatedAt: '2026-12-01 09:40',
    },
    demoPages: [
      {
        pageNum: 1,
        footerLeft: 'arXiv:2104.09864 · RoFormer',
        leftCol: [
          {
            heading: '1. Encoding Relative Positions by Rotation',
            paragraphs: [
              'Position information is essential for Transformer models because self-attention is inherently permutation-invariant. We introduce Rotary Position Embedding (RoPE), which encodes absolute position with a rotation matrix while explicitly incorporating relative position dependency in the self-attention formulation.',
            ],
          },
        ],
        rightCol: [
          {
            heading: '2. Mathematical Properties',
            paragraphs: [
              'RoPE offers sequence-length flexibility, decaying inter-token dependency with increasing relative distance, and seamless compatibility with efficient linear attention and FlashAttention kernels.',
            ],
            formula: '\\langle f_q(x_m, m), f_k(x_n, n) \\rangle = \\operatorname{Re}\\!\\left[(W_q x_m)(W_k x_n)^* e^{i(m-n)\\theta}\\right]',
          },
        ],
      },
    ],
  },
]

export const INITIAL_PROVIDERS: ModelProvider[] = [
  {
    id: 'prov-deepseek',
    name: 'DeepSeek 官方 API',
    type: 'cloud',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    customHeaders: [],
    supportsPrefixCache: true,
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    status: 'unconfigured',
  },
  {
    id: 'prov-ollama',
    name: '本机 Ollama (Local)',
    type: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'ollama',
    customHeaders: [],
    supportsPrefixCache: false,
    models: ['qwen3.5:9b', 'deepseek-r1:14b-qwen-distill-q4_K_M'],
    status: 'local-ready',
  },
]

export const INITIAL_TASK_ROUTES: TaskRouteConfig[] = [
  {
    taskKey: 'summary',
    label: '全文结构化导读 & 新词抽取',
    description: '云端可 1M 整篇直塞并预热前缀缓存；切本机 Ollama 时自动启用分章节显存保护。',
    providerId: 'prov-deepseek',
    modelName: 'deepseek-flash',
    temperature: 0.2,
  },
  {
    taskKey: 'term_l3',
    label: '术语 L3 语境补全',
    description: 'L1 本地词库与 L2 百科未命中时，结合本文定义段落给出中文语境解释。',
    providerId: 'prov-deepseek',
    modelName: 'deepseek-flash',
    temperature: 0.2,
  },
  {
    taskKey: 'translate',
    label: '划句 / 划段即时中文翻译',
    description: '输入短、速度快，默认推荐本机 qwen3.5:9b 零成本流式出字，也可切云端。',
    providerId: 'prov-ollama',
    modelName: 'qwen3.5:9b',
    temperature: 0.1,
  },
  {
    taskKey: 'explain',
    label: '划段结合上下文深度解释',
    description: '结合全文符号与方法逻辑剖析复杂段落或公式，云端可命中 0.02 元/M 前缀缓存。',
    providerId: 'prov-deepseek',
    modelName: 'deepseek-flash',
    temperature: 0.3,
  },
  {
    taskKey: 'vision_formula',
    label: '公式 / 图表看图识别',
    description: '框选 PDF 中的复杂公式或架构图截图，自动还原 LaTeX 并逐符号拆解（云端与本机 qwen3.5:9b 均支持视觉）。',
    providerId: 'prov-deepseek',
    modelName: 'deepseek-flash',
    temperature: 0.1,
  },
  {
    taskKey: 'classify',
    label: '文献自动分类',
    description: '结合标题、摘要与现有目录树推荐归属文件夹与主题标签（离线规则优先，未命中再调用模型）。',
    providerId: 'prov-deepseek',
    modelName: 'deepseek-flash',
    temperature: 0.1,
  },
  {
    taskKey: 'mindmap',
    label: '论文思维导图结构提炼',
    description: '结合章节与页码生成可溯源的逻辑/章节思维导图（云端保全文前缀缓存，本机自动分章节保护显存）。',
    providerId: 'prov-deepseek',
    modelName: 'deepseek-flash',
    temperature: 0.15,
  },
]
