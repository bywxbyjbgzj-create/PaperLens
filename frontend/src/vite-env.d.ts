/// <reference types="vite/client" />

export interface PaperLensDesktopBridge {
  isDesktop: boolean
  development?: boolean
  platform?: string
  previous: () => Promise<string | null>
  openPrevious: () => Promise<{ ok: boolean; error?: string } | string | void>
  setDataDir: (payload: { target: string; mode: 'migrate' | 'switch' }) => Promise<void>
  selectFile: () => Promise<string | null>
  relaunch: () => Promise<void>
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
    platform?: string
  }>
  resetFrontendOverride: () => Promise<{ ok: boolean; error?: string }>
  setNativeTheme: (theme: 'light' | 'dark') => void
}

declare global {
  interface Window {
    paperlensDesktop?: PaperLensDesktopBridge
  }
}
