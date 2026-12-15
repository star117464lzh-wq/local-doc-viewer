<!--
  统一搜索结果面板（文件名匹配 + 文档内容匹配同时搜索、分区展示）：
  - 文件名匹配：基于内存中的 files 列表即时过滤，优先展示文件名命中项
  - 文档内容匹配：200ms 防抖调用 Rust 端 search_in_files，按文件分组高亮展示命中行
-->
<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { searchInFiles, type SearchMatch } from "../composables/useGlobalSearch";
import { samePath } from "../composables/useTabs";
import type { MdFile } from "../composables/useFileTree";

const { t } = useI18n();

const props = defineProps<{
  query: string;
  caseSensitive: boolean;
  rootDir: string;
  files: MdFile[];
  currentPath: string;
}>();

const emit = defineEmits<{
  (e: "open-file", path: string): void;
  (e: "open-match", path: string, line: number): void;
}>();

const filesOpen = ref(true);
const contentOpen = ref(true);
const loading = ref(false);
const error = ref("");
const contentResults = ref<SearchMatch[]>([]);

let debounceTimer: number | null = null;
let searchSeq = 0;

/** 文件名 / 相对路径即时匹配（文件名命中排在路径命中前面）。 */
const matchedFiles = computed<MdFile[]>(() => {
  const q = props.query.trim();
  if (!q) return [];
  const needle = props.caseSensitive ? q : q.toLowerCase();
  const byName: MdFile[] = [];
  const byPath: MdFile[] = [];
  for (const f of props.files) {
    const name = props.caseSensitive ? f.name : f.name.toLowerCase();
    const rel = props.caseSensitive ? f.rel_path : f.rel_path.toLowerCase();
    if (name.includes(needle)) {
      byName.push(f);
    } else if (rel.includes(needle)) {
      byPath.push(f);
    }
  }
  return [...byName, ...byPath];
});

const groupedContent = computed(() => {
  const map: Record<string, SearchMatch[]> = {};
  for (const m of contentResults.value) {
    (map[m.rel_path] ||= []).push(m);
  }
  return Object.entries(map).map(([rel, matches]) => ({ rel, matches }));
});

async function runContentSearch(seq: number, q: string) {
  error.value = "";
  if (!props.rootDir || !q) {
    contentResults.value = [];
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const list = await searchInFiles(
      props.rootDir,
      q,
      props.caseSensitive,
      500
    );
    if (seq !== searchSeq) return;
    contentResults.value = list;
  } catch (e: unknown) {
    if (seq !== searchSeq) return;
    error.value = e instanceof Error ? e.message : String(e);
    contentResults.value = [];
  } finally {
    if (seq === searchSeq) loading.value = false;
  }
}

watch(
  [() => props.query, () => props.caseSensitive, () => props.rootDir],
  ([rawQuery]) => {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const q = rawQuery.trim();
    searchSeq += 1;
    const seq = searchSeq;
    if (!q || !props.rootDir) {
      contentResults.value = [];
      error.value = "";
      loading.value = false;
      return;
    }
    loading.value = true;
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      void runContentSearch(seq, q);
    }, 200);
  },
  { immediate: true }
);

onUnmounted(() => {
  if (debounceTimer !== null) window.clearTimeout(debounceTimer);
});

function parentDir(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function highlight(text: string): string {
  const q = props.query.trim();
  if (!q) return escapeHtml(text);
  const flags = props.caseSensitive ? "g" : "gi";
  const escQ = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(escQ, flags);
  const parts: string[] = [];
  let last = 0;
  text.replace(re, (m, offset) => {
    parts.push(escapeHtml(text.slice(last, offset)));
    parts.push(`<mark>${escapeHtml(m)}</mark>`);
    last = offset + m.length;
    return m;
  });
  parts.push(escapeHtml(text.slice(last)));
  return parts.join("");
}

function isCurrent(path: string): boolean {
  return Boolean(props.currentPath) && samePath(props.currentPath, path);
}
</script>

<template>
  <div class="unified-search">
    <div v-if="!rootDir" class="us-empty">
      {{ t("search.openFolderFirst") }}
    </div>
    <template v-else>
      <div
        v-if="
          !loading &&
            !error &&
            matchedFiles.length === 0 &&
            contentResults.length === 0
        "
        class="us-empty"
      >
        {{ t("search.noMatches") }}
      </div>

      <!-- 区块 1：文件名匹配 -->
      <div v-if="matchedFiles.length > 0" class="us-section">
        <button
          type="button"
          class="us-section-header"
          @click="filesOpen = !filesOpen"
        >
          <span class="us-caret">{{ filesOpen ? "▾" : "▸" }}</span>
          <span class="us-section-title">{{ t("search.filenameSection") }}</span>
          <span class="us-badge">{{ matchedFiles.length }}</span>
        </button>
        <div v-if="filesOpen" class="us-section-body">
          <div
            v-for="f in matchedFiles"
            :key="f.path"
            class="us-file-item"
            :class="{ active: isCurrent(f.path) }"
            :title="f.rel_path"
            @click="emit('open-file', f.path)"
          >
            <span class="us-file-name" v-html="highlight(f.name)"></span>
            <span
              v-if="parentDir(f.rel_path)"
              class="us-file-dir"
              v-html="highlight(parentDir(f.rel_path))"
            ></span>
          </div>
        </div>
      </div>

      <!-- 区块 2：文档内容匹配 -->
      <div
        v-if="loading || error || contentResults.length > 0"
        class="us-section"
      >
        <button
          type="button"
          class="us-section-header"
          @click="contentOpen = !contentOpen"
        >
          <span class="us-caret">{{ contentOpen ? "▾" : "▸" }}</span>
          <span class="us-section-title">{{ t("search.contentSection") }}</span>
          <span v-if="loading" class="us-loading">{{
            t("search.searching")
          }}</span>
          <span v-else-if="contentResults.length > 0" class="us-badge">
            {{ contentResults.length }}
          </span>
        </button>
        <div v-if="contentOpen" class="us-section-body">
          <div v-if="error" class="us-error">{{ error }}</div>
          <div v-else class="us-groups">
            <div v-for="g in groupedContent" :key="g.rel" class="us-group">
              <div class="us-group-title" :title="g.rel">{{ g.rel }}</div>
              <div
                v-for="m in g.matches"
                :key="m.path + ':' + m.line + ':' + m.column"
                class="us-match-item"
                @click="emit('open-match', m.path, m.line)"
              >
                <span class="us-ln">L{{ m.line }}</span>
                <span class="us-preview" v-html="highlight(m.preview)"></span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.unified-search {
  font-size: 12px;
  padding-bottom: 8px;
}
.us-empty {
  padding: 16px 12px;
  color: var(--fg-muted);
  text-align: center;
}
.us-section {
  border-bottom: 1px solid var(--shell-panel-header-border);
}
.us-section:last-child {
  border-bottom: none;
}
.us-section-header {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: none;
  background: var(--shell-sidebar-bg);
  color: var(--shell-panel-header-color);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.3px;
  cursor: pointer;
  text-align: left;
  position: sticky;
  top: 0;
  z-index: 2;
  border-bottom: 1px solid var(--shell-panel-header-border);
}
.us-section-header:hover {
  color: var(--fg);
  background: var(--bg-btn-hover);
}
.us-caret {
  width: 10px;
  text-align: center;
  flex: 0 0 auto;
}
.us-section-title {
  flex: 1 1 auto;
}
.us-badge {
  font-size: 11px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg-active);
  color: var(--link);
  font-weight: 600;
}
.us-loading {
  font-size: 11px;
  color: var(--fg-muted);
  font-weight: 400;
}
.us-error {
  padding: 8px 12px;
  color: var(--mdr-danger, #cf222e);
}
.us-file-item {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 5px 12px;
  cursor: pointer;
  color: var(--fg);
}
.us-file-item:hover {
  background: var(--bg-btn-hover);
}
.us-file-item.active {
  background: var(--bg-active);
  color: var(--link);
}
.us-file-name {
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.us-file-dir {
  font-size: 11px;
  color: var(--fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.us-group {
  margin: 2px 0;
}
.us-group-title {
  padding: 4px 12px;
  color: var(--link);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.us-match-item {
  display: flex;
  gap: 6px;
  padding: 3px 12px 3px 18px;
  cursor: pointer;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
}
.us-match-item:hover {
  background: var(--bg-btn-hover);
}
.us-ln {
  color: var(--fg-muted);
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}
.us-preview {
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}
:deep(mark) {
  background: #ffd84d;
  color: #000;
  padding: 0 1px;
  border-radius: 2px;
}
</style>
