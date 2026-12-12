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

function promoteComplexInlineFractions(trimmed: string, displayMode: boolean): string {
  if (displayMode) return trimmed;
  if (!trimmed.includes('\\frac{')) return trimmed;
  const hasNestedSymbols = /\\(?:vec|overrightarrow|sqrt|sum|int|lim|prod)\b|[|^_]/.test(trimmed);
  if (!hasNestedSymbols) return trimmed;
  return trimmed.replace(/(?<!\\[dt])\\frac\{/g, '\\dfrac{');
}

export function renderKatexSafe(tex: string, displayMode: boolean): KatexRenderResult {
  const trimmed = stripBalancedMathDelimiters(tex.trim());
  if (!trimmed) {
    return {
      ok: false,
      html: `<code class="vn-math-fallback"> </code>`,
    };
  }
  const renderInput = promoteComplexInlineFractions(trimmed, displayMode);
  try {
    const html = katex.renderToString(renderInput, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
      // Keep very large TeX from blowing up layout: forbid infinite stretch and
      // cap expansion, matching the renderer's no-execution stance.
      maxSize: 10,
      maxExpand: 1000,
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
