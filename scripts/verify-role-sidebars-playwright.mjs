import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:3300';
const OUT_DIR = path.resolve('docs/director-command-centre/screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });
const PASS = process.env.DIRECTOR_STAGING_PASSWORD || 'DirStage#2027!';

const ACCOUNTS = [
  { key: 'director', username: 'director.stage', expectUrl: '/home?view=director', shot: 'sidebar-director-1440x900.png' },
  { key: 'admin', username: 'admin.stage', expectUrl: '/home', shot: 'sidebar-admin-1440x900.png' },
  { key: 'manager', username: 'manager.stage', expectUrl: '/home', shot: 'sidebar-manager-1440x900.png' },
  { key: 'engineer', username: 'eng1.stage', expectUrl: '/my-jobs', shot: 'sidebar-engineer-1440x900.png' },
];

async function run() {
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const server500s = [];

  try {
    for (const acc of ACCOUNTS) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      page.on('response', (res) => {
        if (res.status() >= 500) server500s.push(`[${acc.key}] ${res.status()} ${res.url()}`);
      });

      await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
      await page.fill('input[name="username"], input[type="text"]', acc.username);
      await page.fill('input[name="password"], input[type="password"]', PASS);
      await Promise.all([
        page.waitForURL((u) => !u.pathname.includes('/login')),
        page.click('button[type="submit"]'),
      ]);
      await page.waitForLoadState('networkidle');
      if (acc.key === 'director') {
        await page.waitForSelector('.dir-kpi-grid', { timeout: 10000 }).catch(() => undefined);
      }
      await page.waitForTimeout(500);

      const finalUrl = page.url().replace(BASE, '');
      const sidebarGroups = await page.evaluate(() => {
        const titles = [...document.querySelectorAll('.sidebar-title, .dir-nav-group-btn')].map((el) => el.textContent?.trim() || '');
        const hasDirectorNav = document.querySelectorAll('.dir-nav-group-btn').length > 0;
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        return { titles, hasDirectorNav, overflow };
      });

      const outPath = path.join(OUT_DIR, acc.shot);
      await page.screenshot({ path: outPath, fullPage: false });
      console.log(`[ROLE ${acc.key.toUpperCase().padEnd(8)}] url="${finalUrl}" | directorNav=${sidebarGroups.hasDirectorNav} | overflow=${sidebarGroups.overflow} | groups=${JSON.stringify(sidebarGroups.titles)}`);

      if (acc.key === 'director' && (!finalUrl.includes('view=director') || !sidebarGroups.hasDirectorNav)) {
        throw new Error(`Director did not land on dedicated Director navigation: ${finalUrl}`);
      }
      if (acc.key !== 'director' && sidebarGroups.hasDirectorNav) {
        throw new Error(`${acc.key} unexpectedly received Director-only sidebar!`);
      }

      // Verify Director can expand Operational Workspace & access an existing operational route (/tickets)
      if (acc.key === 'director') {
        await page.click('button.dir-nav-group-btn:has-text("Operational Workspace")');
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(OUT_DIR, 'sidebar-director-ops-expanded-1440x900.png'), fullPage: false });
        const hasOpsLink = await page.locator('.sidebar a[href="/tickets"]').count();
        console.log(`[DIRECTOR OPS] Operational Workspace expanded | Work Orders link visible=${hasOpsLink > 0}`);
      }

      await context.close();
    }

    console.log(`[ROLE CHECK] 500s=${server500s.length}`);
    if (server500s.length) {
      console.error('SERVER 500s:', server500s);
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
