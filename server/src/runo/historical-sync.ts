/**
 * Historical Runo synchronization orchestrator built directly on ControlledRunoSynchronizer.
 *
 * Verified live Runo capability:
 *   GET /v1/call/logs serves historical data through yesterday (T-1) only.
 *   Current-day requests return statusCode=3.
 *
 * Optimization & reliability:
 *   - Never re-downloads already-completed older historical dates on every tick.
 *   - Reconciles only missing/incomplete dates inside the configured catch-up window
 *     plus optional reconciliation window (default: yesterday T-1 only).
 *   - Reuses existing runo_sync_state / ControlledRunoSynchronizer for durable checkpoints,
 *     idempotent PostgreSQL ingestion, and lease safety.
 *   - Reports clear operational metadata (availableThroughDate, pendingDates, stale, lastSuccessAt).
 */
import type pg from 'pg';
import type { ControlledSyncResult } from './manual-sync.js';
import { yesterdayInTimezone } from './scheduler.js';

export type HistoricalSyncRunner = {
  run(opts: {
    enabled: boolean;
    date: string;
    processName?: string;
    maxPages?: number;
    maxRequests?: number;
    dryRun?: boolean;
  }): Promise<ControlledSyncResult>;
};

export type HistoricalSyncOptions = {
  enabled: boolean;
  pool: pg.Pool;
  runner: HistoricalSyncRunner;
  processName?: string;
  nowMs?: number;
  timeZone?: string;
  /** Number of past days ending yesterday (T-1) to consider for catch-up. Default 7. */
  catchUpDays?: number;
  /** Number of most-recent days (ending yesterday) to re-check for late-arriving calls. Default 1. */
  reconcileDays?: number;
  /** Max pages/requests per date per tick. */
  maxPagesPerDate?: number;
  maxRequestsPerDate?: number;
  dryRun?: boolean;
};

export type HistoricalSyncSummary = {
  availableThroughDate: string;
  pendingDates: string[];
  syncedDates: string[];
  skippedCompletedDates: string[];
  imported: number;
  duplicates: number;
  rejected: number;
  requestsUsed: number;
  lastSuccessAt: string | null;
  stale: boolean;
};

/** Generates YYYY-MM-DD dates from oldest to newest ending at yesterday (inclusive). */
export function historicalDateWindow(nowMs: number, catchUpDays: number, timeZone = 'Asia/Kolkata'): string[] {
  const safeDays = Math.max(1, Math.min(Math.floor(catchUpDays), 31));
  const dates: string[] = [];
  for (let offset = safeDays; offset >= 1; offset -= 1) {
    const dayMs = nowMs - (offset - 1) * 24 * 60 * 60_000;
    dates.push(yesterdayInTimezone(dayMs, timeZone));
  }
  return Array.from(new Set(dates)).sort();
}

/** Selects which dates need synchronization: incomplete/missing dates + recent reconciliation window. */
export function selectDatesToSync(
  windowDates: readonly string[],
  completedDates: ReadonlySet<string>,
  reconcileDays: number,
): { toSync: string[]; skippedCompleted: string[] } {
  const safeReconcile = Math.max(0, Math.min(Math.floor(reconcileDays), windowDates.length));
  const reconcileSet = new Set(safeReconcile > 0 ? windowDates.slice(-safeReconcile) : []);
  const toSync: string[] = [];
  const skippedCompleted: string[] = [];
  for (const d of windowDates) {
    if (completedDates.has(d) && !reconcileSet.has(d)) {
      skippedCompleted.push(d);
    } else {
      toSync.push(d);
    }
  }
  return { toSync, skippedCompleted };
}

export async function runHistoricalRunoSync(opts: HistoricalSyncOptions): Promise<HistoricalSyncSummary> {
  const nowMs = opts.nowMs ?? Date.now();
  const timeZone = opts.timeZone ?? 'Asia/Kolkata';
  const processName = (opts.processName ?? 'all').trim();
  const windowDates = historicalDateWindow(nowMs, opts.catchUpDays ?? 7, timeZone);
  const availableThroughDate = windowDates[windowDates.length - 1] ?? yesterdayInTimezone(nowMs, timeZone);

  if (!opts.enabled) {
    return {
      availableThroughDate,
      pendingDates: [],
      syncedDates: [],
      skippedCompletedDates: [],
      imported: 0,
      duplicates: 0,
      rejected: 0,
      requestsUsed: 0,
      lastSuccessAt: null,
      stale: true,
    };
  }

  // Read durable completion cursor from the actual runo_sync_state schema (no invented columns):
  //   last_completed_date, "current_date", current_page, last_success_at, last_error_code.
  const stateRes = await opts.pool.query<{
    last_completed_date: string | null;
    current_date: string | null;
    current_page: number | null;
    last_success_at: Date | null;
  }>(
    `SELECT
       to_char(last_completed_date, 'YYYY-MM-DD') AS last_completed_date,
       to_char("current_date", 'YYYY-MM-DD') AS current_date,
       current_page,
       last_success_at
     FROM runo_sync_state
     WHERE process_name = $1`,
    [processName],
  );
  const completedDates = new Set<string>();
  let pendingCurrentDate: string | null = null;
  let latestSuccessMs = 0;
  for (const row of stateRes.rows) {
    if (row.current_date) {
      pendingCurrentDate = row.current_date;
    }
    if (row.last_completed_date) {
      // Dates up to and including last_completed_date are complete unless still open at current_date.
      for (const d of windowDates) {
        if (d <= row.last_completed_date && d !== row.current_date) {
          completedDates.add(d);
        }
      }
    }
    if (row.last_success_at) {
      const t = new Date(row.last_success_at).getTime();
      if (t > latestSuccessMs) latestSuccessMs = t;
    }
  }

  let toSync: string[];
  let skippedCompleted: string[];
  if (pendingCurrentDate) {
    // Always recover the existing unfinished current_date/current_page FIRST before any other date
    // or reconciliation date; never try to run earlier dates while a checkpoint is open.
    const laterDates = windowDates.filter((d) => d > pendingCurrentDate);
    toSync = [pendingCurrentDate, ...laterDates];
    skippedCompleted = windowDates.filter((d) => d < pendingCurrentDate);
  } else {
    const sel = selectDatesToSync(windowDates, completedDates, opts.reconcileDays ?? 1);
    toSync = sel.toSync;
    skippedCompleted = sel.skippedCompleted;
  }

  const syncedDates: string[] = [];
  const pendingDates: string[] = [];
  let imported = 0;
  let duplicates = 0;
  let rejected = 0;
  let requestsUsed = 0;

  for (let i = 0; i < toSync.length; i += 1) {
    const date = toSync[i]!;
    const res = await opts.runner.run({
      enabled: true,
      date,
      processName,
      maxPages: opts.maxPagesPerDate ?? 5,
      maxRequests: opts.maxRequestsPerDate ?? 5,
      dryRun: opts.dryRun === true,
    });
    imported += res.imported;
    duplicates += res.duplicates;
    rejected += res.rejected;
    requestsUsed += res.requestsUsed;
    if (res.completedDate) {
      syncedDates.push(date);
      latestSuccessMs = Math.max(latestSuccessMs, nowMs);
    } else {
      // Stop immediately when a date stays incomplete so later dates never conflict with its open checkpoint.
      pendingDates.push(date, ...toSync.slice(i + 1));
      break;
    }
  }

  const lastSuccessAt = latestSuccessMs > 0 ? new Date(latestSuccessMs).toISOString() : null;
  const stale = !completedDates.has(availableThroughDate) && !syncedDates.includes(availableThroughDate);

  return {
    availableThroughDate,
    pendingDates,
    syncedDates,
    skippedCompletedDates: skippedCompleted,
    imported,
    duplicates,
    rejected,
    requestsUsed,
    lastSuccessAt,
    stale,
  };
}
