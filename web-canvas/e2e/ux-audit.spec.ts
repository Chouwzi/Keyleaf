import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

interface CanonicalUxRules {
  bannedJargon: Array<{ term: string; source: string; flags: string; category: string }>;
  bannedEmoji: { source: string; flags: string };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UX_RULES_PATH = path.resolve(HERE, '../../contracts/lexicon/ux-rules.json');
const uxRules = JSON.parse(fs.readFileSync(UX_RULES_PATH, 'utf8')) as CanonicalUxRules;

const BANNED_UI_TERMS = uxRules.bannedJargon.map((entry) => ({
  term: entry.term,
  pattern: new RegExp(entry.source, entry.flags.replace(/g/g, '')),
}));

const EMOJI_REGEX = new RegExp(
  uxRules.bannedEmoji.source,
  uxRules.bannedEmoji.flags.replace(/g/g, ''),
);

async function auditCurrentSurface(page: Page, checkContentForJargon = true): Promise<void> {
  // UX-2: Zero emojis
  const bodyText = await page.evaluate(() => document.body.innerText);
  expect(EMOJI_REGEX.test(bodyText)).toBe(false);

  // UX-1: Zero banned jargon in visible UI chrome (and aria-label / placeholder)
  const chromeStrings = await page.evaluate(() => {
    const attrs: string[] = [];
    document.querySelectorAll('[aria-label], [placeholder]').forEach((el) => {
      const aria = el.getAttribute('aria-label');
      const ph = el.getAttribute('placeholder');
      if (aria) attrs.push(aria);
      if (ph) attrs.push(ph);
    });
    const chromeNodes = Array.from(
      document.querySelectorAll('header, aside, [role="dialog"], [role="alertdialog"], [role="status"], [role="alert"], button'),
    ).map((el) => (el as HTMLElement).innerText || '');
    return [...attrs, ...chromeNodes];
  });

  if (checkContentForJargon) {
    chromeStrings.push(bodyText);
  }
  const jargonViolations: string[] = [];
  for (const text of chromeStrings) {
    for (const rule of BANNED_UI_TERMS) {
      if (rule.pattern.test(text)) {
        jargonViolations.push(`Banned jargon "${rule.term}" (${rule.pattern}) in "${text.slice(0, 120)}"`);
      }
    }
  }
  expect(jargonViolations).toEqual([]);

  // UX-3: Zero native select / checkbox / range
  const nativeCount = await page
    .locator('select, input[type="checkbox"], input[type="range"]')
    .count();
  expect(nativeCount).toBe(0);

  // UX-4: Zero gradients on UI surfaces
  const hasGradient = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('header, aside, button, [role="dialog"], [role="alertdialog"]'));
    return els.some((el) => {
      const bg = getComputedStyle(el).backgroundImage;
      return bg.includes('gradient(');
    });
  });
  expect(hasGradient).toBe(false);

  // UX-5: Zero horizontal overflow
  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);

  // UX-6: All visible interactive controls >= 44x44px
  const undersized = await page.evaluate(() => {
    const controls = Array.from(
      document.querySelectorAll<HTMLElement>(
        'button, [role="button"], [role="switch"], [role="slider"], [role="radio"], [role="combobox"], input, textarea',
      ),
    );
    const bad: Array<{ label: string; width: number; height: number }> = [];
    for (const el of controls) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < 43.5 || rect.height < 43.5) {
        bad.push({
          label: el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    return bad;
  });
  expect(undersized, `Undersized touch targets: ${JSON.stringify(undersized)}`).toEqual([]);
}

async function switchTheme(page: Page, target: 'dark' | 'light'): Promise<void> {
  const directBtn = page
    .getByRole('button', { name: target === 'dark' ? 'Switch to dark mode' : 'Switch to light mode' })
    .first();
  if (await directBtn.isVisible().catch(() => false)) {
    await directBtn.click();
    return;
  }
  await page.getByRole('button', { name: 'Studio controls' }).click();
  const sheet = page.getByRole('dialog', { name: 'Studio Controls' });
  await expect(sheet).toBeVisible();
  await sheet
    .getByRole('radiogroup', { name: 'Theme' })
    .getByRole('radio', { name: target === 'dark' ? 'Dark' : 'Light' })
    .click();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
}

test.describe('UX-1 through UX-6 audit across viewports and Light/Dark modes', () => {
  test('audits Empty state, Demo workspace, Live Recording, Settings, and AlertDialog in Light & Dark', async ({
    page,
  }) => {
    expect(BANNED_UI_TERMS.length).toBeGreaterThanOrEqual(94);
    const externalRequests: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith('http://127.0.0.1:') && !url.startsWith('data:') && !url.startsWith('blob:')) {
        externalRequests.push(url);
      }
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();

    const width = page.viewportSize()?.width ?? 1244;
    if (width >= 960) {
      await expect(page.getByRole('complementary', { name: 'Course navigation' })).toBeVisible();
    } else {
      await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible();
    }

    await auditCurrentSurface(page, true);

    // Seed demo workspace and check Light + Dark themes
    await page.evaluate(() => {
      (window as unknown as { __keyleafMock: { seedDemoWorkspace: () => void } }).__keyleafMock.seedDemoWorkspace();
    });
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();
    await auditCurrentSurface(page, false);

    // Verify zero duplicate 00:00 timestamp chips inside list items
    expect(await page.locator('li .vn-ts-chip').count()).toBe(0);

    // Verify Light Mode WCAG AA contrast >= 4.5:1 on .vn-ts-chip and Exam Tip header
    const lightContrasts = await page.evaluate(() => {
      const parseRgba = (css: string): [number, number, number, number] => {
        const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (!m) return [0, 0, 0, 1];
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : 1];
      };
      const luminance = (rgb: [number, number, number]) => {
        const c = rgb.map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
      };
      const contrastRatio = (fg: [number, number, number, number], opacity: number, bg: [number, number, number]) => {
        const a = fg[3] * opacity;
        const comp: [number, number, number] = [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
        ];
        const l1 = luminance(comp);
        const l2 = luminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const ts = document.querySelector('.vn-ts-chip') as HTMLElement;
      const tsStyle = getComputedStyle(ts);
      const tsFg = parseRgba(tsStyle.color);
      const tsOp = Number(tsStyle.opacity || '1');
      const tsContrast = contrastRatio(tsFg, tsOp, [255, 255, 255]);
      const tsActiveContrast = contrastRatio(tsFg, tsOp, [239, 246, 255]);

      const tipCard = document.querySelector('.vn-callout[data-kind="exam_tip"]') as HTMLElement;
      const tipHeader = tipCard.querySelector('div') as HTMLElement;
      const tipFg = parseRgba(getComputedStyle(tipHeader).color);
      const tipBgRaw = parseRgba(getComputedStyle(tipCard).backgroundColor);
      const tipContrast = contrastRatio(tipFg, Number(getComputedStyle(tipHeader).opacity || '1'), [
        tipBgRaw[0],
        tipBgRaw[1],
        tipBgRaw[2],
      ]);

      return { tsContrast, tsActiveContrast, tipContrast };
    });
    expect(lightContrasts.tsContrast).toBeGreaterThanOrEqual(4.5);
    expect(lightContrasts.tsActiveContrast).toBeGreaterThanOrEqual(4.5);
    expect(lightContrasts.tipContrast).toBeGreaterThanOrEqual(4.5);

    // Switch to Edit mode and verify InlineMathView buttons >= 44x44px
    await page.getByRole('button', { name: 'Edit notes' }).click();
    await expect(page.getByRole('button', { name: 'Edit math formula' }).first()).toBeVisible();
    await auditCurrentSurface(page, false);
    await page.getByRole('button', { name: 'Done editing' }).click();

    // Compact (<960px) drawer: verify 1-tap back-to-course + Studio controls -> Show sidebar dialog a11y & Tab trap
    if (width < 960) {
      await expect(page.getByTestId('mobile-back-to-course')).toBeVisible();
      await page.getByRole('button', { name: 'Studio controls' }).click();
      const showBtn = page.getByRole('button', { name: 'Show sidebar' });
      await expect(showBtn).toBeVisible();
      await showBtn.click();
      const drawerDialog = page.getByRole('dialog', { name: 'Keyleaf' });
      await expect(drawerDialog).toBeVisible();
      await expect(drawerDialog).toHaveAttribute('aria-modal', 'true');
      await page.keyboard.press('Tab');
      const focusInside = await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="dialog"][aria-label="Keyleaf"]')),
      );
      expect(focusInside).toBe(true);
      await page.keyboard.press('Escape');
      await expect(drawerDialog).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Studio controls' })).toBeFocused();
    }

    // Toggle Dark mode and verify colors change cleanly
    const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await switchTheme(page, 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(darkBg).not.toBe(lightBg);
    await auditCurrentSurface(page, false);

    // Open Settings dialog (via Studio controls if compact, or directly)
    if (width < 960) {
      await page.getByRole('button', { name: 'Studio controls' }).click();
    }
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await page.getByRole('button', { name: 'Private Access' }).click();
    await auditCurrentSurface(page, true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);

    if (width < 960) {
      const hideSidebar = page.getByRole('button', { name: 'Hide sidebar' });
      if (await hideSidebar.isVisible()) {
        await hideSidebar.click();
      }
    }

    // Start Lecture -> audit setup dialog -> start Microphone & verify Pause / End spacing >= 12px
    await page.getByRole('button', { name: 'Start Lecture' }).first().click();
    const micModeBtn = page.getByTestId('new-lecture-mode-mic');
    await expect(micModeBtn).toBeVisible();
    await auditCurrentSurface(page, true);
    await micModeBtn.click();
    const pauseBtn = page.getByRole('button', { name: 'Pause' });
    const endBtn = page.getByRole('button', { name: 'End' });
    await expect(pauseBtn).toBeVisible();
    await expect(endBtn).toBeVisible();

    const pauseBox = await pauseBtn.boundingBox();
    const endBox = await endBtn.boundingBox();
    expect(pauseBox).not.toBeNull();
    expect(endBox).not.toBeNull();
    if (pauseBox && endBox && Math.abs(pauseBox.y - endBox.y) < 10) {
      expect(endBox.x - (pauseBox.x + pauseBox.width)).toBeGreaterThanOrEqual(11.5);
    }

    await auditCurrentSurface(page, true);

    await endBtn.click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep Recording' })).toBeFocused();
    await auditCurrentSurface(page, true);
    await page.getByRole('button', { name: 'End Lecture' }).click();

    expect(externalRequests).toEqual([]);
  });

  test('UX-4 regression: CodeBlockNode live Light <-> Dark <-> Light toggle updates Shiki colors with >= 4.5:1 contrast', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const measureCodeTokens = async () =>
      page.evaluate(() => {
        const parseRgba = (css: string): [number, number, number, number] => {
          const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
          if (!m) return [0, 0, 0, 1];
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? Number(m[4]) : 1];
        };
        const luminance = (rgb: [number, number, number]) => {
          const c = rgb.map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
        };
        const contrastRatio = (fg: [number, number, number], bg: [number, number, number]) => {
          const l1 = luminance(fg);
          const l2 = luminance(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };

        const card = document.querySelector('[data-block-id="blk_8"] .vn-code-card') as HTMLElement;
        const pre = document.querySelector('[data-block-id="blk_8"] pre.shiki') as HTMLElement;
        const cardBg = parseRgba(getComputedStyle(card).backgroundColor);
        const spans = Array.from(pre.querySelectorAll<HTMLElement>('span[style*="color"]'));
        const tokens = spans.map((span) => {
          const colorStr = getComputedStyle(span).color;
          const fg = parseRgba(colorStr);
          return {
            text: span.textContent ?? '',
            color: colorStr,
            ratio: contrastRatio([fg[0], fg[1], fg[2]], [cardBg[0], cardBg[1], cardBg[2]]),
          };
        });
        return {
          preClass: pre.className,
          cardBg: getComputedStyle(card).backgroundColor,
          tokens,
        };
      });

    // 1. Light mode initial state
    const light = await measureCodeTokens();
    expect(light.preClass).toContain('github-light');
    expect(light.tokens.length).toBeGreaterThan(0);
    for (const tok of light.tokens) {
      expect(tok.ratio, `Light token "${tok.text}" (${tok.color}) on ${light.cardBg}`).toBeGreaterThanOrEqual(4.5);
    }

    // 2. Toggle Light -> Dark
    await switchTheme(page, 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('[data-block-id="blk_8"] pre.shiki')).toHaveClass(/github-dark/);

    const dark = await measureCodeTokens();
    expect(dark.preClass).toContain('github-dark');
    expect(dark.cardBg).toBe('rgb(22, 25, 32)');
    expect(dark.tokens.length).toBeGreaterThan(0);
    for (const tok of dark.tokens) {
      expect(tok.color).not.toBe('rgb(36, 41, 46)');
      expect(tok.ratio, `Dark token "${tok.text}" (${tok.color}) on ${dark.cardBg}`).toBeGreaterThanOrEqual(4.5);
    }

    // 3. Toggle Dark -> Light
    await switchTheme(page, 'light');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('[data-block-id="blk_8"] pre.shiki')).toHaveClass(/github-light/);

    const backLight = await measureCodeTokens();
    expect(backLight.preClass).toContain('github-light');
    for (const tok of backLight.tokens) {
      expect(tok.ratio, `Restored light token "${tok.text}" (${tok.color}) on ${backLight.cardBg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('DesktopStudioRail resize handle never overlaps .vn-canvas-scroll scrollbar while staying draggable', async ({
    page,
  }) => {
    const viewport = page.viewportSize();
    test.skip((viewport?.width ?? 0) < 960, 'DesktopStudioRail resizer only renders on desktop viewports (>= 960px)');

    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const canvas = page.locator('.vn-canvas-scroll');
    const rail = page.locator('aside[aria-label="Lecture overview"]');
    const resizer = page.locator('[data-testid="studio-rail-resizer"]');
    await expect(canvas).toBeVisible();
    await expect(rail).toBeVisible();
    await expect(resizer).toBeVisible();

    const geometry = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.vn-canvas-scroll')!;
      const railEl = document.querySelector<HTMLElement>('aside[aria-label="Lecture overview"]')!;
      const sepEl = document.querySelector<HTMLElement>('[data-testid="studio-rail-resizer"]')!;
      const cRect = scroller.getBoundingClientRect();
      const rRect = railEl.getBoundingClientRect();
      const sRect = sepEl.getBoundingClientRect();
      const midY = Math.round(cRect.top + cRect.height / 2);

      const describeHit = (x: number, y: number) => {
        const hit = document.elementFromPoint(x, y) as HTMLElement | null;
        return {
          isSeparator: Boolean(hit?.closest('[role="separator"]')),
          isInsideCanvas: Boolean(hit?.closest('.vn-canvas-scroll')),
          cursor: hit ? getComputedStyle(hit).cursor : null,
        };
      };

      return {
        scrollable: scroller.scrollHeight > scroller.clientHeight,
        canvasRight: cRect.right,
        railLeft: rRect.left,
        railWidth: rRect.width,
        resizerLeft: sRect.left,
        resizerWidth: sRect.width,
        midY,
        hitScrollbarCenter: describeHit(cRect.right - 5, midY),
        hitScrollbarEdge: describeHit(cRect.right - 2, midY),
        hitResizerInner: describeHit(rRect.left + 4, midY),
      };
    });

    expect(geometry.scrollable).toBe(true);
    expect(geometry.resizerLeft).toBeGreaterThanOrEqual(geometry.canvasRight);
    expect(geometry.resizerWidth).toBeLessThanOrEqual(12);

    // Canvas scrollbar track hits .vn-canvas-scroll, never [role="separator"]
    expect(geometry.hitScrollbarCenter.isSeparator).toBe(false);
    expect(geometry.hitScrollbarCenter.isInsideCanvas).toBe(true);
    expect(geometry.hitScrollbarEdge.isSeparator).toBe(false);
    expect(geometry.hitScrollbarEdge.isInsideCanvas).toBe(true);

    // Rail left gutter (railLeft + 4) hits the resize handle with col-resize cursor
    expect(geometry.hitResizerInner.isSeparator).toBe(true);
    expect(geometry.hitResizerInner.cursor).toBe('col-resize');

    // Pointer down on canvas scrollbar center must NOT initiate rail resize
    await page.mouse.move(geometry.canvasRight - 5, geometry.midY);
    await page.mouse.down();
    const resizingOnScrollbar = await page.evaluate(() => document.documentElement.dataset.railResizing ?? null);
    await page.mouse.up();
    expect(resizingOnScrollbar).toBeNull();

    // Dragging the resize handle at railLeft + 4 widens the rail cleanly, and double-click resets it
    const handleX = geometry.railLeft + 4;
    await page.mouse.move(handleX, geometry.midY);
    await page.mouse.down();
    await page.mouse.move(handleX - 60, geometry.midY, { steps: 6 });
    await page.mouse.up();

    const widenedWidth = await rail.evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(widenedWidth).toBeGreaterThan(geometry.railWidth + 30);

    const updatedRailBox = await rail.boundingBox();
    expect(updatedRailBox).not.toBeNull();
    await page.mouse.dblclick(updatedRailBox!.x + 4, geometry.midY);
    await expect
      .poll(async () => Math.round((await rail.boundingBox())?.width ?? 0))
      .toBeCloseTo(Math.round(geometry.railWidth), -1);

    // CourseDetailView: clicking directly on trailing chevron opens lecture, and ☆ / 🗑 / › share even pitch
    await page.locator('[data-testid="nav-crumb-course"]').click();
    await expect(page.locator('[data-view="course"]')).toBeVisible();
    const firstRow = page.locator('[data-course-lecture]').first();
    await expect(firstRow).toBeVisible();
    await firstRow.hover();

    const spacing = await firstRow.evaluate((row) => {
      const star = row.querySelector<HTMLElement>('button[aria-label*="Star"], button[aria-label*="Remove star"]')!;
      const del = row.querySelector<HTMLElement>('button[aria-label^="Delete "]')!;
      const chev = row.querySelector<HTMLElement>('[data-testid="course-lecture-chevron"]')!;
      const cx = (el: HTMLElement) => {
        const r = el.getBoundingClientRect();
        return r.left + r.width / 2;
      };
      const cr = chev.getBoundingClientRect();
      return {
        gapStarToDelete: cx(del) - cx(star),
        gapDeleteToChevron: cx(chev) - cx(del),
        chevronClickX: cr.left + cr.width / 2,
        chevronClickY: cr.top + cr.height / 2,
      };
    });
    expect(Math.abs(spacing.gapStarToDelete - spacing.gapDeleteToChevron)).toBeLessThanOrEqual(2);

    // Clicking directly at the rendered chevron coordinates opens the lecture canvas
    await page.mouse.click(spacing.chevronClickX, spacing.chevronClickY);
    await expect(page.locator('.vn-canvas-scroll')).toBeVisible();
  });
});
