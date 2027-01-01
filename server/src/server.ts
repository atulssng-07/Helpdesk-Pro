import { createApp } from './app.js';
import { jobFailed } from './errors/capture.js';
import { purgeErrorLogs } from './errors/error-logs.service.js';
import { captureError, cleanStack } from './errors/capture.js';
import { assertSessionSecret, loadConfig } from './config.js';
import { createDatabase, runMigrations } from './db/client.js';
import { assertCallManagementCompatibility } from './auth/rbac-preflight.js';
import { deleteOldLocations } from './maps/tracking.service.js';
import { deleteOldCheckins, syncErpnextCheckins, syncLystlocCheckins } from './performance/checkins.service.js';
import { getPerfSettings } from './performance/settings.js';
import { createLystlocLiveSchedulerGuard, refreshAttendance, runGuardedLystlocCustomersSync, saveAttendance, syncLiveTracking, syncLystlocCustomers } from './lystloc/lystloc.service.js';
import { appSettings } from './db/schema.js';
import { runWoSync, setWoSyncKick } from './erpnext/wo-sync.js';
import { startEscalationScheduler, stopEscalationScheduler } from './escalations/scheduler.js';
import { scheduledDnImport } from './erpnext/dn-assets.js';
import { runEmployeeSync } from './erpnext/employee-sync.js';
import { scanAssignments } from './erpnext/assign-sync.js';
import { healthCheck as emailHealthCheck } from './email/accounts.service.js';
import { cleanupSessions as gpsCleanup } from './gps/gps.service.js';
import { migrateLegacyTokens } from './gps/links.service.js';
import { createPgAdvisoryLock, createRunoScheduler } from './runo/scheduler.js';
import { runHistoricalRunoSync } from './runo/historical-sync.js';
import { ControlledRunoSynchronizer } from './runo/manual-sync.js';
import { createLiveRunoClient } from './runo/transport.js';
import { SharedRunoBudget } from './runo/budget.js';
import { assertConnectedLiveBudgetDatabase } from './runo/budget-db.js';

const config = loadConfig();
assertSessionSecret(config);
const { db, pool } = createDatabase(config.databaseUrl);
// Apply new database changes before serving (safe to repeat), so a "git pull + restart" never runs new code on an old database
await runMigrations(db);
// Fail-closed preflight: abort server startup (production AND development; skipped only in test)
// if legacy Service Employee Call Management grants remain only_if_owner=false.
if (config.env !== 'test') {
  await assertCallManagementCompatibility(db);
}
const app = createApp({ db, pool, config });

const listenHost = process.env.HOST?.trim() || '0.0.0.0';
const server = app.listen(config.port, listenHost, () => {
  console.log(`HelpDesk Pro listening on http://${listenHost}:${config.port}`);
});

// GPS points are kept LOCATION_KEEP_DAYS days (default 90): clean up once a day
const cleanup = () => {
  deleteOldLocations(db, config.maps.keepDays)
    .then((n) => n && console.log(`Removed ${n} GPS points older than ${config.maps.keepDays} days`))
    .catch((err) => console.error('GPS cleanup failed:', err));
  deleteOldCheckins(db)
    .then((n) => n && console.log(`Removed ${n} old Lystloc check-ins`))
    .catch((err) => console.error('Check-in cleanup failed:', err));
  purgeErrorLogs(db)
    .then((n) => n && console.log(`Removed ${n} closed error logs past the retention period`))
    .catch((err) => (console.error('Error log retention failed:', err), jobFailed('Error log retention', 'Error Logs', err)));
};

// Lystloc check-ins (Lystloc API or ERPNext Employee Checkin): every 15 minutes, per the chosen source
const checkinSync = async () => {
  try {
    const s = await getPerfSettings(db);
    if (!s.lystlocEnabled) return;
    let result: Record<string, unknown>;
    if (s.checkinSource === 'lystloc' && config.lystloc.apiKey) result = { source: 'lystloc', ...(await syncLystlocCheckins(db, config.lystloc, undefined, config.timezone, {}, (list, day) => saveAttendance(db, list, day, config.timezone))) };
    else if ((s.checkinSource === 'erpnext' || s.checkinSource === 'both') && config.erpnext.url && config.erpnext.apiKey) result = await syncErpnextCheckins(db, config.erpnext, undefined, undefined, config.timezone);
    else return;
    const value = JSON.stringify({ at: new Date().toISOString(), by: null, ...result });
    await db.insert(appSettings).values({ key: 'perf_last_checkin_sync', value }).onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
  } catch (err) {
    console.error('Check-in sync failed:', err instanceof Error ? err.message : err);
    jobFailed('Check-in sync', 'Reports', err);
  }
};
if (config.env !== 'test') {
  setTimeout(() => void checkinSync(), 90_000).unref();
  setInterval(() => void checkinSync(), 15 * 60_000).unref();
  // ERPNext work order sync (HelpDesk Pro → ERPNext Maintenance Visit): every 2 minutes and a few seconds after a change.
  // ERPNext being down never blocks work here: the worker retries with back-off.
  const woSync = () =>
    runWoSync({ db, erp: config.erpnext, tz: config.timezone })
      .then((r) => {
        if (r.processed) console.log(`ERPNext WO sync: ${r.created} created, ${r.linked} linked, ${r.updated} updated, ${r.failed} failed, ${r.skipped} skipped${r.stoppedBy ? ` (stopped: ${r.stoppedBy})` : ''}`);
      })
      .catch((err) => {
        console.error('ERPNext WO sync failed:', err instanceof Error ? err.message : err);
        jobFailed('ERPNext Work Order sync', 'ERPNext Synchronization', err);
      });
  let woTimer: NodeJS.Timeout | null = null;
  setWoSyncKick(() => {
    if (woTimer) clearTimeout(woTimer);
    woTimer = setTimeout(() => {
      woTimer = null;
      void woSync();
    }, 5_000);
    woTimer.unref();
  });
  setTimeout(() => void woSync(), 45_000).unref();
  setInterval(() => void woSync(), 2 * 60_000).unref();
  // ERPNext Delivery Notes → assets: newly submitted notes, every 30 minutes (only when switched on after a passed test)
  // ERPNext Employees → Engineers, then ERPNext → HelpDesk assignments: every 30 minutes, only when switched on
  setInterval(
    () =>
      void (async () => {
        const d = { db, erp: config.erpnext };
        await runEmployeeSync(d, 'schedule', null).catch((e) => jobFailed('ERPNext Employee sync', 'Engineers', e));
        await scanAssignments(d, 'schedule', null).catch((e) => jobFailed('ERPNext assignment sync', 'Engineers', e));
      })(),
    30 * 60_000,
  ).unref();
  setInterval(() => void scheduledDnImport({ db, erp: config.erpnext }).catch((e) => (console.error('[dn-assets]', e), jobFailed('ERPNext Delivery Note → Asset import', 'Assets', e))), 30 * 60_000).unref();
  // Old plain customer-link tokens → hashed links (once)
  void migrateLegacyTokens(db).then((n) => n && console.log(`Moved ${n} customer tracking link(s) to hashed storage.`)).catch((e) => jobFailed('Tracking link migration', 'Live Location', e));
  // Live tracking: close sessions whose call ended, engineer was reassigned, or GPS went silent
  setInterval(() => void gpsCleanup(db).catch((e) => jobFailed('GPS tracking session clean-up', 'Live Location', e)), 5 * 60_000).unref();
  // Email Account Manager: health of every monitored mailbox (alerts through the Error Log, deduplicated)
  const emailHealth = () => void emailHealthCheck(db).catch((e) => jobFailed('Email account health check', 'Email', e));
  setTimeout(emailHealth, 3 * 60_000).unref();
  setInterval(emailHealth, 30 * 60_000).unref();
  setTimeout(cleanup, 60_000).unref();
  setInterval(cleanup, 24 * 60 * 60_000).unref();
  // Escalation Matrix scheduler (no-op unless ESCALATION_ENGINE_ENABLED and ESCALATION_SCHEDULER_ENABLED are true)
  startEscalationScheduler(db, pool, config);
}

// Runo background sync scheduler: disabled by default (requires BOTH RUNO_ENABLED=true and RUNO_AUTO_SYNC=true).
// Verified live: Runo GET /v1/call/logs serves historical data through yesterday (T-1) only.
if (config.env !== 'test' && config.runo.enabled && config.runo.autoSync) {
  const startupBudgetUrl = (process.env.RUNO_BUDGET_DATABASE_URL ?? '').trim();
  if (!startupBudgetUrl) {
    throw new Error('ABORTED: RUNO_BUDGET_DATABASE_URL is required when RUNO_AUTO_SYNC=true.');
  }
  const startupBudgetDb = createDatabase(startupBudgetUrl);
  try {
    await assertConnectedLiveBudgetDatabase(startupBudgetDb.pool, startupBudgetUrl);
    console.log('Runo budget DB preflight: VERIFIED (helpdesk_runo_live_budget, restricted role).');
  } finally {
    await startupBudgetDb.pool.end().catch(() => {});
  }
}

const runoScheduler =
  config.env !== 'test' && config.runo.enabled && config.runo.autoSync
    ? createRunoScheduler({
        enabled: true,
        intervalMs: config.runo.syncIntervalMinutes * 60_000,
        withCrossProcessLock: createPgAdvisoryLock(pool),
        runOnce: async () => {
          console.log(`Runo scheduled sync starting: ${new Date().toISOString()}`);
          const budgetDbUrl = (process.env.RUNO_BUDGET_DATABASE_URL ?? '').trim();
          if (!budgetDbUrl) {
            throw new Error('RUNO_BUDGET_DATABASE_URL is required for scheduled Runo synchronization.');
          }
          const budgetDb = createDatabase(budgetDbUrl);
          try {
            await assertConnectedLiveBudgetDatabase(budgetDb.pool, budgetDbUrl);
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
              pool,
            );
            const summary = await runHistoricalRunoSync({
              enabled: true,
              pool,
              runner,
              timeZone: config.timezone,
              catchUpDays: Math.max(1, config.runo.overlapDays + 1),
              reconcileDays: 1,
            });
            console.log(
              `Runo scheduled sync completed: through=${summary.availableThroughDate} synced=${summary.syncedDates.length} skipped=${summary.skippedCompletedDates.length} pending=${summary.pendingDates.length} imported=${summary.imported} duplicates=${summary.duplicates} rejected=${summary.rejected}`,
            );
          } finally {
            await budgetDb.pool.end().catch(() => {});
          }
        },
        onSkip: (reason) => {
          console.log(`Runo scheduled sync skipped: reason=${reason}`);
        },
        onError: (err) => {
          console.error('Runo scheduled sync failed:', err instanceof Error ? err.message : err);
          jobFailed('Runo scheduled sync', 'Call Management', err);
        },
      })
    : null;

if (runoScheduler) {
  console.log(`Runo scheduler initialized: interval=${config.runo.syncIntervalMinutes} min, autoSync=true`);
}

const shutdown = () => {
  stopEscalationScheduler();
  void (runoScheduler?.stop() ?? Promise.resolve()).finally(() => {
    server.close(() => void pool.end().then(() => process.exit(0)));
  });
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Lystloc API: live positions every N min (capability-guarded with backoff), today's attendance every 5 min, customers daily
if (config.env !== 'test' && config.lystloc.schedulerEnabled && config.lystloc.apiKey) {
  let liveBusy = false;
  let lastLive = 0;
  const liveGuard = createLystlocLiveSchedulerGuard();
  setInterval(() => {
    if (liveBusy) return;
    liveBusy = true;
    void (async () => {
      try {
        const s = await getPerfSettings(db);
        if (!s.lystlocEnabled || !s.livePollMin || Date.now() - lastLive < s.livePollMin * 60_000 - 5_000) return;
        lastLive = Date.now();
        await liveGuard.run(
          () => syncLiveTracking(db, config.lystloc),
          (err) => {
            console.error('Lystloc live tracking entered cooldown:', err instanceof Error ? err.message : err);
            jobFailed('Lystloc live tracking', 'Live Location', err);
          },
          config.lystloc.liveApiKey,
        );
      } catch (err) {
        console.error('Lystloc live tracking failed:', err instanceof Error ? err.message : err);
        jobFailed('Lystloc live tracking', 'Live Location', err);
      } finally {
        liveBusy = false;
      }
    })();
  }, 60_000).unref();
  const attendance = async () => {
    try {
      const s = await getPerfSettings(db);
      if (s.lystlocEnabled) await refreshAttendance(db, config.lystloc, undefined, config.timezone);
    } catch (err) {
      console.error('Lystloc attendance failed:', err instanceof Error ? err.message : err);
      jobFailed('Lystloc attendance', 'Reports', err);
    }
  };
  setTimeout(() => void attendance(), 30_000).unref();
  setInterval(() => void attendance(), 5 * 60_000).unref();
  const customersGuard = createLystlocLiveSchedulerGuard({
    endpoint: 'v1.1/get/customer_details',
    baseCooldownMs: 24 * 60 * 60_000,
    maxCooldownMs: 7 * 24 * 60 * 60_000,
  });
  const customersDaily = async () => {
    await customersGuard.run(
      () =>
        runGuardedLystlocCustomersSync({
          getSettings: () => getPerfSettings(db),
          lystloc: config.lystloc,
          sync: () => syncLystlocCustomers(db, config.lystloc),
          onError: (err) => { throw err; },
        }),
      (err) => {
        console.error('Lystloc customers entered cooldown:', err instanceof Error ? err.message : err);
        jobFailed('Lystloc customers', 'Customers', err);
      },
      config.lystloc.customerApiKey,
    );
  };
  setTimeout(() => void customersDaily(), 120_000).unref();
  setInterval(() => void customersDaily(), 24 * 60 * 60_000).unref();
}

// Anything that escapes every handler: recorded (the process keeps running for promises)
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  captureError({ title: `Unhandled error: ${reason instanceof Error ? reason.message : String(reason)}`.slice(0, 300), category: 'System', severity: 'High', source: 'Backend', module: 'System', technical: cleanStack(reason) });
});
