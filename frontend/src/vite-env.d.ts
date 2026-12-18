/// <reference types="vite/client" />

export interface PaperLensDesktopBridge {
  isDesktop: boolean
  selectDirectory: (defaultPath?: string, title?: string) => Promise<string | null>
  openPath: (targetPath: string) => Promise<void>
  openLicenses: () => Promise<void>
  openDocs: () => Promise<void>
  getDesktopInfo: () => Promise<{
    version: string
    dataDir: string
    docsPath: string | null
    staticSource?: 'builtin' | 'override'
    overrideBuiltAt?: string | null
  }>
  resetFrontendOverride: () => Promise<{ ok: boolean; error?: string }>
  setNativeTheme: (theme: 'light' | 'dark') => void
}

declare global {
  interface Window {
    paperlensDesktop?: PaperLensDesktopBridge
  }
}
