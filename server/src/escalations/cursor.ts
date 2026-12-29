/**
 * Escalation Matrix persistent cursor storage (`app_settings`).
 * Reuses existing repo convention (same as `erp_wo_sync_state` / `perf_last_checkin_sync`).
 * Zero schema migration required.
 */
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { appSettings } from '../db/schema.js';

export const CURSOR_KEY = 'escalation_scheduler_cursor';

export type SchedulerCursorState = {
  ticketCursorId: number | null;
  callCursorId: number | null;
  updatedAt: string | null;
};

const EMPTY_CURSOR: SchedulerCursorState = { ticketCursorId: null, callCursorId: null, updatedAt: null };

export async function readSchedulerCursor(db: Db): Promise<SchedulerCursorState> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, CURSOR_KEY)).limit(1);
  if (!row) return { ...EMPTY_CURSOR };
  try {
    const parsed = JSON.parse(row.value) as Partial<SchedulerCursorState>;
    return {
      ticketCursorId: typeof parsed.ticketCursorId === 'number' && Number.isInteger(parsed.ticketCursorId) ? parsed.ticketCursorId : null,
      callCursorId: typeof parsed.callCursorId === 'number' && Number.isInteger(parsed.callCursorId) ? parsed.callCursorId : null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return { ...EMPTY_CURSOR };
  }
}

export async function writeSchedulerCursor(db: Db, state: SchedulerCursorState): Promise<void> {
  const value = JSON.stringify({ ...state, updatedAt: new Date().toISOString() });
  await db
    .insert(appSettings)
    .values({ key: CURSOR_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}
