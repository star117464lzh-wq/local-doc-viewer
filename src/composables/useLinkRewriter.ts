/**
 * 渲染后 DOM 重写（在每次渲染完成后跑，必须保持幂等——同一棵 DOM
 * 重复跑不能产生双重包裹/双重监听）：
 * 1. 本地图片 src → convertFileSrc（走 asset 协议，受 capabilities 白名单约束）；
 * 2. 页内 #锚点 → 平滑滚动到目标标题；
 * 3. 指向 .md/.markdown/.mdx/.txt 的相对链接 → 拦截点击改为 loadFile；
 * 4. 表格套一层 .table-wrap 以支持横向滚动。
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { isCodePath } from "./codeLanguages";

/** 取父目录（统一按 / 处理分隔符），无分隔符返回空串。 */
function dirname(path: string): string {
  const i = path.replace(/\\/g, "/").lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

function isAbsoluteWin(p: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(p);
}

function isAbsoluteUnix(p: string): boolean {
  return p.startsWith("/") || p.startsWith("\\\\");
}

/**
 * 统一提取路径的根前缀（盘符 C:、UNC //host/share、POSIX /）与剩余路径段。
 * 不同根之间不可计算相对路径，且 ".." 不得弹出根前缀。
 */
function splitRootAndSegments(rawPath: string): {
  rootKey: string;
  rootDisplay: string;
  segments: string[];
} {
  const norm = rawPath.replace(/\\/g, "/");
  if (norm.startsWith("//")) {
    const parts = norm.slice(2).split("/").filter(Boolean);
    if (parts.length >= 2) {
      const rootDisplay = `//${parts[0]}/${parts[1]}`;
      return {
        rootKey: rootDisplay.toLowerCase(),
        rootDisplay,
        segments: parts.slice(2),
      };
    }
    const rootDisplay = parts.length === 1 ? `//${parts[0]}` : "//";
    return {
      rootKey: rootDisplay.toLowerCase(),
      rootDisplay,
      segments: [],
    };
  }
  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(norm);
  if (driveMatch) {
    return {
      rootKey: driveMatch[1].toLowerCase(),
      rootDisplay: driveMatch[1],
      segments: (driveMatch[2] ?? "").split("/").filter(Boolean),
    };
  }
  if (norm.startsWith("/")) {
    return {
      rootKey: "/",
      rootDisplay: "/",
      segments: norm.slice(1).split("/").filter(Boolean),
    };
  }
  return {
    rootKey: "",
    rootDisplay: "",
    segments: norm.split("/").filter(Boolean),
  };
}

/** 将 file:// URL 还原为归一化本地路径（保留盘符、POSIX 单斜杠与 UNC //host/share）。 */
function stripFileUrlScheme(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw;
  const afterScheme = raw.slice(7).replace(/\\/g, "/");
  if (/^localhost\//i.test(afterScheme)) {
    const rest = afterScheme.slice(10);
    return /^[a-zA-Z]:/.test(rest) ? rest : "/" + rest;
  }
  if (afterScheme.startsWith("//")) {
    return "//" + afterScheme.replace(/^\/+/, "");
  }
  if (afterScheme.startsWith("/")) {
    const rest = afterScheme.slice(1);
    return /^[a-zA-Z]:/.test(rest) ? rest : "/" + rest;
  }
  if (/^[a-zA-Z]:/.test(afterScheme)) {
    return afterScheme;
  }
  return "//" + afterScheme;
}

/**
 * base + rel 拼绝对路径：先按 / 切分，再压掉 "." / ".." 段。
 * 保护盘符（C:）、UNC 共享根（//host/share）与 POSIX 根（/）不被 ".." 弹出。
 */
function joinPath(base: string, rel: string): string {
  const baseNorm = base.replace(/\\/g, "/").replace(/\/+$/, "");
  const relNorm = rel.replace(/\\/g, "/");
  if (isAbsoluteWin(relNorm) || relNorm.startsWith("/")) return relNorm;

  const { rootKey, rootDisplay, segments } = splitRootAndSegments(baseNorm);
  if (rootKey) {
    const stack = [...segments];
    for (const p of relNorm.split("/")) {
      if (p === "" || p === ".") continue;
      if (p === "..") {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(p);
      }
    }
    if (rootDisplay === "/") {
      return "/" + stack.join("/");
    }
    if (stack.length > 0) {
      return `${rootDisplay}/${stack.join("/")}`;
    }
    return rootDisplay.startsWith("//") ? rootDisplay : `${rootDisplay}/`;
  }

  const out: string[] = [];
  const combined = baseNorm ? `${baseNorm}/${relNorm}` : relNorm;
  for (const p of combined.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === ".." && out.length > 0 && out[out.length - 1] !== "..") {
      out.pop();
    } else {
      out.push(p);
    }
  }
  return out.join("/");
}

/** 带协议的链接（http/https/mailto/asset 等）不走本地重写。 */
function isExternal(url: string): boolean {
  return /^(https?:|data:|blob:|mailto:|tel:|asset:|tauri:)/i.test(url);
}

/** Decode URI escaping added by MarkdownIt before using a local URL as a file path. */
function resolveLocalPath(baseDir: string, urlPath: string): string {
  let raw = urlPath.trim();
  if (raw.startsWith("<") && raw.endsWith(">")) {
    raw = raw.slice(1, -1).trim();
  }
  raw = stripFileUrlScheme(raw);
  const hashIdx = raw.indexOf("#");
  if (hashIdx >= 0) raw = raw.slice(0, hashIdx);
  const qIdx = raw.indexOf("?");
  if (qIdx >= 0) raw = raw.slice(0, qIdx);

  let path = raw;
  try {
    path = decodeURIComponent(raw);
  } catch {
    // Raw HTML may contain a stray "%". Keep it unchanged instead of breaking
    // every link rewrite in the rendered document.
  }
  if (path.startsWith("\\\\")) {
    path = path.replace(/\\/g, "/");
  }
  return isAbsoluteWin(path) || isAbsoluteUnix(path)
    ? path
    : baseDir
      ? joinPath(baseDir, path)
      : path;
}

/** 将文档内相对/绝对本地图片路径解析为磁盘绝对路径（网络/data/blob 地址返回 null）。 */
export function resolveLocalAssetPath(
  currentFile: string,
  src: string
): string | null {
  const trimmed = src.trim();
  if (!trimmed || isExternal(trimmed)) return null;
  const baseDir = currentFile ? dirname(currentFile) : "";
  const abs = resolveLocalPath(baseDir, trimmed);
  if (!abs) return null;
  return isAbsoluteWin(abs) || isAbsoluteUnix(abs) ? abs : null;
}

/** 将文档内相对/绝对图片路径解析为 WebView 可加载的 URL（外部链接原样返回）。 */
export function resolveAssetSrc(currentFile: string, src: string): string {
  const trimmed = src.trim();
  if (!trimmed || isExternal(trimmed)) return trimmed;
  if (!currentFile) return trimmed;
  try {
    const abs = resolveLocalPath(dirname(currentFile), trimmed);
    return convertFileSrc(abs);
  } catch {
    return trimmed;
  }
}

export type ResolvedLocalLink =
  | { kind: "same-doc"; hash: string; textQuery: string }
  | { kind: "doc"; path: string; hash: string; textQuery: string }
  | { kind: "external-file"; path: string };

export function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseFragment(rawFrag: string): { hash: string; textQuery: string } {
  if (!rawFrag) return { hash: "", textQuery: "" };
  const textMatch = /^text=(.+)$/i.exec(rawFrag);
  if (textMatch) {
    return { hash: "", textQuery: safeDecode(textMatch[1]).trim() };
  }
  return { hash: safeDecode(rawFrag).trim(), textQuery: "" };
}

function formatCrossRootTarget(norm: string): string {
  return norm.startsWith("//") ? `file:${norm}` : norm;
}

/** 计算 targetPath 相对 fromFile 所在目录的相对路径（跨盘符/跨共享根时返回绝对路径，UNC 返回 file://host/share/...）。 */
export function computeRelativeLinkPath(
  fromFile: string,
  targetPath: string
): string {
  const targetNorm = stripFileUrlScheme(targetPath.trim()).replace(/\\/g, "/");
  if (!fromFile) return formatCrossRootTarget(targetNorm);
  const fromClean = stripFileUrlScheme(fromFile.trim());
  const fromDir = dirname(fromClean).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!fromDir) return formatCrossRootTarget(targetNorm);

  const fromParsed = splitRootAndSegments(fromDir);
  const targetParsed = splitRootAndSegments(targetNorm);
  if (
    !fromParsed.rootKey ||
    !targetParsed.rootKey ||
    fromParsed.rootKey !== targetParsed.rootKey
  ) {
    return formatCrossRootTarget(targetNorm);
  }

  const fromParts = fromParsed.segments;
  const targetParts = targetParsed.segments;
  let common = 0;
  while (
    common < fromParts.length &&
    common < targetParts.length &&
    fromParts[common].toLowerCase() === targetParts[common].toLowerCase()
  ) {
    common++;
  }
  const ups = Array(fromParts.length - common).fill("..");
  const rest = targetParts.slice(common);
  return (
    [...ups, ...rest].join("/") ||
    targetParts[targetParts.length - 1] ||
    formatCrossRootTarget(targetNorm)
  );
}

/** 对 Markdown 链接目标做轻量编码（保留中文与斜杠可读，转义空格/括号/井号避免语法截断）。 */
export function formatMarkdownLinkUrl(
  rawPath: string,
  fragment = ""
): string {
  const encodedPath = rawPath
    .replace(/\\/g, "/")
    .replace(/%/g, "%25")
    .replace(/ /g, "%20")
    .replace(/#/g, "%23")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  if (!fragment) return encodedPath;
  if (fragment.startsWith("text=")) {
    const body = encodeURIComponent(fragment.slice(5))
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29");
    return `${encodedPath}#text=${body}`;
  }
  const encodedHash = fragment
    .replace(/%/g, "%25")
    .replace(/ /g, "%20")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  return `${encodedPath}#${encodedHash}`;
}

/**
 * 解析 Markdown 本地超链接（支持四类目标）：
 * 1) #标题 / #text=指定文本 → 本文内跳转；
 * 2) 相对或绝对 .md/.markdown/.mdx/.txt/.html(.htm)（可带 #标题 或 #text=指定文本）→ 应用内打开定位；
 * 3) 其他本机文件（.xlsx/.docx/.pdf/.png 等）→ 调系统默认程序打开。
 */
export function resolveLocalLinkTarget(
  currentFile: string,
  href: string
): ResolvedLocalLink | null {
  let trimmed = href.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || /^(https?:|mailto:|tel:|javascript:|data:|blob:)/i.test(trimmed)) {
    return null;
  }

  trimmed = stripFileUrlScheme(trimmed);

  const hashIdx = trimmed.indexOf("#");
  const pathWithQuery = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawFrag = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
  const { hash, textQuery } = parseFragment(rawFrag);

  const qIdx = pathWithQuery.indexOf("?");
  const pathPart = qIdx >= 0 ? pathWithQuery.slice(0, qIdx) : pathWithQuery;

  if (!pathPart) {
    if (!hash && !textQuery) return null;
    return { kind: "same-doc", hash, textQuery };
  }

  const baseDir = currentFile ? dirname(currentFile) : "";
  let decodedPath = safeDecode(pathPart);
  if (decodedPath.startsWith("\\\\")) {
    decodedPath = decodedPath.replace(/\\/g, "/");
  }
  const abs =
    isAbsoluteWin(decodedPath) || isAbsoluteUnix(decodedPath)
      ? decodedPath
      : baseDir
        ? joinPath(baseDir, decodedPath)
        : decodedPath;

  if (/\.(md|markdown|mdx|txt|html?)$/i.test(abs) || isCodePath(abs)) {
    return { kind: "doc", path: abs, hash, textQuery };
  }
  return { kind: "external-file", path: abs };
}

/** 解析文档内链接为本地绝对路径（保留旧签名兼容外部调用）。 */
export function resolveRelativeDocLink(
  currentFile: string,
  href: string
): { path: string; hash: string } | null {
  const resolved = resolveLocalLinkTarget(currentFile, href);
  if (resolved && resolved.kind === "doc") {
    return { path: resolved.path, hash: resolved.hash };
  }
  return null;
}

export interface RewriteContext {
  /** 当前打开的 md 文件绝对路径，相对图片/链接以它的目录为基准。 */
  currentFile: string;
  rootDir: string;
}

/** 在已渲染容器内按 id、解码 id 或标题纯文本匹配目标标题元素，供页内锚点对齐与导出重写共用。 */
function findHeadingElementByHash(
  container: HTMLElement,
  rawFrag: string
): HTMLElement | null {
  if (!rawFrag) return null;
  const direct = container.querySelector<HTMLElement>(`#${CSS.escape(rawFrag)}`);
  if (direct) return direct;

  const norm = safeDecode(rawFrag).trim().toLowerCase();
  if (!norm) return null;
  const slugCandidate = norm.replace(/\s+/g, "-");
  const headings = container.querySelectorAll<HTMLElement>(
    "h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]"
  );
  for (const hEl of Array.from(headings)) {
    const hId = hEl.getAttribute("id") || "";
    if (!hId) continue;
    const decodedId = safeDecode(hId).toLowerCase();
    if (
      hId.toLowerCase() === norm ||
      decodedId === norm ||
      decodedId === slugCandidate
    ) {
      return hEl;
    }
    let headingText = "";
    hEl.childNodes.forEach((n) => {
      if (
        n.nodeType === Node.ELEMENT_NODE &&
        (n as Element).classList.contains("header-anchor")
      ) {
        return;
      }
      headingText += n.textContent ?? "";
    });
    if (headingText.trim().toLowerCase() === norm) {
      return hEl;
    }
  }
  return null;
}

/**
 * 重写入口：container 是刚渲染完的预览容器。
 * 注意幂等性依赖两点：wrapTables 有 .table-wrap 判断不重复包裹；
 * 链接监听是整体重渲染时随 DOM 销毁的（不会对同一 <a> 叠加）。
 */
export function rewriteImagesAndLinks(
  container: HTMLElement,
  ctx: RewriteContext,
  onInternalLink: (path: string, hash: string) => void
): void {
  wrapTables(container);
  const baseDir = ctx.currentFile ? dirname(ctx.currentFile) : "";

  if (ctx.currentFile) {
    // 本地图片：相对路径基于当前文档目录解析，再转 asset 协议 URL
    container.querySelectorAll<HTMLImageElement>("img[src]").forEach((img) => {
      const src = img.getAttribute("src") || "";
      if (!src || isExternal(src)) return;
      try {
        const abs = resolveLocalPath(baseDir, src);
        img.src = convertFileSrc(abs);
      } catch {
        /* skip */
      }
    });
  }

  container.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (!href || isExternal(href)) return;
    // 纯锚点：对齐重写为目标标题的真实 #id（保证导出 HTML/PDF/DOCX 原生锚点生效）并支持页内平滑滚动
    if (href.startsWith("#")) {
      const rawFrag = href.slice(1);
      if (rawFrag && !/^text=/i.test(rawFrag)) {
        const matchedHeading = findHeadingElementByHash(container, rawFrag);
        const realId = matchedHeading?.getAttribute("id");
        if (realId) {
          a.setAttribute("href", `#${realId}`);
        }
      }
      a.addEventListener(
        "click",
        (e) => {
          e.preventDefault();
          const currentHref = a.getAttribute("href") || href;
          const id = currentHref.startsWith("#") ? currentHref.slice(1) : "";
          if (!id) return;
          const target = findHeadingElementByHash(container, id);
          target?.scrollIntoView({ behavior: "smooth", block: "start" });
        },
        { once: false }
      );
      return;
    }
    if (!ctx.currentFile) return;
    // 拆出 path#hash；只拦截 markdown/纯文本，其余文件类型交给系统默认行为
    const hashIdx = href.indexOf("#");
    const pathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const hash = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";
    if (!pathPart) return;
    const abs = resolveLocalPath(baseDir, pathPart);
    if (!/\.(md|markdown|mdx|txt)$/i.test(abs)) return;
    a.addEventListener("click", (e) => {
      e.preventDefault();
      onInternalLink(abs, hash);
    });
    a.classList.add("internal-link");
  });
}

/** 表格外包 .table-wrap（宽表横向滚动），已有包裹则跳过保证幂等。 */
function wrapTables(container: HTMLElement): void {
  container.querySelectorAll("table").forEach((table) => {
    if (table.parentElement?.classList.contains("table-wrap")) return;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
}
