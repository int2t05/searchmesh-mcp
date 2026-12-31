/**
 * Fetch 正文空白标准化、Markdown 转纯文本工具与共享扩展字段上限。
 */

export const MAX_HTML_EXTRA_CHARS = 32_000;

export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function markdownToPlainText(markdown: string): string {
  const cleaned = markdown
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");

  return normalizeWhitespace(cleaned);
}

export function formatFetchContent(raw: string, format: "markdown" | "text"): string {
  return format === "text" ? markdownToPlainText(raw) : normalizeWhitespace(raw);
}
