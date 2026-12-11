// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { App, type AppProps } from './App';
import type { AdminRoutePath } from './api/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

let container: HTMLElement | null = null;
let root: Root | null = null;

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function unmountApp(): void {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = '';
}

async function mountApp(
  mode: 'signed_out' | 'preview',
  route: AdminRoutePath = '/',
): Promise<HTMLElement> {
  unmountApp();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const props: AppProps = { initialMode: mode, initialRoute: route };
  await act(async () => {
    root!.render(createElement(App, props));
  });
  await flushMicrotasks();
  return container;
}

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
