/**
 * CodeMirror 6 实时预览（Obsidian Live Preview 风格）扩展：
 * - 非光标区域渲染为阅读排版：标题、加粗/斜体/删除线/高亮/下划线/上下标/脚注角标、
 *   行内与块级 LaTeX 公式（懒加载 KaTeX）、Mermaid 图表（懒加载 + 主题同步）、
 *   Callout 提示框、折叠卡片 <details>、语法高亮代码块（带语言标识与一键复制）、
 *   链接隐藏 URL（Ctrl+点击跳转）、内联本地图片预览、可勾选任务框、无序列表圆点、
 *   引用竖线、分割线、GFM 表格（含表内公式与图片）、YAML Front Matter 卡片；
 * - 光标进入对应块或行内区间时，自动展开原始 Markdown 源码供直接编辑；
 * - 多行块级替换走 StateField（同时共享 spans 给行内 ViewPlugin，避免重复全树遍历）。
 */

import {
  EditorSelection,
  Prec,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  foldEffect,
  foldService,
  foldedRanges,
  syntaxTree,
  unfoldEffect,
} from "@codemirror/language";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  renderKatexToHtml,
  renderMarkdown,
  renderMarkdownInline,
  renderMath,
  renderMermaidToSvg,
} from "./useMarkdown";
import { highlightCode } from "./highlightCore";
import {
  resolveAssetSrc,
  resolveLocalAssetPath,
  resolveLocalLinkTarget,
  type ResolvedLocalLink,
} from "./useLinkRewriter";
import { buildSmartLinkPaste } from "./smartPaste";

type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"];

export interface ImagePreviewItem {
  src: string;
  rawSrc: string;
  alt: string;
  localPath: string;
  from: number;
}

export interface ImagePreviewPayload {
  items: ImagePreviewItem[];
  index: number;
}

export interface LivePreviewOptions {
  /** 获取当前文档绝对路径（用于解析相对图片与相对链接）。 */
  getCurrentFile: () => string;
  /** 获取当前工作区根目录（用于表格单元格内选字贴链接计算相对路径）。 */
  getRootDir?: () => string;
  /** 获取当前生效主题（用于 Mermaid 亮/暗配色缓存隔离）。 */
  getTheme?: () => "light" | "dark";
  /** Ctrl+点击文档内本地/本文/指定文本超链接时的统一跳转回调。 */
  onLocalLink?: (target: ResolvedLocalLink) => void;
  /** 可视化表格单元格内命中格式化/插入链接快捷键时的转发回调（返回 true 表示已处理）。 */
  onTableShortcut?: (e: KeyboardEvent) => boolean;
  /** 点击文档内图片时打开内置图片灯箱的回调。 */
  onPreviewImage?: (payload: ImagePreviewPayload) => void;
}

interface Span {
  from: number;
  to: number;
}

interface BlockDescriptor {
  from: number;
  to: number;
  alwaysReplace: boolean;
  isAtomicTable: boolean;
  widget: WidgetType;
}

interface BlockFieldValue {
  descriptors: BlockDescriptor[];
  collapsedMask: boolean[];
  spans: Span[];
  decorations: DecorationSet;
  atomicTables: DecorationSet;
}

// 轻量渲染缓存（上限 200 条），避免在文档别处打字时公式/图表反复异步闪动
const MAX_CACHE_SIZE = 200;
const mathHtmlCache = new Map<string, string>();
const mermaidSvgCache = new Map<string, string>();

function setBoundedCache(map: Map<string, string>, key: string, val: string) {
  if (map.size >= MAX_CACHE_SIZE) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, val);
}

/** 任一选区/光标是否与 [from, to] 有交集。 */
function selectionTouches(
  selection: EditorSelection,
  from: number,
  to: number
): boolean {
  for (const r of selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

/** 在按 from 升序且互不重叠的区间数组中二分判断是否存在交集。 */
function spansOverlapSorted(spans: Span[], from: number, to: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid];
    if (s.to <= from) {
      lo = mid + 1;
    } else if (s.from >= to) {
      hi = mid - 1;
    } else {
      return true;
    }
  }
  return false;
}

function spansOverlap(spans: Span[], from: number, to: number): boolean {
  for (const s of spans) {
    if (from < s.to && to > s.from) return true;
  }
  return false;
}

function isInsideSpans(spans: Span[], from: number, to: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid];
    if (s.to < to) {
      if (from >= s.from && to <= s.to) return true;
      lo = mid + 1;
    } else if (s.from > from) {
      hi = mid - 1;
    } else {
      return from >= s.from && to <= s.to;
    }
  }
  return false;
}

const MAX_FRONTMATTER_LINES = 200;

/** 检测文档开头是否存在标准 YAML Front Matter（第 1 行为 --- 到闭合 ---，限制扫描前 200 行）。 */
function findFrontMatterRange(state: EditorState): Span | null {
  if (state.doc.lines < 3) return null;
  const first = state.doc.line(1);
  if (first.text.replace(/^\ufeff/, "") !== "---") return null;
  const maxLine = Math.min(state.doc.lines, MAX_FRONTMATTER_LINES);
  for (let n = 2; n <= maxLine; n++) {
    const line = state.doc.line(n);
    if (line.text === "---") {
      return { from: 0, to: line.to };
    }
  }
  return null;
}

/** 通用复制到剪贴板（用于代码块一键复制）。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    return true;
  } catch {
    return false;
  }
}

const ATX_HEADING_LINE_RE = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * 计算 ATX 标题行的章节折叠范围（从标题行尾到下一个同级/更高级标题前，或文档末尾最后非空行）。
 * 自动跳过围栏代码块内的 "#" 注释行、避开行首单行三反引号代码与 <details> 闭合边界；无正文的空章节返回 null。
 */
export function computeHeadingFoldRange(
  state: EditorState,
  lineNumber: number
): { from: number; to: number } | null {
  if (lineNumber < 1 || lineNumber > state.doc.lines) return null;
  const startLine = state.doc.line(lineNumber);
  const fm = findFrontMatterRange(state);
  if (fm && startLine.from < fm.to) return null;

  const headingMatch = ATX_HEADING_LINE_RE.exec(startLine.text);
  if (!headingMatch) return null;
  const level = headingMatch[1].length;

  let fenceChar = "";
  let fenceLen = 0;
  let detailsDepth = 0;
  let stopLine = state.doc.lines;
  let stoppedByBoundary = false;
  let lastNonBlankLine = -1;

  for (let ln = lineNumber + 1; ln <= state.doc.lines; ln++) {
    const text = state.doc.line(ln).text;
    if (fenceChar) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(text)) {
        fenceChar = "";
        fenceLen = 0;
      }
      if (text.trim()) lastNonBlankLine = ln;
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(text);
    // CommonMark 中反引号围栏的 info string 不能再含反引号（如 ```code``` 属于行内代码而非代码块开围栏）
    if (fenceOpen && !(fenceOpen[1][0] === "`" && fenceOpen[2].includes("`"))) {
      fenceChar = fenceOpen[1][0];
      fenceLen = fenceOpen[1].length;
      lastNonBlankLine = ln;
      continue;
    }

    const trimmed = text.trim();
    if (/^<details(?:\s|>)/i.test(trimmed)) {
      if (!/<\/details>\s*$/i.test(trimmed)) {
        detailsDepth++;
      }
      lastNonBlankLine = ln;
      continue;
    }
    if (/^<\/details>/i.test(trimmed)) {
      if (detailsDepth > 0) {
        detailsDepth--;
        lastNonBlankLine = ln;
        continue;
      }
      // 当前标题本身位于外层 <details> 内：在闭合 </details> 前停止，避免把闭合标签一起折叠吞掉
      stopLine = lastNonBlankLine > lineNumber ? lastNonBlankLine : ln - 1;
      stoppedByBoundary = true;
      break;
    }

    if (detailsDepth === 0) {
      const nextHeading = ATX_HEADING_LINE_RE.exec(text);
      if (nextHeading && nextHeading[1].length <= level) {
        stopLine = ln - 1;
        stoppedByBoundary = true;
        break;
      }
    }

    if (trimmed) lastNonBlankLine = ln;
  }

  // 仅由空行构成的空标题章节不显示折叠按钮
  if (lastNonBlankLine <= lineNumber) return null;

  // 若后方紧跟同级/上级标题，连同分隔空行一起收起让折叠标题紧凑排列；
  // 若到文档末尾，则保留文末空行方便继续输入。
  const endLineNo = stoppedByBoundary ? stopLine : lastNonBlankLine;
  if (endLineNo <= lineNumber) return null;

  const to = state.doc.line(endLineNo).to;
  if (to <= startLine.to) return null;
  return { from: startLine.to, to };
}

/** 查询当前标题行尾是否已处于折叠状态，若已折叠则返回对应的折叠区间。 */
function findFoldedRangeAtLineEnd(
  state: EditorState,
  lineTo: number
): Span | null {
  let hit: Span | null = null;
  foldedRanges(state).between(lineTo, lineTo, (from, to) => {
    if (!hit && from === lineTo) hit = { from, to };
  });
  return hit;
}

/** 切换指定标题行的章节折叠状态（折叠前先刷回表内未提交编辑；光标在章节内部时平滑移回标题行尾）。 */
function toggleHeadingFold(view: EditorView, lineNumber: number) {
  flushActiveTableEdit(view.dom);
  if (lineNumber < 1 || lineNumber > view.state.doc.lines) return;
  const line = view.state.doc.line(lineNumber);
  const existing = findFoldedRangeAtLineEnd(view.state, line.to);
  if (existing) {
    view.dispatch({ effects: unfoldEffect.of(existing) });
    return;
  }
  const range = computeHeadingFoldRange(view.state, line.number);
  if (!range) return;
  const sel = view.state.selection.main;
  const cursorInside = sel.from > range.from && sel.to <= range.to;
  view.dispatch({
    effects: foldEffect.of(range),
    ...(cursorInside ? { selection: EditorSelection.cursor(line.to) } : {}),
  });
}

/** 标题左侧悬停/已折叠常显的章节折叠按钮（绝对定位脱流，不影响行高与光标点击坐标）。 */
class HeadingFoldWidget extends WidgetType {
  constructor(
    readonly lineNumber: number,
    readonly folded: boolean
  ) {
    super();
  }

  eq(other: HeadingFoldWidget): boolean {
    return (
      other.lineNumber === this.lineNumber && other.folded === this.folded
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = this.folded ? "cm-lp-fold-btn folded" : "cm-lp-fold-btn";
    btn.setAttribute("contenteditable", "false");
    btn.tabIndex = -1;
    const tip = this.folded ? "展开章节" : "折叠章节";
    btn.title = tip;
    btn.setAttribute("aria-label", tip);
    btn.innerHTML =
      '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleHeadingFold(view, this.lineNumber);
    });
    return btn;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** 列表圆点组件（替代行首 - / * / +）。 */
class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-lp-bullet";
    span.textContent = "•";
    return span;
  }
  eq(): boolean {
    return true;
  }
}

/** 分割线组件（替代 --- / ***）。 */
class HrWidget extends WidgetType {
  toDOM(): HTMLElement {
    const hr = document.createElement("span");
    hr.className = "cm-lp-hr";
    return hr;
  }
  eq(): boolean {
    return true;
  }
}

/** 可点击切换的任务复选框组件（点击直接改写文档中的 [ ] ↔ [x]）。 */
class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly from: number,
    readonly to: number
  ) {
    super();
  }

  eq(other: CheckboxWidget): boolean {
    return (
      other.checked === this.checked &&
      other.from === this.from &&
      other.to === this.to
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-lp-checkbox";
    input.checked = this.checked;
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = this.checked ? "[ ]" : "[x]";
      view.dispatch({
        changes: { from: this.from, to: this.to, insert: next },
        userEvent: "input",
      });
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** 图片异步解码或失败后通知 CodeMirror 重新测量行高，防止下方点击坐标与自绘选区偏移。 */
function bindImageRemeasure(img: HTMLImageElement, view: EditorView): void {
  const onSettled = () => {
    if (img.isConnected) view.requestMeasure();
  };
  img.addEventListener("load", onSettled, { once: true });
  img.addEventListener("error", onSettled, { once: true });
}

/** 从 Markdown 行内解析 ![alt](dest) 语法；成功时返回解析结果与结束下标。 */
function parseMarkdownImageAt(
  text: string,
  start: number
): { alt: string; rawSrc: string; end: number } | null {
  if (text.charCodeAt(start) !== 0x21 || text.charCodeAt(start + 1) !== 0x5b) {
    return null;
  }
  let i = start + 2;
  let alt = "";
  let closedAlt = false;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c && i + 1 < text.length) {
      alt += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === 0x5d) {
      closedAlt = true;
      i++;
      break;
    }
    alt += text[i];
    i++;
  }
  if (!closedAlt || text.charCodeAt(i) !== 0x28) return null;
  i++;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) return null;

  if (text[i] === "<") {
    i++;
    const destStart = i;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      i++;
    }
    if (text[i] !== ">") return null;
    const rawSrc = text.slice(destStart, i).trim();
    i++;
    while (i < text.length && text[i] !== ")") {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      i++;
    }
    if (text[i] !== ")") return null;
    return rawSrc ? { alt, rawSrc, end: i + 1 } : null;
  }

  const destStart = i;
  let parenDepth = 0;
  let destEnd = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        destEnd = i;
        break;
      }
      parenDepth--;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      destEnd = i;
      break;
    }
    i++;
  }
  if (destEnd < 0) return null;
  const rawSrc = text.slice(destStart, destEnd).trim();
  while (i < text.length && text[i] !== ")") {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\" && i + 1 < text.length) i += 2;
        else i++;
      }
    }
    i++;
  }
  if (text[i] !== ")") return null;
  return rawSrc ? { alt, rawSrc, end: i + 1 } : null;
}

/** 扫描整篇文档中的图片（跳过 Front Matter、围栏代码块与行内代码），用于灯箱全文档顺序切图。 */
function extractDocumentImages(
  state: EditorState,
  currentFile: string
): ImagePreviewItem[] {
  const items: ImagePreviewItem[] = [];
  const doc = state.doc;
  const fm = findFrontMatterRange(state);
  let fenceChar = "";
  let fenceLen = 0;

  const pushItem = (rawSrc: string, alt: string, from: number) => {
    const clean = rawSrc.trim();
    if (!clean) return;
    items.push({
      src: resolveAssetSrc(currentFile, clean),
      rawSrc: clean,
      alt,
      localPath: resolveLocalAssetPath(currentFile, clean) ?? "",
      from,
    });
  };

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (fm && line.from < fm.to) continue;
    const text = line.text;

    if (fenceChar) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(text)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    const fenceOpen = FENCE_OPEN_RE.exec(text);
    if (fenceOpen && !(fenceOpen[1][0] === "`" && fenceOpen[2].includes("`"))) {
      fenceChar = fenceOpen[1][0];
      fenceLen = fenceOpen[1].length;
      continue;
    }

    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        let ticks = 1;
        while (text[i + ticks] === "`") ticks++;
        const closeIdx = text.indexOf("`".repeat(ticks), i + ticks);
        i = closeIdx >= 0 ? closeIdx + ticks : i + ticks;
        continue;
      }
      if (ch === "!" && text[i + 1] === "[") {
        const parsed = parseMarkdownImageAt(text, i);
        if (parsed) {
          pushItem(parsed.rawSrc, parsed.alt, line.from + i);
          i = parsed.end;
          continue;
        }
      }
      if (ch === "<" && /^<img\b/i.test(text.slice(i))) {
        const gt = text.indexOf(">", i + 4);
        if (gt > i) {
          const tag = text.slice(i, gt + 1);
          const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i.exec(tag);
          const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "";
          if (rawSrc) {
            const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
            const alt = altMatch?.[1] ?? altMatch?.[2] ?? "";
            pushItem(rawSrc, alt, line.from + i);
          }
          i = gt + 1;
          continue;
        }
      }
      i++;
    }
  }

  return items;
}

/** 根据被点击图片组装全文档图片列表与当前定位索引（找不到时退化为单图列表保证必开）。 */
function buildImagePreviewPayload(
  state: EditorState,
  currentFile: string,
  clicked: {
    src: string;
    rawSrc: string;
    alt: string;
    pos?: number;
    blockFrom?: number;
    blockTo?: number;
    occIdx?: number;
  }
): ImagePreviewPayload {
  const items = extractDocumentImages(state, currentFile);
  let idx = -1;

  if (clicked.pos !== undefined) {
    idx = items.findIndex((it) => it.from === clicked.pos);
  }
  if (idx < 0 && clicked.blockFrom !== undefined && clicked.blockTo !== undefined) {
    const inBlock: number[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].from >= clicked.blockFrom && items[i].from <= clicked.blockTo) {
        inBlock.push(i);
      }
    }
    if (
      clicked.occIdx !== undefined &&
      clicked.occIdx >= 0 &&
      clicked.occIdx < inBlock.length
    ) {
      const candidate = items[inBlock[clicked.occIdx]];
      if (candidate.rawSrc === clicked.rawSrc || candidate.src === clicked.src) {
        idx = inBlock[clicked.occIdx];
      }
    }
    if (idx < 0) {
      const matched = inBlock.find(
        (i) => items[i].rawSrc === clicked.rawSrc || items[i].src === clicked.src
      );
      if (matched !== undefined) idx = matched;
    }
  }
  if (idx < 0) {
    idx = items.findIndex(
      (it) => it.rawSrc === clicked.rawSrc || it.src === clicked.src
    );
  }
  if (idx < 0) {
    items.push({
      src: clicked.src,
      rawSrc: clicked.rawSrc,
      alt: clicked.alt,
      localPath: resolveLocalAssetPath(currentFile, clicked.rawSrc) ?? "",
      from: clicked.pos ?? clicked.blockFrom ?? 0,
    });
    idx = items.length - 1;
  }
  return { items, index: idx };
}

/** 内联图片预览组件（单击打开灯箱看大图，悬停「源码」按钮或 Alt+点击进入语法编辑）。 */
class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly rawSrc: string,
    readonly alt: string,
    readonly pos: number,
    readonly currentFile: string,
    readonly onPreviewImage?: (payload: ImagePreviewPayload) => void
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.rawSrc === this.rawSrc &&
      other.alt === this.alt &&
      other.pos === this.pos &&
      other.currentFile === this.currentFile
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-image-wrap";

    const img = document.createElement("img");
    img.className = "cm-lp-image";
    img.src = this.src;
    img.alt = this.alt;
    img.title = this.alt
      ? `${this.alt}（点击查看大图，Alt+点击编辑源码）`
      : "点击查看大图（Alt+点击编辑源码）";
    img.loading = "lazy";
    img.addEventListener(
      "error",
      () => {
        wrap.classList.add("is-broken");
      },
      { once: true }
    );
    bindImageRemeasure(img, view);

    const actions = document.createElement("span");
    actions.className = "cm-lp-image-actions";
    actions.setAttribute("contenteditable", "false");

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "cm-lp-image-action";
    zoomBtn.dataset.action = "zoom";
    zoomBtn.textContent = "放大";
    zoomBtn.title = "查看大图";
    actions.appendChild(zoomBtn);

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "cm-lp-image-action";
    editBtn.dataset.action = "edit";
    editBtn.textContent = "源码";
    editBtn.title = "编辑图片语法（Alt+点击）";
    actions.appendChild(editBtn);

    const enterEdit = () => {
      view.dispatch({
        selection: EditorSelection.cursor(this.pos),
        scrollIntoView: true,
      });
      view.focus();
    };

    wrap.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      const actionBtn = target?.closest<HTMLElement>(".cm-lp-image-action");
      e.preventDefault();
      e.stopPropagation();

      if (actionBtn?.dataset.action === "edit" || e.altKey || !this.onPreviewImage) {
        enterEdit();
        return;
      }

      this.onPreviewImage(
        buildImagePreviewPayload(view.state, this.currentFile, {
          src: this.src,
          rawSrc: this.rawSrc,
          alt: this.alt,
          pos: this.pos,
        })
      );
    });

    wrap.appendChild(img);
    wrap.appendChild(actions);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/**
 * 判断鼠标按下位置是否落在目标元素到 stopAt 之间任意可滚动容器的滚动条轨道/滑块上。
 * 命中时放行浏览器原生滚动条拖拽，不误触进入源码编辑态。
 */
function isScrollbarClick(e: MouseEvent, stopAt: HTMLElement): boolean {
  let el = e.target instanceof HTMLElement ? e.target : null;
  while (el) {
    const rect = el.getBoundingClientRect();
    const hasHorizontalBar =
      el.scrollWidth > el.clientWidth + 1 &&
      el.offsetHeight - el.clientHeight > el.clientTop;
    if (
      hasHorizontalBar &&
      e.clientY >= rect.top + el.clientTop + el.clientHeight &&
      e.clientY <= rect.bottom
    ) {
      return true;
    }
    const hasVerticalBar =
      el.scrollHeight > el.clientHeight + 1 &&
      el.offsetWidth - el.clientWidth > el.clientLeft;
    if (
      hasVerticalBar &&
      e.clientX >= rect.left + el.clientLeft + el.clientWidth &&
      e.clientX <= rect.right
    ) {
      return true;
    }
    if (el === stopAt) break;
    el = el.parentElement;
  }
  return false;
}

/** 行内 LaTeX 公式组件（缓存同步渲染 + 首次懒加载 KaTeX；点击即编辑公式源码）。 */
class InlineMathWidget extends WidgetType {
  constructor(
    readonly expr: string,
    readonly pos: number
  ) {
    super();
  }

  eq(other: InlineMathWidget): boolean {
    return other.expr === this.expr && other.pos === this.pos;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-lp-math-inline";
    span.title = "点击编辑公式";
    const cacheKey = `0:${this.expr}`;
    const cached = mathHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      span.innerHTML = cached;
    } else {
      span.textContent = this.expr;
      void renderKatexToHtml(this.expr, false).then((html) => {
        setBoundedCache(mathHtmlCache, cacheKey, html);
        span.innerHTML = html;
        if (span.isConnected) view.requestMeasure();
      });
    }
    span.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(this.pos + 1),
        scrollIntoView: true,
      });
      view.focus();
    });
    return span;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** 块级 LaTeX 公式组件（$$...$$ / \[...\] / ```math）。 */
class MathBlockWidget extends WidgetType {
  constructor(
    readonly expr: string,
    readonly pos: number
  ) {
    super();
  }

  eq(other: MathBlockWidget): boolean {
    return other.expr === this.expr && other.pos === this.pos;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-lp-block-widget cm-lp-math-block markdown-body";
    box.title = "点击编辑公式源码";
    const cacheKey = `1:${this.expr}`;
    const cached = mathHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      box.innerHTML = cached;
    } else {
      box.textContent = this.expr;
      void renderKatexToHtml(this.expr, true).then((html) => {
        setBoundedCache(mathHtmlCache, cacheKey, html);
        box.innerHTML = html;
        if (box.isConnected) view.requestMeasure();
      });
    }
    box.addEventListener("mousedown", (e) => {
      if (isScrollbarClick(e, box)) {
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(this.pos),
        scrollIntoView: true,
      });
      view.focus();
    });
    return box;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** Mermaid 图表块组件（懒加载 Mermaid + 按主题缓存 SVG；点击即编辑图表源码）。 */
class MermaidBlockWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly pos: number,
    readonly theme: "light" | "dark"
  ) {
    super();
  }

  eq(other: MermaidBlockWidget): boolean {
    return (
      other.code === this.code &&
      other.pos === this.pos &&
      other.theme === this.theme
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-lp-block-widget cm-lp-mermaid-widget markdown-body";
    const inner = document.createElement("div");
    inner.className = "mermaid-block";
    inner.title = "点击编辑 Mermaid 源码";
    box.appendChild(inner);

    const cacheKey = `${this.theme}:${this.code}`;
    const cached = mermaidSvgCache.get(cacheKey);
    if (cached !== undefined) {
      inner.innerHTML = cached;
    } else {
      inner.textContent = "Mermaid 渲染中…";
      void renderMermaidToSvg(this.code, this.theme)
        .then((svg) => {
          if (svg) {
            setBoundedCache(mermaidSvgCache, cacheKey, svg);
            inner.innerHTML = svg;
          } else {
            inner.textContent = this.code;
          }
          if (inner.isConnected) view.requestMeasure();
        })
        .catch((err: unknown) => {
          const pre = document.createElement("pre");
          pre.className = "mermaid-error";
          pre.textContent = `Mermaid: ${err instanceof Error ? err.message : String(err)}`;
          inner.replaceChildren(pre);
          if (inner.isConnected) view.requestMeasure();
        });
    }

    box.addEventListener("mousedown", (e) => {
      if (isScrollbarClick(e, box)) {
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(this.pos),
        scrollIntoView: true,
      });
      view.focus();
    });
    return box;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** 语法高亮代码块组件（带语言标签 + 一键复制；点击代码区域进入源码编辑）。 */
class CodeBlockWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly lang: string,
    readonly pos: number
  ) {
    super();
  }

  eq(other: CodeBlockWidget): boolean {
    return (
      other.code === this.code &&
      other.lang === this.lang &&
      other.pos === this.pos
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-block-widget cm-lp-code-widget";

    const card = document.createElement("div");
    card.className = "cm-lp-code-card";

    const header = document.createElement("div");
    header.className = "cm-lp-code-header";

    const langBadge = document.createElement("span");
    langBadge.className = "cm-lp-code-lang";
    langBadge.textContent = this.lang || "text";
    header.appendChild(langBadge);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "cm-lp-code-copy";
    copyBtn.textContent = "复制";
    copyBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void copyText(this.code).then((ok) => {
        if (!ok) return;
        copyBtn.textContent = "已复制";
        copyBtn.classList.add("copied");
        window.setTimeout(() => {
          copyBtn.textContent = "复制";
          copyBtn.classList.remove("copied");
        }, 1500);
      });
    });
    header.appendChild(copyBtn);
    card.appendChild(header);

    const pre = document.createElement("pre");
    pre.className = "cm-lp-code-pre hljs";
    pre.title = "点击编辑代码块";
    const codeEl = document.createElement("code");
    codeEl.innerHTML = highlightCode(this.code, this.lang);
    pre.appendChild(codeEl);
    card.appendChild(pre);
    wrap.appendChild(card);

    wrap.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement | null)?.closest(".cm-lp-code-copy")) return;
      if (isScrollbarClick(e, wrap)) {
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(this.pos),
        scrollIntoView: true,
      });
      view.focus();
    });
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export type TableAlign = "" | "left" | "center" | "right";

export interface TableData {
  headers: string[];
  aligns: TableAlign[];
  rows: string[][];
}

/**
 * 按 GFM 表格切列规则拆分单行单元格：
 * GFM 在解析反引号行内代码前先按未转义的 "|" 切列，因此统一识别奇偶反斜杠与 "\|"。
 */
function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) {
    let trailingSlashes = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === "\\"; k--) {
      trailingSlashes++;
    }
    if (trailingSlashes % 2 === 0) {
      s = s.slice(0, -1);
    }
  }
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === "|") {
        cur += "|";
        i++;
        continue;
      }
      if (next === "\\") {
        cur += "\\\\";
        i++;
        continue;
      }
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** 解析标准 GFM Markdown 表格；格式不合法时返回 null。 */
export function parseMarkdownTable(raw: string): TableData | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return null;
  const delimCells = splitTableRow(lines[1]);
  if (
    !delimCells.length ||
    !delimCells.every((c) => /^:?-{1,}:?$/.test(c.replace(/\s+/g, "")))
  ) {
    return null;
  }
  const headers = splitTableRow(lines[0]);
  const aligns: TableAlign[] = delimCells.map((c) => {
    const t = c.replace(/\s+/g, "");
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  });
  const bodyRows = lines.slice(2).map((l) => splitTableRow(l));
  const colCount = Math.max(
    headers.length,
    aligns.length,
    ...bodyRows.map((r) => r.length),
    1
  );
  const pad = <T,>(arr: T[], fill: T): T[] => {
    const out = arr.slice(0, colCount);
    while (out.length < colCount) out.push(fill);
    return out;
  };
  return {
    headers: pad(headers, ""),
    aligns: pad(aligns, ""),
    rows: bodyRows.map((r) => pad(r, "")),
  };
}

/** 按 GFM 规范无条件转义单元格内未转义竖线（含反引号内部，识别奇偶反斜杠）并将换行归一为 <br>。 */
function escapeTableCell(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>").trim();
  let out = normalized.replace(/\\.|(\|)/g, (m, pipe) => (pipe ? "\\|" : m));
  let trailingSlashes = 0;
  for (let i = out.length - 1; i >= 0 && out[i] === "\\"; i--) {
    trailingSlashes++;
  }
  if (trailingSlashes % 2 === 1) {
    out += "\\";
  }
  return out;
}

/** 将结构化表格序列化回干净的 GFM Markdown 源码（可选保留外层列表缩进前缀）。 */
export function serializeMarkdownTable(data: TableData, indent = ""): string {
  const colCount = Math.max(data.headers.length, 1);
  const formatRow = (cells: string[]) => {
    const cols: string[] = [];
    for (let i = 0; i < colCount; i++) {
      cols.push(escapeTableCell(cells[i] ?? ""));
    }
    return `${indent}| ${cols.join(" | ")} |`;
  };
  const delim = [];
  for (let i = 0; i < colCount; i++) {
    const a = data.aligns[i] ?? "";
    if (a === "center") delim.push(":---:");
    else if (a === "right") delim.push("---:");
    else if (a === "left") delim.push(":---");
    else delim.push("---");
  }
  const lines = [formatRow(data.headers), `${indent}| ${delim.join(" | ")} |`];
  for (const row of data.rows) {
    lines.push(formatRow(row));
  }
  return lines.join("\n");
}

interface TableController {
  from: number;
  to: number;
  indent: string;
  source: string;
  lastSerialized: string;
  currentFile: string;
  rootDir: string;
  data: TableData;
  lastCell: { row: number; col: number };
  composing: boolean;
  destroyed: boolean;
  debounceTimer: number | null;
  view: EditorView;
  tableEl: HTMLElement;
  onLocalLink?: (target: ResolvedLocalLink) => void;
  onTableShortcut?: (e: KeyboardEvent) => boolean;
  onPreviewImage?: (payload: ImagePreviewPayload) => void;
}

type TableDomRoot = HTMLElement & { __tableCtrl?: TableController };

function getCellValue(data: TableData, row: number, col: number): string {
  if (row === -1) return data.headers[col] ?? "";
  return data.rows[row]?.[col] ?? "";
}

function setCellValue(
  data: TableData,
  row: number,
  col: number,
  value: string
): void {
  if (row === -1) {
    data.headers[col] = value;
  } else if (data.rows[row]) {
    data.rows[row][col] = value;
  }
}

/** 从 contenteditable 单元格读取纯文本（换行转为 <br>，清理浏览器末尾哨兵换行）。 */
function readEditableCellText(cell: HTMLElement): string {
  const text = (cell.innerText ?? cell.textContent ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "");
  return text.replace(/\n/g, "<br>").trim();
}

/** 将非编辑态单元格渲染为干净行内 Markdown（含行内代码、加粗、链接、图片与公式）。 */
function renderCellDisplay(
  cell: HTMLElement,
  raw: string,
  currentFile: string,
  view?: EditorView
): void {
  if (!raw) {
    cell.innerHTML = "";
    return;
  }
  cell.innerHTML = renderMarkdownInline(raw);
  cell.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    img.dataset.rawSrc = src;
    img.title = img.alt
      ? `${img.alt}（点击查看大图，Alt+点击编辑单元格）`
      : "点击查看大图（Alt+点击编辑单元格）";
    if (currentFile && src) img.src = resolveAssetSrc(currentFile, src);
    if (view) bindImageRemeasure(img, view);
  });
  if (cell.querySelector(".math-inline, .math-block")) {
    void renderMath(cell).then(() => {
      if (view && cell.isConnected) view.requestMeasure();
    });
  }
}

/** 按 TableData 重建 <thead> 和 <tbody> 单元格 DOM。 */
function rebuildTableSections(ctrl: TableController): void {
  const { tableEl, data, currentFile, view } = ctrl;
  tableEl.replaceChildren();

  const thead = document.createElement("thead");
  const headTr = document.createElement("tr");
  data.headers.forEach((cellRaw, colIdx) => {
    const th = document.createElement("th");
    th.contentEditable = "true";
    th.spellcheck = false;
    th.dataset.row = "-1";
    th.dataset.col = String(colIdx);
    const align = data.aligns[colIdx];
    if (align) th.style.textAlign = align;
    renderCellDisplay(th, cellRaw, currentFile, view);
    headTr.appendChild(th);
  });
  thead.appendChild(headTr);
  tableEl.appendChild(thead);

  const tbody = document.createElement("tbody");
  data.rows.forEach((rowCells, rowIdx) => {
    const tr = document.createElement("tr");
    rowCells.forEach((cellRaw, colIdx) => {
      const td = document.createElement("td");
      td.contentEditable = "true";
      td.spellcheck = false;
      td.dataset.row = String(rowIdx);
      td.dataset.col = String(colIdx);
      const align = data.aligns[colIdx];
      if (align) td.style.textAlign = align;
      renderCellDisplay(td, cellRaw, currentFile, view);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  tableEl.appendChild(tbody);
}

/** 将当前聚焦或处于编辑态的单元格 DOM 内容同步回 ctrl.data，并解除输入法合成锁定。 */
function syncEditingCellIntoCtrl(ctrl: TableController): boolean {
  const active = document.activeElement;
  const activeCell =
    active instanceof HTMLElement && ctrl.tableEl.contains(active)
      ? active.closest<HTMLElement>("th[data-row], td[data-row]")
      : null;
  const cell =
    activeCell ??
    ctrl.tableEl.querySelector<HTMLElement>(
      "th[data-editing='1'], td[data-editing='1']"
    );
  ctrl.composing = false;
  if (!cell) return false;
  const r = Number(cell.dataset.row);
  const c = Number(cell.dataset.col);
  if (Number.isNaN(r) || Number.isNaN(c)) return false;
  const prev = getCellValue(ctrl.data, r, c);
  const next = readEditableCellText(cell);
  if (next !== prev) {
    setCellValue(ctrl.data, r, c, next);
    return true;
  }
  return false;
}

/** 把表格当前内容同步写回底层 CodeMirror 文档，保留撤销栈与自动保存链路。 */
function commitTableToDoc(ctrl: TableController): void {
  if (ctrl.debounceTimer !== null) {
    window.clearTimeout(ctrl.debounceTimer);
    ctrl.debounceTimer = null;
  }
  if (ctrl.destroyed || !ctrl.tableEl.isConnected) return;
  const nextSrc = serializeMarkdownTable(ctrl.data, ctrl.indent);
  if (nextSrc === ctrl.lastSerialized) return;
  const prevLen = ctrl.to - ctrl.from;
  ctrl.lastSerialized = nextSrc;
  ctrl.source = nextSrc;
  const oldFrom = ctrl.from;
  const oldTo = ctrl.to;
  ctrl.to = oldFrom + nextSrc.length;
  // 校验文档区间仍合法再派发
  const docLen = ctrl.view.state.doc.length;
  const safeFrom = Math.max(0, Math.min(oldFrom, docLen));
  const safeTo = Math.max(safeFrom, Math.min(oldFrom + prevLen, docLen));
  if (oldTo !== safeTo) ctrl.to = safeFrom + nextSrc.length;
  ctrl.view.dispatch({
    changes: { from: safeFrom, to: safeTo, insert: nextSrc },
    userEvent: "input",
  });
}

/**
 * 立即将容器内任何正在编辑或处于防抖期内的可视化表格改动刷回 CodeMirror 文档。
 * 供切标签、关闭标签、切源码模式、章节折叠、保存与组件卸载前调用，防止防抖期/输入法丢稿。
 */
export function flushActiveTableEdit(container: HTMLElement | null): boolean {
  if (!container) return false;
  let flushed = false;
  container
    .querySelectorAll<HTMLElement>(".cm-lp-table-widget")
    .forEach((el) => {
      const ctrl = (el as TableDomRoot).__tableCtrl;
      if (!ctrl || ctrl.destroyed || !ctrl.tableEl.isConnected) return;
      const hadTimer = ctrl.debounceTimer !== null;
      const cellChanged = syncEditingCellIntoCtrl(ctrl);
      if (hadTimer || cellChanged) {
        commitTableToDoc(ctrl);
        flushed = true;
      }
    });
  return flushed;
}

/** 定位指定源码起点处的可视化表格并聚焦首格（供 /table 斜杠模板插入后直接开写）。 */
export function focusTableFirstCellAt(
  container: HTMLElement | null,
  fromPos: number
): boolean {
  if (!container) return false;
  const roots = container.querySelectorAll<HTMLElement>(".cm-lp-table-widget");
  for (const el of Array.from(roots)) {
    const ctrl = (el as TableDomRoot).__tableCtrl;
    if (ctrl && !ctrl.destroyed && ctrl.from === fromPos) {
      focusTableCell(ctrl, -1, 0, true);
      return true;
    }
  }
  return false;
}

function scheduleTableCommit(ctrl: TableController): void {
  if (ctrl.debounceTimer !== null) window.clearTimeout(ctrl.debounceTimer);
  ctrl.debounceTimer = window.setTimeout(() => {
    ctrl.debounceTimer = null;
    if (!ctrl.composing) commitTableToDoc(ctrl);
  }, 180);
}

function focusTableCell(
  ctrl: TableController,
  row: number,
  col: number,
  selectAll = false
): void {
  const cell = ctrl.tableEl.querySelector<HTMLElement>(
    `[data-row="${row}"][data-col="${col}"]`
  );
  if (!cell) return;
  cell.focus();
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(cell);
  if (!selectAll) range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

/**
 * 原地可视化编辑表格组件（始终保持 HTML 表格外观，不退回 |---| 源码）：
 * - 事件统一委托在根容器上，不给单元格单独绑监听器（内存增量极低）；
 * - 聚焦单格时仅该格进入编辑，支持中文输入法、Tab/Enter 导航与增删行列。
 */
class EditableTableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
    readonly to: number,
    readonly indent: string,
    readonly currentFile: string,
    readonly rootDir: string,
    readonly onLocalLink?: (target: ResolvedLocalLink) => void,
    readonly onTableShortcut?: (e: KeyboardEvent) => boolean,
    readonly onPreviewImage?: (payload: ImagePreviewPayload) => void
  ) {
    super();
  }

  eq(other: EditableTableWidget): boolean {
    return (
      other.source === this.source &&
      other.from === this.from &&
      other.to === this.to &&
      other.indent === this.indent &&
      other.currentFile === this.currentFile &&
      other.rootDir === this.rootDir
    );
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const root = dom as TableDomRoot;
    const ctrl = root.__tableCtrl;
    if (!ctrl || ctrl.destroyed) return false;
    ctrl.from = this.from;
    ctrl.to = this.to;
    ctrl.indent = this.indent;
    ctrl.view = view;
    ctrl.currentFile = this.currentFile;
    ctrl.rootDir = this.rootDir;
    ctrl.onLocalLink = this.onLocalLink;
    ctrl.onTableShortcut = this.onTableShortcut;
    ctrl.onPreviewImage = this.onPreviewImage;
    // 自己刚写回文档的同步事务：原样保留 DOM，保证中文输入法与光标完全不跳动
    if (this.source === ctrl.lastSerialized) {
      return true;
    }
    const parsed = parseMarkdownTable(this.source);
    if (!parsed) return false;
    ctrl.composing = false;
    ctrl.source = this.source;
    ctrl.lastSerialized = this.source;
    ctrl.data = parsed;
    rebuildTableSections(ctrl);
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement("div") as TableDomRoot;
    root.className = "cm-lp-block-widget cm-lp-table-widget markdown-body";
    if (this.indent) {
      root.style.paddingLeft = `${this.indent.replace(/\t/g, "    ").length * 0.5}em`;
    }

    const parsed = parseMarkdownTable(this.source) ?? {
      headers: [""],
      aligns: [""],
      rows: [[""]],
    };

    const toolbar = document.createElement("div");
    toolbar.className = "cm-lp-table-toolbar";
    const buttons: { action: string; label: string; title: string }[] = [
      { action: "add-row", label: "+ 行", title: "在当前行下方插入一行" },
      { action: "del-row", label: "- 行", title: "删除当前数据行" },
      { action: "add-col", label: "+ 列", title: "在当前列右侧插入一列" },
      { action: "del-col", label: "- 列", title: "删除当前列" },
    ];
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cm-lp-table-btn";
      btn.dataset.action = b.action;
      btn.textContent = b.label;
      btn.title = b.title;
      toolbar.appendChild(btn);
    }

    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    const tableEl = document.createElement("table");
    wrap.appendChild(tableEl);
    root.appendChild(toolbar);
    root.appendChild(wrap);

    const ctrl: TableController = {
      from: this.from,
      to: this.to,
      indent: this.indent,
      source: this.source,
      lastSerialized: this.source,
      currentFile: this.currentFile,
      rootDir: this.rootDir,
      data: parsed,
      lastCell: { row: parsed.rows.length - 1, col: 0 },
      composing: false,
      destroyed: false,
      debounceTimer: null,
      view,
      tableEl,
      onLocalLink: this.onLocalLink,
      onTableShortcut: this.onTableShortcut,
      onPreviewImage: this.onPreviewImage,
    };
    root.__tableCtrl = ctrl;
    rebuildTableSections(ctrl);

    const getCellFromEvent = (e: Event): HTMLElement | null => {
      const t = e.target as HTMLElement | null;
      return t?.closest<HTMLElement>("th[data-row], td[data-row]") ?? null;
    };

    // 1) 委托 mousedown：支持表格工具栏按钮，以及 Ctrl+点击表内链接直接跳转
    root.addEventListener("mousedown", (e) => {
      if (isScrollbarClick(e, root)) {
        e.stopPropagation();
        return;
      }
      const target = e.target as HTMLElement | null;
      const toolBtn = target?.closest<HTMLElement>(".cm-lp-table-btn");
      if (toolBtn) {
        e.preventDefault();
        e.stopPropagation();
        // 先将当前正在编辑/处于合成态的单元格文本刷入 ctrl.data 并解除 composing，防止丢稿或卡死
        syncEditingCellIntoCtrl(ctrl);
        const act = toolBtn.dataset.action;
        const { row, col } = ctrl.lastCell;
        const colCount = ctrl.data.headers.length;
        if (act === "add-row") {
          const insertAt = row < 0 ? 0 : Math.min(row + 1, ctrl.data.rows.length);
          ctrl.data.rows.splice(insertAt, 0, Array(colCount).fill(""));
          rebuildTableSections(ctrl);
          commitTableToDoc(ctrl);
          focusTableCell(ctrl, insertAt, Math.min(col, colCount - 1));
        } else if (act === "del-row") {
          if (ctrl.data.rows.length > 0 && row >= 0 && row < ctrl.data.rows.length) {
            ctrl.data.rows.splice(row, 1);
            rebuildTableSections(ctrl);
            commitTableToDoc(ctrl);
            const nextRow = Math.min(row, ctrl.data.rows.length - 1);
            ctrl.lastCell = { row: nextRow, col };
            if (nextRow >= 0) focusTableCell(ctrl, nextRow, col);
          }
        } else if (act === "add-col") {
          const insertAt = Math.min(col + 1, colCount);
          ctrl.data.headers.splice(insertAt, 0, `列${colCount + 1}`);
          ctrl.data.aligns.splice(insertAt, 0, "");
          for (const r of ctrl.data.rows) r.splice(insertAt, 0, "");
          rebuildTableSections(ctrl);
          commitTableToDoc(ctrl);
          focusTableCell(ctrl, -1, insertAt, true);
        } else if (act === "del-col") {
          if (colCount > 1 && col >= 0 && col < colCount) {
            ctrl.data.headers.splice(col, 1);
            ctrl.data.aligns.splice(col, 1);
            for (const r of ctrl.data.rows) r.splice(col, 1);
            rebuildTableSections(ctrl);
            commitTableToDoc(ctrl);
            const nextCol = Math.min(col, ctrl.data.headers.length - 1);
            ctrl.lastCell = { row, col: nextCol };
            focusTableCell(ctrl, row, nextCol);
          }
        }
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        const linkEl = target?.closest<HTMLAnchorElement>("a[href]");
        const href = linkEl?.getAttribute("href") ?? "";
        if (href) {
          e.preventDefault();
          e.stopPropagation();
          if (/^(https?:|mailto:|tel:)/i.test(href)) {
            void openUrl(href);
          } else {
            const resolved = resolveLocalLinkTarget(ctrl.currentFile, href);
            if (resolved && ctrl.onLocalLink) ctrl.onLocalLink(resolved);
          }
        }
        return;
      }

      if (
        e.button === 0 &&
        !e.altKey &&
        target instanceof HTMLImageElement &&
        ctrl.tableEl.contains(target) &&
        ctrl.onPreviewImage
      ) {
        e.preventDefault();
        e.stopPropagation();
        const imgs = Array.from(ctrl.tableEl.querySelectorAll<HTMLImageElement>("img"));
        const occIdx = imgs.indexOf(target);
        ctrl.onPreviewImage(
          buildImagePreviewPayload(ctrl.view.state, ctrl.currentFile, {
            src: target.src,
            rawSrc: target.dataset.rawSrc || target.getAttribute("src") || "",
            alt: target.alt || "",
            blockFrom: ctrl.from,
            blockTo: ctrl.to,
            occIdx: occIdx >= 0 ? occIdx : undefined,
          })
        );
      }
    });

    // 阻止浏览器 contenteditable 原生 <b>/<i>/<u> 富文本注入（统一走 Markdown 包裹语法）
    tableEl.addEventListener("beforeinput", (e) => {
      const inputType = (e as Event & { inputType?: string }).inputType ?? "";
      if (
        inputType === "formatBold" ||
        inputType === "formatItalic" ||
        inputType === "formatUnderline" ||
        inputType === "formatStrikeThrough"
      ) {
        e.preventDefault();
      }
    });

    // 2) 单格聚焦：纯文本格原地落光标；含行内代码/链接/加粗的格切为纯 Markdown 源码方便修改
    tableEl.addEventListener("focusin", (e) => {
      const cell = getCellFromEvent(e);
      if (!cell) return;
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      ctrl.lastCell = { row, col };
      cell.dataset.editing = "1";
      const raw = getCellValue(ctrl.data, row, col);
      const editableText = raw.replace(/<br\s*\/?>/gi, "\n");
      if (cell.childElementCount > 0 || (cell.textContent ?? "") !== editableText) {
        cell.textContent = editableText;
      }
    });

    // 3) 失焦：仅在单元格值实际改变或有待提交防抖时写回文档（避免纯点击手写对齐表误标脏）
    tableEl.addEventListener("focusout", (e) => {
      const cell = getCellFromEvent(e);
      if (!cell) return;
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      const prevVal = getCellValue(ctrl.data, row, col);
      const nextVal = readEditableCellText(cell);
      delete cell.dataset.editing;
      ctrl.composing = false;
      if (nextVal !== prevVal) {
        setCellValue(ctrl.data, row, col, nextVal);
        commitTableToDoc(ctrl);
      } else if (ctrl.debounceTimer !== null) {
        commitTableToDoc(ctrl);
      }
      renderCellDisplay(cell, nextVal, ctrl.currentFile, ctrl.view);
    });

    // 4) 中文输入法与实时输入同步
    tableEl.addEventListener("compositionstart", () => {
      ctrl.composing = true;
    });
    tableEl.addEventListener("compositionend", (e) => {
      ctrl.composing = false;
      const cell = getCellFromEvent(e);
      if (!cell) return;
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      setCellValue(ctrl.data, row, col, readEditableCellText(cell));
      scheduleTableCommit(ctrl);
    });
    tableEl.addEventListener("input", (e) => {
      if (ctrl.composing) return;
      const cell = getCellFromEvent(e);
      if (!cell) return;
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      setCellValue(ctrl.data, row, col, readEditableCellText(cell));
      scheduleTableCommit(ctrl);
    });

    // 5) 纯文本粘贴（支持选字后直接粘贴网址/本机路径自动生成 Markdown 超链接）
    tableEl.addEventListener("paste", (e) => {
      const cell = getCellFromEvent(e);
      if (!cell) return;
      e.preventDefault();
      const plain = e.clipboardData?.getData("text/plain") ?? "";
      const domSel = window.getSelection();
      const selected =
        domSel &&
        !domSel.isCollapsed &&
        domSel.anchorNode &&
        domSel.focusNode &&
        cell.contains(domSel.anchorNode) &&
        cell.contains(domSel.focusNode)
          ? domSel.toString()
          : "";
      const linked = selected
        ? buildSmartLinkPaste(selected, plain, ctrl.currentFile, ctrl.rootDir)
        : null;
      document.execCommand("insertText", false, linked ?? plain);
    });

    // 6) 键盘导航与格式化快捷键转发：Tab/Enter 跳格、Esc 退出、Ctrl+S 同步、6 个行内格式化/插链接热键
    tableEl.addEventListener("keydown", (e) => {
      const cell = getCellFromEvent(e);
      if (!cell) return;
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      const colCount = ctrl.data.headers.length;

      if (e.ctrlKey || e.metaKey) {
        if (!e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
          setCellValue(ctrl.data, row, col, readEditableCellText(cell));
          commitTableToDoc(ctrl);
          return;
        }
        if (ctrl.onTableShortcut && ctrl.onTableShortcut(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const lower = e.key.toLowerCase();
        if (
          !e.altKey &&
          !e.shiftKey &&
          (lower === "b" || lower === "i" || lower === "u")
        ) {
          // 快捷键被用户在设置中停用时，仍阻止 contenteditable 注入无效的原生 HTML 标签
          e.preventDefault();
          return;
        }
      }

      if (e.isComposing || ctrl.composing) return;

      if (e.key === "Escape") {
        e.preventDefault();
        cell.blur();
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        if (e.shiftKey) {
          if (col > 0) focusTableCell(ctrl, row, col - 1);
          else if (row > -1) focusTableCell(ctrl, row - 1, colCount - 1);
        } else {
          if (col + 1 < colCount) {
            focusTableCell(ctrl, row, col + 1);
          } else if (row + 1 < ctrl.data.rows.length) {
            focusTableCell(ctrl, row + 1, 0);
          } else {
            // 最后一格按 Tab 自动追加新行并聚焦首格
            setCellValue(ctrl.data, row, col, readEditableCellText(cell));
            const newIdx = ctrl.data.rows.length;
            ctrl.data.rows.push(Array(colCount).fill(""));
            rebuildTableSections(ctrl);
            commitTableToDoc(ctrl);
            focusTableCell(ctrl, newIdx, 0);
          }
        }
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (row + 1 < ctrl.data.rows.length) {
          focusTableCell(ctrl, row + 1, col);
        } else {
          setCellValue(ctrl.data, row, col, readEditableCellText(cell));
          const newIdx = ctrl.data.rows.length;
          ctrl.data.rows.push(Array(colCount).fill(""));
          rebuildTableSections(ctrl);
          commitTableToDoc(ctrl);
          focusTableCell(ctrl, newIdx, col);
        }
      }
    });

    return root;
  }

  destroy(dom: HTMLElement): void {
    const root = dom as TableDomRoot;
    const ctrl = root.__tableCtrl;
    if (ctrl) {
      ctrl.destroyed = true;
      if (ctrl.debounceTimer !== null) {
        window.clearTimeout(ctrl.debounceTimer);
        ctrl.debounceTimer = null;
      }
      delete root.__tableCtrl;
    }
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export interface TableCellTarget {
  root: HTMLElement;
  row: number;
  col: number;
  start: number;
  end: number;
  selectedText: string;
}

export interface TableCellSelectionBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/** 对纯文本字符串的指定区间执行前后缀切换包裹（与正文 wrapSelection 语义一致）。 */
export function toggleWrapTextRange(
  fullText: string,
  start: number,
  end: number,
  prefix: string,
  suffix = prefix
): { text: string; nextStart: number; nextEnd: number } {
  const safeStart = Math.max(0, Math.min(start, fullText.length));
  const safeEnd = Math.max(safeStart, Math.min(end, fullText.length));
  const selected = fullText.slice(safeStart, safeEnd);
  const outerBefore =
    safeStart >= prefix.length
      ? fullText.slice(safeStart - prefix.length, safeStart)
      : "";
  const outerAfter =
    safeEnd + suffix.length <= fullText.length
      ? fullText.slice(safeEnd, safeEnd + suffix.length)
      : "";

  if (selected && outerBefore === prefix && outerAfter === suffix) {
    const nextText =
      fullText.slice(0, safeStart - prefix.length) +
      selected +
      fullText.slice(safeEnd + suffix.length);
    const nextStart = safeStart - prefix.length;
    return { text: nextText, nextStart, nextEnd: nextStart + selected.length };
  }
  if (
    selected.length >= prefix.length + suffix.length &&
    selected.startsWith(prefix) &&
    selected.endsWith(suffix)
  ) {
    const inner = selected.slice(prefix.length, selected.length - suffix.length);
    const nextText =
      fullText.slice(0, safeStart) + inner + fullText.slice(safeEnd);
    return { text: nextText, nextStart: safeStart, nextEnd: safeStart + inner.length };
  }
  const nextText =
    fullText.slice(0, safeStart) +
    prefix +
    selected +
    suffix +
    fullText.slice(safeEnd);
  const nextStart = safeStart + prefix.length;
  return { text: nextText, nextStart, nextEnd: nextStart + selected.length };
}

/** 遍历 contenteditable 单元格 DOM，读取纯文本与 Range 对应的起止字符偏移。 */
function readCellPlainWithOffsets(
  cell: HTMLElement,
  range: ReturnType<typeof document.createRange>
): { text: string; start: number; end: number } {
  let text = "";
  let start = -1;
  let end = -1;

  const checkBoundary = (container: Node, childIndex: number) => {
    if (container === range.startContainer && childIndex === range.startOffset) {
      start = text.length;
    }
    if (container === range.endContainer && childIndex === range.endOffset) {
      end = text.length;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const data = node.textContent ?? "";
      if (node === range.startContainer) {
        start = text.length + Math.min(range.startOffset, data.length);
      }
      if (node === range.endContainer) {
        end = text.length + Math.min(range.endOffset, data.length);
      }
      text += data;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (tag === "BR") {
      checkBoundary(el, 0);
      text += "\n";
      return;
    }
    const isBlock =
      (tag === "DIV" || tag === "P") && text.length > 0 && !text.endsWith("\n");
    if (isBlock) text += "\n";
    const children = Array.from(el.childNodes);
    for (let i = 0; i < children.length; i++) {
      checkBoundary(el, i);
      walk(children[i]);
    }
    checkBoundary(el, children.length);
  };

  walk(cell);
  if (text.endsWith("\n") && cell.lastChild?.nodeName === "BR") {
    text = text.slice(0, -1);
  }
  const safeStart = start < 0 ? 0 : Math.min(start, text.length);
  const safeEnd =
    end < 0 ? safeStart : Math.max(safeStart, Math.min(end, text.length));
  return { text, start: safeStart, end: safeEnd };
}

/** 读取当前容器内可视化表格单元格中的非空 DOM 选区与定位框；跨格或无选区返回 null。 */
export function readActiveTableCellSelection(
  container: HTMLElement
): {
  cell: HTMLElement;
  target: TableCellTarget;
  text: string;
  rect: TableCellSelectionBox;
} | null {
  const domSel = window.getSelection();
  if (!domSel || domSel.rangeCount === 0 || domSel.isCollapsed) return null;
  const range = domSel.getRangeAt(0);
  const nodeToEl = (n: Node): HTMLElement | null =>
    n.nodeType === 1 ? (n as HTMLElement) : n.parentElement;
  const startCell =
    nodeToEl(range.startContainer)?.closest<HTMLElement>(
      "th[data-row], td[data-row]"
    ) ?? null;
  const endCell =
    nodeToEl(range.endContainer)?.closest<HTMLElement>(
      "th[data-row], td[data-row]"
    ) ?? null;
  if (!startCell || startCell !== endCell || !startCell.isContentEditable) {
    return null;
  }
  const root = startCell.closest<HTMLElement>(".cm-lp-table-widget");
  if (!root || !container.contains(root)) return null;

  const row = Number(startCell.dataset.row);
  const col = Number(startCell.dataset.col);
  if (Number.isNaN(row) || Number.isNaN(col)) return null;

  const { text, start, end } = readCellPlainWithOffsets(startCell, range);
  if (end <= start) return null;
  const selectedText = text.slice(start, end);
  if (!selectedText) return null;

  let box = range.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) {
    const firstRect = range.getClientRects()[0];
    if (!firstRect) return null;
    box = firstRect;
  }
  if (box.width === 0 && box.height === 0) return null;

  return {
    cell: startCell,
    text,
    target: { root, row, col, start, end, selectedText },
    rect: {
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      width: box.width,
      height: box.height,
    },
  };
}

/** 对当前选中的表格单元格文本执行 Markdown 行内包裹/去包裹并立即写回文档。 */
export function wrapActiveTableCellSelection(
  container: HTMLElement,
  prefix: string,
  suffix = prefix
): boolean {
  const active = readActiveTableCellSelection(container);
  if (!active) return false;
  const { cell, text, target } = active;
  const ctrl = (target.root as TableDomRoot).__tableCtrl;
  if (!ctrl || ctrl.destroyed || !ctrl.tableEl.isConnected) return false;

  const { text: nextText, nextStart, nextEnd } = toggleWrapTextRange(
    text,
    target.start,
    target.end,
    prefix,
    suffix
  );

  cell.textContent = nextText;
  const domSel = window.getSelection();
  if (domSel) {
    const nextRange = document.createRange();
    const textNode = cell.firstChild;
    if (textNode && textNode.nodeType === 3) {
      const maxLen = (textNode.textContent ?? "").length;
      nextRange.setStart(textNode, Math.min(nextStart, maxLen));
      nextRange.setEnd(textNode, Math.min(nextEnd, maxLen));
    } else {
      nextRange.selectNodeContents(cell);
    }
    domSel.removeAllRanges();
    domSel.addRange(nextRange);
  }

  const serializedVal = nextText.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>").trim();
  setCellValue(ctrl.data, target.row, target.col, serializedVal);
  commitTableToDoc(ctrl);
  return true;
}

/** 将弹窗确认后的超链接（或其他文本）回填到此前记录的表格单元格选区并立即渲染。 */
export function replaceTableCellTargetRange(
  target: TableCellTarget,
  replacement: string
): boolean {
  const ctrl = (target.root as TableDomRoot).__tableCtrl;
  if (!ctrl || ctrl.destroyed || !ctrl.tableEl.isConnected) return false;

  const raw = getCellValue(ctrl.data, target.row, target.col).replace(
    /<br\s*\/?>/gi,
    "\n"
  );
  let safeStart = Math.max(0, Math.min(target.start, raw.length));
  let safeEnd = Math.max(safeStart, Math.min(target.end, raw.length));
  if (
    target.selectedText &&
    raw.slice(safeStart, safeEnd) !== target.selectedText
  ) {
    const idx = raw.indexOf(target.selectedText);
    if (idx >= 0) {
      safeStart = idx;
      safeEnd = idx + target.selectedText.length;
    }
  }

  const nextPlain =
    raw.slice(0, safeStart) + replacement + raw.slice(safeEnd);
  const nextVal = nextPlain
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, "<br>")
    .trim();

  setCellValue(ctrl.data, target.row, target.col, nextVal);
  commitTableToDoc(ctrl);

  const cell = ctrl.tableEl.querySelector<HTMLElement>(
    `th[data-row="${target.row}"][data-col="${target.col}"], td[data-row="${target.row}"][data-col="${target.col}"]`
  );
  if (cell) {
    if (document.activeElement === cell) {
      cell.textContent = nextPlain;
      const domSel = window.getSelection();
      if (domSel && cell.firstChild && cell.firstChild.nodeType === 3) {
        const pos = Math.min(
          safeStart + replacement.length,
          (cell.firstChild.textContent ?? "").length
        );
        const r = document.createRange();
        r.setStart(cell.firstChild, pos);
        r.setEnd(cell.firstChild, pos);
        domSel.removeAllRanges();
        domSel.addRange(r);
      }
    } else {
      renderCellDisplay(cell, nextVal, ctrl.currentFile, ctrl.view);
    }
  }
  return true;
}

/**
 * 通用多行块级渲染组件（YAML Front Matter / Callout 提示框 / <details> 折叠卡片）：
 * 光标不在块内时用 markdown-it 渲染，并补跑公式渲染与本地图片路径重写。
 * 对于可折叠的 <details>，点 <summary> 正常折叠/展开，点右上角「编辑」或正文区进源码编辑。
 */
class RenderedBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
    readonly to: number,
    readonly kind: "table" | "frontmatter" | "callout" | "details",
    readonly currentFile: string,
    readonly onPreviewImage?: (payload: ImagePreviewPayload) => void
  ) {
    super();
  }

  eq(other: RenderedBlockWidget): boolean {
    return (
      other.source === this.source &&
      other.kind === this.kind &&
      other.from === this.from &&
      other.to === this.to &&
      other.currentFile === this.currentFile
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = `cm-lp-block-widget cm-lp-${this.kind}-widget markdown-body`;
    box.innerHTML = renderMarkdown(this.source);

    // 重写块内本地相对图片路径并绑定加载重测
    box.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
      const rawSrc = img.getAttribute("src") || "";
      img.dataset.rawSrc = rawSrc;
      img.title = img.alt
        ? `${img.alt}（点击查看大图，Alt+点击编辑源码）`
        : "点击查看大图（Alt+点击编辑源码）";
      if (this.currentFile && rawSrc) {
        img.src = resolveAssetSrc(this.currentFile, rawSrc);
      }
      bindImageRemeasure(img, view);
    });
    // 异步渲染表格/提示框/折叠块内部的公式
    if (box.querySelector(".math-inline, .math-block")) {
      void renderMath(box).then(() => {
        if (box.isConnected) view.requestMeasure();
      });
    }

    const enterEdit = () => {
      view.dispatch({
        selection: EditorSelection.cursor(this.from),
        scrollIntoView: true,
      });
      view.focus();
    };

    const hasDetails = Boolean(box.querySelector("details"));
    if (hasDetails) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "cm-lp-block-edit-btn";
      editBtn.textContent = "编辑";
      editBtn.title = "点击编辑源码";
      editBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        enterEdit();
      });
      box.appendChild(editBtn);
    } else {
      box.title = "点击编辑源码";
    }

    box.addEventListener("mousedown", (e) => {
      if (isScrollbarClick(e, box)) {
        e.stopPropagation();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey) return;
      if (target?.closest(".cm-lp-block-edit-btn")) return;
      // 可折叠卡片里点 summary 允许正常展开/收起，不抢焦点进源码
      if (hasDetails && target?.closest("summary")) return;
      if (
        e.button === 0 &&
        !e.altKey &&
        target instanceof HTMLImageElement &&
        this.onPreviewImage
      ) {
        e.preventDefault();
        e.stopPropagation();
        const imgs = Array.from(box.querySelectorAll<HTMLImageElement>("img"));
        const occIdx = imgs.indexOf(target);
        this.onPreviewImage(
          buildImagePreviewPayload(view.state, this.currentFile, {
            src: target.src,
            rawSrc: target.dataset.rawSrc || target.getAttribute("src") || "",
            alt: target.alt || "",
            blockFrom: this.from,
            blockTo: this.to,
            occIdx: occIdx >= 0 ? occIdx : undefined,
          })
        );
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      enterEdit();
    });
    return box;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const CALLOUT_LINE_RE =
  /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]([+-])?(?:[ \t]+.*)?$/i;

/** 拆分 FencedCode 块的语言标识与纯代码内容（自动剥离外层列表缩进）。 */
function parseFencedCode(raw: string, indent = ""): { lang: string; code: string } {
  const stripIndent = (line: string) =>
    indent && line.startsWith(indent) ? line.slice(indent.length) : line;
  const lines = raw.split(/\r?\n/).map(stripIndent);
  const openLine = lines[0] ?? "";
  const fenceMatch = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(openLine);
  const fenceChar = fenceMatch ? fenceMatch[1][0] : "`";
  const fenceLen = fenceMatch ? fenceMatch[1].length : 3;
  const lang = fenceMatch ? fenceMatch[2].toLowerCase() : "";
  const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
  const hasClosing = lines.length > 1 && closeRe.test(lines[lines.length - 1]);
  const bodyLines = lines.slice(1, hasClosing ? lines.length - 1 : lines.length);
  return { lang, code: bodyLines.join("\n") };
}

/** 校验块节点在文档中的行首缩进是否干净一致（位于引用块 > 内或与列表符号同行时返回 null，退回源码行）。 */
function resolveCleanBlockIndent(
  state: EditorState,
  nodeFrom: number,
  nodeTo: number,
  hasBlockquoteAncestor: boolean
): { blockFrom: number; indent: string } | null {
  if (hasBlockquoteAncestor) return null;
  const startLine = state.doc.lineAt(nodeFrom);
  if (nodeFrom === startLine.from) {
    return { blockFrom: nodeFrom, indent: "" };
  }
  const indent = state.sliceDoc(startLine.from, nodeFrom);
  if (!/^[ \t]+$/.test(indent)) return null;
  const endLine = state.doc.lineAt(nodeTo);
  for (let ln = startLine.number + 1; ln <= endLine.number; ln++) {
    const lineText = state.doc.line(ln).text;
    if (lineText.trim() && !lineText.startsWith(indent)) {
      return null;
    }
  }
  return { blockFrom: startLine.from, indent };
}

/** 扫描文档中独立的块级公式（$$...$$ / \[...\]）与 <details>...</details> 折叠块。 */
function scanExtraBlocks(
  state: EditorState,
  occupiedSorted: Span[]
): {
  from: number;
  to: number;
  kind: "math" | "details";
  payload: string;
}[] {
  const doc = state.doc;
  const out: {
    from: number;
    to: number;
    kind: "math" | "details";
    payload: string;
  }[] = [];

  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (spansOverlapSorted(occupiedSorted, line.from, line.to)) continue;
    const trimmed = line.text.trim();

    // 1) $$ ... $$ 或 \[ ... \]
    if (trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
      const open = trimmed.startsWith("$$") ? "$$" : "\\[";
      const close = open === "$$" ? "$$" : "\\]";
      const rest = trimmed.slice(open.length);
      if (rest.endsWith(close) && rest.length > close.length) {
        const expr = rest.slice(0, -close.length).trim();
        if (expr) {
          out.push({ from: line.from, to: line.to, kind: "math", payload: expr });
        }
        continue;
      }
      let endLn = -1;
      const bodyParts: string[] = [];
      if (rest.trim()) bodyParts.push(rest);
      for (let k = ln + 1; k <= doc.lines; k++) {
        const nextLine = doc.line(k);
        if (spansOverlapSorted(occupiedSorted, nextLine.from, nextLine.to)) break;
        const t = nextLine.text.trimEnd();
        if (t.endsWith(close)) {
          const tail = t.slice(0, -close.length);
          if (tail.trim()) bodyParts.push(tail);
          endLn = k;
          break;
        }
        bodyParts.push(nextLine.text);
      }
      if (endLn > ln) {
        const expr = bodyParts.join("\n").trim();
        if (expr) {
          out.push({
            from: line.from,
            to: doc.line(endLn).to,
            kind: "math",
            payload: expr,
          });
        }
        ln = endLn;
        continue;
      }
    }

    // 2) <details ...> ... </details>
    if (/^<details(?:\s|>)/i.test(trimmed)) {
      if (/<\/details>\s*$/i.test(trimmed)) {
        out.push({
          from: line.from,
          to: line.to,
          kind: "details",
          payload: line.text,
        });
        continue;
      }
      let endLn = -1;
      for (let k = ln + 1; k <= doc.lines; k++) {
        const nextLine = doc.line(k);
        if (spansOverlapSorted(occupiedSorted, nextLine.from, nextLine.to)) break;
        if (/<\/details>/i.test(nextLine.text)) {
          endLn = k;
          break;
        }
      }
      if (endLn > ln) {
        const to = doc.line(endLn).to;
        out.push({
          from: line.from,
          to,
          kind: "details",
          payload: state.sliceDoc(line.from, to),
        });
        ln = endLn;
      }
    }
  }

  return out;
}

/** 全量解析文档中的块级结构描述符（仅在文档内容、语法树或折叠区间变化时调用）。 */
function parseBlockDescriptors(
  state: EditorState,
  options: LivePreviewOptions
): BlockDescriptor[] {
  const descriptors: BlockDescriptor[] = [];
  const placedSpans: Span[] = [];
  const occupiedAll: Span[] = [];
  const currentFile = options.getCurrentFile();
  const rootDir = options.getRootDir ? options.getRootDir() : "";
  const theme = options.getTheme ? options.getTheme() : "light";

  const foldedSpans: Span[] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    foldedSpans.push({ from, to });
  });

  const addDescriptor = (
    from: number,
    to: number,
    widget: WidgetType,
    alwaysReplace = false,
    isAtomicTable = false
  ) => {
    if (
      from >= to ||
      spansOverlap(placedSpans, from, to) ||
      spansOverlapSorted(foldedSpans, from, to)
    ) {
      return;
    }
    placedSpans.push({ from, to });
    descriptors.push({ from, to, alwaysReplace, isAtomicTable, widget });
  };

  const fm = findFrontMatterRange(state);
  if (fm) {
    occupiedAll.push(fm);
    const src = state.sliceDoc(fm.from, fm.to);
    addDescriptor(
      fm.from,
      fm.to,
      new RenderedBlockWidget(
        src,
        fm.from,
        fm.to,
        "frontmatter",
        currentFile,
        options.onPreviewImage
      )
    );
  }

  const hasBlockquoteParent = (n: SyntaxNode): boolean => {
    for (let p = n.parent; p; p = p.parent) {
      if (p.name === "Blockquote") return true;
    }
    return false;
  };

  syntaxTree(state).iterate({
    enter(node) {
      if (fm && node.from < fm.to) return false;
      if (node.name === "FencedCode") {
        occupiedAll.push({ from: node.from, to: node.to });
        const aligned = resolveCleanBlockIndent(
          state,
          node.from,
          node.to,
          hasBlockquoteParent(node.node)
        );
        if (!aligned) return false;
        const raw = state.sliceDoc(aligned.blockFrom, node.to);
        const { lang, code } = parseFencedCode(raw, aligned.indent);
        if (lang === "mermaid") {
          addDescriptor(
            aligned.blockFrom,
            node.to,
            new MermaidBlockWidget(code, aligned.blockFrom, theme)
          );
        } else if (lang === "math" || lang === "latex") {
          addDescriptor(
            aligned.blockFrom,
            node.to,
            new MathBlockWidget(code.trim(), aligned.blockFrom)
          );
        } else {
          addDescriptor(
            aligned.blockFrom,
            node.to,
            new CodeBlockWidget(code, lang, aligned.blockFrom)
          );
        }
        return false;
      }
      if (node.name === "Table") {
        occupiedAll.push({ from: node.from, to: node.to });
        const aligned = resolveCleanBlockIndent(
          state,
          node.from,
          node.to,
          hasBlockquoteParent(node.node)
        );
        if (!aligned) return false;
        const src = state.sliceDoc(aligned.blockFrom, node.to);
        if (parseMarkdownTable(src)) {
          // 表格始终以原地可视化可编辑表格形态呈现，并加入 atomicRanges 防止光标落入隐藏源码
          addDescriptor(
            aligned.blockFrom,
            node.to,
            new EditableTableWidget(
              src,
              aligned.blockFrom,
              node.to,
              aligned.indent,
              currentFile,
              rootDir,
              options.onLocalLink,
              options.onTableShortcut,
              options.onPreviewImage
            ),
            true,
            true
          );
        } else {
          addDescriptor(
            aligned.blockFrom,
            node.to,
            new RenderedBlockWidget(
              src,
              aligned.blockFrom,
              node.to,
              "table",
              currentFile,
              options.onPreviewImage
            )
          );
        }
        return false;
      }
      if (node.name === "Blockquote") {
        if (hasBlockquoteParent(node.node)) return false;
        const firstLine = state.doc.lineAt(node.from);
        if (node.from === firstLine.from && CALLOUT_LINE_RE.test(firstLine.text)) {
          occupiedAll.push({ from: node.from, to: node.to });
          const src = state.sliceDoc(node.from, node.to);
          addDescriptor(
            node.from,
            node.to,
            new RenderedBlockWidget(
              src,
              node.from,
              node.to,
              "callout",
              currentFile,
              options.onPreviewImage
            )
          );
          return false;
        }
      }
      return undefined;
    },
  });

  occupiedAll.sort((a, b) => a.from - b.from);

  // 补充扫描块级公式 $$...$$ / \[...\] 与 <details> 折叠块
  for (const blk of scanExtraBlocks(state, occupiedAll)) {
    if (blk.kind === "math") {
      addDescriptor(blk.from, blk.to, new MathBlockWidget(blk.payload, blk.from));
    } else {
      addDescriptor(
        blk.from,
        blk.to,
        new RenderedBlockWidget(
          blk.payload,
          blk.from,
          blk.to,
          "details",
          currentFile,
          options.onPreviewImage
        )
      );
    }
  }

  descriptors.sort((a, b) => a.from - b.from);
  return descriptors;
}

/** 根据块描述符与当前光标选区物化块级装饰（纯选区移动时若无块跨越变化则直接复用旧值）。 */
function materializeBlockField(
  descriptors: BlockDescriptor[],
  selection: EditorSelection,
  prev?: BlockFieldValue
): BlockFieldValue {
  const collapsedMask: boolean[] = new Array(descriptors.length);
  let maskUnchanged = Boolean(prev && prev.descriptors === descriptors);
  for (let i = 0; i < descriptors.length; i++) {
    const d = descriptors[i];
    const collapsed =
      d.alwaysReplace || !selectionTouches(selection, d.from, d.to);
    collapsedMask[i] = collapsed;
    if (maskUnchanged && prev!.collapsedMask[i] !== collapsed) {
      maskUnchanged = false;
    }
  }
  if (maskUnchanged && prev) {
    return prev;
  }

  const spans: Span[] = [];
  const decoRanges: Range<Decoration>[] = [];
  const atomicRanges: Range<Decoration>[] = [];
  for (let i = 0; i < descriptors.length; i++) {
    if (!collapsedMask[i]) continue;
    const d = descriptors[i];
    spans.push({ from: d.from, to: d.to });
    const deco = Decoration.replace({ widget: d.widget, block: true }).range(
      d.from,
      d.to
    );
    decoRanges.push(deco);
    if (d.isAtomicTable) {
      atomicRanges.push(deco);
    }
  }

  return {
    descriptors,
    collapsedMask,
    spans,
    decorations: Decoration.set(decoRanges, true),
    atomicTables: Decoration.set(atomicRanges, true),
  };
}

/** 仅枚举 node 的直接子节点。 */
function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    out.push(c);
  }
  return out;
}

/** 在单行文本中扫描自定义行内格式（行内公式、==高亮==、<mark>、<u>、^上标^、~下标~、[^脚注]）。 */
function decorateCustomInlineOnLine(
  lineFrom: number,
  text: string,
  sel: EditorSelection,
  protectedSpans: Span[],
  ranges: Range<Decoration>[],
  addReplace: (from: number, to: number, deco: Decoration) => void
) {
  const isProtected = (from: number, to: number) =>
    spansOverlap(protectedSpans, from, to);

  // 1) 行内公式：$...$（避开货币金额误伤）与 \(...\)
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c) {
      // \( ... \)
      if (text.charCodeAt(i + 1) === 0x28) {
        let j = i + 2;
        let end = -1;
        while (j < text.length) {
          if (text.charCodeAt(j) === 0x5c && text.charCodeAt(j + 1) === 0x29) {
            end = j;
            break;
          }
          if (text.charCodeAt(j) === 0x5c) {
            j += 2;
            continue;
          }
          j++;
        }
        if (end > i + 2) {
          const absFrom = lineFrom + i;
          const absTo = lineFrom + end + 2;
          const expr = text.slice(i + 2, end).trim();
          if (expr && !isProtected(absFrom, absTo)) {
            if (!selectionTouches(sel, absFrom, absTo)) {
              addReplace(
                absFrom,
                absTo,
                Decoration.replace({ widget: new InlineMathWidget(expr, absFrom) })
              );
            }
            protectedSpans.push({ from: absFrom, to: absTo });
            i = end + 2;
            continue;
          }
        }
      }
      i += 2;
      continue;
    }

    if (ch === 0x24) {
      const next = text.charCodeAt(i + 1);
      if (next !== 0x24 && next !== 0x20 && next !== 0x09 && !Number.isNaN(next)) {
        let j = i + 1;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c === 0x5c) {
            j += 2;
            continue;
          }
          if (c === 0x24) break;
          j++;
        }
        if (j < text.length && j > i + 1) {
          const prev = text.charCodeAt(j - 1);
          const after = text.charCodeAt(j + 1);
          const digitAfter = after >= 0x30 && after <= 0x39;
          if (prev !== 0x20 && prev !== 0x09 && !digitAfter) {
            const absFrom = lineFrom + i;
            const absTo = lineFrom + j + 1;
            const expr = text.slice(i + 1, j);
            if (expr.trim() && !isProtected(absFrom, absTo)) {
              if (!selectionTouches(sel, absFrom, absTo)) {
                addReplace(
                  absFrom,
                  absTo,
                  Decoration.replace({
                    widget: new InlineMathWidget(expr, absFrom),
                  })
                );
              }
              protectedSpans.push({ from: absFrom, to: absTo });
              i = j + 1;
              continue;
            }
          }
        }
      }
    }
    i++;
  }

  // 2) ==高亮==
  const markRe = /(?<!=)==(?!\s|=)([^=\n]+?)(?<!\s)==(?!=)/g;
  for (const m of text.matchAll(markRe)) {
    const start = m.index ?? -1;
    if (start < 0) continue;
    const absFrom = lineFrom + start;
    const absTo = absFrom + m[0].length;
    if (isProtected(absFrom, absTo)) continue;
    ranges.push(Decoration.mark({ class: "cm-lp-mark" }).range(absFrom, absTo));
    if (!selectionTouches(sel, absFrom, absTo)) {
      addReplace(absFrom, absFrom + 2, Decoration.replace({}));
      addReplace(absTo - 2, absTo, Decoration.replace({}));
    }
  }

  // 3) <mark>...</mark> 与 <u>...</u>
  const tagPairs: { re: RegExp; openLen: number; closeLen: number; cls: string }[] = [
    { re: /<mark>([^<\n]+?)<\/mark>/gi, openLen: 6, closeLen: 7, cls: "cm-lp-mark" },
    { re: /<u>([^<\n]+?)<\/u>/gi, openLen: 3, closeLen: 4, cls: "cm-lp-underline" },
  ];
  for (const spec of tagPairs) {
    for (const m of text.matchAll(spec.re)) {
      const start = m.index ?? -1;
      if (start < 0) continue;
      const absFrom = lineFrom + start;
      const absTo = absFrom + m[0].length;
      if (isProtected(absFrom, absTo)) continue;
      ranges.push(Decoration.mark({ class: spec.cls }).range(absFrom, absTo));
      if (!selectionTouches(sel, absFrom, absTo)) {
        addReplace(absFrom, absFrom + spec.openLen, Decoration.replace({}));
        addReplace(absTo - spec.closeLen, absTo, Decoration.replace({}));
      }
    }
  }

  // 4) ^上标^ 与 ~下标~（避开 ~~ 删除线与含空格文本）
  const supRe = /(?<!\^)\^([^\s^]+)\^(?!\^)/g;
  for (const m of text.matchAll(supRe)) {
    const start = m.index ?? -1;
    if (start < 0) continue;
    const absFrom = lineFrom + start;
    const absTo = absFrom + m[0].length;
    if (isProtected(absFrom, absTo)) continue;
    ranges.push(Decoration.mark({ class: "cm-lp-sup" }).range(absFrom, absTo));
    if (!selectionTouches(sel, absFrom, absTo)) {
      addReplace(absFrom, absFrom + 1, Decoration.replace({}));
      addReplace(absTo - 1, absTo, Decoration.replace({}));
    }
  }

  const subRe = /(?<!~)~([^\s~]+)~(?!~)/g;
  for (const m of text.matchAll(subRe)) {
    const start = m.index ?? -1;
    if (start < 0) continue;
    const absFrom = lineFrom + start;
    const absTo = absFrom + m[0].length;
    if (isProtected(absFrom, absTo)) continue;
    ranges.push(Decoration.mark({ class: "cm-lp-sub" }).range(absFrom, absTo));
    if (!selectionTouches(sel, absFrom, absTo)) {
      addReplace(absFrom, absFrom + 1, Decoration.replace({}));
      addReplace(absTo - 1, absTo, Decoration.replace({}));
    }
  }

  // 5) 脚注引用 [^id]（跳过脚注定义行首 [^id]:）
  const fnRe = /\[\^([^\]\s]+)\](?!:)/g;
  for (const m of text.matchAll(fnRe)) {
    const start = m.index ?? -1;
    if (start < 0) continue;
    const absFrom = lineFrom + start;
    const absTo = absFrom + m[0].length;
    if (isProtected(absFrom, absTo)) continue;
    ranges.push(
      Decoration.mark({ class: "cm-lp-footnote-ref" }).range(absFrom, absTo)
    );
  }
}

/** 构建行内与单行实时预览装饰（按 visibleRanges 遍历，复用 blockField 区间）。 */
function buildInlineDecorations(
  view: EditorView,
  options: LivePreviewOptions,
  blockField: StateField<BlockFieldValue>
): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const sel = state.selection;
  const ranges: Range<Decoration>[] = [];
  const fm = findFrontMatterRange(state);
  const blockedSpans = state.field(blockField).spans;

  // 防止任何两个 Decoration.replace 发生重叠，且严格禁止 ViewPlugin 产出跨换行符的替换装饰（CM6 硬约束）
  const usedReplaces: Span[] = [];
  const addReplace = (from: number, to: number, deco: Decoration) => {
    if (from >= to) return;
    if (doc.lineAt(from).number !== doc.lineAt(to).number) return;
    for (const u of usedReplaces) {
      if (from < u.to && to > u.from) return;
    }
    usedReplaces.push({ from, to });
    ranges.push(deco.range(from, to));
  };

  // 去重同一行同一 class 的行装饰与标题折叠按钮
  const decoratedLines = new Set<string>();
  const decoratedFoldLines = new Set<number>();
  const addLineClass = (lineFrom: number, cls: string) => {
    const key = `${lineFrom}:${cls}`;
    if (decoratedLines.has(key)) return;
    decoratedLines.add(key);
    ranges.push(Decoration.line({ class: cls }).range(lineFrom));
  };

  // 收集不应做自定义正则扫描的区域（代码块、行内代码、链接、图片、URL、FrontMatter）
  const protectedSpans: Span[] = [...blockedSpans];
  if (fm) protectedSpans.push(fm);

  // 记录可视行内列表缩进、列表项间距与引用块位置，遍历结束后合并输出单条行样式
  interface LineLayoutMeta {
    listIndentEm?: number;
    listHangEm?: number;
    listItemGap?: boolean;
    hideLeadingIndentChars?: number;
    isQuote?: boolean;
    isQuoteFirst?: boolean;
    isQuoteLast?: boolean;
  }
  const lineLayout = new Map<number, LineLayoutMeta>();
  const getLayout = (ln: number): LineLayoutMeta => {
    let m = lineLayout.get(ln);
    if (!m) {
      m = {};
      lineLayout.set(ln, m);
    }
    return m;
  };
  const fencedCodeLines = new Set<number>();

  const tree = syntaxTree(state);
  const currentFile = options.getCurrentFile();

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    const visStartLn = doc.lineAt(vFrom).number;
    const visEndLn = doc.lineAt(vTo).number;
    tree.iterate({
      from: vFrom,
      to: vTo,
      enter(nodeRef) {
        const { name, from, to } = nodeRef;

        // YAML Front Matter 内（展开编辑态时）只标轻微底色，不按 Markdown 标题解析
        if (fm && from < fm.to) {
          if (name === "Document") return undefined;
          const startLine = doc.lineAt(Math.max(from, fm.from)).number;
          const endLine = doc.lineAt(Math.min(to, fm.to)).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            addLineClass(doc.line(ln).from, "cm-lp-frontmatter-line");
          }
          return false;
        }

        if (isInsideSpans(blockedSpans, from, to)) return false;

        // 1) 代码块（处于光标编辑展开态时）：逐行加底色与等宽字体
        if (name === "FencedCode") {
          protectedSpans.push({ from, to });
          const startLn = doc.lineAt(from).number;
          const endLn = doc.lineAt(to).number;
          for (let ln = startLn; ln <= endLn; ln++) {
            fencedCodeLines.add(ln);
            const line = doc.line(ln);
            let cls = "cm-lp-codeblock-line";
            if (ln === startLn) cls += " cm-lp-codeblock-first";
            if (ln === endLn) cls += " cm-lp-codeblock-last";
            addLineClass(line.from, cls);
          }
          return false;
        }

        // 2) 标题 H1–H6（附带左侧章节折叠箭头）
        if (name.startsWith("ATXHeading")) {
          const level = Number(name.slice("ATXHeading".length)) || 1;
          const line = doc.lineAt(from);
          addLineClass(line.from, `cm-lp-heading cm-lp-h${level}`);
          if (!decoratedFoldLines.has(line.number)) {
            const isFolded = Boolean(findFoldedRangeAtLineEnd(state, line.to));
            if (isFolded || computeHeadingFoldRange(state, line.number)) {
              decoratedFoldLines.add(line.number);
              ranges.push(
                Decoration.widget({
                  widget: new HeadingFoldWidget(line.number, isFolded),
                  side: -1,
                }).range(line.from)
              );
            }
          }
          const lineActive = selectionTouches(sel, line.from, line.to);
          if (!lineActive) {
            const marks = directChildren(nodeRef.node).filter(
              (c) => c.name === "HeaderMark"
            );
            for (const m of marks) {
              if (m.from === from) {
                const afterSpace =
                  doc.sliceString(m.to, Math.min(m.to + 1, line.to)) === " "
                    ? m.to + 1
                    : m.to;
                addReplace(m.from, afterSpace, Decoration.replace({}));
              } else {
                const beforeSpace =
                  m.from > line.from &&
                  doc.sliceString(m.from - 1, m.from) === " "
                    ? m.from - 1
                    : m.from;
                addReplace(beforeSpace, m.to, Decoration.replace({}));
              }
            }
          }
          return undefined;
        }

        // 3) 引用块（记录起止行，稍后与列表缩进合并渲染）
        if (name === "Blockquote") {
          const startLn = doc.lineAt(from).number;
          const endLn = doc.lineAt(to).number;
          const clampedStart = Math.max(startLn, visStartLn);
          const clampedEnd = Math.min(endLn, visEndLn);
          for (let ln = clampedStart; ln <= clampedEnd; ln++) {
            const line = doc.line(ln);
            if (isInsideSpans(blockedSpans, line.from, line.to)) continue;
            const meta = getLayout(ln);
            meta.isQuote = true;
            if (ln === startLn) meta.isQuoteFirst = true;
            if (ln === endLn) meta.isQuoteLast = true;
          }
          return undefined;
        }
        if (name === "QuoteMark") {
          const line = doc.lineAt(from);
          if (!selectionTouches(sel, line.from, line.to)) {
            const afterSpace =
              doc.sliceString(to, Math.min(to + 1, line.to)) === " "
                ? to + 1
                : to;
            addReplace(from, afterSpace, Decoration.replace({}));
          }
          return false;
        }

        // 4) 分割线
        if (name === "HorizontalRule") {
          const line = doc.lineAt(from);
          if (!selectionTouches(sel, line.from, line.to)) {
            addReplace(from, to, Decoration.replace({ widget: new HrWidget() }));
          }
          return false;
        }

        // 5) 列表项（悬挂缩进、条目间距、无序圆点 & 任务复选框）
        if (name === "ListItem") {
          let depth = 0;
          let cur: typeof nodeRef.node | null = nodeRef.node;
          while (cur) {
            if (cur.name === "ListItem") depth++;
            cur = cur.parent;
          }
          const startLn = doc.lineAt(from).number;
          const endLn = doc.lineAt(to).number;
          const firstLine = doc.line(startLn);
          const listMatch = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)/.exec(
            firstLine.text
          );
          const isOrdered = Boolean(listMatch && /^\d/.test(listMatch[2]));
          const orderedDigits =
            isOrdered && listMatch
              ? listMatch[2].replace(/\D/g, "").length
              : 0;
          const hangEm = isOrdered
            ? Math.max(1.45, 0.95 + orderedDigits * 0.5)
            : 1.2;
          const baseEm = (depth - 1) * 1.5;
          const contentIndentEm = Number((baseEm + hangEm).toFixed(2));
          const isNonFirstSibling = Boolean(
            nodeRef.node.prevSibling?.name === "ListItem"
          );

          const clampedStart = Math.max(startLn, visStartLn);
          const clampedEnd = Math.min(endLn, visEndLn);
          for (let ln = clampedStart; ln <= clampedEnd; ln++) {
            const line = doc.line(ln);
            if (!line.text.trim()) continue;
            if (isInsideSpans(blockedSpans, line.from, line.to)) continue;
            const meta = getLayout(ln);
            meta.listIndentEm = contentIndentEm;
            if (ln === startLn) {
              meta.listHangEm = hangEm;
              meta.listItemGap = isNonFirstSibling;
              const leadLen = listMatch ? listMatch[1].length : 0;
              meta.hideLeadingIndentChars = depth > 1 ? leadLen : 0;
            } else {
              meta.listHangEm = undefined;
              const leadSpaces = /^[ \t]+/.exec(line.text);
              meta.hideLeadingIndentChars = leadSpaces
                ? leadSpaces[0].length
                : 0;
            }
          }
          return undefined;
        }
        if (name === "ListMark") {
          const parent = nodeRef.node.parent;
          const grand = parent?.parent;
          if (grand?.name === "BulletList") {
            const line = doc.lineAt(from);
            const lineActive = selectionTouches(sel, line.from, line.to);
            const hasTask = Boolean(
              parent && directChildren(parent).some((c) => c.name === "Task")
            );
            if (!lineActive) {
              if (hasTask) {
                const afterSpace =
                  doc.sliceString(to, Math.min(to + 1, line.to)) === " "
                    ? to + 1
                    : to;
                addReplace(from, afterSpace, Decoration.replace({}));
              } else {
                addReplace(
                  from,
                  to,
                  Decoration.replace({ widget: new BulletWidget() })
                );
              }
            }
          }
          return false;
        }
        if (name === "TaskMarker") {
          const line = doc.lineAt(from);
          if (!selectionTouches(sel, line.from, line.to)) {
            const raw = doc.sliceString(from, to);
            const checked = /^\[[xX]\]$/.test(raw);
            addReplace(
              from,
              to,
              Decoration.replace({
                widget: new CheckboxWidget(checked, from, to),
              })
            );
          }
          return false;
        }

        // 6) 行内样式：加粗 / 斜体 / 删除线 / 行内代码
        if (name === "StrongEmphasis") {
          ranges.push(Decoration.mark({ class: "cm-lp-strong" }).range(from, to));
          if (!selectionTouches(sel, from, to)) {
            for (const c of directChildren(nodeRef.node)) {
              if (c.name === "EmphasisMark") {
                addReplace(c.from, c.to, Decoration.replace({}));
              }
            }
          }
          return undefined;
        }
        if (name === "Emphasis") {
          ranges.push(Decoration.mark({ class: "cm-lp-em" }).range(from, to));
          if (!selectionTouches(sel, from, to)) {
            for (const c of directChildren(nodeRef.node)) {
              if (c.name === "EmphasisMark") {
                addReplace(c.from, c.to, Decoration.replace({}));
              }
            }
          }
          return undefined;
        }
        if (name === "Strikethrough") {
          ranges.push(Decoration.mark({ class: "cm-lp-strike" }).range(from, to));
          if (!selectionTouches(sel, from, to)) {
            for (const c of directChildren(nodeRef.node)) {
              if (c.name === "StrikethroughMark") {
                addReplace(c.from, c.to, Decoration.replace({}));
              }
            }
          }
          return undefined;
        }
        if (name === "InlineCode") {
          protectedSpans.push({ from, to });
          ranges.push(
            Decoration.mark({ class: "cm-lp-inline-code" }).range(from, to)
          );
          if (!selectionTouches(sel, from, to)) {
            for (const c of directChildren(nodeRef.node)) {
              if (c.name === "CodeMark") {
                addReplace(c.from, c.to, Decoration.replace({}));
              }
            }
          }
          return false;
        }

        // 7) 超链接：非光标处隐藏 [ 和 ](url)（跨行链接保持源码不隐藏标记，避免跨行 replace），Ctrl+点击跳转
        if (name === "Link") {
          protectedSpans.push({ from, to });
          const children = directChildren(nodeRef.node);
          const marks = children.filter((c) => c.name === "LinkMark");
          const urlNode = children.find((c) => c.name === "URL");
          if (marks.length >= 2 && urlNode) {
            const openBracket = marks[0];
            const closeBracket = marks[1];
            const rawUrlText = doc.sliceString(urlNode.from, urlNode.to).trim();
            const urlText =
              rawUrlText.startsWith("<") && rawUrlText.endsWith(">")
                ? rawUrlText.slice(1, -1).trim()
                : rawUrlText;
            if (closeBracket.from > openBracket.to) {
              ranges.push(
                Decoration.mark({
                  class: "cm-lp-link",
                  attributes: {
                    "data-href": urlText,
                    title: `${urlText} (Ctrl+点击打开)`,
                  },
                }).range(openBracket.to, closeBracket.from)
              );
            }
            const singleLine = doc.lineAt(from).number === doc.lineAt(to).number;
            if (singleLine && !selectionTouches(sel, from, to)) {
              addReplace(openBracket.from, openBracket.to, Decoration.replace({}));
              addReplace(closeBracket.from, to, Decoration.replace({}));
            }
          }
          return false;
        }

        // 8) 图片：单行且非光标行直接渲染本地/网络图片（跨行图片语法回退源码防崩溃），点击回源码行编辑
        if (name === "Image") {
          protectedSpans.push({ from, to });
          const line = doc.lineAt(from);
          const singleLine = line.number === doc.lineAt(to).number;
          if (singleLine && !selectionTouches(sel, line.from, line.to)) {
            const raw = doc.sliceString(from, to);
            const urlNode = directChildren(nodeRef.node).find(
              (c) => c.name === "URL"
            );
            const rawUrlNodeText = urlNode
              ? doc.sliceString(urlNode.from, urlNode.to).trim()
              : "";
            const rawUrl =
              rawUrlNodeText.startsWith("<") && rawUrlNodeText.endsWith(">")
                ? rawUrlNodeText.slice(1, -1).trim()
                : rawUrlNodeText;
            const altMatch = /^!\[([^\]]*)\]/.exec(raw);
            const alt = altMatch ? altMatch[1] : "";
            if (rawUrl) {
              const resolved = resolveAssetSrc(currentFile, rawUrl);
              addReplace(
                from,
                to,
                Decoration.replace({
                  widget: new ImageWidget(
                    resolved,
                    rawUrl,
                    alt,
                    from,
                    currentFile,
                    options.onPreviewImage
                  ),
                })
              );
            }
          }
          return false;
        }

        return undefined;
      },
    });

    // 补充扫描可视行内的扩展行内语法（公式 / ==高亮== / <mark> / <u> / ^上标^ / ~下标~ / [^脚注]）
    const startLn = doc.lineAt(vFrom).number;
    const endLn = doc.lineAt(vTo).number;
    for (let ln = startLn; ln <= endLn; ln++) {
      const line = doc.line(ln);
      if (!line.text || isInsideSpans(blockedSpans, line.from, line.to)) continue;
      decorateCustomInlineOnLine(
        line.from,
        line.text,
        sel,
        protectedSpans,
        ranges,
        addReplace
      );
    }
  }

  // 合并输出列表缩进、条目间距与引用块行样式（保证同行样式不叠加冲突）
  for (const [ln, meta] of lineLayout) {
    if (fencedCodeLines.has(ln)) continue;
    const line = doc.line(ln);
    const lineActive = selectionTouches(sel, line.from, line.to);
    if (
      !lineActive &&
      meta.hideLeadingIndentChars &&
      meta.hideLeadingIndentChars > 0
    ) {
      addReplace(
        line.from,
        line.from + meta.hideLeadingIndentChars,
        Decoration.replace({})
      );
    }

    const classes: string[] = [];
    const styleParts: string[] = [];

    if (meta.isQuote) {
      classes.push("cm-lp-quote-line");
      if (meta.isQuoteFirst) classes.push("cm-lp-quote-first");
      if (meta.isQuoteLast) classes.push("cm-lp-quote-last");
      if (meta.listIndentEm && meta.listIndentEm > 0) {
        styleParts.push(`margin-left:${meta.listIndentEm}em`);
      }
    } else if (meta.listIndentEm && meta.listIndentEm > 0) {
      classes.push("cm-lp-list-line");
      if (meta.listItemGap) classes.push("cm-lp-list-item-gap");
      styleParts.push(`padding-left:${meta.listIndentEm}em`);
      if (meta.listHangEm && meta.listHangEm > 0) {
        styleParts.push(`text-indent:-${meta.listHangEm}em`);
      }
    }

    if (classes.length > 0 || styleParts.length > 0) {
      ranges.push(
        Decoration.line({
          class: classes.join(" ") || undefined,
          attributes: styleParts.length
            ? { style: styleParts.join(";") }
            : undefined,
        }).range(line.from)
      );
    }
  }

  return Decoration.set(ranges, true);
}

/** 创建完整的实时预览扩展（块级 StateField + 行内 ViewPlugin + 链接点击 + 阅读排版主题）。 */
export function createLivePreviewExtension(
  options: LivePreviewOptions
): Extension {
  const blockField = StateField.define<BlockFieldValue>({
    create(state) {
      const descriptors = parseBlockDescriptors(state, options);
      return materializeBlockField(descriptors, state.selection);
    },
    update(val, tr) {
      const structureChanged =
        tr.docChanged ||
        syntaxTree(tr.startState) !== syntaxTree(tr.state) ||
        foldedRanges(tr.startState) !== foldedRanges(tr.state);
      if (!structureChanged && !tr.selection) {
        return val;
      }
      const descriptors = structureChanged
        ? parseBlockDescriptors(tr.state, options)
        : val.descriptors;
      return materializeBlockField(
        descriptors,
        tr.state.selection,
        structureChanged ? undefined : val
      );
    },
    provide: (f) => [
      EditorView.decorations.from(f, (v) => v.decorations),
      EditorView.atomicRanges.of((view) => view.state.field(f).atomicTables),
    ],
  });

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildInlineDecorations(view, options, blockField);
      }
      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.startState.field(blockField) !== update.state.field(blockField) ||
          foldedRanges(update.startState) !== foldedRanges(update.state)
        ) {
          this.decorations = buildInlineDecorations(
            update.view,
            options,
            blockField
          );
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );

  // 让 Ctrl+Shift+[ / ] 等折叠快捷键也复用同一套章节折叠范围
  const headingFoldService = Prec.high(
    foldService.of((state, lineStart) =>
      computeHeadingFoldRange(state, state.doc.lineAt(lineStart).number)
    )
  );

  const linkHandler = EditorView.domEventHandlers({
    mousedown(e) {
      if (!(e.ctrlKey || e.metaKey)) return false;
      const target = e.target as HTMLElement | null;
      const linkEl = target?.closest<HTMLElement>(
        ".cm-lp-link, .cm-lp-block-widget a[href]"
      );
      const href = linkEl?.dataset.href ?? linkEl?.getAttribute("href") ?? "";
      if (!href) return false;
      e.preventDefault();
      e.stopPropagation();
      if (/^(https?:|mailto:|tel:)/i.test(href)) {
        void openUrl(href);
        return true;
      }
      const resolved = resolveLocalLinkTarget(options.getCurrentFile(), href);
      if (resolved && options.onLocalLink) {
        options.onLocalLink(resolved);
        return true;
      }
      return false;
    },
  });

  const liveTheme = Prec.high(
    EditorView.theme({
      "&": {
        backgroundColor: "var(--reader-bg, var(--bg))",
        color: "var(--fg)",
      },
      ".cm-gutters": {
        display: "none",
      },
      "&.cm-editor .cm-scroller": {
        fontFamily: "var(--reader-font-family, inherit)",
        fontSize: "var(--reader-font-size, 16px)",
        lineHeight: "var(--reader-line-height, 1.75)",
      },
      "&.cm-editor .cm-content": {
        flexGrow: "1",
        maxWidth: "var(--reader-max-width, 900px)",
        width: "100%",
        margin: "0 auto",
        padding: "32px 48px 80px",
      },
      ".cm-line": {
        padding: "0",
        margin: "0",
      },
      "&.cm-editor .cm-activeLine": {
        backgroundColor: "transparent !important",
      },
      ".cm-lp-heading": {
        position: "relative",
        fontWeight: "600",
        lineHeight: "1.35",
        paddingTop: "1.15em",
        paddingBottom: "0.35em",
        margin: "0",
        textDecoration: "none",
      },
      ".cm-lp-heading, .cm-lp-heading *": {
        textDecoration: "none !important",
      },
      ".cm-lp-fold-btn": {
        position: "absolute",
        left: "-24px",
        top: "1.15em",
        width: "24px",
        height: "1.35em",
        fontSize: "inherit",
        padding: "0",
        margin: "0",
        border: "none",
        backgroundColor: "transparent",
        color: "var(--fg-muted)",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        opacity: "0",
        transition: "opacity 0.14s, color 0.14s",
        userSelect: "none",
      },
      ".cm-lp-fold-btn svg": {
        transition: "transform 0.14s",
      },
      ".cm-lp-heading:hover .cm-lp-fold-btn, .cm-lp-fold-btn:hover, .cm-lp-fold-btn.folded": {
        opacity: "1",
      },
      ".cm-lp-fold-btn:hover": {
        color: "var(--fg)",
      },
      ".cm-lp-fold-btn.folded svg": {
        transform: "rotate(-90deg)",
      },
      ".cm-foldPlaceholder": {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "0 6px",
        margin: "0 0 0 6px",
        borderRadius: "4px",
        border: "1px solid var(--border)",
        backgroundColor: "var(--bg-code)",
        color: "var(--fg-muted)",
        fontSize: "0.68em",
        lineHeight: "1.45",
        verticalAlign: "middle",
        cursor: "pointer",
        userSelect: "none",
      },
      ".cm-foldPlaceholder:hover": {
        color: "var(--fg)",
        backgroundColor: "var(--bg-btn-hover)",
      },
      ".cm-lp-h1": {
        fontSize: "1.95em",
        borderBottom: "1px solid var(--border)",
        paddingBottom: "0.35em",
        margin: "0",
      },
      ".cm-lp-h2": {
        fontSize: "1.5em",
        borderBottom: "1px solid var(--border)",
        paddingBottom: "0.3em",
        margin: "0",
      },
      ".cm-lp-h3": { fontSize: "1.25em" },
      ".cm-lp-h4": { fontSize: "1.05em" },
      ".cm-lp-h5": { fontSize: "0.95em" },
      ".cm-lp-h6": { fontSize: "0.9em", color: "var(--fg-muted)" },
      ".cm-lp-strong": { fontWeight: "700" },
      ".cm-lp-em": { fontStyle: "italic" },
      ".cm-lp-strike": {
        textDecoration: "line-through",
        color: "var(--fg-muted)",
      },
      ".cm-lp-mark": {
        backgroundColor: "var(--mark-bg, #fff1a8)",
        padding: "0.05em 0.2em",
        borderRadius: "3px",
      },
      ".cm-lp-underline": {
        textDecoration: "underline",
        textUnderlineOffset: "2px",
      },
      ".cm-lp-sup": {
        verticalAlign: "super",
        fontSize: "0.78em",
        lineHeight: "0",
      },
      ".cm-lp-sub": {
        verticalAlign: "sub",
        fontSize: "0.78em",
        lineHeight: "0",
      },
      ".cm-lp-footnote-ref": {
        verticalAlign: "super",
        fontSize: "0.76em",
        color: "var(--link)",
        lineHeight: "0",
        padding: "0 1px",
      },
      ".cm-lp-inline-code": {
        backgroundColor: "var(--bg-code)",
        padding: "0.1em 0.35em",
        borderRadius: "4px",
        fontSize: "0.88em",
        fontFamily:
          'var(--editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace)',
      },
      ".cm-lp-link": {
        color: "var(--link)",
        textDecoration: "underline",
        textUnderlineOffset: "2px",
        cursor: "pointer",
      },
      ".cm-lp-bullet": {
        display: "inline-block",
        color: "var(--fg-muted)",
        fontWeight: "700",
        marginRight: "2px",
        userSelect: "none",
      },
      ".cm-lp-checkbox": {
        verticalAlign: "middle",
        marginRight: "6px",
        cursor: "pointer",
        accentColor: "var(--link)",
      },
      ".cm-lp-hr": {
        display: "inline-block",
        width: "100%",
        height: "0",
        borderTop: "1px solid var(--border)",
        verticalAlign: "middle",
        margin: "0",
      },
      ".cm-lp-list-item-gap": {
        paddingTop: "0.45em",
      },
      ".cm-lp-quote-line": {
        borderLeft: "3px solid var(--blockquote-border)",
        paddingLeft: "0.95em",
        color: "var(--blockquote-fg)",
      },
      ".cm-lp-quote-first": {
        paddingTop: "0.3em",
      },
      ".cm-lp-quote-last": {
        paddingBottom: "0.3em",
      },
      ".cm-lp-codeblock-line": {
        backgroundColor: "var(--bg-code)",
        fontFamily:
          'var(--editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace)',
        fontSize: "0.9em",
        paddingLeft: "14px",
        paddingRight: "14px",
      },
      ".cm-lp-codeblock-first": {
        borderTopLeftRadius: "6px",
        borderTopRightRadius: "6px",
        paddingTop: "6px",
      },
      ".cm-lp-codeblock-last": {
        borderBottomLeftRadius: "6px",
        borderBottomRightRadius: "6px",
        paddingBottom: "6px",
      },
      ".cm-lp-frontmatter-line": {
        backgroundColor: "var(--bg-code)",
        fontFamily:
          'var(--editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace)',
        fontSize: "0.86em",
        color: "var(--fg-muted)",
        paddingLeft: "12px",
      },
      ".cm-lp-image-wrap": {
        position: "relative",
        display: "inline-block",
        maxWidth: "100%",
        verticalAlign: "middle",
        padding: "6px 0",
        margin: "0",
      },
      ".cm-lp-image": {
        maxWidth: "100%",
        height: "auto",
        borderRadius: "4px",
        display: "block",
        cursor: "zoom-in",
        transition: "box-shadow 0.14s",
      },
      ".cm-lp-image-wrap:hover .cm-lp-image": {
        boxShadow: "0 2px 12px rgba(0, 0, 0, 0.12)",
      },
      ".cm-lp-image-actions": {
        position: "absolute",
        top: "12px",
        right: "6px",
        display: "inline-flex",
        alignItems: "center",
        gap: "3px",
        padding: "3px",
        borderRadius: "6px",
        backgroundColor: "rgba(18, 22, 28, 0.76)",
        backdropFilter: "blur(4px)",
        opacity: "0",
        pointerEvents: "none",
        transition: "opacity 0.14s",
        zIndex: "2",
      },
      ".cm-lp-image-wrap:hover .cm-lp-image-actions, .cm-lp-image-wrap.is-broken .cm-lp-image-actions": {
        opacity: "1",
        pointerEvents: "auto",
      },
      ".cm-lp-image-action": {
        border: "none",
        borderRadius: "4px",
        padding: "2px 7px",
        backgroundColor: "transparent",
        color: "#f0f3f8",
        fontSize: "11px",
        lineHeight: "1.45",
        cursor: "pointer",
        userSelect: "none",
      },
      ".cm-lp-image-action:hover": {
        backgroundColor: "rgba(255, 255, 255, 0.22)",
      },
      ".cm-lp-table-widget img, .cm-lp-block-widget img": {
        cursor: "zoom-in",
      },
      ".cm-lp-math-inline": {
        display: "inline-block",
        cursor: "pointer",
        padding: "0 2px",
      },
      ".cm-lp-math-block": {
        textAlign: "center",
        overflowX: "auto",
        padding: "16px 4px",
      },
      // 重要：CM6 的 measureVisibleLineHeights 只测 getBoundingClientRect().height，
      // 不计元素外层 margin；所有块级组件必须 margin:0 并用 padding 留白，避免点击光标偏移。
      ".cm-lp-block-widget": {
        position: "relative",
        margin: "0",
        padding: "8px 0",
        maxWidth: "none",
        cursor: "pointer",
      },
      ".cm-lp-block-widget > *": {
        marginTop: "0 !important",
        marginBottom: "0 !important",
      },
      ".cm-lp-table-widget": {
        cursor: "default",
      },
      ".cm-lp-table-widget .table-wrap": {
        margin: "0",
      },
      ".cm-lp-table-widget table": {
        margin: "0",
      },
      ".cm-lp-table-widget th, .cm-lp-table-widget td": {
        outline: "none",
        cursor: "text",
        minWidth: "48px",
        verticalAlign: "top",
      },
      ".cm-lp-table-widget th:empty::after, .cm-lp-table-widget td:empty::after": {
        content: '"\\00a0"',
        opacity: "0",
      },
      ".cm-lp-table-widget th:focus, .cm-lp-table-widget td:focus": {
        boxShadow: "inset 0 0 0 2px var(--link)",
        backgroundColor: "var(--reader-bg, var(--bg))",
        whiteSpace: "pre-wrap",
      },
      ".cm-lp-table-toolbar": {
        position: "absolute",
        top: "2px",
        right: "4px",
        zIndex: "4",
        display: "inline-flex",
        alignItems: "center",
        gap: "2px",
        padding: "2px 4px",
        borderRadius: "6px",
        border: "1px solid var(--border)",
        backgroundColor: "var(--shell-export-bg, var(--bg-toolbar))",
        boxShadow: "0 2px 8px rgba(0, 0, 0, 0.12)",
        opacity: "0",
        pointerEvents: "none",
        transition: "opacity 0.14s",
      },
      ".cm-lp-table-widget:hover .cm-lp-table-toolbar, .cm-lp-table-widget:focus-within .cm-lp-table-toolbar": {
        opacity: "1",
        pointerEvents: "auto",
      },
      ".cm-lp-table-btn": {
        fontSize: "11px",
        lineHeight: "1",
        padding: "3px 6px",
        border: "none",
        borderRadius: "4px",
        backgroundColor: "transparent",
        color: "var(--fg-muted)",
        cursor: "pointer",
        whiteSpace: "nowrap",
      },
      ".cm-lp-table-btn:hover": {
        backgroundColor: "var(--bg-btn-hover)",
        color: "var(--fg)",
      },
      ".cm-lp-block-edit-btn": {
        position: "absolute",
        top: "14px",
        right: "10px",
        fontSize: "11px",
        padding: "2px 7px",
        borderRadius: "4px",
        border: "1px solid var(--border)",
        backgroundColor: "var(--bg-btn)",
        color: "var(--fg-muted)",
        cursor: "pointer",
        opacity: "0",
        transition: "opacity 0.15s",
      },
      ".cm-lp-block-widget:hover .cm-lp-block-edit-btn": {
        opacity: "1",
      },
      ".cm-lp-code-card": {
        border: "1px solid var(--border)",
        borderRadius: "6px",
        overflow: "hidden",
        backgroundColor: "var(--bg-code)",
      },
      ".cm-lp-code-header": {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "4px 10px",
        borderBottom: "1px solid var(--border)",
        fontSize: "11px",
        color: "var(--fg-muted)",
        userSelect: "none",
      },
      ".cm-lp-code-lang": {
        fontFamily:
          'var(--editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace)',
        textTransform: "lowercase",
      },
      ".cm-lp-code-copy": {
        fontSize: "11px",
        padding: "2px 8px",
        borderRadius: "4px",
        border: "1px solid var(--border)",
        backgroundColor: "var(--bg-btn)",
        color: "var(--fg)",
        cursor: "pointer",
      },
      ".cm-lp-code-copy:hover": {
        backgroundColor: "var(--bg-btn-hover)",
      },
      ".cm-lp-code-copy.copied": {
        color: "var(--mdr-success, #1a7f37)",
        borderColor: "var(--mdr-success, #1a7f37)",
      },
      ".cm-lp-code-pre": {
        margin: "0",
        padding: "12px 14px",
        overflowX: "auto",
        fontFamily:
          'var(--editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace)',
        fontSize: "0.88em",
        lineHeight: "1.55",
        backgroundColor: "transparent",
      },
    })
  );

  return [headingFoldService, blockField, inlinePlugin, linkHandler, liveTheme];
}
