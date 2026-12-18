<!--
  Markdown 编辑器：CodeMirror 6 集成。
  - 主题/只读/快捷键用 Compartment 动态重配（无需重建编辑器）
  - 快捷键（加粗/高亮/行内代码等）从 useShortcuts 的用户可改绑定生成，
    绑定变更时热更新 keymap
  - 内置 CodeMirror 查找/替换面板 + 自绘的「当前/总数」计数器
  - 顶部格式化工具栏（标题级别/行内格式/块级格式），可在阅读设置里关闭
  - 粘贴图片自动落盘到文档同目录 images/ 并插入相对链接
  对外（defineExpose）提供 App.vue 键盘分发用的接口：查找/替换/跳行/
  可视行定位与滚动（编辑↔预览切换的位置同步锚点）。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { basicSetup } from "codemirror";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Transaction,
  type ChangeSpec,
  type Extension,
  type SelectionRange,
} from "@codemirror/state";
import { EditorView, keymap, drawSelection } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { foldedRanges, syntaxTree, unfoldEffect } from "@codemirror/language";
import {
  closeSearchPanel,
  getSearchQuery,
  gotoLine,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
} from "@codemirror/search";
import { oneDark } from "@codemirror/theme-one-dark";
import { mkdir, writeFile } from "@tauri-apps/plugin-fs";
import { useShortcuts } from "../composables/useShortcuts";
import {
  createLivePreviewExtension,
  flushActiveTableEdit,
  focusTableFirstCellAt,
  readActiveTableCellSelection,
  replaceTableCellTargetRange,
  wrapActiveTableCellSelection,
  type ImagePreviewPayload,
  type TableCellTarget,
} from "../composables/livePreview";
import {
  buildSmartLinkPaste,
  extractSmartTableMarkdown,
} from "../composables/smartPaste";
import { countTextStats } from "../composables/useMarkdown";
import {
  getCodeLanguageExtension,
  type EditorLanguage,
} from "../composables/codeLanguages";
import type { ResolvedLocalLink } from "../composables/useLinkRewriter";

const props = defineProps<{
  modelValue: string;
  theme: "light" | "dark";
  /** 当前激活标签唯一标识（用于区分切标签与同标签重命名/另存为）。 */
  tabId?: string;
  readonly?: boolean;
  currentFile?: string;
  /** 当前打开的工作区根目录（用于智能粘贴本地路径时决定相对/绝对链接）。 */
  rootDir?: string;
  /** 编辑器高亮语言模式：markdown（默认）、html 或只读代码/配置语言。 */
  language?: EditorLanguage;
  /** 是否开启 Obsidian 式实时预览直编（仅 Markdown 模式生效）。 */
  livePreview?: boolean;
  /** 是否显示顶部格式化工具栏（阅读设置里可关，默认开）。 */
  showToolbar?: boolean;
}>();

export interface EditorCursorInfo {
  line: number;
  col: number;
  selectionLength: number;
  selectionWords: number;
}

const emit = defineEmits<{
  (e: "update:modelValue", value: string): void;
  (e: "ready"): void;
  (e: "toggle-mode"): void;
  /** 编辑区滚动/换文档后上报顶部可见源码行（1-based），驱动编辑态大纲高亮。 */
  (e: "scroll-line", line: number): void;
  /** 光标/选区变化时上报行列号与选中字数，驱动底部状态栏。 */
  (e: "cursor-info", info: EditorCursorInfo): void;
  /** 实时预览中 Ctrl+点击本地/本文/指定文本超链接时触发。 */
  (e: "local-link", target: ResolvedLocalLink): void;
  /** 唤起可视化插入超链接弹窗（浮条「链」、斜杠 /link 或 Ctrl+Shift+K）。 */
  (e: "open-link-dialog", payload: { text: string; from: number; to: number }): void;
  /** 粘贴图片落盘失败时上报错误消息给外层展示。 */
  (e: "paste-error", message: string): void;
  /** 实时预览点击图片时唤起内置图片灯箱。 */
  (e: "preview-image", payload: ImagePreviewPayload): void;
}>();

const shellRef = ref<HTMLElement | null>(null);
const host = ref<HTMLElement | null>(null);
// 自绘查找计数器状态（CM 自带面板没有这个信息，top 随面板实际高度动态计算）
const searchCounter = ref({ visible: false, current: 0, total: 0, top: 0 });
// 当前选区首行的标题级别（0=正文），驱动工具栏下拉回显
const currentHeading = ref(0);
// 实时预览划词浮条状态（仅非空选区显示）
const floatBar = ref({ visible: false, x: 0, y: 0 });
// 行首 "/" 斜杠快捷插模板菜单状态
const slashMenu = ref({
  visible: false,
  x: 0,
  y: 0,
  from: 0,
  to: 0,
  query: "",
  activeIdx: 0,
});
let view: EditorView | null = null;
let searchCounterTimer: number | null = null;
// 上次计数器计算时的查询指纹，内容/选区没变就跳过重算
let lastSearchKey = "";

// 六个 Compartment：主题/只读/快捷键/语法高亮语言/实时预览/内置词表的运行时热切换
const themeCompartment = new Compartment();
const editableCompartment = new Compartment();
const keymapCompartment = new Compartment();
const languageCompartment = new Compartment();
const livePreviewCompartment = new Compartment();
const phrasesCompartment = new Compartment();
const { t, locale } = useI18n();

// CodeMirror 6 内置面板中文词表（查找/替换、跳行与折叠提示）
const CM_ZH_PHRASES: Record<string, string> = {
  Find: "查找",
  Replace: "替换",
  next: "下一个",
  previous: "上一个",
  all: "全选",
  "match case": "区分大小写",
  regexp: "正则",
  "by word": "全字匹配",
  replace: "替换",
  "replace all": "全部替换",
  close: "关闭",
  "Go to line": "跳转到行",
  go: "跳转",
  "current match": "当前匹配",
  "on line": "位于第",
  "folded code": "已折叠内容",
  unfold: "展开",
  "Unfold line": "展开此行",
  "Unfolded lines": "已展开行",
  "Control character": "控制字符",
};

function phrasesExtension(): Extension {
  return locale.value === "zh-CN" ? EditorState.phrases.of(CM_ZH_PHRASES) : [];
}
const {
  getBinding,
  toCodeMirror,
  overrides,
  isEnabled,
  disabled,
  formatBinding,
  normalizeEvent,
} = useShortcuts();
// 让查找面板的「替换/全部替换」按钮显示出来（默认只搜不换）
const replacePanelTheme = EditorView.baseTheme({
  ".cm-panel.cm-search [name=replace]": {
    display: "inline-block",
  },
  ".cm-panel.cm-search [name=replaceAll]": {
    display: "inline-block",
  },
});

// 公共主题：背景、选区与搜索面板（实时预览与源码模式共用）
const editorCommonTheme = EditorView.theme({
  "&": {
    height: "100%",
    // 跟随阅读区自定义背景（未设置时 --reader-bg 自动回落到 --bg，#44）
    backgroundColor: "var(--reader-bg, var(--bg))",
    color: "var(--fg)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--editor-selection-bg, rgba(9, 105, 218, 0.3))",
  },
  ".cm-panel": {
    backgroundColor: "var(--bg-toolbar)",
    color: "var(--fg)",
    borderColor: "var(--border)",
  },
  ".cm-panel input": {
    backgroundColor: "var(--bg)",
    color: "var(--fg)",
    border: "1px solid var(--border)",
    borderRadius: "4px",
    outline: "none",
  },
  ".cm-panel button": {
    backgroundColor: "var(--bg-btn)",
    color: "var(--fg)",
    border: "1px solid var(--border)",
    borderRadius: "4px",
    cursor: "pointer",
  },
  ".cm-panel button:hover": {
    backgroundColor: "var(--bg-btn-hover)",
  },
  ".cm-search": {
    backgroundColor: "var(--bg-toolbar)",
    color: "var(--fg)",
    borderBottom: "1px solid var(--border)",
    padding: "6px 10px",
  },
  ".cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    marginRight: "8px",
    fontSize: "12px",
    cursor: "pointer",
  },
  ".cm-search button[name=close]": {
    border: "none",
    backgroundColor: "transparent",
    color: "var(--fg-muted)",
    padding: "2px 6px",
  },
  ".cm-search button[name=close]:hover": {
    backgroundColor: "var(--bg-btn-hover)",
    color: "var(--fg)",
  },
  ".cm-panel.cm-gotoLine": {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "6px 10px",
    borderTop: "1px solid var(--border)",
    fontSize: "13px",
  },
});

// 源码模式专属主题（等宽字体、行号栏、当前行高亮），实时预览模式下不启用
const sourceEditorTheme = EditorView.theme({
  ".cm-scroller": {
    fontFamily:
      'var(--editor-font-family, ui-monospace, SFMono-Regular, "JetBrains Mono", "Cascadia Code", Consolas, monospace)',
    fontSize: "var(--editor-font-size, 14px)",
    lineHeight: "1.65",
  },
  ".cm-content": {
    padding: "24px 0 80px",
  },
  ".cm-line": {
    padding: "0 16px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--editor-gutter-bg, var(--bg-toolbar))",
    color: "var(--fg-muted)",
    borderRight: "1px solid var(--border)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-active-line-bg, rgba(0, 0, 0, 0.03))",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--bg-active)",
    color: "var(--link)",
  },
});

function isMarkdownMode(): boolean {
  return !props.language || props.language === "markdown";
}

/** 主题扩展：暗色叠加 oneDark；实时预览模式不挂载源码等宽/当前行灰条样式。 */
function themeExtension(): Extension {
  const isLive = Boolean(props.livePreview) && isMarkdownMode();
  const base = isLive
    ? [editorCommonTheme]
    : [editorCommonTheme, sourceEditorTheme];
  return props.theme === "dark" ? [oneDark, ...base] : base;
}

function editableExtension(): Extension {
  return [
    EditorView.editable.of(!props.readonly),
    EditorState.readOnly.of(Boolean(props.readonly)),
  ];
}

function languageExtension(): Extension {
  if (props.language === "html") return html();
  if (props.language && props.language !== "markdown") {
    return getCodeLanguageExtension(props.language);
  }
  return markdown({ base: markdownLanguage });
}

function handleTableShortcut(e: KeyboardEvent): boolean {
  if (props.readonly || !isMarkdownMode()) return false;
  const combo = normalizeEvent(e);
  const hit = (id: string) => isEnabled(id) && combo === getBinding(id);
  if (hit("bold")) return wrapSelection("**");
  if (hit("italic")) return wrapSelection("*");
  if (hit("underline")) return wrapSelection("<u>", "</u>");
  if (hit("highlight")) return wrapSelection("==");
  if (hit("inline-code")) return wrapSelection("`");
  if (hit("insert-link")) {
    requestLinkDialog();
    return true;
  }
  return false;
}

function livePreviewExtension(): Extension {
  if (!props.livePreview || !isMarkdownMode()) return [];
  return createLivePreviewExtension({
    getCurrentFile: () => props.currentFile || "",
    getRootDir: () => props.rootDir || "",
    getTheme: () => props.theme,
    onLocalLink: (target) => emit("local-link", target),
    onTableShortcut: handleTableShortcut,
    onPreviewImage: (payload) => emit("preview-image", payload),
  });
}

/** 按顶部查找面板实际底边动态计算计数浮标纵向偏移，避免窄屏折行遮挡搜索栏。 */
function computeSearchCounterTop(): number {
  if (!shellRef.value || !host.value) return 78;
  const panel = host.value.querySelector<HTMLElement>(
    ".cm-panel.cm-search, .cm-panels-top"
  );
  if (panel) {
    const shellRect = shellRef.value.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    if (panelRect.height > 0) {
      return Math.round(panelRect.bottom - shellRect.top + 8);
    }
  }
  const toolbar = shellRef.value.querySelector<HTMLElement>(".format-toolbar");
  return toolbar ? toolbar.offsetHeight + 48 : 48;
}

function onShellResize() {
  if (searchCounter.value.visible) {
    searchCounter.value.top = computeSearchCounterTop();
  }
}

/** 查询指纹：搜索面板开合 + 查询参数 + 文档长度的组合，用于跳过无谓重算。 */
function searchKey(): string {
  if (!view) return "";
  if (!searchPanelOpen(view.state)) return "closed";
  const query = getSearchQuery(view.state);
  return JSON.stringify({
    search: query.search,
    caseSensitive: query.caseSensitive,
    literal: query.literal,
    regexp: query.regexp,
    wholeWord: query.wholeWord,
    valid: query.valid,
    docLength: view.state.doc.length,
  });
}

/**
 * 重算查找计数器（x/y）：全量遍历匹配游标统计 total；current 取与选区
 * 完全重合的匹配，否则退而取选区之后的第一个匹配。CM 面板没有提供
 * 这个信息，只能自己扫。
 */
function updateSearchCounter() {
  if (!view || !searchPanelOpen(view.state)) {
    lastSearchKey = "closed";
    searchCounter.value = { visible: false, current: 0, total: 0, top: 0 };
    return;
  }
  const key = searchKey();
  lastSearchKey = key;
  const query = getSearchQuery(view.state);
  if (!query.valid || !query.search) {
    searchCounter.value = { visible: false, current: 0, total: 0, top: 0 };
    return;
  }
  const selection = view.state.selection.main;
  const cursor = query.getCursor(view.state, 0, view.state.doc.length);
  let total = 0;
  let current = 0;
  let firstAfterSelection = 0;
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    total += 1;
    const match = next.value;
    if (match.from === selection.from && match.to === selection.to)
      current = total;
    if (!firstAfterSelection && match.from >= selection.from)
      firstAfterSelection = total;
  }
  if (!current) current = firstAfterSelection || (total ? 1 : 0);
  searchCounter.value = {
    visible: true,
    current,
    total,
    top: computeSearchCounterTop(),
  };
}

/** 80ms 防抖更新计数器；指纹没变且有选区时跳过（输入/移动光标场景）。 */
function scheduleSearchCounterUpdate(force = false) {
  if (!view) return;
  if (!force) {
    const nextKey = searchKey();
    if (nextKey === lastSearchKey && !view.state.selection.main.empty) return;
  }
  if (searchCounterTimer !== null) window.clearTimeout(searchCounterTimer);
  searchCounterTimer = window.setTimeout(() => {
    searchCounterTimer = null;
    updateSearchCounter();
  }, 80);
}

/** 打开查找面板后把焦点移到搜索输入框（CM 默认不聚焦）。 */
function focusSearchInput() {
  if (!view) return;
  window.requestAnimationFrame(() => {
    const root = view?.dom.parentElement ?? host.value;
    const input = root?.querySelector<HTMLInputElement>(
      '.cm-search [main-field="true"], .cm-search input[name="search"], .cm-search input'
    );
    input?.focus();
    input?.select();
    updateSearchCounter();
  });
}

// 过滤 searchKeymap 中与用户可配置 find / go-to-line 冲突的默认键（保留 F3 / Escape / Mod-d 等）
const filteredSearchKeymap = searchKeymap.filter(
  (b) => b.key !== "Mod-f" && b.key !== "Mod-g" && b.key !== "Mod-Alt-g"
);

/**
 * 构建格式化快捷键表（加粗/斜体/高亮/下划线/行内代码 + 模式切换/查找/替换/跳行）。
 * 绑定来自 useShortcuts（用户可在设置里改），Prec.highest 保证压过
 * basicSetup 自带的默认键；同时拦截 basicSetup 内置 searchKeymap 残留的未启用 Mod-f/Mod-g/Mod-Alt-g。
 */
function buildKeymap() {
  const isSourceOnly = !isMarkdownMode() || Boolean(props.readonly);
  const actions: { id: string; scope?: string; run: () => boolean }[] =
    isSourceOnly
      ? [
          {
            id: "find",
            scope: "editor search-panel",
            run: () => {
              openSearch();
              return true;
            },
          },
          ...(props.readonly
            ? []
            : [
                {
                  id: "replace",
                  scope: "editor search-panel",
                  run: () => {
                    openReplace();
                    return true;
                  },
                },
              ]),
          {
            id: "go-to-line",
            scope: "editor search-panel",
            run: () => {
              goToLine();
              return true;
            },
          },
        ]
      : [
        {
          id: "highlight",
          run: () => wrapSelection("=="),
        },
        { id: "bold", run: () => wrapSelection("**") },
        { id: "italic", run: () => wrapSelection("*") },
        { id: "underline", run: () => wrapSelection("<u>", "</u>") },
        { id: "inline-code", run: () => wrapSelection("`") },
        {
          id: "insert-link",
          run: () => {
            requestLinkDialog();
            return true;
          },
        },
        {
          id: "toggle-mode",
          run: () => {
            emit("toggle-mode");
            return true;
          },
        },
        {
          id: "find",
          scope: "editor search-panel",
          run: () => {
            openSearch();
            return true;
          },
        },
        {
          id: "replace",
          scope: "editor search-panel",
          run: () => {
            openReplace();
            return true;
          },
        },
        {
          id: "go-to-line",
          scope: "editor search-panel",
          run: () => {
            goToLine();
            return true;
          },
        },
      ];
  const bindings = actions
    .filter((a) => isEnabled(a.id))
    .map((a) => ({
      key: toCodeMirror(getBinding(a.id)),
      ...(a.scope ? { scope: a.scope } : {}),
      run: a.run,
    }));
  const claimedKeys = new Set(bindings.map((b) => b.key.toLowerCase()));
  for (const builtinKey of ["Mod-f", "Mod-g", "Mod-Alt-g"]) {
    if (!claimedKeys.has(builtinKey.toLowerCase())) {
      bindings.push({
        key: builtinKey,
        scope: "editor search-panel",
        run: () => true,
      });
    }
  }
  return Prec.highest(keymap.of(bindings));
}

// 记录当前 EditorState 对应的标签 ID、文件路径与最近一次向父组件同步的全文快照
let lastTabId = "";
let lastCurrentFile = "";
let lastEmittedDoc: string | null = null;

interface PendingPasteTracker {
  tabKey: string;
  from: number;
  to: number;
  aborted: boolean;
}
const pendingPastes = new Set<PendingPasteTracker>();

function abortPendingPastes() {
  pendingPastes.forEach((p) => {
    p.aborted = true;
  });
  pendingPastes.clear();
}

/** 按当前 props 构造全新的 EditorState（首次挂载或切换到另一标签时调用）。 */
function buildEditorState(docText: string): EditorState {
  return EditorState.create({
    doc: docText,
    extensions: [
      basicSetup,
      drawSelection(),
      languageCompartment.of(languageExtension()),
      search({ top: true }),
      replacePanelTheme,
      keymapCompartment.of(buildKeymap()),
      keymap.of([indentWithTab, ...filteredSearchKeymap]),
      livePreviewCompartment.of(livePreviewExtension()),
      themeCompartment.of(themeExtension()),
      editableCompartment.of(editableExtension()),
      phrasesCompartment.of(phrasesExtension()),
      EditorView.lineWrapping,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          if (pendingPastes.size > 0) {
            pendingPastes.forEach((p) => {
              p.from = update.changes.mapPos(p.from, -1);
              p.to = update.changes.mapPos(p.to, 1);
            });
          }
          const text = update.state.doc.toString();
          lastEmittedDoc = text;
          emit("update:modelValue", text);
        }
        if (update.docChanged || update.selectionSet) {
          syncHeading();
          syncFloatingOverlays();
          emitCursorInfo();
        }
        if (
          update.docChanged ||
          update.selectionSet ||
          update.transactions.length
        ) {
          scheduleSearchCounterUpdate(
            update.docChanged || update.selectionSet
          );
        }
      }),
    ],
  });
}

/** 创建 CodeMirror 实例（挂载时一次）。updateListener 负责内容同步与计数器调度。 */
function createEditor() {
  if (!host.value) return;
  lastTabId = props.tabId || "";
  lastCurrentFile = props.currentFile || "";
  lastEmittedDoc = props.modelValue;
  view = new EditorView({
    parent: host.value,
    state: buildEditorState(props.modelValue),
  });
  view.scrollDOM.addEventListener("scroll", onEditorScroll, { passive: true });
  emit("ready");
  updateSearchCounter();
  syncHeading();
  emitCursorInfo();
  emit("scroll-line", getTopVisibleLine());
}

/** 上报当前光标所在行列及选区字数，供底部状态栏展示。 */
function emitCursorInfo() {
  if (!view) return;
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head);
  const col = sel.head - line.from + 1;
  if (sel.empty) {
    emit("cursor-info", {
      line: line.number,
      col,
      selectionLength: 0,
      selectionWords: 0,
    });
    return;
  }
  const selected = view.state.sliceDoc(sel.from, sel.to);
  emit("cursor-info", {
    line: line.number,
    col,
    selectionLength: selected.length,
    selectionWords: countTextStats(selected).words,
  });
}

/** 同文件外部重载时的整体替换（不记入 Ctrl+Z 撤销栈，避免把旧磁盘内容撤回来）。 */
function replaceDoc(value: string) {
  if (!view) return;
  abortPendingPastes();
  pendingTableLinkTarget = null;
  hideFloatingOverlays();
  lastEmittedDoc = value;
  view.dispatch({
    changes: {
      from: 0,
      to: view.state.doc.length,
      insert: value,
    },
    annotations: Transaction.addToHistory.of(false),
  });
  emit("scroll-line", getTopVisibleLine());
}

// 表格单元格内点击浮窗「链」时缓存的目标选区（弹窗打开会导致单元格失焦，确认后据此回填）
let pendingTableLinkTarget: TableCellTarget | null = null;

/**
 * 用前后缀包裹（或取消包裹）所有选区。
 * 若选区本身或其紧邻外侧已带有相同 prefix/suffix，则自动撤销包裹（切换语义）。
 * 焦点位于可视化表格单元格时，直接对表内选区做相同包裹并写回文档。
 */
function wrapSelection(prefix: string, suffix = prefix) {
  if (
    host.value &&
    props.livePreview &&
    !props.readonly &&
    isMarkdownMode() &&
    wrapActiveTableCellSelection(host.value, prefix, suffix)
  ) {
    syncTableFloatBar();
    return true;
  }
  if (!view) return false;
  const state = view.state;
  const changes: ChangeSpec[] = [];
  const ranges: SelectionRange[] = [];
  let offset = 0;
  for (const range of state.selection.ranges) {
    const selected = state.sliceDoc(range.from, range.to);
    const outerBefore =
      range.from >= prefix.length
        ? state.sliceDoc(range.from - prefix.length, range.from)
        : "";
    const outerAfter =
      range.to + suffix.length <= state.doc.length
        ? state.sliceDoc(range.to, range.to + suffix.length)
        : "";

    if (selected && outerBefore === prefix && outerAfter === suffix) {
      // 选区外侧已被包裹 → 剥除前后缀
      changes.push({
        from: range.from - prefix.length,
        to: range.to + suffix.length,
        insert: selected,
      });
      const from = range.from - prefix.length + offset;
      ranges.push(EditorSelection.range(from, from + selected.length));
      offset -= prefix.length + suffix.length;
    } else if (
      selected.length >= prefix.length + suffix.length &&
      selected.startsWith(prefix) &&
      selected.endsWith(suffix)
    ) {
      // 选区内部包含前后缀 → 剥除前后缀
      const inner = selected.slice(prefix.length, selected.length - suffix.length);
      changes.push({ from: range.from, to: range.to, insert: inner });
      const from = range.from + offset;
      ranges.push(EditorSelection.range(from, from + inner.length));
      offset -= prefix.length + suffix.length;
    } else {
      const insert = `${prefix}${selected}${suffix}`;
      changes.push({ from: range.from, to: range.to, insert });
      const from = range.from + offset + prefix.length;
      const to = from + selected.length;
      ranges.push(
        selected ? EditorSelection.range(from, to) : EditorSelection.cursor(from)
      );
      offset += prefix.length + suffix.length;
    }
  }
  view.dispatch({
    changes,
    selection: EditorSelection.create(ranges),
    scrollIntoView: true,
    userEvent: "input",
  });
  view.focus();
  return true;
}

/** 唤起可视化插入超链接弹窗（携带当前正文或表格单元格的选区文字与区间）。 */
function requestLinkDialog() {
  if (host.value && props.livePreview && isMarkdownMode()) {
    const tableSel = readActiveTableCellSelection(host.value);
    if (tableSel) {
      pendingTableLinkTarget = tableSel.target;
      hideFloatingOverlays();
      emit("open-link-dialog", {
        text: tableSel.target.selectedText,
        from: -1,
        to: -1,
      });
      return;
    }
  }
  pendingTableLinkTarget = null;
  if (!view) return;
  const sel = view.state.selection.main;
  const text = view.state.sliceDoc(sel.from, sel.to);
  hideFloatingOverlays();
  emit("open-link-dialog", { text, from: sel.from, to: sel.to });
}

/* ---- 实时预览划词浮条 & 行首 "/" 斜杠插模板 ---- */

interface SlashItem {
  id: string;
  label: string;
  desc: string;
  keywords: string;
  insert: string;
  /** 插入后相对插入起点的光标偏移量。 */
  cursorOffset: number;
}

const SLASH_ITEMS: SlashItem[] = [
  {
    id: "h2",
    label: "二级标题",
    desc: "## 标题",
    keywords: "h2 heading biaoti 标题 二级",
    insert: "## ",
    cursorOffset: 3,
  },
  {
    id: "h3",
    label: "三级标题",
    desc: "### 标题",
    keywords: "h3 heading biaoti 标题 三级",
    insert: "### ",
    cursorOffset: 4,
  },
  {
    id: "table",
    label: "表格",
    desc: "3 列 Markdown 表格",
    keywords: "table biaoge bg 表格",
    insert: "| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n",
    cursorOffset: 2,
  },
  {
    id: "math",
    label: "数学公式块",
    desc: "$$ LaTeX $$",
    keywords: "math latex formula gongshi gs 公式",
    insert: "$$\n\n$$\n",
    cursorOffset: 3,
  },
  {
    id: "mermaid",
    label: "Mermaid 流程图",
    desc: "flowchart 图表",
    keywords: "mermaid chart flow liuchengtu tu 流程图 图表",
    insert: "```mermaid\nflowchart LR\n  A[开始] --> B[结束]\n```\n",
    cursorOffset: 26,
  },
  {
    id: "note",
    label: "提示框 Note",
    desc: "> [!NOTE]",
    keywords: "note callout alert tip tishi 提示 备注",
    insert: "> [!NOTE]\n> ",
    cursorOffset: 12,
  },
  {
    id: "warning",
    label: "警告框 Warning",
    desc: "> [!WARNING]",
    keywords: "warning caution callout alert jinggao 警告 注意",
    insert: "> [!WARNING]\n> ",
    cursorOffset: 15,
  },
  {
    id: "code",
    label: "代码块",
    desc: "``` 语言",
    keywords: "code daima 代码块",
    insert: "```\n\n```\n",
    cursorOffset: 3,
  },
  {
    id: "todo",
    label: "任务列表",
    desc: "- [ ] 待办",
    keywords: "todo task checkbox renwu daiban 任务 待办",
    insert: "- [ ] ",
    cursorOffset: 6,
  },
  {
    id: "details",
    label: "折叠卡片",
    desc: "<details>",
    keywords: "details collapse fold zhedie 折叠 展开",
    insert: "<details>\n<summary>点击展开</summary>\n\n内容\n</details>\n",
    cursorOffset: 19,
  },
  {
    id: "link",
    label: "插入超链接",
    desc: "本文 / 本机文件 / 指定文本",
    keywords: "link chaolianjie lianjie 链接 超链接 跳转",
    insert: "",
    cursorOffset: 0,
  },
  {
    id: "hr",
    label: "分割线",
    desc: "---",
    keywords: "hr divider line fengexian 分割线",
    insert: "---\n",
    cursorOffset: 4,
  },
];

const filteredSlashItems = computed(() => {
  const q = slashMenu.value.query.trim().toLowerCase();
  if (!q) return SLASH_ITEMS;
  return SLASH_ITEMS.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.desc.toLowerCase().includes(q) ||
      item.keywords.toLowerCase().includes(q)
  );
});

function hideFloatingOverlays() {
  floatBar.value.visible = false;
  slashMenu.value.visible = false;
}

/** 检测可视化表格单元格内的原生 DOM 选区，并将划词浮窗定位到选区上方。 */
function syncTableFloatBar(): boolean {
  if (
    !host.value ||
    !shellRef.value ||
    props.readonly ||
    !isMarkdownMode() ||
    !props.livePreview
  ) {
    return false;
  }
  const tableSel = readActiveTableCellSelection(host.value);
  if (!tableSel) return false;
  slashMenu.value.visible = false;
  const shellRect = shellRef.value.getBoundingClientRect();
  const midX = (tableSel.rect.left + tableSel.rect.right) / 2 - shellRect.left;
  const topY = tableSel.rect.top - shellRect.top - 40;
  const clampedX = Math.max(150, Math.min(shellRect.width - 150, midX));
  const clampedY =
    topY < 8 ? tableSel.rect.bottom - shellRect.top + 8 : topY;
  floatBar.value = { visible: true, x: clampedX, y: clampedY };
  return true;
}

function isFocusInsideTable(): boolean {
  const active = document.activeElement;
  return Boolean(
    active instanceof HTMLElement &&
      host.value?.contains(active) &&
      active.closest(".cm-lp-table-widget")
  );
}

function onHostFocusIn() {
  if (isFocusInsideTable() && !syncTableFloatBar()) {
    hideFloatingOverlays();
  }
}

function onDocumentSelectionChange() {
  if (syncTableFloatBar()) return;
  if (isFocusInsideTable()) {
    hideFloatingOverlays();
    return;
  }
  // 若表内已无选区且 CodeMirror 正文也无选区，则收起浮窗
  if (!view || view.state.selection.main.empty) {
    floatBar.value.visible = false;
  }
}

/** 同步划词浮条与行首 "/" 斜杠菜单的位置和显示状态。 */
function syncFloatingOverlays() {
  if (!view || !shellRef.value || props.readonly || !isMarkdownMode()) {
    hideFloatingOverlays();
    return;
  }
  if (isFocusInsideTable()) {
    if (!syncTableFloatBar()) hideFloatingOverlays();
    return;
  }
  const sel = view.state.selection.main;
  const shellRect = shellRef.value.getBoundingClientRect();

  // 1) 划词浮条：仅实时预览 + 非空选区显示（同时兼容表格单元格内的原生选区）
  if (props.livePreview && !sel.empty) {
    slashMenu.value.visible = false;
    const startCoords = view.coordsAtPos(sel.from);
    const endCoords = view.coordsAtPos(sel.to);
    if (startCoords && endCoords) {
      const midX = (startCoords.left + endCoords.right) / 2 - shellRect.left;
      const topY = Math.min(startCoords.top, endCoords.top) - shellRect.top - 40;
      const clampedX = Math.max(150, Math.min(shellRect.width - 150, midX));
      const clampedY = topY < 8 ? Math.max(startCoords.bottom, endCoords.bottom) - shellRect.top + 8 : topY;
      floatBar.value = { visible: true, x: clampedX, y: clampedY };
      return;
    }
    floatBar.value.visible = false;
    return;
  }
  if (props.livePreview && syncTableFloatBar()) {
    return;
  }
  floatBar.value.visible = false;

  // 代码块或行内代码内部不弹 "/" 斜杠模板菜单，避免干扰注释与路径输入
  if (isPosInsideCode(sel.head)) {
    slashMenu.value.visible = false;
    return;
  }

  // 2) 行首 "/" 斜杠菜单：空选区 + 行首到光标符合 /^(\s*)\/([\w\u4e00-\u9fa5-]*)$/
  const line = view.state.doc.lineAt(sel.head);
  const beforeCursor = line.text.slice(0, sel.head - line.from);
  const m = /^(\s*)\/([a-zA-Z0-9\u4e00-\u9fa5_-]*)$/.exec(beforeCursor);
  if (m) {
    const query = m[2] ?? "";
    const triggerFrom = line.from + m[1].length;
    const coords = view.coordsAtPos(sel.head);
    if (coords) {
      const menuW = 240;
      const menuH = 260;
      let x = coords.left - shellRect.left;
      let y = coords.bottom - shellRect.top + 6;
      if (x + menuW > shellRect.width - 12) x = Math.max(12, shellRect.width - menuW - 12);
      if (y + menuH > shellRect.height - 12) {
        y = Math.max(12, coords.top - shellRect.top - menuH - 6);
      }
      const queryChanged = slashMenu.value.query !== query;
      slashMenu.value = {
        visible: true,
        x,
        y,
        from: triggerFrom,
        to: sel.head,
        query,
        activeIdx: queryChanged ? 0 : Math.min(slashMenu.value.activeIdx, Math.max(0, filteredSlashItems.value.length - 1)),
      };
      return;
    }
  }
  slashMenu.value.visible = false;
}

function applySlashItem(item: SlashItem) {
  if (!view) return;
  const { from, to } = slashMenu.value;
  slashMenu.value.visible = false;
  if (item.id === "link") {
    view.dispatch({
      changes: { from, to, insert: "" },
      selection: EditorSelection.cursor(from),
      userEvent: "input",
    });
    emit("open-link-dialog", { text: "", from, to: from });
    return;
  }
  const isLiveTable =
    item.id === "table" && Boolean(props.livePreview) && isMarkdownMode();
  const nextCursor = isLiveTable
    ? from + item.insert.length
    : from + item.cursorOffset;
  view.dispatch({
    changes: { from, to, insert: item.insert },
    selection: EditorSelection.cursor(nextCursor),
    scrollIntoView: true,
    userEvent: "input",
  });
  if (isLiveTable) {
    window.requestAnimationFrame(() => {
      if (!focusTableFirstCellAt(host.value, from)) {
        view?.focus();
      }
    });
    return;
  }
  view.focus();
}

// 记录最近一次按下 Ctrl+Shift+V 的时间戳，用于跳过智能粘贴按纯文本原样粘贴
let lastPlainPasteKeyAt = 0;

function handleSlashKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "v") {
    lastPlainPasteKeyAt = Date.now();
  }
  if (!slashMenu.value.visible) return;
  const items = filteredSlashItems.value;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    slashMenu.value.visible = false;
    return;
  }
  if (!items.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    e.stopPropagation();
    slashMenu.value.activeIdx = (slashMenu.value.activeIdx + 1) % items.length;
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    slashMenu.value.activeIdx =
      (slashMenu.value.activeIdx - 1 + items.length) % items.length;
  } else if (e.key === "Enter" || e.key === "Tab") {
    e.preventDefault();
    e.stopPropagation();
    applySlashItem(items[slashMenu.value.activeIdx] ?? items[0]);
  }
}

/* ---- 格式化工具栏 ---- */

/** 当前选区覆盖的行（空选区 = 光标所在行）。 */
function selectedLines(): { from: number; to: number; text: string }[] {
  if (!view) return [];
  const doc = view.state.doc;
  const sel = view.state.selection.main;
  const start = doc.lineAt(sel.from).number;
  const end = doc.lineAt(sel.to).number;
  const lines: { from: number; to: number; text: string }[] = [];
  for (let n = start; n <= end; n++) lines.push(doc.line(n));
  return lines;
}

/** 选区首行的标题级别（0=正文），供下拉回显。 */
function readHeadingLevel(): number {
  if (!view) return 0;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const m = /^(#{1,6})\s+/.exec(line.text);
  return m ? m[1].length : 0;
}

function syncHeading() {
  currentHeading.value = readHeadingLevel();
}

/**
 * 设置标题级别（0=正文）。作用于选区覆盖的所有行；若所有行已经是目标
 * 级别则整体取消（下拉再选同一级别 = 切回正文），否则统一设置。
 */
function applyHeading(level: number) {
  if (!view) return;
  const lines = selectedLines();
  const allMatch = lines.every((line) => {
    const m = /^(#{1,6})\s+/.exec(line.text);
    return (m ? m[1].length : 0) === level;
  });
  const target = allMatch ? 0 : level;
  const changes: ChangeSpec[] = lines.map((line) => {
    const body = line.text.replace(/^#{1,6}\s+/, "");
    return {
      from: line.from,
      to: line.to,
      insert: target > 0 ? "#".repeat(target) + " " + body : body,
    };
  });
  view.dispatch({ changes, userEvent: "input" });
  view.focus();
}

function onHeadingChange(e: Event) {
  applyHeading(Number((e.target as HTMLSelectElement).value));
}

/** 目标类型前缀（判断“是否已经是该类型”用）。 */
function linePrefixRegex(kind: "bullet" | "ordered" | "quote"): RegExp {
  if (kind === "quote") return /^(\s*)>\s?/;
  if (kind === "bullet") return /^(\s*)[-*+]\s+/;
  return /^(\s*)\d+\.\s+/;
}

/** 剥离前缀用：列表两种类型互相转换，引用只去引用标记。 */
function stripPrefixRegex(kind: "bullet" | "ordered" | "quote"): RegExp {
  if (kind === "quote") return /^(\s*)>\s?/;
  return /^(\s*)(?:[-*+]\s+|\d+\.\s+)/;
}

/**
 * 列表/引用前缀切换：所有行都已带目标前缀则移除，否则统一添加；
 * 有序列表按行重新编号，缩进保留。
 */
function toggleLinePrefix(kind: "bullet" | "ordered" | "quote") {
  if (!view) return;
  const lines = selectedLines();
  const sameRe = linePrefixRegex(kind);
  const stripRe = stripPrefixRegex(kind);
  const allMatch = lines.every((line) => sameRe.test(line.text));
  let counter = 1;
  const changes: ChangeSpec[] = lines.map((line) => {
    const stripped = line.text.replace(stripRe, "$1");
    if (allMatch) return { from: line.from, to: line.to, insert: stripped };
    const indent = /^(\s*)/.exec(stripped)?.[1] ?? "";
    const body = stripped.slice(indent.length);
    let prefix = "> ";
    if (kind === "bullet") prefix = "- ";
    else if (kind === "ordered") prefix = `${counter++}. `;
    return { from: line.from, to: line.to, insert: indent + prefix + body };
  });
  view.dispatch({ changes, userEvent: "input" });
  view.focus();
}

/** 代码块：有选区则包裹，无选区插入空块并把光标放到中间行。 */
function wrapCodeBlock() {
  if (!view) return;
  const sel = view.state.selection.main;
  if (sel.empty) {
    view.dispatch({
      changes: { from: sel.from, insert: "```\n\n```" },
      selection: EditorSelection.cursor(sel.from + 4),
      userEvent: "input",
    });
  } else {
    const text = view.state.sliceDoc(sel.from, sel.to);
    view.dispatch({
      changes: {
        from: sel.from,
        to: sel.to,
        insert: "```\n" + text + "\n```",
      },
      selection: EditorSelection.range(
        sel.from + 4,
        sel.from + 4 + text.length
      ),
      userEvent: "input",
    });
  }
  view.focus();
}

/** 分割线：空行直接填 ---，否则在当前行后另起一段插入。 */
function insertHorizontalRule() {
  if (!view) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  if (!line.text.trim()) {
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: "---" },
      userEvent: "input",
    });
  } else {
    view.dispatch({
      changes: { from: line.to, insert: "\n\n---" },
      userEvent: "input",
    });
  }
  view.focus();
}

/** 工具栏按钮 tooltip：文案 + 快捷键（快捷键被停用时不显示提示）。 */
function formatTitle(id: string, key: string): string {
  const label = t(`format.${key}`);
  return isEnabled(id) ? `${label} (${formatBinding(getBinding(id))})` : label;
}
function getTopVisibleLine(): number {
  if (!view) return 1;
  const scroller = view.scrollDOM;
  const block = view.lineBlockAtHeight(scroller.scrollTop);
  return view.state.doc.lineAt(block.from).number;
}

// 编辑区滚动 → rAF 节流上报顶部可见行（编辑态大纲高亮用）并收起浮层
let scrollRaf = 0;
function onEditorScroll() {
  if (floatBar.value.visible || slashMenu.value.visible) {
    hideFloatingOverlays();
  }
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    emit("scroll-line", getTopVisibleLine());
  });
}

function getScrollTop(): number {
  return view?.scrollDOM.scrollTop ?? 0;
}

function setScrollTop(top: number) {
  if (!view) return;
  const target = Math.max(0, top);
  view.scrollDOM.scrollTop = target;
  window.requestAnimationFrame(() => {
    if (view) view.scrollDOM.scrollTop = target;
  });
}

/** 在当前光标处插入文本（拖放图片插入 Markdown 链接等场景）。 */
function insertText(text: string) {
  if (!view) return;
  const pos = view.state.selection.main.head;
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: EditorSelection.cursor(pos + text.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  view.focus();
}

/** 替换指定区间文本（可视化插入超链接弹窗确认时调用；from < 0 时回填表内选区）。 */
function replaceRange(from: number, to: number, text: string) {
  if (from < 0 && pendingTableLinkTarget) {
    const target = pendingTableLinkTarget;
    pendingTableLinkTarget = null;
    replaceTableCellTargetRange(target, text);
    return;
  }
  pendingTableLinkTarget = null;
  if (!view) return;
  const len = view.state.doc.length;
  const safeFrom = Math.max(0, Math.min(from, len));
  const safeTo = Math.max(safeFrom, Math.min(to, len));
  view.dispatch({
    changes: { from: safeFrom, to: safeTo, insert: text },
    selection: EditorSelection.cursor(safeFrom + text.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  view.focus();
}

/** 若目标位置落在已折叠的标题章节内，先自动展开覆盖该位置的折叠区间。 */
function collectUnfoldEffectsAt(pos: number) {
  if (!view) return [];
  const effects: ReturnType<typeof unfoldEffect.of>[] = [];
  foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => {
    if (pos >= from && pos <= to) {
      effects.push(unfoldEffect.of({ from, to }));
    }
  });
  return effects;
}

/** 在当前文档中定位指定文本片段，居中滚入视口并高亮选中（自动跳过 #text= 链接本身）。 */
function scrollToText(query: string): boolean {
  if (!view || !query.trim()) return false;
  const q = query.trim();
  const full = view.state.doc.toString();
  const findValid = (haystack: string, needle: string): number => {
    let start = 0;
    while (start < haystack.length) {
      const idx = haystack.indexOf(needle, start);
      if (idx < 0) return -1;
      const before = full.slice(Math.max(0, idx - 8), idx).toLowerCase();
      if (before.endsWith("#text=")) {
        start = idx + needle.length;
        continue;
      }
      return idx;
    }
    return -1;
  };
  let pos = findValid(full, q);
  if (pos < 0) pos = findValid(full.toLowerCase(), q.toLowerCase());
  if (pos < 0) return false;
  const unfolds = collectUnfoldEffectsAt(pos);
  view.dispatch({
    selection: EditorSelection.range(pos, pos + q.length),
    effects: [...unfolds, EditorView.scrollIntoView(pos, { y: "center" })],
  });
  view.focus();
  return true;
}

/** 滚动到指定行并把光标放到行首（预览→编辑切换与大纲跳转的对位）。 */
function scrollToLine(line: number) {
  if (!view) return;
  const target = Math.min(Math.max(1, line), view.state.doc.lines);
  const pos = view.state.doc.line(target).from;
  const unfolds = collectUnfoldEffectsAt(pos);
  view.dispatch({
    selection: { anchor: pos },
    effects: [...unfolds, EditorView.scrollIntoView(pos, { y: "start" })],
  });
  view.focus();
}

// ---- 对外暴露的接口（App.vue 键盘分发使用）----

function focus() {
  view?.focus();
}

function openSearch() {
  if (!view) return;
  openSearchPanel(view);
  focusSearchInput();
}

/** 打开替换（CM 的搜索面板本身就含替换字段，等价于 openSearch）。 */
function openReplace() {
  openSearch();
}

function goToLine() {
  if (!view) return;
  gotoLine(view);
}

// ---- 智能粘贴：选字贴链接、Excel/HTML/TSV 表格转 Markdown、粘贴图片落盘 ----

let pasteImageSeq = 0;

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/avif": "avif",
};

function resolveImageExt(mime: string): string {
  const lower = (mime || "").toLowerCase().trim();
  if (IMAGE_MIME_EXT[lower]) return IMAGE_MIME_EXT[lower];
  const sub = lower.split("/")[1]?.split("+")[0]?.replace(/[^a-z0-9]/g, "");
  return sub || "png";
}

/** 毫秒 + 自增序号时间戳文件名：paste-YYYYMMDD-HHmmss-SSS-N.ext，杜绝同秒连贴覆盖。 */
function formatTimestamp(d: Date, seq: number): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}-${seq}`;
}

/** 图片存放目录：当前文档所在目录下的 images/。 */
function getImageDir(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const i = normalized.lastIndexOf("/");
  const baseDir = i < 0 ? "" : normalized.slice(0, i);
  return baseDir ? `${baseDir}/images` : "images";
}

/** 判断位置是否处于围栏代码块或行内代码中（代码内不做斜杠模板或表格/超链接智能粘贴转换）。 */
function isPosInsideCode(pos: number): boolean {
  if (!view) return false;
  const tree = syntaxTree(view.state);
  const checkSide = (side: -1 | 1): boolean => {
    let node: ReturnType<typeof syntaxTree>["topNode"] | null = tree.resolveInner(
      pos,
      side
    );
    while (node) {
      const name = node.name;
      if (name === "FencedCode" || name === "CodeBlock" || name === "InlineCode") {
        if (pos >= node.from && pos <= node.to) return true;
      }
      node = node.parent;
    }
    return false;
  };
  return checkSide(-1) || checkSide(1);
}

/**
 * 粘贴拦截优先级：
 * 1) 选中单行文字 + 粘贴网址/本机路径/本文锚点 → 自动包裹为 [文字](目标)；
 * 2) Excel/WPS/网页表格（HTML <table> 或 TSV）→ 自动转为 Markdown 表格
 *    （必须在图片判断前执行，避免 Excel 附带的剪贴板截图把表格当图片贴入）；
 * 3) 纯图片剪贴板 → 落盘到文档同目录 images/ 并插入相对链接。
 * Ctrl+Shift+V 触发的纯文本粘贴会自动跳过智能转换。
 */
function handlePaste(e: ClipboardEvent) {
  if (props.readonly || !isMarkdownMode() || !view) return;
  // 表格原地编辑单元格内由 EditableTableWidget 自行处理纯文本粘贴
  if ((e.target as HTMLElement | null)?.closest(".cm-lp-table-widget")) return;

  const cd = e.clipboardData;
  if (!cd) return;

  const isPlainPasteBypass = Date.now() - lastPlainPasteKeyAt < 450;
  const sel = view.state.selection.main;
  const inCode = isPosInsideCode(sel.from);

  if (!isPlainPasteBypass && !inCode) {
    const plain = cd.getData("text/plain") ?? "";
    const html = cd.getData("text/html") ?? "";

    // 1) 选中文字 + 粘贴网址或本机路径 → 自动生成超链接
    if (!sel.empty && plain) {
      const selected = view.state.sliceDoc(sel.from, sel.to);
      const linked = buildSmartLinkPaste(
        selected,
        plain,
        props.currentFile || "",
        props.rootDir || ""
      );
      if (linked) {
        e.preventDefault();
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: linked },
          selection: EditorSelection.cursor(sel.from + linked.length),
          scrollIntoView: true,
          userEvent: "input.paste",
        });
        view.focus();
        return;
      }
    }

    // 2) Excel / WPS / HTML / TSV 表格 → 自动转换为标准 Markdown 表格
    const tableMd = extractSmartTableMarkdown(html, plain);
    if (tableMd) {
      e.preventDefault();
      const startLine = view.state.doc.lineAt(sel.from);
      const endLine = view.state.doc.lineAt(sel.to);
      const beforeOnLine = view.state.sliceDoc(startLine.from, sel.from);
      const afterOnLine = view.state.sliceDoc(sel.to, endLine.to);
      const prefix = beforeOnLine.trim() ? "\n\n" : "";
      const suffix = afterOnLine.trim() ? "\n\n" : "\n";
      const inserted = `${prefix}${tableMd}${suffix}`;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inserted },
        selection: EditorSelection.cursor(sel.from + inserted.length),
        scrollIntoView: true,
        userEvent: "input.paste",
      });
      view.focus();
      return;
    }
  }

  // 3) 剪贴板图片 → 落盘并插入相对链接
  const targetFile = props.currentFile || "";
  if (!targetFile) return;
  const items = cd.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        const tracker: PendingPasteTracker = {
          tabKey: props.tabId || targetFile,
          from: sel.from,
          to: sel.to,
          aborted: false,
        };
        pendingPastes.add(tracker);
        void insertPastedImage(file, targetFile, tracker);
        return;
      }
    }
  }
}

async function insertPastedImage(
  file: File,
  targetFile: string,
  tracker: PendingPasteTracker
) {
  try {
    const ext = resolveImageExt(file.type);
    pasteImageSeq = (pasteImageSeq + 1) % 10000;
    const fileName = `paste-${formatTimestamp(new Date(), pasteImageSeq)}.${ext}`;
    const imageDir = getImageDir(targetFile);
    await mkdir(imageDir, { recursive: true });
    const bytes = new Uint8Array(await file.arrayBuffer());
    await writeFile(`${imageDir}/${fileName}`, bytes);
    pendingPastes.delete(tracker);
    const currentKey = props.tabId || props.currentFile || "";
    if (!view || tracker.aborted || currentKey !== tracker.tabKey) {
      return;
    }
    // 插入相对路径链接（自动替换原选区并按落盘期间的编辑映射偏移）
    const docLen = view.state.doc.length;
    const safeFrom = Math.max(0, Math.min(tracker.from, docLen));
    const safeTo = Math.max(safeFrom, Math.min(tracker.to, docLen));
    const markdown = `![](images/${fileName})\n`;
    view.dispatch({
      changes: { from: safeFrom, to: safeTo, insert: markdown },
      selection: EditorSelection.cursor(safeFrom + markdown.length),
      scrollIntoView: true,
      userEvent: "input.paste",
    });
    view.focus();
  } catch (err: unknown) {
    pendingPastes.delete(tracker);
    const msg = err instanceof Error ? err.message : String(err);
    emit("paste-error", `${t("editor.saveFailed")}: ${msg}`);
  }
}

/** 立即将表内防抖期或正在编辑的单元格刷回文档（供外层切标签、保存、关标签、切模式前调用）。 */
function flushPendingEdits() {
  flushActiveTableEdit(host.value);
}

onMounted(() => {
  createEditor();
  // capture 阶段拦截 paste、斜杠菜单按键与表内焦点切换，赶在 CM 默认处理之前
  host.value?.addEventListener("paste", handlePaste, true);
  host.value?.addEventListener("keydown", handleSlashKeydown, true);
  host.value?.addEventListener("focusin", onHostFocusIn, true);
  document.addEventListener("selectionchange", onDocumentSelectionChange);
  window.addEventListener("resize", onShellResize);
});

onBeforeUnmount(() => {
  abortPendingPastes();
  pendingTableLinkTarget = null;
  host.value?.removeEventListener("paste", handlePaste, true);
  host.value?.removeEventListener("keydown", handleSlashKeydown, true);
  host.value?.removeEventListener("focusin", onHostFocusIn, true);
  document.removeEventListener("selectionchange", onDocumentSelectionChange);
  window.removeEventListener("resize", onShellResize);
  if (scrollRaf) window.cancelAnimationFrame(scrollRaf);
  scrollRaf = 0;
  view?.scrollDOM.removeEventListener("scroll", onEditorScroll);
  view?.destroy();
  view = null;
  if (searchCounterTimer !== null) {
    window.clearTimeout(searchCounterTimer);
    searchCounterTimer = null;
  }
});

// 切换标签 → 重建独立 EditorState（隔离各标签的撤销栈、折叠区间与搜索面板）；
// 同标签改名/另存为 → 仅热重配路径相关扩展，保留撤销栈与滚动位置；
// 同文件外部重载 → 无历史整篇替换（不污染撤销栈）。
watch(
  () => [props.tabId, props.currentFile, props.modelValue] as const,
  ([nextTabId, nextFile, nextValue]) => {
    if (!view) return;
    const normTabId = nextTabId || "";
    const normFile = nextFile || "";
    const hasTabId = Boolean(normTabId || lastTabId);
    const tabSwitched = hasTabId
      ? normTabId !== lastTabId
      : normFile !== lastCurrentFile;

    if (tabSwitched) {
      abortPendingPastes();
      lastTabId = normTabId;
      lastCurrentFile = normFile;
      lastEmittedDoc = nextValue;
      pendingTableLinkTarget = null;
      hideFloatingOverlays();
      view.setState(buildEditorState(nextValue));
      updateSearchCounter();
      syncHeading();
      emitCursorInfo();
      emit("scroll-line", getTopVisibleLine());
      return;
    }

    if (normFile !== lastCurrentFile) {
      lastCurrentFile = normFile;
      view.dispatch({
        effects: [
          languageCompartment.reconfigure(languageExtension()),
          livePreviewCompartment.reconfigure(livePreviewExtension()),
          themeCompartment.reconfigure(themeExtension()),
          keymapCompartment.reconfigure(buildKeymap()),
        ],
      });
    }

    if (nextValue === lastEmittedDoc || nextValue === view.state.doc.toString()) {
      lastEmittedDoc = nextValue;
      return;
    }
    replaceDoc(nextValue);
  }
);

// 主题变化 → 先刷回表内草稿再重配主题与实时预览（确保 Mermaid 图表随亮/暗主题重画）
watch(
  () => props.theme,
  () => {
    flushPendingEdits();
    pendingTableLinkTarget = null;
    view?.dispatch({
      effects: [
        livePreviewCompartment.reconfigure(livePreviewExtension()),
        themeCompartment.reconfigure(themeExtension()),
      ],
    });
  }
);

watch(
  () => props.readonly,
  () => {
    if (props.readonly) {
      flushPendingEdits();
      hideFloatingOverlays();
    }
    view?.dispatch({
      effects: [
        editableCompartment.reconfigure(editableExtension()),
        keymapCompartment.reconfigure(buildKeymap()),
      ],
    });
  }
);

watch(
  () => [props.language, props.livePreview, props.rootDir] as const,
  () => {
    flushPendingEdits();
    pendingTableLinkTarget = null;
    hideFloatingOverlays();
    view?.dispatch({
      effects: [
        languageCompartment.reconfigure(languageExtension()),
        livePreviewCompartment.reconfigure(livePreviewExtension()),
        themeCompartment.reconfigure(themeExtension()),
        keymapCompartment.reconfigure(buildKeymap()),
      ],
    });
    if (searchCounter.value.visible) {
      window.requestAnimationFrame(() => {
        searchCounter.value.top = computeSearchCounterTop();
      });
    }
  }
);

// 快捷键绑定/启停变化 → Compartment 热重配（不重建编辑器）
watch(
  [overrides, disabled],
  () => {
    view?.dispatch({ effects: keymapCompartment.reconfigure(buildKeymap()) });
  },
  { deep: true }
);

// 界面语言切换 → 热更新 CodeMirror 内置面板文案（若查找条正开着则立即刷新）
watch(locale, () => {
  if (!view) return;
  const wasOpen = searchPanelOpen(view.state);
  view.dispatch({ effects: phrasesCompartment.reconfigure(phrasesExtension()) });
  if (wasOpen) {
    closeSearchPanel(view);
    openSearchPanel(view);
    window.requestAnimationFrame(() => {
      searchCounter.value.top = computeSearchCounterTop();
    });
  }
});

defineExpose({
  focus,
  openSearch,
  openReplace,
  goToLine,
  getTopVisibleLine,
  scrollToLine,
  scrollToText,
  getScrollTop,
  setScrollTop,
  insertText,
  replaceRange,
  flushPendingEdits,
});
</script>

<template>
  <div
    ref="shellRef"
    class="markdown-editor-shell"
    :class="{
      'has-toolbar':
        showToolbar !== false &&
        !readonly &&
        (!language || language === 'markdown') &&
        !livePreview,
      'is-live-preview':
        Boolean(livePreview) && (!language || language === 'markdown'),
    }"
  >
    <!-- 格式化工具栏：仅 Markdown 源码编辑模式显示，阅读设置里可关闭 -->
    <div
      v-if="
        showToolbar !== false &&
          !readonly &&
          (!language || language === 'markdown') &&
          !livePreview
      "
      class="format-toolbar"
    >
      <select
        class="fmt-heading"
        :value="currentHeading"
        :title="t('format.heading')"
        @change="onHeadingChange"
      >
        <option :value="0">{{ t("format.paragraph") }}</option>
        <option v-for="lvl in 6" :key="lvl" :value="lvl">H{{ lvl }}</option>
      </select>
      <span class="fmt-sep"></span>
      <button
        type="button"
        class="fmt-btn"
        :title="formatTitle('bold', 'bold')"
        @mousedown.prevent
        @click="wrapSelection('**')"
      >
        {{ t("format.bold") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="formatTitle('italic', 'italic')"
        @mousedown.prevent
        @click="wrapSelection('*')"
      >
        {{ t("format.italic") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="formatTitle('underline', 'underline')"
        @mousedown.prevent
        @click="wrapSelection('<u>', '</u>')"
      >
        {{ t("format.underline") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="formatTitle('highlight', 'highlight')"
        @mousedown.prevent
        @click="wrapSelection('==')"
      >
        {{ t("format.highlight") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="formatTitle('inline-code', 'inlineCode')"
        @mousedown.prevent
        @click="wrapSelection('`')"
      >
        {{ t("format.inlineCode") }}
      </button>
      <span class="fmt-sep"></span>
      <button
        type="button"
        class="fmt-btn"
        :title="t('format.bulletList')"
        @mousedown.prevent
        @click="toggleLinePrefix('bullet')"
      >
        {{ t("format.bulletList") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="t('format.orderedList')"
        @mousedown.prevent
        @click="toggleLinePrefix('ordered')"
      >
        {{ t("format.orderedList") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="t('format.quote')"
        @mousedown.prevent
        @click="toggleLinePrefix('quote')"
      >
        {{ t("format.quote") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="t('format.codeBlock')"
        @mousedown.prevent
        @click="wrapCodeBlock()"
      >
        {{ t("format.codeBlock") }}
      </button>
      <button
        type="button"
        class="fmt-btn"
        :title="t('format.horizontalRule')"
        @mousedown.prevent
        @click="insertHorizontalRule()"
      >
        {{ t("format.horizontalRule") }}
      </button>
    </div>
    <!-- CodeMirror 挂载宿主 -->
    <div ref="host" class="markdown-editor"></div>
    <!-- 实时预览划词轻量浮条（仅选中文字时浮现） -->
    <div
      v-if="floatBar.visible"
      class="selection-float-bar"
      :style="{ left: floatBar.x + 'px', top: floatBar.y + 'px' }"
    >
      <button
        type="button"
        class="fb-btn fb-bold"
        :title="formatTitle('bold', 'bold')"
        @mousedown.prevent
        @click="wrapSelection('**')"
      >
        B
      </button>
      <button
        type="button"
        class="fb-btn fb-italic"
        :title="formatTitle('italic', 'italic')"
        @mousedown.prevent
        @click="wrapSelection('*')"
      >
        I
      </button>
      <button
        type="button"
        class="fb-btn"
        :title="formatTitle('highlight', 'highlight')"
        @mousedown.prevent
        @click="wrapSelection('==')"
      >
        高亮
      </button>
      <button
        type="button"
        class="fb-btn fb-strike"
        title="删除线"
        @mousedown.prevent
        @click="wrapSelection('~~')"
      >
        S
      </button>
      <button
        type="button"
        class="fb-btn"
        :title="formatTitle('inline-code', 'inlineCode')"
        @mousedown.prevent
        @click="wrapSelection('`')"
      >
        &lt;&gt;
      </button>
      <button
        type="button"
        class="fb-btn"
        title="行内公式"
        @mousedown.prevent
        @click="wrapSelection('$')"
      >
        $x$
      </button>
      <button
        type="button"
        class="fb-btn"
        title="插入超链接 (Ctrl+Shift+K)"
        @mousedown.prevent
        @click="requestLinkDialog()"
      >
        链
      </button>
    </div>
    <!-- 行首 "/" 斜杠快捷插模板菜单 -->
    <div
      v-if="slashMenu.visible && filteredSlashItems.length"
      class="slash-menu"
      :style="{ left: slashMenu.x + 'px', top: slashMenu.y + 'px' }"
    >
      <button
        v-for="(item, idx) in filteredSlashItems"
        :key="item.id"
        type="button"
        class="slash-item"
        :class="{ active: idx === slashMenu.activeIdx }"
        @mousedown.prevent
        @mouseenter="slashMenu.activeIdx = idx"
        @click="applySlashItem(item)"
      >
        <span class="slash-label">{{ item.label }}</span>
        <span class="slash-desc">{{ item.desc }}</span>
      </button>
    </div>
    <!-- 查找计数器浮层（面板打开且查询有效时按搜索面板实际底边动态定位） -->
    <div
      v-if="searchCounter.visible"
      class="editor-find-counter"
      :style="searchCounter.top > 0 ? { top: searchCounter.top + 'px' } : undefined"
    >
      {{ searchCounter.current }}/{{ searchCounter.total }}
    </div>
  </div>
</template>

<style scoped>
.markdown-editor-shell {
  position: relative;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.format-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-toolbar);
  overflow-x: auto;
  white-space: nowrap;
  user-select: none;
  scrollbar-width: thin;
}
.fmt-heading {
  flex: 0 0 auto;
  font-size: 12px;
  padding: 2px 4px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-btn);
  color: var(--fg);
  cursor: pointer;
}
.fmt-btn {
  flex: 0 0 auto;
  font-size: 12px;
  line-height: 1;
  padding: 5px 7px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  white-space: nowrap;
}
.fmt-btn:hover {
  background: var(--bg-btn-hover);
  border-color: var(--border);
}
.fmt-sep {
  flex: 0 0 auto;
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: var(--border);
}
.markdown-editor {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
/* 工具栏占位后，CM 顶部搜索面板下移，计数器同步偏移 */
.has-toolbar .editor-find-counter {
  top: 112px;
}
.editor-find-counter {
  position: absolute;
  top: 78px;
  right: 16px;
  z-index: 8;
  min-width: 44px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-toolbar);
  color: var(--fg-muted);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  font-size: 12px;
  text-align: center;
  pointer-events: none;
}
.selection-float-bar {
  position: absolute;
  transform: translateX(-50%);
  z-index: 15;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px 5px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--shell-export-bg, var(--bg-toolbar));
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.16);
  user-select: none;
}
.fb-btn {
  font-size: 12px;
  line-height: 1;
  padding: 5px 7px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  white-space: nowrap;
}
.fb-btn:hover {
  background: var(--bg-btn-hover);
}
.fb-bold {
  font-weight: 700;
}
.fb-italic {
  font-style: italic;
}
.fb-strike {
  text-decoration: line-through;
}
.slash-menu {
  position: absolute;
  z-index: 16;
  width: 240px;
  max-height: 260px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--shell-export-bg, var(--bg-toolbar));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.slash-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 9px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  text-align: left;
  font-size: 12px;
}
.slash-item.active,
.slash-item:hover {
  background: var(--bg-active);
  color: var(--link);
}
.slash-label {
  font-weight: 500;
  white-space: nowrap;
}
.slash-desc {
  font-size: 11px;
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
