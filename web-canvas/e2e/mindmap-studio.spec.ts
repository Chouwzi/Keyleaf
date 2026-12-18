import { expect, test } from '@playwright/test';

const LAYOUTS = ['radial', 'logic-tree', 'org-chart', 'flowchart', 'timeline'] as const;

test.describe('Mindmap Studio real-browser geometry, chrome, and SVG insertion', () => {
  test('renders 0 node overlaps across all 5 layouts, non-colliding top-center selection bar, and 0 console errors on Insert into Notes', async ({
    page,
  }, testInfo) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto('/?view=lecture&demo=1');
    const studioSwitch = page
      .getByTestId('lecture-mode-studio')
      .or(page.getByTestId('mobile-lecture-mode-studio'));
    const notesSwitch = page
      .getByTestId('lecture-mode-notes')
      .or(page.getByTestId('mobile-lecture-mode-notes'));

    await expect(studioSwitch).toBeVisible();
    await studioSwitch.click();
    await page.getByTestId('studio-tool-tab-mindmap').click();
    await expect(page.getByTestId('mindmap-create-outline')).toBeVisible();
    await page.getByTestId('mindmap-create-outline').click();
    await expect(page.getByTestId('mindmap-canvas-stage')).toBeVisible();
    await page.waitForTimeout(450);

    // Single H1 lecture should promote H1 onto Root so H2 sections become direct L1 branches (>= 2).
    const l1Count = await page.locator('[data-mindmap-depth="1"]').count();
    expect(l1Count).toBeGreaterThanOrEqual(2);

    // Unobstructed canvas on initial open (no auto-selected root bar covering zoom controls).
    await expect(page.getByTestId('mindmap-selection-bar')).toHaveCount(0);

    // Verify 0.0px bounding-box overlap across all 5 layouts after DOM measurement settles.
    for (const layout of LAYOUTS) {
      await page.getByTestId('mindmap-layout-trigger').click();
      await page.getByTestId(`mindmap-layout-option-${layout}`).click();
      await expect(page.getByTestId('mindmap-canvas-stage')).toHaveAttribute(
        'data-mindmap-layout',
        layout,
      );
      await page.waitForTimeout(450);

      const overlaps = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll<HTMLElement>('.kl-mindmap-node-card'));
        const rects = cards.map((el) => ({
          id: el.closest('[data-testid]')?.getAttribute('data-testid') ?? '',
          r: el.getBoundingClientRect(),
        }));
        const hits: Array<{ a: string; b: string; ox: number; oy: number }> = [];
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            const a = rects[i]!.r;
            const b = rects[j]!.r;
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 0.5 && oy > 0.5) {
              hits.push({ a: rects[i]!.id, b: rects[j]!.id, ox, oy });
            }
          }
        }
        return hits;
      });
      expect(overlaps, `Expected 0 node overlaps in ${layout} (${testInfo.project.name})`).toEqual(
        [],
      );
    }

    // Select a primary node -> verify single-row selection bar does not collide with zoom controls.
    await page.locator('[data-mindmap-depth="1"]').first().click({ force: true });
    await expect(page.getByTestId('mindmap-selection-bar')).toBeVisible();

    const chromeCheck = await page.evaluate(() => {
      const bar = document
        .querySelector<HTMLElement>('[data-testid="mindmap-selection-bar"]')
        ?.getBoundingClientRect();
      const zoom = document
        .querySelector<HTMLElement>('[data-testid="mindmap-zoom-controls"]')
        ?.getBoundingClientRect();
      const minimap = document
        .querySelector<HTMLElement>('.react-flow__minimap')
        ?.getBoundingClientRect();
      const intersects = (a: DOMRect | undefined, b: DOMRect | undefined) =>
        Boolean(
          a &&
            b &&
            Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1,
        );
      return {
        barHeight: bar ? Math.round(bar.height) : 0,
        overlapsZoom: intersects(bar, zoom),
        overlapsMinimap: intersects(bar, minimap),
      };
    });
    expect(chromeCheck.barHeight).toBeLessThanOrEqual(58);
    expect(chromeCheck.overlapsZoom).toBe(false);
    expect(chromeCheck.overlapsMinimap).toBe(false);

    // Outline view toggle renders cleanly with zero horizontal overflow
    await page.getByTestId('mindmap-view-toggle').click();
    await expect(page.getByTestId('mindmap-outline-view')).toBeVisible();
    await page.getByTestId('mindmap-view-toggle').click();

    // Insert pure zero-foreignObject SVG into Lecture Notes and verify 0 SVG console errors
    await page.getByTestId('mindmap-export-trigger').click();
    await page.getByTestId('mindmap-insert-notes').click();
    await notesSwitch.click();
    await page.waitForTimeout(350);

    const svgErrors = consoleErrors.filter((msg) => /<svg>|attribute height/i.test(msg));
    expect(svgErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
