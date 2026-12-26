# PaperLens

**Local-First Academic Paper Reader, Grounded Terminology Workbench & Safe Zotero Companion.**  
**本地优先（Local-First）科研论文精读、严谨术语悬停知识库与 Zotero 无损混合联动工作台。**

**2.0.0** · 每日数据库备份、恢复与撤销、迁移资料库、按路由查看用量与费用。Ctrl+K 找命令和论文，Ctrl+/ 查看键位。

![Version](https://img.shields.io/badge/version-v2.0.0-c46a4a) ![License](https://img.shields.io/badge/license-AGPL--3.0--only-4f7a65) ![Platform](https://img.shields.io/badge/platform-Windows%20(NSIS)%20%7C%20macOS%20(DMG%20arm64%2Fx64)-5b6e82)

[下载 Windows x64 安装包及对应源码](https://github.com/bywxbyjbgzj-create/PaperLens/releases/latest) · [使用说明](docs/使用说明书.md) · [更新日志](docs/CHANGELOG.md)

在「术语库 → 术语包市场」点击「刷新目录」获取 [GitHub 术语包](https://github.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public)。点击详情会下载并验证文件，确认后安装。三个试用包的 AI 简释待审核，数据许可见各包署名。

- **Frontend**: React 19 + TypeScript + Vite + Tailwind CSS + PDF.js (`legacy`) + KaTeX + Bilingual UI (`简体中文` / `English`)
- **Backend**: Python 3.14 + FastAPI + Uvicorn + PyMuPDF + SQLite (WAL / FTS5) + OpenAI SDK
- **Desktop**: Electron + PyInstaller + NSIS Installer (Windows) / DMG (`arm64` & `x64`, macOS)

---

## Key Highlights / 核心亮点

- **Backup/Restore, Data Migration, LLM Cost Tracking, Custom Shortcuts & Command Palette (v2.0.0) / 数据可恢复、目录可搬迁、费用可见、快捷键自定义与命令面板**
  - **Backup, Restore & Auto-Backup**: v2 backup manifest with SHA-256 & SQLite `quick_check` verification, preview-before-restore with one-click undo, DPAPI re-auth detection across accounts, UI preference mirroring, and default daily automatic database backups (7 retained).
  - **Safe Data Directory Migration**: Relocate your library to a new folder (online SQLite backup, integrity check, automatic managed-path rebasing, old folder preserved intact) or switch to an existing library directory.
  - **Per-Route LLM Usage & Cost**: Unified usage tracking across all 7 task routes with OpenAI/DeepSeek prefix cache hit rate, multi-currency (`CNY`/`USD`) user-configured pricing, 30-day trend, top papers by cost, and 365-day retention.
  - **Customizable Shortcuts & Command Palette (`Ctrl+K`)**: Unified shortcut registry (`Classic` & `Universal Reader` presets, conflict detection, `Ctrl+/` cheat sheet) preserving all legacy defaults; global `Ctrl+K` palette for searching commands, jumping to papers, and `:page` navigation; plus a revamped 12-chapter task-oriented user manual.

- **Large-Scale Bilingual Basic Term Packs & Indexed Search (v1.9.8) / 大规模双语基础词条与本地索引检索**
  - Supports `entryLevel: basic` bilingual term entries with explicit provenance, dual-view signed catalog extension (`market198`), lightweight recommendation index sync without downloading full packs, SQLite `term_search_keys` + FTS5 cursor-paginated search (`/api/terms/search`), summary-mode bootstrap, pure-Python Aho-Corasick matching with legacy regex fallback, per-paper glossary & learning states, and related terms in the mind map drawer.

- **Grounded Single-Paper Mind Map (v1.7.0) / 单篇论文可溯源思维导图**
  - Dedicated 7th LLM task route (`mindmap`) plus 3 instant **zero-AI skeletons** (`Logic`, `TOC`, `Notes`), section-aware long-paper chunking preserving Conclusions, SSE streaming + single-node **Expand**, PyMuPDF quote verification & vertical `ny` locator, and editorial Light/Dark canvas + outline views.
  - Supports lightweight pruning (rename, `Tab`/`Enter`/`Delete`, cycle-safe drag-reparent, 30-step undo/redo, reading state markers, KaTeX tuple formulas), bidirectional PDF `[P.x]` navigation & page follow, one-click note attachment, `userLocked` merge protection with 10-snapshot rollback, unified `...` secondary menu, and 6 exports (`.md`, `.mm`, `.opml`, `.json`, `.svg`, `.png`).

- **Reading and translation (v1.6.3) / 精读与翻译**
  - 划选正文后，翻译、解释、追问、三色高亮和批注排成一行。译文卡在工具条下方展开，两侧对齐。关闭选区后仍可按原有设置查看术语释义。
  - Selection actions share one row. The translation card opens directly below the toolbar at the same width. In narrow windows, hover over an icon to see its action.
  - Select text in the PDF or click a highlight. Choose another color to repaint only the selected words or the same color to erase them. Written comments keep their position. The text layer fits PDF glyph widths and excludes detected line numbers.
  - The translation card can complete a partial selection to the nearest sentence boundaries. Turn this off in Appearance to translate the selection alone. For a sentence split across columns, choose **Continue** to include its ending. Follow up in the card and choose **Save to notes** to keep the translation and conversation. Successful translations are cached locally. Clearing the cache preserves saved notes.
  - The sidebar has **Guide**, **Notes** and **Formulas/Figures** tabs. Entries start collapsed. Search results open the matching entry. Math in comments, translations, formula explanations and symbol definitions renders with KaTeX.
- **Anti-Hallucination & Authoritative-First / 严谨克制、防 AI 幻觉**
  - **3-Tier Terminology Engine (`L1 → L2 → L3`)**: Resolves terms from your local SQLite glossary & curated domain packs (AI, Math, Biology) → Wikipedia / Wikidata / EBI OLS → in-paper `Full Name (ABBR)` definitions before optional AI drafts (`AI Draft · Unverified`).
  - **Grounded Literature Comparison Matrix**: Domain templates + custom columns, deterministic zero-AI offline rule fill + AI streaming extraction with verbatim quote substring verification & automatic page snapping (`[P.x]` click jumps straight back to that exact page in Reader), manual revision protection, `.md` & UTF-8 BOM `.csv` export.
  - **Zero-AI In-Place Helpers**: High-DPI cross-reference hover crops (`Fig. / Table / Eq. / [N]`) with `Alt+←` jump-back, plus a folded zero-AI mathematical notation tracker extracted directly from author definitions.
- **Calm, Distraction-Free Reading / 低干扰精读交互**
  - Subtle dashed term underlines toggleable to clean **invisible mode** (hover still works), `Auto / Alt / Click` trigger modes, `50%–300%` zoom with Fit Width & `Ctrl+Wheel`, scroll-anchored continuous zoom without white flash, scrollable text-selectable split-pane view with auto sidebar coordination, `Alt+Q` box-snip formula/chart vision with KaTeX rendering pinned to sidebar, TOC outline, `Ctrl+F` full-text search, and read-only 3-color highlights with annotated PDF copy export.
- **Safe Read-Only Zotero Bridge / Zotero 无损联动**
  - Queries a temporary snapshot copy of `zotero.sqlite` (**never locks Zotero**, never modifies or deletes original PDFs on disk), preserves many-to-many folder assignments with local lock protection, and pushes child notes only on explicit manual click.
- **Per-Task Cloud + Local Hybrid Routing (v1.7.0) / 7 环节混合模型路由**
  - Independently route Summary/Matrix, L3 Term Completion, Selection Translation, Deep Explain, Vision Formula, Smart Classification, and **Mind Map** across cloud OpenAI-compatible APIs (prefix-cache friendly) and local engines including **Ollama** (`/api/tags`) and native **`llama.cpp` / vLLM OpenAI-compatible** endpoints (`/v1/models` probing, inline model chip management, automatic loopback proxy bypass, and local VRAM chunking protection).
- **API Key Protection & Local-First Privacy (v1.4.1) / 密钥加密与本地安全**
  - Cloud LLM & Zotero API keys are encrypted at rest via **Windows DPAPI** (`dpapi:v1:`) on Windows or **macOS Keychain + AES-256-GCM** (`keychain:v1:`) on macOS, **never returned in plaintext** over HTTP (`hasApiKey` / `apiKeyMasked` only), Zotero Web API authenticates via `GET /keys/current` header (never in URL), error/log outputs are secret-redacted, and one-click `.zip` backups support optional key stripping (`?stripKeys=true`). See [SECURITY.md](./SECURITY.md).

---

## Project Structure / 目录结构

```text
PaperLens/
├── backend/              # FastAPI local server, PyMuPDF parser, DPAPI secret store, Zotero bridge
├── frontend/             # React 19 + PDF.js + KaTeX + zh-CN/en i18n UI
├── desktop/              # Electron main process, preload bridge, SHA-256 frontend_override resolver
├── build_desktop.ps1     # Windows one-click build: frontend + PyInstaller + NSIS installer
├── build_desktop.sh      # macOS one-click build: frontend + PyInstaller + DMG (arm64/x64)
├── update_frontend.ps1   # Windows 2–3s local frontend hot-override with SHA-256 + apiVersion check
├── update_frontend.sh    # macOS/Linux 2–3s local frontend hot-override with SHA-256 + apiVersion check
├── start.ps1             # Windows local dev launcher (FastAPI :8000 + Vite :5173)
├── start.sh              # macOS/Linux local dev launcher (FastAPI :8000 + Vite :5173)
├── docs/                 # User manual and changelog
├── SECURITY.md           # Local-first & API key encryption architecture
├── NOTICE                # Copyright (Topology), Trademark & Commercial License
├── THIRD-PARTY-NOTICES.md # Third-party open-source attributions
└── LICENSE               # GNU AGPL-3.0 License
```

---

## Development & Quick Start / 开发调试

### Prerequisites
- Node.js 20+
- Python 3.12+ (recommended: `backend\.venv`)

```powershell
# 1. Install backend dependencies
python -m venv backend\.venv
.\backend\.venv\Scripts\pip.exe install -r backend\requirements.txt

# 2. Install frontend dependencies
Set-Location frontend
npm install

# 3. Run backend (:8000) & frontend (:5173)
Set-Location ..
.\start.ps1
```

### Fast Local Frontend Override (API v2.0.0)
When modifying only `frontend/` against a matching `2.0.0` backend:
```powershell
.\update_frontend.ps1
```

### Build Windows Installer (NSIS)
```powershell
.\build_desktop.ps1
```
The Windows x64 installer is written to `release\PaperLens-Setup-2.0.0.exe`. Close the previous version before upgrading.

### macOS Quick Start & Build (`arm64` / `x64` DMG)
```bash
# Dev mode (FastAPI :8000 + Vite :5173)
./start.sh

# Fast local frontend hot-override (API v2.0.0)
./update_frontend.sh

# Full macOS DMG build (auto-detects host arch; pass --arch arm64 or --arch x64 to override)
./build_desktop.sh --arch arm64
```
The macOS installer is written to `release/PaperLens-2.0.0-mac-<arch>.dmg` together with `release/PaperLens-Source-2.0.0.zip` and `release/SHA256SUMS-2.0.0-mac-<arch>.txt`.

> **Unsigned / Ad-hoc macOS builds**: If you install a locally built or unsigned DMG without Apple Developer notarization, macOS Gatekeeper may block the first launch. Either allow it in **System Settings → Privacy & Security → Open Anyway**, or run:
> ```bash
> xattr -cr /Applications/PaperLens.app
> ```
> To enable code signing and notarization during `./build_desktop.sh` or `.github/workflows/release-mac.yml`, set `CSC_LINK`, `CSC_KEY_PASSWORD` (or `APPLE_IDENTITY`), `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`.

See [SOURCE.md](SOURCE.md) for prerequisites, pinned dependencies, source archives and release checks.

More details in [使用说明书.md](./docs/使用说明书.md), [CHANGELOG.md](./docs/CHANGELOG.md), and [SECURITY.md](./SECURITY.md).

---

## License & Commercial Licensing / 开源协议与商业授权

Copyright © 2026 Topology and respective contributors.

- **社区版**　项目代码采用 [AGPL-3.0-only](LICENSE)。允许企业使用、收费分发及服务。分发及修改版网络交互的源码义务见 [NOTICE](NOTICE)。旧版已授予的权利保持有效。
- **商业授权**　希望闭源嵌入、OEM 分发或洽谈其他条款，请阅读 [商业授权说明](COMMERCIAL.md) 并联系 [Topology](mailto:bywxbyjb13224@gmail.com)。不包含第三方许可豁免。
- **源码和署名**　[源码获取与构建](SOURCE.md) · [第三方组件与术语数据](THIRD-PARTY-NOTICES.md) · [品牌政策](TRADEMARK.md) · [参与贡献](CONTRIBUTING.md) · [CLA](CLA.md)

Commercial use is allowed under AGPL-3.0-only. Alternative terms for rights controlled by Topology are available by separate agreement. Contact [bywxbyjb13224@gmail.com](mailto:bywxbyjb13224@gmail.com). No warranty to the extent permitted by law.
