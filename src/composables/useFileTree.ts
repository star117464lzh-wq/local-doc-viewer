/**
 * 文件树（模块级单例）：根目录选择/恢复 + 调后端 list_md_files 扫描 +
 * 把扁平相对路径列表组装成目录树。根目录持久化在 localStorage。
 */

import { ref, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { isCodePath } from "./codeLanguages";

export type DocFileType = "md" | "html" | "code" | "image" | "dir";

const HTML_EXT_RE = /\.(html?)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

export function isHtmlPath(path: string): boolean {
  return HTML_EXT_RE.test(path);
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXT_RE.test(path);
}

export { isCodePath };

export function inferFileType(path: string): DocFileType {
  if (isHtmlPath(path)) return "html";
  if (isCodePath(path)) return "code";
  if (isImagePath(path)) return "image";
  return "md";
}

/** 后端 MdFile（snake_case 与 Rust 端序列化一致）。 */
export interface MdFile {
  path: string;
  name: string;
  rel_path: string;
  size: number;
  modified_ms: number;
  file_type?: DocFileType;
}

export interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  fileType?: DocFileType;
  children?: TreeNode[];
  /** 仅文件节点：原始扫描数据。 */
  file?: MdFile;
}

const rootDir = ref<string>("");
const files = ref<MdFile[]>([]);
const loading = ref<boolean>(false);
const error = ref<string>("");
/** 已折叠的目录路径集合（相对目录 key，如 "拉城" 或 "a/b"）。 */
const collapsedDirs = ref<Set<string>>(new Set());
/** 已记录的根目录与曾见过的目录集合：切新目录时默认全部折叠，同目录刷新保留用户展开状态。 */
let lastCollapsedRoot = "";
let knownDirSet = new Set<string>();
let refreshSeq = 0;

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function collectAllDirPaths(nodes: TreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.isDir) {
      out.push(node.path);
      if (node.children) collectAllDirPaths(node.children, out);
    }
  }
  return out;
}

/**
 * 扁平文件列表 → 目录树：按 rel_path 逐级下钻，目录节点不存在则创建，
 * 每个节点始终插到父节点 children 尾部（最后统一排序）。
 */
function buildTree(items: MdFile[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", isDir: true, children: [] };
  for (const f of items) {
    const parts = f.rel_path.split(/[\\/]/).filter(Boolean);
    if (!parts.length) continue;
    let cur = root;
    const isEmptyDirEntry = f.file_type === "dir";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      if (isLast && !isEmptyDirEntry) {
        cur.children!.push({
          name: part,
          path: f.path,
          isDir: false,
          fileType: f.file_type ?? inferFileType(f.path),
          file: f,
        });
      } else {
        let next = cur.children!.find((c) => c.isDir && c.name === part);
        if (!next) {
          next = {
            name: part,
            path: parts.slice(0, i + 1).join("/"),
            isDir: true,
            children: [],
          };
          cur.children!.push(next);
        }
        cur = next;
      }
    }
  }
  sortNode(root);
  return root.children!;
}

/** 递归排序：目录在前，同级按中文 locale 比较文件名。 */
function sortNode(node: TreeNode): void {
  if (!node.children) return;
  node.children.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });
  node.children.forEach(sortNode);
}

const tree = computed<TreeNode[]>(() => buildTree(files.value));
const allDirPaths = computed<string[]>(() => collectAllDirPaths(tree.value));

/** 切换单个目录的展开/收缩状态。 */
function toggleDir(dirPath: string): void {
  const next = new Set(collapsedDirs.value);
  if (next.has(dirPath)) next.delete(dirPath);
  else next.add(dirPath);
  collapsedDirs.value = next;
}

/** 全部展开当前文件树。 */
function expandAllDirs(): void {
  collapsedDirs.value = new Set();
}

/** 全部收缩当前文件树。 */
function collapseAllDirs(): void {
  collapsedDirs.value = new Set(collectAllDirPaths(tree.value));
}

/**
 * 仅展开目标文件所在的各级祖先目录，其余目录的收缩/展开状态原样保持不动。
 * 返回是否命中了当前根目录内的文件。
 */
function revealFileInTree(filePath: string): boolean {
  if (!filePath || !files.value.length) return false;
  const target = normalizePath(filePath);
  const matched = files.value.find((f) => normalizePath(f.path) === target);
  if (!matched) return false;
  const parts = matched.rel_path.split(/[\\/]/);
  if (parts.length <= 1) return true;
  const next = new Set(collapsedDirs.value);
  let changed = false;
  for (let i = 0; i < parts.length - 1; i++) {
    const dirKey = parts.slice(0, i + 1).join("/");
    if (next.delete(dirKey)) changed = true;
  }
  if (changed) collapsedDirs.value = next;
  return true;
}

/** 重新扫描根目录（打开目录/刷新/watcher 变更后调用）。 */
async function refresh(): Promise<void> {
  const targetRoot = rootDir.value;
  if (!targetRoot) return;
  const seq = ++refreshSeq;
  loading.value = true;
  error.value = "";
  try {
    const list = await invoke<MdFile[]>("list_md_files", {
      root: targetRoot,
    });
    if (seq !== refreshSeq || rootDir.value !== targetRoot) return;
    files.value = list;
    const allDirs = collectAllDirPaths(tree.value);
    const currentRootNorm = normalizePath(targetRoot);
    if (currentRootNorm !== lastCollapsedRoot) {
      // 首次打开或切换了根目录：默认全部收缩，避免大目录树满屏摊开
      collapsedDirs.value = new Set(allDirs);
      knownDirSet = new Set(allDirs);
      lastCollapsedRoot = currentRootNorm;
    } else {
      // 同一根目录刷新：保留现有展开状态，仅把新增的子目录默认置为收缩
      const next = new Set(collapsedDirs.value);
      const valid = new Set(allDirs);
      for (const existing of [...next]) {
        if (!valid.has(existing)) next.delete(existing);
      }
      for (const dir of allDirs) {
        if (!knownDirSet.has(dir)) next.add(dir);
      }
      collapsedDirs.value = next;
      knownDirSet = valid;
    }
  } catch (e: any) {
    if (seq !== refreshSeq || rootDir.value !== targetRoot) return;
    error.value = String(e?.message ?? e);
  } finally {
    if (seq === refreshSeq) {
      loading.value = false;
    }
  }
}

/** 选择目录（对话框）并设为文件树根。 */
async function openFolder(): Promise<string | null> {
  const selected = await open({ multiple: false, directory: true });
  if (typeof selected === "string") {
    rootDir.value = selected;
    localStorage.setItem("md-reader-root", selected);
    await refresh();
    return selected;
  }
  return null;
}

/** 启动时恢复上次打开的根目录。 */
async function restoreRoot(): Promise<void> {
  const saved = localStorage.getItem("md-reader-root");
  if (saved) {
    rootDir.value = saved;
    await refresh();
  }
}

/** 关闭目录：清空树与持久化记录。 */
function clearRoot(): void {
  refreshSeq += 1;
  loading.value = false;
  error.value = "";
  rootDir.value = "";
  files.value = [];
  collapsedDirs.value = new Set();
  lastCollapsedRoot = "";
  knownDirSet = new Set();
  localStorage.removeItem("md-reader-root");
}

export function useFileTree() {
  return {
    rootDir,
    files,
    tree,
    allDirPaths,
    loading,
    error,
    collapsedDirs,
    toggleDir,
    expandAllDirs,
    collapseAllDirs,
    revealFileInTree,
    refresh,
    openFolder,
    restoreRoot,
    clearRoot,
  };
}
