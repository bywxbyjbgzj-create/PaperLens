import { matchesShortcut } from '../utils/shortcut.ts'
import { isMacPlatform } from '../utils/platform.ts'
export type Bindings = Record<string, string[]>
type Scope = 'global' | 'reader' | 'library' | 'mindmap'
function action(scope: Scope, name: string, zh: string, en: string, ...defaults: string[]) {
  const id = scope + '.' + name
  return {
    id,
    scope,
    zh,
    en,
    defaults,
    commandId: id,
    customizable: scope === 'reader' || scope === 'global',
    allowBareKey: scope === 'reader',
  }
}
export const actions = [
  action('global', 'palette', '命令面板', 'Command palette', 'Ctrl+K'),
  action('global', 'help', '快捷键速查', 'Shortcut reference', 'Ctrl+/'),
  action('reader', 'prev', '上一页', 'Previous page', 'Left'),
  action('reader', 'next', '下一页', 'Next page', 'Right'),
  action('reader', 'zoomIn', '放大', 'Zoom in', 'PageUp', 'Ctrl+='),
  action('reader', 'zoomOut', '缩小', 'Zoom out', 'PageDown', 'Ctrl+-'),
  action('reader', 'fit', '适合宽度', 'Fit width', 'Ctrl+0'),
  action('reader', 'first', '首页', 'First page', 'Home'),
  action('reader', 'last', '末页', 'Last page', 'End'),
  action('reader', 'find', '文内查找', 'Find in paper', 'Ctrl+F', 'Meta+F'),
  action('reader', 'back', '返回', 'Go back', 'Alt+Left'),
  action('reader', 'snip', '截图识图', 'Snip', 'Alt+Q'),
  action('library', 'all', '全选', 'Select all', 'Ctrl+A', 'Meta+A'),
  action('library', 'rename', '重命名文件夹', 'Rename folder', 'F2'),
  action('library', 'delete', '删除', 'Delete', 'Delete'),
  action('library', 'open', '打开论文', 'Open paper', 'Enter'),
  action('mindmap', 'child', '添加子节点', 'Add child', 'Tab'),
  action('mindmap', 'peer', '添加同级节点', 'Add sibling', 'Enter'),
  action('mindmap', 'edit', '编辑节点', 'Edit node', 'F2'),
  action('mindmap', 'search', '搜索节点', 'Search nodes', '/'),
  action('mindmap', 'remove', '删除节点', 'Delete node', 'Delete', 'Backspace'),
]
export function preset(universal = false, isMac = isMacPlatform()): Bindings {
  const next = Object.fromEntries(actions.map((a) => [a.id, a.defaults]))
  if (isMac) {
    Object.assign(next, {
      'global.palette': ['Meta+K', 'Ctrl+K'],
      'global.help': ['Meta+/', 'Ctrl+/'],
      'reader.fit': ['Meta+0', 'Ctrl+0'],
      'reader.zoomIn': universal ? ['Meta+=', 'Ctrl+='] : ['PageUp', 'Meta+='],
      'reader.zoomOut': universal ? ['Meta+-', 'Ctrl+-'] : ['PageDown', 'Meta+-'],
      'reader.find': ['Meta+F', 'Ctrl+F'],
      'reader.back': ['Alt+Left', 'Meta+['],
      'library.all': ['Meta+A', 'Ctrl+A'],
      'library.delete': ['Delete', 'Meta+Backspace'],
    })
    if (universal)
      Object.assign(next, {
        'reader.prev': ['Left', 'PageUp'],
        'reader.next': ['Right', 'PageDown'],
      })
  } else if (universal) {
    Object.assign(next, {
      'reader.prev': ['Left', 'PageUp'],
      'reader.next': ['Right', 'PageDown'],
      'reader.zoomIn': ['Ctrl+='],
      'reader.zoomOut': ['Ctrl+-'],
    })
  }
  return next
}
export function conflict(map: Bindings, id: string, key: string) {
  const scope = id.split('.')[0]
  return actions.find(
    (a) =>
      a.id !== id &&
      (a.scope === scope || scope === 'global' || a.scope === 'global') &&
      map[a.id]?.includes(key),
  )
}
export let keys = preset()
export function applyKeys(next: Bindings) {
  keys = { ...preset(), ...next }
}
export function matchAction(e: KeyboardEvent, id: string) {
  return !e.isComposing && keys[id]?.some((k) => matchesShortcut(e, k))
}
