import mathExtra from './trial/pl-math-extra.json'
import biologyExtra from './trial/pl-biology-extra.json'
import materialsExtra from './trial/pl-materials-extra.json'
import aiExtra from './trial/pl-ai-extra.json'
import visionExtra from './trial/pl-vision-extra.json'
import nlpExtra from './trial/pl-nlp-extra.json'
import chemistryExtra from './trial/pl-chemistry-extra.json'
import mechanicalExtra from './trial/pl-mechanical-extra.json'
import energyExtra from './trial/pl-energy-extra.json'
import physicsExtra from './trial/pl-physics-extra.json'
import electronicsExtra from './trial/pl-electronics-extra.json'
import type { CatalogPackItem, TermPack, PackRequest } from '../../types'
import ai from './trial/pl-ai-basic.json'
import physics from './trial/pl-physics-basic.json'
import electronics from './trial/pl-electronics-basic.json'

import {compareVersions} from './version'
export {compareVersions}
// Offline trial packs use the standard local preview path, without signed-source privileges.
const trials = [
  materialsExtra, biologyExtra, mathExtra, aiExtra, visionExtra, nlpExtra, chemistryExtra, mechanicalExtra, energyExtra, physicsExtra, electronicsExtra,
  { ...ai, nameEn: 'Machine Learning Basics', author: 'PaperLens · AIO',
    description: 'AIO 机器学习与神经网络术语。中文译名及简释由 AI 起草，待审核。' },
  { ...physics, nameEn: 'Basic Physical Quantities', author: 'PaperLens · QUDT',
    description: 'QUDT 双语物理量，涵盖运动、热力学与波动。AI 简释待审核。' },
  { ...electronics, nameEn: 'Electromagnetism and AC Circuits', author: 'PaperLens · QUDT',
    description: 'QUDT 电磁与交流电路双语术语。AI 简释待审核。' },
]

export function trialItems(installed: TermPack[], officialConfigured: boolean): CatalogPackItem[] {
  return trials.filter(p => !officialConfigured || p.id.endsWith('-extra')).map(p => {
    const local = installed.find(i => i.id === p.id)
    return {
      id: p.id, version: p.version, name: p.name, nameEn: 'nameEn' in p ? p.nameEn : undefined, author: p.author,
      domain: p.domain, category: p.categories[0], categories: p.categories,
      license: p.licensing.license, languages: p.languages, description: p.description,
      tags: p.terms.flatMap(t => [t.termEn, t.termZh, ...t.aliases]),
      sourceType: 'trial', termCount: p.terms.length, installed: Boolean(local),
      updateAvailable: Boolean(local && local.sourceType === 'local_file' && compareVersions(local.version, p.version) < 0),
      enabled: local?.enabled ?? false, installedVersion: local?.version,
    }
  })
}

export function previewRequestFor(item: CatalogPackItem): PackRequest {
  if (item.sourceType === 'trial') {
    const packData = trials.find(p => p.id === item.id)
    if (!packData) throw new Error('Unknown trial pack')
    return { packData }
  }
  return item.sourceType === 'builtin' ? { builtinPackId: item.id }
    : { remoteUrl: item.downloadUrl, registryId: item.registryId }
}
