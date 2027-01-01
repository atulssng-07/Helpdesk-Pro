import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const SHOT_DIR = path.resolve('verification/hotfix');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3100';
const ADMIN_USER = process.env.HF_ADMIN_USER ?? '';
const ADMIN_PASS = process.env.HF_ADMIN_PASS ?? '';
const EMP1_USER = process.env.HF_EMP1_USER ?? '';
const EMP1_PASS = process.env.HF_EMP1_PASS ?? '';
const EMP1_ID = process.env.HF_EMP1_ID ?? '';
const EMP2_ID = process.env.HF_EMP2_ID ?? '';

async function login(page: import('@playwright/test').Page, username: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email or username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 10_000 });
}

test.describe('Runo Admin Aggregate Snapshot RBAC Browser E2E', () => {
  test.beforeAll(() => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    if (!ADMIN_USER || !ADMIN_PASS || !EMP1_USER || !EMP1_PASS || !EMP1_ID || !EMP2_ID) {
      throw new Error('Missing required HF_* E2E environment variables.');
    }
  });

  test('Admin default aggregate shows all mapped employees, individual filter switches cleanly, zero errors', async ({ page }) => {
    let phase: 'pre-login' | 'authenticated' = 'pre-login';
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const server5xx: string[] = [];
    const unexpectedHttpErrors: string[] = [];
    const expectedBootstrap401s: string[] = [];
    const externalRequests: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // Narrowly allow only the browser-emitted resource message from the expected
      // pre-login unauthenticated GET /api/auth/me session probe on /login.
      if (phase === 'pre-login' && /Failed to load resource.*401/i.test(text)) {
        return;
      }
      consoleErrors.push(`[${phase}] ${text}`);
    });
    page.on('pageerror', (err) => pageErrors.push(`[${phase}] ${err.message}`));
    page.on('response', (res) => {
      const url = res.url();
      const status = res.status();
      if (!url.startsWith(BASE_URL) && !url.startsWith('data:') && !url.startsWith('blob:')) {
        externalRequests.push(url);
      }
      if (status >= 500) {
        server5xx.push(`[${phase}] ${status} ${url}`);
      } else if (status === 401 || status === 403) {
        const urlObj = new URL(url);
        const method = res.request().method();
        if (phase === 'pre-login' && status === 401 && method === 'GET' && urlObj.pathname === '/api/auth/me') {
          expectedBootstrap401s.push(`${method} ${urlObj.pathname}`);
        } else {
          unexpectedHttpErrors.push(`[${phase}] ${status} ${method} ${urlObj.pathname}`);
        }
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, ADMIN_USER, ADMIN_PASS);
    phase = 'authenticated';

    // 1. Admin default dashboard aggregates Emp 1 (3 calls, 180s) + Emp 2 (2 calls, 210s) = 5 calls, 6m 30s
    await page.goto('/call-management');
    await expect(page.locator('.cm-kpi-value').first()).toHaveText('5');
    await expect(page.locator('.cm-kpi-value').nth(4)).toHaveText('6m 30s');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-admin-dashboard-aggregate-5.png'), fullPage: true });

    // 2. Filter to Emp 1 (3 calls, 3m 00s)
    const empSelect = page.getByRole('combobox', { name: 'Filter by employee', exact: true });
    await empSelect.selectOption(EMP1_ID);
    await expect(page.locator('.cm-kpi-value').first()).toHaveText('3');
    await expect(page.locator('.cm-kpi-value').nth(4)).toHaveText('3m 00s');
    await expect(page.getByText('+919800001001')).toBeVisible();
    await expect(page.getByText('+919800002001')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-admin-dashboard-emp1.png'), fullPage: true });

    // 3. Switch to Emp 2 (2 calls, 3m 30s) with zero stale Emp 1 rows
    await empSelect.selectOption(EMP2_ID);
    await expect(page.locator('.cm-kpi-value').first()).toHaveText('2');
    await expect(page.locator('.cm-kpi-value').nth(4)).toHaveText('3m 30s');
    await expect(page.getByText('+919800002001')).toBeVisible();
    await expect(page.getByText('+919800001001')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-admin-dashboard-emp2.png'), fullPage: true });

    // 4. Call Logs default aggregate = 5 calls, date filter + search work accurately
    await page.goto('/call-management/logs');
    await expect(page.getByText('Showing 5 of 5 calls')).toBeVisible();
    await page.getByLabel('From date', { exact: true }).fill('2026-12-21');
    await page.getByLabel('To date', { exact: true }).fill('2026-12-21');
    await expect(page.getByText('Showing 1 of 1 call')).toBeVisible();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByText('Showing 5 of 5 calls')).toBeVisible();
    await page.getByLabel('Search call logs', { exact: true }).fill('9800001003');
    await expect(page.getByText('Showing 1 of 1 call')).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, '04-admin-logs-filtered.png'), fullPage: true });

    // 5. Escalation Dashboard & Error Management load cleanly
    await page.goto('/escalations');
    await expect(page.getByRole('heading', { name: /Escalation/i }).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, '05-admin-escalations.png'), fullPage: true });

    await page.goto('/system/error-logs');
    await expect(page).toHaveURL(/\/system\/error-logs$/);
    await expect(page.getByRole('link', { name: 'Error Management settings', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Errors by Module', exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, '06-admin-error-logs.png'), fullPage: true });

    expect.soft(server5xx, `Unexpected HTTP 5xx responses: ${server5xx.join(', ')}`).toEqual([]);
    expect.soft(unexpectedHttpErrors, `Unexpected HTTP 401/403 responses: ${unexpectedHttpErrors.join(', ')}`).toEqual([]);
    expect.soft(pageErrors, `Page errors: ${pageErrors.join(', ')}`).toEqual([]);
    expect.soft(consoleErrors, `Console errors: ${consoleErrors.join(', ')}`).toEqual([]);
    expect.soft(externalRequests, `Unexpected external requests: ${externalRequests.join(', ')}`).toEqual([]);
    expect(expectedBootstrap401s.length, 'Expected pre-login /api/auth/me 401 probe to be recorded safely').toBeLessThanOrEqual(2);
  });

  test('Non-admin sees only own snapshot and gets HTTP 403 on foreign userId', async ({ page }) => {
    await login(page, EMP1_USER, EMP1_PASS);
    await page.goto('/call-management');
    await expect(page.locator('.cm-kpi-value').first()).toHaveText('3');
    await expect(page.getByText('+919800001001')).toBeVisible();
    await expect(page.getByText('+919800002001')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOT_DIR, '07-nonadmin-own-dashboard.png'), fullPage: true });

    const crossStatus = await page.evaluate(async (targetId) => {
      const r = await fetch(`/api/runo/snapshot?userId=${encodeURIComponent(targetId)}`);
      return r.status;
    }, EMP2_ID);
    expect(crossStatus).toBe(403);
  });
});
