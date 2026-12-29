/**
 * Escalation Matrix occurrence identity & notification deduplication helpers.
 *
 * Unlike a partial unique index covering only open rows, these deterministic keys
 * identify a specific *occurrence cycle* of a trigger across ALL statuses
 * (OPEN, ACKNOWLEDGED, IN_PROGRESS, RESOLVED, CANCELLED).
 *
 * - Re-evaluating the same trigger occurrence never opens a duplicate escalation,
 *   even after the first escalation has been acknowledged, resolved, or cancelled.
 * - Legitimate new cycles (reopen, reassignment, reschedule, priority/SLA deadline
 *   change, or a new manual escalation) produce distinct keys.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { EscalationChannel, EscalationSourceType, EscalationTrigger } from '../db/schema.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type OccurrenceInput = {
  ruleId: number | null; // null for manual escalations
  sourceType: EscalationSourceType;
  sourceId: number;
  triggerType: EscalationTrigger;
  cycleToken: string;
};

const cleanPart = (v: string) => v.trim().replace(/[^a-zA-Z0-9._:@-]+/g, '_').slice(0, 80);

export function buildOccurrenceKey(input: OccurrenceInput): string {
  const rulePart = input.ruleId === null ? 'manual' : `r${input.ruleId}`;
  const key = `${rulePart}:${input.sourceType}:${input.sourceId}:${input.triggerType}:${cleanPart(input.cycleToken)}`;
  if (key.length > 240) throw new Error('Generated occurrence key exceeds column limit (240).');
  return key;
}

export function buildDeliveryDedupeKey(input: {
  escalationId: number;
  recipientUserId: number;
  channel: EscalationChannel;
  kind: 'opened' | 'reminder' | 'instruction' | 'resolved' | 'cancelled';
  sequence: number;
}): string {
  const key = `esc${input.escalationId}:u${input.recipientUserId}:${input.channel}:${input.kind}:${input.sequence}`;
  if (key.length > 260) throw new Error('Generated delivery dedupe key exceeds column limit (260).');
  return key;
}

/** Transaction-safe sequential escalation number: ESC-YYMM-#### (via doc_counters). */
export async function nextEscalationNo(tx: Tx, todayIso: string): Promise<string> {
  const yymm = `${todayIso.slice(2, 4)}${todayIso.slice(5, 7)}`;
  const key = `ESC-${yymm}`;
  const result = await tx.execute<{ last: number }>(sql`
    insert into doc_counters ("key", last)
    values (${key}, 1)
    on conflict ("key") do update
      set last = doc_counters.last + 1
    returning last
  `);
  const n = result.rows[0]?.last;
  if (!n || !Number.isSafeInteger(n) || n < 1) throw new Error('Invalid Escalation counter');
  return `${key}-${String(n).padStart(4, '0')}`;
}
