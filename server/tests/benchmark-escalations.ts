/**
 * Read-only performance & EXPLAIN (ANALYZE, BUFFERS) check for Escalation Matrix queries.
 * Strictly restricted to the approved isolated *_test database via assertTestDatabase.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDatabase } from '../src/db/client.js';
import { assertTestDatabase } from './test-db.js';
import { escalationDashboard, listEscalations, type Viewer } from '../src/escalations/escalations.service.js';
import type { Access } from '../src/auth/permissions.js';

const testUrl = process.env.TEST_DATABASE_URL ?? '';
if (!testUrl) throw new Error('TEST_DATABASE_URL is required.');
const dbInfo = assertTestDatabase(testUrl);

const adminViewer: Viewer = {
  userId: 1,
  access: { roles: ['Admin'], isAdmin: true, perms: {}, levels: {}, noRead: {}, noWrite: {} } as Access,
};

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
  return {
    samples: sorted.length,
    coldMs: Number((samples[0] ?? 0).toFixed(2)),
    medianMs: Number(median.toFixed(2)),
    p95Ms: Number(p95.toFixed(2)),
  };
}

async function measure(fn: () => Promise<unknown>, iterations = 10) {
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  return stats(samples);
}

async function main() {
  const { db, pool } = createDatabase(testUrl);
  try {
    const live = (await pool.query<{ db: string; usr: string; super: boolean }>(
      `select current_database() as db, current_user as usr, r.rolsuper as super from pg_roles r where r.rolname = current_user`,
    )).rows[0];
    if (!live || live.db !== dbInfo.databaseName || live.usr !== dbInfo.roleName || live.super) {
      throw new Error('Live PostgreSQL identity check failed.');
    }

    const rowCounts = (await pool.query<{ escalations: number; deliveries: number; rules: number }>(
      `select (select count(*)::int from escalations) as escalations,
              (select count(*)::int from escalation_deliveries) as deliveries,
              (select count(*)::int from escalation_rules) as rules`,
    )).rows[0]!;

    const today = new Date().toISOString().slice(0, 10);
    const report = {
      executedAt: new Date().toISOString(),
      database: live.db,
      dataset: rowCounts,
      timings: {
        dashboardUnfiltered: await measure(() => escalationDashboard(db, {}, adminViewer, 'Asia/Kolkata')),
        dashboardDateRange: await measure(() => escalationDashboard(db, { from: today, to: today }, adminViewer, 'Asia/Kolkata')),
        listActive: await measure(() => listEscalations(db, { activeOnly: 'true', page: '1', pageSize: '25' }, adminViewer)),
        listHistory: await measure(() => listEscalations(db, { status: 'RESOLVED', page: '1', pageSize: '25' }, adminViewer)),
      },
      plans: {
        activeList: (await pool.query(`explain (analyze, buffers) select id from escalations where status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') order by breached_at desc, id desc limit 25`)).rows.map((r) => r['QUERY PLAN']),
        trendCreated: (await pool.query(`explain (analyze, buffers) select to_char(created_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, count(*)::int from escalations group by 1`)).rows.map((r) => r['QUERY PLAN']),
        deliveryQueue: (await pool.query(`explain (analyze, buffers) select id from escalation_deliveries where status = 'PENDING' and (next_retry_at is null or next_retry_at <= now()) order by id limit 25`)).rows.map((r) => r['QUERY PLAN']),
      },
    };

    const outDir = path.resolve('verification/escalations');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'perf-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ ok: true, dataset: rowCounts, timings: report.timings }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
