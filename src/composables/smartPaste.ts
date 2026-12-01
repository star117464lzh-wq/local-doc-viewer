/**
 * 智能粘贴辅助（纯前端、零外部依赖）：
 * 1. Excel / WPS / 网页 HTML 表格或 TSV 制表符文本 → 标准 GFM Markdown 表格；
 * 2. 选中单行文字后粘贴网址、本机文件路径或本文锚点 → 自动生成 [选中文字](目标)。
 */

import {
  computeRelativeLinkPath,
  formatMarkdownLinkUrl,
} from "./useLinkRewriter";

/** 将单元格文本清洗为 Markdown 表格安全字符串（换行转 <br>，管道符转义）。 */
function sanitizeTableCell(raw: string): string {
  const normalized = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("<br>")
    .replace(/^(?:<br>)+|(?:<br>)+$/g, "")
    .trim();
  // 转义未转义的 "|"，避免拆列
  return normalized.replace(/(^|[^\\])\|/g, "$1\\|");
}

/** 将二维单元格数组序列化为标准 GFM 表格（单行表自动补一条空数据行保证合法渲染）。 */
export function rowsToMarkdownTable(rows: string[][]): string {
  const colCount = Math.max(0, ...rows.map((r) => r.length));
  if (colCount < 2 || rows.length === 0) return "";
  const padRow = (row: string[]) => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i++) {
      cells.push(sanitizeTableCell(row[i] ?? ""));
    }
    return `| ${cells.join(" | ")} |`;
  };
  const header = padRow(rows[0]);
  const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
  const bodyRows = rows.length >= 2 ? rows.slice(1) : [Array(colCount).fill("")];
  return [header, sep, ...bodyRows.map(padRow)].join("\n");
}

/** 从 DOM 单元格提取文本并保留 <br> 与块级换行。 */
function extractCellText(cell: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === "BR") {
      parts.push("\n");
      return;
    }
    if (tag === "STYLE" || tag === "SCRIPT") return;
    const isBlock = tag === "P" || tag === "DIV" || tag === "LI";
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) {
      parts.push("\n");
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) {
      parts.push("\n");
    }
  };
  walk(cell);
  return parts.join("").replace(/\u00a0/g, " ").trim();
}

/**
 * 解析剪贴板中的 HTML 表格（Excel / WPS / Word / 网页选表）。
 * 若表格之外还混有正文文字，则放弃转换以免误丢段落内容。
 */
export function parseHtmlTableToRows(html: string): string[][] | null {
  if (
    !html ||
    !/<table\b/i.test(html) ||
    typeof window === "undefined" ||
    typeof window.DOMParser !== "function"
  ) {
    return null;
  }
  const doc = new window.DOMParser().parseFromString(html, "text/html");
  const tables = doc.body?.querySelectorAll("table");
  if (!tables || tables.length !== 1) return null;
  const table = tables[0];

  // 校验表格外没有实质正文（忽略 <style>/<script>/<meta>/<title>）
  const bodyClone = doc.body.cloneNode(true) as HTMLElement;
  bodyClone
    .querySelectorAll("table, style, script, meta, link, title")
    .forEach((el) => el.remove());
  if ((bodyClone.textContent ?? "").replace(/\s+/g, "").length > 0) {
    return null;
  }

  const trs = Array.from(table.querySelectorAll("tr"));
  const rows: string[][] = [];
  for (const tr of trs) {
    // 跳过嵌套表格内部的 tr（若存在）
    if (tr.closest("table") !== table) continue;
    const cells = Array.from(tr.children).filter(
      (el) => el.tagName === "TD" || el.tagName === "TH"
    );
    if (cells.length === 0) continue;
    const row: string[] = [];
    for (const cell of cells) {
      const text = extractCellText(cell);
      row.push(text);
      const span = Math.min(
        20,
        Math.max(1, Number.parseInt(cell.getAttribute("colspan") || "1", 10) || 1)
      );
      for (let k = 1; k < span; k++) row.push("");
    }
    rows.push(row);
  }

  // 去掉首尾纯空行
  while (rows.length > 0 && rows[0].every((c) => !c.trim())) rows.shift();
  while (rows.length > 0 && rows[rows.length - 1].every((c) => !c.trim())) {
    rows.pop();
  }
  const maxCols = Math.max(0, ...rows.map((r) => r.length));
  if (rows.length < 1 || maxCols < 2) return null;
  return rows;
}

/**
 * 解析剪贴板中的 TSV 制表符文本（兼容 Excel 双引号包裹格内换行的写法）。
 * 通过列数一致性与首列检查过滤普通制表符缩进代码，避免误转。
 */
export function parseTsvToRows(plain: string): string[][] | null {
  if (!plain || !plain.includes("\t")) return null;
  const text = plain.replace(/\r\n?/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  // 去掉首尾空行
  while (rows.length > 0 && rows[0].every((c) => !c.trim())) rows.shift();
  while (rows.length > 0 && rows[rows.length - 1].every((c) => !c.trim())) {
    rows.pop();
  }
  if (rows.length < 2) return null;

  let minCols = Infinity;
  let maxCols = 0;
  for (const r of rows) {
    if (r.length < minCols) minCols = r.length;
    if (r.length > maxCols) maxCols = r.length;
  }
  if (minCols < 2 || maxCols < 2 || maxCols - minCols > 1) return null;

  // 若每行首列全为空，大概率是 Tab 缩进的代码或列表，不转表格
  if (rows.every((r) => !r[0].trim())) return null;

  return rows;
}

/** 从剪贴板 HTML / 纯文本提取并转换为 Markdown 表格；非表格内容返回 null。 */
export function extractSmartTableMarkdown(
  html: string,
  plain: string
): string | null {
  const htmlRows = parseHtmlTableToRows(html);
  if (htmlRows) {
    const md = rowsToMarkdownTable(htmlRows);
    return md || null;
  }
  const tsvRows = parseTsvToRows(plain);
  if (tsvRows) {
    const md = rowsToMarkdownTable(tsvRows);
    return md || null;
  }
  return null;
}

/** 剥离 Windows「复制文件地址」常带的首尾成对引号。 */
function stripWrappingQuotes(raw: string): string {
  if (
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'")))
  ) {
    return raw.slice(1, -1).trim();
  }
  return raw;
}

function isInsideDir(filePath: string, rootDir: string): boolean {
  if (!rootDir) return false;
  const f = filePath.replace(/\\/g, "/").toLowerCase();
  const r = rootDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return f === r || f.startsWith(`${r}/`);
}

/**
 * 判断剪贴板纯文本是否为可作为超链接的目标（网址 / 本文锚点 / 本机路径），
 * 并返回适合写入 Markdown `[text](url)` 的目标串；否则返回 null。
 */
export function resolveSmartPasteLinkTarget(
  pastedPlain: string,
  currentFile: string,
  rootDir = ""
): string | null {
  const trimmed = pastedPlain.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;

  // 1) 标准网络/协议链接
  if (/^(https?:\/\/|mailto:|tel:|ftp:\/\/)\S+$/i.test(trimmed)) {
    return trimmed
      .replace(/ /g, "%20")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29");
  }

  // 2) 本文锚点（#标题 或 #text=关键字）
  if (/^#\S/.test(trimmed)) {
    return formatMarkdownLinkUrl("", trimmed.slice(1));
  }

  // 3) 本机文件/目录路径（支持带引号路径、file://、盘符路径、UNC 与相对路径）
  let candidate = stripWrappingQuotes(trimmed);
  if (/^file:\/\//i.test(candidate)) {
    candidate = candidate.replace(/^file:\/\/\/?/i, "");
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      /* keep raw */
    }
    if (!/^[A-Za-z]:/.test(candidate) && !candidate.startsWith("/")) {
      candidate = "/" + candidate;
    }
  }

  const isWinAbs = /^[A-Za-z]:[\\/].+/.test(candidate);
  const isUnc = /^\\\\[^\\]+\\[^\\]+/.test(candidate);
  const isRel = /^\.\.?[\\/].+/.test(candidate);
  if (!isWinAbs && !isUnc && !isRel) return null;

  // 拆分可选的 #fragment（如 ../doc.md#标题）
  const hashIdx = candidate.indexOf("#");
  const pathPart = hashIdx >= 0 ? candidate.slice(0, hashIdx) : candidate;
  const fragPart = hashIdx >= 0 ? candidate.slice(hashIdx + 1) : "";
  if (!pathPart) return null;

  if (isRel) {
    return formatMarkdownLinkUrl(pathPart, fragPart);
  }

  const normalizedAbs = pathPart.replace(/\\/g, "/");
  let linkPath = normalizedAbs;
  if (currentFile && isWinAbs) {
    const rel = computeRelativeLinkPath(currentFile, normalizedAbs);
    const sameWorkspace =
      rootDir &&
      isInsideDir(currentFile, rootDir) &&
      isInsideDir(normalizedAbs, rootDir);
    // 同工作区内优先写相对路径；无工作区时仅在 2 级父目录以内写相对路径，避免出现 ../../../../
    if (sameWorkspace || (!rootDir && !rel.startsWith("../../../"))) {
      linkPath = rel;
    }
  }
  return formatMarkdownLinkUrl(linkPath, fragPart);
}

/**
 * 选中单行文字时粘贴链接/本地路径 → 返回 `[选中文字](目标)`；不满足条件返回 null。
 */
export function buildSmartLinkPaste(
  selectedText: string,
  pastedPlain: string,
  currentFile: string,
  rootDir = ""
): string | null {
  if (!selectedText || /[\r\n]/.test(selectedText)) return null;
  const lead = /^\s*/.exec(selectedText)?.[0] ?? "";
  const trail = /\s*$/.exec(selectedText)?.[0] ?? "";
  const core = selectedText.trim();
  if (!core) return null;
  // 已是完整 Markdown 链接或图片时不再嵌套包裹
  if (/^!?\[[^\]]*\]\([^)]+\)$/.test(core)) return null;

  const target = resolveSmartPasteLinkTarget(pastedPlain, currentFile, rootDir);
  if (!target) return null;
  const escapedLabel = core.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
  return `${lead}[${escapedLabel}](${target})${trail}`;
}
