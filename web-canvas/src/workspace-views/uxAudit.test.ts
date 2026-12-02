/// <reference types="node" />
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const UI_DIRS = ['ui-primitives', 'living-editor', 'workspace-views'];
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BANNED_JARGON_PATTERNS = [
  /\bVAD\b/i,
  /\bSilero\b/i,
  /\bFTS5\b/i,
  /\bSQLite\b/i,
  /\bWAL\b/,
  /\bOutbox\b/i,
  /\bFIFO\b/,
  /\bDrainer\b/i,
  /\bExpected Revision\b/i,
  /\bOpus\b/i,
  /\bOgg\b/i,
  /\bPCM\b/,
  /\bCodec\b/i,
  /\bBitrate\b/i,
  /\bdBFS\b/i,
  /\bWebMessage/i,
  /\bRenderProcessGone\b/i,
  /\bIdle Consolidator\b/i,
  /\bSingle Live Writer\b/i,
  /\bPrompt Hint\b/i,
  /\bGlossary Hint\b/i,
  /\bSystem Prompt\b/i,
  /\bContext Window\b/i,
  /\bProseMirror\b/i,
  /\bTipTap\b/i,
  /\bNodeView\b/i,
  /\bRaw TeX\b/i,
  /\bBase URL\b/i,
  /\bAPI Key\b/i,
  /\bBearer\b/i,
  /\bLatency\b/i,
  /\bStacktrace\b/i,
  /\bRing Buffer\b/i,
  /\bFsync\b/i,
  /\bMuxer\b/i,
  /\bCloudflare Access\b/i,
  /\bCF-Access\b/i,
  /\bDead-letter\b/i,
  /\bisClientSilenced\b/i,
  /\bWake Lock\b/i,
  /\bForeground Service\b/i,
  /\bLive Model\b/i,
  /\bConsolidator Model\b/i,
];

const EMOJI_REGEX = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|[▶↓🎙🔴✅⚠️]/u;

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
  it('contains zero native <select>, checkbox/range inputs, window.alert/confirm/prompt, zero emojis, and zero banned jargon in UI strings', () => {
    const files = UI_DIRS.flatMap((d) => collectSourceFiles(path.join(SRC_ROOT, d)));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC_ROOT, file);

      expect(EMOJI_REGEX.test(content), `Emoji found in ${rel}`).toBe(false);
      expect(content, `Native <select> found in ${rel}`).not.toMatch(/<select[\s>]/);
      expect(content, `Native checkbox found in ${rel}`).not.toMatch(/type=["']checkbox["']/);
      expect(content, `Native range found in ${rel}`).not.toMatch(/type=["']range["']/);
      expect(content, `window.alert/confirm/prompt in ${rel}`).not.toMatch(
        /\bwindow\.(alert|confirm|prompt)\b/,
      );

      // Extract user-visible string literals from JSX text & UI label/aria/placeholder props
      const uiLiterals = [
        ...content.matchAll(/(?:aria-label|aria-valuetext|placeholder|title|label|helperText|cancelLabel|confirmLabel|description)=\s*["'`]([^"'`]+)["'`]/g),
        ...content.matchAll(/>\s*([A-Za-z][^<>{}\n]{1,120})\s*</g),
      ].map((m) => m[1] ?? '');

      for (const literal of uiLiterals) {
        for (const pattern of BANNED_JARGON_PATTERNS) {
          expect(
            pattern.test(literal),
            `Banned jargon (${pattern}) in ${rel}: "${literal}"`,
          ).toBe(false);
        }
      }
    }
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
});
