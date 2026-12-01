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
import { syntaxTree } from "@codemirror/language";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  renderKatexToHtml,
  renderMarkdown,
  renderMath,
  renderMermaidToSvg,
} from "./useMarkdown";
import { highlightCode } from "./highlightCore";
import {
  resolveAssetSrc,
  resolveLocalLinkTarget,
  type ResolvedLocalLink,
} from "./useLinkRewriter";

type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"];

export interface LivePreviewOptions {
  /** 获取当前文档绝对路径（用于解析相对图片与相对链接）。 */
  getCurrentFile: () => string;
  /** 获取当前生效主题（用于 Mermaid 亮/暗配色缓存隔离）。 */
  getTheme?: () => "light" | "dark";
  /** Ctrl+点击文档内本地/本文/指定文本超链接时的统一跳转回调。 */
  onLocalLink?: (target: ResolvedLocalLink) => void;
}

interface Span {
  from: number;
  to: number;
}

interface BlockFieldValue {
  spans: Span[];
  decorations: DecorationSet;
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

function spansOverlap(spans: Span[], from: number, to: number): boolean {
  for (const s of spans) {
    if (from < s.to && to > s.from) return true;
  }
  return false;
}

function isInsideSpans(spans: Span[], from: number, to: number): boolean {
  for (const s of spans) {
    if (from >= s.from && to <= s.to) return true;
  }
  return false;
}

/** 检测文档开头是否存在标准 YAML Front Matter（第 1 行为 --- 到闭合 ---）。 */
function findFrontMatterRange(state: EditorState): Span | null {
  if (state.doc.lines < 3) return null;
  const first = state.doc.line(1);
  if (first.text.replace(/^\ufeff/, "") !== "---") return null;
  for (let n = 2; n <= state.doc.lines; n++) {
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

/** 内联图片预览组件（点击即把光标放回图片语法处编辑）。 */
class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly pos: number
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.pos === this.pos
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-lp-image-wrap";
    const img = document.createElement("img");
    img.className = "cm-lp-image";
    img.src = this.src;
    img.alt = this.alt;
    img.title = this.alt ? `${this.alt}（点击编辑图片语法）` : "点击编辑图片语法";
    img.loading = "lazy";
    wrap.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(this.pos),
        scrollIntoView: true,
      });
      view.focus();
    });
    wrap.appendChild(img);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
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
      });
    }
    box.addEventListener("mousedown", (e) => {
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
      void renderMermaidToSvg(this.code)
        .then((svg) => {
          if (svg) {
            setBoundedCache(mermaidSvgCache, cacheKey, svg);
            inner.innerHTML = svg;
          } else {
            inner.textContent = this.code;
          }
        })
        .catch((err: unknown) => {
          const pre = document.createElement("pre");
          pre.className = "mermaid-error";
          pre.textContent = `Mermaid: ${err instanceof Error ? err.message : String(err)}`;
          inner.replaceChildren(pre);
        });
    }

    box.addEventListener("mousedown", (e) => {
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
    wrap.appendChild(header);

    const pre = document.createElement("pre");
    pre.className = "cm-lp-code-pre hljs";
    pre.title = "点击编辑代码块";
    const codeEl = document.createElement("code");
    codeEl.innerHTML = highlightCode(this.code, this.lang);
    pre.appendChild(codeEl);
    wrap.appendChild(pre);

    wrap.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement | null)?.closest(".cm-lp-code-copy")) return;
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

/**
 * 通用多行块级渲染组件（GFM 表格 / YAML Front Matter / Callout 提示框 / <details> 折叠卡片）：
 * 光标不在块内时用 markdown-it 渲染，并补跑公式渲染与本地图片路径重写。
 * 对于可折叠的 <details>，点 <summary> 正常折叠/展开，点右上角「编辑」或正文区进源码编辑。
 */
class RenderedBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
    readonly kind: "table" | "frontmatter" | "callout" | "details",
    readonly currentFile: string
  ) {
    super();
  }

  eq(other: RenderedBlockWidget): boolean {
    return (
      other.source === this.source &&
      other.kind === this.kind &&
      other.from === this.from &&
      other.currentFile === this.currentFile
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = `cm-lp-block-widget cm-lp-${this.kind}-widget markdown-body`;
    box.innerHTML = renderMarkdown(this.source);

    // 重写块内本地相对图片路径
    if (this.currentFile) {
      box.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
        const rawSrc = img.getAttribute("src") || "";
        if (rawSrc) {
          img.src = resolveAssetSrc(this.currentFile, rawSrc);
        }
      });
    }
    // 异步渲染表格/提示框/折叠块内部的公式
    if (box.querySelector(".math-inline, .math-block")) {
      void renderMath(box);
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
      const target = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey) return;
      if (target?.closest(".cm-lp-block-edit-btn")) return;
      // 可折叠卡片里点 summary 允许正常展开/收起，不抢焦点进源码
      if (hasDetails && target?.closest("summary")) return;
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

/** 拆分 FencedCode 块的语言标识与纯代码内容。 */
function parseFencedCode(raw: string): { lang: string; code: string } {
  const lines = raw.split(/\r?\n/);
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

/** 扫描文档中独立的块级公式（$$...$$ / \[...\]）与 <details>...</details> 折叠块。 */
function scanExtraBlocks(
  state: EditorState,
  occupied: Span[]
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
    if (spansOverlap(occupied, line.from, line.to)) continue;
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
        if (spansOverlap(occupied, nextLine.from, nextLine.to)) break;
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
        if (spansOverlap(occupied, nextLine.from, nextLine.to)) break;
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

/** 收集所有处于「已渲染替换态」（光标未接触）的块级区间与装饰。 */
function collectCollapsedBlockSpans(
  state: EditorState,
  options: LivePreviewOptions
): BlockFieldValue {
  const spans: Span[] = [];
  const occupiedAll: Span[] = [];
  const ranges: Range<Decoration>[] = [];
  const currentFile = options.getCurrentFile();
  const theme = options.getTheme ? options.getTheme() : "light";

  const pushBlock = (from: number, to: number, widget: WidgetType) => {
    if (from >= to || spansOverlap(spans, from, to)) return;
    spans.push({ from, to });
    ranges.push(Decoration.replace({ widget, block: true }).range(from, to));
  };

  const fm = findFrontMatterRange(state);
  if (fm) {
    occupiedAll.push(fm);
    if (!selectionTouches(state.selection, fm.from, fm.to)) {
      const src = state.sliceDoc(fm.from, fm.to);
      pushBlock(
        fm.from,
        fm.to,
        new RenderedBlockWidget(src, fm.from, "frontmatter", currentFile)
      );
    }
  }

  syntaxTree(state).iterate({
    enter(node) {
      if (fm && node.from < fm.to) return false;
      if (node.name === "FencedCode") {
        occupiedAll.push({ from: node.from, to: node.to });
        if (!selectionTouches(state.selection, node.from, node.to)) {
          const raw = state.sliceDoc(node.from, node.to);
          const { lang, code } = parseFencedCode(raw);
          if (lang === "mermaid") {
            pushBlock(
              node.from,
              node.to,
              new MermaidBlockWidget(code, node.from, theme)
            );
          } else if (lang === "math" || lang === "latex") {
            pushBlock(
              node.from,
              node.to,
              new MathBlockWidget(code.trim(), node.from)
            );
          } else {
            pushBlock(
              node.from,
              node.to,
              new CodeBlockWidget(code, lang, node.from)
            );
          }
        }
        return false;
      }
      if (node.name === "Table") {
        occupiedAll.push({ from: node.from, to: node.to });
        if (!selectionTouches(state.selection, node.from, node.to)) {
          const src = state.sliceDoc(node.from, node.to);
          pushBlock(
            node.from,
            node.to,
            new RenderedBlockWidget(src, node.from, "table", currentFile)
          );
        }
        return false;
      }
      if (node.name === "Blockquote") {
        const firstLine = state.doc.lineAt(node.from).text;
        if (CALLOUT_LINE_RE.test(firstLine)) {
          occupiedAll.push({ from: node.from, to: node.to });
          if (!selectionTouches(state.selection, node.from, node.to)) {
            const src = state.sliceDoc(node.from, node.to);
            pushBlock(
              node.from,
              node.to,
              new RenderedBlockWidget(src, node.from, "callout", currentFile)
            );
            return false;
          }
        }
      }
      return undefined;
    },
  });

  // 补充扫描块级公式 $$...$$ / \[...\] 与 <details> 折叠块
  for (const blk of scanExtraBlocks(state, occupiedAll)) {
    if (selectionTouches(state.selection, blk.from, blk.to)) continue;
    if (blk.kind === "math") {
      pushBlock(blk.from, blk.to, new MathBlockWidget(blk.payload, blk.from));
    } else {
      pushBlock(
        blk.from,
        blk.to,
        new RenderedBlockWidget(blk.payload, blk.from, "details", currentFile)
      );
    }
  }

  return { spans, decorations: Decoration.set(ranges, true) };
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

  // 防止任何两个 Decoration.replace 发生重叠（CM6 硬约束）
  const usedReplaces: Span[] = [];
  const addReplace = (from: number, to: number, deco: Decoration) => {
    if (from >= to) return;
    for (const u of usedReplaces) {
      if (from < u.to && to > u.from) return;
    }
    usedReplaces.push({ from, to });
    ranges.push(deco.range(from, to));
  };

  // 去重同一行同一 class 的行装饰
  const decoratedLines = new Set<string>();
  const addLineClass = (lineFrom: number, cls: string) => {
    const key = `${lineFrom}:${cls}`;
    if (decoratedLines.has(key)) return;
    decoratedLines.add(key);
    ranges.push(Decoration.line({ class: cls }).range(lineFrom));
  };

  // 收集不应做自定义正则扫描的区域（代码块、行内代码、链接、图片、URL、FrontMatter）
  const protectedSpans: Span[] = [...blockedSpans];
  if (fm) protectedSpans.push(fm);

  const tree = syntaxTree(state);
  const currentFile = options.getCurrentFile();

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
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
            const line = doc.line(ln);
            let cls = "cm-lp-codeblock-line";
            if (ln === startLn) cls += " cm-lp-codeblock-first";
            if (ln === endLn) cls += " cm-lp-codeblock-last";
            addLineClass(line.from, cls);
          }
          return false;
        }

        // 2) 标题 H1–H6
        if (name.startsWith("ATXHeading")) {
          const level = Number(name.slice("ATXHeading".length)) || 1;
          const line = doc.lineAt(from);
          addLineClass(line.from, `cm-lp-heading cm-lp-h${level}`);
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

        // 3) 引用块
        if (name === "Blockquote") {
          const startLn = doc.lineAt(from).number;
          const endLn = doc.lineAt(to).number;
          for (let ln = startLn; ln <= endLn; ln++) {
            addLineClass(doc.line(ln).from, "cm-lp-quote-line");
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

        // 5) 列表项（无序圆点 & 任务复选框）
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

        // 7) 超链接：非光标处隐藏 [ 和 ](url)，Ctrl+点击跳转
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
            if (!selectionTouches(sel, from, to)) {
              addReplace(openBracket.from, openBracket.to, Decoration.replace({}));
              addReplace(closeBracket.from, to, Decoration.replace({}));
            }
          }
          return false;
        }

        // 8) 图片：非光标行直接渲染本地/网络图片，点击回源码行编辑
        if (name === "Image") {
          protectedSpans.push({ from, to });
          const line = doc.lineAt(from);
          if (!selectionTouches(sel, line.from, line.to)) {
            const raw = doc.sliceString(from, to);
            const urlNode = directChildren(nodeRef.node).find(
              (c) => c.name === "URL"
            );
            const rawUrl = urlNode
              ? doc.sliceString(urlNode.from, urlNode.to).trim()
              : "";
            const altMatch = /^!\[([^\]]*)\]/.exec(raw);
            const alt = altMatch ? altMatch[1] : "";
            if (rawUrl) {
              const resolved = resolveAssetSrc(currentFile, rawUrl);
              addReplace(
                from,
                to,
                Decoration.replace({
                  widget: new ImageWidget(resolved, alt, from),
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

  return Decoration.set(ranges, true);
}

/** 创建完整的实时预览扩展（块级 StateField + 行内 ViewPlugin + 链接点击 + 阅读排版主题）。 */
export function createLivePreviewExtension(
  options: LivePreviewOptions
): Extension {
  const blockField = StateField.define<BlockFieldValue>({
    create(state) {
      return collectCollapsedBlockSpans(state, options);
    },
    update(val, tr) {
      if (
        !tr.docChanged &&
        !tr.selection &&
        syntaxTree(tr.startState) === syntaxTree(tr.state)
      ) {
        return val;
      }
      return collectCollapsedBlockSpans(tr.state, options);
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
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
          update.viewportChanged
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
      "&.cm-editor .cm-line": {
        padding: "0",
      },
      "&.cm-editor .cm-activeLine": {
        backgroundColor: "transparent !important",
      },
      ".cm-lp-heading": {
        fontWeight: "600",
        lineHeight: "1.35",
        paddingTop: "0.75em",
        paddingBottom: "0.25em",
      },
      ".cm-lp-h1": {
        fontSize: "1.95em",
        borderBottom: "1px solid var(--border)",
        marginBottom: "0.35em",
      },
      ".cm-lp-h2": {
        fontSize: "1.5em",
        borderBottom: "1px solid var(--border)",
        marginBottom: "0.3em",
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
        margin: "0.6em 0",
      },
      ".cm-lp-quote-line": {
        borderLeft: "4px solid var(--blockquote-border)",
        paddingLeft: "1em",
        color: "var(--blockquote-fg)",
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
        display: "inline-block",
        maxWidth: "100%",
        verticalAlign: "middle",
        margin: "6px 0",
        cursor: "pointer",
      },
      ".cm-lp-image": {
        maxWidth: "100%",
        height: "auto",
        borderRadius: "4px",
        display: "block",
      },
      ".cm-lp-math-inline": {
        display: "inline-block",
        cursor: "pointer",
        padding: "0 2px",
      },
      ".cm-lp-math-block": {
        textAlign: "center",
        overflowX: "auto",
        padding: "8px 4px",
      },
      ".cm-lp-block-widget": {
        position: "relative",
        margin: "8px 0",
        padding: "0",
        maxWidth: "none",
        cursor: "pointer",
      },
      ".cm-lp-table-widget table": {
        margin: "4px 0",
      },
      ".cm-lp-block-edit-btn": {
        position: "absolute",
        top: "8px",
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
      ".cm-lp-code-widget": {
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

  return [blockField, inlinePlugin, linkHandler, liveTheme];
}
