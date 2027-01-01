import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunoError } from '../src/runo/client.js';
import { SharedRunoBudget } from '../src/runo/budget.js';
import { validateCallPage } from '../src/runo/contract.js';
import { computeBackoffMs, createRunoScheduler, DEFAULT_RUNO_SYNC_INTERVAL_MS, yesterdayInTimezone } from '../src/runo/scheduler.js';
import { loadConfig } from '../src/config.js';
import { historicalDateWindow, runHistoricalRunoSync, selectDatesToSync } from '../src/runo/historical-sync.js';
import {
  clearLystlocEndpointCooldown,
  getLystlocEndpointHealth,
  isLystlocAuthError,
  lystlocPost,
  lystlocRetryDelayMs,
  parseRetryAfterMs,
} from '../src/performance/lystloc-adapter.js';

describe('Runo background scheduler (disabled by default)', () => {
  it('defaults to 15 minutes (900000 ms) and respects RUNO_SYNC_INTERVAL_MINUTES config', () => {
    expect(DEFAULT_RUNO_SYNC_INTERVAL_MS).toBe(900_000);
    const baseEnv = { NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/test' };
    expect(loadConfig(baseEnv).runo.syncIntervalMinutes).toBe(15);
    expect(loadConfig({ ...baseEnv, RUNO_SYNC_INTERVAL_MINUTES: '20' }).runo.syncIntervalMinutes).toBe(20);
    expect(loadConfig({ ...baseEnv, RUNO_SYNC_INTERVAL_MINUTES: '0' }).runo.syncIntervalMinutes).toBe(1);
    expect(loadConfig({ ...baseEnv, RUNO_SYNC_INTERVAL_MINUTES: '5000' }).runo.syncIntervalMinutes).toBe(1440);
  });

  it('does not execute when disabled and tracks status safely', async () => {
    const runOnce = vi.fn(async () => {});
    const sched = createRunoScheduler({ enabled: false, runOnce });
    const res = await sched.tick();
    expect(res).toEqual({ ran: false, skipped: 'disabled' });
    expect(runOnce).not.toHaveBeenCalled();
    expect(sched.status().enabled).toBe(false);
    await sched.stop();
  });

  it('prevents overlapping runs, awaits in-flight on stop, and records lastSuccessAt', async () => {
    let release!: () => void;
    let finished = false;
    const runOnce = vi.fn(() => new Promise<void>((r) => {
      release = () => {
        finished = true;
        r();
      };
    }));
    const sched = createRunoScheduler({ enabled: true, intervalMs: 60_000, runOnce });
    const first = sched.tick();
    const second = await sched.tick();
    expect(second).toEqual({ ran: false, skipped: 'overlap' });
    expect(sched.status().skippedOverlapCount).toBe(1);
    const stopPromise = sched.stop();
    release();
    await stopPromise;
    expect(finished).toBe(true);
    expect(await first).toEqual({ ran: true });
    expect(sched.status().lastSuccessAt).not.toBeNull();
    expect(sched.status().consecutiveFailures).toBe(0);
  });

  it('SharedRunoBudget waits bounded time on full burst window, fails fast on daily exhaustion or cooldown', async () => {
    const makePool = (sequence: Array<Record<string, unknown>>) => {
      let idx = 0;
      let inserts = 0;
      const client = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes('SELECT clock_timestamp()')) {
            const row = sequence[Math.min(idx, sequence.length - 1)]!;
            idx += 1;
            return { rows: [row] };
          }
          if (sql.includes('INSERT INTO runo_api_reservations')) inserts += 1;
          return { rows: [], rowCount: 1 };
        }),
        release: vi.fn(),
      };
      return { pool: { connect: vi.fn(async () => client) } as unknown as import('pg').Pool, getInserts: () => inserts };
    };
    const now = new Date('2026-12-30T12:00:10.000Z');
    const oldest = new Date('2026-12-30T12:00:02.000Z');
    const sleeps: number[] = [];
    const burstMock = makePool([
      { now, cooldown_until: null, burst: 8, daily: 8, oldest_burst: oldest },
      { now: new Date(now.getTime() + 2250), cooldown_until: null, burst: 7, daily: 8, oldest_burst: oldest },
    ]);
    await new SharedRunoBudget(burstMock.pool, 'dreamzcraft-runo-company', 500, 0, 8, {
      sleep: async (ms) => { sleeps.push(ms); },
      maxBurstRetries: 2,
    }).acquire();
    expect(sleeps).toEqual([2250]);
    expect(burstMock.getInserts()).toBe(1);

    const noSleeps: number[] = [];
    const dailyMock = makePool([{ now, cooldown_until: null, burst: 0, daily: 450, oldest_burst: null }]);
    await expect(new SharedRunoBudget(dailyMock.pool, 'dreamzcraft-runo-company', 500, 0, 8, {
      sleep: async (ms) => { noSleeps.push(ms); },
    }).acquire()).rejects.toThrow(/rolling 24-hour/i);
    const cdMock = makePool([{ now, cooldown_until: new Date(now.getTime() + 60_000), burst: 0, daily: 10, oldest_burst: null }]);
    await expect(new SharedRunoBudget(cdMock.pool, 'dreamzcraft-runo-company', 500, 0, 8, {
      sleep: async (ms) => { noSleeps.push(ms); },
    }).acquire()).rejects.toThrow(/cooldown/i);
    expect(noSleeps).toHaveLength(0);
  });

  it('runHistoricalRunoSync prioritizes pending current_date before earlier dates and stops on incomplete date', async () => {
    const calledDates: string[] = [];
    const mockDb = {
      query: vi.fn(async () => ({
        rows: [{
          last_completed_date: null,
          current_date: '2026-12-23',
          current_page: 2,
          last_success_at: new Date('2026-12-30T12:20:35.180Z'),
        }],
      })),
    } as unknown as import('pg').Pool;
    const runner = {
      run: vi.fn(async (req: { date: string }) => {
        calledDates.push(req.date);
        return {
          mode: 'execute',
          date: req.date,
          pagesFetched: 1,
          imported: 10,
          duplicates: 0,
          rejected: 0,
          requestsUsed: 1,
          completedDate: true,
        };
      }),
    } as unknown as import('../src/runo/manual-sync.js').ControlledRunoSynchronizer;

    const summary = await runHistoricalRunoSync({
      enabled: true,
      pool: mockDb,
      runner,
      nowMs: Date.parse('2026-12-30T12:30:00Z'),
      timeZone: 'Asia/Kolkata',
      catchUpDays: 11,
      reconcileDays: 2,
    });
    // Must resume 2026-12-23 FIRST, skip 2026-12-19..22, and finish through 2026-12-29 in order.
    expect(calledDates).toEqual([
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
      '2026-12-27',
      '2026-12-28',
      '2026-12-29',
    ]);
    expect(summary.skippedCompletedDates).toEqual(['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']);
    expect(summary.pendingDates).toEqual([]);
    expect(summary.stale).toBe(false);

    // If pending current_date remains incomplete, later dates must NOT be attempted.
    const incompleteDates: string[] = [];
    const incompleteRunner = {
      run: vi.fn(async (req: { date: string }) => {
        incompleteDates.push(req.date);
        return {
          mode: 'execute',
          date: req.date,
          pagesFetched: 1,
          imported: 0,
          duplicates: 0,
          rejected: 0,
          requestsUsed: 1,
          completedDate: false,
        };
      }),
    } as unknown as import('../src/runo/manual-sync.js').ControlledRunoSynchronizer;
    const s2 = await runHistoricalRunoSync({
      enabled: true,
      pool: mockDb,
      runner: incompleteRunner,
      nowMs: Date.parse('2026-12-30T12:30:00Z'),
      timeZone: 'Asia/Kolkata',
      catchUpDays: 11,
      reconcileDays: 2,
    });
    expect(incompleteDates).toEqual(['2026-12-23']);
    expect(s2.pendingDates[0]).toBe('2026-12-23');
    expect(s2.pendingDates.length).toBe(7);
  });

  it('skips cleanly when cross-process advisory lock is held by another process', async () => {
    const runOnce = vi.fn(async () => {});
    const sched = createRunoScheduler({
      enabled: true,
      withCrossProcessLock: async () => ({ acquired: false }),
      runOnce,
    });
    expect(await sched.tick()).toEqual({ ran: false, skipped: 'lock' });
    expect(runOnce).not.toHaveBeenCalled();
    expect(sched.status().skippedLockCount).toBe(1);
    await sched.stop();
  });

  it('applies exponential backoff cooldown on failure and recovers cleanly', async () => {
    let clock = 1_000_000;
    const onError = vi.fn();
    let shouldFail = true;
    const runOnce = vi.fn(async () => {
      if (shouldFail) throw new RunoError('quota', 'Rate limited');
    });
    const sched = createRunoScheduler({
      enabled: true,
      intervalMs: 60_000,
      runOnce,
      onError,
      now: () => clock,
      random: () => 0,
    });
    expect(await sched.tick()).toEqual({ ran: false });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(sched.status().consecutiveFailures).toBe(1);
    expect(await sched.tick()).toEqual({ ran: false, skipped: 'cooldown' });
    expect(runOnce).toHaveBeenCalledTimes(1);

    clock += 61_000;
    shouldFail = false;
    expect(await sched.tick()).toEqual({ ran: true });
    expect(sched.status().consecutiveFailures).toBe(0);
    expect(sched.status().cooldownUntil).toBeNull();
    await sched.stop();
  });

  it('computes bounded backoff with jitter and IST yesterday date', () => {
    expect(computeBackoffMs(1, 5_000, 60_000, () => 0)).toBe(5_000);
    expect(computeBackoffMs(2, 5_000, 60_000, () => 1)).toBe(12_000);
    expect(computeBackoffMs(10, 5_000, 60_000, () => 1)).toBe(60_000);
    expect(yesterdayInTimezone(Date.parse('2026-12-30T01:00:00Z'), 'Asia/Kolkata')).toBe('2026-12-29');
  });
});

describe('Lystloc retry, HTTP-date Retry-After, and per-endpoint cooldown', () => {
  const settings = { base: 'https://api.lystloc.com', apiKey: 'secret-fixture-key', timezone: 'Asia/Kolkata' };

  beforeEach(() => {
    clearLystlocEndpointCooldown();
  });

  it('recognizes API key errors and honors numeric and HTTP-date Retry-After', () => {
    expect(isLystlocAuthError('Your API key do not match, enter a valid one!')).toBe(true);
    expect(isLystlocAuthError('Invalid Input')).toBe(false);
    expect(lystlocRetryDelayMs(0, '5')).toBe(5_000);
    expect(lystlocRetryDelayMs(0, '999')).toBe(30_000);
    const now = Date.parse('2026-12-30T06:00:00.000Z');
    const httpDate = new Date(now + 4_000).toUTCString();
    expect(lystlocRetryDelayMs(0, httpDate, () => 0, now)).toBe(4_000);
  });

  it('retries HTTP 429 and succeeds without leaking api_key', async () => {
    let calls = 0;
    const sleep = vi.fn(async () => {});
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('rate limit', { status: 429, headers: { 'retry-after': '1' } });
      return new Response(JSON.stringify({ responseCode: 1, response: [{ ok: true }] }), { status: 200 });
    });
    const out = await lystlocPost(settings, 'v1.1/checkins/day', { date: '2026-12-30' }, fetchMock as unknown as typeof fetch, { sleep });
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1_000);
    expect(out.response).toEqual([{ ok: true }]);
  });

  it('places ONLY rejected endpoint in cooldown while leaving checkins/day unaffected', async () => {
    const nowMs = Date.parse('2026-12-30T06:00:00.000Z');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('customer_details') && String(init?.body ?? '').includes('secret-fixture-key')) {
        return new Response(JSON.stringify({ responseCode: 0, responseMessage: 'Your API key do not match, enter a valid one! secret-fixture-key' }), { status: 200 });
      }
      return new Response(JSON.stringify({ responseCode: 1, response: [{ ok: true }] }), { status: 200 });
    });

    await expect(
      lystlocPost(settings, 'v1.1/get/customer_details', { emp_id: '', date: '', page: '1' }, fetchMock as unknown as typeof fetch, { sleep: async () => {}, now: () => nowMs }),
    ).rejects.toThrow(/\*\*\*/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getLystlocEndpointHealth(nowMs).map((x) => x.endpoint)).toEqual(['v1.1/get/customer_details']);

    // Second call skips network completely due to cooldown
    await expect(
      lystlocPost(settings, 'v1.1/get/customer_details', { emp_id: '', date: '', page: '1' }, fetchMock as unknown as typeof fetch, { sleep: async () => {}, now: () => nowMs + 1_000 }),
    ).rejects.toThrow(/cooldown/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Working checkins/day endpoint is completely unaffected
    const ok = await lystlocPost(settings, 'v1.1/checkins/day', { date: '2026-12-30' }, fetchMock as unknown as typeof fetch, { sleep: async () => {}, now: () => nowMs + 1_000 });
    expect(ok.response).toEqual([{ ok: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Key rotation scopes cooldown per key: new key bypasses old key's cooldown immediately
    const rotated = await lystlocPost({ ...settings, apiKey: 'rotated-new-key' }, 'v1.1/get/customer_details', { emp_id: '', date: '', page: '1' }, fetchMock as unknown as typeof fetch, { sleep: async () => {}, now: () => nowMs + 1_000 });
    expect(rotated.response).toEqual([{ ok: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('records endpoint cooldown when Retry-After exceeds 30s instead of retrying early', async () => {
    const nowMs = Date.parse('2026-12-30T06:00:00.000Z');
    expect(parseRetryAfterMs('120', nowMs)).toBe(120_000);
    const sleep = vi.fn(async () => {});
    const fetchMock = vi.fn(async () => new Response('too many', { status: 429, headers: { 'retry-after': '120' } }));
    await expect(
      lystlocPost(settings, 'v1.1/checkins/day', { date: '2026-12-30' }, fetchMock as unknown as typeof fetch, { sleep, now: () => nowMs }),
    ).rejects.toThrow(/120s/);
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getLystlocEndpointHealth(nowMs)[0]?.endpoint).toBe('v1.1/checkins/day');
  });
});

describe('Runo historical sync orchestrator (T-1 catch-up & reconciliation)', () => {
  it('builds IST historical window ending at yesterday and skips completed older dates', () => {
    const now = Date.parse('2026-12-30T05:00:00Z');
    const win = historicalDateWindow(now, 4, 'Asia/Kolkata');
    expect(win).toEqual(['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29']);
    const completed = new Set(['2026-12-26', '2026-12-27', '2026-12-29']);
    const sel = selectDatesToSync(win, completed, 1);
    expect(sel.skippedCompleted).toEqual(['2026-12-26', '2026-12-27']);
    expect(sel.toSync).toEqual(['2026-12-28', '2026-12-29']);
  });

  it('tracks completed vs pending dates and stale status from runo_sync_state', async () => {
    const fakePool = {
      query: vi.fn(async () => ({
        rows: [
          {
            last_completed_date: '2026-12-27',
            current_date: '2026-12-28',
            current_page: 2,
            last_success_at: new Date('2026-12-28T01:00:00Z'),
          },
        ],
      })),
    } as unknown as import('pg').Pool;
    const runner = {
      run: vi.fn(async ({ date }: { date: string }) => ({
        date,
        processName: 'all',
        dryRun: false,
        pages: 1,
        requestsUsed: 1,
        imported: date === '2026-12-29' ? 12 : 0,
        duplicates: 1,
        rejected: 0,
        rejectionReasons: {},
        unmatched: 0,
        ambiguous: 0,
        unmappedEmployees: 0,
        stoppedAtPageLimit: date === '2026-12-28',
        completedDate: date === '2026-12-29',
        checkpointBlockedByInvalidRecords: false,
      })),
    };
    const res = await runHistoricalRunoSync({
      enabled: true,
      pool: fakePool,
      runner,
      nowMs: Date.parse('2026-12-30T05:00:00Z'),
      timeZone: 'Asia/Kolkata',
      catchUpDays: 3,
      reconcileDays: 1,
    });
    expect(res.availableThroughDate).toBe('2026-12-29');
    expect(res.skippedCompletedDates).toEqual(['2026-12-27']);
    // When 2026-12-28 stays incomplete, orchestration stops safely instead of conflicting on 2026-12-29.
    expect(res.syncedDates).toEqual([]);
    expect(res.pendingDates).toEqual(['2026-12-28', '2026-12-29']);
    expect(res.stale).toBe(true);
  });

  it('validateCallPage accepts verified empty zero-call day on page 1 and rejects malformed empty metadata', () => {
    // Live verified Sunday 2026-12-27 response shape:
    const emptyDay = validateCallPage(
      { statusCode: 0, message: 'Successfully fetched the call logs', data: { metadata: [], data: [] } },
      1,
    );
    expect(emptyDay).toEqual({ metadata: { total: 0, page: 1 }, valid: [], rejected: [] });

    // Empty metadata with non-empty rows MUST fail closed.
    expect(() =>
      validateCallPage(
        { statusCode: 0, message: 'ok', data: { metadata: [], data: [{ callId: 'x' }] } },
        1,
      ),
    ).toThrow(/metadata/i);

    // Empty metadata on page > 1 MUST fail closed.
    expect(() =>
      validateCallPage(
        { statusCode: 0, message: 'ok', data: { metadata: [], data: [] } },
        2,
      ),
    ).toThrow(/metadata/i);

    // Non-zero provider statusCode MUST fail closed.
    expect(() =>
      validateCallPage(
        { statusCode: 3, message: 'Only past dates', data: { metadata: [], data: [] } },
        1,
      ),
    ).toThrow(/envelope/i);
  });

  it('reports scheduler skip reasons and surfaces auth errors cleanly via onError', async () => {
    const skipped: string[] = [];
    const errors: string[] = [];
    const sched = createRunoScheduler({
      enabled: true,
      intervalMs: 60_000,
      withCrossProcessLock: async () => ({ acquired: false }),
      runOnce: async () => {},
      onSkip: (r) => { skipped.push(r); },
      onError: (e) => { errors.push(e instanceof Error ? e.message : String(e)); },
    });
    expect(await sched.tick()).toEqual({ ran: false, skipped: 'lock' });
    expect(skipped).toEqual(['lock']);
    await sched.stop();

    const failSched = createRunoScheduler({
      enabled: true,
      intervalMs: 60_000,
      runOnce: async () => { throw new Error('password authentication failed for user "helpdesk_runo_budget_app"'); },
      onSkip: (r) => { skipped.push(r); },
      onError: (e) => { errors.push(e instanceof Error ? e.message : String(e)); },
    });
    expect(await failSched.tick()).toEqual({ ran: false });
    expect(errors).toEqual(['password authentication failed for user "helpdesk_runo_budget_app"']);
    // Immediate retry is skipped due to cooldown backoff.
    expect(await failSched.tick()).toEqual({ ran: false, skipped: 'cooldown' });
    expect(skipped).toEqual(['lock', 'cooldown']);
    await failSched.stop();
  });
});
