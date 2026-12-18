import fs from 'node:fs';
import path from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import ts from 'typescript';
import {
  BANNED_EMOJI_REGEX,
  BANNED_JARGON_RULES,
  TABLET_VIEWPORTS,
  type TabletViewport,
} from '../fixtures/lexicon/ux-rules';

export interface UxViolation {
  file: string;
  line: number;
  rule: 'UX-1' | 'UX-2' | 'UX-3' | 'UX-4' | 'UX-8';
  token: string;
  snippet: string;
}

export interface UxStaticScanReport {
  ok: boolean;
  scannedFiles: string[];
  violations: UxViolation[];
}

export function findJargonViolations(text: string): string[] {
  const hits: string[] = [];
  for (const rule of BANNED_JARGON_RULES) {
    if (rule.pattern.test(text)) {
      hits.push(rule.term);
    }
  }
  return hits;
}

export function findEmojiMatches(text: string): string[] {
  const regex = new RegExp(BANNED_EMOJI_REGEX.source, 'gu');
  const matches = text.match(regex);
  return matches ? Array.from(new Set(matches)) : [];
}

export function assertZeroJargon(text: string, context = 'UI text'): void {
  const hits = findJargonViolations(text);
  expect(
    hits,
    `UX-1 Zero-Jargon violation in ${context}: found [${hits.join(', ')}] in "${text.slice(0, 240)}"`,
  ).toEqual([]);
}

export function assertZeroEmojis(text: string, context = 'UI text'): void {
  const hits = findEmojiMatches(text);
  expect(
    hits,
    `UX-2 Zero-Emoji violation in ${context}: found [${hits.join(', ')}] in "${text.slice(0, 240)}"`,
  ).toEqual([]);
}

export async function assertPageZeroJargon(page: Page): Promise<void> {
  const collected = await page.evaluate(() => {
    const chunks: Array<{ source: string; text: string }> = [];
    const chromeSelector = [
      'header',
      'aside',
      'nav',
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="listbox"]',
      '[role="menu"]',
      '[role="status"]',
      '[role="alert"]',
      'button',
      'label',
      '[data-callout-label]',
      '.vn-callout > div:first-child',
      '[data-code-header]',
      '.vn-code-header',
      '[data-audio-bookmark-label]',
      '[data-empty-state]',
    ].join(',');

    const seenElements = new Set<Element>();
    for (const el of document.querySelectorAll(chromeSelector)) {
      if (seenElements.has(el)) continue;
      seenElements.add(el);
      if (
        el.closest('.ProseMirror') &&
        !el.matches(
          '[data-callout-label], .vn-callout > div:first-child, [data-code-header], .vn-code-header, [data-audio-bookmark-label], button',
        )
      ) {
        continue;
      }
      const clone = el.cloneNode(true) as HTMLElement;
      for (const excluded of clone.querySelectorAll(
        '.ProseMirror [data-block-content], [data-lecture-content], [data-testid="live-transcript-text"], [aria-label="Live audio text"] > span:last-child',
      )) {
        excluded.remove();
      }
      const text = (clone.innerText || clone.textContent || '').trim();
      if (text) {
        chunks.push({ source: el.tagName.toLowerCase(), text });
      }
    }

    const mainEl = document.querySelector('main');
    if (mainEl) {
      const clone = mainEl.cloneNode(true) as HTMLElement;
      for (const excluded of clone.querySelectorAll(
        '.ProseMirror, [data-block-content], [data-lecture-content], [data-testid="live-transcript-text"], [aria-label="Live audio text"] > span:last-child',
      )) {
        excluded.remove();
      }
      const text = (clone.innerText || clone.textContent || '').trim();
      if (text) {
        chunks.push({ source: 'main', text });
      }
    }

    const attrs = ['aria-label', 'aria-valuetext', 'placeholder', 'title', 'alt'];
    for (const el of document.querySelectorAll('*')) {
      for (const attr of attrs) {
        const val = el.getAttribute(attr);
        if (val && val.trim()) {
          chunks.push({ source: `${el.tagName.toLowerCase()}[${attr}]`, text: val.trim() });
        }
      }
    }

    return chunks;
  });

  for (const item of collected) {
    assertZeroJargon(item.text, `DOM(${item.source})`);
  }
}

export async function assertPageZeroEmojis(page: Page): Promise<void> {
  const collected = await page.evaluate(() => {
    const items: Array<{ source: string; text: string }> = [];
    const bodyText = (document.body?.innerText || '').trim();
    if (bodyText) {
      items.push({ source: 'document.body', text: bodyText });
    }
    const attrs = ['aria-label', 'aria-valuetext', 'placeholder', 'title', 'alt'];
    for (const el of document.querySelectorAll('*')) {
      for (const attr of attrs) {
        const val = el.getAttribute(attr);
        if (val && val.trim()) {
          items.push({ source: `${el.tagName.toLowerCase()}[${attr}]`, text: val.trim() });
        }
      }
    }
    return items;
  });

  for (const item of collected) {
    assertZeroEmojis(item.text, `DOM(${item.source})`);
  }
}

export async function assertCustomControlsOnly(page: Page): Promise<void> {
  await expect(
    page.locator('select, input[type="range"], input[type="checkbox"]'),
    'UX-3 violation: native <select>, <input type="range">, or <input type="checkbox"> found in DOM',
  ).toHaveCount(0);

  const nativeDialogCalls = await page.evaluate(() => {
    const w = window as unknown as { __e2eNativeDialogCalls?: string[] };
    return w.__e2eNativeDialogCalls ?? [];
  });
  expect(
    nativeDialogCalls,
    'UX-3 violation: window.alert/confirm/prompt was called',
  ).toEqual([]);
}

export async function assertLightDarkContrast(
  page: Page,
  options: { toggleThemes?: boolean } = {},
): Promise<void> {
  const checkCurrentTheme = async (themeLabel: string) => {
    await page.evaluate(async () => {
      const anims = document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity);
      if (anims.length === 0) return;
      await Promise.race([
        Promise.all(anims.map((a) => a.finished.catch(() => {}))),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
    });
    const issues = await page.evaluate(() => {
      type RGBA = { r: number; g: number; b: number; a: number };

      function parseColor(raw: string): RGBA | null {
        const m = raw.match(
          /rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)/i,
        );
        if (!m) return null;
        return {
          r: Number(m[1]),
          g: Number(m[2]),
          b: Number(m[3]),
          a: m[4] !== undefined ? Number(m[4]) : 1,
        };
      }

      function blendOver(fg: RGBA, bg: RGBA): RGBA {
        const a = fg.a + bg.a * (1 - fg.a);
        if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
        return {
          r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
          g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
          b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
          a,
        };
      }

      function relativeLuminance(c: RGBA): number {
        const toLinear = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
      }

      function contrastRatio(c1: RGBA, c2: RGBA): number {
        const l1 = relativeLuminance(c1);
        const l2 = relativeLuminance(c2);
        const lighter = Math.max(l1, l2);
        const darker = Math.min(l1, l2);
        return (lighter + 0.05) / (darker + 0.05);
      }

      function resolveEffectiveBg(el: Element): RGBA {
        const chain: RGBA[] = [];
        let curr: Element | null = el;
        while (curr) {
          const bgStr = getComputedStyle(curr).backgroundColor;
          const parsed = parseColor(bgStr);
          if (parsed && parsed.a > 0) {
            chain.push(parsed);
            if (parsed.a >= 0.999) break;
          }
          curr = curr.parentElement;
        }
        let result: RGBA = { r: 255, g: 255, b: 255, a: 1 };
        for (let i = chain.length - 1; i >= 0; i--) {
          const layer = chain[i];
          if (layer) {
            result = blendOver(layer, result);
          }
        }
        return result;
      }

      function isVisible(el: Element): boolean {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      const problems: string[] = [];
      for (const el of document.querySelectorAll('*')) {
        if (!isVisible(el)) continue;
        const style = getComputedStyle(el);
        if (/gradient\(/i.test(style.backgroundImage)) {
          problems.push(`Gradient detected on <${el.tagName.toLowerCase()}>: ${style.backgroundImage}`);
        }

        if ((el as HTMLElement).hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
          continue;
        }

        const hasDirectText = Array.from(el.childNodes).some(
          (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0,
        );
        if (!hasDirectText) continue;

        const fgRaw = parseColor(style.color);
        if (!fgRaw) continue;
        const bg = resolveEffectiveBg(el);
        const fg = fgRaw.a < 1 ? blendOver(fgRaw, bg) : fgRaw;
        const ratio = contrastRatio(fg, bg);
        const fontSize = Number.parseFloat(style.fontSize) || 16;
        const fontWeight = Number.parseInt(style.fontWeight, 10) || 400;
        const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
        const minRatio = isLargeText ? 3.0 : 4.5;

        if (ratio < minRatio) {
          const snippet = (el.textContent ?? '').trim().slice(0, 60);
          problems.push(
            `Low contrast (${ratio.toFixed(2)}:1 < ${minRatio}:1) on "${snippet}" (${style.color} vs rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)}))`,
          );
        }
      }
      return problems;
    });

    expect(
      issues,
      `UX-4 contrast/flat-design issues in theme "${themeLabel}"`,
    ).toEqual([]);
  };

  const initialTheme =
    (await page.locator('html').getAttribute('data-theme')) ?? 'light';
  await checkCurrentTheme(initialTheme);

  if (options.toggleThemes) {
    const expectedNext = initialTheme === 'light' ? 'dark' : 'light';
    const toggleBtn = page
      .locator('button[aria-label*="mode" i]')
      .first();

    if (await toggleBtn.isVisible().catch(() => false)) {
      await toggleBtn.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', expectedNext);
      await checkCurrentTheme(expectedNext);
      await toggleBtn.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', initialTheme);
    } else {
      const segmentedGroup = page.locator('[role="radiogroup"], [role="tablist"]');
      const nextSeg = segmentedGroup
        .getByRole('radio', { name: new RegExp(`^${expectedNext}$`, 'i') })
        .or(segmentedGroup.getByRole('tab', { name: new RegExp(`^${expectedNext}$`, 'i') }))
        .first();
      const restoreSeg = segmentedGroup
        .getByRole('radio', { name: new RegExp(`^${initialTheme}$`, 'i') })
        .or(segmentedGroup.getByRole('tab', { name: new RegExp(`^${initialTheme}$`, 'i') }))
        .first();

      await expect(
        nextSeg,
        'UX-4 toggleThemes requested, but neither theme mode button nor Light/Dark SegmentedControl was visible',
      ).toBeVisible();
      await nextSeg.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', expectedNext);
      await checkCurrentTheme(expectedNext);
      await restoreSeg.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', initialTheme);
    }
  }
}

export async function assertViewportLayout(
  page: Page,
  viewports: readonly TabletViewport[] = TABLET_VIEWPORTS,
): Promise<void> {
  const original = page.viewportSize();
  try {
    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
      );

      const report = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth;
        const clipped: string[] = [];
        for (const el of document.querySelectorAll('button, input, [role="dialog"], [role="alertdialog"]')) {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          if (rect.left < -1 || rect.right > window.innerWidth + 1) {
            clipped.push(
              `${el.tagName.toLowerCase()}("${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40)}") [${rect.left.toFixed(1)}..${rect.right.toFixed(1)}] > ${window.innerWidth}`,
            );
          }
        }
        return {
          overflow,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          clipped,
        };
      });

      expect(
        report.overflow,
        `UX-5 horizontal overflow at ${vp.name} (${vp.width}x${vp.height}): scrollWidth=${report.scrollWidth} > innerWidth=${report.innerWidth}`,
      ).toBe(false);
      expect(
        report.clipped,
        `UX-5 clipped controls at ${vp.name} (${vp.width}x${vp.height})`,
      ).toEqual([]);
    }
  } finally {
    if (original) {
      await page.setViewportSize(original);
    }
  }
}

export async function assertTouchTargets(page: Page): Promise<void> {
  const issues = await page.evaluate(() => {
    const problems: string[] = [];
    const selector = [
      'button',
      'a[href]',
      'input',
      'textarea',
      '[role="button"]',
      '[role="switch"]',
      '[role="slider"]',
      '[role="tab"]',
      '[role="radio"]',
      '[role="option"]',
    ].join(',');

    for (const el of document.querySelectorAll(selector)) {
      if (el.tagName === 'A' && el.closest('.ProseMirror')) continue;
      if ((el as HTMLElement).hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
        continue;
      }
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;

      if (rect.width < 43.5 || rect.height < 43.5) {
        const label = (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 50);
        problems.push(
          `Touch target < 44px on "${label}": ${rect.width.toFixed(1)}x${rect.height.toFixed(1)}px`,
        );
      }

      if (el.tagName === 'BUTTON') {
        const text = (el.textContent || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        const hasSvgOrChild = el.querySelector('svg') !== null;
        if (!text && !aria && hasSvgOrChild) {
          problems.push('Icon-only button missing aria-label');
        }
      }
    }

    // Check >= 8px gap between Pause/Resume and End when both visible
    const buttons = Array.from(document.querySelectorAll('button')).filter((b) => {
      const s = getComputedStyle(b);
      return s.display !== 'none' && s.visibility !== 'hidden';
    });
    const pauseOrResume = buttons.find((b) =>
      /^(Pause|Resume)$/i.test((b.textContent || b.getAttribute('aria-label') || '').trim()),
    );
    const endBtn = buttons.find((b) =>
      /^End$/i.test((b.textContent || b.getAttribute('aria-label') || '').trim()),
    );
    if (pauseOrResume && endBtn) {
      const r1 = pauseOrResume.getBoundingClientRect();
      const r2 = endBtn.getBoundingClientRect();
      const dx = Math.max(0, Math.max(r1.left - r2.right, r2.left - r1.right));
      const dy = Math.max(0, Math.max(r1.top - r2.bottom, r2.top - r1.bottom));
      const gap = Math.max(dx, dy);
      if (gap < 8) {
        problems.push(`Pause/Resume and End buttons gap ${gap.toFixed(1)}px < 8px`);
      }
    }

    return problems;
  });

  expect(issues, 'UX-6 touch target / spacing violations').toEqual([]);
}

export async function assertModalFocusTrap(
  page: Page,
  dialogLocator: Locator,
  openerLocator?: Locator,
): Promise<void> {
  await expect(dialogLocator).toBeVisible();

  const initialInside = await dialogLocator.evaluate((dlg) =>
    dlg.contains(document.activeElement),
  );
  expect(initialInside, 'UX-6 modal initial focus must be inside dialog').toBe(true);

  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    const stillInside = await dialogLocator.evaluate((dlg) =>
      dlg.contains(document.activeElement),
    );
    expect(
      stillInside,
      `UX-6 focus escaped dialog after Tab #${i + 1}`,
    ).toBe(true);
  }

  await page.keyboard.press('Escape');
  await expect(dialogLocator).toBeHidden();

  if (openerLocator) {
    await expect(openerLocator).toBeFocused();
  }
}

export async function assertZeroScrollJump(
  page: Page,
  scrollSelector: string,
  triggerLiveMutations: () => Promise<void>,
): Promise<void> {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) throw new Error(`Scroll container "${sel}" not found`);
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll < 40) {
      throw new Error(
        `Scroll container "${sel}" is not sufficiently scrollable (maxScroll=${maxScroll})`,
      );
    }
    el.scrollTop = Math.min(200, Math.floor(maxScroll / 2));
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  }, scrollSelector);

  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );

  const beforeState = await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return { scrollTop: -1, anchors: [] as Array<{ id: string; relTop: number }> };
    const containerRect = el.getBoundingClientRect();
    const anchors: Array<{ id: string; relTop: number }> = [];
    for (const block of el.querySelectorAll<HTMLElement>('[data-block-id]')) {
      const id = block.getAttribute('data-block-id');
      if (!id) continue;
      const rect = block.getBoundingClientRect();
      if (rect.bottom > containerRect.top + 8 && rect.top < containerRect.bottom - 8) {
        anchors.push({ id, relTop: rect.top - containerRect.top });
      }
    }
    return { scrollTop: el.scrollTop, anchors };
  }, scrollSelector);

  await triggerLiveMutations();

  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

  const afterState = await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) return { scrollTop: -1, anchorMap: {} as Record<string, number> };
    const containerRect = el.getBoundingClientRect();
    const anchorMap: Record<string, number> = {};
    for (const block of el.querySelectorAll<HTMLElement>('[data-block-id]')) {
      const id = block.getAttribute('data-block-id');
      if (!id) continue;
      anchorMap[id] = block.getBoundingClientRect().top - containerRect.top;
    }
    return { scrollTop: el.scrollTop, anchorMap };
  }, scrollSelector);

  const survivingAnchor = beforeState.anchors.find(
    (a) => typeof afterState.anchorMap[a.id] === 'number',
  );
  if (survivingAnchor) {
    const afterRelTop = afterState.anchorMap[survivingAnchor.id]!;
    expect(
      Math.abs(afterRelTop - survivingAnchor.relTop),
      `UX-7 visual scroll jump detected on anchor "${survivingAnchor.id}": beforeRelTop=${survivingAnchor.relTop.toFixed(2)}, afterRelTop=${afterRelTop.toFixed(2)} (scrollTop ${beforeState.scrollTop} -> ${afterState.scrollTop})`,
    ).toBeLessThanOrEqual(1.5);
  } else {
    expect(
      Math.abs(afterState.scrollTop - beforeState.scrollTop),
      `UX-7 scroll jump detected: before=${beforeState.scrollTop}, after=${afterState.scrollTop}`,
    ).toBeLessThanOrEqual(1);
  }
}

export async function assertZeroLayoutAnimations(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const bannedProps = new Set([
      'all',
      'width',
      'height',
      'top',
      'left',
      'right',
      'bottom',
      'margin',
      'marginTop',
      'marginRight',
      'marginBottom',
      'marginLeft',
      'margin-top',
      'margin-right',
      'margin-bottom',
      'margin-left',
      'padding',
      'paddingTop',
      'paddingRight',
      'paddingBottom',
      'paddingLeft',
      'padding-top',
      'padding-right',
      'padding-bottom',
      'padding-left',
    ]);

    const hits: string[] = [];

    for (const anim of document.getAnimations()) {
      const effect = anim.effect as KeyframeEffect | null;
      if (!effect || typeof effect.getKeyframes !== 'function') continue;
      for (const kf of effect.getKeyframes()) {
        for (const prop of Object.keys(kf)) {
          if (bannedProps.has(prop)) {
            hits.push(`WAAPI/CSS animation animates layout property "${prop}"`);
          }
        }
      }
    }

    for (const el of document.querySelectorAll('*')) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const durations = style.transitionDuration
        .split(',')
        .map((d) => Number.parseFloat(d) || 0);
      const maxDur = Math.max(0, ...durations);
      if (maxDur <= 0.001) continue;

      const props = style.transitionProperty.split(',').map((p) => p.trim());
      for (const prop of props) {
        if (bannedProps.has(prop)) {
          hits.push(
            `<${el.tagName.toLowerCase()}> has transition-property "${prop}" (${style.transitionDuration})`,
          );
        }
      }
    }

    return Array.from(new Set(hits));
  });

  expect(violations, 'UX-8 layout-property animations detected').toEqual([]);
}

function walkFiles(dir: string, exts: ReadonlySet<string>): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

const UI_ATTR_NAMES = new Set([
  'aria-label',
  'aria-valuetext',
  'placeholder',
  'title',
  'alt',
  'label',
  'helperText',
  'description',
  'emptyText',
  'confirmText',
  'cancelText',
]);

const NON_UI_ATTR_NAMES = new Set([
  'className',
  'class',
  'style',
  'id',
  'htmlFor',
  'key',
  'name',
  'type',
  'role',
  'viewBox',
  'd',
  'fill',
  'stroke',
  'strokeWidth',
  'strokeLinecap',
  'strokeLinejoin',
  'data-theme',
  'data-testid',
  'href',
  'src',
]);

const UI_OBJECT_PROP_NAMES = new Set([
  'label',
  'title',
  'subtitle',
  'description',
  'helperText',
  'placeholder',
  'message',
  'error',
  'text',
  'emptyText',
  'confirmText',
  'cancelText',
  'headline',
  'heading',
  'caption',
  'summary',
  'tooltip',
  'content',
]);

const INTERNAL_WIRE_STATUS_TOKENS = new Set([
  'draft',
  'stable',
  'retracted',
  'user_locked',
  'idle',
  'recording',
  'paused',
  'completed',
]);

const INTERNAL_CALL_NAMES = new Set([
  'querySelector',
  'querySelectorAll',
  'getAttribute',
  'setAttribute',
  'hasAttribute',
  'removeAttribute',
  'addEventListener',
  'removeEventListener',
  'createElement',
  'getElementById',
  'highlightCodeSync',
  'Error',
  'TypeError',
]);

function isInsideTechnicalContext(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (
      ts.isImportDeclaration(curr) ||
      ts.isExportDeclaration(curr) ||
      ts.isImportEqualsDeclaration(curr) ||
      ts.isTypeNode(curr) ||
      ts.isCaseClause(curr) ||
      ts.isThrowStatement(curr)
    ) {
      return true;
    }

    if (ts.isJsxAttribute(curr)) {
      const attrName = curr.name.getText();
      if (NON_UI_ATTR_NAMES.has(attrName) || attrName.startsWith('data-')) {
        return true;
      }
      if (UI_ATTR_NAMES.has(attrName)) {
        return false;
      }
    }

    if (ts.isBinaryExpression(curr)) {
      const op = curr.operatorToken.kind;
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken
      ) {
        if (curr.left === node || curr.right === node) {
          return true;
        }
      }
    }

    if (ts.isCallExpression(curr)) {
      const exprText = curr.expression.getText();
      if (exprText.startsWith('console.') || INTERNAL_CALL_NAMES.has(exprText)) {
        return true;
      }
      for (const name of INTERNAL_CALL_NAMES) {
        if (exprText.endsWith(`.${name}`)) {
          return true;
        }
      }
    }

    curr = curr.parent;
  }
  return false;
}

function getStringCandidateText(
  node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression,
): string {
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)]
      .join(' ')
      .trim();
  }
  return node.text.trim();
}

function isUiStringCandidate(
  node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression,
  isTsxFile: boolean,
): boolean {
  if (isInsideTechnicalContext(node)) return false;

  const text = getStringCandidateText(node);
  if (!text) return false;
  if (
    text.startsWith('var(--') ||
    text.startsWith('env(') ||
    text.startsWith('#') ||
    /^https?:\/\//i.test(text) ||
    /^(application|audio|text)\//i.test(text)
  ) {
    return false;
  }

  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (ts.isBindingElement(curr)) {
      const propName =
        curr.propertyName && ts.isIdentifier(curr.propertyName)
          ? curr.propertyName.text
          : ts.isIdentifier(curr.name)
            ? curr.name.text
            : '';
      return UI_OBJECT_PROP_NAMES.has(propName) && !INTERNAL_WIRE_STATUS_TOKENS.has(text);
    }
    if (ts.isParameter(curr)) {
      return false;
    }
    if (ts.isJsxAttribute(curr)) {
      return UI_ATTR_NAMES.has(curr.name.getText());
    }
    if (ts.isJsxExpression(curr)) {
      // If inside a JsxAttribute like attr={...}, let loop inspect the JsxAttribute
      if (curr.parent && ts.isJsxAttribute(curr.parent)) {
        curr = curr.parent;
        continue;
      }
      return true;
    }
    if (ts.isPropertyAssignment(curr)) {
      const key = curr.name.getText().replace(/['"]/g, '');
      if (UI_OBJECT_PROP_NAMES.has(key)) {
        return true;
      }
      if (key === 'status') {
        return !INTERNAL_WIRE_STATUS_TOKENS.has(text);
      }
      return false;
    }
    if (isTsxFile && (ts.isVariableDeclaration(curr) || ts.isReturnStatement(curr))) {
      return !INTERNAL_WIRE_STATUS_TOKENS.has(text);
    }
    if (ts.isBlock(curr) || ts.isSourceFile(curr)) {
      break;
    }
    curr = curr.parent;
  }
  return false;
}

function collectExpressionStringValues(
  expr: ts.Expression,
  bindings: ReadonlyMap<string, string[]>,
  visited = new Set<string>(),
): string[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return [expr.text];
  }
  if (ts.isParenthesizedExpression(expr)) {
    return collectExpressionStringValues(expr.expression, bindings, visited);
  }
  if (ts.isConditionalExpression(expr)) {
    return [
      ...collectExpressionStringValues(expr.whenTrue, bindings, visited),
      ...collectExpressionStringValues(expr.whenFalse, bindings, visited),
    ];
  }
  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (visited.has(name)) return [];
    visited.add(name);
    return bindings.get(name) ?? [];
  }
  return [];
}

function collectStringBindings(sf: ts.SourceFile): Map<string, string[]> {
  const bindings = new Map<string, string[]>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const vals = collectExpressionStringValues(node.initializer, bindings);
      if (vals.length > 0) {
        const existing = bindings.get(node.name.text) ?? [];
        bindings.set(node.name.text, [...existing, ...vals]);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

export function scanWebSourceForUx(appRoot: string): UxStaticScanReport {
  const srcDir = path.join(appRoot, 'src');
  const files = walkFiles(srcDir, new Set(['.ts', '.tsx', '.css']));
  const scannedFiles: string[] = [];
  const violations: UxViolation[] = [];

  for (const filePath of files) {
    const rel = path.relative(appRoot, filePath).replace(/\\/g, '/');
    if (
      rel.includes('.test.') ||
      rel.includes('.spec.') ||
      rel.endsWith('.d.ts') ||
      rel === 'src/bridge-client/types.ts'
    ) {
      continue;
    }

    scannedFiles.push(rel);
    const content = fs.readFileSync(filePath, 'utf8');

    if (filePath.endsWith('.css')) {
      const lines = content.split(/\r?\n/);
      lines.forEach((lineText, idx) => {
        if (/gradient\(/i.test(lineText)) {
          violations.push({
            file: rel,
            line: idx + 1,
            rule: 'UX-4',
            token: 'gradient(',
            snippet: lineText.trim().slice(0, 120),
          });
        }
        if (/\btransition(?:-property)?\s*:\s*[^;]*\ball\b/i.test(lineText)) {
          violations.push({
            file: rel,
            line: idx + 1,
            rule: 'UX-8',
            token: 'transition: all',
            snippet: lineText.trim().slice(0, 120),
          });
        }
        for (const emoji of findEmojiMatches(lineText)) {
          violations.push({
            file: rel,
            line: idx + 1,
            rule: 'UX-2',
            token: emoji,
            snippet: lineText.trim().slice(0, 120),
          });
        }
      });
      continue;
    }

    const isTsxFile = filePath.endsWith('.tsx');
    const sf = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      isTsxFile ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const stringBindings = collectStringBindings(sf);

    const checkText = (node: ts.Node, text: string, checkJargon: boolean) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

      for (const emoji of findEmojiMatches(trimmed)) {
        violations.push({
          file: rel,
          line,
          rule: 'UX-2',
          token: emoji,
          snippet: trimmed.slice(0, 120),
        });
      }

      if (checkJargon) {
        for (const term of findJargonViolations(trimmed)) {
          violations.push({
            file: rel,
            line,
            rule: 'UX-1',
            token: term,
            snippet: trimmed.slice(0, 120),
          });
        }
      }
    };

    const visit = (node: ts.Node) => {
      if (ts.isJsxText(node)) {
        checkText(node, node.getText(sf), true);
      } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const isUi = isUiStringCandidate(node, isTsxFile);
        checkText(node, node.text, isUi);
      } else if (ts.isTemplateExpression(node)) {
        const isUi = isUiStringCandidate(node, isTsxFile);
        checkText(node, getStringCandidateText(node), isUi);
      } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        if (tag === 'select') {
          violations.push({
            file: rel,
            line,
            rule: 'UX-3',
            token: '<select>',
            snippet: node.getText(sf).slice(0, 120),
          });
        } else if (tag === 'input') {
          for (const prop of node.attributes.properties) {
            if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === 'type' && prop.initializer) {
              const initText = prop.initializer.getText(sf);
              const resolvedTypes =
                ts.isJsxExpression(prop.initializer) && prop.initializer.expression
                  ? collectExpressionStringValues(prop.initializer.expression, stringBindings)
                  : [initText.replace(/^['"`]|['"`]$/g, '')];
              const hasBannedType =
                /['"](checkbox|range)['"]/.test(initText) ||
                resolvedTypes.some((t) => /^(checkbox|range)$/i.test(t.trim()));

              if (hasBannedType) {
                violations.push({
                  file: rel,
                  line,
                  rule: 'UX-3',
                  token: `<input type=${initText}>`,
                  snippet: node.getText(sf).slice(0, 120),
                });
              }
            }
          }
        }
      } else if (ts.isCallExpression(node)) {
        const expr = node.expression.getText(sf);
        if (
          expr === 'alert' ||
          expr === 'confirm' ||
          expr === 'prompt' ||
          expr === 'window.alert' ||
          expr === 'window.confirm' ||
          expr === 'window.prompt' ||
          expr === 'globalThis.alert' ||
          expr === 'globalThis.confirm' ||
          expr === 'globalThis.prompt'
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({
            file: rel,
            line,
            rule: 'UX-3',
            token: `${expr}()`,
            snippet: node.getText(sf).slice(0, 120),
          });
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  return {
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}
