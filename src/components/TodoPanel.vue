<!--
  常驻待办清单面板（位于左侧栏下半部分）：
  支持手动新增、原地编辑、删除、勾选完成，以及手动绑定/解绑当前文档并点击跳转到对应文档与行号。
-->
<script setup lang="ts">
import { ref, computed, watch, nextTick } from "vue";
import { useI18n } from "vue-i18n";
import type { TodoItem, TodoLink } from "../composables/useTodos";

const { t } = useI18n();

const props = defineProps<{
  todos: TodoItem[];
  currentFile: string;
  currentFileName: string;
  currentLine: number;
}>();

const emit = defineEmits<{
  (e: "add", text: string, link?: TodoLink): void;
  (e: "toggle", id: string): void;
  (e: "update-text", id: string, text: string): void;
  (e: "bind-file", id: string, link: TodoLink | null): void;
  (e: "remove", id: string): void;
  (e: "clear-completed"): void;
  (e: "jump", filePath: string, line?: number): void;
}>();

const draftText = ref("");
// 默认不自动绑定文档，需用户手动点选关联按钮
const bindCurrentOnAdd = ref(false);
const filterMode = ref<"all" | "active">("all");
const editingId = ref<string | null>(null);
const editingText = ref("");
const editInputRef = ref<HTMLInputElement | null>(null);

const hasCurrentFile = computed(() => Boolean(props.currentFile));

watch(hasCurrentFile, (has) => {
  if (!has) bindCurrentOnAdd.value = false;
});

const activeCount = computed(
  () => props.todos.filter((item) => !item.done).length
);
const completedCount = computed(
  () => props.todos.length - activeCount.value
);

const visibleTodos = computed(() => {
  const list =
    filterMode.value === "active"
      ? props.todos.filter((item) => !item.done)
      : props.todos;
  // 未完成在前，已完成沉底；同组内保留原序（最新在前）
  return [...list].sort((a, b) => Number(a.done) - Number(b.done));
});

function toggleBindOnAdd() {
  if (!hasCurrentFile.value) return;
  bindCurrentOnAdd.value = !bindCurrentOnAdd.value;
}

function submitAdd() {
  const text = draftText.value.trim();
  if (!text) return;
  let link: TodoLink | undefined;
  if (bindCurrentOnAdd.value && props.currentFile) {
    link = {
      filePath: props.currentFile,
      fileName: props.currentFileName,
      line: props.currentLine > 0 ? props.currentLine : undefined,
    };
  }
  emit("add", text, link);
  draftText.value = "";
  bindCurrentOnAdd.value = false;
}

async function startEdit(item: TodoItem) {
  editingId.value = item.id;
  editingText.value = item.text;
  await nextTick();
  editInputRef.value?.focus();
  editInputRef.value?.select();
}

function commitEdit() {
  if (!editingId.value) return;
  const id = editingId.value;
  const next = editingText.value.trim();
  editingId.value = null;
  if (next) emit("update-text", id, next);
}

function cancelEdit() {
  editingId.value = null;
  editingText.value = "";
}

function bindItemToCurrent(item: TodoItem) {
  if (!props.currentFile) return;
  emit("bind-file", item.id, {
    filePath: props.currentFile,
    fileName: props.currentFileName,
    line: props.currentLine > 0 ? props.currentLine : undefined,
  });
}

function unbindItem(item: TodoItem) {
  emit("bind-file", item.id, null);
}

function jumpToItem(item: TodoItem) {
  if (!item.filePath) return;
  emit("jump", item.filePath, item.line);
}

function linkTooltip(item: TodoItem): string {
  if (!item.filePath) return "";
  const loc = item.line ? `${item.filePath}:${item.line}` : item.filePath;
  return t("todo.jumpHint", { target: loc });
}
</script>

<template>
  <div class="todo-panel">
    <div class="todo-header">
      <span class="todo-title">
        {{ t("todo.title") }}
        <span v-if="activeCount > 0" class="todo-count">{{ activeCount }}</span>
      </span>
      <span class="todo-header-actions">
        <button
          type="button"
          class="todo-hdr-btn"
          :class="{ active: filterMode === 'active' }"
          :title="
            filterMode === 'active'
              ? t('todo.showAll')
              : t('todo.hideCompleted')
          "
          @click="filterMode = filterMode === 'all' ? 'active' : 'all'"
        >
          {{
            filterMode === "active"
              ? t("todo.filterActive")
              : t("todo.filterAll")
          }}
        </button>
        <button
          v-if="completedCount > 0"
          type="button"
          class="todo-hdr-btn"
          :title="t('todo.clearCompletedHint')"
          @click="emit('clear-completed')"
        >
          {{ t("todo.clearCompleted") }}
        </button>
      </span>
    </div>

    <div class="todo-add-wrap">
      <div class="todo-add-row">
        <input
          v-model="draftText"
          type="text"
          class="todo-input"
          :placeholder="t('todo.inputPlaceholder')"
          @keydown.enter.prevent="submitAdd"
        />
        <button
          type="button"
          class="todo-link-toggle"
          :class="{ active: bindCurrentOnAdd }"
          :disabled="!hasCurrentFile"
          :title="
            !hasCurrentFile
              ? t('todo.noActiveFileHint')
              : bindCurrentOnAdd
                ? t('todo.unbindCurrentHint')
                : t('todo.bindCurrentHint', { file: currentFileName })
          "
          @click="toggleBindOnAdd"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path
              d="M6.8 9.2a3 3 0 004.24 0l2.12-2.12a3 3 0 10-4.24-4.24L7.7 4.06"
            />
            <path
              d="M9.2 6.8a3 3 0 00-4.24 0L2.84 8.92a3 3 0 104.24 4.24l1.2-1.2"
            />
          </svg>
        </button>
      </div>
      <div v-if="bindCurrentOnAdd && hasCurrentFile" class="todo-pending-link">
        <span class="todo-pending-text" :title="currentFile">
          {{ t("todo.willBind") }}: {{ currentFileName
          }}<template v-if="currentLine > 0"> :L{{ currentLine }}</template>
        </span>
        <button
          type="button"
          class="todo-pending-clear"
          :title="t('todo.unbindCurrentHint')"
          @click="bindCurrentOnAdd = false"
        >
          ×
        </button>
      </div>
    </div>

    <div class="todo-list">
      <div v-if="visibleTodos.length === 0" class="todo-empty">
        {{
          todos.length === 0
            ? t("todo.empty")
            : t("todo.allCompleted")
        }}
      </div>
      <div
        v-for="item in visibleTodos"
        :key="item.id"
        class="todo-item"
        :class="{ done: item.done, editing: editingId === item.id }"
      >
        <input
          type="checkbox"
          class="todo-checkbox"
          :checked="item.done"
          @change="emit('toggle', item.id)"
        />
        <div class="todo-body">
          <input
            v-if="editingId === item.id"
            ref="editInputRef"
            v-model="editingText"
            type="text"
            class="todo-edit-input"
            @keydown.enter.prevent="commitEdit"
            @keydown.esc.prevent="cancelEdit"
            @blur="commitEdit"
          />
          <template v-else>
            <div
              class="todo-text"
              :title="t('todo.doubleClickEdit')"
              @dblclick="startEdit(item)"
            >
              {{ item.text }}
            </div>
            <div v-if="item.filePath" class="todo-file-row">
              <button
                type="button"
                class="todo-file-chip"
                :title="linkTooltip(item)"
                @click="jumpToItem(item)"
              >
                <span class="todo-file-name">{{ item.fileName }}</span>
                <span v-if="item.line" class="todo-file-line"
                >:L{{ item.line }}</span
                >
              </button>
              <button
                type="button"
                class="todo-file-unbind"
                :title="t('todo.unbindDoc')"
                @click.stop="unbindItem(item)"
              >
                ×
              </button>
            </div>
          </template>
        </div>
        <div v-if="editingId !== item.id" class="todo-actions">
          <button
            type="button"
            class="todo-act-btn"
            :disabled="!hasCurrentFile"
            :title="
              !hasCurrentFile
                ? t('todo.noActiveFileHint')
                : item.filePath
                  ? t('todo.rebindCurrentHint', { file: currentFileName })
                  : t('todo.bindCurrentHint', { file: currentFileName })
            "
            @click="bindItemToCurrent(item)"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                d="M6.8 9.2a3 3 0 004.24 0l2.12-2.12a3 3 0 10-4.24-4.24L7.7 4.06"
              />
              <path
                d="M9.2 6.8a3 3 0 00-4.24 0L2.84 8.92a3 3 0 104.24 4.24l1.2-1.2"
              />
            </svg>
          </button>
          <button
            type="button"
            class="todo-act-btn"
            :title="t('todo.edit')"
            @click="startEdit(item)"
          >
            ✎
          </button>
          <button
            type="button"
            class="todo-act-btn danger"
            :title="t('todo.delete')"
            @click="emit('remove', item.id)"
          >
            ×
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.todo-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--shell-sidebar-bg);
}
.todo-header {
  flex: 0 0 auto;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 8px 5px 12px;
  font-size: 12px;
  letter-spacing: 0.4px;
  color: var(--shell-panel-header-color);
  border-bottom: 1px solid var(--shell-panel-header-border);
  user-select: none;
}
.todo-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
}
.todo-count {
  font-size: 11px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--bg-active);
  color: var(--link);
  font-weight: 600;
}
.todo-header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
.todo-hdr-btn {
  padding: 1px 6px;
  font-size: 11px;
  color: var(--fg-muted);
  background: transparent;
  border: none;
  border-radius: 4px;
  cursor: pointer;
}
.todo-hdr-btn:hover {
  color: var(--fg);
  background: var(--bg-btn-hover);
}
.todo-hdr-btn.active {
  color: var(--link);
  background: var(--bg-active);
}
.todo-add-wrap {
  flex: 0 0 auto;
  padding: 6px 8px;
  border-bottom: 1px solid var(--shell-panel-header-border);
}
.todo-add-row {
  display: flex;
  align-items: center;
  gap: 4px;
}
.todo-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 4px 8px;
  font-size: 12px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: 4px;
  outline: none;
}
.todo-input:focus {
  border-color: var(--link);
}
.todo-link-toggle {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg-muted);
  cursor: pointer;
}
.todo-link-toggle:hover:not(:disabled) {
  color: var(--fg);
  background: var(--bg-btn-hover);
}
.todo-link-toggle.active {
  border-color: var(--link);
  color: var(--link);
  background: var(--bg-active);
}
.todo-link-toggle:disabled {
  opacity: 0.4;
  cursor: default;
}
.todo-pending-link {
  margin-top: 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--bg-active);
  color: var(--link);
  font-size: 11px;
}
.todo-pending-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.todo-pending-clear {
  flex: 0 0 auto;
  border: none;
  background: transparent;
  color: var(--link);
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}
.todo-list {
  flex: 1 1 auto;
  overflow: auto;
  padding: 4px 0;
}
.todo-empty {
  padding: 14px 12px;
  font-size: 12px;
  color: var(--fg-muted);
  text-align: center;
}
.todo-item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 5px 8px 5px 10px;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--fg);
  position: relative;
}
.todo-item:hover {
  background: var(--bg-btn-hover);
}
.todo-checkbox {
  flex: 0 0 auto;
  margin: 3px 0 0 0;
  width: 13px;
  height: 13px;
  accent-color: var(--link);
  cursor: pointer;
}
.todo-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.todo-text {
  word-break: break-word;
  cursor: text;
}
.todo-item.done .todo-text {
  color: var(--fg-muted);
  text-decoration: line-through;
}
.todo-edit-input {
  width: 100%;
  padding: 2px 6px;
  font-size: 12.5px;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--link);
  border-radius: 3px;
  outline: none;
}
.todo-file-row {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
}
.todo-file-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 6px;
  border-radius: 4px;
  border: none;
  background: var(--bg-active);
  color: var(--link);
  font-size: 11px;
  cursor: pointer;
  text-align: left;
}
.todo-file-chip:hover {
  text-decoration: underline;
}
.todo-file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.todo-file-line {
  flex: 0 0 auto;
  opacity: 0.8;
}
.todo-file-unbind {
  flex: 0 0 auto;
  opacity: 0;
  border: none;
  background: transparent;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  padding: 0 3px;
  border-radius: 3px;
}
.todo-item:hover .todo-file-unbind {
  opacity: 1;
}
.todo-file-unbind:hover {
  color: var(--fg);
  background: var(--bg-btn);
}
.todo-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 1px;
  opacity: 0;
  transition: opacity 0.1s;
}
.todo-item:hover .todo-actions,
.todo-item:focus-within .todo-actions {
  opacity: 1;
}
.todo-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 3px;
  background: transparent;
  color: var(--fg-muted);
  font-size: 12px;
  cursor: pointer;
}
.todo-act-btn:hover:not(:disabled) {
  color: var(--fg);
  background: var(--bg-btn);
}
.todo-act-btn.danger:hover {
  color: var(--mdr-danger, #cf222e);
}
.todo-act-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
</style>
