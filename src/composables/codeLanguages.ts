/**
 * 只读代码/配置文件统一注册表与 CodeMirror 6 语法高亮扩展。
 *
 * 架构约束：
 * - 单一数据源：新增只读代码后缀时，只需在 CODE_FORMATS 与对应高亮器中登记即可。
 * - 零新增外部依赖：基于已安装的 @codemirror/language 内置 StreamLanguage 实现，
 *   自动适配亮/暗主题（含 oneDark）。
 */

import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

export type CodeLanguageId =
  | "lua"
  | "python"
  | "json"
  | "yaml"
  | "xml"
  | "ini"
  | "csv";

export type EditorLanguage = "markdown" | "html" | CodeLanguageId;

export type CodeBadgeTone = "lua" | "py" | "data" | "markup";

export interface CodeFormatSpec {
  id: CodeLanguageId;
  badge: string;
  tone: CodeBadgeTone;
  extensions: readonly string[];
}

export const CODE_FORMATS: readonly CodeFormatSpec[] = [
  { id: "lua", badge: "LUA", tone: "lua", extensions: ["lua"] },
  { id: "python", badge: "PY", tone: "py", extensions: ["py"] },
  { id: "json", badge: "JSON", tone: "data", extensions: ["json"] },
  { id: "yaml", badge: "YAML", tone: "data", extensions: ["yaml", "yml"] },
  { id: "xml", badge: "XML", tone: "markup", extensions: ["xml"] },
  { id: "ini", badge: "INI", tone: "data", extensions: ["ini"] },
  { id: "csv", badge: "CSV", tone: "data", extensions: ["csv"] },
];

export const CODE_EXTENSIONS: readonly string[] = CODE_FORMATS.flatMap(
  (f) => f.extensions
);

const EXT_TO_SPEC = new Map<string, CodeFormatSpec>();
for (const spec of CODE_FORMATS) {
  for (const ext of spec.extensions) {
    EXT_TO_SPEC.set(ext, spec);
  }
}

function extractExtensionLower(path: string): string {
  if (!path) return "";
  const slashIdx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const fileName = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === fileName.length - 1) return "";
  return fileName.slice(dotIdx + 1).toLowerCase();
}

export function getCodeFormatSpec(path: string): CodeFormatSpec | null {
  return EXT_TO_SPEC.get(extractExtensionLower(path)) ?? null;
}

export function isCodePath(path: string): boolean {
  return getCodeFormatSpec(path) !== null;
}

export function getCodeLanguage(path: string): CodeLanguageId | null {
  return getCodeFormatSpec(path)?.id ?? null;
}

export function getCodeBadge(
  path: string
): { label: string; tone: CodeBadgeTone } | null {
  const spec = getCodeFormatSpec(path);
  return spec ? { label: spec.badge, tone: spec.tone } : null;
}

// ===================== 共用扫描辅助 =====================

function consumeQuotedString(stream: StringStream, quote: string): void {
  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === quote) {
      break;
    }
  }
}

/** 尝试匹配 Lua 长方括号起始 `[=[` 并返回 `=` 数量；不匹配返回 -1 且不消费字符。 */
function matchLuaLongBracket(stream: StringStream): number {
  const m = stream.match(/^\[(=*)\[/);
  return Array.isArray(m) ? m[1].length : -1;
}

/** 消费 Lua 长注释/长字符串直至对应的 `]=]`；结束返回 true。 */
function consumeLuaLongBracket(stream: StringStream, level: number): boolean {
  const closing = "]" + "=".repeat(level) + "]";
  const rest = stream.string.slice(stream.pos);
  const idx = rest.indexOf(closing);
  if (idx >= 0) {
    stream.pos += idx + closing.length;
    return true;
  }
  stream.skipToEnd();
  return false;
}

// ===================== Lua =====================

const LUA_KEYWORDS = new Set([
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "for",
  "function",
  "goto",
  "if",
  "in",
  "local",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "until",
  "while",
]);

const LUA_ATOMS = new Set(["true", "false", "nil"]);

const LUA_BUILTINS = new Set([
  "_G",
  "_ENV",
  "_VERSION",
  "assert",
  "collectgarbage",
  "coroutine",
  "debug",
  "dofile",
  "error",
  "getmetatable",
  "io",
  "ipairs",
  "load",
  "loadfile",
  "math",
  "next",
  "os",
  "package",
  "pairs",
  "pcall",
  "print",
  "rawequal",
  "rawget",
  "rawlen",
  "rawset",
  "require",
  "select",
  "self",
  "setmetatable",
  "string",
  "table",
  "tonumber",
  "tostring",
  "type",
  "unpack",
  "utf8",
  "warn",
  "xpcall",
]);

interface LuaState {
  longKind: "comment" | "string" | null;
  longLevel: number;
  expectDef: boolean;
  afterProp: boolean;
}

const luaLanguage = StreamLanguage.define<LuaState>({
  name: "lua",
  startState: () => ({
    longKind: null,
    longLevel: 0,
    expectDef: false,
    afterProp: false,
  }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (state.longKind) {
      const kind = state.longKind;
      if (consumeLuaLongBracket(stream, state.longLevel)) {
        state.longKind = null;
        state.longLevel = 0;
      }
      return kind;
    }

    if (stream.eatSpace()) return null;

    if (stream.match(/^--/)) {
      const level = matchLuaLongBracket(stream);
      if (level >= 0) {
        if (!consumeLuaLongBracket(stream, level)) {
          state.longKind = "comment";
          state.longLevel = level;
        }
      } else {
        stream.skipToEnd();
      }
      return "comment";
    }

    const strLevel = matchLuaLongBracket(stream);
    if (strLevel >= 0) {
      state.expectDef = false;
      state.afterProp = false;
      if (!consumeLuaLongBracket(stream, strLevel)) {
        state.longKind = "string";
        state.longLevel = strLevel;
      }
      return "string";
    }

    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      state.expectDef = false;
      state.afterProp = false;
      stream.next();
      consumeQuotedString(stream, ch);
      return "string";
    }

    if (stream.match(/^::[A-Za-z_]\w*::/)) {
      state.expectDef = false;
      state.afterProp = false;
      return "meta";
    }

    if (
      stream.match(/^0[xX][0-9a-fA-F]+(\.[0-9a-fA-F]*)?([pP][+-]?\d+)?/) ||
      stream.match(/^\d+(\.\d*)?([eE][+-]?\d+)?/) ||
      stream.match(/^\.\d+([eE][+-]?\d+)?/)
    ) {
      state.expectDef = false;
      state.afterProp = false;
      return "number";
    }

    if (stream.match(/^[A-Za-z_]\w*/)) {
      const word = stream.current();
      const wasDef = state.expectDef;
      const wasProp = state.afterProp;
      state.expectDef = false;
      state.afterProp = false;

      if (LUA_KEYWORDS.has(word)) {
        if (word === "function") state.expectDef = true;
        return "keyword";
      }
      if (LUA_ATOMS.has(word)) return "atom";
      if (wasDef) return "def";
      if (wasProp) return "property";
      if (LUA_BUILTINS.has(word)) return "builtin";
      return "variable";
    }

    if (stream.match(/^(\.\.\.|\.\.|==|~=|<=|>=|<<|>>|\/\/)/)) {
      state.expectDef = false;
      state.afterProp = false;
      return "operator";
    }

    const c = stream.next()!;
    if (c === "." || c === ":") {
      state.afterProp = true;
      return "punctuation";
    }
    state.expectDef = false;
    state.afterProp = false;
    if ("+-*/%^#&|~<>=".includes(c)) return "operator";
    if ("()[]{}".includes(c)) return "bracket";
    if (",;".includes(c)) return "punctuation";
    return null;
  },
});

// ===================== Python =====================

const PY_KEYWORDS = new Set([
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "case",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "match",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

const PY_ATOMS = new Set(["True", "False", "None"]);

const PY_BUILTINS = new Set([
  "abs",
  "all",
  "any",
  "bool",
  "bytearray",
  "bytes",
  "callable",
  "chr",
  "classmethod",
  "cls",
  "dict",
  "dir",
  "divmod",
  "enumerate",
  "Exception",
  "filter",
  "float",
  "format",
  "frozenset",
  "getattr",
  "hasattr",
  "hash",
  "id",
  "input",
  "int",
  "isinstance",
  "issubclass",
  "iter",
  "KeyError",
  "len",
  "list",
  "map",
  "max",
  "min",
  "next",
  "object",
  "open",
  "ord",
  "pow",
  "print",
  "property",
  "range",
  "repr",
  "reversed",
  "round",
  "RuntimeError",
  "self",
  "set",
  "setattr",
  "slice",
  "sorted",
  "staticmethod",
  "str",
  "sum",
  "super",
  "tuple",
  "type",
  "TypeError",
  "ValueError",
  "vars",
  "zip",
]);

interface PythonState {
  tripleQuote: '"""' | "'''" | null;
  expectDef: boolean;
  afterDot: boolean;
}

function consumePyTripleString(
  stream: StringStream,
  delim: '"""' | "'''"
): boolean {
  let escaped = false;
  while (!stream.eol()) {
    if (!escaped && stream.match(delim)) return true;
    const ch = stream.next();
    escaped = !escaped && ch === "\\";
  }
  return false;
}

const pythonLanguage = StreamLanguage.define<PythonState>({
  name: "python",
  startState: () => ({
    tripleQuote: null,
    expectDef: false,
    afterDot: false,
  }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (state.tripleQuote) {
      if (consumePyTripleString(stream, state.tripleQuote)) {
        state.tripleQuote = null;
      }
      return "string";
    }

    if (stream.eatSpace()) return null;

    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }

    if (stream.sol() || stream.string.slice(0, stream.pos).trim() === "") {
      if (stream.match(/^@[A-Za-z_][\w.]*/)) {
        state.expectDef = false;
        state.afterDot = false;
        return "meta";
      }
    }

    // 字符串（含可选 r/f/b/u 前缀及三引号多行串）
    const tripleMatch = stream.match(/^([rRuUbBfF]{0,2})("""|''')/);
    if (Array.isArray(tripleMatch)) {
      state.expectDef = false;
      state.afterDot = false;
      const delim = tripleMatch[2] as '"""' | "'''";
      if (!consumePyTripleString(stream, delim)) {
        state.tripleQuote = delim;
      }
      return "string";
    }

    const singleMatch = stream.match(/^([rRuUbBfF]{0,2})(["'])/);
    if (Array.isArray(singleMatch)) {
      state.expectDef = false;
      state.afterDot = false;
      consumeQuotedString(stream, singleMatch[2]);
      return "string";
    }

    if (
      stream.match(/^0[xX][0-9a-fA-F_]+/) ||
      stream.match(/^0[bB][01_]+/) ||
      stream.match(/^0[oO][0-7_]+/) ||
      stream.match(/^\d[\d_]*(\.[\d_]*)?([eE][+-]?[\d_]+)?[jJ]?/) ||
      stream.match(/^\.\d[\d_]*([eE][+-]?[\d_]+)?[jJ]?/)
    ) {
      state.expectDef = false;
      state.afterDot = false;
      return "number";
    }

    if (stream.match(/^[A-Za-z_]\w*/)) {
      const word = stream.current();
      const wasDef = state.expectDef;
      const wasDot = state.afterDot;
      state.expectDef = false;
      state.afterDot = false;

      if (PY_KEYWORDS.has(word)) {
        if (word === "def" || word === "class") state.expectDef = true;
        return "keyword";
      }
      if (PY_ATOMS.has(word)) return "atom";
      if (wasDef) return "def";
      if (wasDot) return "property";
      if (PY_BUILTINS.has(word)) return "builtin";
      return "variable";
    }

    if (stream.match(/^(\*\*|\/\/|<<|>>|==|!=|<=|>=|:=|->|\+=|-=|\*=|\/=)/)) {
      state.expectDef = false;
      state.afterDot = false;
      return "operator";
    }

    const c = stream.next()!;
    if (c === ".") {
      state.afterDot = true;
      return "punctuation";
    }
    state.expectDef = false;
    state.afterDot = false;
    if ("+-*/%&|^~<>=".includes(c)) return "operator";
    if ("()[]{}".includes(c)) return "bracket";
    if (",:;@".includes(c)) return "punctuation";
    return null;
  },
});

// ===================== JSON =====================

interface JsonState {
  inBlockComment: boolean;
}

const jsonLanguage = StreamLanguage.define<JsonState>({
  name: "json",
  startState: () => ({ inBlockComment: false }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (state.inBlockComment) {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("*/");
      if (end >= 0) {
        stream.pos += end + 2;
        state.inBlockComment = false;
      } else {
        stream.skipToEnd();
      }
      return "comment";
    }

    if (stream.eatSpace()) return null;

    // 兼容常见 JSONC 注释
    if (stream.match(/^\/\//)) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match(/^\/\*/)) {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("*/");
      if (end >= 0) {
        stream.pos += end + 2;
      } else {
        stream.skipToEnd();
        state.inBlockComment = true;
      }
      return "comment";
    }

    if (stream.peek() === '"') {
      stream.next();
      consumeQuotedString(stream, '"');
      // 紧随可选空白后的冒号表示对象属性键
      const after = stream.string.slice(stream.pos);
      return /^\s*:/.test(after) ? "property" : "string";
    }

    if (stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)) {
      return "number";
    }

    if (stream.match(/^(?:true|false)\b/)) return "bool";
    if (stream.match(/^null\b/)) return "null";

    const c = stream.next()!;
    if ("{}[]".includes(c)) return "bracket";
    if (",:".includes(c)) return "punctuation";
    return null;
  },
});

// ===================== YAML =====================

interface YamlState {
  afterColon: boolean;
}

const yamlLanguage = StreamLanguage.define<YamlState>({
  name: "yaml",
  startState: () => ({ afterColon: false }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) {
      state.afterColon = false;
      if (stream.match(/^(?:---|\.\.\.)(?=\s|$)/)) return "meta";
    }

    if (stream.eatSpace()) return null;

    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }

    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      stream.next();
      consumeQuotedString(stream, ch);
      if (!state.afterColon && /^\s*:(\s|$)/.test(stream.string.slice(stream.pos))) {
        return "property";
      }
      return "string";
    }

    if (stream.match(/^[&*][A-Za-z0-9_-]+/) || stream.match(/^!!?[A-Za-z0-9_./-]+/)) {
      return "meta";
    }

    if (!state.afterColon) {
      // 列表项前缀 "- "
      if (stream.match(/^-(?=\s|$)/)) return "punctuation";
      // 键名（含空格外的常见键字符，以 ": " 或行尾 ":" 结束）
      if (stream.match(/^[^:#\n\r"'[\]{},]+?(?=\s*:(?:\s|$))/)) {
        return "property";
      }
    }

    if (stream.match(/^:(?=\s|$)/)) {
      state.afterColon = true;
      return "punctuation";
    }

    if (stream.match(/^(?:true|false|yes|no|on|off)\b/i)) return "bool";
    if (stream.match(/^(?:null|~)\b/i)) return "null";
    if (
      stream.match(/^0[xX][0-9a-fA-F]+(?=\s|$|[,}\]])/) ||
      stream.match(/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?=\s|$|[,}\]])/)
    ) {
      return "number";
    }

    if (stream.match(/^[|>][+-]?\d*(?=\s|$)/)) return "operator";

    const c = stream.next()!;
    if ("{}[]".includes(c)) return "bracket";
    if (",".includes(c)) return "punctuation";
    return null;
  },
});

// ===================== XML =====================

interface XmlState {
  mode: "text" | "tag" | "comment" | "cdata" | "pi";
}

const xmlLanguage = StreamLanguage.define<XmlState>({
  name: "xml",
  startState: () => ({ mode: "text" }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (state.mode === "comment") {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("-->");
      if (end >= 0) {
        stream.pos += end + 3;
        state.mode = "text";
      } else {
        stream.skipToEnd();
      }
      return "comment";
    }

    if (state.mode === "cdata") {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("]]>");
      if (end >= 0) {
        stream.pos += end + 3;
        state.mode = "text";
      } else {
        stream.skipToEnd();
      }
      return "string";
    }

    if (state.mode === "pi") {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("?>");
      if (end >= 0) {
        stream.pos += end + 2;
        state.mode = "text";
      } else {
        stream.skipToEnd();
      }
      return "meta";
    }

    if (state.mode === "tag") {
      if (stream.eatSpace()) return null;
      if (stream.match(/^\/?>/)) {
        state.mode = "text";
        return "bracket";
      }
      const ch = stream.peek();
      if (ch === '"' || ch === "'") {
        stream.next();
        consumeQuotedString(stream, ch);
        return "string";
      }
      if (ch === "=") {
        stream.next();
        return "operator";
      }
      if (stream.match(/^[A-Za-z_][\w:.-]*/)) return "attribute";
      stream.next();
      return null;
    }

    // text 模式
    if (stream.match(/^<!--/)) {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("-->");
      if (end >= 0) {
        stream.pos += end + 3;
      } else {
        stream.skipToEnd();
        state.mode = "comment";
      }
      return "comment";
    }

    if (stream.match(/^<!\[CDATA\[/)) {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("]]>");
      if (end >= 0) {
        stream.pos += end + 3;
      } else {
        stream.skipToEnd();
        state.mode = "cdata";
      }
      return "string";
    }

    if (stream.match(/^<\?/)) {
      const rest = stream.string.slice(stream.pos);
      const end = rest.indexOf("?>");
      if (end >= 0) {
        stream.pos += end + 2;
      } else {
        stream.skipToEnd();
        state.mode = "pi";
      }
      return "meta";
    }

    if (stream.match(/^<![A-Za-z]+[^>]*>/)) return "meta";

    if (stream.match(/^<\/?[A-Za-z_][\w:.-]*/)) {
      state.mode = "tag";
      return "tag";
    }

    if (stream.match(/^&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z]+);/)) return "atom";

    stream.next();
    while (!stream.eol() && stream.peek() !== "<" && stream.peek() !== "&") {
      stream.next();
    }
    return null;
  },
});

// ===================== INI =====================

interface IniState {
  afterEquals: boolean;
}

const iniLanguage = StreamLanguage.define<IniState>({
  name: "ini",
  startState: () => ({ afterEquals: false }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.sol()) state.afterEquals = false;
    if (stream.eatSpace()) return null;

    if (stream.peek() === ";" || stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }

    if (stream.sol() && stream.match(/^\[[^\]]+\]/)) {
      return "header";
    }

    if (!state.afterEquals) {
      if (stream.match(/^[^=;#\r\n]+?(?=\s*=)/)) return "property";
      if (stream.eat("=")) {
        state.afterEquals = true;
        return "operator";
      }
    }

    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      stream.next();
      consumeQuotedString(stream, ch);
      return "string";
    }
    if (stream.match(/^(?:true|false|yes|no|on|off)\b/i)) return "bool";
    if (stream.match(/^[+-]?\d+(?:\.\d+)?(?=\s|$|[;#])/)) return "number";

    stream.next();
    while (!stream.eol() && !";#\"'".includes(stream.peek()!)) {
      stream.next();
    }
    return null;
  },
});

// ===================== CSV =====================

interface CsvState {
  lineIndex: number;
  colIndex: number;
}

const csvLanguage = StreamLanguage.define<CsvState>({
  name: "csv",
  startState: () => ({ lineIndex: 0, colIndex: 0 }),
  copyState: (s) => ({ ...s }),
  blankLine(state) {
    state.lineIndex += 1;
    state.colIndex = 0;
  },
  token(stream, state) {
    if (stream.sol()) {
      state.colIndex = 0;
    }

    if (stream.eat(",")) {
      state.colIndex += 1;
      if (stream.eol()) state.lineIndex += 1;
      return "punctuation";
    }

    const isHeader = state.lineIndex === 0;

    if (stream.peek() === '"') {
      stream.next();
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '"') {
          if (stream.peek() === '"') {
            stream.next(); // RFC 4180 转义双引号 ""
          } else {
            break;
          }
        }
      }
      if (stream.eol()) state.lineIndex += 1;
      return isHeader ? "header" : "string";
    }

    let raw = "";
    while (!stream.eol() && stream.peek() !== ",") {
      raw += stream.next();
    }
    if (stream.eol()) state.lineIndex += 1;

    if (isHeader) return "header";
    const trimmed = raw.trim();
    if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?%?$/.test(trimmed)) {
      return "number";
    }
    if (/^(?:true|false)$/i.test(trimmed)) return "bool";
    return state.colIndex % 2 === 1 ? "variable-2" : null;
  },
});

const LANGUAGE_EXTENSIONS: Record<CodeLanguageId, Extension> = {
  lua: luaLanguage,
  python: pythonLanguage,
  json: jsonLanguage,
  yaml: yamlLanguage,
  xml: xmlLanguage,
  ini: iniLanguage,
  csv: csvLanguage,
};

export function getCodeLanguageExtension(lang: CodeLanguageId): Extension {
  return LANGUAGE_EXTENSIONS[lang];
}
