/**
 * 本地待办清单（模块级单例）：手动增删改查、勾选完成，支持按需手动关联本地文档与行号，
 * 持久化到 localStorage["md-reader-todos"]，并在文件重命名/移动时同步更新关联路径。
 */

import { ref } from "vue";
import { samePath } from "./useTabs";

const STORAGE_TODOS = "md-reader-todos";

export interface TodoLink {
  filePath: string;
  fileName: string;
  line?: number;
}

export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  filePath?: string;
  fileName?: string;
  line?: number;
  createdAt: number;
  updatedAt: number;
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function loadTodos(): TodoItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_TODOS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TodoItem =>
        Boolean(item) &&
        typeof item.id === "string" &&
        typeof item.text === "string" &&
        typeof item.done === "boolean"
    );
  } catch {
    return [];
  }
}

const todos = ref<TodoItem[]>(loadTodos());

let idSeq = 0;
function nextTodoId(): string {
  idSeq += 1;
  return `todo-${Date.now()}-${idSeq}`;
}

function persist() {
  try {
    localStorage.setItem(STORAGE_TODOS, JSON.stringify(todos.value));
  } catch {
    /* ignore storage quota errors */
  }
}

function addTodo(text: string, link?: TodoLink) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const now = Date.now();
  const item: TodoItem = {
    id: nextTodoId(),
    text: trimmed,
    done: false,
    createdAt: now,
    updatedAt: now,
  };
  if (link?.filePath) {
    item.filePath = link.filePath;
    item.fileName = link.fileName || basename(link.filePath);
    if (link.line && link.line > 0) item.line = link.line;
  }
  todos.value.unshift(item);
  persist();
}

function toggleTodo(id: string) {
  const item = todos.value.find((x) => x.id === id);
  if (!item) return;
  item.done = !item.done;
  item.updatedAt = Date.now();
  persist();
}

function updateTodoText(id: string, text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  const item = todos.value.find((x) => x.id === id);
  if (!item) return;
  item.text = trimmed;
  item.updatedAt = Date.now();
  persist();
}

function bindTodoFile(id: string, link: TodoLink | null) {
  const item = todos.value.find((x) => x.id === id);
  if (!item) return;
  if (link?.filePath) {
    item.filePath = link.filePath;
    item.fileName = link.fileName || basename(link.filePath);
    item.line = link.line && link.line > 0 ? link.line : undefined;
  } else {
    delete item.filePath;
    delete item.fileName;
    delete item.line;
  }
  item.updatedAt = Date.now();
  persist();
}

function removeTodo(id: string) {
  const idx = todos.value.findIndex((x) => x.id === id);
  if (idx === -1) return;
  todos.value.splice(idx, 1);
  persist();
}

function clearCompleted() {
  const next = todos.value.filter((x) => !x.done);
  if (next.length === todos.value.length) return;
  todos.value = next;
  persist();
}

/** 文件或文件夹重命名/移动后同步刷新待办关联路径。 */
function updateLinkedPath(oldPath: string, newPath: string, isDir = false) {
  const oldNorm = oldPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const newNormBase = newPath.replace(/\\/g, "/").replace(/\/+$/, "");
  let changed = false;
  for (const item of todos.value) {
    if (!item.filePath) continue;
    const itemNorm = item.filePath.replace(/\\/g, "/");
    const itemLower = itemNorm.toLowerCase();
    if (!isDir && samePath(item.filePath, oldPath)) {
      item.filePath = newNormBase;
      item.fileName = basename(newNormBase);
      item.updatedAt = Date.now();
      changed = true;
    } else if (isDir && itemLower.startsWith(oldNorm + "/")) {
      const updated = newNormBase + itemNorm.slice(oldNorm.length);
      item.filePath = updated;
      item.fileName = basename(updated);
      item.updatedAt = Date.now();
      changed = true;
    }
  }
  if (changed) persist();
}

export function useTodos() {
  return {
    todos,
    addTodo,
    toggleTodo,
    updateTodoText,
    bindTodoFile,
    removeTodo,
    clearCompleted,
    updateLinkedPath,
  };
}
