import { expect, test } from '@playwright/test';

const BASE_URL = process.env.V2_E2E_BASE_URL || 'http://127.0.0.1:3200';
const DIRECTOR_USER = process.env.V2_E2E_DIRECTOR_USER || '';
const DIRECTOR_PASS = process.env.V2_E2E_DIRECTOR_PASS || '';
const ESCALATION_ID = process.env.V2_E2E_ESCALATION_ID || '';

test.describe('Escalation Hierarchy V2 — Director Dashboard & Detail', () => {
  test.skip(!DIRECTOR_USER || !DIRECTOR_PASS, 'Set V2_E2E_DIRECTOR_USER and V2_E2E_DIRECTOR_PASS to run against the isolated V2 server.');

  test('renders Hierarchy V2 overview and detail cleanly on desktop and mobile', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', (r) => {
      if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url()}`);
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE_URL}/login`);
    await page.getByLabel('Username').fill(DIRECTOR_USER);
    await page.getByLabel('Password', { exact: true }).fill(DIRECTOR_PASS);
    await page.getByRole('button', { name: /sign in|log in/i }).click();
    await page.waitForURL((u) => !u.pathname.includes('/login'));

    await page.goto(`${BASE_URL}/escalations`);
    const ovStatus = await page.evaluate(async () => (await fetch('/api/escalations/hierarchy-v2/overview')).status);
    expect(ovStatus).toBe(200);
    await expect(page.getByText(/Escalation Hierarchy V2/i)).toBeVisible();
    await expect(page.getByText(/L1 Pending:/i)).toBeVisible();
    await expect(page.getByText(/L2 Pending:/i)).toBeVisible();
    await expect(page.getByText(/L3 Pending:/i)).toBeVisible();
    await expect(page.getByText('ESC-V2E-101').first()).toBeVisible();
    await expect(page.getByText('ESC-V2E-102').first()).toBeVisible();
    await expect(page.getByText('ESC-V2E-103').first()).toBeVisible();
    await page.screenshot({ path: 'verification/hierarchy-v2-dashboard-desktop.png', fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: 'verification/hierarchy-v2-dashboard-mobile.png', fullPage: true });

    if (ESCALATION_ID) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${BASE_URL}/escalations/${ESCALATION_ID}`);
      await expect(page.getByText(/Hierarchy V2 Status/i)).toBeVisible();
      await page.screenshot({ path: 'verification/hierarchy-v2-detail-desktop.png', fullPage: true });
    }

    expect(errors).toEqual([]);
  });
});
