import { describe, expect, it } from 'vitest';
import type { Calendar } from '../src/sla/clock.js';
import type { RepeatRules } from '../src/tickets/history.service.js';
import {
  evaluateServiceCallRule,
  evaluateTicketRule,
  type ServiceCallEvalCandidate,
  type TicketEvalCandidate,
} from '../src/escalations/evaluators.js';
import { ESCALATION_ALLOWED_MOVES } from '../src/escalations/escalations.service.js';
import type { EscalationRuleRecord } from '../src/escalations/recipients.js';

const cal: Calendar = {
  timezone: 'Asia/Kolkata',
  days: [
    { dayOfWeek: 0, isWorking: false, startTime: '09:30', endTime: '18:00' },
    { dayOfWeek: 1, isWorking: true, startTime: '09:30', endTime: '18:00' },
    { dayOfWeek: 2, isWorking: true, startTime: '09:30', endTime: '18:00' },
    { dayOfWeek: 3, isWorking: true, startTime: '09:30', endTime: '18:00' },
    { dayOfWeek: 4, isWorking: true, startTime: '09:30', endTime: '18:00' },
    { dayOfWeek: 5, isWorking: true, startTime: '09:30', endTime: '18:00' },
    { dayOfWeek: 6, isWorking: false, startTime: '09:30', endTime: '18:00' },
  ],
  holidays: new Set(['2026-12-25']),
};

const repeat: RepeatRules = { minCount: 2, days: 90, exactSub: true, resolvedOnly: false, reopenSeparate: true };

const baseRule = (over: Partial<EscalationRuleRecord> = {}): EscalationRuleRecord => ({
  id: 10,
  name: 'Test Rule',
  description: '',
  isActive: true,
  sourceType: 'ticket',
  triggerType: 'ticket_unassigned',
  targetLevel: 'L2',
  directToManagement: true,
  priority: null,
  customerId: null,
  customerGroup: null,
  coverage: null,
  categoryId: null,
  slaPolicyId: null,
  thresholdMinutes: 60,
  useBusinessHours: false,
  includeSaturday: false,
  reminderIntervalMinutes: 30,
  maxReminders: 2,
  recipientMode: 'user',
  recipientUserId: 1,
  recipientRoleId: null,
  channels: ['in_app'],
  resolveCondition: { autoResolveOnTicketClose: false },
  includeExistingOpen: false,
  effectiveFrom: null,
  activatedAt: null,
  activatedBy: null,
  createdBy: 1,
  updatedBy: 1,
  createdAt: new Date('2026-12-28T04:00:00.000Z'),
  updatedAt: new Date('2026-12-28T04:00:00.000Z'),
  deletedAt: null,
  ...over,
});

const baseTicket = (over: Partial<TicketEvalCandidate> = {}): TicketEvalCandidate => ({
  id: 101,
  ticketNo: 'WO-2612-0001',
  customerId: 5,
  customerGroup: 'School',
  siteId: 9,
  categoryId: 2,
  subcategoryId: 3,
  coverage: 'AMC',
  priority: 'P1',
  slaPolicyId: 1,
  status: 'New',
  agentId: null,
  assignedAt: null,
  createdAt: new Date('2026-12-28T04:00:00.000Z'), // Mon 09:30 IST
  firstResponseAt: null,
  responseDueAt: new Date('2026-12-28T05:00:00.000Z'),
  resolutionDueAt: new Date('2026-12-28T08:00:00.000Z'),
  resolvedAt: null,
  closedAt: null,
  holdStartedAt: null,
  slaPausedMinutes: 0,
  reopenCount: 0,
  repeatCountInWindow: 1,
  ...over,
});

const baseCall = (over: Partial<ServiceCallEvalCandidate> = {}): ServiceCallEvalCandidate => ({
  id: 50,
  callNo: 'CALL-2612-0001',
  ticketId: null,
  customerId: 5,
  customerGroup: 'School',
  categoryId: 2,
  coverage: 'AMC',
  priority: 'P2',
  status: 'Scheduled',
  coordinatorId: 7,
  scheduledDate: '2026-12-28',
  slotEnd: '12:00', // IST = 06:30 UTC
  createdAt: new Date('2026-12-28T03:00:00.000Z'),
  hasReached: false,
  ...over,
});

describe('Escalation Matrix Phase 3 — trigger evaluators & lifecycle matrix', () => {
  it('evaluates unassigned ticket respecting threshold and direct L2 flag', () => {
    const rule = baseRule({ triggerType: 'ticket_unassigned', thresholdMinutes: 60 });
    expect(evaluateTicketRule(rule, baseTicket(), cal, repeat, new Date('2026-12-28T04:45:00.000Z')).matched).toBe(false);
    const hit = evaluateTicketRule(rule, baseTicket(), cal, repeat, new Date('2026-12-28T05:05:00.000Z'));
    expect(hit.matched).toBe(true);
    if (hit.matched) {
      expect(hit.match.level).toBe('L2');
      expect(hit.match.directManagement).toBe(true);
    }
  });

  it('skips ticket_unacknowledged when historical assigned_at is null and separates reassignment cycles', () => {
    const rule = baseRule({ triggerType: 'ticket_unacknowledged', thresholdMinutes: 30 });
    const nullAssigned = baseTicket({ agentId: 3, assignedAt: null });
    expect(evaluateTicketRule(rule, nullAssigned, cal, repeat, new Date('2026-12-28T10:00:00.000Z'))).toEqual({
      matched: false,
      skippedReason: 'missing_assigned_at',
    });

    const a1 = baseTicket({ agentId: 3, assignedAt: new Date('2026-12-28T04:00:00.000Z') });
    const a2 = baseTicket({ agentId: 4, assignedAt: new Date('2026-12-28T05:00:00.000Z') });
    const r1 = evaluateTicketRule(rule, a1, cal, repeat, new Date('2026-12-28T06:00:00.000Z'));
    const r2 = evaluateTicketRule(rule, a2, cal, repeat, new Date('2026-12-28T06:00:00.000Z'));
    expect(r1.matched && r2.matched && r1.match.occurrenceKey !== r2.match.occurrenceKey).toBe(true);
  });

  it('evaluates first response & resolution SLA breaches and respects On Hold: Customer pause', () => {
    const respRule = baseRule({ triggerType: 'first_response_sla_breached', thresholdMinutes: 0 });
    const resRule = baseRule({ triggerType: 'resolution_sla_breached', thresholdMinutes: 0 });
    expect(evaluateTicketRule(respRule, baseTicket(), cal, repeat, new Date('2026-12-28T05:30:00.000Z')).matched).toBe(true);

    // Paused before resolutionDueAt -> must NOT breach even when real clock is far past due
    const paused = baseTicket({ status: 'On Hold: Customer', holdStartedAt: new Date('2026-12-28T07:00:00.000Z') });
    expect(evaluateTicketRule(resRule, paused, cal, repeat, new Date('2026-12-29T12:00:00.000Z')).matched).toBe(false);
    expect(evaluateTicketRule(resRule, baseTicket(), cal, repeat, new Date('2026-12-28T08:01:00.000Z')).matched).toBe(true);
  });

  it('respects business hours, holidays, and Saturdays', () => {
    const bhRule = baseRule({ triggerType: 'ticket_unassigned', thresholdMinutes: 60, useBusinessHours: true, includeSaturday: false });
    // Ticket created on holiday 2026-12-25 -> Friday 25th (holiday), Sat 26th (off), Sun 27th (off) => 0 min elapsed on Sun
    const holidayTicket = baseTicket({ createdAt: new Date('2026-12-25T04:00:00.000Z') });
    expect(evaluateTicketRule(bhRule, holidayTicket, cal, repeat, new Date('2026-12-27T12:00:00.000Z')).matched).toBe(false);
    // With includeSaturday: true, Saturday 26th counts!
    const satRule = baseRule({ ...bhRule, includeSaturday: true });
    expect(evaluateTicketRule(satRule, holidayTicket, cal, repeat, new Date('2026-12-26T06:00:00.000Z')).matched).toBe(true);
  });

  it('evaluates overdue, critical, repeat, reopened, and excludes historical records by default', () => {
    const now = new Date('2026-12-28T10:00:00.000Z');
    expect(evaluateTicketRule(baseRule({ triggerType: 'work_order_overdue', thresholdMinutes: 120 }), baseTicket(), cal, repeat, now).matched).toBe(true);
    // critical_complaint fails closed when rule.priority is null (no unapproved P1 default)
    expect(evaluateTicketRule(baseRule({ triggerType: 'critical_complaint', priority: null, thresholdMinutes: 0 }), baseTicket({ priority: 'P1' }), cal, repeat, now)).toEqual({
      matched: false,
      skippedReason: 'missing_priority_config',
    });
    expect(evaluateTicketRule(baseRule({ triggerType: 'critical_complaint', priority: 'P1', thresholdMinutes: 0 }), baseTicket({ priority: 'P1' }), cal, repeat, now).matched).toBe(true);
    expect(evaluateTicketRule(baseRule({ triggerType: 'critical_complaint', priority: 'P1', thresholdMinutes: 0 }), baseTicket({ priority: 'P3' }), cal, repeat, now).matched).toBe(false);
    // Stable SLA occurrence_key across routine deadline recalculations; distinct key on reopen
    const resRule = baseRule({ triggerType: 'resolution_sla_breached', thresholdMinutes: 0 });
    const d1 = evaluateTicketRule(resRule, baseTicket({ resolutionDueAt: new Date('2026-12-28T07:00:00.000Z') }), cal, repeat, now);
    const d2 = evaluateTicketRule(resRule, baseTicket({ resolutionDueAt: new Date('2026-12-28T08:00:00.000Z') }), cal, repeat, now);
    const d3 = evaluateTicketRule(resRule, baseTicket({ resolutionDueAt: new Date('2026-12-28T08:00:00.000Z'), reopenCount: 1 }), cal, repeat, now);
    expect(d1.matched && d2.matched && d1.match.occurrenceKey === d2.match.occurrenceKey).toBe(true);
    expect(d1.matched && d3.matched && d1.match.occurrenceKey !== d3.match.occurrenceKey).toBe(true);
    expect(evaluateTicketRule(baseRule({ triggerType: 'repeated_complaint', thresholdMinutes: 0 }), baseTicket({ repeatCountInWindow: 2 }), cal, repeat, now).matched).toBe(true);
    expect(evaluateTicketRule(baseRule({ triggerType: 'complaint_reopened', thresholdMinutes: 0 }), baseTicket({ reopenCount: 1 }), cal, repeat, now).matched).toBe(true);

    // Historical record excluded unless includeExistingOpen = true
    const histRule = baseRule({ effectiveFrom: new Date('2026-12-28T05:00:00.000Z'), includeExistingOpen: false });
    expect(evaluateTicketRule(histRule, baseTicket(), cal, repeat, now)).toEqual({
      matched: false,
      skippedReason: 'historical_record_excluded',
    });
    expect(evaluateTicketRule({ ...histRule, includeExistingOpen: true }, baseTicket(), cal, repeat, now).matched).toBe(true);

    // Closed / Cancelled skipped
    expect(evaluateTicketRule(baseRule({ triggerType: 'critical_complaint', priority: 'P1', thresholdMinutes: 0 }), baseTicket({ status: 'Resolved' }), cal, repeat, now).matched).toBe(false);
    expect(evaluateTicketRule(baseRule({ triggerType: 'critical_complaint', priority: 'P1', thresholdMinutes: 0 }), baseTicket({ status: 'Cancelled' }), cal, repeat, now).matched).toBe(false);
  });

  it('evaluates missed scheduled service visit and separates rescheduled visit cycles', () => {
    const rule = baseRule({ sourceType: 'service_call', triggerType: 'scheduled_visit_missed', thresholdMinutes: 30 });
    // Before slotEnd (12:00 IST = 06:30 UTC) + 30 min -> not missed
    expect(evaluateServiceCallRule(rule, baseCall(), cal, new Date('2026-12-28T06:45:00.000Z')).matched).toBe(false);
    // Reached site -> not missed
    expect(evaluateServiceCallRule(rule, baseCall({ hasReached: true }), cal, new Date('2026-12-28T08:00:00.000Z')).matched).toBe(false);
    // Missed after 07:00 UTC; rescheduling produces a new occurrenceKey
    const m1 = evaluateServiceCallRule(rule, baseCall(), cal, new Date('2026-12-28T07:30:00.000Z'));
    const m2 = evaluateServiceCallRule(rule, baseCall({ scheduledDate: '2026-12-29' }), cal, new Date('2026-12-29T07:30:00.000Z'));
    expect(m1.matched && m2.matched && m1.match.occurrenceKey !== m2.match.occurrenceKey).toBe(true);
  });

  it('enforces strict terminal escalation lifecycle transitions', () => {
    expect(ESCALATION_ALLOWED_MOVES.OPEN).toEqual(['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED']);
    expect(ESCALATION_ALLOWED_MOVES.ACKNOWLEDGED).toEqual(['IN_PROGRESS', 'RESOLVED', 'CANCELLED']);
    expect(ESCALATION_ALLOWED_MOVES.IN_PROGRESS).toEqual(['RESOLVED', 'CANCELLED']);
    expect(ESCALATION_ALLOWED_MOVES.RESOLVED).toEqual([]);
    expect(ESCALATION_ALLOWED_MOVES.CANCELLED).toEqual([]);
  });
});
