/**
 * Controlled historical Runo call-log backfill CLI.
 * - Imports actual company call records from RUNO_HISTORY_START_DATE (default 2026-12-19) through yesterday (T-1).
 * - Uses SharedRunoBudget + assertConnectedLiveBudgetDatabase() + pg_try_advisory_lock.
 * - Preserves unmapped company calls (never creates HelpDesk users or employee mappings).
 * - Supports --dry-run (default safe inspection: zero Runo API calls, zero DB writes).
 * - Never prints credentials, API keys, or connection URLs.
 */
import { loadConfig } from '../config.js';
import { createDatabase } from '../db/client.js';
import { assertConnectedLiveBudgetDatabase } from './budget-db.js';
import { SharedRunoBudget } from './budget.js';
import { historicalDateWindow, runHistoricalRunoSync } from './historical-sync.js';
import { ControlledRunoSynchronizer } from './manual-sync.js';
import { createPgAdvisoryLock, yesterdayInTimezone } from './scheduler.js';
import { createLiveRunoClient } from './transport.js';

const args = process.argv.slice(2);
const execute = args.includes('--execute');
const dryRun = !execute || args.includes('--dry-run');

function daysBetweenInclusive(fromDate: string, toDate: string): number {
  const start = Date.parse(`${fromDate}T00:00:00Z`);
  const end = Date.parse(`${toDate}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return 1;
  return Math.min(31, Math.floor((end - start) / 86_400_000) + 1);
}

const config = loadConfig();
const budgetUrl = (process.env.RUNO_BUDGET_DATABASE_URL ?? '').trim();
const startDate = config.runo.historyStartDate || '2026-12-19';
const endDate = yesterdayInTimezone(Date.now(), config.timezone);
const catchUpDays = daysBetweenInclusive(startDate, endDate);
const plannedDates = historicalDateWindow(Date.now(), catchUpDays, config.timezone).filter((d) => d >= startDate);

console.log(JSON.stringify({
  mode: dryRun ? 'dry-run' : 'execute',
  apiBase: config.runo.base,
  runoEnabled: config.runo.enabled,
  autoSync: config.runo.autoSync,
  apiKeyConfigured: Boolean(config.runo.apiKey),
  budgetDbConfigured: Boolean(budgetUrl),
  accountKey: config.runo.accountKey || null,
  dailyBudget: config.runo.dailyBudget,
  quotaHeadroom: config.runo.quotaHeadroom,
  burstBudget: config.runo.burstBudget,
  timeZone: config.timezone,
  startDate,
  availableThroughDate: endDate,
  plannedDateCount: plannedDates.length,
  plannedDates,
}, null, 2));

if (dryRun) {
  console.log('DRY RUN complete. Zero Runo API calls and zero database writes performed. Re-run with --execute after approval.');
  process.exit(0);
}

if (!config.runo.enabled) throw new Error('ABORTED: RUNO_ENABLED must be true for --execute.');
if (!config.runo.apiKey) throw new Error('ABORTED: RUNO_API_KEY is missing.');
if (!budgetUrl) throw new Error('ABORTED: RUNO_BUDGET_DATABASE_URL is missing.');
if (!config.runo.accountKey) throw new Error('ABORTED: RUNO_ACCOUNT_KEY is missing.');
if (config.runo.dailyBudget <= 0) throw new Error('ABORTED: RUNO_DAILY_REQUEST_BUDGET must be > 0.');

const appDb = createDatabase(config.databaseUrl);
const budgetDb = createDatabase(budgetUrl);

try {
  await assertConnectedLiveBudgetDatabase(budgetDb.pool, budgetUrl);
  const lock = createPgAdvisoryLock(appDb.pool);
  const budget = new SharedRunoBudget(
    budgetDb.pool,
    config.runo.accountKey,
    config.runo.dailyBudget,
    config.runo.quotaHeadroom,
    config.runo.burstBudget,
  );
  const client = createLiveRunoClient(config.runo, budget, { authHeaderName: 'Auth-Key', maxAttempts: 2 });
  const runner = new ControlledRunoSynchronizer(
    client,
    { evidence: 'runo-openapi-v1.10.0-callId', keyFor: (c) => c.callId ?? null },
    appDb.pool,
  );

  const lockResult = await lock(async () => {
    const summary = await runHistoricalRunoSync({
      enabled: true,
      pool: appDb.pool,
      runner,
      timeZone: config.timezone,
      catchUpDays,
      reconcileDays: Math.min(2, plannedDates.length),
    });
    console.log('BACKFILL SUMMARY:', JSON.stringify(summary, null, 2));
    if (summary.pendingDates.length > 0 || summary.stale) {
      throw new Error(
        `ABORTED: Backfill incomplete (pending=${summary.pendingDates.join(',') || 'none'}, stale=${summary.stale}). Checkpoints preserved; re-run to resume.`,
      );
    }
  });

  if (!lockResult.acquired) {
    throw new Error('ABORTED: Another Runo sync holds the PostgreSQL advisory lock.');
  }
} finally {
  await budgetDb.pool.end().catch(() => {});
  await appDb.pool.end().catch(() => {});
}
