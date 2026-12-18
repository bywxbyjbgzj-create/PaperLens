// A manifest describes data. There is deliberately no script loader here.
export type ExtensionType =
  | 'term-pack'
  | 'plugin'
  | 'theme'
  | 'prompt-pack'
  | 'reading-template'
  | 'matrix-template'

export interface ExtensionManifest {
  id: string
  type: ExtensionType
  name: string
  version: string
  description: string
  categories?: string[]
  author?: string
  publisher?: { id?: string; name?: string }
  tags?: string[]
  compatibility?: { minAppVersion?: string }
  distribution?: { channel?: string; access: 'free' | 'private' | 'purchase' | 'subscription' }
  licensing?: { license?: string; licenseUrl?: string; attribution?: string; copyrightHolder?: string }
}

export interface ExtensionHandler<T extends ExtensionManifest, Preview, Result> {
  readonly type: T['type']
  preview(data: T): Promise<Preview>
  install(preview: Preview): Promise<Result>
}
