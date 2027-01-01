import { describe, expect, it } from 'vitest';
import type { Calendar } from '../src/sla/clock.js';
import {
  buildDirectorOversightNotification,
  computeHierarchySchedule,
  computeWorkingDayAge,
  evaluateHierarchyTransition,
  type HierarchyState,
} from '../src/escalations/hierarchy-v2.js';

function makeCalendar(opts: { workingSaturday?: boolean; holidays?: string[] } = {}): Calendar {
  return {
    timezone: 'Asia/Kolkata',
    holidays: new Set(opts.holidays ?? []),
    days: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      dayOfWeek,
      isWorking: dayOfWeek === 0 ? false : dayOfWeek === 6 ? Boolean(opts.workingSaturday) : true,
      startTime: '09:30',
      endTime: '18:30',
    })),
  };
}

function baseState(overrides: Partial<HierarchyState> = {}): HierarchyState {
  return {
    complaintRef: 'ESC-V2-1001',
    eligibleStartAt: new Date('2027-01-04T04:00:00Z'), // Mon 2027-01-04 09:30 IST
    currentLevel: 1,
    status: 'open',
    responsibleUserId: 10,
    workingDayAge: 1,
    nextEscalationAt: null,
    reminderCount: 0,
    resolutionLevel: null,
    resolvedByUserId: null,
    resolutionDurationMinutes: null,
    actions: [],
    ...overrides,
  };
}

describe('Escalation Hierarchy V2 — working-day calculation & Director oversight', () => {
  it('progresses Day 1 -> Day 2 -> Day 3 across consecutive working days in Asia/Kolkata', () => {
    const cal = makeCalendar();
    const sched = computeHierarchySchedule(new Date('2027-01-04T05:30:00Z'), cal); // Mon 11:00 IST
    expect(sched.day1Date).toBe('2027-01-04');
    expect(sched.level2At.toISOString()).toBe('2027-01-05T04:00:00.000Z'); // Tue 09:30 IST
    expect(sched.level3At.toISOString()).toBe('2027-01-06T04:00:00.000Z'); // Wed 09:30 IST
  });

  it('starts outside working hours at next eligible opening and respects holidays & working Saturdays', () => {
    // Fri 2027-01-01 after closing (20:00 IST) with Sat working and Tue 2027-01-05 holiday
    const cal = makeCalendar({ workingSaturday: true, holidays: ['2027-01-05'] });
    const sched = computeHierarchySchedule(new Date('2027-01-01T14:30:00Z'), cal);
    expect(sched.day1Date).toBe('2027-01-02'); // Working Saturday!
    expect(sched.level2At.toISOString()).toBe('2027-01-04T04:00:00.000Z'); // Mon (Sun off)
    expect(sched.level3At.toISOString()).toBe('2027-01-06T04:00:00.000Z'); // Wed (Tue holiday skipped)
  });

  it('handles month-end and year-end boundaries cleanly', () => {
    const cal = makeCalendar({ holidays: ['2027-01-01'] });
    // Thu 2026-12-31 10:00 IST -> Fri Jan 1 holiday -> Sat/Sun off -> Mon Jan 4 -> Tue Jan 5
    const sched = computeHierarchySchedule(new Date('2026-12-31T04:30:00Z'), cal);
    expect(sched.day1Date).toBe('2026-12-31');
    expect(sched.level2At.toISOString()).toBe('2027-01-04T04:00:00.000Z');
    expect(sched.level3At.toISOString()).toBe('2027-01-05T04:00:00.000Z');
    expect(computeWorkingDayAge(sched.eligibleStartAt, new Date('2027-01-04T05:00:00Z'), cal)).toBe(2);
    expect(computeWorkingDayAge(sched.eligibleStartAt, new Date('2027-01-05T05:00:00Z'), cal)).toBe(3);
  });

  it('continues escalating when acknowledged, in_progress, partial_action, or reassigned', () => {
    const cal = makeCalendar();
    for (const status of ['acknowledged', 'in_progress', 'partial_action', 'reassigned', 'reopened'] as const) {
      const res = evaluateHierarchyTransition(
        baseState({ status }),
        new Date('2027-01-05T04:01:00Z'),
        cal,
      );
      expect(res.progressed).toBe(true);
      expect(res.nextLevel).toBe(2);
      expect(res.directorEvent).toBe('progressed_to_level_2');
    }
  });

  it('stops escalating ONLY when resolved or cancelled', () => {
    const cal = makeCalendar();
    for (const status of ['resolved', 'cancelled'] as const) {
      const res = evaluateHierarchyTransition(
        baseState({ status }),
        new Date('2027-01-08T05:00:00Z'),
        cal,
      );
      expect(res.progressed).toBe(false);
      expect(res.nextEscalationAt).toBeNull();
      expect(res.directorEvent).toBeNull();
    }
  });

  it('schedules bounded reminders after Level 3 and distinguishes Director monitoring vs formal Level 3', () => {
    const cal = makeCalendar();
    const l3State = baseState({ currentLevel: 3, reminderCount: 0 });
    const due = evaluateHierarchyTransition(
      l3State,
      new Date('2027-01-07T04:01:00Z'), // Thu 09:31 IST (1 working day after Wed L3)
      cal,
      { reminderIntervalWorkingDays: 1, maxReminders: 2 },
    );
    expect(due.sendReminder).toBe(true);
    expect(due.directorEvent).toBe('level_3_reminder');

    const capped = evaluateHierarchyTransition(
      baseState({ currentLevel: 3, reminderCount: 2 }),
      new Date('2027-01-12T04:01:00Z'),
      cal,
      { reminderIntervalWorkingDays: 1, maxReminders: 2 },
    );
    expect(capped.sendReminder).toBe(false);
    expect(capped.nextEscalationAt).toBeNull();

    const monNote = buildDirectorOversightNotification({
      event: 'coordinator_action',
      state: baseState({ currentLevel: 1, actions: [{ sequence: 1, actorUserId: 10, actorRole: 'coordinator', action: 'Called customer', at: '2027-01-04T06:00:00Z' }] }),
      occurredAt: new Date('2027-01-04T06:00:00Z'),
    });
    expect(monNote.category).toBe('director_monitoring');
    expect(monNote.previousActions).toHaveLength(1);

    const l3Note = buildDirectorOversightNotification({
      event: 'progressed_to_level_3',
      state: baseState({ currentLevel: 3, responsibleUserId: 1 }),
      occurredAt: new Date('2027-01-06T04:00:00Z'),
    });
    expect(l3Note.category).toBe('formal_level_3_assignment');
    expect(l3Note.dedupeKey).toBe('v2:ESC-V2-1001:progressed_to_level_3:L3:seq-0');
  });
});
