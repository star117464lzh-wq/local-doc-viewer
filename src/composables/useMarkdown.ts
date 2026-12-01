/**
 * Markdown 渲染核心管线（模块级单例 markdown-it 实例）：
 *
 * - renderMarkdown: 源文本 → 净化后的 HTML（front matter 表格 + 正文）
 * - extractHeadings: 抽取标题树（目录面板用，渲染前就能拿到）
 * - renderMath / renderMermaid: 渲染后对 DOM 的后处理（KaTeX/Mermaid 均
 *   懒加载——动态 import，用不到就不进主包；改成静态导入会翻倍主包体积）
 *
 * 插件装配：anchor（标题锚点）、footnote、taskLists、emoji、mathPlugin
 * （自定义，见 mathPlugin.ts）。core ruler 给块级 token 打上
 * data-source-line，编辑↔预览的滚动同步全靠它。
 */

import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import type Renderer from "markdown-it/lib/renderer.mjs";
import type { Options } from "markdown-it";
import DOMPurify from "dompurify";
import { parse as parseYaml } from "yaml";
import anchor from "markdown-it-anchor";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import { full as emoji } from "markdown-it-emoji";
import mathPlugin from "./mathPlugin";
import { highlightCode } from "./highlightCore";

function escapeAttrValue(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const md: MarkdownIt = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: true,
});

// 代码块渲染：mermaid / math / latex 直接输出对应块级容器，其余走精简 highlightCore
md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const info = token.info ? md.utils.unescapeAll(token.info).trim() : "";
  const lang = info.split(/\s+/)[0]?.toLowerCase() ?? "";
  const sourceLine = token.attrGet("data-source-line");
  const lineAttr = sourceLine ? ` data-source-line="${escapeAttrValue(sourceLine)}"` : "";

  if (lang === "mermaid") {
    return `<div class="mermaid-block"${lineAttr}>${md.utils.escapeHtml(token.content)}</div>\n`;
  }
  if (lang === "math" || lang === "latex") {
    return `<div class="math-block" data-math="${escapeAttrValue(token.content.trim())}"${lineAttr}></div>\n`;
  }
  const langAttr = lang ? ` data-lang="${escapeAttrValue(lang)}"` : "";
  return `<pre class="hljs"${langAttr}${lineAttr}><code>${highlightCode(token.content, lang)}</code></pre>\n`;
};

// 扩展行内语法：==高亮==（兼容 <mark>）、^上标^、~下标~（避开 ~~ 删除线与含空白普通文本）
md.inline.ruler.after("emphasis", "mark_highlight", (state, silent) => {
  const start = state.pos;
  const max = state.posMax;
  if (
    start + 4 > max ||
    state.src.charCodeAt(start) !== 0x3d ||
    state.src.charCodeAt(start + 1) !== 0x3d ||
    state.src.charCodeAt(start + 2) === 0x3d
  ) {
    return false;
  }
  const afterOpen = state.src.charCodeAt(start + 2);
  if (afterOpen === 0x20 || afterOpen === 0x09 || afterOpen === 0x0a) return false;
  let pos = start + 2;
  while (pos + 1 < max) {
    if (state.src.charCodeAt(pos) === 0x5c) {
      pos += 2;
      continue;
    }
    if (
      state.src.charCodeAt(pos) === 0x3d &&
      state.src.charCodeAt(pos + 1) === 0x3d &&
      state.src.charCodeAt(pos + 2) !== 0x3d
    ) {
      break;
    }
    pos++;
  }
  if (pos + 1 >= max || pos <= start + 2) return false;
  const beforeClose = state.src.charCodeAt(pos - 1);
  if (beforeClose === 0x20 || beforeClose === 0x09 || beforeClose === 0x0a) return false;
  if (!silent) {
    const open = state.push("mark_open", "mark", 1);
    open.markup = "==";
    const oldPos = state.pos;
    const oldMax = state.posMax;
    state.pos = start + 2;
    state.posMax = pos;
    state.md.inline.tokenize(state);
    state.pos = oldPos;
    state.posMax = oldMax;
    const close = state.push("mark_close", "mark", -1);
    close.markup = "==";
  }
  state.pos = pos + 2;
  return true;
});

function registerDelimitedSubSup(
  ruleName: "sup_inline" | "sub_inline",
  charCode: number,
  tag: "sup" | "sub",
  markup: "^" | "~"
) {
  md.inline.ruler.after("emphasis", ruleName, (state, silent) => {
    const start = state.pos;
    const max = state.posMax;
    if (start + 2 >= max || state.src.charCodeAt(start) !== charCode) return false;
    // 排除双字符（如 ~~ 删除线）与开标记前同类字符
    if (state.src.charCodeAt(start + 1) === charCode) return false;
    if (start > 0 && state.src.charCodeAt(start - 1) === charCode) return false;
    let pos = start + 1;
    let found = false;
    while (pos < max) {
      const ch = state.src.charCodeAt(pos);
      if (ch === 0x5c) {
        pos += 2;
        continue;
      }
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        return false;
      }
      if (ch === charCode) {
        if (pos + 1 < max && state.src.charCodeAt(pos + 1) === charCode) {
          return false;
        }
        found = true;
        break;
      }
      pos++;
    }
    if (!found || pos === start + 1) return false;
    const content = state.src.slice(start + 1, pos).replace(/\\([~^\\])/g, "$1");
    if (!silent) {
      const open = state.push(`${tag}_open`, tag, 1);
      open.markup = markup;
      const text = state.push("text", "", 0);
      text.content = content;
      const close = state.push(`${tag}_close`, tag, -1);
      close.markup = markup;
    }
    state.pos = pos + 1;
    return true;
  });
}

registerDelimitedSubSup("sup_inline", 0x5e, "sup", "^");
registerDelimitedSubSup("sub_inline", 0x7e, "sub", "~");

// 标题锚点：slug 用 encodeURIComponent（中文标题也能生成合法 id）
md.use(anchor, {
  slugify: (s: string) =>
    encodeURIComponent(String(s).trim().toLowerCase().replace(/\s+/g, "-")),
  permalink: anchor.permalink.linkInsideHeader({
    symbol: "#",
    placement: "before",
    ariaHidden: true,
  }),
});
md.use(footnote);
md.use(taskLists, { enabled: true, label: true });
md.use(emoji);
md.use(mathPlugin);

// 给每个块级 token 记录源码行号（+1 转为 1-based；offset 来自 front matter
// 的行数，保证 front matter 之后的块行号对得上原文件）
md.core.ruler.push("source_line_attrs", (state) => {
  const offset = Number((state.env as { sourceLineOffset?: number }).sourceLineOffset || 0);
  for (const token of state.tokens) {
    if (token.nesting === 1 && token.map) {
      token.attrSet("data-source-line", String(token.map[0] + 1 + offset));
    }
  }
});

// GitHub / Obsidian 风格 Callout 提示框：
// 支持 > [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION]，
// 以及可折叠写法 > [!NOTE]- 标题（默认折叠）与 > [!NOTE]+ 标题（默认展开）。
const CALLOUT_LABELS: Record<string, { icon: string; title: string }> = {
  note: { icon: "ℹ", title: "Note" },
  tip: { icon: "💡", title: "Tip" },
  important: { icon: "✦", title: "Important" },
  warning: { icon: "⚠", title: "Warning" },
  caution: { icon: "⛔", title: "Caution" },
};
const CALLOUT_HEAD_RE =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]([+-])?(?:[ \t]+([^\r\n]*))?$/i;

md.core.ruler.push("callout_blocks", (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== "blockquote_open") continue;

    // 定位配对的 blockquote_close
    let depth = 1;
    let closeIdx = -1;
    for (let j = i + 1; j < tokens.length; j++) {
      if (tokens[j].type === "blockquote_open") depth++;
      else if (tokens[j].type === "blockquote_close") {
        depth--;
        if (depth === 0) {
          closeIdx = j;
          break;
        }
      }
    }
    if (closeIdx < 0) continue;

    // 要求首子块是段落，且首行匹配 [!TYPE]
    const pOpen = tokens[i + 1];
    const inline = tokens[i + 2];
    const pClose = tokens[i + 3];
    if (
      !pOpen ||
      pOpen.type !== "paragraph_open" ||
      !inline ||
      inline.type !== "inline" ||
      !inline.children ||
      !pClose ||
      pClose.type !== "paragraph_close"
    ) {
      continue;
    }

    const firstLine = inline.content.split(/\r?\n/)[0].trim();
    const match = CALLOUT_HEAD_RE.exec(firstLine);
    if (!match) continue;

    const kind = match[1].toLowerCase();
    const fold = match[2] || "";
    const meta = CALLOUT_LABELS[kind] ?? CALLOUT_LABELS.note;
    const titleText = (match[3] || "").trim() || meta.title;
    const sourceLine = tokens[i].attrGet("data-source-line");
    const lineAttr = sourceLine ? ` data-source-line="${escapeAttrValue(sourceLine)}"` : "";

    // 从 inline.children 移除首行（直到第一个 softbreak/hardbreak）
    const breakIdx = inline.children.findIndex(
      (c) => c.type === "softbreak" || c.type === "hardbreak"
    );
    let dropEmptyFirstParagraph = false;
    if (breakIdx >= 0) {
      inline.children = inline.children.slice(breakIdx + 1);
      if (inline.children.length === 0) dropEmptyFirstParagraph = true;
    } else {
      dropEmptyFirstParagraph = true;
    }

    const openHtml = new state.Token("html_block", "", 0);
    const closeHtml = new state.Token("html_block", "", 0);
    const safeTitle = md.utils.escapeHtml(titleText);
    if (fold) {
      const openAttr = fold === "+" ? " open" : "";
      openHtml.content = `<details class="md-callout md-callout-${kind}"${openAttr}${lineAttr}><summary class="md-callout-title"><span class="md-callout-icon">${meta.icon}</span><span>${safeTitle}</span></summary><div class="md-callout-body">\n`;
      closeHtml.content = `</div></details>\n`;
    } else {
      openHtml.content = `<div class="md-callout md-callout-${kind}"${lineAttr}><div class="md-callout-title"><span class="md-callout-icon">${meta.icon}</span><span>${safeTitle}</span></div><div class="md-callout-body">\n`;
      closeHtml.content = `</div></div>\n`;
    }

    tokens[i] = openHtml;
    tokens[closeIdx] = closeHtml;
    if (dropEmptyFirstParagraph) {
      tokens.splice(i + 1, 3);
    }
  }
});

// 保留顶层普通段落各行行首的手动缩进（Tab / 空格）：
// 标准 markdown-it 会在段落续行解析时剥离前导空白，导致用 Tab 分层但未加列表空格的
// 笔记在阅读模式下全部顶格。这里仅处理顶层段落，不影响列表、引用、表格和代码块。
md.core.ruler.push("preserve_paragraph_indent", (state) => {
  const srcLines = state.src.split(/\r?\n/);
  let containerDepth = 0;

  const makeIndentToken = (rawLine: string): Token | null => {
    const match = /^([ \t]+)/.exec(rawLine);
    if (!match) return null;
    let cols = 0;
    for (const ch of match[1]) {
      cols += ch === "\t" ? 4 : 1;
    }
    if (cols <= 0) return null;
    const widthEm = Number((cols * 0.5).toFixed(2));
    const tok = new state.Token("html_inline", "", 0);
    tok.content = `<span class="md-indent" style="display:inline-block;width:${widthEm}em"></span>`;
    return tok;
  };

  for (let i = 0; i < state.tokens.length; i++) {
    const token = state.tokens[i];
    if (
      token.type === "blockquote_open" ||
      token.type === "bullet_list_open" ||
      token.type === "ordered_list_open" ||
      token.type === "table_open"
    ) {
      containerDepth++;
      continue;
    }
    if (
      token.type === "blockquote_close" ||
      token.type === "bullet_list_close" ||
      token.type === "ordered_list_close" ||
      token.type === "table_close"
    ) {
      containerDepth = Math.max(0, containerDepth - 1);
      continue;
    }

    if (
      containerDepth === 0 &&
      token.type === "inline" &&
      token.children &&
      token.map &&
      i > 0 &&
      state.tokens[i - 1].type === "paragraph_open"
    ) {
      const [startLine, endLine] = token.map;
      const nextChildren: Token[] = [];
      let lineIdx = startLine;

      if (lineIdx < endLine && lineIdx < srcLines.length) {
        const firstIndent = makeIndentToken(srcLines[lineIdx]);
        if (firstIndent) nextChildren.push(firstIndent);
      }

      for (const child of token.children) {
        nextChildren.push(child);
        if (child.type === "softbreak" || child.type === "hardbreak") {
          lineIdx++;
          if (lineIdx < endLine && lineIdx < srcLines.length) {
            const indent = makeIndentToken(srcLines[lineIdx]);
            if (indent) nextChildren.push(indent);
          }
        }
      }
      token.children = nextChildren;
    }
  }
});

const defaultLinkOpen =
  md.renderer.rules.link_open ||
  function (
    tokens: Token[],
    idx: number,
    options: Options,
    _env: unknown,
    self: Renderer
  ): string {
    return self.renderToken(tokens, idx, options);
  };

// 外链强制新标签页打开 + noopener；站内 .md 链接保持原样
// （useLinkRewriter 会拦截并转成 loadFile）
md.renderer.rules.link_open = function (
  tokens: Token[],
  idx: number,
  options: Options,
  env: unknown,
  self: Renderer
): string {
  const token = tokens[idx];
  const hrefIdx = token.attrIndex("href");
  const href = hrefIdx >= 0 ? token.attrs![hrefIdx][1] : "";
  if (/^https?:\/\//i.test(href)) {
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

export interface Heading {
  level: number;
  text: string;
  id: string;
  /** 标题所在源码行（1-based）；编辑模式大纲定位/高亮靠它。 */
  line: number;
}

/** YAML front matter 解析结果（raw 原文 / body 去掉头部的正文 / 起始行号）。 */
interface FrontMatterBlock {
  raw: string;
  body: string;
  bodyStartLine: number;
  data: unknown;
  error: string;
}

/**
 * 拆分 YAML front matter：首行必须是 ---（容忍 BOM），到下一个 --- 为止。
 * 无 front matter 返回 null。YAML 解析失败不致命——记下 error 原样展示。
 */
function splitFrontMatter(source: string): FrontMatterBlock | null {
  const normalized = source.startsWith("\ufeff") ? source.slice(1) : source;
  const lines = normalized.split(/\r?\n/);
  if (lines[0] !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] !== "---") continue;
    const raw = lines.slice(1, i).join("\n");
    let data: unknown = null;
    let error = "";
    try {
      data = raw.trim() ? parseYaml(raw) : null;
    } catch (e: any) {
      error = String(e?.message ?? e);
    }
    return {
      raw,
      body: lines.slice(i + 1).join("\n"),
      bodyStartLine: i + 2,
      data,
      error,
    };
  }
  return null;
}

function escapeHtml(s: string): string {
  return md.utils.escapeHtml(s);
}

/** front matter 值 → 展示 HTML：数组渲染成列表，对象 JSON 序列化，标量转义。 */
function formatFrontMatterValue(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `<ul>${value.map((item) => `<li>${formatFrontMatterValue(item)}</li>`).join("")}</ul>`;
  }
  if (typeof value === "object") {
    return `<pre>${escapeHtml(JSON.stringify(value, null, 2))}</pre>`;
  }
  return escapeHtml(String(value));
}

/** front matter 渲染成键值表格（解析失败时展示 Error + 原文）。 */
function renderFrontMatter(block: FrontMatterBlock): string {
  const rows: string[] = [];
  if (block.error) {
    rows.push(
      `<tr><th>Error</th><td class="front-matter-error">${escapeHtml(block.error)}</td></tr>`
    );
    rows.push(`<tr><th>Raw</th><td><pre>${escapeHtml(block.raw)}</pre></td></tr>`);
  } else if (block.data && typeof block.data === "object" && !Array.isArray(block.data)) {
    for (const [key, value] of Object.entries(block.data as Record<string, unknown>)) {
      rows.push(`<tr><th>${escapeHtml(key)}</th><td>${formatFrontMatterValue(value)}</td></tr>`);
    }
  } else if (block.data != null) {
    rows.push(`<tr><th>Value</th><td>${formatFrontMatterValue(block.data)}</td></tr>`);
  } else {
    rows.push(`<tr><th>Raw</th><td><pre>${escapeHtml(block.raw)}</pre></td></tr>`);
  }
  return `<section class="front-matter" data-source-line="1"><div class="front-matter-title">YAML Front Matter</div><table><tbody>${rows.join("")}</tbody></table></section>`;
}

/** 抽取标题树（目录面板数据源）。锚点 id 复用 anchor 插件的 slug 规则。 */
export function extractHeadings(source: string): Heading[] {
  const block = splitFrontMatter(source);
  const body = block ? block.body : source;
  const env = { sourceLineOffset: block ? block.bodyStartLine - 1 : 0 };
  const tokens = md.parse(body, env);
  const headings: Heading[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "heading_open") {
      const idAttr = t.attrGet("id") || "";
      const level = parseInt(t.tag.slice(1), 10);
      const next = tokens[i + 1];
      const text = next && next.type === "inline" ? next.content : "";
      // 与 data-source-line 同一套换算：token.map 是正文内 0-based 行号
      const line = t.map ? t.map[0] + 1 + env.sourceLineOffset : 0;
      headings.push({ level, text, id: idAttr, line });
    }
  }
  return headings;
}

// DOMPurify 默认 URI 白名单不认 D:/... / D:\... 这类盘符绝对路径，会把
// href/src 整个剥掉（#36：盘符绝对链接点击无反应、绝对路径图片不显示）。
// 在其默认正则上仅插入「盘符+冒号+斜杠」分支（[a-z]:[\\/]），其余逐字符
// 保持同形——相对链接/锚点仍走原有分支放行，javascript: 等仍被拦截。
// 字符类里的 \- 不能去掉：写成 - 会把 .-: 解析成 ASCII 区间（0x2E–0x3A），
// 连 / 一起排除，sub/b.md 这类相对链接就被误杀了。
const ALLOWED_URI =
  // eslint-disable-next-line no-useless-escape -- 同 DOMPurify 默认正则原形
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix):|[a-z]:[\\/]|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

/** 仅渲染行内 Markdown（不含外层 <p>），供原地编辑表格单元格非编辑态展示。 */
export function renderMarkdownInline(source: string): string {
  const raw = md.renderInline(source);
  return DOMPurify.sanitize(raw, {
    ADD_ATTR: ["target", "data-math", "data-source-line", "data-lang", "open"],
    ALLOWED_URI_REGEXP: ALLOWED_URI,
  });
}

/**
 * 源文本 → HTML。front matter 单独渲染成表格，正文走 markdown-it，
 * 最后 DOMPurify 净化（白名单放行 target/data-math/data-source-line）。
 */
export function renderMarkdown(source: string): string {
  const block = splitFrontMatter(source);
  const body = block ? block.body : source;
  const offset = block ? block.bodyStartLine - 1 : 0;
  const rawFrontMatter = block ? renderFrontMatter(block) : "";
  const raw = rawFrontMatter + md.render(body, { sourceLineOffset: offset });
  return DOMPurify.sanitize(raw, {
    ADD_ATTR: ["target", "data-math", "data-source-line", "data-lang", "open"],
    ALLOWED_URI_REGEXP: ALLOWED_URI,
  });
}

// KaTeX 懒加载（单次加载后复用同一 Promise）
let katexLoading: Promise<any> | null = null;
async function loadKatex() {
  if (!katexLoading) {
    katexLoading = (async () => {
      const mod = await import("katex");
      await import("katex/dist/katex.min.css");
      return (mod as any).default ?? mod;
    })();
  }
  return katexLoading;
}

// Mermaid 懒加载（同上）
let mermaidLoading: Promise<any> | null = null;
async function loadMermaid() {
  if (!mermaidLoading) {
    mermaidLoading = (async () => {
      const mod = await import("mermaid");
      return (mod as any).default ?? mod;
    })();
  }
  return mermaidLoading;
}

/** 按当前主题初始化 Mermaid（主题切换后需 force 重渲染）。 */
function configureMermaid(mermaid: any): void {
  const isDark = document.documentElement.dataset.theme === "dark";
  mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? "dark" : "default",
    securityLevel: "strict",
    flowchart: { htmlLabels: false },
    class: { htmlLabels: false },
  });
}

/** KaTeX 后处理：把 .math-inline/.math-block 占位元素渲染成公式。 */
export async function renderMath(container: HTMLElement): Promise<void> {
  const inline = container.querySelectorAll<HTMLElement>(".math-inline");
  const block = container.querySelectorAll<HTMLElement>(".math-block");
  if (inline.length === 0 && block.length === 0) return;
  const katex = await loadKatex();
  inline.forEach((el) => {
    const expr = el.dataset.math ?? "";
    try {
      katex.render(expr, el, { throwOnError: false, displayMode: false });
    } catch {
      el.textContent = expr;
    }
  });
  block.forEach((el) => {
    const expr = el.dataset.math ?? "";
    try {
      katex.render(expr, el, { throwOnError: false, displayMode: true });
    } catch {
      el.textContent = expr;
    }
  });
}

// Mermaid 的标签内容按 HTML 规则序列化（foreignObject 里的 <br> 不闭合、&nbsp; 实体），
// 不是合法 XML，直接按 image/svg+xml 解析会失败；先归一化为 XML 兼容形式。
function toXmlSafeSvg(svg: string): string {
  return svg.replace(/<br\s*\/?>/gi, "<br/>").replace(/&nbsp;/gi, "&#160;");
}

/**
 * Mermaid SVG 净化：剥离 script 与事件属性/javascript: 链接。
 * 解析策略：先按 XML 解析；Chromium 失败时根元素是 <html> 包着
 * <parsererror>（要全局查找），此时退回 HTML 解析再序列化成良构 XML。
 * 返回空串表示完全无法解析（调用方保持占位不变）。
 */
function sanitizeMermaidSvg(svg: string): string {
  const parser = new globalThis.DOMParser();
  const xml = parser.parseFromString(toXmlSafeSvg(svg), "image/svg+xml");
  let root: Element | null = xml.documentElement;
  // Chromium 解析失败时根元素是 <html> 包着 <parsererror>，必须全局查找而非只看根节点。
  if (!root || xml.querySelector("parsererror")) {
    // 仍失败则退回 HTML 解析（能容忍一切 HTML 写法），再经 XMLSerializer 产出良构 XML。
    const html = parser.parseFromString(svg, "text/html");
    root = html.querySelector("svg");
    if (!root) return "";
  }
  root.querySelectorAll("script").forEach((n) => n.remove());
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const toStrip: { el: Element; name: string }[] = [];
  let current: Node | null = root;
  while (current) {
    const el = current as Element;
    if (el.attributes) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        if (
          name.startsWith("on") ||
          ((name === "href" || name === "xlink:href") && value.startsWith("javascript:"))
        ) {
          toStrip.push({ el, name: attr.name });
        }
      }
    }
    current = walker.nextNode();
  }
  toStrip.forEach(({ el, name }) => el.removeAttribute(name));
  return new globalThis.XMLSerializer().serializeToString(root);
}

let mermaidIdCounter = 0;
/**
 * Mermaid 后处理：把 .mermaid-block 占位渲染成 SVG。
 * - 原始代码存 dataset.mermaidSrc，主题切换 force 重渲染时用（innerHTML
 *   已被 SVG 覆盖）
 * - 默认跳过已渲染的块（mermaid-rendered 类标记）；force=true 全部重来
 * - 渲染失败展示错误文本（不中断其他块）
 */
export async function renderMermaid(
  container: HTMLElement,
  force = false
): Promise<void> {
  let blocks = Array.from(
    container.querySelectorAll<HTMLElement>(".mermaid-block")
  );
  if (!force) {
    blocks = blocks.filter((el) => !el.classList.contains("mermaid-rendered"));
  }
  if (blocks.length === 0) return;
  const mermaid = await loadMermaid();
  configureMermaid(mermaid);
  for (const el of blocks) {
    let code: string;
    if (el.dataset.mermaidSrc != null) {
      code = el.dataset.mermaidSrc;
    } else {
      code = el.textContent ?? "";
      el.dataset.mermaidSrc = code;
    }
    const id = `mermaid-${Date.now()}-${mermaidIdCounter++}`;
    try {
      const { svg } = await mermaid.render(id, code);
      el.innerHTML = sanitizeMermaidSvg(svg);
      el.classList.add("mermaid-rendered");
    } catch (e: any) {
      const pre = document.createElement("pre");
      pre.className = "mermaid-error";
      pre.textContent = `Mermaid: ${String(e?.message ?? e)}`;
      el.replaceChildren(pre);
      el.classList.add("mermaid-rendered");
    }
  }
}

/** 供实时预览复用的单公式渲染（按需懒加载 KaTeX，失败退回源码文本）。 */
export async function renderKatexToHtml(
  expr: string,
  displayMode: boolean
): Promise<string> {
  const katex = await loadKatex();
  try {
    return katex.renderToString(expr, {
      throwOnError: false,
      displayMode,
    });
  } catch {
    return escapeHtml(expr);
  }
}

/** 供实时预览复用的单个 Mermaid 图渲染（按需懒加载并净化 SVG）。 */
export async function renderMermaidToSvg(code: string): Promise<string> {
  const mermaid = await loadMermaid();
  configureMermaid(mermaid);
  const id = `mermaid-lp-${Date.now()}-${mermaidIdCounter++}`;
  const { svg } = await mermaid.render(id, code);
  return sanitizeMermaidSvg(svg);
}

const WORD_TOKEN_RE =
  /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]|[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;

/** 统计中文字数 + 英文/数字词数、不含空白字符数与行数（供状态栏展示）。 */
export function countTextStats(text: string): {
  words: number;
  charsNoSpace: number;
  lines: number;
} {
  if (!text) return { words: 0, charsNoSpace: 0, lines: 1 };
  const matches = text.match(WORD_TOKEN_RE);
  const words = matches ? matches.length : 0;
  let charsNoSpace = 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) lines++;
    else if (c !== 32 && c !== 9 && c !== 13 && c !== 0x3000) charsNoSpace++;
  }
  return { words, charsNoSpace, lines };
}

export function useMarkdown() {
  return {
    renderMarkdown,
    renderMath,
    renderMermaid,
    renderKatexToHtml,
    renderMermaidToSvg,
    extractHeadings,
  };
}
