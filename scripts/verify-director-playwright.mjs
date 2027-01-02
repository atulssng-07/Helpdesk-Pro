import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = 'http://127.0.0.1:3300';
const OUT_DIR = path.resolve('docs/director-command-centre/screenshots');
const USER = process.env.DIRECTOR_STAGE_USER || 'director.stage';
const PASS = process.env.DIRECTOR_STAGING_PASSWORD || 'DirStage#2027!';

fs.mkdirSync(OUT_DIR, { recursive: true });

const viewports = [
  { name: 'desktop-1440x900', width: 1440, height: 900 },
  { name: 'tablet-768x1024', width: 768, height: 1024 },
  { name: 'mobile-390x844', width: 390, height: 844 },
];

let browser;
for (const opts of [{ headless: true }, { headless: true, channel: 'chrome' }, { headless: true, channel: 'msedge' }]) {
  try {
    browser = await chromium.launch(opts);
    console.log(`[PLAYWRIGHT] Launched browser with ${JSON.stringify(opts)}`);
    break;
  } catch { /* try next */ }
}
if (!browser) throw new Error('No Playwright browser available (run npx playwright install chromium).');
const errors = [];

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));

  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.fill('input[name="username"], input[type="text"]', USER);
  await page.fill('input[name="password"], input[type="password"]', PASS);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });

  const t0 = Date.now();
  await page.goto(`${BASE_URL}/home?view=director&preset=last_month`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Director Command Centre' }).waitFor({ timeout: 15000 });
  const renderMs = Date.now() - t0;
  console.log(`[PLAYWRIGHT] /home?view=director&preset=last_month loaded in ${renderMs}ms`);

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    const filePath = path.join(OUT_DIR, `director-${vp.name}.png`);
    await page.screenshot({ path: filePath, fullPage: true });
    console.log(`[PLAYWRIGHT] ${vp.name}: saved ${filePath} | horizontalOverflow=${overflow}`);
  }

  // Phase 6 — Fullscreen Office TV Recognition Display (Landscape + Portrait)
  await page.goto(`${BASE_URL}/recognition-display`, { waitUntil: 'networkidle' });
  for (const vp of [
    { name: 'tv-landscape-1920x1080', width: 1920, height: 1080 },
    { name: 'tv-portrait-1080x1920', width: 1080, height: 1920 },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(250);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    const filePath = path.join(OUT_DIR, `${vp.name}.png`);
    await page.screenshot({ path: filePath, fullPage: false });
    console.log(`[PLAYWRIGHT] ${vp.name}: saved ${filePath} | horizontalOverflow=${overflow}`);
  }

  if (errors.length) {
    console.log(`[PLAYWRIGHT] Browser errors (${errors.length}):`);
    for (const e of errors) console.log('  - ' + e);
  } else {
    console.log('[PLAYWRIGHT] Zero console/page errors.');
  }
} finally {
  await browser.close();
}
