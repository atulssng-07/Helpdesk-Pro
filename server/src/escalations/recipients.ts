/**
 * Escalation recipient resolution (Phase 3).
 *
 * Guarantees:
 *  - Never infers Director / management identity from usernames, emails, or role names.
 *  - Never hardcodes user IDs or role IDs.
 *  - Verifies every resolved recipient exists and is active.
 *  - Fails closed with a structured reason when recipient configuration is missing or inactive.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  roles,
  slaPolicyRules,
  userRoles,
  users,
  type Priority,
  type escalationRules,
} from '../db/schema.js';

export type EscalationRuleRecord = typeof escalationRules.$inferSelect;

export type ResolvedRecipient =
  | { ok: true; userIds: number[] }
  | { ok: false; reason: string };

export type RecipientContext = {
  slaPolicyId?: number | null;
  priority?: Priority | null;
  coordinatorUserId?: number | null;
};

export async function resolveRecipientsForRule(
  db: Db,
  rule: EscalationRuleRecord,
  ctx: RecipientContext,
): Promise<ResolvedRecipient> {
  if (rule.recipientMode === 'user') {
    if (!rule.recipientUserId) return { ok: false, reason: 'Rule recipientUserId is not configured.' };
    const [u] = await db
      .select({ id: users.id, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, rule.recipientUserId))
      .limit(1);
    if (!u) return { ok: false, reason: `Configured recipient user #${rule.recipientUserId} does not exist.` };
    if (!u.isActive) return { ok: false, reason: `Configured recipient user #${rule.recipientUserId} is inactive.` };
    return { ok: true, userIds: [u.id] };
  }

  if (rule.recipientMode === 'role') {
    if (!rule.recipientRoleId) return { ok: false, reason: 'Rule recipientRoleId is not configured.' };
    const [r] = await db
      .select({ id: roles.id, isActive: roles.isActive })
      .from(roles)
      .where(eq(roles.id, rule.recipientRoleId))
      .limit(1);
    if (!r || !r.isActive) return { ok: false, reason: `Configured recipient role #${rule.recipientRoleId} is missing or inactive.` };
    const rows = await db
      .selectDistinct({ id: users.id })
      .from(userRoles)
      .innerJoin(users, eq(users.id, userRoles.userId))
      .where(and(eq(userRoles.roleId, r.id), eq(users.isActive, true)));
    if (!rows.length) return { ok: false, reason: `No active users hold configured recipient role #${r.id}.` };
    return { ok: true, userIds: rows.map((x) => x.id).sort((a, b) => a - b) };
  }

  if (rule.recipientMode === 'sla_policy_l1' || rule.recipientMode === 'sla_policy_l2') {
    if (!ctx.slaPolicyId || !ctx.priority) {
      return { ok: false, reason: 'Source record lacks SLA policy or priority for SLA recipient resolution.' };
    }
    const [pr] = await db
      .select({
        l1: slaPolicyRules.escalateL1UserId,
        l2: slaPolicyRules.escalateL2UserId,
      })
      .from(slaPolicyRules)
      .where(and(eq(slaPolicyRules.policyId, ctx.slaPolicyId), eq(slaPolicyRules.priority, ctx.priority)))
      .limit(1);
    if (!pr) return { ok: false, reason: `SLA policy #${ctx.slaPolicyId} has no rule for priority ${ctx.priority}.` };
    const targetId = rule.recipientMode === 'sla_policy_l1' ? pr.l1 : pr.l2;
    const [u] = await db
      .select({ id: users.id, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, targetId))
      .limit(1);
    if (!u || !u.isActive) {
      return { ok: false, reason: `SLA ${rule.recipientMode} recipient user #${targetId} is missing or inactive.` };
    }
    return { ok: true, userIds: [u.id] };
  }

  if (rule.recipientMode === 'coordinator') {
    if (!ctx.coordinatorUserId) {
      return { ok: false, reason: 'Service call has no assigned coordinator user.' };
    }
    const [u] = await db
      .select({ id: users.id, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, ctx.coordinatorUserId))
      .limit(1);
    if (!u || !u.isActive) {
      return { ok: false, reason: `Coordinator user #${ctx.coordinatorUserId} is missing or inactive.` };
    }
    return { ok: true, userIds: [u.id] };
  }

  return { ok: false, reason: `Unsupported recipient mode: ${String(rule.recipientMode)}` };
}

export async function assertActiveUsers(db: Db, userIds: number[]): Promise<boolean> {
  if (!userIds.length) return false;
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, userIds), eq(users.isActive, true)));
  return rows.length === new Set(userIds).size;
}
