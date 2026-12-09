import { test, expect } from '@playwright/test';

test('email-less signup, recovery codes, handle login, and recovery-code reset', async ({
  page,
}) => {
  const handle = `Demo_${Date.now().toString(36).slice(-6)}`;
  const initialPass = 'DemoPass123!';
  const newPass = 'RotatedPass456!';

  await page.goto('/?qaRunId=auth-demo');
  await page.waitForSelector('[data-testid="userbar-authorize-btn"]');
  await page.click('[data-testid="userbar-authorize-btn"]');

  // 1. Switch to Register and verify email is NOT required
  await page.click('[data-testid="auth-toggle-mode-btn"]');
  await expect(page.locator('[data-testid="auth-gamertag-input"]')).toBeVisible();
  await expect(page.locator('[data-testid="auth-email-input"]')).toHaveCount(0);

  await page.fill('[data-testid="auth-gamertag-input"]', handle);
  await page.fill('[data-testid="auth-password-input"]', initialPass);
  await page.click('[data-testid="auth-submit-btn"]');

  // 2. Capture 8 single-use recovery codes
  await expect(page.locator('[data-testid="auth-recovery-codes"]')).toBeVisible();
  const codes = await page.locator('[data-testid="auth-recovery-code-item"]').allTextContents();
  expect(codes).toHaveLength(8);
  const firstCode = codes[0]!;

  await page.click('[data-testid="auth-recovery-confirm-btn"]');
  await expect(page.locator('a[href="?action=logout"]')).toBeVisible();

  // 3. Disconnect and log back in by handle (no email)
  await page.click('a[href="?action=logout"]');
  await page.waitForSelector('[data-testid="userbar-authorize-btn"]');
  await page.click('[data-testid="userbar-authorize-btn"]');

  await page.fill('[data-testid="auth-identifier-input"]', handle);
  await page.fill('[data-testid="auth-password-input"]', initialPass);
  await page.click('[data-testid="auth-submit-btn"]');
  await expect(page.locator('a[href="?action=logout"]')).toBeVisible();

  // 4. Disconnect and reset password using the first recovery code
  await page.click('a[href="?action=logout"]');
  await page.waitForSelector('[data-testid="userbar-authorize-btn"]');
  await page.click('[data-testid="userbar-authorize-btn"]');

  await page.click('[data-testid="auth-recover-link-btn"]');
  await page.fill('[data-testid="auth-identifier-input"]', handle);
  await page.fill('[data-testid="auth-recovery-code-input"]', firstCode);
  await page.fill('[data-testid="auth-new-password-input"]', newPass);
  await page.click('[data-testid="auth-submit-btn"]');

  await expect(page.locator('[data-testid="auth-notice"]')).toContainText('Password updated');

  // 5. Verify new password logs in cleanly
  await page.fill('[data-testid="auth-identifier-input"]', handle);
  await page.fill('[data-testid="auth-password-input"]', newPass);
  await page.click('[data-testid="auth-submit-btn"]');
  await expect(page.locator('a[href="?action=logout"]')).toBeVisible();
});
