# Local Doc Viewer

[English](README.en.md) | **简体中文**

[![Release](https://img.shields.io/github/v/release/star117464lzh-wq/local-doc-viewer?include_prereleases&color=blue)](https://github.com/star117464lzh-wq/local-doc-viewer/releases)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Platform](<https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20(experimental)-lightgrey>)]()

基于 Tauri 2 + Vue 3 + CodeMirror 6 + Rust 构建的本地文档桌面查看与编辑器，支持 Markdown 实时预览直编、HTML 源码编辑与预览、图片查看、全文搜索及多格式导出。

> 本项目基于开源项目 [Neilooo/md-reader](https://github.com/Neilooo/md-reader)（MIT 协议）进行二次开发。

📦 **[查看 Releases](https://github.com/star117464lzh-wq/local-doc-viewer/releases/latest)**

---

## 主要特性

### 实时预览与源码编辑

- **双态精简切换**：默认进入 Obsidian 风格的「实时预览」直编模式，按 `Ctrl+E` 可在实时预览与纯源码模式之间切换
- **所见即所得排版**：在实时预览中直接渲染标题（支持按标题节折叠）、Callout 提示框、`<details>` 折叠卡片、带语言标识与一键复制的代码块、内联本地图片及各类行内/块级元素；光标移入对应块或行内区间时自动展开源码
- **Markdown 渲染基础**（来自 md-reader）：支持 CommonMark + GitHub Flavored Markdown、YAML Front Matter 信息卡片、highlight.js 代码高亮、KaTeX 行内与块级公式（兼容 `$` / `$$` 与 `\(...\)` / `\[...\]`）、Mermaid 图表（按需加载）、任务列表、脚注、Emoji 与标题锚点
- **表格原地编辑**：GFM 表格支持在预览态直接点击单元格编辑，表格内同样支持浮动格式条、插入链接与智能粘贴链接
- **源码编辑与图片粘贴**（来自 md-reader）：基于 CodeMirror 6 的源码编辑、顶部格式化工具栏（可在设置中关闭）、格式化快捷键、`Ctrl+V` 粘贴图片自动保存到同目录 `images/`、查找/替换/跳行，以及未保存修改与外部文件变更保护
- **扩展编辑辅助**：
  - 划词浮动格式条与行首 `/` 斜杠快捷模板菜单
  - **智能粘贴**：粘贴来自 Excel、WPS、Word 或网页的表格及 TSV 文本时自动转为 GFM Markdown 表格；选中单行文字后粘贴网址、本机文件路径或本文锚点时自动生成 Markdown 链接
  - **可视化超链接弹窗**（`Ctrl+Shift+K`）：支持插入本文位置（标题或 `#text=` 指定文本片段）、本机文件（含目标文档标题/文本定位）与网页链接，编辑区 `Ctrl+点击` 即可跳转（本地打开对可执行程序、脚本与 NTFS 数据流路径做安全拦截）
  - 中文化的查找、替换、跳转行与折叠面板，附带当前/总数匹配计数
  - 自动保存开关（停止输入 1.5 秒或窗口失焦时静默保存并保留撤销记录）

### 多格式支持与内置图片灯箱

- **Markdown 文档**（来自 md-reader）：支持 `.md` / `.markdown` / `.mdx`（新增 `.txt` 兼容）
- **HTML 源码**：支持 `.html` / `.htm` 源码高亮编辑，并提供一键调用系统默认浏览器预览（有未保存修改时自动保存）
- **内置图片灯箱**：点击实时预览中的图片即可在灯箱中查看，支持以鼠标为中心的 10%–800% 滚轮缩放、左键拖拽平移、双击切换适应窗口与 1:1 原始尺寸、`←` / `→` 切换当前文档的上一张/下一张图片，以及一键用系统默认看图器打开

### 多标签页与导航

- **多标签页管理**（来自 md-reader）：同时打开多个文档，支持水平标签栏切换、中键关闭、重复打开自动聚焦、独立保留各标签草稿与滚动位置、标签右键菜单与「启动时恢复标签页」开关
- **文件树与大纲导航**（来自 md-reader）：左侧递归文件树、大纲（TOC）滚动同步高亮与分级展开/折叠、大纲左/右位置切换、三栏可拖拽分隔条、内部链接跳转与相对图片路径解析
- **全文搜索**（来自 md-reader）：`Ctrl+Shift+F` 跨文件全文搜索（Rust 后端扫描）
- **文件树扩展操作**：支持同时浏览 Markdown、HTML 与图片文件，新增文件名筛选、全部展开/收缩、定位当前文件，以及右键新建 Markdown、新建文件夹、重命名、移动到指定目录、创建副本、复制相对路径、复制为 Markdown 链接、移入系统回收站
- **快速打开**：`Ctrl+K` 按多词分词实时过滤当前文件夹文件（未打开文件夹时回退到最近文件）
- **底部状态栏**：可在设置中开关，显示相对路径（点击在文件树中定位）、字数统计、光标行列号（点击跳行）与缩放控制

### 导出与复制

- **多格式导出**（来自 md-reader）：
  - **PDF**：调用系统 Edge / Chrome headless，所见即所得且不依赖 LaTeX；内置 24 套预设模板与字体、颜色、间距密度、页面边距自定义，设置内提供实时预览
  - **PNG 长图**：将整篇文档渲染为单张长图（含公式、图表、代码块与表格），默认 2 倍缩放，超宽内容自动展开
  - **HTML**：自包含单文件，自动内嵌图片与样式
  - **DOCX**：通过 pandoc 导出，可配置 `.docx` 模板文件（`--reference-doc`）控制 Word 样式
  - **打印 / 系统 PDF**：调用系统打印对话框
- **离屏导出与富文本复制**：导出与打印统一走后台离屏渲染管线，无需手动切换视图模式；新增「复制为富文本」，带格式与表格可直接粘贴到 Word、微信或飞书

### 桌面集成与设置

- **主题与阅读设置**（来自 md-reader）：亮色 / 暗色 / 跟随系统主题、亮/暗主题分别自定义阅读区背景色、正文字号/编辑器字号/行高/页面宽度/正文字体/编辑器字体调节
- **快捷键自定义**（来自 md-reader）：支持全局与编辑器快捷键录制、冲突检测、单条停用/启用与重置
- **系统集成**（来自 md-reader）：文件变更监听与自动刷新、最近文件与滚动位置记忆、单实例运行、拖放文件打开、Windows 用户级文件关联注册（`.md` / `.markdown` / `.mdx`）、简体中文 / English 界面切换与检查更新

## 快捷键

| 键 | 动作 |
| --- | --- |
| `Ctrl+E` | 切换实时预览 / 源码模式 |
| `Ctrl+N` | 新建 Markdown 文件 |
| `Ctrl+O` | 打开文件 |
| `Ctrl+K` | 快速打开文件 |
| `Ctrl+S` | 保存当前文件 |
| `Ctrl+Shift+S` | 另存为 |
| `Ctrl+W` | 关闭当前标签 |
| `Ctrl+Tab` | 下一个标签 |
| `Ctrl+Shift+Tab` | 上一个标签 |
| `Ctrl+→` | 向右切换标签 |
| `Ctrl+←` | 向左切换标签 |
| `Ctrl+F` | 当前文档查找 |
| `Ctrl+H` | 替换 |
| `Ctrl+G` | 跳转行 |
| `Ctrl+Shift+F` | 跨文件全文搜索 |
| `Ctrl+B` | 加粗 |
| `Ctrl+I` | 斜体 |
| `Ctrl+U` | 下划线 |
| `Ctrl+L` | 高亮 |
| `` Ctrl+Shift+` `` | 行内代码 |
| `Ctrl+Shift+K` | 插入超链接 |
| `Ctrl+,` | 阅读设置 |
| `Ctrl+P` | 打印 / 系统 PDF |
| `Ctrl+=` / `Ctrl+-` | 放大 / 缩小字号 |
| `Ctrl+0` | 重置字号 |
| `Ctrl+滚轮` | 滚轮缩放字号 |
| `Esc` | 关闭查找 / 设置 / 弹窗 |

> 以上快捷键均可在「设置 → 查看快捷键」中自定义或停用（`Esc` 和 `Ctrl+滚轮` 除外）。

## 界面预览

![主界面](./screenshot/image-20260701093258687.png)

![暗色主题](./screenshot/image-20260701093345426.png)

![PDF 导出样式设置](./screenshot/pdf-export-settings-0.3.7.png)

## 安装与获取

### Windows

从 [Releases 页面](https://github.com/star117464lzh-wq/local-doc-viewer/releases/latest) 下载对应安装包或绿色版，也可在 GitHub Actions 中手动触发 `Build Windows` 工作流获取 `LocalDocViewer.exe` 便携版及 NSIS / MSI 安装包：

| 文件 | 说明 |
| --- | --- |
| `Local-Doc-Viewer-*-windows-x64-setup.msi` | 安装版：双击安装，支持注册 `.md` / `.markdown` / `.mdx` 文件关联 |
| `Local-Doc-Viewer-*-windows-x64-portable.exe` / `LocalDocViewer.exe` | 绿色便携版：解压即用，不写注册表 |
| `Local-Doc-Viewer-*-windows-x64-portable.zip` | 绿色版压缩包：解压后运行，避免浏览器拦截 exe 下载 |

> Windows 10 / 11 通常自带 WebView2 Runtime。旧版 Windows 10 如提示缺失，可从 [Microsoft 官网](https://developer.microsoft.com/microsoft-edge/webview2/) 安装 Evergreen Bootstrapper。

### macOS / Linux（实验版）

macOS 与 Linux 构建目前为实验性，由 GitHub Actions 自动构建且未做代码签名：

- macOS：`.dmg` 或 `.app.tar.gz`（首次打开右键 → 打开，或执行 `xattr -dr com.apple.quarantine "Local Doc Viewer.app"`）
- Linux：`.AppImage` / `.deb` / `.rpm`（AppImage 需先执行 `chmod +x`）

## 可选外部依赖

核心查看、实时预览、编辑、图片灯箱、全文搜索、HTML 与 PNG 导出无需安装外部工具；仅以下两项按需依赖：

| 功能 | 依赖 | Win10/11 默认 | 说明 |
| --- | --- | :-----------: | --- |
| **PDF 导出** | Microsoft Edge（Chromium）或 Chrome | ✅ 自带 Edge | 缺失时可在导出弹窗手动指定路径 |
| **DOCX 导出** | [pandoc](https://pandoc.org/) ≥ 2.x | ❌ | 仅导出 Word 时需要 |

安装 pandoc（可选）：

```powershell
winget install --id JohnMacFarlane.Pandoc -e
```

安装完成后重启 Local Doc Viewer 即可生效。

## 开发与构建

### 环境要求

| 工具 | 版本 | 安装 |
| --- | --- | --- |
| Node.js | ≥ 18 | https://nodejs.org/ |
| pnpm | ≥ 8 | `npm install -g pnpm` |
| Rust | ≥ 1.77 | https://rustup.rs/ |
| WebView2 Runtime | — | Win10/11 自带 |
| Visual Studio Build Tools | 2019+ | 勾选「Desktop development with C++」工作负载 |

### 常用命令

```bash
pnpm install
pnpm tauri dev
pnpm tauri build
pnpm lint
pnpm format
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

## 技术栈

- **桌面框架**：Tauri 2（Rust + WebView2）
- **前端**：Vue 3 + TypeScript + Vite
- **编辑与实时预览**：CodeMirror 6
- **Markdown 渲染**：markdown-it 及扩展插件
- **公式与图表**：KaTeX / Mermaid / highlight.js
- **导出**：Edge `--headless=new --print-to-pdf`（PDF）、modern-screenshot（PNG）、pandoc（DOCX）
- **后端能力**：notify + notify-debouncer-mini（文件监听）、walkdir（全文搜索）、trash（移入回收站）、tauri-plugin-single-instance（单实例）
- **国际化**：vue-i18n

## PDF 导出样式与原理

在「设置 → PDF 导出」中可独立配置 PDF 与打印样式（不影响阅读区显示）：

- 24 套预设模板（文档 / 开发 / 创意三组）
- 间距密度（紧凑 / 标准 / 宽松）、正文/标题/代码字体、字号与行高、各类文本与背景配色、A4 / Letter、纵向/横向与页边距
- 内置可编辑示例文本与浅色/深色对照实时预览

导出流程不依赖 LaTeX：前端离屏渲染包含 KaTeX 与 Mermaid 的完整 DOM 并内嵌图片与样式，Rust 后端写入临时 HTML 到系统临时目录，调用 Edge headless 打印生成 PDF 后拷贝到目标路径。

## 常见问题

### 启动提示缺失 WebView2

从 https://developer.microsoft.com/microsoft-edge/webview2/ 下载并安装 Evergreen Bootstrapper 即可。

### 导出 PDF 时找不到 Edge

应用会弹出文件选择器，可手动指定 `msedge.exe` 或 `chrome.exe`。

### 导出 DOCX 提示未检测到 pandoc

安装 pandoc 后重启 Local Doc Viewer 即可。

## 致谢与许可

- 本项目基于 [Neilooo/md-reader](https://github.com/Neilooo/md-reader) 进行二次开发，感谢原作者的开源贡献。
- 采用 [MIT License](LICENSE) 开源许可。
