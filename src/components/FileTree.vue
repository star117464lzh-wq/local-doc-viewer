<!--
  文件树递归组件：数据与目录折叠状态统一由 useFileTree 持有，
  支持全局全部展开/全部收缩以及仅展开当前打开文件的祖先目录链。
-->
<script setup lang="ts">
import { useFileTree, type TreeNode } from "../composables/useFileTree";
import { getCodeBadge } from "../composables/codeLanguages";
import { samePath } from "../composables/useTabs";

defineProps<{
  nodes: TreeNode[];
  /** 当前打开文件路径，用于高亮对应树节点。 */
  currentPath: string;
  /** 递归深度（根调用不传），控制缩进。 */
  depth?: number;
  /** 筛选关键字非空时临时强制展开全部匹配目录，不改动用户折叠记忆。 */
  forceExpand?: boolean;
}>();

const emit = defineEmits<{
  (e: "open", path: string): void;
  (e: "contextmenu-node", event: MouseEvent, node: TreeNode): void;
}>();

const { collapsedDirs, toggleDir } = useFileTree();

function isCollapsed(key: string, forceExpand?: boolean): boolean {
  if (forceExpand) return false;
  return collapsedDirs.value.has(key);
}
</script>

<template>
  <ul class="tree" :class="{ root: !depth }">
    <li v-for="node in nodes" :key="node.path || node.name" class="tree-item">
      <!-- 目录行：点击切换折叠，右键弹快捷菜单，未折叠时递归渲染子级 -->
      <template v-if="node.isDir">
        <div
          class="row dir"
          :style="{ paddingLeft: (depth || 0) * 12 + 8 + 'px' }"
          @click="toggleDir(node.path)"
          @contextmenu.prevent="emit('contextmenu-node', $event, node)"
        >
          <span class="caret">
            {{ isCollapsed(node.path, forceExpand) ? "▶" : "▼" }}
          </span>
          <span class="name">{{ node.name }}</span>
        </div>
        <FileTree
          v-if="!isCollapsed(node.path, forceExpand) && node.children"
          :nodes="node.children"
          :current-path="currentPath"
          :depth="(depth || 0) + 1"
          :force-expand="forceExpand"
          @open="(p) => emit('open', p)"
          @contextmenu-node="(ev, n) => emit('contextmenu-node', ev, n)"
        />
      </template>
      <!-- 文件行：点击打开（MD/HTML/代码走标签页，图片走系统默认看图器），右键弹菜单 -->
      <template v-else>
        <div
          class="row file"
          :class="{
            active: Boolean(currentPath) && samePath(currentPath, node.path),
            'is-html': node.fileType === 'html',
            'is-code': node.fileType === 'code',
            'is-image': node.fileType === 'image',
          }"
          :style="{ paddingLeft: (depth || 0) * 12 + 22 + 'px' }"
          :title="node.path"
          @click="emit('open', node.path)"
          @contextmenu.prevent="emit('contextmenu-node', $event, node)"
        >
          <span
            v-if="node.fileType === 'html'"
            class="type-badge html"
            aria-hidden="true"
          >
            HTML
          </span>
          <span
            v-else-if="node.fileType === 'code' && getCodeBadge(node.path)"
            class="type-badge"
            :class="'code-' + getCodeBadge(node.path)!.tone"
            aria-hidden="true"
          >
            {{ getCodeBadge(node.path)!.label }}
          </span>
          <span
            v-else-if="node.fileType === 'image'"
            class="type-badge img"
            aria-hidden="true"
          >
            IMG
          </span>
          <span class="name">{{ node.name }}</span>
        </div>
      </template>
    </li>
  </ul>
</template>

<style scoped>
.tree {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: 13px;
}
.tree.root {
  padding: 4px 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px 3px 8px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--tree-row-color);
  user-select: none;
}
.row:hover {
  background: var(--tree-row-hover-bg);
}
.row.active {
  background: var(--tree-row-active-bg);
  color: var(--tree-row-active-color);
  box-shadow: var(--tree-row-active-shadow);
}
.caret {
  font-size: 10px;
  color: var(--tree-caret-color);
  width: 12px;
  display: inline-block;
}
.dir .name {
  font-weight: 500;
  color: var(--tree-dir-color);
}
.file .name {
  color: var(--tree-file-color);
}
.row.active .name {
  color: var(--tree-row-active-color);
}
.name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.type-badge {
  flex: 0 0 auto;
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 3px;
  letter-spacing: 0.3px;
  opacity: 0.85;
}
.type-badge.html {
  color: #c2410c;
  background: rgba(234, 88, 12, 0.12);
}
.type-badge.code-lua {
  color: #1d4ed8;
  background: rgba(37, 99, 235, 0.12);
}
.type-badge.code-py {
  color: #15803d;
  background: rgba(22, 163, 74, 0.12);
}
.type-badge.code-data {
  color: #7e22ce;
  background: rgba(147, 51, 234, 0.12);
}
.type-badge.code-markup {
  color: #b45309;
  background: rgba(217, 119, 6, 0.12);
}
.type-badge.img {
  color: #0f766e;
  background: rgba(13, 148, 136, 0.12);
}
</style>
