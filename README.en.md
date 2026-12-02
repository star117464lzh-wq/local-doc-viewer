# Local Doc Viewer

**English** | [简体中文](README.md)

[![Release](https://img.shields.io/github/v/release/star117464lzh-wq/local-doc-viewer?include_prereleases&color=blue)](https://github.com/star117464lzh-wq/local-doc-viewer/releases)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Platform](<https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20(experimental)-lightgrey>)]()

A lightweight desktop viewer and live-preview editor for Markdown, HTML, and local images, built with **Tauri 2 + Vue 3 + CodeMirror 6 + Rust**.

> Forked and extended from [Neilooo/md-reader](https://github.com/Neilooo/md-reader) (MIT License).

📦 **[Latest Releases](https://github.com/star117464lzh-wq/local-doc-viewer/releases/latest)**

---

## Features

### Live Preview & Source Editing

- **Unified workflow**: opens in Obsidian-style **Live Preview** editing by default, with a single toggle (`Ctrl+E`) to switch between Live Preview and raw Markdown source
- **In-place rich rendering**: renders headings (with heading section folding), Callouts, `<details>` blocks, syntax-highlighted code blocks (with language badge and one-click copy), inline local images, and rich inline/block formatting; reveals raw Markdown automatically when the cursor enters a block or inline span
- **Markdown rendering foundation** (from md-reader): CommonMark + GitHub Flavored Markdown, YAML Front Matter cards, highlight.js syntax highlighting, KaTeX inline and block math (`$` / `$$` and `\(...\)` / `\[...\]`), lazy-loaded Mermaid diagrams, task lists, footnotes, emoji, and heading anchors
- **Editable GFM tables**: click directly inside rendered table cells to edit in place, with floating format toolbar, link dialog, and smart link paste supported inside cells
- **Source editing & image paste** (from md-reader): CodeMirror 6 source editor, optional formatting toolbar, formatting shortcuts, `Ctrl+V` image paste into a sibling `images/` folder, find/replace/go-to-line, and unsaved-change / external-modification protection
- **Additional writing helpers**:
  - Floating selection format bar and `/` slash command menu at line start
  - **Smart paste**: converts HTML tables from Excel / WPS / Word / web pages and TSV text into GFM Markdown tables; pasting a URL, local path, or heading anchor over selected text wraps it as a Markdown link
  - **Visual Link Dialog** (`Ctrl+Shift+K`): insert links to headings or `#text=` fragments in the current document, local files (with optional heading/text target), or web URLs; `Ctrl+Click` to jump (local opener blocks executables, scripts, bundles, and NTFS ADS streams)
  - Localized search, replace, go-to-line, and fold panels with live match counter
  - Optional auto-save (1.5s idle or window blur, preserving undo history)

### Multi-format Viewing & Built-in Image Lightbox

- **Markdown** (from md-reader): `.md`, `.markdown`, `.mdx` (plus `.txt`)
- **HTML**: `.html` / `.htm` source editing with syntax highlighting and one-click preview in the default system browser (auto-saves pending changes first)
- **Built-in Image Lightbox**: click any image in Live Preview to zoom (10%–800%, anchored at cursor), drag to pan, double-click to toggle fit-to-window vs. 1:1 actual size, browse previous/next images in the document (`←` / `→`), or open in the system image viewer

### Tabs, File Tree & Navigation

- **Multi-tab management** (from md-reader): horizontal tab bar with middle-click close, deduplicated file focus, per-tab drafts and scroll position restore, tab context menu, and optional session restore on startup
- **File tree & outline navigation** (from md-reader): recursive folder tree, Outline (TOC) with scroll sync, hierarchical expand/collapse, configurable left/right placement, resizable three-column layout, internal links, and relative image resolution
- **Full-text search** (from md-reader): cross-file search (`Ctrl+Shift+F`, Rust backend)
- **Extended file tree actions**: browse Markdown, HTML, and image files together; adds filename filtering, expand/collapse all, locate current file, and context actions (new Markdown file, new folder, rename, move, duplicate, copy relative path, copy Markdown link, move to system recycle bin)
- **Quick Open**: `Ctrl+K` with multi-term filtering across workspace files (falls back to recent files when no folder is open)
- **Bottom status bar**: optional bar showing relative path (click to locate in tree), word count, cursor line/column (click to go to line), and zoom controls

### Export & Copy

- **Multi-format export** (from md-reader):
  - **PDF**: Edge / Chrome headless, WYSIWYG without LaTeX; 24 preset templates plus custom fonts, colors, spacing density, page size/margins, and live preview
  - **PNG long image**: renders the full document (including math, diagrams, code blocks, and wide tables) at 2x scale by default
  - **HTML**: self-contained single file with embedded images and CSS
  - **DOCX**: powered by pandoc with optional `--reference-doc` Word template
  - **Print / System PDF**: native print dialog
- **Offscreen export & rich-text copy**: export and print run through an offscreen rendering pipeline without leaving Live Preview; adds **Copy as Rich Text** preserving formatting and tables for Word, WeChat, or Lark/Feishu

### Desktop Integration

- **Themes & reading settings** (from md-reader): light / dark / follow-system themes, per-theme custom reader background colors, configurable reading & editor fonts, sizes, line height, and page width
- **Customizable shortcuts** (from md-reader): key combo recording, conflict detection, per-item disable/enable, and reset
- **System integration** (from md-reader): file watching with auto refresh, recent files and scroll restore, single-instance window reuse, drag-and-drop open, per-user Windows file association registration (`.md` / `.markdown` / `.mdx`), Chinese / English UI, and update checker

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+E` | Toggle Live Preview / Source mode |
| `Ctrl+N` | New Markdown file |
| `Ctrl+O` | Open file |
| `Ctrl+K` | Quick Open file |
| `Ctrl+S` | Save current file |
| `Ctrl+Shift+S` | Save as |
| `Ctrl+W` | Close current tab |
| `Ctrl+Tab` | Next tab |
| `Ctrl+Shift+Tab` | Previous tab |
| `Ctrl+→` | Next tab (right) |
| `Ctrl+←` | Previous tab (left) |
| `Ctrl+F` | Find in current document |
| `Ctrl+H` | Replace |
| `Ctrl+G` | Go to line |
| `Ctrl+Shift+F` | Full-text search |
| `Ctrl+B` | Bold |
| `Ctrl+I` | Italic |
| `Ctrl+U` | Underline |
| `Ctrl+L` | Highlight |
| `` Ctrl+Shift+` `` | Inline code |
| `Ctrl+Shift+K` | Insert hyperlink |
| `Ctrl+,` | Reading settings |
| `Ctrl+P` | Print / System PDF |
| `Ctrl+=` / `Ctrl+-` | Increase / decrease font size |
| `Ctrl+0` | Reset font size |
| `Ctrl+Scroll` | Zoom font size |
| `Esc` | Close find / settings / dialogs |

> All shortcuts except `Esc` and `Ctrl+Scroll` can be customized or disabled in **Settings → View shortcuts**.

## Screenshots

![Main view](./screenshot/image-20260701093258687.png)

![Dark theme](./screenshot/image-20260701093345426.png)

![PDF export styling settings](./screenshot/pdf-export-settings-0.3.7.png)

## Installation

### Windows

Download from the [Releases page](https://github.com/star117464lzh-wq/local-doc-viewer/releases/latest), or run the manual `Build Windows` workflow in GitHub Actions to obtain `LocalDocViewer.exe` and NSIS/MSI installers:

| File | Description |
| --- | --- |
| `Local-Doc-Viewer-*-windows-x64-setup.msi` | Installer with `.md` / `.markdown` / `.mdx` file association support |
| `Local-Doc-Viewer-*-windows-x64-portable.exe` / `LocalDocViewer.exe` | Portable executable, no registry changes |
| `Local-Doc-Viewer-*-windows-x64-portable.zip` | Portable zip archive to avoid browser exe warnings |

> Windows 10 / 11 generally includes WebView2 Runtime. Older Windows 10 builds may need the [Microsoft WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/).

### macOS / Linux (experimental)

macOS and Linux builds are experimental, produced via GitHub Actions, and unsigned:

- macOS: `.dmg` or `.app.tar.gz` (right-click → Open on first launch, or run `xattr -dr com.apple.quarantine "Local Doc Viewer.app"`)
- Linux: `.AppImage` / `.deb` / `.rpm` (`chmod +x` the AppImage first)

## Optional External Dependencies

Core viewing, live preview, editing, image lightbox, search, HTML export, and PNG export require no external tools. Optional features use:

| Feature | Dependency | Included on Win10/11 | Notes |
| --- | --- | :------------------: | --- |
| **PDF export** | Microsoft Edge (Chromium) or Chrome | ✅ Edge included | Manual path picker if not auto-detected |
| **DOCX export** | [pandoc](https://pandoc.org/) ≥ 2.x | ❌ | Only needed for Word export |

Install pandoc (optional):

```powershell
winget install --id JohnMacFarlane.Pandoc -e
```

Restart Local Doc Viewer after installing pandoc.

## Development

### Requirements

| Tool | Version | Install |
| --- | --- | --- |
| Node.js | ≥ 18 | https://nodejs.org/ |
| pnpm | ≥ 8 | `npm install -g pnpm` |
| Rust | ≥ 1.77 | https://rustup.rs/ |
| WebView2 Runtime | — | Included on Windows 10/11 |
| Visual Studio Build Tools | 2019+ | `Desktop development with C++` workload |

### Commands

```bash
pnpm install
pnpm tauri dev
pnpm tauri build
pnpm lint
pnpm format
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

## Tech Stack

- **Desktop**: Tauri 2 (Rust + WebView2)
- **Frontend**: Vue 3 + TypeScript + Vite
- **Editor & Live Preview**: CodeMirror 6
- **Markdown**: markdown-it plugins
- **Math & Diagrams**: KaTeX / Mermaid / highlight.js
- **Export**: Edge `--headless=new --print-to-pdf` (PDF), modern-screenshot (PNG), pandoc (DOCX)
- **Backend**: notify + notify-debouncer-mini (watcher), walkdir (search), trash (recycle bin), tauri-plugin-single-instance
- **i18n**: vue-i18n

## PDF Export Styling

Configure PDF and print appearance independently in **Settings → PDF export**:

- 24 preset templates grouped under Document, Developer, and Creative
- Spacing density (compact / standard / loose), body/heading/code fonts, sizes, line height, colors, A4 / Letter, portrait/landscape, and margins
- Live editable preview with optional light/dark comparison

PDF export does not use LaTeX: the frontend renders KaTeX and Mermaid offscreen with inlined images and styles, Rust writes a temporary HTML file, and Edge headless prints the final PDF.

## FAQ

### WebView2 is missing

Install the Evergreen Bootstrapper from https://developer.microsoft.com/microsoft-edge/webview2/.

### PDF export cannot find Edge

Choose `msedge.exe` or `chrome.exe` when prompted.

### DOCX export says pandoc is missing

Install pandoc and restart Local Doc Viewer.

## Credits & License

- Built upon [Neilooo/md-reader](https://github.com/Neilooo/md-reader). Thanks to the original author.
- Released under the [MIT License](LICENSE).
