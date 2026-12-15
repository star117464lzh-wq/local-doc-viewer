/**
 * 侧栏拖拽调宽：pointerdown 后跟踪 pointermove 计算增量，松手时把
 * 宽度存 localStorage（记忆用户偏好）。inverse 用于右侧栏（向左拖变宽）。
 */

import { ref, Ref } from "vue";

export function useResizable(
  storageKey: string,
  initial: number,
  options: { min?: number; max?: number; inverse?: boolean } = {}
) {
  const min = options.min ?? 160;
  const max = options.max ?? 500;
  const inverse = options.inverse ?? false;
  const width: Ref<number> = ref(
    parseInt(localStorage.getItem(storageKey) || String(initial), 10)
  );

  function startResize(evt: PointerEvent) {
    evt.preventDefault();
    const startX = evt.clientX;
    const startW = width.value;
    function onMove(e: PointerEvent) {
      // inverse：右栏的把手在左边缘，鼠标向左移动（负 dx）才是变宽
      const dx = inverse ? startX - e.clientX : e.clientX - startX;
      width.value = Math.max(min, Math.min(max, startW + dx));
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      localStorage.setItem(storageKey, String(width.value));
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return { width, startResize };
}

/**
 * 面板纵向拖拽调高：与 useResizable 对称，用于左侧上下分栏（文件树 / 待办）。
 * inverse=true 表示目标面板在下侧，鼠标向上拖（负 dy）为增高。
 */
export function useVerticalResizable(
  storageKey: string,
  initial: number,
  options: { min?: number; max?: number | (() => number); inverse?: boolean } = {}
) {
  const min = options.min ?? 120;
  const inverse = options.inverse ?? false;
  const parsed = parseInt(localStorage.getItem(storageKey) || String(initial), 10);
  const height: Ref<number> = ref(Number.isFinite(parsed) ? Math.max(min, parsed) : initial);

  function resolveMax(): number {
    if (typeof options.max === "function") return options.max();
    if (typeof options.max === "number") return options.max;
    return Math.max(min, Math.floor(window.innerHeight * 0.72));
  }

  function startResize(evt: PointerEvent) {
    evt.preventDefault();
    const startY = evt.clientY;
    const startH = height.value;
    const max = resolveMax();
    function onMove(e: PointerEvent) {
      const dy = inverse ? startY - e.clientY : e.clientY - startY;
      height.value = Math.max(min, Math.min(max, startH + dy));
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      localStorage.setItem(storageKey, String(height.value));
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return { height, startResize };
}
