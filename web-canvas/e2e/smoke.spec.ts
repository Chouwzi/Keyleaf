import { expect, test } from '@playwright/test';

test('renders minimalist flat baseline with theme toggle and zero native controls', async ({ page }) => {
  await page.goto('/');

  await expect(page).toHaveTitle('Keyleaf');
  await expect(page.getByRole('heading', { name: 'Ready for your first lecture' })).toBeVisible();
  await expect(page.getByText('Your notes and audio stay saved on this tablet.')).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'New Course' })).toBeVisible();

  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(hasOverflow).toBe(false);

  const nativeControlsCount = await page
    .locator('select, input[type="checkbox"], input[type="range"]')
    .count();
  expect(nativeControlsCount).toBe(0);

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const darkBtn = page.getByRole('button', { name: 'Switch to dark mode' });
  if (await darkBtn.isVisible().catch(() => false)) {
    await darkBtn.click();
  } else {
    await page.getByRole('button', { name: 'Studio controls' }).click();
    await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'Dark' }).click();
    await page.keyboard.press('Escape');
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
