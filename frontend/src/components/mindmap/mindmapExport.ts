import type { MindmapTree, ThemeMode } from '../../types'
import { BRANCH_PALETTE, type MindmapLayoutResult } from './mindmapLayout'

const GREEK_AND_MATH_MAP: [RegExp, string][] = [
  [/\\operatorname\{([^}]+)\}/g, '$1'],
  [/\\mathrm\{([^}]+)\}/g, '$1'],
  [/\\mathbf\{([^}]+)\}/g, '$1'],
  [/\\mathcal\{([^}]+)\}/g, '$1'],
  [/\\mathbb\{R\}/g, 'ℝ'],
  [/\\mathbb\{N\}/g, 'ℕ'],
  [/\\mathbb\{Z\}/g, 'ℤ'],
  [/\\mathbb\{E\}/g, '𝔼'],
  [/\\frac\{([^}]+)\}\{([^}]+)\}/g, '($1)/($2)'],
  [/\\sqrt\{([^}]+)\}/g, '√($1)'],
  [/\\top\b/g, 'ᵀ'],
  [/\\times\b/g, '×'],
  [/\\cdot\b/g, '·'],
  [/\\approx\b/g, '≈'],
  [/\\leq?\b/g, '≤'],
  [/\\geq?\b/g, '≥'],
  [/\\neq\b/g, '≠'],
  [/\\sum\b/g, '∑'],
  [/\\prod\b/g, '∏'],
  [/\\int\b/g, '∫'],
  [/\\alpha\b/g, 'α'],
  [/\\beta\b/g, 'β'],
  [/\\gamma\b/g, 'γ'],
  [/\\delta\b/g, 'δ'],
  [/\\theta\b/g, 'θ'],
  [/\\lambda\b/g, 'λ'],
  [/\\sigma\b/g, 'σ'],
  [/\\eta\b/g, 'η'],
  [/\\pi\b/g, 'π'],
  [/\\infty\b/g, '∞'],
  [/\\in\b/g, '∈'],
  [/\\rightarrow\b|\\to\b/g, '→'],
  [/\\langle/g, '⟨'],
  [/\\rangle/g, '⟩'],
  [/\\left|\\right|\\!/g, ''],
]

export function formatMathForPlainSvg(raw: string): string {
  let out = (raw || '').replace(/^\$\$|\$\$$/g, '').replace(/\$/g, '')
  for (const [re, rep] of GREEK_AND_MATH_MAP) {
    out = out.replace(re, rep)
  }
  return out.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
}

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function wrapLines(text: string, maxUnits: number, maxLines: number): string[] {
  const clean = formatMathForPlainSvg(text)
  if (!clean) return []
  const lines: string[] = []
  let current = ''
  let units = 0
  for (const ch of clean) {
    const w = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1.82 : 1.0
    if (units + w > maxUnits && current.trim()) {
      lines.push(current.trim())
      if (lines.length >= maxLines) {
        lines[lines.length - 1] = `${lines[lines.length - 1].slice(0, -1)}…`
        return lines
      }
      current = ch
      units = w
    } else {
      current += ch
      units += w
    }
  }
  if (current.trim()) lines.push(current.trim())
  return lines.slice(0, maxLines)
}

export function buildMindmapSvgString(
  _tree: MindmapTree,
  layout: MindmapLayoutResult,
  theme: ThemeMode,
  lang: 'zh-CN' | 'en' = 'en',
): string {
  const isDark = theme === 'dark'
  const bg = isDark ? '#191816' : '#F4F1EA'
  const cardBg = isDark ? '#2A2825' : '#FFFDF9'
  const cardBorder = isDark ? '#36332E' : '#E4DFD4'
  const fgPrimary = isDark ? '#EDEAE3' : '#22201E'
  const fgMuted = isDark ? '#B4AEA4' : '#5B564E'
  const dotFill = isDark ? 'rgba(180,174,164,0.14)' : 'rgba(91,86,78,0.16)'
  const badgeBg = isDark ? 'rgba(74,168,122,0.18)' : '#E5F1EB'
  const badgeFg = isDark ? '#7DD3A8' : '#266347'

  const w = layout.bounds.width
  const h = layout.bounds.height + 24

  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `<defs>`,
    `  <pattern id="mmDots" width="22" height="22" patternUnits="userSpaceOnUse">`,
    `    <circle cx="2" cy="2" r="1" fill="${dotFill}" />`,
    `  </pattern>`,
    `</defs>`,
    `<rect width="${w}" height="${h}" fill="${bg}" />`,
    `<rect width="${w}" height="${h}" fill="url(#mmDots)" />`,
  ]

  for (const edge of layout.edges) {
    const pal = BRANCH_PALETTE[edge.branchKind] ?? BRANCH_PALETTE.section
    const stroke = isDark ? pal.darkHex : pal.lightHex
    parts.push(
      `<path d="${edge.pathD}" fill="none" stroke="${stroke}" stroke-opacity="0.48" stroke-width="1.8" stroke-linecap="round" />`,
    )
  }

  for (const item of layout.nodes) {
    const pal = BRANCH_PALETTE[item.branchKind] ?? BRANCH_PALETTE.section
    const accent = isDark ? pal.darkHex : pal.lightHex
    const soft = isDark ? pal.darkBg : pal.lightBg
    const r = item.depth === 0 ? 12 : 10
    const titleLines = wrapLines(item.node.title, item.depth === 0 ? 31 : 29, 3)
    const summLines = item.node.summary ? wrapLines(item.node.summary, 35, 2) : []
    const pageNum = item.node.evidence?.pageNum ?? item.node.pageStart ?? null

    parts.push(`<g transform="translate(${item.x}, ${item.y})">`)
    parts.push(
      `  <rect x="0" y="0" width="${item.width}" height="${item.height}" rx="${r}" fill="${
        item.depth === 1 ? soft : cardBg
      }" stroke="${cardBorder}" stroke-width="1" />`,
    )
    parts.push(
      `  <rect x="0" y="0" width="${item.width}" height="${item.height}" rx="${r}" fill="${cardBg}" fill-opacity="${
        item.depth === 1 ? '0.78' : '1'
      }" stroke="${cardBorder}" stroke-width="1" />`,
    )
    parts.push(
      `  <rect x="0" y="6" width="3.5" height="${Math.max(12, item.height - 12)}" rx="2" fill="${accent}" />`,
    )

    let textY = 22
    const fontFamily =
      item.depth <= 1
        ? "'Source Serif 4', 'Noto Serif SC', Georgia, serif"
        : "'Inter', 'Noto Sans SC', 'Microsoft YaHei UI', sans-serif"
    const titleSize = item.depth === 0 ? 13.5 : 12.2
    titleLines.forEach((line) => {
      parts.push(
        `  <text x="14" y="${textY}" font-family="${fontFamily}" font-size="${titleSize}" font-weight="${
          item.depth <= 1 ? 600 : 500
        }" fill="${fgPrimary}">${escXml(line)}</text>`,
      )
      textY += 17
    })

    summLines.forEach((line) => {
      parts.push(
        `  <text x="14" y="${textY + 1}" font-family="'Inter', 'Noto Sans SC', sans-serif" font-size="10.8" fill="${fgMuted}">${escXml(
          line,
        )}</text>`,
      )
      textY += 15
    })

    if (pageNum) {
      const tag = lang === 'en' ? `P.${pageNum}` : `第 ${pageNum} 页`
      const tagW = Math.max(30, tag.length * 7 + 12)
      const tagY = item.height - 20
      parts.push(
        `  <rect x="14" y="${tagY}" width="${tagW}" height="14" rx="4" fill="${badgeBg}" />`,
      )
      parts.push(
        `  <text x="${14 + tagW / 2}" y="${tagY + 10.5}" text-anchor="middle" font-family="'JetBrains Mono', monospace" font-size="9.5" font-weight="600" fill="${badgeFg}">${tag}</text>`,
      )
    }

    parts.push(`</g>`)
  }

  parts.push(
    `<text x="${w - 18}" y="${h - 8}" text-anchor="end" font-family="'Inter', sans-serif" font-size="10" fill="${fgMuted}" opacity="0.65">PaperLens · Grounded Paper Mind Map</text>`,
  )
  parts.push(`</svg>`)
  return parts.join('\n')
}

export function downloadBlobFile(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function exportMindmapToSvg(
  tree: MindmapTree,
  layout: MindmapLayoutResult,
  theme: ThemeMode,
  filename: string,
  lang: 'zh-CN' | 'en' = 'en',
): void {
  const svg = buildMindmapSvgString(tree, layout, theme, lang)
  downloadBlobFile(filename, new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }))
}

export async function exportMindmapToPng(
  tree: MindmapTree,
  layout: MindmapLayoutResult,
  theme: ThemeMode,
  filename: string,
  lang: 'zh-CN' | 'en' = 'en',
): Promise<void> {
  const svg = buildMindmapSvgString(tree, layout, theme, lang)
  const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(svgBlob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('SVG rasterization failed'))
      el.src = url
    })
    const scale = Math.min(2, window.devicePixelRatio || 2)
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(img.width * scale)
    canvas.height = Math.ceil(img.height * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D unavailable')
    ctx.scale(scale, scale)
    ctx.drawImage(img, 0, 0)
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png')
    })
    downloadBlobFile(filename, pngBlob)
  } finally {
    URL.revokeObjectURL(url)
  }
}
