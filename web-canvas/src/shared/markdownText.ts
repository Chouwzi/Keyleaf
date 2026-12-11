/** Store literal text in Markdown without introducing links or inline formatting. */
export function escapeMarkdownText(text: string): string {
  return text.replace(/[&*$=<>[\]_\x60~\\]/g, (symbol) => '&#' + symbol.charCodeAt(0) + ';');
}

export function decodeMarkdownText(text: string): string {
  return text.replace(/&#(?:36|38|42|60|61|62|91|92|93|95|96|126);/g, (entity) =>
    String.fromCharCode(Number(entity.slice(2, -1))));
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
