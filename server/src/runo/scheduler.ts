/**
 * Configurable Runo background synchronization scheduler.
 * - Disabled by default (requires RUNO_ENABLED=true AND RUNO_AUTO_SYNC=true).
 * - Verified live capability: GET /v1/call/logs serves historical data up to yesterday (T-1) only,
 *   so the default polling interval is 15 minutes (configurable via RUNO_SYNC_INTERVAL_MINUTES).
 * - Supports cross-process PostgreSQL advisory locking (`tryLock` / `unlock`).
 * - Overlap-guarded in-process + graceful shutdown awaiting any in-flight sync.
 * - Bounded exponential backoff with jitter + HTTP 429 / quota cooldown support.
 * - Exposes read-only operational status for monitoring without leaking credentials.
 */
import type pg from 'pg';
import { RunoError } from './client.js';

export const RUNO_ADVISORY_LOCK_KEY = 'helpdesk_runo_sync';

export type RunoSchedulerStatus = {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  cooldownUntil: string | null;
  skippedOverlapCount: number;
  skippedLockCount: number;
};

export type RunoSchedulerOptions = {
  enabled: boolean;
  intervalMs?: number;
  runOnce: () => Promise<void>;
  /** Optional cross-process lock wrapper. Return `{ acquired: false }` to skip this tick cleanly. */
  withCrossProcessLock?: (fn: () => Promise<void>) => Promise<{ acquired: boolean }>;
  onError?: (err: unknown) => void;
  onSkip?: (reason: 'disabled' | 'overlap' | 'cooldown' | 'lock') => void;
  now?: () => number;
  random?: () => number;
  maxBackoffMs?: number;
};

export type RunoSchedulerHandle = {
  tick: () => Promise<{ ran: boolean; skipped?: 'disabled' | 'overlap' | 'cooldown' | 'lock' }>;
  status: () => RunoSchedulerStatus;
  stop: () => Promise<void>;
};

const MIN_INTERVAL_MS = 30_000;
// Verified live: Runo GET /v1/call/logs rejects today's date and serves data through yesterday (T-1).
export const DEFAULT_RUNO_SYNC_INTERVAL_MS = 15 * 60_000;
const DEFAULT_MAX_BACKOFF_MS = 60 * 60_000;

/** Returns yesterday's YYYY-MM-DD in Asia/Kolkata (or specified IANA timezone). */
export function yesterdayInTimezone(nowMs = Date.now(), timeZone = 'Asia/Kolkata'): string {
  const yesterdayMs = nowMs - 24 * 60 * 60_000;
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(yesterdayMs),
  );
}

/** Creates a PostgreSQL advisory lock wrapper safe across multiple server processes. */
export function createPgAdvisoryLock(pool: pg.Pool, lockKey = RUNO_ADVISORY_LOCK_KEY) {
  return async (fn: () => Promise<void>): Promise<{ acquired: boolean }> => {
    const client = await pool.connect();
    let acquired = false;
    try {
      const r = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [lockKey]);
      acquired = r.rows[0]?.locked === true;
      if (!acquired) return { acquired: false };
      await fn();
      return { acquired: true };
    } finally {
      if (acquired) {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {});
      }
      client.release();
    }
  };
}

export function computeBackoffMs(
  consecutiveFailures: number,
  baseMs = 5_000,
  maxMs = DEFAULT_MAX_BACKOFF_MS,
  random: () => number = Math.random,
): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, consecutiveFailures - 1));
  const jitter = Math.floor(exp * 0.2 * Math.max(0, Math.min(1, random())));
  return Math.min(maxMs, exp + jitter);
}

export function createRunoScheduler(opts: RunoSchedulerOptions): RunoSchedulerHandle {
  const intervalMs = Math.max(MIN_INTERVAL_MS, opts.intervalMs ?? DEFAULT_RUNO_SYNC_INTERVAL_MS);
  const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;

  let running = false;
  let inFlight: Promise<unknown> | null = null;
  let lastRunAt: string | null = null;
  let lastSuccessAt: string | null = null;
  let lastErrorAt: string | null = null;
  let lastError: string | null = null;
  let consecutiveFailures = 0;
  let cooldownUntilMs = 0;
  let skippedOverlapCount = 0;
  let skippedLockCount = 0;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const execute = async (): Promise<{ ran: boolean; skipped?: 'disabled' | 'overlap' | 'cooldown' | 'lock' }> => {
    const ts = now();
    running = true;
    lastRunAt = new Date(ts).toISOString();
    try {
      let ran = true;
      if (opts.withCrossProcessLock) {
        const res = await opts.withCrossProcessLock(opts.runOnce);
        if (!res.acquired) {
          skippedLockCount += 1;
          opts.onSkip?.('lock');
          return { ran: false, skipped: 'lock' };
        }
      } else {
        await opts.runOnce();
      }
      if (ran) {
        lastSuccessAt = new Date(now()).toISOString();
        consecutiveFailures = 0;
        cooldownUntilMs = 0;
        lastError = null;
      }
      return { ran: true };
    } catch (err) {
      consecutiveFailures += 1;
      const errTime = now();
      lastErrorAt = new Date(errTime).toISOString();
      lastError = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      const baseDelay = err instanceof RunoError && err.kind === 'quota' ? Math.max(intervalMs, 60_000) : 5_000;
      cooldownUntilMs = errTime + computeBackoffMs(consecutiveFailures, baseDelay, maxBackoffMs, random);
      opts.onError?.(err);
      return { ran: false };
    } finally {
      running = false;
      inFlight = null;
    }
  };

  const tick = (): Promise<{ ran: boolean; skipped?: 'disabled' | 'overlap' | 'cooldown' | 'lock' }> => {
    if (!opts.enabled || stopped) return Promise.resolve({ ran: false, skipped: 'disabled' });
    if (running) {
      skippedOverlapCount += 1;
      opts.onSkip?.('overlap');
      return Promise.resolve({ ran: false, skipped: 'overlap' });
    }
    if (cooldownUntilMs > now()) {
      opts.onSkip?.('cooldown');
      return Promise.resolve({ ran: false, skipped: 'cooldown' });
    }
    const p = execute();
    inFlight = p;
    return p;
  };

  if (opts.enabled) {
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref();
  }

  return {
    tick,
    status: () => ({
      enabled: opts.enabled && !stopped,
      running,
      intervalMs,
      lastRunAt,
      lastSuccessAt,
      lastErrorAt,
      lastError,
      consecutiveFailures,
      cooldownUntil: cooldownUntilMs > now() ? new Date(cooldownUntilMs).toISOString() : null,
      skippedOverlapCount,
      skippedLockCount,
    }),
    stop: async () => {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (inFlight) {
        await inFlight.catch(() => {});
      }
    },
  };
}
