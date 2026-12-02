<!--
  内置图片灯箱查看器：
  - 支持以鼠标位置为中心的滚轮平滑缩放（10%–800%）与左键拖拽平移
  - 支持双击在「适应窗口」与「100% 原始尺寸（若已为原尺寸则 200%）」间切换
  - 支持 ←/→ 切换当前文档内上一张/下一张图片，显示图注、分辨率与序号
  - 支持本地图片一键调用系统默认看图器打开
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

export interface LightboxImageItem {
  src: string;
  rawSrc: string;
  alt: string;
  localPath: string;
}

const props = defineProps<{
  visible: boolean;
  items: LightboxImageItem[];
  index: number;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "update:index", index: number): void;
  (e: "open-external", localPath: string): void;
}>();

const { t } = useI18n();

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const STAGE_PADDING = 56;

const stageRef = ref<HTMLElement | null>(null);
const scale = ref(1);
const fitScale = ref(1);
const isFitMode = ref(true);
const panX = ref(0);
const panY = ref(0);
const naturalWidth = ref(0);
const naturalHeight = ref(0);
const loaded = ref(false);
const loadError = ref(false);
const dragging = ref(false);

let dragPointerId: number | null = null;
let dragStartX = 0;
let dragStartY = 0;
let dragOriginPanX = 0;
let dragOriginPanY = 0;
let pointerMoved = false;

const safeIndex = computed(() => {
  if (!props.items.length) return 0;
  return Math.max(0, Math.min(props.index, props.items.length - 1));
});

const currentItem = computed<LightboxImageItem | null>(
  () => props.items[safeIndex.value] ?? null
);

const hasMultiple = computed(() => props.items.length > 1);
const hasPrev = computed(() => safeIndex.value > 0);
const hasNext = computed(() => safeIndex.value < props.items.length - 1);

const displayTitle = computed(() => {
  const item = currentItem.value;
  if (!item) return "";
  if (item.alt.trim()) return item.alt.trim();
  const clean = item.rawSrc.split(/[?#]/)[0].replace(/\\/g, "/");
  const name = clean.slice(clean.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(name || item.rawSrc);
  } catch {
    return name || item.rawSrc;
  }
});

const zoomPercent = computed(() => Math.round(scale.value * 100));

const dimensionsLabel = computed(() =>
  naturalWidth.value > 0 && naturalHeight.value > 0
    ? `${naturalWidth.value} × ${naturalHeight.value}`
    : ""
);

const imageStyle = computed(() => {
  const tx = Math.abs(scale.value - 1) < 0.001 ? Math.round(panX.value) : panX.value;
  const ty = Math.abs(scale.value - 1) < 0.001 ? Math.round(panY.value) : panY.value;
  return {
    transform: `translate3d(${tx}px, ${ty}px, 0) scale(${scale.value})`,
  };
});

function clampScale(next: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, next));
}

function computeFitScale(): number {
  const stage = stageRef.value;
  if (!stage || naturalWidth.value <= 0 || naturalHeight.value <= 0) return 1;
  const availW = Math.max(120, stage.clientWidth - STAGE_PADDING * 2);
  const availH = Math.max(120, stage.clientHeight - STAGE_PADDING * 2);
  const ratio = Math.min(availW / naturalWidth.value, availH / naturalHeight.value, 1);
  return clampScale(ratio);
}

function resetToFit() {
  fitScale.value = computeFitScale();
  scale.value = fitScale.value;
  panX.value = 0;
  panY.value = 0;
  isFitMode.value = true;
}

function setActualSize(anchorClientX?: number, anchorClientY?: number) {
  zoomTo(1, anchorClientX, anchorClientY);
  isFitMode.value = Math.abs(scale.value - fitScale.value) < 0.005 && panX.value === 0 && panY.value === 0;
}

function toggleFitOrActual(anchorClientX?: number, anchorClientY?: number) {
  if (!loaded.value) return;
  const fit = computeFitScale();
  fitScale.value = fit;
  // 若原图本就小于视口（fit 接近 100%），双击在 100% 与 200% 间切换；否则在适应窗口与 100% 间切换
  if (fit >= 0.98) {
    if (scale.value < 1.5) {
      zoomTo(2, anchorClientX, anchorClientY);
      isFitMode.value = false;
    } else {
      resetToFit();
    }
    return;
  }
  if (isFitMode.value || Math.abs(scale.value - 1) > 0.04) {
    setActualSize(anchorClientX, anchorClientY);
  } else {
    resetToFit();
  }
}

/** 围绕指定视口坐标（缺省为画布中心）平滑缩放到目标倍率。 */
function zoomTo(targetScale: number, clientX?: number, clientY?: number) {
  const prev = scale.value;
  const next = clampScale(targetScale);
  if (Math.abs(next - prev) < 0.0005) return;

  const stage = stageRef.value;
  if (stage && clientX !== undefined && clientY !== undefined) {
    const rect = stage.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    const factor = next / prev;
    panX.value = cx - (cx - panX.value) * factor;
    panY.value = cy - (cy - panY.value) * factor;
  } else {
    const factor = next / prev;
    panX.value *= factor;
    panY.value *= factor;
  }
  scale.value = next;
  isFitMode.value = false;
}

function zoomStep(direction: 1 | -1) {
  const factor = direction > 0 ? 1.25 : 1 / 1.25;
  zoomTo(scale.value * factor);
}

function goPrev() {
  if (!hasPrev.value) return;
  emit("update:index", safeIndex.value - 1);
}

function goNext() {
  if (!hasNext.value) return;
  emit("update:index", safeIndex.value + 1);
}

function onImageLoad(e: Event) {
  const img = e.target as HTMLImageElement | null;
  if (!img) return;
  naturalWidth.value = img.naturalWidth;
  naturalHeight.value = img.naturalHeight;
  loaded.value = true;
  loadError.value = false;
  resetToFit();
}

function onImageError() {
  loaded.value = false;
  loadError.value = true;
  naturalWidth.value = 0;
  naturalHeight.value = 0;
}

function onWheel(e: WheelEvent) {
  e.preventDefault();
  e.stopPropagation();
  if (!loaded.value) return;
  const clampedDelta = Math.max(-180, Math.min(180, e.deltaY));
  const factor = Math.exp(-clampedDelta * 0.0018);
  zoomTo(scale.value * factor, e.clientX, e.clientY);
}

function onStagePointerDown(e: PointerEvent) {
  if (e.button !== 0 || !loaded.value) return;
  const target = e.target as HTMLElement | null;
  if (!target?.closest(".lb-image")) return;
  e.preventDefault();
  dragging.value = true;
  pointerMoved = false;
  dragPointerId = e.pointerId;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  dragOriginPanX = panX.value;
  dragOriginPanY = panY.value;
  stageRef.value?.setPointerCapture(e.pointerId);
}

function onStagePointerMove(e: PointerEvent) {
  if (!dragging.value || e.pointerId !== dragPointerId) return;
  const dx = e.clientX - dragStartX;
  const dy = e.clientY - dragStartY;
  if (Math.hypot(dx, dy) > 3) pointerMoved = true;
  panX.value = dragOriginPanX + dx;
  panY.value = dragOriginPanY + dy;
  isFitMode.value = false;
}

function endDrag(e?: PointerEvent) {
  if (!dragging.value) return;
  if (e && dragPointerId !== null && e.pointerId !== dragPointerId) return;
  if (dragPointerId !== null && stageRef.value?.hasPointerCapture(dragPointerId)) {
    stageRef.value.releasePointerCapture(dragPointerId);
  }
  dragging.value = false;
  dragPointerId = null;
}

function onStageClick(e: MouseEvent) {
  if (pointerMoved) {
    pointerMoved = false;
    return;
  }
  if (e.target === stageRef.value) {
    emit("close");
  }
}

function onImageDoubleClick(e: MouseEvent) {
  e.preventDefault();
  e.stopPropagation();
  toggleFitOrActual(e.clientX, e.clientY);
}

function onOpenExternal() {
  const path = currentItem.value?.localPath;
  if (path) emit("open-external", path);
}

function onKeydown(e: KeyboardEvent) {
  if (!props.visible) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    emit("close");
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    e.stopPropagation();
    goPrev();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    e.stopPropagation();
    goNext();
  } else if (e.key === "+" || e.key === "=") {
    e.preventDefault();
    e.stopPropagation();
    zoomStep(1);
  } else if (e.key === "-" || e.key === "_") {
    e.preventDefault();
    e.stopPropagation();
    zoomStep(-1);
  } else if (e.key === "0") {
    e.preventDefault();
    e.stopPropagation();
    resetToFit();
  } else if (e.key === "1") {
    e.preventDefault();
    e.stopPropagation();
    setActualSize();
  }
}

function onWindowResize() {
  if (!props.visible || !loaded.value) return;
  fitScale.value = computeFitScale();
  if (isFitMode.value) {
    scale.value = fitScale.value;
    panX.value = 0;
    panY.value = 0;
  }
}

watch(
  () => [props.visible, safeIndex.value, currentItem.value?.src] as const,
  ([vis]) => {
    endDrag();
    loaded.value = false;
    loadError.value = false;
    naturalWidth.value = 0;
    naturalHeight.value = 0;
    scale.value = 1;
    fitScale.value = 1;
    panX.value = 0;
    panY.value = 0;
    isFitMode.value = true;
    if (vis) {
      void nextTick(() => {
        const img = stageRef.value?.querySelector<HTMLImageElement>(".lb-image");
        if (img && img.complete && img.naturalWidth > 0) {
          naturalWidth.value = img.naturalWidth;
          naturalHeight.value = img.naturalHeight;
          loaded.value = true;
          resetToFit();
        }
      });
    }
  }
);

onMounted(() => {
  window.addEventListener("keydown", onKeydown, true);
  window.addEventListener("resize", onWindowResize);
});

onBeforeUnmount(() => {
  endDrag();
  window.removeEventListener("keydown", onKeydown, true);
  window.removeEventListener("resize", onWindowResize);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible && currentItem"
      class="lb-overlay"
      role="dialog"
      aria-modal="true"
      :aria-label="displayTitle"
      @wheel.prevent.stop="onWheel"
    >
      <header class="lb-topbar">
        <div class="lb-meta">
          <span v-if="hasMultiple" class="lb-counter">
            {{ safeIndex + 1 }} / {{ items.length }}
          </span>
          <span class="lb-title" :title="displayTitle">{{ displayTitle }}</span>
          <span v-if="dimensionsLabel" class="lb-dim">{{ dimensionsLabel }}</span>
        </div>

        <div class="lb-controls">
          <button
            type="button"
            class="lb-btn"
            :disabled="!loaded || scale <= MIN_SCALE + 0.001"
            :title="t('lightbox.zoomOut')"
            @click="zoomStep(-1)"
          >
            −
          </button>
          <button
            type="button"
            class="lb-btn lb-zoom-val"
            :disabled="!loaded"
            :title="t('lightbox.fitWindow')"
            @click="resetToFit"
          >
            {{ zoomPercent }}%
          </button>
          <button
            type="button"
            class="lb-btn"
            :disabled="!loaded || scale >= MAX_SCALE - 0.001"
            :title="t('lightbox.zoomIn')"
            @click="zoomStep(1)"
          >
            +
          </button>
          <span class="lb-sep"></span>
          <button
            type="button"
            class="lb-btn lb-btn-text"
            :class="{ active: isFitMode }"
            :disabled="!loaded"
            :title="t('lightbox.fitWindow')"
            @click="resetToFit"
          >
            Fit
          </button>
          <button
            type="button"
            class="lb-btn lb-btn-text"
            :class="{ active: loaded && Math.abs(scale - 1) < 0.01 }"
            :disabled="!loaded"
            :title="t('lightbox.actualSize')"
            @click="setActualSize()"
          >
            1:1
          </button>
          <template v-if="currentItem.localPath">
            <span class="lb-sep"></span>
            <button
              type="button"
              class="lb-btn lb-btn-text"
              :title="t('lightbox.openExternal')"
              @click="onOpenExternal"
            >
              {{ t("lightbox.openExternal") }}
            </button>
          </template>
          <span class="lb-sep"></span>
          <button
            type="button"
            class="lb-btn lb-close"
            :title="t('lightbox.close')"
            @click="emit('close')"
          >
            ×
          </button>
        </div>
      </header>

      <div
        ref="stageRef"
        class="lb-stage"
        :class="{ 'is-dragging': dragging }"
        @pointerdown="onStagePointerDown"
        @pointermove="onStagePointerMove"
        @pointerup="endDrag"
        @pointercancel="endDrag"
        @click="onStageClick"
      >
        <button
          v-if="hasMultiple"
          type="button"
          class="lb-nav lb-nav-prev"
          :disabled="!hasPrev"
          :title="t('lightbox.prev')"
          @click.stop="goPrev"
        >
          ‹
        </button>

        <img
          v-if="!loadError"
          :key="currentItem.src"
          class="lb-image"
          :class="{ 'is-loaded': loaded, 'is-dragging': dragging }"
          :src="currentItem.src"
          :alt="currentItem.alt"
          :style="imageStyle"
          draggable="false"
          @load="onImageLoad"
          @error="onImageError"
          @dblclick="onImageDoubleClick"
        />

        <div v-else class="lb-error">
          <div>{{ t("lightbox.loadFailed") }}</div>
          <div class="lb-error-path">{{ currentItem.rawSrc }}</div>
        </div>

        <button
          v-if="hasMultiple"
          type="button"
          class="lb-nav lb-nav-next"
          :disabled="!hasNext"
          :title="t('lightbox.next')"
          @click.stop="goNext"
        >
          ›
        </button>
      </div>

      <footer class="lb-footer">
        <div v-if="currentItem.alt" class="lb-caption">{{ currentItem.alt }}</div>
        <div class="lb-hint">
          {{ hasMultiple ? t("lightbox.hint") : t("lightbox.hintSingle") }}
        </div>
      </footer>
    </div>
  </Teleport>
</template>

<style scoped>
.lb-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  flex-direction: column;
  background: rgba(14, 17, 23, 0.9);
  backdrop-filter: blur(4px);
  color: #f0f3f8;
  user-select: none;
}

.lb-topbar {
  flex-shrink: 0;
  height: 46px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  background: rgba(10, 12, 16, 0.72);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  z-index: 2;
}

.lb-meta {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}

.lb-counter {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: #fff;
}

.lb-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: #f3f6fb;
}

.lb-dim {
  flex-shrink: 0;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.62);
  font-variant-numeric: tabular-nums;
}

.lb-controls {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
}

.lb-btn {
  height: 28px;
  min-width: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.08);
  color: #f0f3f8;
  font-size: 13px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.14s, border-color 0.14s, opacity 0.14s;
}

.lb-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.18);
}

.lb-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.lb-btn.active {
  background: rgba(88, 166, 255, 0.25);
  border-color: rgba(88, 166, 255, 0.6);
  color: #ffffff;
}

.lb-zoom-val {
  min-width: 54px;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}

.lb-btn-text {
  font-size: 12px;
  padding: 0 9px;
}

.lb-close {
  font-size: 18px;
  min-width: 30px;
}

.lb-close:hover:not(:disabled) {
  background: rgba(229, 83, 75, 0.72);
}

.lb-sep {
  width: 1px;
  height: 16px;
  margin: 0 4px;
  background: rgba(255, 255, 255, 0.14);
}

.lb-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.lb-stage.is-dragging {
  cursor: grabbing;
}

.lb-image {
  max-width: none;
  max-height: none;
  flex-shrink: 0;
  transform-origin: center center;
  border-radius: 3px;
  box-shadow: 0 12px 42px rgba(0, 0, 0, 0.55);
  opacity: 0;
  cursor: grab;
  transition: opacity 0.12s ease;
  will-change: transform;
}

.lb-image.is-loaded {
  opacity: 1;
}

.lb-image.is-dragging {
  cursor: grabbing;
}

.lb-error {
  padding: 20px 28px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.12);
  text-align: center;
  font-size: 14px;
  color: #f8b4b4;
}

.lb-error-path {
  margin-top: 6px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.65);
  word-break: break-all;
}

.lb-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 42px;
  height: 64px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  background: rgba(10, 12, 16, 0.55);
  color: #fff;
  font-size: 30px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 3;
  transition: background 0.14s, opacity 0.14s;
}

.lb-nav:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.2);
}

.lb-nav:disabled {
  opacity: 0.2;
  cursor: default;
}

.lb-nav-prev {
  left: 16px;
}

.lb-nav-next {
  right: 16px;
}

.lb-footer {
  flex-shrink: 0;
  padding: 8px 18px 10px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  background: rgba(10, 12, 16, 0.68);
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  z-index: 2;
}

.lb-caption {
  max-width: 82vw;
  font-size: 13px;
  color: #eef2f8;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lb-hint {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.55);
}
</style>
