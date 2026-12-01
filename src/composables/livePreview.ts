/**
 * CodeMirror 6 实时预览（Obsidian Live Preview 风格）扩展：
 * - 非光标区域渲染为干净的阅读排版（标题字号、加粗/斜体/删除线/行内代码、
 *   链接隐藏 URL、内联本地图片预览、可勾选任务框、无序列表圆点、引用竖线、
 *   分割线、GFM 表格块、YAML Front Matter 卡片、代码块底色）；
 * - 光标进入对应行或行内语法区间时，自动展开原始 Markdown 符号供直接修改；
 * - 多行块级替换（Table / YAML Front Matter）走 StateField（满足 CM6 块级
 *   装饰约束），行内与单行装饰走 ViewPlugin 按 visibleRanges 增量构建。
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
import { renderMarkdown } from "./useMarkdown";
import { resolveAssetSrc, resolveRelativeDocLink } from "./useLinkRewriter";

type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"];

export interface LivePreviewOptions {
  /** 获取当前文档绝对路径（用于解析相对图片与相对链接）。 */
  getCurrentFile: () => string;
  /** Ctrl+点击文档内相对 .md/.html 链接时的跳转回调。 */
  onInternalLink?: (path: string, hash: string) => void;
}

interface Span {
  from: number;
  to: number;
}

/** 任一选区/光标是否与 [from, to] 有交集。 */
function selectionTouches(selection: EditorSelection, from: number, to: number): boolean {
  for (const r of selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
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

/**
 * 多行块级渲染组件（GFM 表格 / YAML Front Matter）：
 * 光标不在块内时用 markdown-it 渲染成干净表格；点击块任意处立即切回源码行编辑。
 */
class RenderedBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
    readonly kind: "table" | "frontmatter"
  ) {
    super();
  }

  eq(other: RenderedBlockWidget): boolean {
    return (
      other.source === this.source &&
      other.kind === this.kind &&
      other.from === this.from
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = `cm-lp-block-widget cm-lp-${this.kind}-widget markdown-body`;
    box.innerHTML = renderMarkdown(this.source);
    box.title = "点击编辑源码";
    box.addEventListener("mousedown", (e) => {
      // 允许用户按住 Ctrl 点表格里的链接，不抢焦点
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: EditorSelection.cursor(this.from),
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

/** 收集所有处于「已渲染替换态」（光标未接触）的块级区间（FrontMatter + Table）。 */
function collectCollapsedBlockSpans(state: EditorState): {
  spans: Span[];
  decorations: DecorationSet;
} {
  const spans: Span[] = [];
  const ranges: Range<Decoration>[] = [];
  const fm = findFrontMatterRange(state);
  if (fm && !selectionTouches(state.selection, fm.from, fm.to)) {
    const src = state.sliceDoc(fm.from, fm.to);
    spans.push(fm);
    ranges.push(
      Decoration.replace({
        widget: new RenderedBlockWidget(src, fm.from, "frontmatter"),
        block: true,
      }).range(fm.from, fm.to)
    );
  }

  syntaxTree(state).iterate({
    enter(node) {
      if (fm && node.from < fm.to) return false;
      if (node.name === "Table") {
        if (!selectionTouches(state.selection, node.from, node.to)) {
          const src = state.sliceDoc(node.from, node.to);
          spans.push({ from: node.from, to: node.to });
          ranges.push(
            Decoration.replace({
              widget: new RenderedBlockWidget(src, node.from, "table"),
              block: true,
            }).range(node.from, node.to)
          );
        }
        return false;
      }
      return undefined;
    },
  });

  return { spans, decorations: Decoration.set(ranges, true) };
}

/** 判断某位置是否落在任意已渲染块内（落在其中时跳过行内装饰，防重叠冲突）。 */
function isInsideSpans(spans: Span[], from: number, to: number): boolean {
  for (const s of spans) {
    if (from >= s.from && to <= s.to) return true;
  }
  return false;
}

/** 仅枚举 node 的直接子节点。 */
function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    out.push(c);
  }
  return out;
}

/** 构建行内与单行实时预览装饰（按 visibleRanges 遍历，保证大文档流畅）。 */
function buildInlineDecorations(
  view: EditorView,
  options: LivePreviewOptions
): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const sel = state.selection;
  const ranges: Range<Decoration>[] = [];
  const fm = findFrontMatterRange(state);

  // 收集当前被块级组件替换掉的区间，避免对这些区间重复生成行内装饰
  const blockedSpans: Span[] = [];
  if (fm && !selectionTouches(sel, fm.from, fm.to)) blockedSpans.push(fm);
  syntaxTree(state).iterate({
    enter(n) {
      if (fm && n.from < fm.to) return false;
      if (n.name === "Table" && !selectionTouches(sel, n.from, n.to)) {
        blockedSpans.push({ from: n.from, to: n.to });
        return false;
      }
      return undefined;
    },
  });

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

        // 1) 代码块：逐行加底色与等宽字体，内部跳过 Markdown 行内解析
        if (name === "FencedCode") {
          const startLn = doc.lineAt(from).number;
          const endLn = doc.lineAt(to).number;
          const active = selectionTouches(sel, from, to);
          for (let ln = startLn; ln <= endLn; ln++) {
            const line = doc.line(ln);
            let cls = "cm-lp-codeblock-line";
            if (ln === startLn) cls += " cm-lp-codeblock-first";
            if (ln === endLn) cls += " cm-lp-codeblock-last";
            if (!active && (ln === startLn || ln === endLn)) {
              cls += " cm-lp-codeblock-fence-dim";
            }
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
              // 隐藏开头的 "# "（包含紧随其后的单个空格）以及尾部闭合 "#"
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
            // 若该列表项含 Task，隐藏前面的 "- "，由 TaskMarker 渲染复选框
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
          const children = directChildren(nodeRef.node);
          const marks = children.filter((c) => c.name === "LinkMark");
          const urlNode = children.find((c) => c.name === "URL");
          if (marks.length >= 2 && urlNode) {
            const openBracket = marks[0];
            const closeBracket = marks[1];
            const urlText = doc.sliceString(urlNode.from, urlNode.to).trim();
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
  }

  return Decoration.set(ranges, true);
}

/** 创建完整的实时预览扩展（块级 StateField + 行内 ViewPlugin + 链接点击 + 阅读排版主题）。 */
export function createLivePreviewExtension(
  options: LivePreviewOptions
): Extension {
  const blockField = StateField.define<DecorationSet>({
    create(state) {
      return collectCollapsedBlockSpans(state).decorations;
    },
    update(deco, tr) {
      if (
        !tr.docChanged &&
        !tr.selection &&
        syntaxTree(tr.startState) === syntaxTree(tr.state)
      ) {
        return deco;
      }
      return collectCollapsedBlockSpans(tr.state).decorations;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildInlineDecorations(view, options);
      }
      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged
        ) {
          this.decorations = buildInlineDecorations(update.view, options);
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
      const linkEl = target?.closest<HTMLElement>(".cm-lp-link");
      const href = linkEl?.dataset.href;
      if (!href) return false;
      e.preventDefault();
      e.stopPropagation();
      if (/^https?:\/\//i.test(href)) {
        void openUrl(href);
        return true;
      }
      const resolved = resolveRelativeDocLink(options.getCurrentFile(), href);
      if (resolved && options.onInternalLink) {
        options.onInternalLink(resolved.path, resolved.hash);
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
      "&light .cm-activeLine, &dark .cm-activeLine, &.cm-editor .cm-activeLine": {
        backgroundColor: "transparent",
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
    ".cm-lp-codeblock-fence-dim": {
      color: "var(--fg-muted)",
      opacity: "0.45",
      fontSize: "0.78em",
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
    ".cm-lp-block-widget": {
      margin: "8px 0",
      padding: "0",
      maxWidth: "none",
      cursor: "pointer",
    },
    ".cm-lp-table-widget table": {
      margin: "4px 0",
    },
    })
  );

  return [blockField, inlinePlugin, linkHandler, liveTheme];
}
