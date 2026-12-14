/// <reference types="node" />
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import uxRulesJson from '../../../contracts/lexicon/ux-rules.json';

const UI_DIRS = ['ui-primitives', 'living-editor', 'workspace-views', 'shared'];
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_CANVAS_ROOT = path.resolve(SRC_ROOT, '..');
const EXTRA_UI_FILES = [
  path.join(SRC_ROOT, 'App.tsx'),
  path.join(WEB_CANVAS_ROOT, 'index.html'),
];

const BANNED_JARGON_RULES = uxRulesJson.bannedJargon.map((entry) => ({
  term: entry.term,
  pattern: new RegExp(entry.source, entry.flags.replace(/g/g, '')),
}));

const EMOJI_REGEX = new RegExp(
  uxRulesJson.bannedEmoji.source,
  uxRulesJson.bannedEmoji.flags.replace(/g/g, ''),
);

function collectSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      files.push(full);
    }
  }
  return files;
}

describe('UX-1, UX-2, UX-3 static compliance audit across UI source files', () => {
  it('loads the full canonical UX lexicon without weakening rules', () => {
    expect(BANNED_JARGON_RULES.length).toBeGreaterThanOrEqual(94);
    expect(EMOJI_REGEX.test('🎙️')).toBe(true);
    expect(EMOJI_REGEX.test('Lecture Notes')).toBe(false);
  });

  it('contains zero native <select>, checkbox/range inputs, window.alert/confirm/prompt, zero emojis, and zero banned jargon in UI strings', () => {
    for (const extraFile of EXTRA_UI_FILES) {
      expect(fs.existsSync(extraFile), `Expected UI entry file to exist: ${extraFile}`).toBe(true);
    }
    const files = [
      ...UI_DIRS.flatMap((d) => collectSourceFiles(path.join(SRC_ROOT, d))),
      ...EXTRA_UI_FILES,
    ];
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(WEB_CANVAS_ROOT, file).replaceAll('\\', '/');

      expect(EMOJI_REGEX.test(content), `Emoji found in ${rel}`).toBe(false);
      expect(content, `Native <select> found in ${rel}`).not.toMatch(/<select[\s>]/);
      expect(content, `Native checkbox found in ${rel}`).not.toMatch(/type=["']checkbox["']/);
      expect(content, `Native range found in ${rel}`).not.toMatch(/type=["']range["']/);
      expect(content, `window.alert/confirm/prompt in ${rel}`).not.toMatch(
        /\bwindow\.(alert|confirm|prompt)\b/,
      );
      expect(content, `Native HTML title tooltip found in ${rel}`).not.toMatch(
        /<(?:button|span|div|a|CustomButton)\b[^>]*\btitle=/,
      );

      // Extract user-visible string literals from JSX text & UI label/aria/placeholder props
      const uiLiterals = [
        ...content.matchAll(
          /(?:aria-label|aria-valuetext|placeholder|title|label|helperText|cancelLabel|confirmLabel|description)=\s*["'`]([^"'`]+)["'`]/g,
        ),
        ...content.matchAll(/>\s*([A-Za-z][^<>{}\n]{1,120})\s*</g),
      ].map((m) => m[1] ?? '');

      for (const literal of uiLiterals) {
        expect(
          literal,
          `Em-dash found in user-facing UI string in ${rel}: "${literal}"`,
        ).not.toContain('—');
        expect(
          literal,
          `Legacy VoiceNote branding in ${rel}: "${literal}"`,
        ).not.toMatch(/\bVoiceNote\b/i);
        for (const rule of BANNED_JARGON_RULES) {
          expect(
            rule.pattern.test(literal),
            `Banned jargon "${rule.term}" (${rule.pattern}) in ${rel}: "${literal}"`,
          ).toBe(false);
        }
      }
    }

    const indexHtml = fs.readFileSync(path.join(WEB_CANVAS_ROOT, 'index.html'), 'utf8');
    expect(indexHtml).toContain(`<title>${uxRulesJson.approvedControlText.appTitle}</title>`);
    expect(indexHtml).not.toMatch(/\bVoiceNote\b/i);
  });

  it('disables .vn-wave-bar transform animation cleanly under @media (prefers-reduced-motion: reduce)', () => {
    const tokensCss = fs.readFileSync(path.join(SRC_ROOT, 'styles', 'tokens.css'), 'utf8');
    const reducedBlockMatch = tokensCss.match(
      /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{([\s\S]*)\}\s*$/,
    );
    expect(reducedBlockMatch).not.toBeNull();
    const reducedBlock = reducedBlockMatch?.[1] ?? '';
    expect(reducedBlock).toMatch(/\.vn-wave-bar[\s\S]*animation:\s*none\s*!important/);
    expect(reducedBlock).toMatch(/\.vn-wave-bar[\s\S]*transform:\s*none\s*!important/);
  });

  it('applies unified Apple pill scrollbars globally while isolating Firefox scrollbar-width fallback', () => {
    const mainTsx = fs.readFileSync(path.join(SRC_ROOT, 'main.tsx'), 'utf8');
    expect(mainTsx).toContain("import './styles/scrollbars.css';");

    const scrollbarsCss = fs.readFileSync(path.join(SRC_ROOT, 'styles', 'scrollbars.css'), 'utf8');
    expect(scrollbarsCss).toContain('--kl-scrollbar-thumb-rest:');
    expect(scrollbarsCss).toContain('[data-theme="dark"]');
    expect(scrollbarsCss).toMatch(/\*::-webkit-scrollbar-button[\s\S]*display:\s*none/);
    expect(scrollbarsCss).toMatch(/\*::-webkit-scrollbar-thumb[\s\S]*background-clip:\s*content-box/);
    expect(scrollbarsCss).toMatch(/@supports\s+not\s+selector\(::-webkit-scrollbar\)[\s\S]*scrollbar-width:\s*thin/);
    expect(scrollbarsCss).toMatch(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)[\s\S]*\.kl-scroll-smooth[\s\S]*scroll-behavior:\s*auto/);
  });
});
