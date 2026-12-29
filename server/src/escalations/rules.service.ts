/**
 * Escalation Matrix — Rule Configuration Service (Phase 2 safe foundation).
 *
 * Guarantees:
 *  - Every new rule is ALWAYS created inactive (is_active = false).
 *  - Activation is explicitly blocked in Phase 2 (until Phase 3 evaluation engine
 *    and activation safeguards are implemented and verified).
 *  - Every rule create/update writes an immutable append-only row into
 *    `escalation_rule_audit` inside the same database transaction.
 *  - Only supported channels ('in_app', 'email') are accepted; 'whatsapp' is rejected.
 *  - Zero hardcoded user IDs, role IDs, emails, or escalation timings.
 */
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import {
  COVERAGES,
  customers,
  ESCALATION_CHANNELS,
  ESCALATION_RECIPIENT_MODES,
  ESCALATION_SOURCE_TYPES,
  ESCALATION_TRIGGERS,
  escalationRuleAudit,
  escalationRules,
  PRIORITIES,
  roles,
  slaPolicies,
  ticketCategories,
  users,
  type Coverage,
  type EscalationChannel,
  type EscalationLevel,
  type EscalationRecipientMode,
  type EscalationSourceType,
  type EscalationTrigger,
  type Priority,
} from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';

export type EscalationRuleRow = typeof escalationRules.$inferSelect;

const TICKET_ONLY_TRIGGERS = new Set<EscalationTrigger>([
  'ticket_unassigned',
  'ticket_unacknowledged',
  'first_response_sla_breached',
  'resolution_sla_breached',
  'work_order_overdue',
  'complaint_reopened',
  'repeated_complaint',
  'critical_complaint',
]);
const CALL_ONLY_TRIGGERS = new Set<EscalationTrigger>(['scheduled_visit_missed']);

const optPositiveInt = z.preprocess(
  (v) => (v === undefined || v === null || (typeof v === 'string' && v.trim() === '') ? null : Number(v)),
  z.number().int().positive().nullable(),
);

const optString = (max: number) =>
  z.preprocess(
    (v) => (v === undefined || v === null || (typeof v === 'string' && v.trim() === '') ? null : String(v).trim()),
    z.string().max(max).nullable(),
  );

const ruleInputSchema = z.object({
  name: z.string().default(''),
  description: z.string().default(''),
  isActive: z.boolean().optional(),
  sourceType: z.string().default('ticket'),
  triggerType: z.string().default(''),
  targetLevel: z.string().default('L2'),
  directToManagement: z.boolean().default(false),
  priority: optString(2),
  customerId: optPositiveInt,
  customerGroup: optString(140),
  coverage: optString(20),
  categoryId: optPositiveInt,
  slaPolicyId: optPositiveInt,
  thresholdMinutes: z.coerce.number().int().default(0),
  useBusinessHours: z.boolean().default(true),
  includeSaturday: z.boolean().default(false),
  reminderIntervalMinutes: z.coerce.number().int().default(60),
  maxReminders: z.coerce.number().int().default(0),
  recipientMode: z.string().default('user'),
  recipientUserId: optPositiveInt,
  recipientRoleId: optPositiveInt,
  channels: z.array(z.string()).default(['in_app']),
  resolveCondition: z.record(z.string(), z.unknown()).optional(),
  includeExistingOpen: z.boolean().default(false),
  effectiveFrom: z.string().nullable().optional(),
  remarks: z.string().max(500).default(''),
});

const snapshotOf = (r: EscalationRuleRow): Record<string, unknown> => ({
  id: r.id,
  name: r.name,
  description: r.description,
  isActive: r.isActive,
  sourceType: r.sourceType,
  triggerType: r.triggerType,
  targetLevel: r.targetLevel,
  directToManagement: r.directToManagement,
  priority: r.priority,
  customerId: r.customerId,
  customerGroup: r.customerGroup,
  coverage: r.coverage,
  categoryId: r.categoryId,
  slaPolicyId: r.slaPolicyId,
  thresholdMinutes: r.thresholdMinutes,
  useBusinessHours: r.useBusinessHours,
  includeSaturday: r.includeSaturday,
  reminderIntervalMinutes: r.reminderIntervalMinutes,
  maxReminders: r.maxReminders,
  recipientMode: r.recipientMode,
  recipientUserId: r.recipientUserId,
  recipientRoleId: r.recipientRoleId,
  channels: r.channels,
  resolveCondition: r.resolveCondition,
  includeExistingOpen: r.includeExistingOpen,
  effectiveFrom: r.effectiveFrom ? r.effectiveFrom.toISOString() : null,
});

async function validateRule(db: Db, raw: unknown, current?: EscalationRuleRow) {
  const parsed = ruleInputSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw invalid({ form: parsed.error.issues[0]?.message ?? 'Invalid escalation rule data.' });
  }
  const i = parsed.data;
  const fields: Record<string, string> = {};

  if (i.isActive === true) {
    if (!current) {
      fields.isActive = 'New escalation rules must be created inactive. Activation is disabled in Phase 2.';
    } else {
      throw new HttpError(
        409,
        'Escalation rule activation is blocked until the evaluation engine and activation safeguards are implemented and verified (Phase 3+).',
      );
    }
  }

  const name = i.name.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 120) fields.name = 'Rule name must be 2 to 120 characters.';
  else {
    const [dup] = await db
      .select({ id: escalationRules.id })
      .from(escalationRules)
      .where(
        and(
          sql`lower(${escalationRules.name}) = lower(${name})`,
          isNull(escalationRules.deletedAt),
          current ? ne(escalationRules.id, current.id) : sql`true`,
        ),
      )
      .limit(1);
    if (dup) fields.name = `Escalation rule "${name}" already exists.`;
  }
  if (i.description.length > 2000) fields.description = 'Description can be at most 2000 characters.';

  if (!(ESCALATION_SOURCE_TYPES as readonly string[]).includes(i.sourceType)) {
    fields.sourceType = 'Choose ticket or service_call.';
  }
  const sourceType = i.sourceType as EscalationSourceType;

  if (!(ESCALATION_TRIGGERS as readonly string[]).includes(i.triggerType)) {
    fields.triggerType = 'Choose a valid escalation trigger.';
  } else if (i.triggerType === 'manual') {
    fields.triggerType = 'Manual escalations cannot be configured as automated rules.';
  } else if (sourceType === 'service_call' && TICKET_ONLY_TRIGGERS.has(i.triggerType as EscalationTrigger)) {
    fields.triggerType = `Trigger "${i.triggerType}" applies only to Work Orders (sourceType = ticket).`;
  } else if (sourceType === 'ticket' && CALL_ONLY_TRIGGERS.has(i.triggerType as EscalationTrigger)) {
    fields.triggerType = `Trigger "${i.triggerType}" applies only to Service Calls (sourceType = service_call).`;
  }
  const triggerType = i.triggerType as EscalationTrigger;

  if (i.targetLevel !== 'L1' && i.targetLevel !== 'L2') {
    fields.targetLevel = 'Choose L1 or L2.';
  }
  const targetLevel = i.targetLevel as EscalationLevel;

  if (i.directToManagement && targetLevel !== 'L2') {
    fields.directToManagement = 'Direct management escalation requires target level L2.';
  }

  if (i.priority !== null && !(PRIORITIES as readonly string[]).includes(i.priority)) {
    fields.priority = 'Choose P1, P2, P3 or P4.';
  } else if (triggerType === 'critical_complaint' && i.priority === null) {
    fields.priority = 'Critical complaint rules must explicitly specify a priority (P1–P4).';
  }
  if (i.coverage !== null && !(COVERAGES as readonly string[]).includes(i.coverage)) {
    fields.coverage = 'Choose Warranty, AMC or Chargeable.';
  }

  if (i.thresholdMinutes < 0 || i.thresholdMinutes > 129_600) {
    fields.thresholdMinutes = 'Threshold must be between 0 and 129,600 minutes (90 days).';
  }
  if (i.reminderIntervalMinutes < 0 || i.reminderIntervalMinutes > 10_080) {
    fields.reminderIntervalMinutes = 'Reminder interval must be between 0 and 10,080 minutes (7 days).';
  }
  if (i.maxReminders < 0 || i.maxReminders > 50) {
    fields.maxReminders = 'Max reminders must be between 0 and 50.';
  }
  if (i.maxReminders > 0 && i.reminderIntervalMinutes <= 0) {
    fields.reminderIntervalMinutes = 'Set a positive reminder interval when max reminders is greater than 0.';
  }

  // Notification channels: only in_app and email supported in current architecture (WhatsApp deferred)
  const channels = [...new Set(i.channels.map((c) => c.trim()))];
  if (!channels.length) {
    fields.channels = 'Choose at least one supported notification channel (in_app or email).';
  } else if (channels.some((c) => !(ESCALATION_CHANNELS as readonly string[]).includes(c))) {
    fields.channels = 'Unsupported notification channel. Only in_app and email are supported; WhatsApp is deferred.';
  }

  // Recipient mode & target validation
  if (!(ESCALATION_RECIPIENT_MODES as readonly string[]).includes(i.recipientMode)) {
    fields.recipientMode = 'Choose a valid recipient mode.';
  }
  const recipientMode = i.recipientMode as EscalationRecipientMode;

  if (recipientMode === 'user') {
    if (!i.recipientUserId) fields.recipientUserId = 'Choose an active recipient user.';
    else {
      const [u] = await db.select({ id: users.id, isActive: users.isActive }).from(users).where(eq(users.id, i.recipientUserId)).limit(1);
      if (!u || !u.isActive) fields.recipientUserId = 'Choose an active recipient user.';
    }
  } else if (recipientMode === 'role') {
    if (!i.recipientRoleId) fields.recipientRoleId = 'Choose an active recipient role.';
    else {
      const [r] = await db.select({ id: roles.id, isActive: roles.isActive }).from(roles).where(eq(roles.id, i.recipientRoleId)).limit(1);
      if (!r || !r.isActive) fields.recipientRoleId = 'Choose an active recipient role.';
    }
  } else if ((recipientMode === 'sla_policy_l1' || recipientMode === 'sla_policy_l2') && sourceType !== 'ticket') {
    fields.recipientMode = 'SLA policy recipients are supported only for Work Orders (sourceType = ticket).';
  } else if (recipientMode === 'coordinator' && sourceType !== 'service_call') {
    fields.recipientMode = 'Coordinator recipient mode is supported only for Service Calls (sourceType = service_call).';
  }

  // Reference FK validation
  if (i.customerId) {
    const [c] = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.id, i.customerId), isNull(customers.deletedAt))).limit(1);
    if (!c) fields.customerId = 'Customer not found.';
  }
  if (i.categoryId) {
    const [cat] = await db.select({ id: ticketCategories.id }).from(ticketCategories).where(and(eq(ticketCategories.id, i.categoryId), isNull(ticketCategories.deletedAt))).limit(1);
    if (!cat) fields.categoryId = 'Ticket category not found.';
  }
  if (i.slaPolicyId) {
    const [p] = await db.select({ id: slaPolicies.id }).from(slaPolicies).where(and(eq(slaPolicies.id, i.slaPolicyId), isNull(slaPolicies.deletedAt))).limit(1);
    if (!p) fields.slaPolicyId = 'SLA policy not found.';
  }

  let effectiveFrom: Date | null = null;
  if (i.effectiveFrom) {
    const d = new Date(i.effectiveFrom);
    if (Number.isNaN(d.getTime())) fields.effectiveFrom = 'Enter a valid effectiveFrom ISO timestamp.';
    else effectiveFrom = d;
  }

  if (Object.keys(fields).length) throw invalid(fields);

  return {
    remarks: i.remarks.trim(),
    values: {
      name,
      description: i.description.trim(),
      isActive: false, // Phase 2 invariant: always inactive
      sourceType,
      triggerType,
      targetLevel,
      directToManagement: i.directToManagement,
      priority: i.priority as Priority | null,
      customerId: i.customerId,
      customerGroup: i.customerGroup,
      coverage: i.coverage as Coverage | null,
      categoryId: i.categoryId,
      slaPolicyId: i.slaPolicyId,
      thresholdMinutes: i.thresholdMinutes,
      useBusinessHours: i.useBusinessHours,
      includeSaturday: i.useBusinessHours ? i.includeSaturday : false,
      reminderIntervalMinutes: i.reminderIntervalMinutes,
      maxReminders: i.maxReminders,
      recipientMode,
      recipientUserId: recipientMode === 'user' ? i.recipientUserId : null,
      recipientRoleId: recipientMode === 'role' ? i.recipientRoleId : null,
      channels: channels as EscalationChannel[],
      resolveCondition: i.resolveCondition ?? { autoResolveOnTicketClose: false },
      includeExistingOpen: i.includeExistingOpen,
      effectiveFrom,
    },
  };
}

export async function listEscalationRules(db: Db, filter: { triggerType?: string; sourceType?: string; isActive?: boolean } = {}) {
  const conds = [isNull(escalationRules.deletedAt)];
  if (filter.triggerType && (ESCALATION_TRIGGERS as readonly string[]).includes(filter.triggerType)) {
    conds.push(eq(escalationRules.triggerType, filter.triggerType as EscalationTrigger));
  }
  if (filter.sourceType && (ESCALATION_SOURCE_TYPES as readonly string[]).includes(filter.sourceType)) {
    conds.push(eq(escalationRules.sourceType, filter.sourceType as EscalationSourceType));
  }
  if (filter.isActive !== undefined) conds.push(eq(escalationRules.isActive, filter.isActive));

  return db
    .select()
    .from(escalationRules)
    .where(and(...conds))
    .orderBy(desc(escalationRules.updatedAt), desc(escalationRules.id));
}

export async function getEscalationRule(db: Db, id: number): Promise<EscalationRuleRow> {
  const [row] = await db
    .select()
    .from(escalationRules)
    .where(and(eq(escalationRules.id, id), isNull(escalationRules.deletedAt)))
    .limit(1);
  if (!row) throw notFound('Escalation rule');
  return row;
}

export async function createEscalationRule(db: Db, raw: unknown, actorId: number): Promise<EscalationRuleRow> {
  const { values, remarks } = await validateRule(db, raw);
  try {
    return await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(escalationRules)
        .values({ ...values, isActive: false, createdBy: actorId, updatedBy: actorId })
        .returning();
      await tx.insert(escalationRuleAudit).values({
        ruleId: created!.id,
        action: 'created',
        actorId,
        oldValues: null,
        newValues: snapshotOf(created!),
        remarks,
      });
      return created!;
    });
  } catch (err) {
    const constraint = (err as { cause?: { constraint?: string } }).cause?.constraint;
    if (constraint === 'escalation_rules_name_unique') {
      throw invalid({ name: 'An escalation rule with this name already exists.' });
    }
    throw err;
  }
}

export async function updateEscalationRule(db: Db, id: number, raw: unknown, actorId: number): Promise<EscalationRuleRow> {
  const current = await getEscalationRule(db, id);
  const { values, remarks } = await validateRule(db, raw, current);
  try {
    return await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(escalationRules)
        .set({ ...values, isActive: false, updatedBy: actorId, updatedAt: new Date() })
        .where(eq(escalationRules.id, id))
        .returning();
      await tx.insert(escalationRuleAudit).values({
        ruleId: id,
        action: 'updated',
        actorId,
        oldValues: snapshotOf(current),
        newValues: snapshotOf(updated!),
        remarks,
      });
      return updated!;
    });
  } catch (err) {
    const constraint = (err as { cause?: { constraint?: string } }).cause?.constraint;
    if (constraint === 'escalation_rules_name_unique') {
      throw invalid({ name: 'An escalation rule with this name already exists.' });
    }
    throw err;
  }
}

export async function listEscalationRuleAudit(db: Db, ruleId: number) {
  await getEscalationRule(db, ruleId);
  return db
    .select({
      id: escalationRuleAudit.id,
      ruleId: escalationRuleAudit.ruleId,
      action: escalationRuleAudit.action,
      actorId: escalationRuleAudit.actorId,
      actorName: users.fullName,
      oldValues: escalationRuleAudit.oldValues,
      newValues: escalationRuleAudit.newValues,
      remarks: escalationRuleAudit.remarks,
      createdAt: escalationRuleAudit.createdAt,
    })
    .from(escalationRuleAudit)
    .leftJoin(users, eq(users.id, escalationRuleAudit.actorId))
    .where(eq(escalationRuleAudit.ruleId, ruleId))
    .orderBy(desc(escalationRuleAudit.createdAt), desc(escalationRuleAudit.id));
}
