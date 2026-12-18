<!--
  快速打开文件面板（Ctrl+K）：直接过滤内存中已扫描的文件列表（未开文件夹时回退到最近文件），
  不触发磁盘扫描、零额外内存开销；支持多词空格分词匹配与上下键回车直达。
-->
<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { DocFileType, MdFile } from "../composables/useFileTree";
import { inferFileType } from "../composables/useFileTree";
import { getCodeBadge } from "../composables/codeLanguages";
import type { RecentItem } from "../composables/useHistory";

interface QuickItem {
  path: string;
  name: string;
  sub: string;
  fileType: DocFileType;
}

const props = defineProps<{
  visible: boolean;
  files: MdFile[];
  recent: RecentItem[];
  rootDir: string;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "open", path: string): void;
}>();

const { t } = useI18n();
const query = ref("");
const activeIdx = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);

const sourceItems = computed<QuickItem[]>(() => {
  if (props.rootDir && props.files.length) {
    return props.files
      .filter((f) => f.file_type !== "dir")
      .map((f) => ({
        path: f.path,
        name: f.name,
        sub: f.rel_path,
        fileType: f.file_type ?? inferFileType(f.path),
      }));
  }
  return props.recent.map((r) => ({
    path: r.path,
    name: r.name,
    sub: r.path,
    fileType: inferFileType(r.path),
  }));
});

const filtered = computed<QuickItem[]>(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return sourceItems.value.slice(0, 50);
  const terms = q.split(/\s+/).filter(Boolean);
  const matched: { item: QuickItem; score: number }[] = [];
  for (const item of sourceItems.value) {
    const nameL = item.name.toLowerCase();
    const subL = item.sub.toLowerCase();
    if (!terms.every((term) => nameL.includes(term) || subL.includes(term))) {
      continue;
    }
    let score = 0;
    if (nameL === q) score += 100;
    else if (nameL.startsWith(q)) score += 60;
    else if (terms.every((term) => nameL.includes(term))) score += 30;
    else score += 10;
    matched.push({ item, score });
  }
  matched.sort((a, b) => b.score - a.score || a.item.sub.localeCompare(b.item.sub, "zh-CN"));
  return matched.slice(0, 50).map((m) => m.item);
});

watch(
  () => props.visible,
  async (v) => {
    if (v) {
      query.value = "";
      activeIdx.value = 0;
      await nextTick();
      inputRef.value?.focus();
    }
  }
);

watch(query, () => {
  activeIdx.value = 0;
});

function pick(item: QuickItem | undefined) {
  if (!item) return;
  emit("open", item.path);
  emit("close");
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    emit("close");
    return;
  }
  const list = filtered.value;
  if (!list.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    activeIdx.value = (activeIdx.value + 1) % list.length;
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    activeIdx.value = (activeIdx.value - 1 + list.length) % list.length;
  } else if (e.key === "Enter") {
    e.preventDefault();
    pick(list[activeIdx.value] ?? list[0]);
  }
}
</script>

<template>
  <div v-if="visible" class="qo-overlay" @click.self="emit('close')">
    <div class="qo-dialog">
      <div class="qo-head">
        <input
          ref="inputRef"
          v-model="query"
          type="text"
          class="qo-input"
          :placeholder="t('app.quickOpenPlaceholder')"
          @keydown="onKeydown"
        />
      </div>
      <div class="qo-list">
        <div v-if="!filtered.length" class="qo-empty">
          {{ t("app.quickOpenEmpty") }}
        </div>
        <button
          v-for="(item, idx) in filtered"
          :key="item.path"
          type="button"
          class="qo-item"
          :class="{ active: idx === activeIdx }"
          @mouseenter="activeIdx = idx"
          @click="pick(item)"
        >
          <div class="qo-row">
            <span
              v-if="item.fileType === 'html'"
              class="qo-badge html"
            >
              HTML
            </span>
            <span
              v-else-if="item.fileType === 'code' && getCodeBadge(item.path)"
              class="qo-badge"
              :class="'code-' + getCodeBadge(item.path)!.tone"
            >
              {{ getCodeBadge(item.path)!.label }}
            </span>
            <span
              v-else-if="item.fileType === 'image'"
              class="qo-badge img"
            >
              IMG
            </span>
            <span class="qo-name">{{ item.name }}</span>
          </div>
          <div class="qo-sub">{{ item.sub }}</div>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.qo-overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0, 0, 0, 0.28);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
}
.qo-dialog {
  width: 520px;
  max-width: 92vw;
  background: var(--shell-export-bg, var(--bg));
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: 0 14px 38px rgba(0, 0, 0, 0.26);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.qo-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
}
.qo-input {
  width: 100%;
  padding: 7px 10px;
  font-size: 14px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
}
.qo-input:focus {
  border-color: var(--link);
}
.qo-list {
  max-height: 52vh;
  overflow-y: auto;
  padding: 6px;
}
.qo-empty {
  padding: 20px;
  text-align: center;
  font-size: 13px;
  color: var(--fg-muted);
}
.qo-item {
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.qo-item.active,
.qo-item:hover {
  background: var(--bg-active);
}
.qo-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.qo-name {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qo-sub {
  font-size: 11px;
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qo-badge {
  flex: 0 0 auto;
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 3px;
}
.qo-badge.html {
  color: #c2410c;
  background: rgba(234, 88, 12, 0.12);
}
.qo-badge.code-lua {
  color: #1d4ed8;
  background: rgba(37, 99, 235, 0.12);
}
.qo-badge.code-py {
  color: #15803d;
  background: rgba(22, 163, 74, 0.12);
}
.qo-badge.code-data {
  color: #7e22ce;
  background: rgba(147, 51, 234, 0.12);
}
.qo-badge.code-markup {
  color: #b45309;
  background: rgba(217, 119, 6, 0.12);
}
.qo-badge.img {
  color: #0f766e;
  background: rgba(13, 148, 136, 0.12);
}
</style>
