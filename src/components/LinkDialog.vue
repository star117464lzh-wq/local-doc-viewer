<!--
  可视化插入超链接弹窗：支持三类目标——
  1. 本文位置（点选标题或输入任意指定文本片段，实时提示命中行号）
  2. 本机文件（筛选当前文件夹或浏览本机任意文件；选中 .md 时可进一步指定目标标题或指定文本）
  3. 网络链接（http/https）
-->
<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { useI18n } from "vue-i18n";
import type { MdFile } from "../composables/useFileTree";
import { extractHeadings, type Heading } from "../composables/useMarkdown";
import {
  computeRelativeLinkPath,
  formatMarkdownLinkUrl,
  safeDecode,
} from "../composables/useLinkRewriter";

const props = defineProps<{
  visible: boolean;
  initialText: string;
  currentFile: string;
  currentContent: string;
  headings: Heading[];
  files: MdFile[];
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "insert", markdown: string): void;
}>();

const { t } = useI18n();

type LinkMode = "same-doc" | "local-file" | "web";

const mode = ref<LinkMode>("local-file");
const label = ref("");
const labelInputRef = ref<HTMLInputElement | null>(null);

// Tab 1: 本文位置
const selectedSameHeading = ref("");
const sameDocText = ref("");

// Tab 2: 本机文件
const fileFilter = ref("");
const selectedFilePath = ref("");
const targetDocContent = ref("");
const targetDocHeadings = ref<Heading[]>([]);
const selectedTargetHeading = ref("");
const targetDocText = ref("");

// Tab 3: 网络链接
const webUrl = ref("https://");

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdx|txt)$/i.test(p);
}

/** 在给定文本中查找 query 首次出现的 1-based 行号（忽略 #text= 链接自身）。 */
function findTextMatchLine(content: string, query: string): number {
  const q = query.trim();
  if (!q || !content) return 0;
  const lowerContent = content.toLowerCase();
  const lowerQ = q.toLowerCase();
  let start = 0;
  while (start < lowerContent.length) {
    const idx = lowerContent.indexOf(lowerQ, start);
    if (idx < 0) return 0;
    const before = content.slice(Math.max(0, idx - 8), idx).toLowerCase();
    if (before.endsWith("#text=")) {
      start = idx + q.length;
      continue;
    }
    return content.slice(0, idx).split(/\r?\n/).length;
  }
  return 0;
}

const sameDocMatchLine = computed(() =>
  findTextMatchLine(props.currentContent, sameDocText.value)
);

const targetDocMatchLine = computed(() =>
  findTextMatchLine(targetDocContent.value, targetDocText.value)
);

const workspaceFiles = computed(() => {
  const q = fileFilter.value.trim().toLowerCase();
  const list = props.files.filter((f) => f.file_type !== "dir");
  if (!q) return list.slice(0, 60);
  return list
    .filter(
      (f) =>
        f.name.toLowerCase().includes(q) || f.rel_path.toLowerCase().includes(q)
    )
    .slice(0, 60);
});

async function selectLocalFile(path: string) {
  selectedFilePath.value = path;
  selectedTargetHeading.value = "";
  targetDocText.value = "";
  targetDocContent.value = "";
  targetDocHeadings.value = [];
  if (!label.value.trim()) {
    label.value = basename(path).replace(/\.[^.]+$/, "");
  }
  if (isMarkdownPath(path)) {
    try {
      const content = await readTextFile(path);
      if (selectedFilePath.value === path) {
        targetDocContent.value = content;
        targetDocHeadings.value = extractHeadings(content);
      }
    } catch {
      /* ignore unreadable */
    }
  }
}

async function browseAnyLocalFile() {
  const picked = await open({ multiple: false });
  if (typeof picked === "string" && picked) {
    await selectLocalFile(picked);
  }
}

function headingAnchor(h: Heading): string {
  return safeDecode(h.id) || h.text;
}

function chooseSameHeading(h: Heading) {
  selectedSameHeading.value = headingAnchor(h);
  sameDocText.value = "";
  if (!label.value.trim()) {
    label.value = h.text;
  }
}

const computedUrl = computed(() => {
  if (mode.value === "same-doc") {
    if (sameDocText.value.trim()) {
      return formatMarkdownLinkUrl("", `text=${sameDocText.value.trim()}`);
    }
    if (selectedSameHeading.value.trim()) {
      return formatMarkdownLinkUrl("", selectedSameHeading.value.trim());
    }
    return "";
  }
  if (mode.value === "local-file") {
    if (!selectedFilePath.value) return "";
    const rel = computeRelativeLinkPath(
      props.currentFile,
      selectedFilePath.value
    );
    let frag = "";
    if (isMarkdownPath(selectedFilePath.value)) {
      if (targetDocText.value.trim()) {
        frag = `text=${targetDocText.value.trim()}`;
      } else if (selectedTargetHeading.value.trim()) {
        frag = selectedTargetHeading.value.trim();
      }
    }
    return formatMarkdownLinkUrl(rel, frag);
  }
  const raw = webUrl.value.trim();
  if (!raw || raw === "https://") return "";
  const normalizedUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)
    ? raw
    : `https://${raw}`;
  return normalizedUrl.replace(/ /g, "%20");
});

const effectiveLabel = computed(() => {
  if (label.value.trim()) return label.value.trim();
  if (mode.value === "same-doc") {
    const matchedSame = props.headings.find(
      (h) => headingAnchor(h) === selectedSameHeading.value
    );
    return (
      sameDocText.value.trim() ||
      matchedSame?.text.trim() ||
      selectedSameHeading.value.trim() ||
      "跳转"
    );
  }
  if (mode.value === "local-file" && selectedFilePath.value) {
    const matchedTarget = targetDocHeadings.value.find(
      (h) => headingAnchor(h) === selectedTargetHeading.value
    );
    return (
      matchedTarget?.text.trim() ||
      selectedTargetHeading.value.trim() ||
      targetDocText.value.trim() ||
      basename(selectedFilePath.value)
    );
  }
  return computedUrl.value || "链接";
});

const previewMarkdown = computed(() =>
  computedUrl.value ? `[${effectiveLabel.value}](${computedUrl.value})` : ""
);

function submit() {
  if (!previewMarkdown.value) return;
  emit("insert", previewMarkdown.value);
  emit("close");
}

watch(
  () => props.visible,
  async (v) => {
    if (!v) return;
    label.value = props.initialText.trim();
    selectedSameHeading.value = "";
    sameDocText.value = "";
    fileFilter.value = "";
    selectedFilePath.value = "";
    targetDocContent.value = "";
    targetDocHeadings.value = [];
    selectedTargetHeading.value = "";
    targetDocText.value = "";
    webUrl.value = "https://";
    mode.value = props.files.length ? "local-file" : "same-doc";
    await nextTick();
    labelInputRef.value?.focus();
    labelInputRef.value?.select();
  }
);
</script>

<template>
  <div v-if="visible" class="ld-overlay" @click.self="emit('close')">
    <div class="ld-dialog" @keydown.esc.stop="emit('close')">
      <div class="ld-header">
        <span class="ld-title">{{ t("linkDialog.title") }}</span>
        <button type="button" class="ld-close" @click="emit('close')">✕</button>
      </div>

      <div class="ld-body">
        <div class="ld-field">
          <label class="ld-label">{{ t("linkDialog.displayText") }}</label>
          <input
            ref="labelInputRef"
            v-model="label"
            type="text"
            class="ld-input"
            :placeholder="t('linkDialog.displayTextPlaceholder')"
            @keydown.enter.prevent="submit"
          />
        </div>

        <div class="ld-tabs">
          <button
            type="button"
            class="ld-tab"
            :class="{ active: mode === 'same-doc' }"
            @click="mode = 'same-doc'"
          >
            {{ t("linkDialog.tabSameDoc") }}
          </button>
          <button
            type="button"
            class="ld-tab"
            :class="{ active: mode === 'local-file' }"
            @click="mode = 'local-file'"
          >
            {{ t("linkDialog.tabLocalFile") }}
          </button>
          <button
            type="button"
            class="ld-tab"
            :class="{ active: mode === 'web' }"
            @click="mode = 'web'"
          >
            {{ t("linkDialog.tabWeb") }}
          </button>
        </div>

        <!-- 页签 1：本文标题 / 本文指定文本 -->
        <div v-if="mode === 'same-doc'" class="ld-pane">
          <div class="ld-field">
            <label class="ld-label">{{ t("linkDialog.pickHeading") }}</label>
            <div v-if="headings.length" class="ld-list">
              <button
                v-for="h in headings"
                :key="h.id + ':' + h.line"
                type="button"
                class="ld-list-item"
                :class="{
                  active:
                    !sameDocText.trim() &&
                    selectedSameHeading === headingAnchor(h),
                }"
                :style="{ paddingLeft: (h.level - 1) * 12 + 10 + 'px' }"
                @click="chooseSameHeading(h)"
              >
                <span>{{ h.text }}</span>
                <span class="ld-meta">L{{ h.line }}</span>
              </button>
            </div>
            <div v-else class="ld-empty">{{ t("toc.empty") }}</div>
          </div>

          <div class="ld-field">
            <div class="ld-label-row">
              <label class="ld-label">{{ t("linkDialog.targetText") }}</label>
              <span
                v-if="sameDocText.trim()"
                class="ld-match"
                :class="sameDocMatchLine > 0 ? 'ok' : 'miss'"
              >
                {{
                  sameDocMatchLine > 0
                    ? t("linkDialog.matchedLine", { line: sameDocMatchLine })
                    : t("linkDialog.notFound")
                }}
              </span>
            </div>
            <input
              v-model="sameDocText"
              type="text"
              class="ld-input"
              :placeholder="t('linkDialog.targetTextPlaceholder')"
              @keydown.enter.prevent="submit"
            />
          </div>
        </div>

        <!-- 页签 2：本机文件（支持任意资料文件，.md 可进一步选标题或指定文本） -->
        <div v-else-if="mode === 'local-file'" class="ld-pane">
          <div class="ld-file-bar">
            <input
              v-model="fileFilter"
              type="text"
              class="ld-input"
              :placeholder="t('linkDialog.filterFiles')"
            />
            <button type="button" class="ld-btn" @click="browseAnyLocalFile">
              {{ t("linkDialog.browseFile") }}
            </button>
          </div>

          <div v-if="workspaceFiles.length" class="ld-list">
            <button
              v-for="f in workspaceFiles"
              :key="f.path"
              type="button"
              class="ld-list-item"
              :class="{ active: selectedFilePath === f.path }"
              @click="selectLocalFile(f.path)"
            >
              <span class="ld-file-name">{{ f.name }}</span>
              <span class="ld-meta">{{ f.rel_path }}</span>
            </button>
          </div>
          <div v-else class="ld-empty">{{ t("linkDialog.noWorkspaceFiles") }}</div>

          <div v-if="selectedFilePath" class="ld-selected-box">
            <div class="ld-selected-path" :title="selectedFilePath">
              {{ computeRelativeLinkPath(currentFile, selectedFilePath) }}
            </div>

            <template v-if="isMarkdownPath(selectedFilePath)">
              <div v-if="targetDocHeadings.length" class="ld-field">
                <label class="ld-label">{{ t("linkDialog.targetHeadingOptional") }}</label>
                <select v-model="selectedTargetHeading" class="ld-select">
                  <option value="">{{ t("linkDialog.wholeDocument") }}</option>
                  <option
                    v-for="h in targetDocHeadings"
                    :key="h.id + ':' + h.line"
                    :value="headingAnchor(h)"
                  >
                    {{ "\u3000".repeat(Math.max(0, h.level - 1)) + h.text }}
                  </option>
                </select>
              </div>
              <div class="ld-field">
                <div class="ld-label-row">
                  <label class="ld-label">{{ t("linkDialog.targetTextOptional") }}</label>
                  <span
                    v-if="targetDocText.trim()"
                    class="ld-match"
                    :class="targetDocMatchLine > 0 ? 'ok' : 'miss'"
                  >
                    {{
                      targetDocMatchLine > 0
                        ? t("linkDialog.matchedLine", { line: targetDocMatchLine })
                        : t("linkDialog.notFound")
                    }}
                  </span>
                </div>
                <input
                  v-model="targetDocText"
                  type="text"
                  class="ld-input"
                  :placeholder="t('linkDialog.targetTextPlaceholder')"
                  @keydown.enter.prevent="submit"
                />
              </div>
            </template>
          </div>
        </div>

        <!-- 页签 3：网络链接 -->
        <div v-else class="ld-pane">
          <div class="ld-field">
            <label class="ld-label">{{ t("linkDialog.webUrl") }}</label>
            <input
              v-model="webUrl"
              type="text"
              class="ld-input"
              placeholder="https://example.com"
              @keydown.enter.prevent="submit"
            />
          </div>
        </div>

        <div v-if="previewMarkdown" class="ld-preview" :title="previewMarkdown">
          {{ previewMarkdown }}
        </div>
      </div>

      <div class="ld-footer">
        <button type="button" class="ld-btn" @click="emit('close')">
          {{ t("editor.cancel") }}
        </button>
        <button
          type="button"
          class="ld-btn primary"
          :disabled="!previewMarkdown"
          @click="submit"
        >
          {{ t("linkDialog.insert") }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ld-overlay {
  position: fixed;
  inset: 0;
  z-index: 65;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}
.ld-dialog {
  width: 540px;
  max-width: 92vw;
  max-height: 85vh;
  background: var(--shell-export-bg, var(--bg));
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.26);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ld-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}
.ld-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
}
.ld-close {
  border: none;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 14px;
  padding: 2px 6px;
}
.ld-close:hover {
  color: var(--fg);
}
.ld-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
}
.ld-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ld-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ld-label {
  font-size: 12px;
  color: var(--fg-muted);
}
.ld-match {
  font-size: 11px;
}
.ld-match.ok {
  color: var(--mdr-success, #1a7f37);
}
.ld-match.miss {
  color: var(--mdr-danger, #cf222e);
}
.ld-input,
.ld-select {
  width: 100%;
  padding: 6px 10px;
  font-size: 13px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 6px;
  outline: none;
}
.ld-input:focus,
.ld-select:focus {
  border-color: var(--link);
}
.ld-tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  background: var(--bg-toolbar);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.ld-tab {
  flex: 1;
  padding: 6px 8px;
  font-size: 12px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
}
.ld-tab.active {
  background: var(--bg-active);
  color: var(--link);
  font-weight: 600;
}
.ld-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ld-file-bar {
  display: flex;
  gap: 8px;
}
.ld-list {
  max-height: 170px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ld-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 5px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
  text-align: left;
  font-size: 12px;
}
.ld-list-item:hover {
  background: var(--bg-btn-hover);
}
.ld-list-item.active {
  background: var(--bg-active);
  color: var(--link);
  font-weight: 500;
}
.ld-file-name {
  flex: 0 0 auto;
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ld-meta {
  font-size: 11px;
  color: var(--fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ld-empty {
  padding: 12px;
  text-align: center;
  font-size: 12px;
  color: var(--fg-muted);
  border: 1px dashed var(--border);
  border-radius: 6px;
}
.ld-selected-box {
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-code);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ld-selected-path {
  font-size: 12px;
  color: var(--link);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ld-preview {
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--bg-code);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--fg-muted);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ld-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--border);
  background: var(--bg-toolbar);
}
.ld-btn {
  font-size: 13px;
  padding: 5px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-btn);
  color: var(--fg);
  cursor: pointer;
  white-space: nowrap;
}
.ld-btn:hover:not(:disabled) {
  background: var(--bg-btn-hover);
}
.ld-btn.primary {
  border-color: var(--link);
  background: var(--bg-active);
  color: var(--link);
  font-weight: 500;
}
.ld-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
