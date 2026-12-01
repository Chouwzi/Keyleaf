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

export function renderKatexSafe(tex: string, displayMode: boolean): KatexRenderResult {
  const trimmed = tex.trim();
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
