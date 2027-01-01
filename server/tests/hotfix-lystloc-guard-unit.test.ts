import { describe, expect, it, vi } from 'vitest';
import { createLystlocLiveSchedulerGuard, runGuardedLystlocCustomersSync, shouldRunLystlocCustomersSync } from '../src/lystloc/lystloc.service.js';

describe('Lystloc customers scheduled job guard (hotfix)', () => {
  it('evaluates lystlocEnabled and non-empty trimmed customerApiKey fail-closed', () => {
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: false }, { customerApiKey: 'key-1' })).toBe(false);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: null }, { customerApiKey: 'key-1' })).toBe(false);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: true }, { customerApiKey: '' })).toBe(false);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: true }, { customerApiKey: '   \t\n  ' })).toBe(false);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: true }, { customerApiKey: null })).toBe(false);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: true }, {})).toBe(false);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: true }, { customerApiKey: 'valid-key' })).toBe(true);
    expect(shouldRunLystlocCustomersSync({ lystlocEnabled: true }, { customerApiKey: '  valid-key  ' })).toBe(true);
  });

  it('skips sync without calling upstream or error handler when lystlocEnabled is false', async () => {
    const sync = vi.fn(async () => {});
    const onError = vi.fn();
    const res = await runGuardedLystlocCustomersSync({
      getSettings: async () => ({ lystlocEnabled: false }),
      lystloc: { customerApiKey: 'key-1' },
      sync,
      onError,
    });
    expect(res).toEqual({ ran: false });
    expect(sync).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('skips sync without calling upstream or error handler when customerApiKey is missing or whitespace', async () => {
    const sync = vi.fn(async () => {});
    const onError = vi.fn();
    for (const customerApiKey of ['', '   ', undefined, null]) {
      const res = await runGuardedLystlocCustomersSync({
        getSettings: async () => ({ lystlocEnabled: true }),
        lystloc: { customerApiKey },
        sync,
        onError,
      });
      expect(res).toEqual({ ran: false });
    }
    expect(sync).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('runs mocked sync exactly once when enabled and key is present', async () => {
    const sync = vi.fn(async () => ({ customers: 2, added: 1, pages: 1 }));
    const onError = vi.fn();
    const res = await runGuardedLystlocCustomersSync({
      getSettings: async () => ({ lystlocEnabled: true }),
      lystloc: { customerApiKey: 'fixture-customer-key' },
      sync,
      onError,
    });
    expect(res).toEqual({ ran: true });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('routes sync failures to onError without throwing when enabled', async () => {
    const boom = new Error('Simulated Lystloc failure');
    const sync = vi.fn(async () => {
      throw boom;
    });
    const onError = vi.fn();
    const res = await runGuardedLystlocCustomersSync({
      getSettings: async () => ({ lystlocEnabled: true }),
      lystloc: { customerApiKey: 'fixture-customer-key' },
      sync,
      onError,
    });
    expect(res).toEqual({ ran: false });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });
});

describe('Lystloc live GPS capability-aware scheduler guard', () => {
  it('backs off on failure, suppresses duplicate spam during cooldown, and recovers on success', async () => {
    let clock = 1_000_000;
    const guard = createLystlocLiveSchedulerGuard({
      baseCooldownMs: 15 * 60_000,
      maxCooldownMs: 60 * 60_000,
      now: () => clock,
    });
    const onError = vi.fn();

    // First failure enters 15-min cooldown and emits one error.
    const r1 = await guard.run(async () => { throw new Error('Invalid Input'); }, onError);
    expect(r1).toEqual({ ran: false });
    expect(guard.status().status).toBe('cooldown');
    expect(guard.status().consecutiveFailures).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // Tick inside cooldown is skipped cleanly (no upstream call, no duplicate error).
    const fnSkip = vi.fn(async () => {});
    const r2 = await guard.run(fnSkip, onError);
    expect(r2).toEqual({ ran: false, skipped: 'cooldown' });
    expect(fnSkip).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);

    // Same error after cooldown expiry doubles backoff (30m) without spamming duplicate error log.
    clock += 15 * 60_000 + 1;
    const r3 = await guard.run(async () => { throw new Error('Invalid Input'); }, onError);
    expect(r3).toEqual({ ran: false });
    expect(guard.status().consecutiveFailures).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);

    // Recovery after cooldown expiry resets status to healthy and consecutiveFailures to 0.
    clock += 30 * 60_000 + 1;
    const r4 = await guard.run(async () => ({ employees: 11 }), onError);
    expect(r4).toEqual({ ran: true });
    expect(guard.status().status).toBe('healthy');
    expect(guard.status().consecutiveFailures).toBe(0);
    expect(guard.status().cooldownUntil).toBeNull();
  });

  it('guards customer_details fallback-key auth failures with cooldown and recovery', async () => {
    let clock = 2_000_000;
    const guard = createLystlocLiveSchedulerGuard({
      endpoint: 'v1.1/get/customer_details',
      baseCooldownMs: 24 * 60 * 60_000,
      maxCooldownMs: 7 * 24 * 60 * 60_000,
      now: () => clock,
    });
    const onError = vi.fn();

    // Resolved config falls back to general LYSTLOC_API_KEY when LYSTLOC_CUSTOMER_API_KEY is blank.
    const r1 = await guard.run(async () => {
      const res = await runGuardedLystlocCustomersSync({
        getSettings: async () => ({ lystlocEnabled: true }),
        lystloc: { customerApiKey: 'general-fallback-key' },
        sync: async () => { throw new Error('Your API key do not match, enter a valid one!'); },
        onError: (err) => { throw err; },
      });
      return res;
    }, onError);
    expect(r1).toEqual({ ran: false });
    expect(guard.status().endpoint).toBe('v1.1/get/customer_details');
    expect(guard.status().status).toBe('cooldown');
    expect(onError).toHaveBeenCalledTimes(1);

    // Repeat tick during cooldown skips upstream call completely.
    const syncSpy = vi.fn(async () => ({}));
    const r2 = await guard.run(syncSpy, onError);
    expect(r2).toEqual({ ran: false, skipped: 'cooldown' });
    expect(syncSpy).not.toHaveBeenCalled();

    // After cooldown expiry, recovery succeeds and resets health to healthy.
    clock += 24 * 60 * 60_000 + 1;
    const r3 = await guard.run(async () => ({ customers: 5 }), onError);
    expect(r3).toEqual({ ran: true });
    expect(guard.status().status).toBe('healthy');
    expect(guard.status().consecutiveFailures).toBe(0);
  });

  it('invalidates stale cooldown immediately when credential fingerprint changes and reports changed errors', async () => {
    let clock = 3_000_000;
    const guard = createLystlocLiveSchedulerGuard({
      endpoint: 'v1.0/get/lt_record',
      baseCooldownMs: 60 * 60_000,
      maxCooldownMs: 6 * 60 * 60_000,
      now: () => clock,
    });
    const onError = vi.fn();

    // First failure with old key enters 60-min cooldown.
    await guard.run(async () => { throw new Error('Invalid Input'); }, onError, 'old-key-1');
    expect(guard.status().status).toBe('cooldown');
    expect(onError).toHaveBeenCalledTimes(1);

    // Same key inside cooldown is skipped.
    const skipRes = await guard.run(async () => ({}), onError, 'old-key-1');
    expect(skipRes).toEqual({ ran: false, skipped: 'cooldown' });

    // Rotated key clears cooldown immediately even before 60m elapsed; changed error is reported.
    const rotFail = await guard.run(async () => { throw new Error('Rate limited'); }, onError, 'new-key-2');
    expect(rotFail).toEqual({ ran: false });
    expect(onError).toHaveBeenCalledTimes(2);

    // Authorized manual refresh recovery resets health immediately.
    guard.markSuccess();
    expect(guard.status().status).toBe('healthy');
    expect(guard.status().consecutiveFailures).toBe(0);
    expect(guard.status().cooldownUntil).toBeNull();
  });
});
