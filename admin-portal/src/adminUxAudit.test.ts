// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SampleAdminDataStore } from './api/sampleDataStore';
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
  mode: 'signed_out' | 'live',
  route: AdminRoutePath = '/',
): Promise<HTMLElement> {
  return mountTestPortal({
    initialMode: mode,
    initialRoute: route,
    dataSourceOverride: mode === 'live' ? new SampleAdminDataStore() : undefined,
  });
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
      if (filePath.endsWith('.tsx')) {
        expect(content, `${rel} uses native HTML title= tooltip instead of CustomTooltip`).not.toMatch(
          /<(?:button|a|span|div|td|th|input|label|p|h[1-6]|CustomButton)\b[^>]*\stitle=/s,
        );
      }
    }

    const tokensCss = fs.readFileSync(path.join(SRC_ROOT, 'styles/tokens.css'), 'utf8');
    expect(tokensCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(tokensCss).toContain('@media (prefers-reduced-transparency: reduce)');
    expect(tokensCss).toContain('@media (prefers-contrast: more)');
    expect(tokensCss).toContain('::-webkit-scrollbar');
    expect(tokensCss).toContain('::-webkit-scrollbar-track');
    expect(tokensCss).toContain('::-webkit-scrollbar-thumb');
    expect(tokensCss).toContain('::-webkit-scrollbar-thumb:hover');
    expect(tokensCss).toContain('scrollbar-width: thin');
    expect(tokensCss).toContain('scrollbar-color:');

    const headersPath = path.resolve(SRC_ROOT, '../public/_headers');
    expect(fs.existsSync(headersPath), 'admin-portal/public/_headers must exist').toBe(true);
    const headersText = fs.readFileSync(headersPath, 'utf8');
    expect(headersText).toContain('X-Frame-Options: DENY');
    expect(headersText).toContain('X-Content-Type-Options: nosniff');
    expect(headersText).toContain('Strict-Transport-Security: max-age=31536000; includeSubDomains');
    expect(headersText).toContain('Referrer-Policy: no-referrer');
    expect(headersText).toContain("Content-Security-Policy: default-src 'self'");
    expect(headersText).toContain("frame-ancestors 'none'");
    expect(headersText).toContain("script-src 'self'");
  });

  it('Login screen and every authenticated page render zero banned jargon, zero emojis, and zero native HTML title= attributes', async () => {
    const loginEl = await mountApp('signed_out');
    assertNoBannedCopy(loginEl.textContent ?? '', 'LoginPage');
    expect(loginEl.textContent).not.toMatch(/Preview with Sample Data|Preview Mode/i);
    expect(loginEl.querySelectorAll('[title]').length, 'LoginPage native title=').toBe(0);
    unmountApp();

    const routes: AdminRoutePath[] = ['/', '/usage', '/models', '/users', '/content', '/system'];
    for (const route of routes) {
      const el = await mountApp('live', route);
      expect(el.textContent).not.toContain('Preview Mode');
      assertNoBannedCopy(el.textContent ?? '', `Route ${route}`);
      expect(el.querySelectorAll('[title]').length, `Route ${route} native title=`).toBe(0);

      // Audit visible InfoTooltip popovers on each route too
      const infoButtons = Array.from(
        el.querySelectorAll<HTMLButtonElement>('button[aria-label^="About "]'),
      );
      for (const infoBtn of infoButtons.slice(0, 4)) {
        await act(async () => {
          infoBtn.click();
        });
        await flushMicrotasks();
        const tooltipEl = document.body.querySelector('[role="tooltip"]');
        if (tooltipEl) {
          assertNoBannedCopy(tooltipEl.textContent ?? '', `Route ${route} tooltip "${infoBtn.getAttribute('aria-label')}"`);
        }
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
      }

      // Also click through segmented tabs on /usage, /models, /content, and /system so hidden tabs are audited too
      if (route === '/usage' || route === '/models' || route === '/content' || route === '/system') {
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
          expect(
            el.querySelectorAll('[title]').length,
            `Route ${route} tab "${radio.textContent?.trim()}" native title=`,
          ).toBe(0);

          if (route === '/usage' && /By User/i.test(radio.textContent ?? '')) {
            const inspectBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
              (b) => /^Inspect$/i.test(b.textContent?.trim() ?? ''),
            );
            if (inspectBtn) {
              await act(async () => {
                inspectBtn.click();
              });
              await flushMicrotasks();
              assertNoBannedCopy(document.body.textContent ?? '', 'Usage User Inspector Drawer');
              await act(async () => {
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              });
              await flushMicrotasks();
            }
          }

          if (route === '/usage' && /Server Cache/i.test(radio.textContent ?? '')) {
            const purgeAllBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
              (b) => /Purge All Cache/i.test(b.textContent ?? ''),
            );
            if (purgeAllBtn && !purgeAllBtn.disabled) {
              await act(async () => {
                purgeAllBtn.click();
              });
              await flushMicrotasks();
              assertNoBannedCopy(document.body.textContent ?? '', 'Purge All Cache Dialog');
              await act(async () => {
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              });
              await flushMicrotasks();
            }
          }

          if (route === '/system' && /Key Pool/i.test(radio.textContent ?? '')) {
            const addBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
              /Add Keys/i.test(b.textContent ?? ''),
            );
            if (addBtn) {
              await act(async () => {
                addBtn.click();
              });
              await flushMicrotasks();
              assertNoBannedCopy(document.body.textContent ?? '', 'Add Gemini Keys modal');
              await act(async () => {
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              });
              await flushMicrotasks();
            }
          }
        }
      }

      unmountApp();
    }
  });
});
