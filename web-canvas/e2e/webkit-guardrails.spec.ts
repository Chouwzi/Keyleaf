import { expect, test } from '@playwright/test';

test.describe('Phase 1A.4 WebKit guardrails, IME deferral, BYOK secret hygiene & /__ai_proxy gating', () => {
  test('enforces >=16px compact prose/inputs without disabling pinch-zoom and syncs --vn-viewport-height', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?demo=1');

    await expect(
      page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' }),
    ).toBeVisible();

    const metrics = await page.evaluate(() => {
      const viewportMeta = document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '';
      const prose = document.querySelector('.vn-editor-prose');
      const rootEl = document.getElementById('root');
      return {
        viewportMeta,
        cssVar: document.documentElement.style.getPropertyValue('--vn-viewport-height').trim(),
        visualHeight: window.visualViewport?.height ?? window.innerHeight,
        proseFontSize: prose ? Number.parseFloat(getComputedStyle(prose).fontSize) : 0,
        rootHeight: rootEl ? Math.round(rootEl.getBoundingClientRect().height) : 0,
        hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });

    expect(metrics.viewportMeta).not.toMatch(/user-scalable\s*=\s*no/i);
    expect(metrics.viewportMeta).not.toMatch(/maximum-scale\s*=\s*1(?:\.0)?(?:\b|,)/i);
    expect(metrics.cssVar).toBe(`${Math.round(metrics.visualHeight * 100) / 100}px`);
    expect(metrics.proseFontSize).toBeGreaterThanOrEqual(16);
    expect(Math.abs(metrics.rootHeight - Math.round(metrics.visualHeight))).toBeLessThanOrEqual(1);
    expect(metrics.hasHorizontalOverflow).toBe(false);

    // Compact sidebar search input must render >= 16px (reachable via Studio controls -> Show sidebar)
    await page.getByRole('button', { name: 'Studio controls' }).click();
    await page.getByRole('button', { name: 'Show sidebar' }).click();
    const sidebarSearchFontSize = await page
      .locator('#sidebar-search')
      .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
    expect(sidebarSearchFontSize).toBeGreaterThanOrEqual(16);

    // Settings dialog <input> and <textarea> must render >= 16px on compact viewports
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();

    const serverInputFontSize = await page
      .locator('#settings-server-address')
      .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
    expect(serverInputFontSize).toBeGreaterThanOrEqual(16);

    await page.getByRole('combobox', { name: 'Note style' }).click();
    await page.getByRole('option', { name: /Custom/i }).click();
    await expect(page.locator('#settings-custom-instructions')).toBeVisible();

    const textareaFontSize = await page
      .locator('#settings-custom-instructions')
      .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
    expect(textareaFontSize).toBeGreaterThanOrEqual(16);
  });

  test('defers incoming AI patches targeting an actively composing block until compositionend', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(
      page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' }),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Edit notes' }).click();

    const targetPara = page.locator('[data-block-id="blk_2"] .vn-block-content p');
    await targetPara.click();

    // Begin IME composition inside blk_2, then inject competing ApplyPatchOps for blk_2 & sibling blk_3
    await page.evaluate(() => {
      const pm = document.querySelector('.ProseMirror');
      pm?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));

      const hook = (
        window as unknown as { __keyleafMock?: { pushKotlinMessage: (m: unknown) => boolean } }
      ).__keyleafMock;
      hook?.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_avl',
          revision: 99,
          mutations: [
            {
              type: 'update',
              block: {
                id: 'blk_2',
                lectureId: 'lec_avl',
                sortKey: 'a1',
                type: 'paragraph',
                contentMd: 'Deferred AI update after IME composition ends.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 14_000,
                audioEndMs: 42_000,
                status: 'stable',
                supersededBy: null,
                revision: 99,
                updatedAt: Date.now(),
              },
            },
            {
              type: 'update',
              block: {
                id: 'blk_3',
                lectureId: 'lec_avl',
                sortKey: 'a2',
                type: 'h2',
                contentMd: 'Rotation & Height Balance (Live Sibling)',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 42_000,
                audioEndMs: 68_000,
                status: 'stable',
                supersededBy: null,
                revision: 99,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
    });

    // Sibling blk_3 updates immediately; composing blk_2 remains untouched during composition
    await expect(page.locator('[data-block-id="blk_3"]')).toContainText(
      'Rotation & Height Balance (Live Sibling)',
    );
    await expect(page.locator('[data-block-id="blk_2"]')).toContainText('AVL Tree');
    await expect(page.locator('[data-block-id="blk_2"]')).not.toContainText(
      'Deferred AI update after IME composition ends.',
    );

    // End composition -> deferred update flushes cleanly
    await page.evaluate(() => {
      const pm = document.querySelector('.ProseMirror');
      pm?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
    });
    await expect(page.locator('[data-block-id="blk_2"]')).toContainText(
      'Deferred AI update after IME composition ends.',
    );
  });

  test('disables /__ai_proxy in preview by default and keeps Web BYOK secrets out of localStorage', async ({
    page,
  }) => {
    await page.goto('/?live=1');
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();

    // Preview server without E2E_ALLOW_LOCAL_AI_PROXY=1 must NOT mount /__ai_proxy
    const proxyResponse = await page.request.post('/__ai_proxy', {
      data: { targetUrl: 'http://127.0.0.1:8045/v1/chat/completions', body: '{}' },
    });
    expect(proxyResponse.headers()['x-keyleaf-proxy']).toBeUndefined();
    expect(proxyResponse.status()).toBeGreaterThanOrEqual(400);

    // Production bundle defaults must have empty Server Address & Access Key
    const width = page.viewportSize()?.width ?? 1244;
    if (width < 960) {
      await page.getByRole('button', { name: 'Show sidebar' }).click();
    }
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();

    await expect(page.locator('#settings-server-address')).toHaveValue('');
    await expect(page.locator('#settings-access-key')).toHaveValue('');

    // Save BYOK credentials -> localStorage & sessionStorage must contain ZERO cleartext secrets
    // while Remember access keys (default ON) persists encrypted in IndexedDB across restarts (#140).
    await page.locator('#settings-server-address').fill('https://api.example.com/v1');
    await page.locator('#settings-access-key').fill('sk-e2e-session-secret');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);

    const storageAudit = await page.evaluate(() => ({
      localRaw: window.localStorage.getItem('keyleaf:pc:notebook:v1') ?? '',
      sessionRaw: window.sessionStorage.getItem('keyleaf:pc:secrets:v1') ?? '',
    }));

    expect(storageAudit.localRaw).toContain('https://api.example.com/v1');
    expect(storageAudit.localRaw).not.toContain('sk-e2e-session-secret');
    expect(storageAudit.sessionRaw).not.toContain('sk-e2e-session-secret');

    // Simulate full browser restart (wipe sessionStorage + reload) -> encrypted IndexedDB vault still hydrates key
    await page.evaluate(() => window.sessionStorage.clear());
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();
    if (width < 960) {
      await page.getByRole('button', { name: 'Show sidebar' }).click();
    }
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expect(page.locator('#settings-remember-keys-switch')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.locator('#settings-access-key')).toHaveAttribute(
      'placeholder',
      /Saved securely on this device/i,
    );

    // Turning OFF Remember access keys wipes IndexedDB and falls back to sessionStorage for this tab
    await page.locator('#settings-remember-keys-switch').click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);

    const sessionFallbackAudit = await page.evaluate(() => ({
      localRaw: window.localStorage.getItem('keyleaf:pc:notebook:v1') ?? '',
      sessionRaw: window.sessionStorage.getItem('keyleaf:pc:secrets:v1') ?? '',
    }));
    expect(sessionFallbackAudit.localRaw).not.toContain('sk-e2e-session-secret');
    expect(sessionFallbackAudit.sessionRaw).toContain('sk-e2e-session-secret');
  });
});
