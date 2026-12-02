import katex from 'katex';

export interface KatexRenderResult {
  ok: boolean;
  html: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function countTrailingBackslashes(text: string): number {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    count += 1;
  }
  return count;
}

function stripBalancedMathDelimiters(trimmed: string): string {
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
    return trimmed.slice(2, -2).trim();
  }
  if (
    trimmed.startsWith('$') &&
    !trimmed.startsWith('$$') &&
    trimmed.endsWith('$') &&
    !trimmed.endsWith('$$') &&
    countTrailingBackslashes(trimmed.slice(0, -1)) % 2 === 0 &&
    trimmed.length > 2
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function renderKatexSafe(tex: string, displayMode: boolean): KatexRenderResult {
  const trimmed = stripBalancedMathDelimiters(tex.trim());
  if (!trimmed) {
    return {
      ok: false,
      html: `<code class="vn-math-fallback"> </code>`,
    };
  }
  try {
    const html = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: true,
      strict: false,
      output: 'htmlAndMathml',
    });
    return { ok: true, html };
  } catch {
    return {
      ok: false,
      html: `<code class="vn-math-fallback">${escapeHtml(tex)}</code>`,
    };
  }
}
