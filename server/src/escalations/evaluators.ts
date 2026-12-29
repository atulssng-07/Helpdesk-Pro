/**
 * Pure deterministic Escalation Matrix trigger evaluators (Phase 3).
 *
 * Reuses existing SLA clock (`sla/clock.ts`) and repeat-complaint rules (`tickets/history.service.ts`).
 * - Injectable `now` clock for deterministic testing.
 * - Asia/Kolkata timezone handling via existing SLA clock utilities.
 * - Never fabricates missing `assigned_at` timestamps; skips assignment-based triggers safely.
 * - Respects `On Hold: Customer` pauses, resolved/closed/cancelled states, and historical cutoffs.
 */
import type { Calendar, ClockRule } from '../sla/clock.js';
import { slaMinutesBetween } from '../sla/clock.js';
import type { RepeatRules } from '../tickets/history.service.js';
import type { EscalationRuleRecord } from './recipients.js';
import type { Coverage, EscalationTrigger, Priority, TicketStatus, CallStatus } from '../db/schema.js';
import { buildOccurrenceKey } from './identity.js';

export const OPEN_TICKET_STATUSES: readonly TicketStatus[] = [
  'New',
  'Acknowledged',
  'In Progress',
  'Visit Required',
  'On Hold: Customer',
  'On Hold: Material',
];

export const OPEN_CALL_STATUSES: readonly CallStatus[] = [
  'Pending Assignment',
  'Scheduled',
  'In Progress',
  'Reschedule Required',
  'Awaiting Material',
  'Awaiting Approval',
];

export type TicketEvalCandidate = {
  id: number;
  ticketNo: string;
  customerId: number;
  customerGroup: string;
  siteId: number;
  categoryId: number;
  subcategoryId: number;
  coverage: Coverage;
  priority: Priority;
  slaPolicyId: number;
  status: TicketStatus;
  agentId: number | null;
  assignedAt: Date | null;
  createdAt: Date;
  firstResponseAt: Date | null;
  responseDueAt: Date;
  resolutionDueAt: Date;
  resolvedAt: Date | null;
  closedAt: Date | null;
  holdStartedAt: Date | null;
  slaPausedMinutes: number;
  reopenCount: number;
  repeatCountInWindow: number;
};

export type ServiceCallEvalCandidate = {
  id: number;
  callNo: string;
  ticketId: number | null;
  customerId: number;
  customerGroup: string;
  categoryId: number;
  coverage: Coverage;
  priority: Priority;
  status: CallStatus;
  coordinatorId: number | null;
  scheduledDate: string | null;
  slotEnd: string | null;
  createdAt: Date;
  hasReached: boolean;
};

export type EvaluationMatch = {
  occurrenceKey: string;
  sourceType: 'ticket' | 'service_call';
  sourceId: number;
  ticketId: number | null;
  serviceCallId: number | null;
  customerId: number;
  assignedUserId: number | null;
  coordinatorUserId: number | null;
  triggerType: EscalationTrigger;
  level: 'L1' | 'L2';
  directManagement: boolean;
  reason: string;
  slaDeadlineAt: Date | null;
  breachedAt: Date;
  contextSnapshot: Record<string, unknown>;
};

export type EvaluationOutcome =
  | { matched: true; match: EvaluationMatch }
  | { matched: false; skippedReason: string };

const MINUTE = 60_000;

function clockRuleOf(rule: EscalationRuleRecord): ClockRule {
  return {
    businessHoursOnly: rule.useBusinessHours,
    includeSaturday: rule.useBusinessHours ? rule.includeSaturday : false,
  };
}

function elapsedMinutes(from: Date, to: Date, rule: EscalationRuleRecord, cal: Calendar): number {
  if (to <= from) return 0;
  return slaMinutesBetween(from, to, clockRuleOf(rule), cal);
}

/** Local YYYY-MM-DD + optional HH:MM in Asia/Kolkata converted to UTC Date (offset-safe). */
function scheduledEndInstant(scheduledDate: string, slotEnd: string | null, timezone: string): Date {
  const hhmm = slotEnd && /^\d{2}:\d{2}$/.test(slotEnd) ? slotEnd : '23:59';
  const [y, m, d] = scheduledDate.split('-').map(Number) as [number, number, number];
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(guess));
  const n = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const wall = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  const offsetMin = Math.round((wall - Math.floor(guess / 1000) * 1000) / MINUTE);
  return new Date(guess - offsetMin * MINUTE);
}

function matchesTicketScope(rule: EscalationRuleRecord, t: TicketEvalCandidate): string | null {
  if (rule.sourceType !== 'ticket') return 'rule_source_mismatch';
  if (!OPEN_TICKET_STATUSES.includes(t.status)) return 'ticket_not_open';
  if (rule.priority && rule.priority !== t.priority) return 'priority_mismatch';
  if (rule.customerId && rule.customerId !== t.customerId) return 'customer_mismatch';
  if (rule.customerGroup && rule.customerGroup.toLowerCase() !== t.customerGroup.toLowerCase()) return 'customer_group_mismatch';
  if (rule.coverage && rule.coverage !== t.coverage) return 'coverage_mismatch';
  if (rule.categoryId && rule.categoryId !== t.categoryId) return 'category_mismatch';
  if (rule.slaPolicyId && rule.slaPolicyId !== t.slaPolicyId) return 'sla_policy_mismatch';
  if (!rule.includeExistingOpen && rule.effectiveFrom && t.createdAt < rule.effectiveFrom) {
    return 'historical_record_excluded';
  }
  return null;
}

function matchesCallScope(rule: EscalationRuleRecord, c: ServiceCallEvalCandidate): string | null {
  if (rule.sourceType !== 'service_call') return 'rule_source_mismatch';
  if (!OPEN_CALL_STATUSES.includes(c.status)) return 'call_not_open';
  if (rule.priority && rule.priority !== c.priority) return 'priority_mismatch';
  if (rule.customerId && rule.customerId !== c.customerId) return 'customer_mismatch';
  if (rule.customerGroup && rule.customerGroup.toLowerCase() !== c.customerGroup.toLowerCase()) return 'customer_group_mismatch';
  if (rule.coverage && rule.coverage !== c.coverage) return 'coverage_mismatch';
  if (rule.categoryId && rule.categoryId !== c.categoryId) return 'category_mismatch';
  if (!rule.includeExistingOpen && rule.effectiveFrom && c.createdAt < rule.effectiveFrom) {
    return 'historical_record_excluded';
  }
  return null;
}

export function evaluateTicketRule(
  rule: EscalationRuleRecord,
  t: TicketEvalCandidate,
  cal: Calendar,
  repeat: RepeatRules,
  now: Date,
): EvaluationOutcome {
  const skip = matchesTicketScope(rule, t);
  if (skip) return { matched: false, skippedReason: skip };

  // Respect "On Hold: Customer" SLA pause for SLA / overdue / unacknowledged clocks
  const effectiveNow = t.holdStartedAt ?? now;
  const level = (rule.targetLevel === 'L1' ? 'L1' : 'L2') as 'L1' | 'L2';

  const makeMatch = (cycleToken: string, reason: string, slaDeadlineAt: Date | null): EvaluationOutcome => ({
    matched: true,
    match: {
      occurrenceKey: buildOccurrenceKey({
        ruleId: rule.id,
        sourceType: 'ticket',
        sourceId: t.id,
        triggerType: rule.triggerType,
        cycleToken,
      }),
      sourceType: 'ticket',
      sourceId: t.id,
      ticketId: t.id,
      serviceCallId: null,
      customerId: t.customerId,
      assignedUserId: t.agentId,
      coordinatorUserId: null,
      triggerType: rule.triggerType,
      level,
      directManagement: rule.directToManagement,
      reason,
      slaDeadlineAt,
      breachedAt: now,
      contextSnapshot: {
        ticketNo: t.ticketNo,
        priority: t.priority,
        status: t.status,
        coverage: t.coverage,
        reopenCount: t.reopenCount,
        ruleName: rule.name,
      },
    },
  });

  switch (rule.triggerType) {
    case 'ticket_unassigned': {
      if (t.agentId !== null) return { matched: false, skippedReason: 'already_assigned' };
      const mins = elapsedMinutes(t.createdAt, effectiveNow, rule, cal);
      if (mins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };
      return makeMatch(
        `unassigned:${t.createdAt.toISOString()}`,
        `Work Order ${t.ticketNo} has remained unassigned for ${mins} min (threshold ${rule.thresholdMinutes} min).`,
        null,
      );
    }

    case 'ticket_unacknowledged': {
      if (t.agentId === null) return { matched: false, skippedReason: 'unassigned' };
      if (t.status !== 'New' || t.firstResponseAt !== null) return { matched: false, skippedReason: 'already_acknowledged' };
      // Never fabricate historical assignment timestamps; unknown assignedAt is skipped safely.
      if (!t.assignedAt) return { matched: false, skippedReason: 'missing_assigned_at' };
      const mins = elapsedMinutes(t.assignedAt, effectiveNow, rule, cal);
      if (mins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };
      return makeMatch(
        `assigned:${t.assignedAt.toISOString()}`,
        `Work Order ${t.ticketNo} was assigned but not acknowledged for ${mins} min (threshold ${rule.thresholdMinutes} min).`,
        null,
      );
    }

    case 'first_response_sla_breached': {
      if (t.firstResponseAt !== null) return { matched: false, skippedReason: 'first_response_recorded' };
      if (effectiveNow <= t.responseDueAt) return { matched: false, skippedReason: 'not_breached' };
      const overdueMins = elapsedMinutes(t.responseDueAt, effectiveNow, rule, cal);
      if (overdueMins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };
      return makeMatch(
        `resp_sla:reopen:${t.reopenCount}`,
        `First response SLA breached for ${t.ticketNo} (${overdueMins} min overdue).`,
        t.responseDueAt,
      );
    }

    case 'resolution_sla_breached': {
      if (t.resolvedAt !== null) return { matched: false, skippedReason: 'already_resolved' };
      if (effectiveNow <= t.resolutionDueAt) return { matched: false, skippedReason: 'not_breached' };
      const overdueMins = elapsedMinutes(t.resolutionDueAt, effectiveNow, rule, cal);
      if (overdueMins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };
      return makeMatch(
        `res_sla:reopen:${t.reopenCount}`,
        `Resolution SLA breached for ${t.ticketNo} (${overdueMins} min overdue).`,
        t.resolutionDueAt,
      );
    }

    case 'work_order_overdue': {
      if (t.resolvedAt !== null) return { matched: false, skippedReason: 'already_resolved' };
      const mins = Math.max(0, elapsedMinutes(t.createdAt, effectiveNow, rule, cal) - t.slaPausedMinutes);
      if (mins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };
      return makeMatch(
        `wo_overdue:reopen:${t.reopenCount}`,
        `Work Order ${t.ticketNo} pending for ${mins} min (permitted duration ${rule.thresholdMinutes} min).`,
        t.resolutionDueAt,
      );
    }

    case 'critical_complaint': {
      // Fail closed: require explicit rule priority instead of assuming P1.
      if (!rule.priority) return { matched: false, skippedReason: 'missing_priority_config' };
      const mins = elapsedMinutes(t.createdAt, effectiveNow, rule, cal);
      if (mins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };
      return makeMatch(
        `critical:${t.priority}:reopen:${t.reopenCount}`,
        `Critical (${t.priority}) complaint ${t.ticketNo} requires management attention.`,
        t.resolutionDueAt,
      );
    }

    case 'repeated_complaint': {
      if (t.repeatCountInWindow < repeat.minCount) return { matched: false, skippedReason: 'below_repeat_threshold' };
      return makeMatch(
        `repeat:${t.siteId}:${t.categoryId}:reopen:${t.reopenCount}`,
        `Repeated complaint detected on ${t.ticketNo}: ${t.repeatCountInWindow} similar complaints in the last ${repeat.days} days (threshold ${repeat.minCount}).`,
        t.resolutionDueAt,
      );
    }

    case 'complaint_reopened': {
      if (t.reopenCount <= 0) return { matched: false, skippedReason: 'never_reopened' };
      return makeMatch(
        `reopen:${t.reopenCount}`,
        `Customer complaint ${t.ticketNo} was reopened (reopen #${t.reopenCount}).`,
        t.resolutionDueAt,
      );
    }

    default:
      return { matched: false, skippedReason: 'unsupported_ticket_trigger' };
  }
}

export function evaluateServiceCallRule(
  rule: EscalationRuleRecord,
  c: ServiceCallEvalCandidate,
  cal: Calendar,
  now: Date,
): EvaluationOutcome {
  const skip = matchesCallScope(rule, c);
  if (skip) return { matched: false, skippedReason: skip };

  if (rule.triggerType !== 'scheduled_visit_missed') {
    return { matched: false, skippedReason: 'unsupported_call_trigger' };
  }
  if (!c.scheduledDate) return { matched: false, skippedReason: 'not_scheduled' };
  if (c.hasReached) return { matched: false, skippedReason: 'engineer_reached_site' };

  const deadline = scheduledEndInstant(c.scheduledDate, c.slotEnd, cal.timezone);
  if (now <= deadline) return { matched: false, skippedReason: 'not_missed_yet' };
  const overdueMins = elapsedMinutes(deadline, now, rule, cal);
  if (overdueMins < rule.thresholdMinutes) return { matched: false, skippedReason: 'below_threshold' };

  const level = (rule.targetLevel === 'L1' ? 'L1' : 'L2') as 'L1' | 'L2';
  const slotKey = c.slotEnd && /^\d{2}:\d{2}$/.test(c.slotEnd) ? c.slotEnd : 'eod';
  return {
    matched: true,
    match: {
      occurrenceKey: buildOccurrenceKey({
        ruleId: rule.id,
        sourceType: 'service_call',
        sourceId: c.id,
        triggerType: rule.triggerType,
        cycleToken: `visit:${c.scheduledDate}:${slotKey}`,
      }),
      sourceType: 'service_call',
      sourceId: c.id,
      ticketId: null,
      serviceCallId: c.id,
      customerId: c.customerId,
      assignedUserId: null,
      coordinatorUserId: c.coordinatorId,
      triggerType: rule.triggerType,
      level,
      directManagement: rule.directToManagement,
      reason: `Scheduled site visit ${c.callNo} (${c.scheduledDate}${c.slotEnd ? ` ${c.slotEnd}` : ''}) was missed by ${overdueMins} min.`,
      slaDeadlineAt: deadline,
      breachedAt: now,
      contextSnapshot: {
        callNo: c.callNo,
        linkedTicketId: c.ticketId,
        priority: c.priority,
        status: c.status,
        scheduledDate: c.scheduledDate,
        slotEnd: c.slotEnd,
        ruleName: rule.name,
      },
    },
  };
}
