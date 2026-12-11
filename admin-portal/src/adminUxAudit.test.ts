// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdminRoutePath } from './api/types';
import { flushMicrotasks, mountTestPortal, unmountTestPortal } from './testHelpers';

interface UxRulesFile {
  bannedJargon: Array<{ term: string; source: string; flags: string }>;
  bannedEmoji: { source: string; flags: string };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = __dirname;
const UX_RULES_PATH = path.resolve(__dirname, '../../contracts/lexicon/ux-rules.json');
const uxRules = JSON.parse(fs.readFileSync(UX_RULES_PATH, 'utf8')) as UxRulesFile;

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

async function mountApp(
  mode: 'signed_out' | 'preview',
  route: AdminRoutePath = '/',
): Promise<HTMLElement> {
  return mountTestPortal({ initialMode: mode, initialRoute: route });
}

const unmountApp = unmountTestPortal;

afterEach(() => {
  unmountApp();
});

function assertNoBannedCopy(text: string, contextLabel: string): void {
  const emojiRe = new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
  const emojiMatches = text.match(emojiRe);
  expect(emojiMatches, `${contextLabel} must contain zero emojis`).toBeNull();

  const violations: string[] = [];
  for (const rule of uxRules.bannedJargon) {
    const re = new RegExp(rule.source, rule.flags);
    if (re.test(text)) {
      violations.push(rule.term);
    }
  }
  expect(violations, `${contextLabel} contains banned jargon`).toEqual([]);
}

describe('admin-portal mechanical UX invariants', () => {
  it('source files contain zero emojis, zero native select/checkbox/range, zero browser dialogs, and include reduced-motion CSS', () => {
    const files = collectSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(10);

    const emojiRe = new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(SRC_ROOT, filePath);

      expect(content.match(emojiRe), `${rel} contains emoji`).toBeNull();
      expect(content, `${rel} uses native <select>`).not.toMatch(/<select[\s>]/);
      expect(content, `${rel} uses native checkbox`).not.toMatch(/type=["']checkbox["']/);
      expect(content, `${rel} uses native range`).not.toMatch(/type=["']range["']/);
      expect(content, `${rel} uses window.alert/confirm/prompt`).not.toMatch(
        /\bwindow\.(alert|confirm|prompt)\s*\(/,
      );
    }

    const tokensCss = fs.readFileSync(path.join(SRC_ROOT, 'styles/tokens.css'), 'utf8');
    expect(tokensCss).toContain('@media (prefers-reduced-motion: reduce)');

    const headersPath = path.resolve(SRC_ROOT, '../public/_headers');
    expect(fs.existsSync(headersPath), 'admin-portal/public/_headers must exist').toBe(true);
    const headersText = fs.readFileSync(headersPath, 'utf8');
    expect(headersText).toContain('X-Frame-Options: DENY');
    expect(headersText).toContain('X-Content-Type-Options: nosniff');
    expect(headersText).toContain('Referrer-Policy: no-referrer');
    expect(headersText).toContain("Content-Security-Policy: default-src 'self'");
    expect(headersText).toContain("frame-ancestors 'none'");
    expect(headersText).toContain("script-src 'self'");
  });

  it('Login screen and every authenticated page render zero banned jargon and zero emojis', async () => {
    const loginEl = await mountApp('signed_out');
    assertNoBannedCopy(loginEl.textContent ?? '', 'LoginPage');
    unmountApp();

    const routes: AdminRoutePath[] = ['/', '/models', '/users', '/content', '/system'];
    for (const route of routes) {
      const el = await mountApp('preview', route);
      assertNoBannedCopy(el.textContent ?? '', `Route ${route}`);

      // Also click through segmented tabs on /content and /system so hidden tabs are audited too
      if (route === '/content' || route === '/system') {
        const radios = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
        for (const radio of radios) {
          await act(async () => {
            radio.click();
          });
          await flushMicrotasks();
          assertNoBannedCopy(
            el.textContent ?? '',
            `Route ${route} tab "${radio.textContent?.trim()}"`,
          );
        }
      }

      unmountApp();
    }
  });
});
