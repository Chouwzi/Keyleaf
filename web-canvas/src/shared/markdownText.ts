/** Store literal text in Markdown without introducing links or inline formatting. */
export function escapeMarkdownText(text: string): string {
  return text.replace(/[&*$=<>[\]_\x60~\\]/g, (symbol) => '&#' + symbol.charCodeAt(0) + ';');
}

export function decodeMarkdownText(text: string): string {
  return text.replace(/&#(?:36|38|42|60|61|62|91|92|93|95|96|126);/g, (entity) =>
    String.fromCharCode(Number(entity.slice(2, -1))));
}

export const EDITOR_ONLY_TAGS_RE =
  /<draw>[a-zML0-9:; ]*<\/draw>|<\/?(?:fs-(?:sm|lg|xl|xxl|\d{1,3}(?:\.\d)?pt)|fc-(?:red|orange|green|blue|purple|gray))>/g;

/**
 * Size, colour and drawing marks are editor-only styling: their tags must never
 * reach exported files, UI previews, digests or copy-to-clipboard payloads.
 */
export function stripEditorOnlyTags(source: string): string {
  return source.replace(EDITOR_ONLY_TAGS_RE, '');
}

/**
 * Strip Markdown syntax and LaTeX math delimiters for clean plain-text UI
 * previews (Outline headings, search snippets) WITHOUT corrupting literal
 * symbols like `A*` or `h*(n)`.
 */
export function stripMarkdownForPreview(raw: string): string {
  const text = stripEditorOnlyTags(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]{0,3}#{1,6}(?=[ \t]|$)/gm, '')
    .replace(
      /==(?:\[(?:amber|blue|green|rose|purple|#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\](?!\((?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)[^)\s\n]+\)))?([^=\n](?:[^=\n]|=(?!=))*)==/g,
      '$1',
    )
    .replace(/<mark>([\s\S]*?)<\/mark>/gi, '$1')
    .replace(/<u>([\s\S]*?)<\/u>/gi, '$1')
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)[^)\s\n]+)\)/g, '$1')
    .replace(/\\\(((?:[^\\\n]|\\(?![()]))+)\\\)/g, '$1')
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, math: string) => math)
    .replace(
      /(?<!\\)(?<!\$)(?<!\d)\$(?!\$|\s)((?:\\.|[^$\\\n])+?)(?<![\s(\[{])\$(?!\$|\d)/g,
      (_, math: string) => math,
    )
    .replace(/\\vec\{([^}]+)\}/g, '$1')
    .replace(/\\text\{([^}]+)\}/g, '$1')
    .replace(/\\(?:quad|qquad|le|ge|ne|approx|times|cdot)\b/g, ' ')
    .replace(/\\([a-zA-Z]+)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    // Only strip paired italic *text* / _text_, preserving standalone `A*` and `h*(n)`
    .replace(/(^|[\s([{"'])\*([^*\s](?:[^*\n]*[^*\s])?)\*(?=$|[\s.,;:!?)\]}"'])/g, '$1$2')
    .replace(/(^|[\s([{"'])_([^_\s](?:[^_\n]*[^_\s])?)_(?=$|[\s.,;:!?)\]}"'])/g, '$1$2')
    .replace(/\s+/g, ' ');
  return decodeMarkdownText(text).trim();
}

export function toSafeHttpHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const href = raw.trim();
  try {
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? href : null;
  } catch {
    return null;
  }
}
