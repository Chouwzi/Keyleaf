import { createHighlighterCoreSync } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import bash from 'shiki/langs/bash.mjs';
import c from 'shiki/langs/c.mjs';
import cpp from 'shiki/langs/cpp.mjs';
import java from 'shiki/langs/java.mjs';
import javascript from 'shiki/langs/javascript.mjs';
import json from 'shiki/langs/json.mjs';
import python from 'shiki/langs/python.mjs';
import sql from 'shiki/langs/sql.mjs';
import typescript from 'shiki/langs/typescript.mjs';
import xml from 'shiki/langs/xml.mjs';
import githubDark from 'shiki/themes/github-dark.mjs';
import githubLight from 'shiki/themes/github-light.mjs';
import type { AppTheme } from '../../bridge-client/types';

export const SUPPORTED_CODE_LANGUAGES = [
  { value: 'plaintext', label: 'Plain Text' },
  { value: 'cpp', label: 'C++' },
  { value: 'c', label: 'C' },
  { value: 'python', label: 'Python' },
  { value: 'java', label: 'Java' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'typescript', label: 'TypeScript' },
  { value: 'sql', label: 'SQL' },
  { value: 'bash', label: 'Bash' },
] as const;

const LANG_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  py: 'python',
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
};

const HIGHLIGHT_LANG_ALIASES: Record<string, string> = {
  svg: 'xml',
  xml: 'xml',
  chart: 'json',
  json: 'json',
};

const SUPPORTED_SET = new Set<string>(SUPPORTED_CODE_LANGUAGES.map((l) => l.value));

export function normalizeCodeLang(lang: string | null | undefined): string {
  const clean = (lang ?? '').trim().toLowerCase();
  if (!clean) return 'plaintext';
  const mapped = LANG_ALIASES[clean] ?? clean;
  return SUPPORTED_SET.has(mapped) ? mapped : 'plaintext';
}

function resolveHighlightLang(lang: string | null | undefined): string {
  const clean = (lang ?? '').trim().toLowerCase();
  if (!clean) return 'plaintext';
  const direct = HIGHLIGHT_LANG_ALIASES[clean];
  if (direct) return direct;
  return normalizeCodeLang(clean);
}

export function getCodeLangLabel(lang: string | null | undefined): string {
  const norm = normalizeCodeLang(lang);
  const found = SUPPORTED_CODE_LANGUAGES.find((l) => l.value === norm);
  return found ? found.label : 'Plain Text';
}

const highlighter = createHighlighterCoreSync({
  themes: [githubLight, githubDark],
  langs: [cpp, c, python, java, javascript, typescript, sql, bash, xml, json],
  engine: createJavaScriptRegexEngine(),
});

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const LIGHT_COLOR_REPLACEMENTS: Record<string, string> = {
  '#e36209': '#b45309',
};

const DARK_COLOR_REPLACEMENTS: Record<string, string> = {
  '#6a737d': '#8b949e',
};

export function highlightCodeSync(
  code: string,
  lang: string | null | undefined,
  theme: AppTheme,
): string {
  const normalized = resolveHighlightLang(lang);
  const shikiTheme = theme === 'dark' ? 'github-dark' : 'github-light';
  const colorReplacements = theme === 'dark' ? DARK_COLOR_REPLACEMENTS : LIGHT_COLOR_REPLACEMENTS;
  if (normalized === 'plaintext') {
    return `<pre class="shiki"><code>${escapeHtml(code)}</code></pre>`;
  }
  try {
    return highlighter.codeToHtml(code, {
      lang: normalized,
      theme: shikiTheme,
      colorReplacements,
    });
  } catch {
    return `<pre class="shiki"><code>${escapeHtml(code)}</code></pre>`;
  }
}
