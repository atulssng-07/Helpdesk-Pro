import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:3300';
const OUT_DIR = path.resolve('docs/director-command-centre/screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });

const SLUGS = [
  'overview',
  'action-centre',
  'executive-alerts',
  'financial-overview',
  'receivables',
  'profitability',
  'financial-documents',
  'runo-calls',
  'conversion-funnel',
  'customer-feedback',
  'work-orders',
  'sla-performance',
  'amc-warranty',
  'engineer-performance',
  'employee-scorecards',
  'recognition',
  'integration-health',
];

async function run() {
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const errors = [];
  const server500s = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });
    page.on('response', (res) => {
      if (res.status() >= 500) server500s.push(`${res.status()} ${res.url()}`);
    });

    // Login
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    await page.fill('input[name="username"], input[type="text"]', 'director.stage');
    await page.fill('input[name="password"], input[type="password"]', process.env.DIRECTOR_STAGING_PASSWORD || 'DirStage#2027!');
    await Promise.all([
      page.waitForURL((u) => !u.pathname.includes('/login')),
      page.click('button[type="submit"]'),
    ]);

    // 1. Capture Executive Overview at 1920x1080, 1440x900, 768x1024, 390x844
    const viewports = [
      { name: 'phase8a-overview-1920x1080.png', width: 1920, height: 1080 },
      { name: 'phase8a-overview-1440x900.png', width: 1440, height: 900 },
      { name: 'phase8a-overview-768x1024.png', width: 768, height: 1024 },
      { name: 'phase8a-overview-390x844.png', width: 390, height: 844 },
    ];

    await page.goto(`${BASE}/home?view=director&preset=last_month`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(450);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      const outPath = path.join(OUT_DIR, vp.name);
      await page.screenshot({ path: outPath, fullPage: true });
      console.log(`[PHASE8A] ${vp.name}: saved | horizontalOverflow=${overflow}`);
    }

    // 2. Verify all 17 dedicated dashboards render cleanly at 1440x900
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const slug of SLUGS) {
      const url = slug === 'overview'
        ? `${BASE}/home?view=director&preset=last_month`
        : `${BASE}/home?view=director&page=${slug}&preset=last_month`;
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.waitForTimeout(350);
      const check = await page.evaluate(() => ({
        title: document.querySelector('.dir-title')?.textContent?.trim() || '',
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      }));
      console.log(`[DASHBOARD] ${slug.padEnd(22)} | title="${check.title}" | overflow=${check.overflow}`);
    }

    console.log(`[PHASE8A] 500s=${server500s.length} | consoleErrors=${errors.length}`);
    if (server500s.length) {
      console.error('SERVER 500s:', server500s);
      process.exitCode = 1;
    }
    if (errors.length) console.log('Console errors:', errors);
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
