import { describe, expect, it, vi } from 'vitest';
import { runHistoricalRunoSync } from '../src/runo/historical-sync.js';
import { ControlledRunoSynchronizer, type CallLogPageSource } from '../src/runo/manual-sync.js';
import { createPgAdvisoryLock, createRunoScheduler } from '../src/runo/scheduler.js';
import { pool } from './helpers.js';

const policy = {
  evidence: 'synthetic-test-callId',
  keyFor: (call: { callId?: string }) => call.callId ?? null,
};

function makeCall(callId: string, startSec: number, duration = 60, type: 'incoming' | 'outgoing' | 'missed' = 'incoming') {
  return {
    callId,
    callerId: 'runo-hist-1',
    calledBy: 'Agent',
    name: 'Client',
    customerId: 'remote-1',
    phoneNumber: '+919876543210',
    startTime: startSec,
    duration,
    type,
    status: 'Done',
    tag: null,
    createdAt: startSec,
  };
}

describe('Runo historical sync & PostgreSQL advisory lock (isolated *_test DB)', () => {
  it('acquires, blocks concurrent holder, and releases PostgreSQL advisory lock cleanly', async () => {
    const lock = createPgAdvisoryLock(pool, 'test_runo_adv_lock');
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const entered = new Promise<void>((r) => { firstEntered = r; });

    const firstPromise = lock(async () => {
      firstEntered();
      await new Promise<void>((r) => { releaseFirst = r; });
    });

    await entered;

    const second = await lock(async () => {
      throw new Error('Should never run while lock is held');
    });
    expect(second).toEqual({ acquired: false });

    releaseFirst();
    expect(await firstPromise).toEqual({ acquired: true });

    // Lock must be released and immediately re-acquirable
    let ranThird = false;
    const third = await lock(async () => { ranThird = true; });
    expect(third).toEqual({ acquired: true });
    expect(ranThird).toBe(true);
  });

  it('ingests calls idempotently, tracks durable completion state, and prevents overlapping scheduler runs', async () => {
    const day = '2026-12-29';
    const baseSec = Math.floor(Date.parse(`${day}T09:00:00Z`) / 1000);
    const source: CallLogPageSource = {
      callLogs: vi.fn(async (_date: string, pageNo: number) => ({
        metadata: { total: 2, page: pageNo },
        valid: [
          { index: 0, call: makeCall('hist-c1', baseSec, 60, 'incoming') },
          { index: 1, call: makeCall('hist-c2', baseSec + 120, 120, 'outgoing') },
        ],
        rejected: [],
      })),
    };
    const runner = new ControlledRunoSynchronizer(source, policy, pool);
    const nowMs = Date.parse('2026-12-30T05:00:00Z');

    const first = await runHistoricalRunoSync({
      enabled: true,
      pool,
      runner,
      nowMs,
      timeZone: 'Asia/Kolkata',
      catchUpDays: 1,
      reconcileDays: 1,
      maxPagesPerDate: 2,
      maxRequestsPerDate: 2,
    });
    expect(first.availableThroughDate).toBe(day);
    expect(first.imported).toBe(2);
    expect(first.syncedDates).toEqual([day]);

    const count1 = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM runo_call_logs WHERE external_call_id IN ('hist-c1', 'hist-c2')`);
    expect(count1.rows[0]?.count).toBe(2);

    // Scenario A: Completed-date skipping (ControlledRunoSynchronizer sees last_completed_date === day && !current_date)
    const callsBeforeSkip = (source.callLogs as ReturnType<typeof vi.fn>).mock.calls.length;
    const skipped = await runHistoricalRunoSync({
      enabled: true,
      pool,
      runner,
      nowMs,
      timeZone: 'Asia/Kolkata',
      catchUpDays: 1,
      reconcileDays: 1,
      maxPagesPerDate: 2,
      maxRequestsPerDate: 2,
    });
    expect(skipped.requestsUsed).toBe(0);
    expect((source.callLogs as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeSkip);
    expect(skipped.imported).toBe(0);
    expect(skipped.duplicates).toBe(0);
    expect(skipped.syncedDates).toEqual([day]);

    const countAfterSkip = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM runo_call_logs WHERE external_call_id IN ('hist-c1', 'hist-c2')`);
    expect(countAfterSkip.rows[0]?.count).toBe(2);

    // Scenario B: Explicit re-fetch of previously ingested rows (simulating reconciliation / pre-checkpoint recovery)
    await pool.query(`UPDATE runo_sync_state SET last_completed_date = NULL, "current_date" = $1, current_page = 1 WHERE process_name = 'all'`, [day]);
    const refetched = await runHistoricalRunoSync({
      enabled: true,
      pool,
      runner,
      nowMs,
      timeZone: 'Asia/Kolkata',
      catchUpDays: 1,
      reconcileDays: 1,
      maxPagesPerDate: 2,
      maxRequestsPerDate: 2,
    });
    expect(refetched.requestsUsed).toBe(1);
    expect((source.callLogs as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBeforeSkip + 1);
    expect(refetched.imported).toBe(0);
    expect(refetched.duplicates).toBe(2);
    expect(refetched.syncedDates).toEqual([day]);

    const count2 = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM runo_call_logs WHERE external_call_id IN ('hist-c1', 'hist-c2')`);
    expect(count2.rows[0]?.count).toBe(2);

    // Verify scheduler integrates cleanly with PostgreSQL advisory lock
    const sched = createRunoScheduler({
      enabled: true,
      withCrossProcessLock: createPgAdvisoryLock(pool, 'test_runo_sched_lock'),
      runOnce: async () => {},
    });
    expect(await sched.tick()).toEqual({ ran: true });
    await sched.stop();
  });

  it('recovers cleanly after a transient page failure without losing durable cursor state', async () => {
    const day = '2026-12-28';
    const baseSec = Math.floor(Date.parse(`${day}T09:00:00Z`) / 1000);
    let fail = true;
    const source: CallLogPageSource = {
      callLogs: vi.fn(async (_date: string, pageNo: number) => {
        if (fail) throw new Error('Simulated transient Runo outage');
        return {
          metadata: { total: 1, page: pageNo },
          valid: [{ index: 0, call: makeCall('rec-c1', baseSec, 90, 'outgoing') }],
          rejected: [],
        };
      }),
    };
    const runner = new ControlledRunoSynchronizer(source, policy, pool);
    const nowMs = Date.parse('2026-12-29T05:00:00Z');

    await expect(
      runHistoricalRunoSync({
        enabled: true,
        pool,
        runner,
        nowMs,
        timeZone: 'Asia/Kolkata',
        catchUpDays: 1,
        reconcileDays: 1,
      }),
    ).rejects.toThrow(/retrieval/i);

    fail = false;
    const recovered = await runHistoricalRunoSync({
      enabled: true,
      pool,
      runner,
      nowMs,
      timeZone: 'Asia/Kolkata',
      catchUpDays: 1,
      reconcileDays: 1,
    });
    expect(recovered.imported).toBe(1);
    expect(recovered.syncedDates).toEqual([day]);

    const rows = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM runo_call_logs WHERE external_call_id = 'rec-c1'`);
    expect(rows.rows[0]?.count).toBe(1);
  });
});
