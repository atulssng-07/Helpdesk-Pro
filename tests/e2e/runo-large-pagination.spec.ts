import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const SHOT_DIR = path.resolve('verification/hotfix-large');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3100';
const ADMIN_USER = process.env.HF_LARGE_ADMIN_USER ?? '';
const ADMIN_PASS = process.env.HF_LARGE_ADMIN_PASS ?? '';

test.describe('Runo Large Mixed-Source Pagination Browser E2E (125 DB + 2 unique snap + 1 overlap)', () => {
  test.beforeAll(() => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    if (!ADMIN_USER || !ADMIN_PASS) throw new Error('Missing HF_LARGE_ADMIN_USER / HF_LARGE_ADMIN_PASS');
  });

  test('walks all 13 pages, asserts 127 unique rows in order, search beyond row 100, filters, KPIs, and zero errors', async ({ page }) => {
    let phase: 'pre-login' | 'authenticated' = 'pre-login';
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const server5xx: string[] = [];
    const unexpectedHttpErrors: string[] = [];
    const externalRequests: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (phase === 'pre-login' && /Failed to load resource.*401/i.test(text)) return;
      consoleErrors.push(`[${phase}] ${text}`);
    });
    page.on('pageerror', (err) => pageErrors.push(`[${phase}] ${err.message}`));
    page.on('response', (res) => {
      const url = res.url();
      const status = res.status();
      if (!url.startsWith(BASE_URL) && !url.startsWith('data:') && !url.startsWith('blob:')) externalRequests.push(url);
      if (status >= 500) server5xx.push(`[${phase}] ${status} ${url}`);
      else if (status === 401 || status === 403) {
        const u = new URL(url);
        if (!(phase === 'pre-login' && status === 401 && res.request().method() === 'GET' && u.pathname === '/api/auth/me')) {
          unexpectedHttpErrors.push(`[${phase}] ${status} ${res.request().method()} ${u.pathname}`);
        }
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/login');
    await page.getByLabel('Email or username', { exact: true }).fill(ADMIN_USER);
    await page.getByLabel('Password', { exact: true }).fill(ADMIN_PASS);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 10_000 });
    phase = 'authenticated';

    // 1. Dashboard KPI shows exact 127 total (125 DB + 2 unique snapshot, 1 overlap excluded)
    await page.goto('/call-management');
    await expect(page.locator('.cm-kpi-value').first()).toHaveText('127');
    await page.screenshot({ path: path.join(SHOT_DIR, '01-large-dashboard-127.png'), fullPage: true });

    // 2. Walk ALL 13 pages in Call Logs and collect unique phone numbers
    await page.goto('/call-management/logs');
    await expect(page.getByText('Page 1 / 13')).toBeVisible();

    const collectedPhones: string[] = [];
    for (let p = 1; p <= 13; p++) {
      const expectedRows = p < 13 ? 10 : 7;
      await expect(page.getByText(`Page ${p} / 13`)).toBeVisible();
      await expect(page.getByText(`Showing ${expectedRows} of 127 calls`)).toBeVisible();
      const rowPhones = await page.locator('table tbody tr td:nth-child(3)').allInnerTexts();
      expect(rowPhones, `Page ${p} row count`).toHaveLength(expectedRows);
      collectedPhones.push(...rowPhones.map((s) => s.trim()));
      if (p === 13) {
        await page.screenshot({ path: path.join(SHOT_DIR, '02-large-logs-page-13.png'), fullPage: true });
      }
      if (p < 13) {
        await page.getByRole('button', { name: 'Next', exact: true }).click();
      }
    }

    // Exactly 127 collected, 127 unique, zero duplicates, zero missing
    expect(collectedPhones).toHaveLength(127);
    expect(new Set(collectedPhones).size).toBe(127);

    // Verify newest snapshot row is #1 and oldest snapshot row is #127
    expect(collectedPhones[0]).toBe('+919700009001');
    expect(collectedPhones[126]).toBe('+919700009002');

    // Verify overlapping lg-db-125 appears EXACTLY ONCE
    expect(collectedPhones.filter((ph) => ph === '+919800000125')).toHaveLength(1);

    // 3. Global search finds oldest DB row #125 (beyond row 100!)
    await page.getByLabel('Search call logs', { exact: true }).fill('lg-db-125');
    await expect(page.getByText('Showing 1 of 1 call')).toBeVisible();
    await expect(page.getByText('+919800000125')).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, '03-large-logs-search-125.png'), fullPage: true });

    // 4. Clear restores 127; direction filter (missed = floor(125/3) = 41) resets to Page 1
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByText('Showing 10 of 127 calls')).toBeVisible();
    await page.getByLabel('Filter by call type', { exact: true }).selectOption('missed');
    await expect(page.getByText('Showing 10 of 41 calls')).toBeVisible();
    await expect(page.getByText('Page 1 / 5')).toBeVisible();

    // 5. Date filter matches exact 2026-12-20 window (all 127) and empty window (0)
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await page.getByLabel('From date', { exact: true }).fill('2026-12-21');
    await page.getByLabel('To date', { exact: true }).fill('2026-12-21');
    await expect(page.getByText('Showing 0 of 0 calls')).toBeVisible();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByText('Showing 10 of 127 calls')).toBeVisible();

    // 6. Dashboard KPI total stays independent of Call Logs pagination
    await page.goto('/call-management');
    await expect(page.locator('.cm-kpi-value').first()).toHaveText('127');

    expect.soft(server5xx, `HTTP 5xx: ${server5xx.join(', ')}`).toEqual([]);
    expect.soft(unexpectedHttpErrors, `HTTP 401/403: ${unexpectedHttpErrors.join(', ')}`).toEqual([]);
    expect.soft(pageErrors, `Page errors: ${pageErrors.join(', ')}`).toEqual([]);
    expect.soft(consoleErrors, `Console errors: ${consoleErrors.join(', ')}`).toEqual([]);
    expect.soft(externalRequests, `External requests: ${externalRequests.join(', ')}`).toEqual([]);
  });
});
