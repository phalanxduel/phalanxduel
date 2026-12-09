import { test, expect } from '@playwright/test';

test('mobile lobby fits and exposes primary actions', async ({ page }) => {
  await page.goto('/?qaRunId=mobile-smoke');
  await page.waitForSelector('[data-testid="lobby-layout"]');
  await expect(page.locator('[data-testid="lobby-create-btn"]')).toBeVisible();
  await expect(page.locator('[data-testid="lobby-bot-btn-easy"]')).toBeVisible();
  const overflow = await page.evaluate(() => {
    const offenders = [...document.querySelectorAll<HTMLElement>('*')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
      .slice(0, 5)
      .map((el) => `${el.tagName}.${el.className}`);
    return { value: document.documentElement.scrollWidth > window.innerWidth + 1, offenders };
  });
  if (overflow.value) console.log(`Mobile overflow: ${overflow.offenders.join(', ')}`);
  expect(overflow.value).toBe(false);
});

test('mobile arena fits without horizontal overflow and toggles log drawer', async ({ page }) => {
  await page.goto('/?qaRunId=mobile-smoke-arena');
  await page.waitForSelector('[data-testid="lobby-bot-btn-easy"]');
  await page.click('[data-testid="lobby-bot-btn-easy"]');
  await page.waitForSelector('[data-testid="game-layout"]');

  await expect(page.locator('[data-testid="hand"]')).toBeVisible();
  await expect(page.locator('[data-testid="player-battlefield"]')).toBeVisible();
  await expect(page.locator('[data-testid="opponent-battlefield"]')).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);

  const logBtn = page.locator('[data-testid="mobile-log-btn"]');
  await expect(logBtn).toBeVisible();
  await logBtn.click();
  await expect(page.locator('[data-testid="sidebar"]')).toHaveClass(/is-mobile-open/);

  await page.click('[data-testid="mobile-log-close-btn"]');
  await expect(page.locator('[data-testid="sidebar"]')).not.toHaveClass(/is-mobile-open/);
});
