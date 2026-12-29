import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SHOTS = path.resolve('verification/escalations');
const ADMIN_USER = process.env.E2E_ADMIN_USER ?? '';
const ADMIN_PASS = process.env.E2E_ADMIN_PASS ?? '';
const DIRECTOR_USER = process.env.E2E_DIRECTOR_USER ?? ADMIN_USER;
const DIRECTOR_PASS = process.env.E2E_DIRECTOR_PASS ?? ADMIN_PASS;
const RESTRICTED_USER = process.env.E2E_RESTRICTED_USER ?? '';
const RESTRICTED_PASS = process.env.E2E_RESTRICTED_PASS ?? '';
const LIFECYCLE_ESC_ID = process.env.E2E_LIFECYCLE_ESC_ID ?? '';
const CANCEL_ESC_ID = process.env.E2E_CANCEL_ESC_ID ?? '';
const TICKET_ID = process.env.E2E_TICKET_ID ?? '';
const CALL_ID = process.env.E2E_CALL_ID ?? '';
const COORD_ID = process.env.E2E_COORD_ID ?? '';

test.beforeAll(() => {
  fs.mkdirSync(SHOTS, { recursive: true });
});

async function login(page: Page, username: string, password: string) {
  await page.goto('/login');
  await page.locator('input[type="text"], input[name="username"]').first().fill(username);
  await page.locator('input[type="password"]').first().fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 10_000 });
}

test.describe('Escalation Matrix Phase 5.3 E2E (isolated server only)', () => {
  test.skip(!DIRECTOR_USER || !DIRECTOR_PASS, 'Set E2E_DIRECTOR_USER/E2E_DIRECTOR_PASS (or E2E_ADMIN_USER/PASS) against an isolated test server.');

  test('verifies dashboard, filters, active/history, settings, monitoring, integrations, responsive views & screenshots', async ({ page }) => {
    let phase: 'pre-login' | 'authenticated' = 'pre-login';
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const unexpectedHttpErrors: string[] = [];
    const expectedBootstrap401s: string[] = [];

    page.on('pageerror', (err) => {
      pageErrors.push(`${phase}: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // Narrowly allow the single browser-emitted resource message caused by the
      // expected unauthenticated GET /api/auth/me probe on /login.
      if (phase === 'pre-login' && /Failed to load resource.*401/i.test(text)) {
        return;
      }
      consoleErrors.push(`[${phase}] ${text}`);
    });
    page.on('response', (res) => {
      const status = res.status();
      if (status < 400) return;
      const urlObj = new URL(res.url());
      const method = res.request().method();
      const entry = `[${phase}] ${status} ${method} ${urlObj.pathname}`;
      if (phase === 'pre-login' && status === 401 && method === 'GET' && urlObj.pathname === '/api/auth/me') {
        expectedBootstrap401s.push(entry);
        return;
      }
      if (status === 401 || status === 403 || status >= 500) {
        unexpectedHttpErrors.push(entry);
      }
    });

    await login(page, DIRECTOR_USER, DIRECTOR_PASS);
    phase = 'authenticated';

    // 1. Director dashboard desktop (wait until data finishes loading)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/escalations');
    await expect(page.getByRole('heading', { name: 'Management Escalation Dashboard' })).toBeVisible();
    await expect(page.getByText('Pending Acknowledgement Aging')).toBeVisible();
    await expect(page.getByText('Created vs Resolved Trend')).toBeVisible();
    const customerSelect = page.getByRole('combobox', { name: 'Customer', exact: true });
    const siteSelect = page.getByRole('combobox', { name: 'Site', exact: true });
    await expect(customerSelect).toBeVisible();
    await expect(siteSelect).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, '01-dashboard-desktop.png'), fullPage: true });

    // 2. Dashboard with customer-dependent site & level filters applied + reset
    await customerSelect.selectOption({ label: 'E2E Synthetic Hospital' });
    await siteSelect.selectOption({ label: 'Main Campus AV Wing' });
    await page.getByRole('combobox', { name: 'Level', exact: true }).selectOption('L2');
    await expect(page.getByText('L2 Direct').first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, '02-dashboard-filtered.png'), fullPage: true });
    await page.getByRole('button', { name: 'Reset' }).click();
    await expect(customerSelect).toHaveValue('');
    await expect(siteSelect).toHaveValue('');

    // 3. Active escalations (must NOT include terminal RESOLVED or CANCELLED records)
    await page.goto('/escalations/active');
    await expect(page.getByRole('heading', { name: 'Active Escalations' })).toBeVisible();
    await expect(page.getByText('ESC-E2E-1001')).toBeVisible();
    await expect(page.getByText('ESC-E2E-1004')).toHaveCount(0);
    await expect(page.getByText('ESC-E2E-1005')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, '03-active-escalations.png'), fullPage: true });

    // 4. Escalation history
    await page.goto('/escalations/history');
    await expect(page.getByRole('heading', { name: 'Escalation History' })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, '04-escalation-history.png'), fullPage: true });

    // 5. Escalation detail + lifecycle actions (when seeded IDs are supplied)
    if (LIFECYCLE_ESC_ID) {
      await page.goto(`/escalations/${LIFECYCLE_ESC_ID}`);
      await expect(page.getByRole('heading', { name: 'Escalation Details' })).toBeVisible();
      await page.screenshot({ path: path.join(SHOTS, '05-escalation-detail.png'), fullPage: true });

      // Acknowledge
      const ackBtn = page.getByRole('button', { name: 'Acknowledge Escalation' });
      if (await ackBtn.isVisible()) {
        await ackBtn.click();
        await expect(page.getByRole('status')).toContainText(/acknowledged/i);
      }

      // Add management instruction with XSS payload — verify rendered as escaped plain text
      const xssNote = '<img src=x onerror=window.__xss=1> Prioritize ICU screen replacement.';
      await page.getByPlaceholder('Management instruction…').fill(xssNote);
      await page.getByLabel('Mark IN_PROGRESS').check();
      await page.screenshot({ path: path.join(SHOTS, '06-management-instruction.png'), fullPage: true });
      await page.getByRole('button', { name: 'Add Instruction' }).click();
      await expect(page.getByRole('status')).toContainText(/Instruction recorded/i);
      expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? 0)).toBe(0);

      // Assign responsibility
      if (COORD_ID) {
        await page.getByPlaceholder('Assign User ID').fill(COORD_ID);
        await page.getByRole('button', { name: 'Assign Responsibility' }).click();
        await expect(page.getByRole('status')).toContainText(/assigned/i);
      }

      // Resolve escalation (accept confirm dialog)
      await page.getByPlaceholder('Resolution note (min 5 chars)…').fill('Management verified replacement ETA with vendor.');
      await page.screenshot({ path: path.join(SHOTS, '07-assignment-resolution.png'), fullPage: true });
      page.once('dialog', (d) => d.accept());
      await page.getByRole('button', { name: 'Resolve Escalation' }).click();
      await expect(page.getByRole('status')).toContainText(/resolved/i);

      // Mobile escalation detail screenshot (fresh navigation so sidebar drawer is settled/closed)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/escalations/${LIFECYCLE_ESC_ID}`);
      await expect(page.getByRole('heading', { name: 'Escalation Details' })).toBeVisible();
      await page.screenshot({ path: path.join(SHOTS, '14-mobile-escalation-detail.png'), fullPage: true });
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    // Cancel separate escalation if seeded
    if (CANCEL_ESC_ID) {
      await page.goto(`/escalations/${CANCEL_ESC_ID}`);
      await expect(page.getByRole('heading', { name: 'Escalation Details' })).toBeVisible();
      await page.getByPlaceholder('Cancellation reason (min 5 chars)…').fill('Cancelled in E2E lifecycle verification.');
      page.once('dialog', (d) => d.accept());
      await page.getByRole('button', { name: 'Cancel Escalation' }).click();
      await expect(page.getByRole('status')).toContainText(/cancelled/i);
    }

    // 8. Escalation rule settings + dry-run preview
    await page.goto('/settings/escalations');
    await expect(page.getByRole('heading', { name: 'Escalation Matrix Settings' })).toBeVisible();
    await page.getByRole('button', { name: 'Dry-Run Preview' }).click();
    await expect(page.getByRole('status')).toContainText(/dry-run preview/i);
    await page.screenshot({ path: path.join(SHOTS, '08-escalation-settings.png'), fullPage: true });

    // 9. Monitoring dashboard
    await page.goto('/escalations/monitoring');
    await expect(page.getByRole('heading', { name: /Escalation Scheduler/i })).toBeVisible();
    await expect(page.getByText('Failed / Ambiguous')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, '09-monitoring-dashboard.png'), fullPage: true });

    // 10. Ticket Detail integration (wait for load; confirm underlying ticket remains accessible)
    if (TICKET_ID) {
      await page.goto(`/tickets/${TICKET_ID}`);
      await expect(page.getByText('ICU Display Outage').first()).toBeVisible();
      await expect(page.getByText(/Escalation/i).first()).toBeVisible();
      await page.screenshot({ path: path.join(SHOTS, '10-ticket-detail-integration.png'), fullPage: true });
    }

    // 11. Service Call Detail integration (wait for load)
    if (CALL_ID) {
      await page.goto(`/calls/${CALL_ID}`);
      await expect(page.getByText('Missed Scheduled PM Visit').first()).toBeVisible();
      await expect(page.getByText(/Escalation/i).first()).toBeVisible();
      await page.screenshot({ path: path.join(SHOTS, '11-service-call-integration.png'), fullPage: true });
    }

    // 12. Command Centre integration
    await page.goto('/home');
    await page.screenshot({ path: path.join(SHOTS, '12-command-centre-integration.png'), fullPage: true });

    // 13. Responsive viewport checks across 1440 / 1280 / 1024 / 768 / 390 / 360
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 1280, height: 800 },
      { width: 1024, height: 768 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
      { width: 360, height: 740 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/escalations');
      await expect(page.getByRole('heading', { name: 'Management Escalation Dashboard' })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      expect(overflow, `Horizontal overflow at ${vp.width}x${vp.height}`).toBe(false);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/escalations');
    await expect(page.getByText('Pending Acknowledgement Aging')).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, '13-mobile-dashboard.png'), fullPage: true });

    expect(pageErrors, `Unhandled page errors: ${pageErrors.join(' | ')}`).toEqual([]);
    expect(unexpectedHttpErrors, `Unexpected HTTP 401/403/5xx: ${unexpectedHttpErrors.join(', ')}`).toEqual([]);
    expect(consoleErrors, `Unexpected browser console errors: ${consoleErrors.join(' | ')}`).toEqual([]);
    expect(expectedBootstrap401s.length).toBeLessThanOrEqual(1);
  });

  test('denies restricted users from escalation dashboard and monitoring routes', async ({ page }) => {
    test.skip(!RESTRICTED_USER || !RESTRICTED_PASS, 'Set E2E_RESTRICTED_USER and E2E_RESTRICTED_PASS.');
    await login(page, RESTRICTED_USER, RESTRICTED_PASS);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/escalations');
    await expect(page.getByRole('alert')).toContainText(/do not have permission/i);
    await page.screenshot({ path: path.join(SHOTS, '15-restricted-user-navigation.png'), fullPage: true });
    await page.goto('/escalations/monitoring');
    await expect(page.getByRole('alert')).toContainText(/Not permitted/i);
  });
});
