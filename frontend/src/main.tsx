import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

// Bundled offline high-craft fonts: Inter (UI), Source Serif 4 (Editorial), JetBrains Mono (Code/Formulas)
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/inter/700.css'
import '@fontsource/source-serif-4/400.css'
import '@fontsource/source-serif-4/500.css'
import '@fontsource/source-serif-4/600.css'
import '@fontsource/source-serif-4/700.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import 'katex/dist/katex.min.css'

import './index.css'
import {DataNotice, prepareDesktopPreferences} from './DataNotice'
import App from './App.tsx'
import { LanguageProvider } from './i18n'

void prepareDesktopPreferences().catch(console.warn).finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <LanguageProvider>
        <App />
        <DataNotice />
      </LanguageProvider>
    </StrictMode>,
  )
})
