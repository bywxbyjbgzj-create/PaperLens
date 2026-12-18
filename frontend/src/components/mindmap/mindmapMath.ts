// The compact renderer accepts inline delimiters. Keep the editor's source intact.
export function compactMath(text: string) {
  return text.replace(/`[^`\n]*`|(?<!\\)(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])/g,
    (raw, dollars, brackets) => raw.startsWith('`') ? raw : '\\(' + (dollars ?? brackets).trim() + '\\)')
}

export function compactSummary(title: string, summary: string) {
  const body = compactMath(summary)
  const formula = /^(?:\$([^$]+)\$|\\\(([\s\S]+?)\\\))$/.exec(compactMath(title.trim()))
  if (!formula) return body
  const expr = (formula[1] ?? formula[2]).trim()
  const leading = /^(?:\$([^$]+)\$|\\\(([\s\S]+?)\\\))/.exec(body.trimStart())
  return leading && (leading[1] ?? leading[2]).trim() === expr
    ? body.trimStart().slice(leading[0].length).trimStart() : body
}
