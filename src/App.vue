<!--
  应用根组件：整体布局（精简工具栏 / 左侧文件树·筛选·搜索·大纲 / 中间页签与实时编辑器 /
  右侧目录 / 弹层）与全局事件（键盘分发、拖放、外部打开事件、自动保存与窗口关闭保护）。
  视图模式按方案 A 精简为默认「实时预览」+ 单个「源码」开关；导出、打印与复制富文本均
  走后台离屏渲染管线，无需切模式。设置弹窗与导出模块按需懒加载，降低首屏内存占用。
-->
<script setup lang="ts">
import {
  ref,
  onMounted,
  onUnmounted,
  computed,
  watch,
  nextTick,
  defineAsyncComponent,
} from "vue";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  readTextFile,
  writeTextFile,
  readFile,
  writeFile,
  mkdir,
  rename,
  exists,
} from "@tauri-apps/plugin-fs";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "vue-i18n";
import FileTree from "./components/FileTree.vue";
import TocPanel from "./components/TocPanel.vue";
import UnifiedSearchResults from "./components/UnifiedSearchResults.vue";
import TodoPanel from "./components/TodoPanel.vue";
import MarkdownEditor, {
  type EditorCursorInfo,
} from "./components/MarkdownEditor.vue";
import UnsavedChangesDialog from "./components/UnsavedChangesDialog.vue";
import TabBar from "./components/TabBar.vue";
import QuickOpenDialog from "./components/QuickOpenDialog.vue";
import LinkDialog from "./components/LinkDialog.vue";
import ImageLightbox from "./components/ImageLightbox.vue";
import type { ImagePreviewPayload } from "./composables/livePreview";
import {
  useFileTree,
  isHtmlPath,
  isCodePath,
  isImagePath,
  type TreeNode,
} from "./composables/useFileTree";
import {
  CODE_EXTENSIONS,
  getCodeBadge,
  getCodeLanguage,
  type EditorLanguage,
} from "./composables/codeLanguages";
import {
  computeRelativeLinkPath,
  formatMarkdownLinkUrl,
  type ResolvedLocalLink,
} from "./composables/useLinkRewriter";
import { useFileWatcher } from "./composables/useFileWatcher";
import { countTextStats, extractHeadings } from "./composables/useMarkdown";
import { useResizable, useVerticalResizable } from "./composables/useResizable";
import { useHistory, type RecentItem } from "./composables/useHistory";
import { useTodos } from "./composables/useTodos";
import { useReadingSettings } from "./composables/useReadingSettings";
import { useShortcuts } from "./composables/useShortcuts";
import {
  useTabs,
  samePath,
  type Tab,
  type TabViewMode,
} from "./composables/useTabs";
import type { PandocInfo } from "./composables/useExport";
import { useTheme } from "./composables/useTheme.ts";

// 设置弹窗（含 24 套 PDF 样式模板与预览）改为按需异步加载，不占首屏内存
const SettingsDialog = defineAsyncComponent(
  () => import("./components/SettingsDialog.vue")
);

type ExportModule = typeof import("./composables/useExport");
type ExportImageModule = typeof import("./composables/exportImage");

let exportModPromise: Promise<ExportModule> | null = null;
function loadExportModule(): Promise<ExportModule> {
  if (!exportModPromise) exportModPromise = import("./composables/useExport");
  return exportModPromise;
}

let exportImageModPromise: Promise<ExportImageModule> | null = null;
function loadExportImageModule(): Promise<ExportImageModule> {
  if (!exportImageModPromise) {
    exportImageModPromise = import("./composables/exportImage");
  }
  return exportImageModPromise;
}

const { t } = useI18n();

// ---- 文件树 / 监听 / 历史 / 阅读设置 / 快捷键 / 标签（各 composable 单例） ----
const {
  rootDir,
  files,
  tree,
  allDirPaths,
  loading: treeLoading,
  error: treeError,
  expandAllDirs,
  collapseAllDirs,
  revealFileInTree,
  refresh: refreshTree,
  openFolder,
  restoreRoot,
  clearRoot,
} = useFileTree();

const watcher = useFileWatcher();
const { recent, pushRecent, clearRecent, saveScroll, getScroll } = useHistory();
const {
  todos,
  addTodo,
  toggleTodo,
  updateTodoText,
  bindTodoFile,
  removeTodo,
  clearCompleted,
  updateLinkedPath,
} = useTodos();
const {
  apply: applyReadingSettings,
  settings: readingSettings,
  setFontSize,
  setEditorFontSize,
} = useReadingSettings();
const { getBinding, normalizeEvent, formatBinding, isEnabled } =
  useShortcuts();
/** 快捷键提示后缀，如 " (Ctrl+S)"，拼在菜单/按钮 title 上；已停用的不提示。 */
function shortcutSuffix(id: string): string {
  if (!isEnabled(id)) return "";
  return " (" + formatBinding(getBinding(id)) + ")";
}
const {
  tabs,
  activeTabId,
  activeTab,
  findTabByPath,
  createTab,
  activateTab,
  removeTab,
  persist,
  loadPersisted,
} = useTabs();

const errorMsg = ref<string>("");
const savingCount = ref(0);
const saving = computed(() => savingCount.value > 0);
const tabSaveQueues = new Map<string, Promise<boolean>>();
// 编辑器组件引用（查找/跳行/滚动记忆/拖图插入/未提交表格编辑刷盘）
const editorRef = ref<{
  focus: () => void;
  openSearch: () => void;
  openReplace: () => void;
  goToLine: () => void;
  getTopVisibleLine: () => number;
  scrollToLine: (line: number) => void;
  scrollToText: (query: string) => boolean;
  getScrollTop: () => number;
  setScrollTop: (top: number) => void;
  insertText: (text: string) => void;
  replaceRange: (from: number, to: number, text: string) => void;
  flushPendingEdits?: () => void;
} | null>(null);

// ---- 未保存/外部变更对话框 ----
type UnsavedChoice = "save" | "discard" | "cancel";
type UnsavedDialogMode = "unsaved" | "external";
const showUnsavedDialog = ref(false);
const unsavedDialogMode = ref<UnsavedDialogMode>("unsaved");
const dialogTab = ref<Tab | null>(null);
let unsavedResolve: ((choice: UnsavedChoice) => void) | null = null;

// ---- 内置图片灯箱状态 ----
const imageLightbox = ref<{
  visible: boolean;
  items: ImagePreviewPayload["items"];
  index: number;
}>({
  visible: false,
  items: [],
  index: 0,
});

function onPreviewImage(payload: ImagePreviewPayload) {
  if (!payload.items.length) return;
  imageLightbox.value = {
    visible: true,
    items: payload.items,
    index: payload.index,
  };
}

function closeImageLightbox() {
  imageLightbox.value.visible = false;
}

watch(activeTabId, () => {
  imageLightbox.value.visible = false;
});

// ---- watcher 抑制表：按路径/目录前缀记录抑制过期时间戳，防自写触发重扫与误弹确认框 ----
const SUPPRESS_TTL_MS = 2500;
const suppressed = new Map<string, number>();
const suppressTimers = new Map<string, number>();
function normSuppressKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
function addSuppress(p: string, ttlMs = SUPPRESS_TTL_MS) {
  const key = normSuppressKey(p);
  if (!key) return;
  suppressed.set(key, Date.now() + ttlMs);
  const prevTimer = suppressTimers.get(key);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);
  const timer = window.setTimeout(() => {
    suppressTimers.delete(key);
    const exp = suppressed.get(key);
    if (exp !== undefined && Date.now() >= exp) {
      suppressed.delete(key);
    }
  }, ttlMs + 50);
  suppressTimers.set(key, timer);
}
function isSuppressed(p: string): boolean {
  const key = normSuppressKey(p);
  if (!key) return false;
  const now = Date.now();
  for (const [supKey, exp] of suppressed.entries()) {
    if (now > exp) {
      suppressed.delete(supKey);
      continue;
    }
    if (key === supKey || key.startsWith(supKey + "/")) {
      return true;
    }
  }
  return false;
}
function clearSuppress(p: string) {
  const key = normSuppressKey(p);
  suppressed.delete(key);
  const prevTimer = suppressTimers.get(key);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
    suppressTimers.delete(key);
  }
}
function scheduleSuppressClear(p: string, ttlMs = SUPPRESS_TTL_MS) {
  addSuppress(p, ttlMs);
}
function clearAllSuppressTimers() {
  for (const timer of suppressTimers.values()) {
    window.clearTimeout(timer);
  }
  suppressTimers.clear();
  suppressed.clear();
}

// 面板显隐（localStorage 记忆）与左侧模式（大纲置左时切换 files / outline）
const showFileTree = ref<boolean>(
  localStorage.getItem("md-reader-show-tree") !== "0"
);
const showToc = ref<boolean>(
  localStorage.getItem("md-reader-show-toc") !== "0"
);
const showSettings = ref(false);
const showQuickOpen = ref(false);
const leftMode = ref<"files" | "outline">("files");
const tocOnLeft = computed(() => readingSettings.value.tocPosition === "left");
const showFileMenu = ref(false);
const showExportMenu = ref(false);
const exportBusy = ref(false);
const exportToast = ref("");
// 外部依赖探测结果（首次点开导出菜单时按需探测，启动时不拉子进程）
const pandocInfo = ref<PandocInfo | null>(null);
const pdfEnginePath = ref<string | null>(null);
let exportProbed = false;

async function ensureExportProbed() {
  if (exportProbed) return;
  exportProbed = true;
  try {
    const mod = await loadExportModule();
    void mod.checkPandoc().then((info) => (pandocInfo.value = info));
    void mod.checkPdfEngine().then((p) => (pdfEnginePath.value = p));
  } catch {
    exportProbed = false;
  }
}

function toggleFileMenu() {
  showFileMenu.value = !showFileMenu.value;
  if (showFileMenu.value) showExportMenu.value = false;
}

function toggleExportMenu() {
  showExportMenu.value = !showExportMenu.value;
  if (showExportMenu.value) {
    showFileMenu.value = false;
    void ensureExportProbed();
  }
}

// 左右分栏宽度与左下待办高度（拖拽调整，localStorage 记忆）
const { width: leftWidth, startResize: resizeLeft } = useResizable(
  "md-reader-left-w",
  260
);
const { width: rightWidth, startResize: resizeRight } = useResizable(
  "md-reader-right-w",
  240,
  { inverse: true }
);
const { height: todoHeight, startResize: resizeTodo } = useVerticalResizable(
  "md-reader-todo-h",
  230,
  { min: 130, inverse: true }
);

const treeScrollEl = ref<HTMLElement | null>(null);
const activeId = ref<string>("");

// ---- 左侧统一搜索（同时匹配文件名与全文内容，分区展示） ----
const fileFilter = ref("");
const searchCaseSensitive = ref(false);
const unifiedSearchInputRef = ref<HTMLInputElement | null>(null);

async function focusUnifiedSearch() {
  showFileTree.value = true;
  leftMode.value = "files";
  await nextTick();
  unifiedSearchInputRef.value?.focus();
  unifiedSearchInputRef.value?.select();
}

async function onTodoJump(filePath: string, line?: number) {
  const ok = await exists(filePath).catch(() => false);
  if (!ok) {
    errorMsg.value = `${t("todo.fileMissing")}: ${filePath}`;
    return;
  }
  await loadFile(filePath, "", line && line > 0 ? line : 0);
}

// ---- 活动标签的只读投影 ----
const currentFile = computed(() => activeTab.value?.path ?? "");
const draftContent = computed(() => activeTab.value?.draftContent ?? "");
const isDirty = computed(() => activeTab.value?.isDirty ?? false);
const viewMode = computed<TabViewMode>(() => activeTab.value?.viewMode ?? "live");
const headings = computed(() => activeTab.value?.headings ?? []);

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1];
}

const fileName = computed(() => {
  if (!currentFile.value) return t("app.noFile");
  return basename(currentFile.value);
});
function isSourceOnlyPath(path: string): boolean {
  return isHtmlPath(path) || isCodePath(path);
}

const isActiveHtml = computed(() => isHtmlPath(currentFile.value));
const isActiveCode = computed(() => isCodePath(currentFile.value));
const activeCodeBadge = computed(
  () => getCodeBadge(currentFile.value)?.label ?? ""
);
const activeEditorLanguage = computed<EditorLanguage>(() => {
  if (isActiveHtml.value) return "html";
  const codeLang = getCodeLanguage(currentFile.value);
  if (codeLang) return codeLang;
  return "markdown";
});
const isLivePreview = computed(
  () => viewMode.value === "live" && !isActiveHtml.value && !isActiveCode.value
);
const canExport = computed(
  () =>
    Boolean(activeTab.value?.draftContent) &&
    !isActiveHtml.value &&
    !isActiveCode.value
);
const hasActiveFile = computed(() => Boolean(activeTab.value?.path));

/** 仅展开目标文件所在的各级父目录（其余目录维持原状），并将高亮节点滚入可见区域。 */
function locateFileInTree(path: string) {
  if (!path || !rootDir.value) return;
  if (!revealFileInTree(path)) return;
  void nextTick(() => {
    const activeEl =
      treeScrollEl.value?.querySelector<HTMLElement>(".row.file.active");
    activeEl?.scrollIntoView({ block: "nearest" });
  });
}

function locateCurrentFileInTree() {
  if (!currentFile.value || !rootDir.value) return;
  showFileTree.value = true;
  leftMode.value = "files";
  locateFileInTree(currentFile.value);
}

/** 调用系统默认看图器打开本地图片文件。 */
async function openImageExternally(path: string) {
  try {
    await invoke("open_in_system_viewer", { path });
  } catch (e: any) {
    errorMsg.value = `${t("errors.openExternalFailed")}: ${e?.message ?? e}`;
  }
}

/** 调用系统默认浏览器预览当前 HTML 文件；有未保存修改时先自动保存。 */
async function openCurrentHtmlInBrowser() {
  const tab = activeTab.value;
  if (!tab || !isHtmlPath(tab.path)) return;
  if (tab.isDirty) {
    const ok = await saveTab(tab, { silent: true });
    if (!ok) return;
  }
  try {
    await invoke("open_in_browser", { path: tab.path });
  } catch (e: any) {
    errorMsg.value = `${t("errors.openExternalFailed")}: ${e?.message ?? e}`;
  }
}

/** 在资源管理器中显示该文件或目录。 */
async function openInExplorer(path: string) {
  try {
    await revealItemInDir(path);
  } catch (e: any) {
    errorMsg.value = e?.message ?? String(e);
  }
}

/** 复制路径到剪贴板；非安全上下文降级为隐藏 textarea + execCommand。 */
async function copyPath(path: string) {
  if (!path) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(path);
    } else {
      const ta = document.createElement("textarea");
      ta.value = path;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    exportToast.value = t("tabs.copiedPath");
  } catch {
    exportToast.value = t("tabs.copyFailed");
  }
}

const dialogFileName = computed(() =>
  dialogTab.value ? basename(dialogTab.value.path) : ""
);
const unsavedDialogTitle = computed(() =>
  unsavedDialogMode.value === "external"
    ? t("editor.externalChangedTitle")
    : t("editor.unsavedTitle")
);
const unsavedDialogMessage = computed(() =>
  unsavedDialogMode.value === "external"
    ? t("editor.externalChangedMessage")
    : t("editor.unsavedMessage")
);

let headingTimer: number | null = null;
let autoSaveTimer: number | null = null;
let autoSaveTabId = "";
let scrollSaveTimer: number | null = null;
let toastTimer: number | null = null;
let errorTimer: number | null = null;
let appWindow: import("@tauri-apps/api/window").Window | null = null;

function blurActiveElement() {
  const el = document.activeElement as HTMLElement | null;
  el?.blur?.();
}

function isExternalDialogOnTab(tab: Tab): boolean {
  return (
    showUnsavedDialog.value &&
    unsavedDialogMode.value === "external" &&
    dialogTab.value?.id === tab.id
  );
}

function clearAutoSaveTimer(onlyTabId?: string) {
  if (onlyTabId && autoSaveTabId !== onlyTabId) return;
  if (autoSaveTimer !== null) {
    window.clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  autoSaveTabId = "";
}

function scheduleAutoSave(tab: Tab) {
  clearAutoSaveTimer();
  if (
    !readingSettings.value.autoSave ||
    !tab.isDirty ||
    !tab.loaded ||
    isCodePath(tab.path) ||
    isExternalDialogOnTab(tab)
  ) {
    return;
  }
  autoSaveTabId = tab.id;
  autoSaveTimer = window.setTimeout(() => {
    autoSaveTimer = null;
    autoSaveTabId = "";
    if (
      tab.isDirty &&
      tab.loaded &&
      !isExternalDialogOnTab(tab) &&
      tabs.value.some((tb) => tb.id === tab.id)
    ) {
      void saveTab(tab, { silent: true });
    }
  }, 1500);
}

/** 窗口失焦或切换前把启用自动保存的脏标签静默落盘（跳过正在确认外部变更的标签）。 */
async function flushAutoSave(target?: Tab | null) {
  if (target) clearAutoSaveTimer(target.id);
  else clearAutoSaveTimer();
  if (!readingSettings.value.autoSave) return;
  const list = target
    ? [target]
    : tabs.value.filter((tb) => tb.isDirty && tb.loaded);
  for (const tab of list) {
    if (
      tab.isDirty &&
      tab.loaded &&
      !isExternalDialogOnTab(tab) &&
      tabs.value.some((tb) => tb.id === tab.id)
    ) {
      await saveTab(tab, { silent: true });
    }
  }
}

function askUnsaved(tab: Tab, mode: UnsavedDialogMode): Promise<UnsavedChoice> {
  if (unsavedResolve) return Promise.resolve("cancel");
  blurActiveElement();
  return new Promise((resolve) => {
    dialogTab.value = tab;
    unsavedDialogMode.value = mode;
    unsavedResolve = resolve;
    showUnsavedDialog.value = true;
  });
}

function resolveDialog(choice: UnsavedChoice) {
  showUnsavedDialog.value = false;
  const resolve = unsavedResolve;
  unsavedResolve = null;
  dialogTab.value = null;
  resolve?.(choice);
}

/** 将磁盘内容读进标签（新开、懒加载或重载共用）。 */
async function readFileIntoTab(
  tab: Tab,
  path: string,
  hash = "",
  sourceLine = 0,
  textQuery = ""
) {
  const text = await readTextFile(path);
  const sourceOnly = isSourceOnlyPath(path);
  tab.path = path;
  tab.loaded = true;
  tab.content = text;
  tab.draftContent = text;
  tab.isDirty = false;
  tab.viewMode = sourceOnly ? "source" : "live";
  tab.headings = sourceOnly ? [] : extractHeadings(text);
  tab.pendingHash = hash;
  tab.pendingTextQuery = textQuery;
  tab.pendingSourceLine = sourceLine;
  tab.pendingScrollTop =
    hash || textQuery || sourceLine > 0 ? 0 : getScroll(path);
  tab.scrollTop = tab.pendingScrollTop;
  pushRecent(path);
  errorMsg.value = "";
}

/** 懒加载标签：非活动恢复标签首次被切到时再读盘，减少启动内存与 I/O。 */
async function ensureTabLoaded(tab: Tab): Promise<boolean> {
  if (tab.loaded) return true;
  try {
    await readFileIntoTab(
      tab,
      tab.path,
      tab.pendingHash,
      tab.pendingSourceLine,
      tab.pendingTextQuery
    );
    return true;
  } catch (e: any) {
    errorMsg.value = `${t("errors.readFailed")}: ${e?.message || e}`;
    return false;
  }
}

/** 按标题锚点或标题原文查找对应源码行。 */
function findHeadingLine(tab: Tab, hash: string): number {
  const norm = hash.trim().toLowerCase();
  if (!norm) return 0;
  for (const h of tab.headings) {
    let decodedId = h.id;
    try {
      decodedId = decodeURIComponent(h.id);
    } catch {
      /* ignore */
    }
    if (
      h.id.toLowerCase() === norm ||
      decodedId.toLowerCase() === norm ||
      h.text.trim().toLowerCase() === norm
    ) {
      return h.line;
    }
  }
  return 0;
}

/** 消费当前活动标签的定位指令（命中行 > 指定文本 > hash 标题 > 上次滚动位置 > 顶部）。 */
function applyPendingPosition(tab: Tab) {
  void nextTick(() => {
    if (activeTabId.value !== tab.id || !editorRef.value) return;
    if (tab.pendingSourceLine > 0) {
      const targetLine = tab.pendingSourceLine;
      tab.pendingSourceLine = 0;
      tab.pendingHash = "";
      tab.pendingTextQuery = "";
      tab.pendingScrollTop = 0;
      editorRef.value.scrollToLine(targetLine);
      return;
    }
    if (tab.pendingTextQuery) {
      const query = tab.pendingTextQuery;
      tab.pendingTextQuery = "";
      tab.pendingHash = "";
      tab.pendingScrollTop = 0;
      const found = editorRef.value.scrollToText(query);
      if (!found) {
        exportToast.value = t("app.linkTargetNotFound");
      }
      return;
    }
    if (tab.pendingHash) {
      const hash = tab.pendingHash;
      tab.pendingHash = "";
      tab.pendingScrollTop = 0;
      const line = findHeadingLine(tab, hash);
      if (line > 0) {
        editorRef.value.scrollToLine(line);
        return;
      }
      if (editorRef.value.scrollToText(hash)) return;
    }
    const targetTop = tab.pendingScrollTop || tab.scrollTop || 0;
    tab.pendingScrollTop = 0;
    editorRef.value.setScrollTop(targetTop);
    window.requestAnimationFrame(() => {
      if (editorRef.value && activeTabId.value === tab.id) {
        const topLine = editorRef.value.getTopVisibleLine();
        editorTopLine.value = topLine;
        syncActiveHeadingFromLine(topLine);
      }
    });
  });
}

/**
 * 打开文件（核心入口）：图片调系统默认看图器；MD/HTML 已被打开则激活并按
 * line / textQuery / hash / 原滚动位置定位，否则新建标签读入。
 */
async function loadFile(path: string, hash = "", line = 0, textQuery = "") {
  if (isImagePath(path)) {
    await openImageExternally(path);
    return;
  }
  const existing = findTabByPath(path);
  if (existing) {
    if (activeTab.value && activeTab.value.id !== existing.id) {
      editorRef.value?.flushPendingEdits?.();
    }
    saveCurrentScroll();
    if (activeTab.value && activeTab.value.id !== existing.id) {
      await flushAutoSave(activeTab.value);
    }
    if (line > 0) {
      existing.pendingSourceLine = line;
      existing.pendingHash = "";
      existing.pendingTextQuery = "";
      existing.pendingScrollTop = 0;
    } else if (textQuery) {
      existing.pendingTextQuery = textQuery;
      existing.pendingHash = "";
      existing.pendingSourceLine = 0;
      existing.pendingScrollTop = 0;
    } else if (hash) {
      existing.pendingHash = hash;
      existing.pendingTextQuery = "";
      existing.pendingSourceLine = 0;
      existing.pendingScrollTop = 0;
    } else {
      existing.pendingHash = "";
      existing.pendingTextQuery = "";
      existing.pendingSourceLine = 0;
      existing.pendingScrollTop = existing.scrollTop;
    }
    const wasActive = existing.id === activeTabId.value;
    if (!existing.loaded) {
      const ok = await ensureTabLoaded(existing);
      if (!ok) return;
    }
    activateTab(existing.id);
    if (wasActive) applyPendingPosition(existing);
    return;
  }

  editorRef.value?.flushPendingEdits?.();
  saveCurrentScroll();
  if (activeTab.value) await flushAutoSave(activeTab.value);
  const tab = createTab(path, false);
  try {
    await readFileIntoTab(tab, path, hash, line, textQuery);
  } catch (e: any) {
    errorMsg.value = `${t("errors.readFailed")}: ${e?.message || e}`;
    return;
  }
  tabs.value.push(tab);
  activateTab(tab.id);
}

/** 无条件从磁盘重载标签内容。 */
async function forceReloadTab(tab: Tab) {
  try {
    const text = await readTextFile(tab.path);
    tab.loaded = true;
    tab.content = text;
    tab.draftContent = text;
    tab.isDirty = false;
    tab.headings = isSourceOnlyPath(tab.path) ? [] : extractHeadings(text);
    if (tab.id === activeTabId.value) {
      tab.pendingHash = "";
      tab.pendingScrollTop = tab.scrollTop;
      applyPendingPosition(tab);
    }
  } catch (e: any) {
    errorMsg.value = `${t("errors.readFailed")}: ${e?.message || e}`;
  }
}

/** 切换标签：先刷入未提交表格编辑、保存当前滚动位置并触发自动保存，再切入并按需懒加载。 */
async function switchToTab(id: string) {
  if (id === activeTabId.value) return;
  editorRef.value?.flushPendingEdits?.();
  saveCurrentScroll();
  if (activeTab.value) await flushAutoSave(activeTab.value);
  const tab = tabs.value.find((x) => x.id === id);
  if (!tab) return;
  if (!tab.loaded) {
    const ok = await ensureTabLoaded(tab);
    if (!ok) return;
  }
  tab.pendingHash = "";
  tab.pendingSourceLine = 0;
  tab.pendingScrollTop = tab.scrollTop;
  activateTab(id);
}

function findNextTab(): string {
  const idx = tabs.value.findIndex((t) => t.id === activeTabId.value);
  if (idx < 0 || tabs.value.length === 0) return "";
  return tabs.value[(idx + 1) % tabs.value.length].id;
}

function findPrevTab(): string {
  const idx = tabs.value.findIndex((t) => t.id === activeTabId.value);
  if (idx < 0 || tabs.value.length === 0) return "";
  return tabs.value[(idx - 1 + tabs.value.length) % tabs.value.length].id;
}

/** 刷新文件树与当前活动文件。 */
async function handleRefresh() {
  editorRef.value?.flushPendingEdits?.();
  saveCurrentScroll();
  if (editorRef.value && activeTab.value) {
    activeTab.value.pendingSourceLine = editorRef.value.getTopVisibleLine();
  }
  if (rootDir.value) {
    await refreshTree();
  }
  const tab = activeTab.value;
  if (tab?.path) await refreshTab(tab.id);
}

async function performSaveTabOnce(
  tab: Tab,
  opts?: { silent?: boolean; refreshTree?: boolean }
): Promise<boolean> {
  if (!tab.path || !tab.loaded) return false;
  savingCount.value += 1;
  const targetPath = tab.path;
  const snapshot = tab.draftContent;
  try {
    addSuppress(targetPath);
    await writeTextFile(targetPath, snapshot);
    if (samePath(tab.path, targetPath)) {
      tab.content = snapshot;
      tab.isDirty = tab.draftContent !== snapshot;
      tab.headings = isSourceOnlyPath(tab.path)
        ? []
        : extractHeadings(tab.draftContent);
      if (tab.isDirty && tabs.value.some((tb) => tb.id === tab.id)) {
        scheduleAutoSave(tab);
      }
    }
    if (!opts?.silent) {
      exportToast.value = t("editor.saved");
    }
    if (opts?.refreshTree) {
      await refreshTree();
    }
    scheduleSuppressClear(targetPath);
    return true;
  } catch (e: any) {
    clearSuppress(targetPath);
    errorMsg.value = `${t("editor.saveFailed")}: ${e?.message ?? e}`;
    return false;
  } finally {
    savingCount.value = Math.max(0, savingCount.value - 1);
  }
}

/**
 * 保存标签到磁盘（Ctrl+S 或自动保存共用，按 tab.id 串行排队，跨标签互不阻塞）。
 * silent=true 时不弹保存成功提示、也不重扫文件树，保证自动保存零打扰且省 CPU。
 */
async function saveTab(
  tab: Tab,
  opts?: { silent?: boolean; refreshTree?: boolean }
): Promise<boolean> {
  if (!tab.path || !tab.loaded || isCodePath(tab.path)) return false;
  const prev = tabSaveQueues.get(tab.id) ?? Promise.resolve(true);
  const next = prev
    .catch(() => false)
    .then(async () => {
      if (!tab.isDirty && opts?.silent && !opts?.refreshTree) {
        return true;
      }
      return performSaveTabOnce(tab, opts);
    });
  tabSaveQueues.set(tab.id, next);
  try {
    return await next;
  } finally {
    if (tabSaveQueues.get(tab.id) === next) {
      tabSaveQueues.delete(tab.id);
    }
  }
}

async function saveCurrentFile(): Promise<boolean> {
  editorRef.value?.flushPendingEdits?.();
  const tab = activeTab.value;
  if (!tab || isCodePath(tab.path)) return false;
  clearAutoSaveTimer(tab.id);
  return saveTab(tab);
}

/** 另存为：写新路径、去重已打开同路径标签、标签改指向新文件，并更新最近列表与文件树。 */
async function saveAsCurrentFile(): Promise<boolean> {
  editorRef.value?.flushPendingEdits?.();
  clearAutoSaveTimer();
  const tab = activeTab.value;
  if (!tab || !tab.loaded || isCodePath(tab.path)) return false;
  const htmlMode = isHtmlPath(tab.path);
  const dest = await save({
    title: t("editor.saveAs"),
    defaultPath:
      fileName.value.replace(/\.[^.]+$/, "") + (htmlMode ? ".html" : ".md"),
    filters: htmlMode
      ? [
          { name: "HTML", extensions: ["html", "htm"] },
          { name: "Markdown", extensions: ["md", "markdown", "mdx", "txt"] },
        ]
      : [
          { name: "Markdown", extensions: ["md", "markdown", "mdx", "txt"] },
          { name: "HTML", extensions: ["html", "htm"] },
        ],
  });
  if (!dest) return false;
  savingCount.value += 1;
  const snapshot = tab.draftContent;
  try {
    addSuppress(dest);
    await writeTextFile(dest, snapshot);
    for (const other of [...tabs.value]) {
      if (other.id !== tab.id && samePath(other.path, dest)) {
        clearAutoSaveTimer(other.id);
        removeTab(other.id);
      }
    }
    tab.content = snapshot;
    tab.path = dest;
    tab.isDirty = tab.draftContent !== snapshot;
    if (isSourceOnlyPath(dest)) tab.viewMode = "source";
    tab.headings = isSourceOnlyPath(dest) ? [] : extractHeadings(tab.draftContent);
    if (tab.isDirty) {
      scheduleAutoSave(tab);
    }
    pushRecent(dest);
    exportToast.value = `${t("editor.saved")}: ${dest}`;
    await refreshTree();
    scheduleSuppressClear(dest);
    persist();
    return true;
  } catch (e: any) {
    clearSuppress(dest);
    errorMsg.value = `${t("editor.saveFailed")}: ${e?.message ?? e}`;
    return false;
  } finally {
    savingCount.value = Math.max(0, savingCount.value - 1);
  }
}

/** 关闭单个标签：开启自动保存时静默保存后直接关闭；否则脏标签弹确认框。 */
async function closeTab(id: string) {
  if (id === activeTabId.value) {
    editorRef.value?.flushPendingEdits?.();
  }
  const tab = tabs.value.find((x) => x.id === id);
  if (!tab) return;
  if (tab.isDirty) {
    if (readingSettings.value.autoSave) {
      const ok = await saveTab(tab, { silent: true });
      if (!ok) return;
    } else {
      if (id !== activeTabId.value) await switchToTab(id);
      const choice = await askUnsaved(tab, "unsaved");
      if (choice === "cancel") return;
      if (choice === "save") {
        const ok = await saveTab(tab);
        if (!ok) return;
      }
    }
  }
  clearAutoSaveTimer(id);
  removeTab(id);
}

/** 逐个确认（或自动保存）所有脏标签（关窗口/关闭全部前）。 */
async function confirmCloseAll(): Promise<boolean> {
  editorRef.value?.flushPendingEdits?.();
  if (readingSettings.value.autoSave) {
    for (const tab of tabs.value.filter((x) => x.isDirty && x.loaded)) {
      const ok = await saveTab(tab, { silent: true });
      if (!ok) return false;
    }
    return true;
  }
  for (const tab of tabs.value.filter((x) => x.isDirty)) {
    activateTab(tab.id);
    const choice = await askUnsaved(tab, "unsaved");
    if (choice === "cancel") return false;
    if (choice === "save") {
      const ok = await saveTab(tab);
      if (!ok) return false;
    } else {
      clearAutoSaveTimer(tab.id);
      tab.isDirty = false;
    }
  }
  return true;
}

function onDialogSave() {
  resolveDialog("save");
}
function onDialogDiscard() {
  resolveDialog("discard");
}
function onDialogCancel() {
  resolveDialog("cancel");
}

async function closeOthers(id: string) {
  editorRef.value?.flushPendingEdits?.();
  const keep = tabs.value.find((x) => x.id === id);
  if (!keep || tabs.value.length <= 1) return;
  const others = tabs.value.filter((x) => x.id !== id);
  for (const tab of others) {
    if (tab.isDirty) {
      if (readingSettings.value.autoSave) {
        const ok = await saveTab(tab, { silent: true });
        if (!ok) return;
      } else {
        if (tab.id !== activeTabId.value) await switchToTab(tab.id);
        const choice = await askUnsaved(tab, "unsaved");
        if (choice === "cancel") return;
        if (choice === "save") {
          const ok = await saveTab(tab);
          if (!ok) return;
        }
      }
    }
  }
  for (const tab of others) {
    clearAutoSaveTimer(tab.id);
    removeTab(tab.id);
  }
  if (!keep.loaded) {
    await ensureTabLoaded(keep);
  }
  activateTab(keep.id);
}

async function closeAll() {
  const ok = await confirmCloseAll();
  if (!ok) return;
  clearAutoSaveTimer();
  for (const tab of [...tabs.value]) removeTab(tab.id);
}

async function syncTabDiskBaseline(tab: Tab) {
  try {
    const diskText = await readTextFile(tab.path);
    tab.content = diskText;
    tab.isDirty = tab.draftContent !== diskText;
  } catch {
    /* ignore: 文件可能已被外部移除 */
  }
}

async function refreshTab(id: string) {
  if (id === activeTabId.value) {
    editorRef.value?.flushPendingEdits?.();
  }
  const tab = tabs.value.find((x) => x.id === id);
  if (!tab) return;
  if (!tab.loaded) {
    await ensureTabLoaded(tab);
    return;
  }
  if (tab.isDirty) {
    clearAutoSaveTimer(tab.id);
    if (id !== activeTabId.value) await switchToTab(id);
    const choice = await askUnsaved(tab, "external");
    if (choice === "save") {
      await forceReloadTab(tab);
    } else {
      await syncTabDiskBaseline(tab);
    }
    return;
  }
  await forceReloadTab(tab);
}

/** 方案 A 视图切换：实时预览 ↔ 源码编辑（同一 CodeMirror 实例热切换，保留撤销栈与行位置）。 */
function toggleEditorMode() {
  editorRef.value?.flushPendingEdits?.();
  const tab = activeTab.value;
  if (!tab || isSourceOnlyPath(tab.path)) return;
  const line = editorRef.value?.getTopVisibleLine() ?? 1;
  tab.viewMode = tab.viewMode === "live" ? "source" : "live";
  void nextTick(() => editorRef.value?.scrollToLine(line));
}

/** 把当前编辑器滚动位置写回标签 + 持久化历史（切换标签与重启均可恢复）。 */
function saveCurrentScroll() {
  const tab = activeTab.value;
  if (tab && tab.path && tab.loaded && editorRef.value) {
    const top = editorRef.value.getScrollTop();
    tab.scrollTop = top;
    saveScroll(tab.path, top);
  }
}

// ---- 大纲同步：编辑器滚动上报顶部源码行 → 高亮大纲 / 点击定位 ----
const editorTopLine = ref(1);

function syncActiveHeadingFromLine(line: number) {
  let current = "";
  for (const h of headings.value) {
    if (h.line <= line) current = h.id;
    else break;
  }
  activeId.value = current;
}

function onEditorScrollLine(line: number) {
  editorTopLine.value = line;
  syncActiveHeadingFromLine(line);
  if (scrollSaveTimer) window.clearTimeout(scrollSaveTimer);
  scrollSaveTimer = window.setTimeout(saveCurrentScroll, 400);
}

function handleTocJump(id: string) {
  const heading = headings.value.find((h) => h.id === id);
  if (heading && heading.line > 0) {
    editorRef.value?.scrollToLine(heading.line);
  }
}

function withMarkdownExtension(path: string): string {
  return /\.(md|markdown|mdx|txt)$/i.test(path) ? path : `${path}.md`;
}

/** 在指定路径创建空 Markdown 文件并在实时模式打开。 */
async function createMarkdownAtPath(rawPath: string) {
  editorRef.value?.flushPendingEdits?.();
  saveCurrentScroll();
  if (activeTab.value) await flushAutoSave(activeTab.value);
  const path = withMarkdownExtension(rawPath);
  savingCount.value += 1;
  try {
    addSuppress(path);
    await writeTextFile(path, "");
    let tab = findTabByPath(path);
    if (!tab) {
      tab = createTab(path, true);
      tabs.value.push(tab);
    }
    tab.path = path;
    tab.loaded = true;
    tab.content = "";
    tab.draftContent = "";
    tab.isDirty = false;
    tab.viewMode = "live";
    tab.headings = [];
    tab.pendingHash = "";
    tab.pendingScrollTop = 0;
    tab.pendingSourceLine = 0;
    tab.scrollTop = 0;
    pushRecent(path);
    activateTab(tab.id);
    errorMsg.value = "";
    exportToast.value = `${t("editor.created")}: ${basename(path)}`;
    await refreshTree();
    locateFileInTree(path);
    scheduleSuppressClear(path);
    persist();
    await nextTick();
    editorRef.value?.focus();
  } catch (e: any) {
    clearSuppress(path);
    errorMsg.value = `${t("editor.createFailed")}: ${e?.message ?? e}`;
  } finally {
    savingCount.value = Math.max(0, savingCount.value - 1);
  }
}

async function createNewFile() {
  const dest = await save({
    title: t("editor.newFile"),
    defaultPath: "untitled.md",
    filters: [
      { name: "Markdown", extensions: ["md", "markdown", "mdx", "txt"] },
    ],
  });
  if (!dest) return;
  await createMarkdownAtPath(dest);
}

async function pickFile() {
  const selected = await open({
    multiple: false,
    filters: [
      {
        name: "Markdown / HTML / Code",
        extensions: [
          "md",
          "markdown",
          "mdx",
          "txt",
          "html",
          "htm",
          ...CODE_EXTENSIONS,
        ],
      },
      {
        name: "Code / Config",
        extensions: [...CODE_EXTENSIONS],
      },
      {
        name: "Images",
        extensions: [
          "png",
          "jpg",
          "jpeg",
          "gif",
          "webp",
          "svg",
          "bmp",
          "ico",
          "avif",
        ],
      },
    ],
  });
  if (typeof selected === "string") await loadFile(selected);
}

async function pickFolder() {
  const dir = await openFolder();
  if (dir) {
    fileFilter.value = "";
    await watcher.sync(dir, watchFilePaths());
    locateFileInTree(currentFile.value);
  }
}

function watchFilePaths(): string[] {
  const root = rootDir.value
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  return tabs.value
    .map((tb) => tb.path)
    .filter((p) => {
      if (!p) return false;
      if (!root) return true;
      const normalized = p.replace(/\\/g, "/").toLowerCase();
      return !normalized.startsWith(root + "/");
    });
}

let watchSyncTimer: number | null = null;
function scheduleWatchSync() {
  if (watchSyncTimer) window.clearTimeout(watchSyncTimer);
  watchSyncTimer = window.setTimeout(() => {
    watchSyncTimer = null;
    void watcher.sync(rootDir.value, watchFilePaths());
  }, 200);
}

watcher.onChanged(async (paths) => {
  const externalPaths = paths.filter((p) => !isSuppressed(p));
  if (externalPaths.length === 0) return;
  await refreshTree();
  window.setTimeout(() => {
    void onFilesChanged(externalPaths);
  }, 150);
});

async function onFilesChanged(paths: string[]) {
  for (const tab of [...tabs.value]) {
    if (!paths.some((p) => samePath(p, tab.path))) continue;
    if (isSuppressed(tab.path)) continue;
    if (!tab.loaded) continue;
    if (!tab.isDirty) {
      await forceReloadTab(tab);
    } else {
      if (showUnsavedDialog.value) continue;
      clearAutoSaveTimer(tab.id);
      if (tab.id !== activeTabId.value) {
        editorRef.value?.flushPendingEdits?.();
        saveCurrentScroll();
        activateTab(tab.id);
      }
      const choice = await askUnsaved(tab, "external");
      if (choice === "save") {
        await forceReloadTab(tab);
      } else {
        await syncTabDiskBaseline(tab);
      }
    }
  }
}

function closeFolder() {
  fileFilter.value = "";
  clearRoot();
  scheduleWatchSync();
}

async function getInitialOpenFile(): Promise<string> {
  try {
    const path = await invoke<string | null>("initial_open_file");
    return typeof path === "string" ? path : "";
  } catch {
    return "";
  }
}

/**
 * 启动恢复标签页（多标签懒加载）：仅立即读入活动标签，其余标签先放轻占位，
 * 切到时再从磁盘读入，减少启动延迟与多开标签时的常驻内存。
 */
async function restoreTabs(initialPath = "") {
  if (!readingSettings.value.restoreTabs) {
    if (initialPath) await loadFile(initialPath);
    return;
  }
  const persisted = loadPersisted();
  let paths: string[] = [];
  let activePath = "";
  if (persisted && persisted.paths.length) {
    paths = persisted.paths;
    activePath = persisted.activePath;
  } else {
    const last = localStorage.getItem("md-reader-last-file");
    if (last) {
      paths = [last];
      activePath = last;
    }
  }
  let targetTab: Tab | null = null;
  for (const path of paths) {
    if (!path || findTabByPath(path)) continue;
    const tab = createTab(path, false);
    if (isSourceOnlyPath(path)) tab.viewMode = "source";
    tab.scrollTop = getScroll(path);
    tabs.value.push(tab);
    if (samePath(path, activePath)) targetTab = tab;
  }
  if (!targetTab && tabs.value.length) targetTab = tabs.value[0];

  if (initialPath) {
    await loadFile(initialPath);
    return;
  }
  if (targetTab) {
    const ok = await ensureTabLoaded(targetTab);
    if (ok) {
      activateTab(targetTab.id);
    } else {
      removeTab(targetTab.id);
      const fallback = tabs.value[0];
      if (fallback && (await ensureTabLoaded(fallback))) {
        activateTab(fallback.id);
      }
    }
  }
}

const { themeMode, effectiveTheme } = useTheme();

const themeIcon = computed(() => {
  if (themeMode.value === "light") return "☀️";
  if (themeMode.value === "dark") return "🌙";
  return "🌗";
});

function toggleTheme() {
  if (themeMode.value === "system") themeMode.value = "light";
  else if (themeMode.value === "light") themeMode.value = "dark";
  else themeMode.value = "system";
}

// ---- 后台离屏导出 / 打印 / 复制富文本（实时与源码模式均可一键直出） ----

function cleanExportTitle(rawName: string): string {
  return (
    (rawName || "document").replace(/\s*\*$/, "").replace(/\.[^.]+$/, "") ||
    "document"
  );
}

async function exportHtml() {
  showExportMenu.value = false;
  editorRef.value?.flushPendingEdits?.();
  if (!canExport.value) return;
  const content = draftContent.value;
  const file = currentFile.value;
  const root = rootDir.value;
  const baseName = fileName.value || "document.html";
  exportBusy.value = true;
  try {
    const mod = await loadExportModule();
    const out = await mod.withOffscreenRenderedBody(
      content,
      file,
      root,
      (body) => mod.exportToHtml(body, baseName, file || undefined)
    );
    if (out) exportToast.value = `${t("export.html")}: ${basename(out)}`;
  } catch (e: any) {
    errorMsg.value = `${t("export.exportFailed")}: ${e?.message ?? e}`;
  } finally {
    exportBusy.value = false;
  }
}

async function exportDocx() {
  showExportMenu.value = false;
  editorRef.value?.flushPendingEdits?.();
  if (!canExport.value) return;
  const content = draftContent.value;
  const file = currentFile.value;
  const root = rootDir.value;
  const baseName = fileName.value || "document";
  const docTitle = cleanExportTitle(baseName);
  exportBusy.value = true;
  exportToast.value = t("export.generatingDocx");
  try {
    const mod = await loadExportModule();
    const out = await mod.withOffscreenRenderedBody(
      content,
      file,
      root,
      (body) => mod.exportToDocx(body, baseName, docTitle, file || undefined)
    );
    if (out) exportToast.value = `${t("export.exportedDocx")}: ${out}`;
    else exportToast.value = "";
  } catch (e: any) {
    errorMsg.value = `${t("export.docxFailed")}: ${e?.message ?? e}`;
    exportToast.value = "";
  } finally {
    exportBusy.value = false;
  }
}

async function exportPdf() {
  showExportMenu.value = false;
  editorRef.value?.flushPendingEdits?.();
  if (!canExport.value) return;
  const content = draftContent.value;
  const file = currentFile.value;
  const root = rootDir.value;
  const baseName = fileName.value || "document";
  const docTitle = cleanExportTitle(baseName);
  exportBusy.value = true;
  exportToast.value = t("export.generatingPdf");
  try {
    const mod = await loadExportModule();
    const result = await mod.withOffscreenRenderedBody(
      content,
      file,
      root,
      (body) =>
        mod.exportToPdf(
          body,
          baseName,
          docTitle,
          file || undefined,
          async () => {
            const picked = await open({
              title: t("export.chooseEdgePath"),
              multiple: false,
              filters: [
                { name: "Edge / Chrome", extensions: ["exe"] },
                { name: t("app.allFiles"), extensions: ["*"] },
              ],
            });
            return typeof picked === "string" ? picked : null;
          }
        )
    );
    if (result) {
      pdfEnginePath.value = result.edge_path;
      const sec = (result.elapsed_ms / 1000).toFixed(1);
      exportToast.value = `${t("export.exportedPdf")} (${sec}s): ${result.out_path}`;
    } else {
      exportToast.value = "";
    }
  } catch (e: any) {
    const msg = e?.message || (typeof e === "string" ? e : JSON.stringify(e));
    errorMsg.value = `${t("export.pdfFailed")}: ${msg}`;
    exportToast.value = "";
  } finally {
    exportBusy.value = false;
  }
}

async function exportImage() {
  showExportMenu.value = false;
  editorRef.value?.flushPendingEdits?.();
  if (!canExport.value) return;
  const content = draftContent.value;
  const file = currentFile.value;
  const root = rootDir.value;
  const baseName = fileName.value || "document";
  exportBusy.value = true;
  exportToast.value = t("export.generatingPng");
  try {
    const [mod, imgMod] = await Promise.all([
      loadExportModule(),
      loadExportImageModule(),
    ]);
    const out = await mod.withOffscreenRenderedBody(
      content,
      file,
      root,
      (body) => imgMod.exportToPng(body, baseName, file || undefined)
    );
    if (out) exportToast.value = `${t("export.exportedPng")}: ${out}`;
    else exportToast.value = "";
  } catch (e: any) {
    errorMsg.value = `${t("export.exportFailed")}: ${e?.message ?? e}`;
    exportToast.value = "";
  } finally {
    exportBusy.value = false;
  }
}

async function doPrint() {
  showExportMenu.value = false;
  editorRef.value?.flushPendingEdits?.();
  if (!canExport.value) return;
  const content = draftContent.value;
  const file = currentFile.value;
  const root = rootDir.value;
  const docTitle = cleanExportTitle(fileName.value);
  exportBusy.value = true;
  try {
    const mod = await loadExportModule();
    await mod.withOffscreenRenderedBody(
      content,
      file,
      root,
      (body) => mod.printDocument(body, docTitle)
    );
  } catch (e: any) {
    errorMsg.value = `${t("export.exportFailed")}: ${e?.message ?? e}`;
  } finally {
    exportBusy.value = false;
  }
}

async function copyRichText() {
  showExportMenu.value = false;
  editorRef.value?.flushPendingEdits?.();
  if (!canExport.value) return;
  const content = draftContent.value;
  const file = currentFile.value;
  const root = rootDir.value;
  exportBusy.value = true;
  try {
    const mod = await loadExportModule();
    const ok = await mod.copyAsRichText(content, file, root);
    exportToast.value = ok ? t("export.copiedRichText") : t("tabs.copyFailed");
  } catch (e: any) {
    errorMsg.value = `${t("tabs.copyFailed")}: ${e?.message ?? e}`;
  } finally {
    exportBusy.value = false;
  }
}

/** 全局搜索结果点击 → 打开文件并直接跳到命中行。 */
function onSearchOpen(path: string, line: number) {
  void loadFile(path, "", line);
}

/** 统一本地超链接跳转（本文标题/本文指定文本/跨文档标题或文本/本机其他文件）。 */
async function onLocalLink(target: ResolvedLocalLink) {
  if (target.kind === "same-doc") {
    const tab = activeTab.value;
    if (!tab || !editorRef.value) return;
    if (target.textQuery) {
      const ok = editorRef.value.scrollToText(target.textQuery);
      if (!ok) exportToast.value = t("app.linkTargetNotFound");
      return;
    }
    if (target.hash) {
      const line = findHeadingLine(tab, target.hash);
      if (line > 0) {
        editorRef.value.scrollToLine(line);
      } else if (!editorRef.value.scrollToText(target.hash)) {
        exportToast.value = t("app.linkTargetNotFound");
      }
    }
    return;
  }
  if (target.kind === "doc") {
    const docPath =
      target.path.startsWith("//") && navigator.userAgent.includes("Windows")
        ? target.path.replace(/\//g, "\\")
        : target.path;
    await loadFile(docPath, target.hash, 0, target.textQuery);
    return;
  }
  const externalPath =
    target.path.startsWith("//") && navigator.userAgent.includes("Windows")
      ? target.path.replace(/\//g, "\\")
      : target.path;
  try {
    await invoke("open_local_file", { path: externalPath });
  } catch (e: any) {
    errorMsg.value = `${t("errors.openExternalFailed")}: ${e?.message ?? e}`;
  }
}

// ---- 可视化插入超链接弹窗 ----
const linkDialog = ref({
  visible: false,
  text: "",
  from: 0,
  to: 0,
});

function onOpenLinkDialog(payload: { text: string; from: number; to: number }) {
  linkDialog.value = {
    visible: true,
    text: payload.text,
    from: payload.from,
    to: payload.to,
  };
}

function onInsertLink(markdown: string) {
  editorRef.value?.replaceRange(linkDialog.value.from, linkDialog.value.to, markdown);
}

/** 编辑器内容变更：更新草稿 + 重算脏标记 + 防抖更新大纲 + 可选自动保存。 */
function onDraftUpdate(value: string) {
  const tab = activeTab.value;
  if (!tab || isCodePath(tab.path)) return;
  tab.draftContent = value;
  tab.isDirty = value !== tab.content;
  scheduleAutoSave(tab);
  if (isSourceOnlyPath(tab.path)) return;
  if (headingTimer) clearTimeout(headingTimer);
  headingTimer = window.setTimeout(() => {
    tab.headings = extractHeadings(value);
  }, 200);
}

function dirOf(p: string): string {
  const normalized = p.replace(/\\/g, "/");
  const i = normalized.lastIndexOf("/");
  return i < 0 ? "" : normalized.slice(0, i);
}

// ---- 文件树右键菜单 + 新建/重命名/移动/移入回收站弹窗 ----
const treeMenu = ref<{
  visible: boolean;
  x: number;
  y: number;
  node: TreeNode | null;
  isRootEmpty: boolean;
}>({
  visible: false,
  x: 0,
  y: 0,
  node: null,
  isRootEmpty: false,
});

const namePrompt = ref<{
  visible: boolean;
  mode: "new-file" | "new-folder" | "rename";
  title: string;
  placeholder: string;
  value: string;
  baseDir: string;
  oldPath: string;
  isDir: boolean;
}>({
  visible: false,
  mode: "new-file",
  title: "",
  placeholder: "",
  value: "",
  baseDir: "",
  oldPath: "",
  isDir: false,
});
const namePromptInput = ref<HTMLInputElement | null>(null);

const moveDialog = ref<{
  visible: boolean;
  node: TreeNode | null;
  sourceAbsPath: string;
  filter: string;
}>({
  visible: false,
  node: null,
  sourceAbsPath: "",
  filter: "",
});
const moveFilterInput = ref<HTMLInputElement | null>(null);

const deleteDialogRef = ref<HTMLElement | null>(null);
const deleteDialog = ref<{
  visible: boolean;
  name: string;
  absPath: string;
  isDir: boolean;
}>({
  visible: false,
  name: "",
  absPath: "",
  isDir: false,
});

function resolveTreeNodeAbsPath(node: TreeNode): string {
  if (!node.isDir) return node.path;
  const root = rootDir.value.replace(/[\\/]+$/, "");
  return node.path ? `${root}/${node.path}` : root;
}

function clampMenuCoords(x: number, y: number): { x: number; y: number } {
  const menuW = 200;
  const menuH = 310;
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - menuW - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - menuH - 8)),
  };
}

function onTreeContextMenu(e: MouseEvent, node: TreeNode) {
  const pos = clampMenuCoords(e.clientX, e.clientY);
  treeMenu.value = {
    visible: true,
    x: pos.x,
    y: pos.y,
    node,
    isRootEmpty: false,
  };
}

function onTreeEmptyContextMenu(e: MouseEvent) {
  if (!rootDir.value) return;
  const pos = clampMenuCoords(e.clientX, e.clientY);
  treeMenu.value = {
    visible: true,
    x: pos.x,
    y: pos.y,
    node: null,
    isRootEmpty: true,
  };
}

function closeTreeMenu() {
  treeMenu.value.visible = false;
}

function targetDirForMenu(): string {
  if (treeMenu.value.isRootEmpty || !treeMenu.value.node) {
    return rootDir.value.replace(/[\\/]+$/, "");
  }
  const node = treeMenu.value.node;
  return node.isDir ? resolveTreeNodeAbsPath(node) : dirOf(node.path);
}

async function openNamePrompt(opts: {
  mode: "new-file" | "new-folder" | "rename";
  title: string;
  placeholder: string;
  value: string;
  baseDir: string;
  oldPath: string;
  isDir: boolean;
}) {
  namePrompt.value = { visible: true, ...opts };
  await nextTick();
  namePromptInput.value?.focus();
  namePromptInput.value?.select();
}

function onTreeNewFile() {
  const baseDir = targetDirForMenu();
  closeTreeMenu();
  if (!baseDir) return;
  void openNamePrompt({
    mode: "new-file",
    title: t("app.newFilePromptTitle"),
    placeholder: t("app.fileNamePlaceholder"),
    value: "untitled.md",
    baseDir,
    oldPath: "",
    isDir: false,
  });
}

function onTreeNewFolder() {
  const baseDir = targetDirForMenu();
  closeTreeMenu();
  if (!baseDir) return;
  void openNamePrompt({
    mode: "new-folder",
    title: t("app.newFolderPromptTitle"),
    placeholder: t("app.folderNamePlaceholder"),
    value: "",
    baseDir,
    oldPath: "",
    isDir: true,
  });
}

function onTreeRename() {
  const node = treeMenu.value.node;
  closeTreeMenu();
  if (!node) return;
  const absPath = resolveTreeNodeAbsPath(node);
  void openNamePrompt({
    mode: "rename",
    title: t("app.renamePromptTitle"),
    placeholder: t("app.fileNamePlaceholder"),
    value: node.name,
    baseDir: dirOf(absPath),
    oldPath: absPath,
    isDir: node.isDir,
  });
}

async function onTreeMove() {
  const node = treeMenu.value.node;
  closeTreeMenu();
  if (!node || !rootDir.value) return;
  moveDialog.value = {
    visible: true,
    node,
    sourceAbsPath: resolveTreeNodeAbsPath(node),
    filter: "",
  };
  await nextTick();
  moveFilterInput.value?.focus();
}

/** 移动弹窗里可选的目标目录列表（含根目录；移动文件夹时自动排除自身及子目录）。 */
const moveTargetDirs = computed(() => {
  const rootAbs = rootDir.value.replace(/[\\/]+$/, "");
  const moving = moveDialog.value.node;
  const movingRel = moving?.isDir ? moving.path.toLowerCase() : "";
  const q = moveDialog.value.filter.trim().toLowerCase();

  const items: { label: string; rel: string; abs: string }[] = [
    { label: `${t("app.moveRootDir")} (/)`, rel: "", abs: rootAbs },
  ];
  for (const rel of allDirPaths.value) {
    if (
      movingRel &&
      (rel.toLowerCase() === movingRel ||
        rel.toLowerCase().startsWith(movingRel + "/"))
    ) {
      continue;
    }
    items.push({ label: rel, rel, abs: `${rootAbs}/${rel}` });
  }
  if (!q) return items;
  return items.filter((item) => item.label.toLowerCase().includes(q));
});

/** 重命名或移动文件/文件夹后，同步修正所有受影响的已打开标签页路径并补齐抑制标记。 */
function remapOpenTabsAfterMove(
  oldAbs: string,
  newAbs: string,
  isDir: boolean
) {
  const oldNorm = oldAbs.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const newNormBase = newAbs.replace(/\\/g, "/").replace(/\/+$/, "");
  let changed = false;
  for (const tab of tabs.value) {
    const tabNorm = tab.path.replace(/\\/g, "/");
    const tabLower = tabNorm.toLowerCase();
    if (!isDir && tabLower === oldNorm) {
      addSuppress(tab.path);
      addSuppress(newNormBase);
      tab.path = newNormBase;
      const sourceOnly = isSourceOnlyPath(newNormBase);
      if (sourceOnly) {
        tab.viewMode = "source";
        tab.headings = [];
      } else if (tab.loaded) {
        tab.headings = extractHeadings(tab.draftContent);
      }
      changed = true;
    } else if (isDir && tabLower.startsWith(oldNorm + "/")) {
      const suffix = tabNorm.slice(oldNorm.length);
      const nextTabPath = `${newNormBase}${suffix}`;
      addSuppress(tab.path);
      addSuppress(nextTabPath);
      tab.path = nextTabPath;
      changed = true;
    }
  }
  if (changed) persist();
  updateLinkedPath(oldAbs, newAbs, isDir);
}

async function confirmMoveToDir(targetDirAbs: string) {
  const { node, sourceAbsPath } = moveDialog.value;
  moveDialog.value.visible = false;
  if (!node || !sourceAbsPath) return;
  const newAbs = `${targetDirAbs.replace(/[\\/]+$/, "")}/${node.name}`;
  if (samePath(sourceAbsPath, newAbs)) return;
  if (await exists(newAbs).catch(() => false)) {
    errorMsg.value = t("errors.fileExists");
    return;
  }
  editorRef.value?.flushPendingEdits?.();
  await flushAutoSave();
  try {
    addSuppress(sourceAbsPath);
    addSuppress(newAbs);
    await rename(sourceAbsPath, newAbs);
    remapOpenTabsAfterMove(sourceAbsPath, newAbs, node.isDir);
    await refreshTree();
    if (!node.isDir) locateFileInTree(newAbs);
    exportToast.value = `${t("app.moved")}: ${targetDirAbs === rootDir.value.replace(/[\\/]+$/, "") ? "/" : basename(targetDirAbs)}`;
    scheduleSuppressClear(sourceAbsPath);
    scheduleSuppressClear(newAbs);
  } catch (e: any) {
    clearSuppress(sourceAbsPath);
    clearSuppress(newAbs);
    errorMsg.value = `${t("app.moveFailed")}: ${e?.message ?? e}`;
  }
}

async function onTreeDuplicate() {
  const node = treeMenu.value.node;
  closeTreeMenu();
  if (!node || node.isDir) return;
  const parent = dirOf(node.path);
  const dot = node.name.lastIndexOf(".");
  const stem = dot > 0 ? node.name.slice(0, dot) : node.name;
  const ext = dot > 0 ? node.name.slice(dot) : "";
  let idx = 1;
  let destName = `${stem}-副本${ext}`;
  while (await exists(`${parent}/${destName}`).catch(() => false)) {
    idx++;
    destName = `${stem}-副本${idx}${ext}`;
  }
  const destPath = `${parent}/${destName}`;
  try {
    addSuppress(destPath);
    const bytes = await readFile(node.path);
    await writeFile(destPath, bytes);
    await refreshTree();
    exportToast.value = `${t("app.duplicated")}: ${destName}`;
    scheduleSuppressClear(destPath);
  } catch (e: any) {
    clearSuppress(destPath);
    errorMsg.value = `${t("app.duplicateFailed")}: ${e?.message ?? e}`;
  }
}

function onTreeCopyRelPath() {
  const node = treeMenu.value.node;
  closeTreeMenu();
  if (!node) return;
  const rel = node.isDir ? node.path : node.file?.rel_path ?? node.name;
  void copyPath(rel.replace(/\\/g, "/"));
}

async function onTreeCopyMdLink() {
  const node = treeMenu.value.node;
  closeTreeMenu();
  if (!node || node.isDir) return;
  const rel = computeRelativeLinkPath(currentFile.value, node.path);
  const labelText = node.name.replace(/\.[^.]+$/, "");
  const mdLink = `[${labelText}](${formatMarkdownLinkUrl(rel)})`;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(mdLink);
    } else {
      const ta = document.createElement("textarea");
      ta.value = mdLink;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    exportToast.value = t("app.copiedMdLink");
  } catch {
    exportToast.value = t("tabs.copyFailed");
  }
}

function onTreeDelete() {
  const node = treeMenu.value.node;
  closeTreeMenu();
  if (!node) return;
  blurActiveElement();
  deleteDialog.value = {
    visible: true,
    name: node.name,
    absPath: resolveTreeNodeAbsPath(node),
    isDir: node.isDir,
  };
  void nextTick(() => {
    deleteDialogRef.value?.focus();
  });
}

async function confirmDeleteToTrash() {
  const { name, absPath, isDir } = deleteDialog.value;
  deleteDialog.value.visible = false;
  if (!absPath) return;
  const targetNorm = absPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const toRemove = tabs.value.filter((tb) => {
    const p = tb.path.replace(/\\/g, "/").toLowerCase();
    return isDir ? p === targetNorm || p.startsWith(targetNorm + "/") : p === targetNorm;
  });
  for (const tb of toRemove) {
    clearAutoSaveTimer(tb.id);
    addSuppress(tb.path);
  }
  try {
    addSuppress(absPath);
    await invoke("move_to_trash", { path: absPath });
    // 关闭被删文件或文件夹下已打开的标签页
    for (const tb of toRemove) {
      clearAutoSaveTimer(tb.id);
      removeTab(tb.id);
    }
    await refreshTree();
    exportToast.value = `${t("app.deleted")}: ${name}`;
    scheduleSuppressClear(absPath);
  } catch (e: any) {
    clearSuppress(absPath);
    for (const tb of toRemove) clearSuppress(tb.path);
    errorMsg.value = `${t("app.deleteFailed")}: ${e?.message ?? e}`;
  }
}

function onTreeReveal() {
  const target = treeMenu.value.isRootEmpty
    ? rootDir.value
    : treeMenu.value.node
      ? resolveTreeNodeAbsPath(treeMenu.value.node)
      : "";
  closeTreeMenu();
  if (target) void openInExplorer(target);
}

function onTreeCopyPath() {
  const target = treeMenu.value.isRootEmpty
    ? rootDir.value
    : treeMenu.value.node
      ? resolveTreeNodeAbsPath(treeMenu.value.node)
      : "";
  closeTreeMenu();
  if (target) void copyPath(target);
}

async function submitNamePrompt() {
  const rawName = namePrompt.value.value.trim();
  if (!rawName || /[\\/:*?"<>|]/.test(rawName)) {
    errorMsg.value = t("app.fileNamePlaceholder");
    return;
  }
  const { mode, baseDir, oldPath, isDir } = namePrompt.value;
  namePrompt.value.visible = false;

  if (mode === "new-file") {
    const filePath = withMarkdownExtension(`${baseDir}/${rawName}`);
    if (await exists(filePath).catch(() => false)) {
      errorMsg.value = t("errors.fileExists");
      return;
    }
    await createMarkdownAtPath(filePath);
    return;
  }

  if (mode === "new-folder") {
    const dirPath = `${baseDir}/${rawName}`;
    if (await exists(dirPath).catch(() => false)) {
      errorMsg.value = t("errors.fileExists");
      return;
    }
    try {
      addSuppress(dirPath);
      await mkdir(dirPath, { recursive: true });
      await refreshTree();
      exportToast.value = `${t("app.folderCreated")}: ${rawName}`;
      scheduleSuppressClear(dirPath);
    } catch (e: any) {
      clearSuppress(dirPath);
      errorMsg.value = `${t("editor.createFailed")}: ${e?.message ?? e}`;
    }
    return;
  }

  // 重命名文件或文件夹并同步受影响的已打开标签（放行同路径仅大小写修改）
  const newPath = `${baseDir}/${rawName}`;
  const oldExact = oldPath.replace(/\\/g, "/");
  const newExact = newPath.replace(/\\/g, "/");
  if (oldExact === newExact) return;
  const isCaseOnlyRename = samePath(oldPath, newPath);
  if (!isCaseOnlyRename && (await exists(newPath).catch(() => false))) {
    errorMsg.value = t("errors.fileExists");
    return;
  }
  editorRef.value?.flushPendingEdits?.();
  await flushAutoSave();
  try {
    addSuppress(oldPath);
    addSuppress(newPath);
    await rename(oldPath, newPath);
    remapOpenTabsAfterMove(oldPath, newPath, isDir);
    await refreshTree();
    if (!isDir) locateFileInTree(newPath);
    exportToast.value = `${t("app.renamed")}: ${rawName}`;
    scheduleSuppressClear(oldPath);
    scheduleSuppressClear(newPath);
  } catch (e: any) {
    clearSuppress(oldPath);
    clearSuppress(newPath);
    errorMsg.value = `${t("app.renameFailed")}: ${e?.message ?? e}`;
  }
}

/** 拖放本地图片到当前正在编辑的 Markdown 文档时，复制到文档旁 images/ 并插入相对图片语法。 */
async function insertDroppedImages(imagePaths: string[]) {
  if (!currentFile.value || !editorRef.value) return;
  const docDir = dirOf(currentFile.value);
  const imageDir = docDir ? `${docDir}/images` : "images";
  await mkdir(imageDir, { recursive: true });
  const inserted: string[] = [];
  for (const srcPath of imagePaths) {
    try {
      const origName = basename(srcPath).replace(/[\\/:*?"<>|]/g, "_");
      const dot = origName.lastIndexOf(".");
      const stem = dot > 0 ? origName.slice(0, dot) : origName;
      const ext = dot > 0 ? origName.slice(dot) : ".png";
      let fileName = `${stem}${ext}`;
      if (await exists(`${imageDir}/${fileName}`).catch(() => false)) {
        fileName = `${stem}-${Date.now()}${ext}`;
      }
      const bytes = await readFile(srcPath);
      await writeFile(`${imageDir}/${fileName}`, bytes);
      inserted.push(`![](${formatMarkdownLinkUrl(`images/${fileName}`)})`);
    } catch (e: any) {
      errorMsg.value = `${t("errors.readFailed")}: ${e?.message ?? e}`;
    }
  }
  if (inserted.length > 0) {
    editorRef.value.insertText(inserted.join("\n") + "\n");
    exportToast.value = `${t("app.imageInserted")}: ${inserted.length}`;
  }
}

// 最近文件（过滤掉已删除的），展示在欢迎页
const recentFiltered = ref<RecentItem[]>([]);

async function refreshRecent() {
  const items = recent.value.slice(0, 10);
  const checks = await Promise.all(
    items.map(async (item) => ({
      item,
      ok: await exists(item.path).catch(() => false),
    }))
  );
  recentFiltered.value = checks.filter((c) => c.ok).map((c) => c.item);
}

/** 当前是否处于纯源码/HTML 字号模式（未打开文件时默认按阅读字号缩放）。 */
const isSourceZoomMode = computed(
  () => hasActiveFile.value && !isLivePreview.value
);

/** Ctrl+滚轮缩放：纯源码/HTML 调编辑器字号，实时预览调阅读字号。 */
function zoomFont(delta: number) {
  if (isSourceZoomMode.value)
    setEditorFontSize(readingSettings.value.editorFontSize + delta);
  else setFontSize(readingSettings.value.fontSize + delta);
}

function resetFont() {
  if (isSourceZoomMode.value) setEditorFontSize(14);
  else setFontSize(16);
}

// ---- 底部极简状态栏：路径面包屑、防抖字数统计、光标行列与缩放比例 ----
const cursorInfo = ref<EditorCursorInfo>({
  line: 1,
  col: 1,
  selectionLength: 0,
  selectionWords: 0,
});
const docStats = ref({ words: 0, charsNoSpace: 0, lines: 1 });
let statsTimer: number | null = null;

function onEditorCursorInfo(info: EditorCursorInfo) {
  cursorInfo.value = info;
}

function refreshDocStatsNow() {
  if (statsTimer !== null) {
    window.clearTimeout(statsTimer);
    statsTimer = null;
  }
  if (!hasActiveFile.value) {
    docStats.value = { words: 0, charsNoSpace: 0, lines: 1 };
    return;
  }
  docStats.value = countTextStats(draftContent.value);
}

watch(
  [currentFile, hasActiveFile],
  () => {
    cursorInfo.value = {
      line: 1,
      col: 1,
      selectionLength: 0,
      selectionWords: 0,
    };
    refreshDocStatsNow();
  },
  { immediate: true }
);

watch(draftContent, () => {
  if (!hasActiveFile.value) {
    refreshDocStatsNow();
    return;
  }
  if (statsTimer !== null) window.clearTimeout(statsTimer);
  statsTimer = window.setTimeout(() => {
    statsTimer = null;
    docStats.value = countTextStats(draftContent.value);
  }, 180);
});

const breadcrumbSegments = computed<string[]>(() => {
  const file = currentFile.value;
  if (!file) {
    if (!rootDir.value) return [];
    const rootParts = rootDir.value.replace(/\\/g, "/").split("/").filter(Boolean);
    return rootParts.length ? [rootParts[rootParts.length - 1]] : [];
  }
  const fileNorm = file.replace(/\\/g, "/");
  const rootNorm = rootDir.value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (
    rootNorm &&
    fileNorm.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)
  ) {
    return fileNorm.slice(rootNorm.length + 1).split("/").filter(Boolean);
  }
  const parts = fileNorm.split("/").filter(Boolean);
  return parts.length > 2 ? parts.slice(-2) : parts;
});

const isCurrentFileInRoot = computed(() => {
  if (!currentFile.value || !rootDir.value) return false;
  const f = currentFile.value.replace(/\\/g, "/").toLowerCase();
  const r = rootDir.value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return f.startsWith(`${r}/`);
});

function onStatusBreadcrumbClick() {
  if (!currentFile.value) return;
  if (isCurrentFileInRoot.value) {
    locateCurrentFileInTree();
  } else {
    void openInExplorer(currentFile.value);
  }
}

const currentZoomPx = computed(() =>
  isSourceZoomMode.value
    ? readingSettings.value.editorFontSize
    : readingSettings.value.fontSize
);
const baseZoomPx = computed(() => (isSourceZoomMode.value ? 14 : 16));
const minZoomPx = computed(() => (isSourceZoomMode.value ? 12 : 10));
const maxZoomPx = computed(() => (isSourceZoomMode.value ? 24 : 28));
const zoomPercent = computed(() =>
  Math.round((currentZoomPx.value / baseZoomPx.value) * 100)
);

function onWheel(e: WheelEvent) {
  if (imageLightbox.value.visible) return;
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoomFont(e.deltaY < 0 ? 1 : -1);
}

/** 全局键盘分发中枢（window 级 keydown）。 */
function onKeydown(e: KeyboardEvent) {
  if (imageLightbox.value.visible) return;
  const mod = e.ctrlKey || e.metaKey;
  if (showUnsavedDialog.value) {
    if (e.key === "Escape") onDialogCancel();
    return;
  }
  if (deleteDialog.value.visible) {
    if (e.key === "Escape") deleteDialog.value.visible = false;
    return;
  }
  if (moveDialog.value.visible) {
    if (e.key === "Escape") moveDialog.value.visible = false;
    return;
  }
  if (linkDialog.value.visible) {
    if (e.key === "Escape") linkDialog.value.visible = false;
    return;
  }
  if (namePrompt.value.visible) {
    if (e.key === "Escape") namePrompt.value.visible = false;
    return;
  }
  if (e.defaultPrevented) return;

  if (e.key === "Escape") {
    if (showQuickOpen.value) showQuickOpen.value = false;
    else if (treeMenu.value.visible) closeTreeMenu();
    else if (showFileMenu.value) showFileMenu.value = false;
    else if (showExportMenu.value) showExportMenu.value = false;
    else if (showSettings.value) showSettings.value = false;
    return;
  }

  if (showSettings.value) return;
  if (showQuickOpen.value) {
    if (
      mod &&
      isEnabled("quick-open") &&
      normalizeEvent(e) === getBinding("quick-open")
    ) {
      e.preventDefault();
      showQuickOpen.value = false;
    }
    return;
  }

  if (!mod) return;
  const targetEl = e.target as HTMLElement | null;
  const inEditableInput = Boolean(
    targetEl &&
      (targetEl.tagName === "INPUT" ||
        targetEl.tagName === "TEXTAREA" ||
        targetEl.isContentEditable)
  );
  const combo = normalizeEvent(e);
  const isArrowCombo =
    combo === "Ctrl+ArrowRight" || combo === "Ctrl+ArrowLeft";
  const hit = (id: string) => isEnabled(id) && combo === getBinding(id);

  if (hit("toggle-mode")) {
    e.preventDefault();
    toggleEditorMode();
  } else if (hit("quick-open")) {
    e.preventDefault();
    blurActiveElement();
    showQuickOpen.value = !showQuickOpen.value;
  } else if (hit("new-file")) {
    e.preventDefault();
    void createNewFile();
  } else if (hit("open-file")) {
    e.preventDefault();
    void pickFile();
  } else if (hit("search-panel")) {
    e.preventDefault();
    void focusUnifiedSearch();
  } else if (hit("toggle-sidebar")) {
    e.preventDefault();
    showFileTree.value = !showFileTree.value;
  } else if (hit("toggle-toc")) {
    e.preventDefault();
    if (tocOnLeft.value) {
      showFileTree.value = true;
      leftMode.value = leftMode.value === "outline" ? "files" : "outline";
    } else {
      showToc.value = !showToc.value;
    }
  } else if (hit("save-as")) {
    e.preventDefault();
    void saveAsCurrentFile();
  } else if (hit("settings")) {
    e.preventDefault();
    blurActiveElement();
    showSettings.value = true;
  } else if (hit("print")) {
    e.preventDefault();
    void doPrint();
  } else if (hit("save")) {
    e.preventDefault();
    void saveCurrentFile();
  } else if (hit("zoom-in")) {
    e.preventDefault();
    zoomFont(1);
  } else if (hit("zoom-out")) {
    e.preventDefault();
    zoomFont(-1);
  } else if (hit("zoom-reset")) {
    e.preventDefault();
    resetFont();
  } else if (hit("close-tab")) {
    e.preventDefault();
    if (activeTabId.value) void closeTab(activeTabId.value);
  } else if (
    hit("next-tab") ||
    (hit("next-tab-right") && !(inEditableInput && isArrowCombo))
  ) {
    e.preventDefault();
    if (tabs.value.length > 1) void switchToTab(findNextTab());
  } else if (
    hit("prev-tab") ||
    (hit("prev-tab-left") && !(inEditableInput && isArrowCombo))
  ) {
    e.preventDefault();
    if (tabs.value.length > 1) void switchToTab(findPrevTab());
  } else if (hit("find")) {
    e.preventDefault();
    editorRef.value?.openSearch();
  } else if (hit("replace")) {
    e.preventDefault();
    editorRef.value?.openReplace();
  } else if (hit("go-to-line")) {
    e.preventDefault();
    editorRef.value?.goToLine();
  }
}

function onWindowBlur() {
  editorRef.value?.flushPendingEdits?.();
  void flushAutoSave();
}

watch(showFileTree, (v) =>
  localStorage.setItem("md-reader-show-tree", v ? "1" : "0")
);
watch(showToc, (v) =>
  localStorage.setItem("md-reader-show-toc", v ? "1" : "0")
);
watch(showSettings, (v) => {
  if (v) blurActiveElement();
});

// 切标签：清错误，定位左侧文件树，按需补齐懒加载并恢复滚动/行定位
watch(activeTabId, async (id) => {
  errorMsg.value = "";
  const tab = activeTab.value;
  if (!tab) return;
  locateFileInTree(tab.path);
  if (!tab.loaded) {
    const ok = await ensureTabLoaded(tab);
    if (!ok || activeTabId.value !== id) return;
  }
  applyPendingPosition(tab);
});

let unlistenDrop: (() => void) | null = null;
let unlistenOpen: (() => void) | null = null;
let unlistenClose: (() => void) | null = null;

onMounted(async () => {
  applyReadingSettings();
  await restoreRoot();

  try {
    const { listen } = await import("@tauri-apps/api/event");
    unlistenOpen = await listen<string>("md-reader://open-file", async (e) => {
      const path = e.payload;
      if (typeof path === "string" && path) {
        await loadFile(path);
      }
    });
  } catch (e) {
    console.warn("listen open-file unavailable", e);
  }

  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    appWindow = getCurrentWindow();
    unlistenClose = await appWindow.onCloseRequested(async (event) => {
      editorRef.value?.flushPendingEdits?.();
      saveCurrentScroll();
      if (!tabs.value.some((tb) => tb.isDirty)) return;
      event.preventDefault();
      const ok = await confirmCloseAll();
      if (ok) await appWindow!.destroy();
    });
  } catch (e) {
    console.warn("close listener unavailable", e);
  }

  const initialPath = await getInitialOpenFile();
  await restoreTabs(initialPath);
  try {
    const pending = await invoke<string[]>("take_pending_open_files");
    for (const path of pending) {
      if (path) await loadFile(path);
    }
  } catch {
    /* ignore */
  }
  await watcher.sync(rootDir.value, watchFilePaths());
  locateFileInTree(currentFile.value);

  // 拖放：当前正在编辑 Markdown 时拖入图片自动插图；其余按文件类型打开
  try {
    const webview = getCurrentWebview();
    unlistenDrop = await webview.onDragDropEvent(async (event) => {
      if (event.payload.type === "drop") {
        const paths = event.payload.paths;
        if (!paths || paths.length === 0) return;
        const droppedImages = paths.filter((p) => isImagePath(p));
        if (
          droppedImages.length > 0 &&
          hasActiveFile.value &&
          !isActiveHtml.value &&
          !isActiveCode.value &&
          droppedImages.length === paths.length
        ) {
          await insertDroppedImages(droppedImages);
          return;
        }
        const target = paths.find(
          (p) =>
            /\.(md|markdown|mdx|txt|html?|png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(
              p
            ) || isCodePath(p)
        );
        if (target) await loadFile(target);
      }
    });
  } catch (e) {
    console.warn("drag-drop unavailable", e);
  }
  window.addEventListener("keydown", onKeydown);
  window.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("blur", onWindowBlur);
  void refreshRecent();
});

onUnmounted(() => {
  unlistenDrop?.();
  unlistenOpen?.();
  unlistenClose?.();
  clearAutoSaveTimer();
  clearAllSuppressTimers();
  if (headingTimer) clearTimeout(headingTimer);
  if (statsTimer !== null) window.clearTimeout(statsTimer);
  if (scrollSaveTimer) window.clearTimeout(scrollSaveTimer);
  if (watchSyncTimer) window.clearTimeout(watchSyncTimer);
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  if (errorTimer !== null) window.clearTimeout(errorTimer);
  void watcher.stop();
  window.removeEventListener("keydown", onKeydown);
  window.removeEventListener("wheel", onWheel);
  window.removeEventListener("blur", onWindowBlur);
});

watch(
  () => tabs.value.map((tb) => tb.path).join("\n"),
  () => persist()
);

watch(
  () => tabs.value.map((tb) => tb.path).join("\n"),
  () => scheduleWatchSync()
);

watch(exportToast, (v) => {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (v) {
    toastTimer = window.setTimeout(() => {
      toastTimer = null;
      exportToast.value = "";
    }, 3500);
  }
});

watch(errorMsg, (v) => {
  if (errorTimer !== null) {
    window.clearTimeout(errorTimer);
    errorTimer = null;
  }
  if (v) {
    errorTimer = window.setTimeout(() => {
      errorTimer = null;
      errorMsg.value = "";
    }, 5000);
  }
});

watch(hasActiveFile, (v) => {
  if (!v) void refreshRecent();
});

watch(headings, () => {
  syncActiveHeadingFromLine(editorTopLine.value);
});

watch(
  () => readingSettings.value.tocPosition,
  (pos) => {
    if (pos === "right" && leftMode.value === "outline") {
      leftMode.value = "files";
    }
  }
);
</script>

<template>
  <div class="app">
    <header class="toolbar">
      <div class="menu-wrap">
        <button
          type="button"
          class="btn"
          :class="{ 'btn-active': showFileMenu }"
          @click="toggleFileMenu"
        >
          {{ t("toolbar.fileMenu") }} ▾
        </button>
        <div v-if="showFileMenu" class="dropdown-menu dropdown-left" @click.stop>
          <button
            type="button"
            class="menu-item"
            @click="
              showFileMenu = false;
              void createNewFile();
            "
          >
            <span class="mi-label"
            >{{ t("toolbar.newFile") }}{{ shortcutSuffix("new-file") }}</span
            >
          </button>
          <button
            type="button"
            class="menu-item"
            @click="
              showFileMenu = false;
              void pickFile();
            "
          >
            <span class="mi-label"
            >{{ t("toolbar.openFile") }}{{ shortcutSuffix("open-file") }}</span
            >
          </button>
          <button
            type="button"
            class="menu-item"
            @click="
              showFileMenu = false;
              void pickFolder();
            "
          >
            <span class="mi-label">{{ t("toolbar.openFolder") }}</span>
          </button>
          <template v-if="rootDir">
            <div class="menu-divider"></div>
            <button
              type="button"
              class="menu-item"
              @click="
                showFileMenu = false;
                closeFolder();
              "
            >
              <span class="mi-label">{{ t("app.closeFolder") }}</span>
            </button>
          </template>
        </div>
      </div>

      <div class="toolbar-spacer"></div>

      <button
        v-if="hasActiveFile && isDirty"
        type="button"
        class="btn btn-primary"
        @click="() => saveCurrentFile()"
        :disabled="saving"
        :title="t('editor.save') + shortcutSuffix('save')"
      >
        {{ t("editor.save") }}
      </button>
      <button
        v-if="isActiveHtml"
        type="button"
        class="btn btn-primary"
        @click="openCurrentHtmlInBrowser"
        :disabled="saving"
        :title="t('toolbar.openInBrowserHint')"
      >
        {{ t("toolbar.openInBrowser") }}
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          style="vertical-align: -2px; margin-left: 3px"
        >
          <path d="M9.5 2.5h4v4" />
          <path d="M13.5 2.5L7 9" />
          <path d="M12.5 9.5v3a1 1 0 01-1 1h-8a1 1 0 01-1-1v-8a1 1 0 011-1h3" />
        </svg>
      </button>
      <button
        v-else-if="!isActiveCode"
        type="button"
        class="btn"
        :class="{ 'btn-active': hasActiveFile && viewMode === 'source' }"
        :disabled="!hasActiveFile"
        :title="t('editor.modeSourceHint') + shortcutSuffix('toggle-mode')"
        @click="toggleEditorMode"
      >
        {{ t("editor.modeSource") }}
      </button>
      <div class="export-wrap">
        <button
          type="button"
          class="btn"
          :class="{ 'btn-active': showExportMenu }"
          @click="toggleExportMenu"
          :disabled="!hasActiveFile || isActiveCode || exportBusy"
          :title="
            exportBusy ? t('export.exportBusy') : t('export.exportShortcut')
          "
        >
          {{ exportBusy ? "⏳" : t("toolbar.export") }}
        </button>
        <div v-if="showExportMenu" class="export-menu" @click.stop>
          <button
            type="button"
            class="menu-item"
            :disabled="!canExport"
            @click="exportHtml"
          >
            <span class="mi-label">{{ t("export.html") }}</span>
            <span class="mi-hint">{{ t("export.htmlHint") }}</span>
          </button>
          <button
            type="button"
            class="menu-item"
            :disabled="
              !canExport || (pandocInfo !== null && !pandocInfo.available)
            "
            @click="exportDocx"
            :title="
              pandocInfo && !pandocInfo.available
                ? t('export.docxRequiresPandoc')
                : ''
            "
          >
            <span class="mi-label">{{ t("export.docx") }}</span>
            <span class="mi-hint">
              {{
                pandocInfo && !pandocInfo.available
                  ? t("export.docxRequiresPandoc")
                  : t("export.docxHint")
              }}
            </span>
          </button>
          <button
            type="button"
            class="menu-item"
            :disabled="!canExport"
            @click="exportPdf"
            :title="
              pdfEnginePath
                ? t('app.usePath', { path: pdfEnginePath })
                : t('app.specifyEdgePath')
            "
          >
            <span class="mi-label">{{ t("export.pdf") }}</span>
            <span class="mi-hint">
              {{ pdfEnginePath ? t("export.pdfHint") : t("export.pdfNoEdge") }}
            </span>
          </button>
          <button
            type="button"
            class="menu-item"
            :disabled="!canExport || exportBusy"
            @click="exportImage"
          >
            <span class="mi-label">{{ t("export.png") }}</span>
            <span class="mi-hint">{{ t("export.pngHint") }}</span>
          </button>
          <div class="menu-divider"></div>
          <button
            type="button"
            class="menu-item"
            :disabled="!canExport"
            @click="copyRichText"
          >
            <span class="mi-label">{{ t("export.copyRichText") }}</span>
            <span class="mi-hint">{{ t("export.copyRichTextHint") }}</span>
          </button>
          <button
            type="button"
            class="menu-item"
            :disabled="!canExport"
            @click="doPrint"
          >
            <span class="mi-label">{{ t("export.print") }}</span>
            <span class="mi-hint">{{ t("export.printHint") }}</span>
          </button>
          <div class="menu-divider"></div>
          <button
            type="button"
            class="menu-item"
            :disabled="!hasActiveFile || !activeTab?.loaded || saving"
            @click="
              showExportMenu = false;
              void saveAsCurrentFile();
            "
          >
            <span class="mi-label"
            >{{ t("editor.saveAs") }}{{ shortcutSuffix("save-as") }}</span
            >
            <span class="mi-hint">{{ t("toolbar.saveAsHint") }}</span>
          </button>
        </div>
      </div>
      <button
        type="button"
        class="btn"
        @click="showSettings = true"
        :title="t('toolbar.settings') + shortcutSuffix('settings')"
      >
        {{ t("toolbar.settingsBtn") }}
      </button>
      <button
        type="button"
        class="btn icon"
        @click="toggleTheme"
        :title="t('app.toggleTheme')"
      >
        {{ themeIcon }}
      </button>
    </header>

    <!-- 主体三栏：左侧上下分栏（文件树与统一搜索 + 常驻待办）· 中间文档区 · 右侧目录，左右边缘配折叠小把手 -->
    <main class="layout">
      <button
        v-if="!showFileTree"
        type="button"
        class="edge-handle edge-handle-collapsed edge-left"
        :title="t('app.showSidebar') + shortcutSuffix('toggle-sidebar')"
        @click="showFileTree = true"
      >
        ›
      </button>

      <aside
        v-if="showFileTree"
        class="left"
        :style="{ width: leftWidth + 'px' }"
      >
        <div class="left-top">
          <div v-if="tocOnLeft" class="panel-tabs">
            <button
              type="button"
              class="tab"
              :class="{ active: leftMode === 'files' }"
              @click="leftMode = 'files'"
            >
              {{ t("app.files") }}
            </button>
            <button
              type="button"
              class="tab"
              :class="{ active: leftMode === 'outline' }"
              @click="leftMode = 'outline'"
            >
              {{ t("toolbar.outline") }}
            </button>
          </div>
          <div v-if="!tocOnLeft || leftMode === 'files'" class="panel-body">
            <div class="panel-header">
              <span>{{ rootDir ? t("app.files") : t("app.noFolder") }}</span>
              <span v-if="treeLoading" class="muted">…</span>
              <span v-else-if="rootDir" class="panel-actions">
                <button
                  type="button"
                  class="panel-action"
                  :disabled="!hasActiveFile"
                  :title="t('app.treeLocateCurrent')"
                  @click="locateCurrentFileInTree"
                >
                  ◎
                </button>
                <button
                  type="button"
                  class="panel-action"
                  :title="t('app.treeExpandAll')"
                  @click="expandAllDirs"
                >
                  ⊕
                </button>
                <button
                  type="button"
                  class="panel-action"
                  :title="t('app.treeCollapseAll')"
                  @click="collapseAllDirs"
                >
                  ⊖
                </button>
                <button
                  type="button"
                  class="panel-action"
                  :title="t('app.refreshHint')"
                  @click="handleRefresh"
                >
                  ↻
                </button>
                <button
                  type="button"
                  class="panel-action"
                  :title="t('app.closeFolder')"
                  @click="closeFolder"
                >
                  ✕
                </button>
              </span>
            </div>
            <!-- 统一搜索框：输入后同步匹配文件名与全文内容，分区展示 -->
            <div class="tree-filter">
              <input
                ref="unifiedSearchInputRef"
                v-model="fileFilter"
                type="text"
                class="tree-filter-input"
                :placeholder="t('app.unifiedSearchPlaceholder')"
                :title="
                  t('app.unifiedSearchPlaceholder') +
                    shortcutSuffix('search-panel')
                "
                @keydown.esc.stop="fileFilter = ''"
              />
              <div class="tree-filter-tools">
                <button
                  type="button"
                  class="tree-filter-case"
                  :class="{ active: searchCaseSensitive }"
                  :title="t('find.caseSensitive')"
                  @click="searchCaseSensitive = !searchCaseSensitive"
                >
                  Aa
                </button>
                <button
                  v-if="fileFilter"
                  type="button"
                  class="tree-filter-clear"
                  :title="t('find.close')"
                  @click="fileFilter = ''"
                >
                  ×
                </button>
              </div>
            </div>
            <div v-if="treeError" class="panel-error">{{ treeError }}</div>
            <div
              ref="treeScrollEl"
              class="tree-scroll"
              @contextmenu.self.prevent="onTreeEmptyContextMenu"
            >
              <UnifiedSearchResults
                v-if="fileFilter.trim()"
                :query="fileFilter"
                :case-sensitive="searchCaseSensitive"
                :root-dir="rootDir"
                :files="files"
                :current-path="currentFile"
                @open-file="loadFile"
                @open-match="onSearchOpen"
              />
              <FileTree
                v-else-if="rootDir"
                :nodes="tree"
                :current-path="currentFile"
                :force-expand="false"
                @open="loadFile"
                @contextmenu-node="onTreeContextMenu"
              />
              <div v-else class="empty-tip">{{ t("app.openFolderHint") }}</div>
            </div>
          </div>
          <div v-else class="panel-body">
            <TocPanel
              :headings="headings"
              :active-id="activeId"
              @jump="handleTocJump"
            />
          </div>
        </div>

        <div class="h-resizer" @pointerdown="resizeTodo"></div>

        <div class="left-bottom" :style="{ height: todoHeight + 'px' }">
          <TodoPanel
            :todos="todos"
            :current-file="currentFile"
            :current-file-name="fileName"
            :current-line="cursorInfo.line"
            @add="addTodo"
            @toggle="toggleTodo"
            @update-text="updateTodoText"
            @bind-file="bindTodoFile"
            @remove="removeTodo"
            @clear-completed="clearCompleted"
            @jump="onTodoJump"
          />
        </div>
      </aside>

      <div v-if="showFileTree" class="resizer" @pointerdown="resizeLeft">
        <button
          type="button"
          class="edge-handle edge-handle-expanded edge-handle-left"
          :title="t('app.hideSidebar') + shortcutSuffix('toggle-sidebar')"
          @pointerdown.stop
          @click.stop="showFileTree = false"
        >
          ‹
        </button>
      </div>

      <!-- 中间内容列：页签仅在中间文档区域上方展示 -->
      <div class="center-pane">
        <TabBar
          v-if="tabs.length"
          :tabs="tabs"
          :active-tab-id="activeTabId"
          @activate="switchToTab"
          @close="closeTab"
          @close-others="closeOthers"
          @close-all="closeAll"
          @refresh="refreshTab"
          @reveal-file="openInExplorer"
          @copy-path="copyPath"
        />

        <section class="viewer" :class="{ editing: hasActiveFile }">
          <div v-if="errorMsg" class="error" @click="errorMsg = ''">
            {{ errorMsg }}
          </div>
          <div v-if="!hasActiveFile" class="empty">
            <div class="empty-title">{{ t("app.emptyTitle") }}</div>
            <div class="empty-hint">{{ t("app.emptyHint") }}</div>
            <div class="shortcut-hint">
              {{ t("app.shortcutHint") }}
            </div>
            <div v-if="recentFiltered.length" class="recent-files">
              <div class="recent-title">{{ t("app.recentFiles") }}</div>
              <div
                v-for="item in recentFiltered"
                :key="item.path"
                class="recent-item"
                @click="loadFile(item.path)"
                :title="item.path"
              >
                <span class="recent-name">{{ item.name }}</span>
                <span class="recent-path">{{ dirOf(item.path) }}</span>
              </div>
              <button
                class="recent-clear"
                @click="
                  clearRecent();
                  recentFiltered = [];
                "
              >
                {{ t("app.clearRecent") }}
              </button>
            </div>
          </div>
          <MarkdownEditor
            v-else
            ref="editorRef"
            :tab-id="activeTabId"
            :model-value="draftContent"
            :theme="effectiveTheme"
            :readonly="!activeTab?.loaded || isActiveCode"
            :current-file="currentFile"
            :root-dir="rootDir"
            :language="activeEditorLanguage"
            :live-preview="isLivePreview"
            :show-toolbar="readingSettings.showFormatToolbar"
            @update:model-value="onDraftUpdate"
            @toggle-mode="toggleEditorMode"
            @scroll-line="onEditorScrollLine"
            @cursor-info="onEditorCursorInfo"
            @local-link="onLocalLink"
            @open-link-dialog="onOpenLinkDialog"
            @preview-image="onPreviewImage"
            @paste-error="(msg: string) => (errorMsg = msg)"
          />
        </section>
      </div>

      <div
        v-if="showToc && !tocOnLeft"
        class="resizer"
        @pointerdown="resizeRight"
      >
        <button
          type="button"
          class="edge-handle edge-handle-expanded edge-handle-right"
          :title="t('app.hideToc') + shortcutSuffix('toggle-toc')"
          @pointerdown.stop
          @click.stop="showToc = false"
        >
          ›
        </button>
      </div>

      <aside
        v-if="showToc && !tocOnLeft"
        class="right"
        :style="{ width: rightWidth + 'px' }"
      >
        <TocPanel
          :headings="headings"
          :active-id="activeId"
          @jump="handleTocJump"
        />
      </aside>

      <button
        v-if="!showToc && !tocOnLeft"
        type="button"
        class="edge-handle edge-handle-collapsed edge-right"
        :title="t('app.showToc') + shortcutSuffix('toggle-toc')"
        @click="showToc = true"
      >
        ‹
      </button>
    </main>

    <!-- 底部极简状态栏（可在设置中关闭）：相对路径面包屑 / 选中与总字数 / 行列 / 缩放比例 -->
    <footer v-if="readingSettings.showStatusBar" class="status-bar">
      <div class="sb-left">
        <button
          v-if="breadcrumbSegments.length"
          type="button"
          class="sb-crumb-btn"
          :class="{ clickable: Boolean(currentFile) }"
          :title="
            currentFile
              ? `${currentFile}\n${
                isCurrentFileInRoot
                  ? t('statusBar.locateInTreeHint')
                  : t('app.openContainingFolder')
              }`
              : rootDir
          "
          @click="onStatusBreadcrumbClick"
        >
          <template v-for="(seg, idx) in breadcrumbSegments" :key="idx + seg">
            <span v-if="idx > 0" class="sb-crumb-sep">/</span>
            <span
              class="sb-crumb-seg"
              :class="{ current: idx === breadcrumbSegments.length - 1 }"
            >
              {{ seg }}
            </span>
          </template>
        </button>
        <span v-else class="sb-muted">{{ t("app.noFile") }}</span>
      </div>

      <div class="sb-right">
        <template v-if="hasActiveFile">
          <span v-if="isActiveCode" class="sb-item sb-readonly">
            {{ activeCodeBadge }} · {{ t("statusBar.readonly") }}
          </span>
          <span v-if="isActiveCode" class="sb-sep"></span>
          <span v-if="cursorInfo.selectionLength > 0" class="sb-item sb-sel">
            {{
              t("statusBar.selectedWords", {
                count: cursorInfo.selectionWords.toLocaleString(),
              })
            }}
          </span>
          <span
            class="sb-item"
            :title="
              t('statusBar.statsDetail', {
                words: docStats.words.toLocaleString(),
                chars: docStats.charsNoSpace.toLocaleString(),
                lines: docStats.lines.toLocaleString(),
              })
            "
          >
            {{
              t("statusBar.words", {
                count: docStats.words.toLocaleString(),
              })
            }}
          </span>
          <span class="sb-sep"></span>
          <button
            type="button"
            class="sb-btn"
            :title="t('statusBar.goToLineHint')"
            @click="editorRef?.goToLine()"
          >
            {{
              t("statusBar.cursor", {
                line: cursorInfo.line,
                col: cursorInfo.col,
              })
            }}
          </button>
          <span class="sb-sep"></span>
        </template>

        <div class="sb-zoom">
          <button
            type="button"
            class="sb-zoom-step"
            :disabled="currentZoomPx <= minZoomPx"
            :title="t('statusBar.zoomOut')"
            @click="zoomFont(-1)"
          >
            −
          </button>
          <button
            type="button"
            class="sb-zoom-val"
            :title="t('statusBar.zoomReset', { px: currentZoomPx })"
            @click="resetFont()"
          >
            {{ zoomPercent }}%
          </button>
          <button
            type="button"
            class="sb-zoom-step"
            :disabled="currentZoomPx >= maxZoomPx"
            :title="t('statusBar.zoomIn')"
            @click="zoomFont(1)"
          >
            +
          </button>
        </div>
      </div>
    </footer>

    <!-- 设置弹窗（按需异步加载） -->
    <SettingsDialog
      v-if="showSettings"
      :visible="showSettings"
      @close="showSettings = false"
    />

    <!-- 快速打开文件弹窗（Ctrl+K） -->
    <QuickOpenDialog
      :visible="showQuickOpen"
      :files="files"
      :recent="recent"
      :root-dir="rootDir"
      @close="showQuickOpen = false"
      @open="(p) => loadFile(p)"
    />

    <!-- 可视化插入超链接弹窗 -->
    <LinkDialog
      :visible="linkDialog.visible"
      :initial-text="linkDialog.text"
      :current-file="currentFile"
      :current-content="draftContent"
      :headings="headings"
      :files="files"
      @close="linkDialog.visible = false"
      @insert="onInsertLink"
    />

    <!-- 内置图片灯箱查看器 -->
    <ImageLightbox
      :visible="imageLightbox.visible"
      :items="imageLightbox.items"
      :index="imageLightbox.index"
      @update:index="(idx) => (imageLightbox.index = idx)"
      @close="closeImageLightbox"
      @open-external="openImageExternally"
    />

    <!-- 文件树右键菜单（含目录/文件/空白处适配 + 红色删除移入回收站） -->
    <div
      v-if="treeMenu.visible && (treeMenu.node || treeMenu.isRootEmpty)"
      class="tree-context-menu"
      :style="{ left: treeMenu.x + 'px', top: treeMenu.y + 'px' }"
      @click.stop
    >
      <div class="tcm-item" @click="onTreeNewFile">
        {{ t("app.treeNewFile") }}
      </div>
      <div class="tcm-item" @click="onTreeNewFolder">
        {{ t("app.treeNewFolder") }}
      </div>
      <template v-if="treeMenu.node">
        <div class="tcm-sep"></div>
        <div class="tcm-item" @click="onTreeRename">
          {{ t("app.treeRename") }}
        </div>
        <div class="tcm-item" @click="onTreeMove">
          {{ t("app.treeMove") }}
        </div>
        <div
          v-if="!treeMenu.node.isDir"
          class="tcm-item"
          @click="onTreeDuplicate"
        >
          {{ t("app.treeDuplicate") }}
        </div>
      </template>
      <div class="tcm-sep"></div>
      <div
        v-if="treeMenu.node && !treeMenu.node.isDir"
        class="tcm-item"
        @click="onTreeCopyMdLink"
      >
        {{ t("app.treeCopyMdLink") }}
      </div>
      <div v-if="treeMenu.node" class="tcm-item" @click="onTreeCopyRelPath">
        {{ t("app.treeCopyRelPath") }}
      </div>
      <div class="tcm-item" @click="onTreeCopyPath">
        {{ t("tabs.copyPath") }}
      </div>
      <div class="tcm-item" @click="onTreeReveal">
        {{ t("app.openContainingFolder") }}
      </div>
      <template v-if="treeMenu.node">
        <div class="tcm-sep"></div>
        <div class="tcm-item danger" @click="onTreeDelete">
          {{ t("app.treeDelete") }}
        </div>
      </template>
    </div>
    <div
      v-if="treeMenu.visible"
      class="menu-overlay"
      @click="closeTreeMenu"
      @contextmenu.prevent="closeTreeMenu"
    ></div>

    <!-- 文件名/文件夹名轻输入框弹窗（新建 Markdown / 新建文件夹 / 重命名） -->
    <div
      v-if="namePrompt.visible"
      class="prompt-overlay"
      @click.self="namePrompt.visible = false"
    >
      <div class="prompt-dialog">
        <div class="prompt-title">{{ namePrompt.title }}</div>
        <input
          ref="namePromptInput"
          v-model="namePrompt.value"
          type="text"
          class="prompt-input"
          :placeholder="namePrompt.placeholder"
          @keydown.enter.prevent="submitNamePrompt"
          @keydown.esc.prevent="namePrompt.visible = false"
        />
        <div class="prompt-actions">
          <button class="btn" @click="namePrompt.visible = false">
            {{ t("editor.cancel") }}
          </button>
          <button class="btn btn-primary" @click="submitNamePrompt">
            {{ t("app.confirm") }}
          </button>
        </div>
      </div>
    </div>

    <!-- 移动到文件夹选择器弹窗 -->
    <div
      v-if="moveDialog.visible && moveDialog.node"
      class="prompt-overlay"
      @click.self="moveDialog.visible = false"
    >
      <div class="prompt-dialog move-dialog">
        <div class="prompt-title">
          {{ t("app.moveDialogTitle") }}：{{ moveDialog.node.name }}
        </div>
        <input
          ref="moveFilterInput"
          v-model="moveDialog.filter"
          type="text"
          class="prompt-input"
          :placeholder="t('app.moveFilterPlaceholder')"
          @keydown.esc.prevent="moveDialog.visible = false"
        />
        <div class="move-dir-list">
          <button
            v-for="item in moveTargetDirs"
            :key="item.abs"
            type="button"
            class="move-dir-item"
            @click="confirmMoveToDir(item.abs)"
          >
            {{ item.label }}
          </button>
        </div>
        <div class="prompt-actions">
          <button class="btn" @click="moveDialog.visible = false">
            {{ t("editor.cancel") }}
          </button>
        </div>
      </div>
    </div>

    <!-- 移入回收站确认弹窗 -->
    <div
      v-if="deleteDialog.visible"
      class="prompt-overlay"
      @click.self="deleteDialog.visible = false"
    >
      <div ref="deleteDialogRef" class="prompt-dialog" tabindex="-1">
        <div class="prompt-title danger-title">
          {{ t("app.deleteConfirmTitle") }}
        </div>
        <div class="prompt-msg">
          {{
            deleteDialog.isDir
              ? t("app.deleteConfirmDirMessage", { name: deleteDialog.name })
              : t("app.deleteConfirmMessage", { name: deleteDialog.name })
          }}
        </div>
        <div class="prompt-actions">
          <button class="btn" @click="deleteDialog.visible = false">
            {{ t("editor.cancel") }}
          </button>
          <button class="btn btn-danger" @click="confirmDeleteToTrash">
            {{ t("app.deleteConfirmBtn") }}
          </button>
        </div>
      </div>
    </div>

    <!-- 未保存/外部变更确认 -->
    <UnsavedChangesDialog
      :visible="showUnsavedDialog"
      :title="unsavedDialogTitle"
      :message="unsavedDialogMessage"
      :file-name="dialogFileName"
      :save-label="
        unsavedDialogMode === 'external'
          ? t('editor.reloadFromDisk')
          : t('editor.saveAndContinue')
      "
      :discard-label="
        unsavedDialogMode === 'external'
          ? t('editor.keepEditing')
          : t('editor.discardAndContinue')
      "
      @save="onDialogSave"
      @discard="
        unsavedDialogMode === 'external' ? onDialogCancel() : onDialogDiscard()
      "
      @cancel="onDialogCancel"
    />

    <div v-if="exportToast" class="toast" @click="exportToast = ''">
      ✓ {{ exportToast }}
    </div>
    <div
      v-if="showExportMenu || showFileMenu"
      class="menu-overlay"
      @click="
        showExportMenu = false;
        showFileMenu = false;
      "
    ></div>
  </div>
</template>

<style scoped>
.app {
  height: 100vh;
  display: flex;
  flex-direction: column;
}
.toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--shell-toolbar-border);
  background: var(--shell-toolbar-bg);
  user-select: none;
}
.toolbar-spacer {
  flex: 1 1 auto;
}
.menu-wrap {
  position: relative;
}
.dropdown-menu {
  position: absolute;
  top: 100%;
  margin-top: 4px;
  background: var(--shell-export-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  min-width: 180px;
  padding: 4px;
  z-index: 30;
}
.dropdown-left {
  left: 0;
}
.btn {
  font-size: 13px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-btn);
  color: var(--fg);
  cursor: pointer;
  white-space: nowrap;
}
.btn:hover:not(:disabled) {
  background: var(--bg-btn-hover);
}
.btn.btn-primary,
.btn.btn-active {
  border-color: var(--link);
  color: var(--link);
  background: var(--bg-active);
  font-weight: 500;
}
.btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.btn.icon {
  padding: 4px 8px;
  font-size: 14px;
  line-height: 1;
}
.layout {
  flex: 1 1 auto;
  display: flex;
  min-height: 0;
  position: relative;
}
.left-top {
  flex: 1 1 0;
  min-height: 120px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.h-resizer {
  flex: 0 0 5px;
  cursor: row-resize;
  background: transparent;
  position: relative;
}
.h-resizer::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 2px;
  height: 1px;
  background: var(--shell-sidebar-border);
}
.h-resizer:hover {
  background: var(--link);
  opacity: 0.35;
}
.left-bottom {
  flex: 0 0 auto;
  min-height: 130px;
  max-height: 75%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.left,
.right {
  flex: 0 0 auto;
  background: var(--shell-sidebar-bg);
  border-right: 1px solid var(--shell-sidebar-border);
  display: flex;
  flex-direction: column;
  min-width: 160px;
  overflow: hidden;
}
.right {
  background: var(--shell-right-bg);
  border-right: none;
  border-left: 1px solid var(--shell-sidebar-border);
}
.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 10px 6px 12px;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  color: var(--shell-panel-header-color);
  border-bottom: 1px solid var(--shell-panel-header-border);
}
.panel-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
.panel-action {
  padding: 0 4px;
  font-size: 12px;
  line-height: 18px;
  color: var(--fg-muted);
  background: transparent;
  border: none;
  border-radius: 3px;
  cursor: pointer;
}
.panel-action:hover:not(:disabled) {
  color: var(--fg);
  background: var(--bg-btn-hover);
}
.panel-action:disabled {
  opacity: 0.35;
  cursor: default;
}
.tree-filter {
  position: relative;
  display: flex;
  align-items: center;
  padding: 6px 8px;
  border-bottom: 1px solid var(--shell-panel-header-border);
}
.tree-filter-input {
  width: 100%;
  padding: 4px 48px 4px 8px;
  font-size: 12px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 4px;
  outline: none;
}
.tree-filter-input:focus {
  border-color: var(--link);
}
.tree-filter-tools {
  position: absolute;
  right: 12px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.tree-filter-case {
  border: 1px solid transparent;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 11px;
  line-height: 16px;
  padding: 0 4px;
  border-radius: 3px;
}
.tree-filter-case:hover {
  color: var(--fg);
  background: var(--bg-btn-hover);
}
.tree-filter-case.active {
  color: var(--link);
  background: var(--bg-active);
  border-color: var(--link);
}
.tree-filter-clear {
  border: none;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
}
.tree-filter-clear:hover {
  color: var(--fg);
}
.center-pane {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.panel-error {
  padding: 8px 12px;
  font-size: 12px;
  color: #c00;
  background: rgba(255, 0, 0, 0.06);
}
.tree-scroll {
  flex: 1 1 auto;
  overflow: auto;
}
.empty-tip {
  padding: 16px 12px;
  font-size: 12px;
  color: var(--fg-muted);
  line-height: 1.7;
  white-space: pre-line;
}
.muted {
  color: var(--fg-muted);
}
.resizer {
  flex: 0 0 4px;
  cursor: col-resize;
  background: transparent;
  position: relative;
  z-index: 6;
}
.resizer:hover {
  background: color-mix(in srgb, var(--link) 40%, transparent);
}
.edge-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 44px;
  padding: 0;
  border: 1px solid var(--border);
  background: var(--shell-sidebar-bg);
  color: var(--fg-muted);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  z-index: 12;
  transition:
    opacity 0.15s,
    background 0.15s,
    color 0.15s,
    border-color 0.15s;
}
.edge-handle:hover {
  opacity: 1;
  color: var(--link);
  border-color: var(--link);
  background: var(--bg-active);
}
.edge-handle-expanded {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  opacity: 0.45;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.08);
}
.resizer:hover .edge-handle-expanded {
  opacity: 1;
}
.edge-handle-left {
  left: -1px;
  border-left: none;
  border-radius: 0 6px 6px 0;
}
.edge-handle-right {
  right: -1px;
  border-right: none;
  border-radius: 6px 0 0 6px;
}
.edge-handle-collapsed {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  opacity: 0.78;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);
}
.edge-left {
  left: 0;
  border-left: none;
  border-radius: 0 6px 6px 0;
}
.edge-right {
  right: 0;
  border-right: none;
  border-radius: 6px 0 0 6px;
}
.viewer {
  flex: 1 1 auto;
  overflow: auto;
  background: var(--reader-bg, var(--bg));
  min-width: 0;
  position: relative;
}
.viewer.editing {
  overflow: hidden;
  background: var(--reader-bg, var(--bg));
}
.empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--fg-muted);
}
.empty-title {
  font-size: 28px;
  font-weight: 600;
}
.empty-hint {
  font-size: 14px;
  line-height: 1.7;
  text-align: center;
  white-space: pre-line;
}
.shortcut-hint {
  font-size: 12px;
  color: var(--fg-muted);
  margin-top: 8px;
}
.recent-files {
  margin-top: 16px;
  width: 360px;
  max-width: 90%;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.recent-title {
  font-size: 12px;
  color: var(--fg-muted);
  margin-bottom: 4px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.recent-item {
  display: flex;
  flex-direction: column;
  padding: 6px 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.1s;
}
.recent-item:hover {
  background: var(--bg-active);
}
.recent-name {
  font-size: 13px;
  color: var(--fg);
}
.recent-path {
  font-size: 11px;
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.recent-clear {
  align-self: flex-start;
  margin-top: 6px;
  padding: 4px 10px;
  font-size: 12px;
  color: var(--fg-muted);
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 4px;
  cursor: pointer;
}
.recent-clear:hover {
  color: var(--fg);
  background: var(--bg-btn-hover);
}
.panel-tabs {
  display: flex;
  border-bottom: 1px solid var(--shell-sidebar-border);
  background: var(--shell-sidebar-bg);
}
.tab {
  flex: 1;
  padding: 6px 0;
  font-size: 12px;
  background: transparent;
  color: var(--shell-tab-color);
  border: none;
  border-bottom: 2px solid transparent;
  cursor: pointer;
}
.tab:hover {
  color: var(--shell-tab-hover-color);
}
.tab.active {
  color: var(--shell-tab-active-color);
  border-bottom-color: var(--shell-tab-active-border);
}
.panel-body {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.export-wrap {
  position: relative;
}
.export-menu {
  position: absolute;
  top: 100%;
  right: 0;
  margin-top: 4px;
  background: var(--shell-export-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  min-width: 260px;
  padding: 4px;
  z-index: 30;
}
.menu-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 8px 12px;
  background: transparent;
  border: none;
  border-radius: 6px;
  color: var(--fg);
  cursor: pointer;
  text-align: left;
}
.menu-item:hover:not(:disabled) {
  background: var(--shell-export-hover-bg);
}
.menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.mi-label {
  font-size: 13px;
  font-weight: 500;
}
.mi-hint {
  font-size: 11px;
  color: var(--fg-muted);
}
.menu-divider {
  height: 1px;
  background: var(--border);
  margin: 4px 0;
}
.menu-overlay {
  position: fixed;
  inset: 0;
  z-index: 20;
}
.tree-context-menu {
  position: fixed;
  z-index: 35;
  min-width: 170px;
  padding: 4px 0;
  background: var(--shell-export-bg, var(--bg-toolbar));
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.16);
  font-size: 13px;
}
.tcm-item {
  padding: 6px 14px;
  color: var(--fg);
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
}
.tcm-item:hover {
  background: var(--bg-btn-hover);
}
.tcm-item.danger {
  color: var(--mdr-danger, #cf222e);
  font-weight: 500;
}
.tcm-item.danger:hover {
  background: rgba(207, 34, 46, 0.1);
}
.tcm-sep {
  height: 1px;
  margin: 4px 0;
  background: var(--border);
}
.prompt-overlay {
  position: fixed;
  inset: 0;
  z-index: 65;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}
.prompt-dialog {
  width: 380px;
  max-width: 90vw;
  padding: 16px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--shell-export-bg, var(--bg));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24);
  display: flex;
  flex-direction: column;
  gap: 12px;
  outline: none;
}
.move-dialog {
  width: 440px;
}
.move-dir-list {
  max-height: 240px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.move-dir-item {
  width: 100%;
  text-align: left;
  padding: 6px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.move-dir-item:hover {
  background: var(--bg-active);
  color: var(--link);
}
.prompt-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
}
.danger-title {
  color: var(--mdr-danger, #cf222e);
}
.prompt-msg {
  font-size: 13px;
  color: var(--fg-muted);
  line-height: 1.6;
  word-break: break-all;
}
.btn.btn-danger {
  border-color: var(--mdr-danger, #cf222e);
  color: var(--mdr-danger, #cf222e);
  background: rgba(207, 34, 46, 0.08);
  font-weight: 500;
}
.btn.btn-danger:hover {
  background: rgba(207, 34, 46, 0.16);
}
.prompt-input {
  width: 100%;
  padding: 7px 10px;
  font-size: 13px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
}
.prompt-input:focus {
  border-color: var(--link);
}
.prompt-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.toast {
  position: fixed;
  bottom: 34px;
  left: 50%;
  transform: translateX(-50%);
  padding: 10px 20px;
  background: rgba(35, 134, 54, 0.95);
  color: #fff;
  border-radius: 8px;
  font-size: 13px;
  z-index: 40;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
  cursor: pointer;
  max-width: 70%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-bar {
  flex: 0 0 auto;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 10px;
  border-top: 1px solid var(--shell-toolbar-border);
  background: var(--shell-toolbar-bg);
  color: var(--fg-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.sb-left {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  overflow: hidden;
}
.sb-crumb-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 100%;
  padding: 1px 4px;
  margin-left: -4px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-muted);
  font-size: inherit;
  cursor: default;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sb-crumb-btn.clickable {
  cursor: pointer;
}
.sb-crumb-btn.clickable:hover {
  background: var(--bg-btn-hover);
  color: var(--fg);
}
.sb-crumb-sep {
  opacity: 0.55;
}
.sb-crumb-seg {
  overflow: hidden;
  text-overflow: ellipsis;
}
.sb-crumb-seg.current {
  color: var(--fg);
  font-weight: 500;
}
.sb-muted {
  opacity: 0.75;
}
.sb-right {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
}
.sb-item {
  white-space: nowrap;
}
.sb-sel {
  color: var(--link);
  font-weight: 500;
}
.sb-readonly {
  color: var(--fg-muted);
  font-weight: 500;
}
.sb-sep {
  width: 1px;
  height: 12px;
  background: var(--border);
}
.sb-btn {
  padding: 1px 5px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-muted);
  font-size: inherit;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  white-space: nowrap;
}
.sb-btn:hover {
  background: var(--bg-btn-hover);
  color: var(--fg);
}
.sb-zoom {
  display: inline-flex;
  align-items: center;
  gap: 1px;
}
.sb-zoom-step,
.sb-zoom-val {
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-muted);
  font-size: inherit;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  cursor: pointer;
  padding: 2px 5px;
}
.sb-zoom-step {
  font-size: 13px;
  padding: 1px 5px;
}
.sb-zoom-val {
  min-width: 40px;
  text-align: center;
}
.sb-zoom-step:hover:not(:disabled),
.sb-zoom-val:hover {
  background: var(--bg-btn-hover);
  color: var(--fg);
}
.sb-zoom-step:disabled {
  opacity: 0.35;
  cursor: default;
}
.error {
  position: sticky;
  top: 0;
  z-index: 5;
  padding: 8px 16px;
  background: #fee;
  color: #c00;
  border-bottom: 1px solid #fcc;
  cursor: pointer;
  font-size: 13px;
}
</style>
