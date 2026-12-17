import { expect, test, type Page } from '@playwright/test';

async function assertAppleHigOverlayGuardrails(page: Page): Promise<void> {
  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);

  const hasGradient = await page.evaluate(() => {
    const els = Array.from(
      document.querySelectorAll(
        '.kl-onboarding-invite-card, .kl-onboarding-card, .kl-onboarding-halo, [data-testid="onboarding-portal"] button',
      ),
    );
    return els.some((el) => getComputedStyle(el).backgroundImage.includes('gradient('));
  });
  expect(hasGradient).toBe(false);

  const undersized = await page.evaluate(() => {
    const container =
      document.querySelector('[data-testid="onboarding-portal"]') ??
      document.querySelector('[data-testid="onboarding-invite-card"]');
    if (!container) return [];
    const buttons = Array.from(container.querySelectorAll<HTMLElement>('button'));
    const bad: Array<{ label: string; width: number; height: number }> = [];
    for (const btn of buttons) {
      const style = getComputedStyle(btn);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.width < 43.5 || rect.height < 43.5) {
        bad.push({
          label: (btn.getAttribute('aria-label') || btn.innerText || btn.dataset.testid || '').trim(),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    return bad;
  });
  expect(undersized).toEqual([]);
}

test.describe('Interactive Apple HIG Liquid Glass Onboarding Guide', () => {
  test('first-run invite is non-blocking, runs 4-step mock walkthrough without fake clicks or real mic, and leaves workspace clean', async ({
    page,
  }) => {
    let micRequests = 0;
    await page.addInitScript(() => {
      if (navigator.mediaDevices) {
        const orig = navigator.mediaDevices.getUserMedia?.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = (...args) => {
          (window as unknown as { __onboardingMicCalls?: number }).__onboardingMicCalls =
            ((window as unknown as { __onboardingMicCalls?: number }).__onboardingMicCalls ?? 0) + 1;
          return orig ? orig(...args) : Promise.reject(new Error('blocked'));
        };
      }
    });

    await page.goto('/');

    // 1. Calm Liquid Glass welcome invite appears on brand-new empty workspace without blocking chrome
    const inviteCard = page.getByTestId('onboarding-invite-card');
    await expect(inviteCard).toBeVisible();
    await assertAppleHigOverlayGuardrails(page);

    // Non-blocking check: theme toggle still works freely behind the invite
    const darkBtn = page.getByRole('button', { name: 'Switch to dark mode' });
    if (await darkBtn.isVisible().catch(() => false)) {
      await darkBtn.click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.getByRole('button', { name: 'Switch to light mode' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    }

    // 2. Start 4-step interactive mock walkthrough
    await page.getByTestId('onboarding-invite-start').click();
    await expect(page.getByTestId('onboarding-portal')).toBeVisible();
    await expect(page.getByTestId('onboarding-scrim')).toBeVisible();
    await expect(page.getByTestId('onboarding-coach-card')).toBeVisible();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('1 / 4');
    await expect(page.locator('#root')).toHaveAttribute('aria-hidden', 'true');

    // Ghost cursor is strictly visual-only (pointer-events: none) and never auto-clicks Step 1
    const ghostCursor = page.getByTestId('onboarding-ghost-cursor');
    await expect(ghostCursor).toBeVisible();
    const pointerEvents = await ghostCursor.evaluate((el) => getComputedStyle(el).pointerEvents);
    expect(pointerEvents).toBe('none');

    // Inactive dimmed target is non-clickable (pointer-events: none)
    const inactiveStep4PointerEvents = await page
      .locator('[data-onboarding-target="practice-open-settings"]')
      .evaluate((el) => getComputedStyle(el).pointerEvents);
    expect(inactiveStep4PointerEvents).toBe('none');

    // Wait > 1.2s across glide + visual press cycle: must NOT advance automatically
    await page.waitForTimeout(1250);
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('1 / 4');
    await assertAppleHigOverlayGuardrails(page);

    // 3. User clicks highlighted Step 1 button -> sample course created, advances to Step 2
    await page.locator('[data-onboarding-target="practice-create-course"]').click();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('2 / 4');
    await expect(page.getByTestId('practice-course-chip')).toBeVisible();

    // Compact mobile collision guard: Step 2 targets bottom recorder orb so coach card docks at top
    const viewportWidth = page.viewportSize()?.width ?? 1244;
    if (viewportWidth < 960) {
      await expect(page.getByTestId('onboarding-coach-card')).toHaveAttribute('data-mobile-dock', 'top');
    }

    // 4. User clicks highlighted Step 2 Record button -> mock recording preview (zero real mic!) -> advances to Step 3
    await page.locator('[data-onboarding-target="practice-start-lecture"]').click();
    await expect(page.getByTestId('practice-mock-recording-banner')).toBeVisible();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('3 / 4', { timeout: 4000 });

    // 5. User clicks highlighted Step 3 Ask AI button -> [00:04] citation preview -> advances to Step 4
    await page.locator('[data-onboarding-target="practice-studio-ai"]').click();
    await expect(page.getByTestId('practice-ai-citation')).toHaveText('[00:04]');
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('4 / 4', { timeout: 3000 });

    // 6. Click Done -> exits cleanly back to spotless empty workspace, restores #root, persists completion
    await page.getByTestId('onboarding-done').click();
    await expect(page.getByTestId('onboarding-portal')).toHaveCount(0);
    await expect(page.locator('#root')).not.toHaveAttribute('aria-hidden', 'true');
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();

    micRequests = await page.evaluate(
      () => (window as unknown as { __onboardingMicCalls?: number }).__onboardingMicCalls ?? 0,
    );
    expect(micRequests).toBe(0);

    // Persists across reload (neither invite nor portal reappears)
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();
    await expect(page.getByTestId('onboarding-invite-card')).toHaveCount(0);
    await expect(page.getByTestId('onboarding-portal')).toHaveCount(0);
  });

  test('supports Skip step, Escape dismissal persistence, and reduced-motion static spotlight', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?onboarding=1');

    await expect(page.getByTestId('onboarding-coach-card')).toBeVisible();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('1 / 4');
    // Under prefers-reduced-motion: reduce, ghost cursor is unmounted/hidden
    await expect(page.getByTestId('onboarding-ghost-cursor')).toHaveCount(0);

    await page.getByTestId('onboarding-skip-step').click();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('2 / 4');

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('onboarding-portal')).toHaveCount(0);

    // Reloading clean URL stays dismissed
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();
    await expect(page.getByTestId('onboarding-invite-card')).toHaveCount(0);
  });

  test('Settings Replay Guide steps safely via Next on populated workspaces without mutating courses', async ({
    page,
  }) => {
    await page.goto('/');

    // Dismiss invite and create a real course
    await page.getByTestId('onboarding-invite-skip').click();
    await page.getByRole('main').getByRole('button', { name: 'New Course' }).click();
    await page.getByLabel('Course Name').fill('Algorithms');
    await page.getByRole('button', { name: 'Create Course' }).click();
    await expect(page.getByRole('heading', { name: 'No lectures yet' })).toBeVisible();

    // Open Settings and trigger Replay Guide
    const width = page.viewportSize()?.width ?? 1244;
    if (width < 960) {
      await page.getByRole('button', { name: 'Studio controls' }).click();
      await page.getByRole('button', { name: 'Settings' }).first().click();
    } else {
      await page.getByRole('button', { name: 'Settings' }).first().click();
    }

    const replayBtn = page.getByTestId('settings-replay-onboarding');
    await replayBtn.scrollIntoViewIfNeeded();
    await replayBtn.click();

    await expect(page.getByTestId('onboarding-coach-card')).toHaveAttribute('data-mode', 'replay');
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('1 / 4');

    await page.getByTestId('onboarding-next-step').click();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('2 / 4');
    await page.getByTestId('onboarding-next-step').click();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('3 / 4');
    await page.getByTestId('onboarding-next-step').click();
    await expect(page.getByTestId('onboarding-step-counter')).toHaveText('4 / 4');

    await page.getByTestId('onboarding-done').click();
    await expect(page.getByTestId('onboarding-portal')).toHaveCount(0);
    // Real course stays intact
    await expect(page.getByText('Algorithms').first()).toBeVisible();
  });
});
