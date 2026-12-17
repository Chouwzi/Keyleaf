import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { LANDING_LANGUAGE_STORAGE_KEY, LANGUAGE_STORAGE_KEY } from './translations';

const LANDING_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../landing-page',
);
const LANDING_JS = fs.readFileSync(path.join(LANDING_DIR, 'landing.js'), 'utf8');

const openWindows: Window[] = [];

afterEach(async () => {
  while (openWindows.length > 0) {
    const win = openWindows.pop();
    await win?.close();
  }
});

function mountLandingPage(
  htmlFile: 'index.html' | '404.html',
  languages: readonly string[],
  stored: Record<string, string> = {},
) {
  const html = fs.readFileSync(path.join(LANDING_DIR, htmlFile), 'utf8');
  const win = new Window({ url: `https://keyleaf.app/${htmlFile === '404.html' ? 'missing' : ''}` });
  openWindows.push(win);
  Object.defineProperty(win.navigator, 'languages', { value: languages, configurable: true });
  Object.defineProperty(win.navigator, 'language', { value: languages[0] ?? '', configurable: true });
  for (const [k, v] of Object.entries(stored)) {
    win.localStorage.setItem(k, v);
  }
  win.document.write(html);
  vm.runInNewContext(LANDING_JS, { window: win, document: win.document });
  return win;
}

describe('landing-page/landing.js browser-language detection & switcher', () => {
  it('auto-detects English on index.html without polluting localStorage, then persists both keys on manual switch', () => {
    const win = mountLandingPage('index.html', ['en-US', 'en']);
    expect(win.document.documentElement.lang).toBe('en');
    expect(win.document.querySelector('h1')?.textContent).toContain('Listen fully');
    expect(win.document.querySelector('[data-lang-btn="en"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(win.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBeNull();
    expect(win.localStorage.getItem(LANDING_LANGUAGE_STORAGE_KEY)).toBeNull();

    (win.document.querySelector('[data-lang-btn="vi"]') as unknown as HTMLButtonElement).click();
    expect(win.document.documentElement.lang).toBe('vi');
    expect(win.document.querySelector('h1')?.textContent).toContain('Nghe trọn vẹn');
    expect(win.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('vi');
    expect(win.localStorage.getItem(LANDING_LANGUAGE_STORAGE_KEY)).toBe('vi');
  });

  it('auto-detects Vietnamese on index.html when browser prefers vi-VN', () => {
    const win = mountLandingPage('index.html', ['vi-VN', 'en-US']);
    expect(win.document.documentElement.lang).toBe('vi');
    expect(win.document.querySelector('h1')?.textContent).toContain('Nghe trọn vẹn');
    expect(win.document.querySelector('[data-lang-btn="vi"]')?.getAttribute('aria-pressed')).toBe('true');
  });

  it('hydrates [data-lang-switch] on 404.html, clears hidden, and applies localized 404 copy & title', () => {
    const win = mountLandingPage('404.html', ['en-GB']);
    const mountEl = win.document.querySelector('[data-lang-switch]') as unknown as HTMLElement;
    expect(mountEl).not.toBeNull();
    expect(mountEl.hidden).toBe(false);
    expect(mountEl.querySelectorAll('[data-lang-btn]').length).toBe(2);
    expect(win.document.documentElement.lang).toBe('en');
    expect(win.document.title).toBe('Keyleaf: Page not found');
    expect(win.document.querySelector('h1')?.textContent?.trim()).toBe('This page could not be found.');

    // Honors stored app language key over browser locale
    const winStored = mountLandingPage('404.html', ['en-US'], { [LANGUAGE_STORAGE_KEY]: 'vi' });
    expect(winStored.document.documentElement.lang).toBe('vi');
    expect(winStored.document.title).toBe('Keyleaf: Không tìm thấy trang');
    expect(winStored.document.querySelector('h1')?.textContent?.trim()).toBe('Không tìm thấy trang này.');
  });

  it('syncs cross-tab storage events only from localStorage with valid language codes', () => {
    const win = mountLandingPage('index.html', ['en-US']);
    expect(win.document.documentElement.lang).toBe('en');

    win.dispatchEvent(
      new win.StorageEvent('storage', {
        key: LANGUAGE_STORAGE_KEY,
        newValue: 'fr',
        storageArea: win.localStorage,
      }),
    );
    expect(win.document.documentElement.lang).toBe('en');

    win.dispatchEvent(
      new win.StorageEvent('storage', {
        key: LANGUAGE_STORAGE_KEY,
        newValue: 'vi',
        storageArea: win.sessionStorage,
      }),
    );
    expect(win.document.documentElement.lang).toBe('en');

    win.dispatchEvent(
      new win.StorageEvent('storage', {
        key: LANGUAGE_STORAGE_KEY,
        newValue: 'vi',
        storageArea: win.localStorage,
      }),
    );
    expect(win.document.documentElement.lang).toBe('vi');
  });
});
