// Base CSS for exported HTML / PDF. All visual properties read from the
// --pdf-* CSS variables injected by usePdfStyle (pdfStyleToCss). Defaults in the
// var() fallbacks reproduce the original GitHub-like look when no style is set.
export const EXPORT_BASE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
body {
  font-family: var(--pdf-body-font, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif);
  color: var(--pdf-fg, #24292f);
  background: var(--pdf-bg, #fff);
  margin: 0;
  padding: 0;
  line-height: var(--pdf-line-height, 1.75);
  font-size: var(--pdf-body-size, 16px);
}
/* Screen preview padding (does not affect print/PDF, which uses @page margins). */
@media screen { body { padding: 48px 40px 64px; } }
.markdown-body { max-width: 100%; margin: 0 auto; }
h1, h2, h3, h4, h5, h6 {
  font-family: var(--pdf-heading-font, inherit);
  color: var(--pdf-heading-fg, inherit);
  font-weight: 600; line-height: 1.3;
  margin: calc(var(--pdf-block-gap, 1em) * 1.5) 0 calc(var(--pdf-block-gap, 1em) * 0.6);
}
h1 { font-size: var(--pdf-h1, 2em); border-bottom: 1px solid var(--pdf-border, #d0d7de); padding-bottom: 0.3em; }
h2 { font-size: var(--pdf-h2, 1.5em); border-bottom: 1px solid var(--pdf-border, #d0d7de); padding-bottom: 0.3em; }
h3 { font-size: var(--pdf-h3, 1.25em); } h4 { font-size: 1em; }
p, ul, ol, blockquote, pre { margin: 0 0 var(--pdf-block-gap, 1em); }
ul, ol { padding-left: 1.8em; }
a { color: var(--pdf-link, #0969da); text-decoration: none; }
img { max-width: 100%; height: auto; }
blockquote {
  padding: 0 1em; color: var(--pdf-quote-fg, #57606a);
  border-left: 4px solid var(--pdf-quote-border, #d0d7de); margin: var(--pdf-block-gap, 1em) 0;
}
code {
  background: var(--pdf-code-bg, #f6f8fa);
  color: var(--pdf-code-fg, inherit);
  padding: 0.2em 0.4em; border-radius: 4px; font-size: 0.9em;
  font-family: var(--pdf-code-font, ui-monospace, SFMono-Regular, Consolas, monospace);
}
pre { background: var(--pdf-code-bg, #f6f8fa); padding: 14px 16px; border-radius: 6px; overflow: auto; }
pre code { background: transparent; padding: 0; color: inherit; }
.front-matter { margin: 0 0 calc(var(--pdf-block-gap, 1em) * 1.25); padding: 12px 14px; border: 1px solid var(--pdf-border, #d0d7de); border-radius: 8px; background: var(--pdf-code-bg, #f6f8fa); }
.front-matter-title { margin-bottom: 8px; color: var(--pdf-quote-fg, #57606a); font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; }
.front-matter table { margin: 0; width: 100%; display: table; }
.front-matter th { width: 1%; white-space: nowrap; color: var(--pdf-quote-fg, #57606a); vertical-align: top; }
.front-matter td ul { margin: 0; padding-left: 1.3em; }
.front-matter pre { margin: 0; padding: 8px 10px; }
.front-matter-error { color: #c00; }
.table-wrap { overflow-x: auto; margin: 0 0 var(--pdf-block-gap, 1em); }
table { border-collapse: collapse; width: 100%; display: table; }
th, td { border: 1px solid var(--pdf-border, #d0d7de); padding: 6px 12px; }
thead th, .front-matter th { background: var(--pdf-table-head-bg, #f6f8fa); }
tr:nth-child(2n) td { background: var(--pdf-table-even-bg, #f6f8fa); }
hr { border: 0; border-top: 1px solid var(--pdf-border, #d0d7de); margin: calc(var(--pdf-block-gap, 1em) * 2) 0; }
.task-list-item { list-style: none; margin-left: -1.4em; }
.task-list-item input[type="checkbox"] { margin-right: 6px; }
.footnotes { margin-top: calc(var(--pdf-block-gap, 1em) * 2); padding-top: 1em; border-top: 1px solid var(--pdf-border, #d0d7de); font-size: 0.9em; color: var(--pdf-quote-fg, #57606a); }
.mermaid-block { margin: 1em 0; text-align: center; background: var(--pdf-code-bg, #f6f8fa); padding: 14px; border-radius: 6px; overflow-x: auto; }
.mermaid-block svg { max-width: 100%; height: auto; }
.math-block { margin: 1em 0; text-align: center; overflow-x: auto; }
mark { background: #fff1a8; color: inherit; padding: 0.05em 0.25em; border-radius: 3px; }
sup, sub { font-size: 0.78em; line-height: 0; }
details { margin: 0.8em 0 1em; padding: 8px 12px; border: 1px solid var(--pdf-border, #d0d7de); border-radius: 6px; background: var(--pdf-code-bg, #f6f8fa); }
details > summary { font-weight: 600; }
.md-callout { margin: 0.9em 0 1em; padding: 10px 14px; border: 1px solid var(--pdf-border, #d0d7de); border-left-width: 4px; border-radius: 6px; background: var(--pdf-code-bg, #f6f8fa); }
.md-callout-title { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 0.94em; margin-bottom: 6px; }
.md-callout-body > :first-child { margin-top: 0; }
.md-callout-body > :last-child { margin-bottom: 0; }
.md-callout-note { border-left-color: #0969da; background: rgba(9, 105, 218, 0.06); }
.md-callout-note .md-callout-title { color: #0969da; }
.md-callout-tip { border-left-color: #1a7f37; background: rgba(26, 127, 55, 0.06); }
.md-callout-tip .md-callout-title { color: #1a7f37; }
.md-callout-important { border-left-color: #8250df; background: rgba(130, 80, 223, 0.06); }
.md-callout-important .md-callout-title { color: #8250df; }
.md-callout-warning { border-left-color: #bf8700; background: rgba(191, 135, 0, 0.08); }
.md-callout-warning .md-callout-title { color: #9a6700; }
.md-callout-caution { border-left-color: #cf222e; background: rgba(207, 34, 46, 0.06); }
.md-callout-caution .md-callout-title { color: #cf222e; }
.header-anchor { display: none !important; }
.find-highlight { background: transparent !important; color: inherit !important; }
@media print { body { padding: 0; } .markdown-body { max-width: none; } }
`;
