import type pg from 'pg';
import { RunoError, type Budget } from './client.js';

export type SharedRunoBudgetOptions = {
  /** Sleep hook (injectable for unit tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Maximum bounded wait retries when ONLY the 10-second burst window is full. */
  maxBurstRetries?: number;
  /** Maximum single wait for a burst window slide (ms). */
  maxBurstWaitMs?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Rolling 24-hour allowance is deliberately stricter than an undocumented reset timezone. */
export class SharedRunoBudget implements Budget {
  private readonly usableDailyQuota: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxBurstRetries: number;
  private readonly maxBurstWaitMs: number;

  constructor(private readonly pool: pg.Pool, private readonly accountKey: string,
    private readonly dailyQuota: number, private readonly headroom: number,
    private readonly burstLimit = 10, options: SharedRunoBudgetOptions = {}) {
    const invalidFields: string[] = [];
    if (!accountKey || accountKey.length > 140) invalidFields.push('accountKey');
    if (!Number.isInteger(dailyQuota) || dailyQuota <= 0) invalidFields.push('dailyQuota');
    if (!Number.isInteger(headroom) || headroom < 0 || (Number.isInteger(dailyQuota) && dailyQuota > 0 && headroom >= dailyQuota)) invalidFields.push('headroom');
    if (!Number.isInteger(burstLimit) || burstLimit < 1 || burstLimit > 10) invalidFields.push('burstLimit');
    if (invalidFields.length) {
      throw new RunoError('verification', `Runo shared budget configuration is invalid (${invalidFields.join(', ')}).`);
    }
    this.usableDailyQuota = dailyQuota - Math.max(headroom, Math.ceil(dailyQuota * 0.1));
    if (this.usableDailyQuota < 1) throw new RunoError('verification', 'Runo shared budget has no usable daily allowance.');
    this.sleep = options.sleep ?? defaultSleep;
    this.maxBurstRetries = Math.max(0, Math.min(options.maxBurstRetries ?? 3, 5));
    this.maxBurstWaitMs = Math.max(100, Math.min(options.maxBurstWaitMs ?? 11_000, 15_000));
  }

  async acquire(): Promise<void> {
    for (let attempt = 0; attempt <= this.maxBurstRetries; attempt += 1) {
      let waitMs = 0;
      let connection: pg.PoolClient | undefined;
      try {
        connection = await this.pool.connect();
        await connection.query('BEGIN');
        await connection.query('INSERT INTO runo_api_budget (account_key) VALUES ($1) ON CONFLICT DO NOTHING', [this.accountKey]);
        await connection.query('SELECT account_key FROM runo_api_budget WHERE account_key = $1 FOR UPDATE', [this.accountKey]);
        await connection.query(`DELETE FROM runo_api_reservations WHERE account_key = $1 AND reserved_at <= clock_timestamp() - interval '24 hours'`, [this.accountKey]);
        const { rows } = await connection.query(`
          SELECT clock_timestamp() AS now,
            (SELECT cooldown_until FROM runo_api_budget WHERE account_key = $1) AS cooldown_until,
            (SELECT count(*)::int FROM runo_api_reservations WHERE account_key = $1 AND reserved_at > clock_timestamp() - interval '10 seconds') AS burst,
            (SELECT count(*)::int FROM runo_api_reservations WHERE account_key = $1 AND reserved_at > clock_timestamp() - interval '24 hours') AS daily,
            (SELECT min(reserved_at) FROM runo_api_reservations WHERE account_key = $1 AND reserved_at > clock_timestamp() - interval '10 seconds') AS oldest_burst
        `, [this.accountKey]);
        const state = rows[0];
        if (!state) {
          throw new RunoError('quota', 'Runo shared request budget state unavailable.');
        }
        if (state.cooldown_until && new Date(state.cooldown_until) > new Date(state.now)) {
          throw new RunoError('quota', 'Runo provider cooldown is active.');
        }
        if (state.daily >= this.usableDailyQuota) {
          throw new RunoError('quota', 'Runo rolling 24-hour request budget exhausted.');
        }
        if (state.burst >= this.burstLimit) {
          if (attempt >= this.maxBurstRetries) {
            throw new RunoError('quota', 'Runo burst request budget remained full after bounded wait.');
          }
          // Compute minimal wait for oldest reservation in the 10-second window to expire (+250ms safety buffer).
          const oldestMs = state.oldest_burst ? new Date(state.oldest_burst).getTime() : 0;
          const nowMs = new Date(state.now).getTime();
          const computed = oldestMs > 0 ? Math.max(250, oldestMs + 10_250 - nowMs) : 10_250;
          waitMs = Math.min(this.maxBurstWaitMs, computed);
          await connection.query('ROLLBACK');
        } else {
          await connection.query('INSERT INTO runo_api_reservations (account_key, reserved_at) VALUES ($1, clock_timestamp())', [this.accountKey]);
          await connection.query('COMMIT');
          return;
        }
      } catch (error) {
        if (connection) await connection.query('ROLLBACK').catch(() => {});
        if (error instanceof RunoError) throw error;
        throw new RunoError('quota', 'Runo shared request budget is unavailable.');
      } finally {
        connection?.release();
      }
      if (waitMs > 0) {
        await this.sleep(waitMs);
      }
    }
  }

  async noteRateLimit(retryAfterSeconds?: number): Promise<void> {
    const seconds = Math.max(10, Math.min(86_400, Number.isFinite(retryAfterSeconds) ? Math.ceil(retryAfterSeconds!) : 86_400));
    try {
      const result = await this.pool.query(`UPDATE runo_api_budget
        SET cooldown_until = greatest(coalesce(cooldown_until, clock_timestamp()), clock_timestamp() + ($2::int * interval '1 second'))
        WHERE account_key = $1`, [this.accountKey, seconds]);
      if (result.rowCount !== 1) throw new Error('budget row unavailable');
    } catch {
      throw new RunoError('quota', 'Runo shared cooldown could not be recorded; requests must remain disabled.');
    }
  }
}
