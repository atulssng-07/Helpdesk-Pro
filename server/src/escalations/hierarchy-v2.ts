/**
 * Escalation Hierarchy V2 — pure working-day progression & Director oversight engine.
 *
 * Reuses the existing SLA `Calendar` (business_hours, weekly working days, ERPNext holidays,
 * and Asia/Kolkata timezone). Never hardcodes Saturday/Sunday as holidays when configured working.
 *
 * All escalation feature flags remain disabled by default.
 */
import type { Calendar, DayHours } from '../sla/clock.js';

export type HierarchyLevel = 1 | 2 | 3;

export type HierarchyRoleKey = 'coordinator' | 'manager' | 'director';

export const HIERARCHY_ROLE_FOR_LEVEL: Record<HierarchyLevel, HierarchyRoleKey> = {
  1: 'coordinator',
  2: 'manager',
  3: 'director',
};

export type HierarchyStatus =
  | 'open'
  | 'acknowledged'
  | 'in_progress'
  | 'partial_action'
  | 'reassigned'
  | 'resolved'
  | 'cancelled'
  | 'reopened';

export type HierarchyActionRecord = {
  sequence: number;
  actorUserId: number;
  actorRole: HierarchyRoleKey | 'admin' | 'system';
  action: string;
  at: string;
};

export type HierarchyScheduleConfig = {
  /** Working-day interval between reminders after Level 3 is reached (default 1). */
  reminderIntervalWorkingDays?: number;
  /** Maximum post-Level-3 reminders before pausing reminders (default 5). */
  maxReminders?: number;
};

export type HierarchySchedule = {
  eligibleStartAt: Date;
  day1Date: string;
  level1At: Date;
  level2At: Date;
  level3At: Date;
};

export type HierarchyState = {
  complaintRef: string;
  eligibleStartAt: Date;
  currentLevel: HierarchyLevel;
  status: HierarchyStatus;
  responsibleUserId: number | null;
  workingDayAge: number;
  nextEscalationAt: Date | null;
  reminderCount: number;
  resolutionLevel: HierarchyLevel | null;
  resolvedByUserId: number | null;
  resolutionDurationMinutes: number | null;
  actions: HierarchyActionRecord[];
};

export type DirectorEventType =
  | 'entered_level_1'
  | 'coordinator_action'
  | 'progressed_to_level_2'
  | 'manager_action'
  | 'progressed_to_level_3'
  | 'level_3_reminder'
  | 'resolved'
  | 'cancelled'
  | 'reopened';

export type DirectorOversightNotification = {
  dedupeKey: string;
  category: 'director_monitoring' | 'formal_level_3_assignment';
  event: DirectorEventType;
  complaintRef: string;
  currentLevel: HierarchyLevel;
  responsibleRole: HierarchyRoleKey;
  responsibleUserId: number | null;
  workingDayAge: number;
  pendingDurationMinutes: number;
  nextEscalationAt: string | null;
  occurredAt: string;
  previousActions: HierarchyActionRecord[];
};

const MINUTE = 60_000;
const DAY_MS = 86_400_000;
const MAX_SEARCH_DAYS = 730;

/** Statuses that stop further hierarchy escalation. Acknowledgement, partial action, reassignment, and in_progress DO NOT stop progression. */
const TERMINAL_STATUSES = new Set<HierarchyStatus>(['resolved', 'cancelled']);

function offsetMinutes(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wall = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return Math.round((wall - Math.floor(at.getTime() / 1000) * 1000) / MINUTE);
}

function localDay(at: Date, timezone: string): { iso: string; dayOfWeek: number } {
  const shifted = new Date(at.getTime() + offsetMinutes(at, timezone) * MINUTE);
  return { iso: shifted.toISOString().slice(0, 10), dayOfWeek: shifted.getUTCDay() };
}

function atLocal(isoDate: string, hhmm: string, timezone: string): Date {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const first = guess - offsetMinutes(new Date(guess), timezone) * MINUTE;
  return new Date(guess - offsetMinutes(new Date(first), timezone) * MINUTE);
}

function nextIsoDate(isoDate: string): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

function workingWindow(isoDate: string, dayOfWeek: number, cal: Calendar): { open: Date; close: Date; day: DayHours } | null {
  if (cal.holidays.has(isoDate)) return null;
  const day = cal.days.find((d) => d.dayOfWeek === dayOfWeek);
  if (!day || !day.isWorking) return null;
  return {
    open: atLocal(isoDate, day.startTime, cal.timezone),
    close: atLocal(isoDate, day.endTime, cal.timezone),
    day,
  };
}

/** Finds the first eligible working-day instant at or after `from`. Outside working hours moves to next eligible opening. */
export function firstEligibleWorkingStart(from: Date, cal: Calendar): { isoDate: string; dayOfWeek: number; startAt: Date } {
  let { iso, dayOfWeek } = localDay(from, cal.timezone);
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const win = workingWindow(iso, dayOfWeek, cal);
    if (win) {
      if (from <= win.open) return { isoDate: iso, dayOfWeek, startAt: win.open };
      if (from < win.close) return { isoDate: iso, dayOfWeek, startAt: from };
    }
    iso = nextIsoDate(iso);
    dayOfWeek = (dayOfWeek + 1) % 7;
  }
  throw new Error('No eligible working day found in company calendar within 2 years.');
}

/** Returns the opening instant of the Nth subsequent eligible working day after `fromIsoDate`. */
export function nthNextWorkingDayOpening(fromIsoDate: string, fromDayOfWeek: number, count: number, cal: Calendar): { isoDate: string; dayOfWeek: number; openAt: Date } {
  if (!Number.isInteger(count) || count < 1) throw new Error('count must be a positive integer.');
  let iso = fromIsoDate;
  let dayOfWeek = fromDayOfWeek;
  let found = 0;
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    iso = nextIsoDate(iso);
    dayOfWeek = (dayOfWeek + 1) % 7;
    const win = workingWindow(iso, dayOfWeek, cal);
    if (win) {
      found += 1;
      if (found === count) return { isoDate: iso, dayOfWeek, openAt: win.open };
    }
  }
  throw new Error(`Could not find working day +${count} in company calendar within 2 years.`);
}

/** Computes the exact Day 1 -> Day 2 -> Day 3 hierarchy schedule from company calendar config. */
export function computeHierarchySchedule(eligibleInput: Date, cal: Calendar): HierarchySchedule {
  const day1 = firstEligibleWorkingStart(eligibleInput, cal);
  const day2 = nthNextWorkingDayOpening(day1.isoDate, day1.dayOfWeek, 1, cal);
  const day3 = nthNextWorkingDayOpening(day2.isoDate, day2.dayOfWeek, 1, cal);
  return {
    eligibleStartAt: day1.startAt,
    day1Date: day1.isoDate,
    level1At: day1.startAt,
    level2At: day2.openAt,
    level3At: day3.openAt,
  };
}

/** Counts elapsed working days starting at Day 1 (returns 1 on Day 1, 2 on Day 2, 3 on Day 3, ...). */
export function computeWorkingDayAge(eligibleStartAt: Date, at: Date, cal: Calendar): number {
  const start = firstEligibleWorkingStart(eligibleStartAt, cal);
  if (at <= start.startAt) return 1;
  let { isoDate: iso, dayOfWeek } = start;
  let age = 1;
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const nextIso = nextIsoDate(iso);
    const nextDow = (dayOfWeek + 1) % 7;
    const win = workingWindow(nextIso, nextDow, cal);
    if (win) {
      if (at < win.open) return age;
      age += 1;
    }
    iso = nextIso;
    dayOfWeek = nextDow;
  }
  return age;
}

/** Determines whether a complaint should progress to the next level or trigger a bounded L3 reminder. */
export function evaluateHierarchyTransition(
  state: HierarchyState,
  now: Date,
  cal: Calendar,
  cfg: HierarchyScheduleConfig = {},
): {
  nextLevel: HierarchyLevel;
  progressed: boolean;
  sendReminder: boolean;
  workingDayAge: number;
  nextEscalationAt: Date | null;
  directorEvent: DirectorEventType | null;
} {
  const schedule = computeHierarchySchedule(state.eligibleStartAt, cal);
  const workingDayAge = computeWorkingDayAge(schedule.eligibleStartAt, now, cal);

  if (TERMINAL_STATUSES.has(state.status)) {
    return {
      nextLevel: state.currentLevel,
      progressed: false,
      sendReminder: false,
      workingDayAge,
      nextEscalationAt: null,
      directorEvent: null,
    };
  }

  // Acknowledgement, partial_action, reassigned, in_progress, reopened ALL continue escalating.
  if (state.currentLevel === 1 && now >= schedule.level2At) {
    const nextAt = now >= schedule.level3At ? null : schedule.level3At;
    const targetLevel: HierarchyLevel = now >= schedule.level3At ? 3 : 2;
    return {
      nextLevel: targetLevel,
      progressed: true,
      sendReminder: false,
      workingDayAge,
      nextEscalationAt: nextAt,
      directorEvent: targetLevel === 3 ? 'progressed_to_level_3' : 'progressed_to_level_2',
    };
  }

  if (state.currentLevel === 2 && now >= schedule.level3At) {
    return {
      nextLevel: 3,
      progressed: true,
      sendReminder: false,
      workingDayAge,
      nextEscalationAt: computeNextReminderAt(schedule.level3At, state.reminderCount, cal, cfg),
      directorEvent: 'progressed_to_level_3',
    };
  }

  if (state.currentLevel === 3) {
    const maxReminders = Math.max(0, Math.min(cfg.maxReminders ?? 5, 20));
    const reminderAt = computeNextReminderAt(schedule.level3At, state.reminderCount, cal, cfg);
    if (state.reminderCount < maxReminders && reminderAt && now >= reminderAt) {
      return {
        nextLevel: 3,
        progressed: false,
        sendReminder: true,
        workingDayAge,
        nextEscalationAt: computeNextReminderAt(schedule.level3At, state.reminderCount + 1, cal, cfg),
        directorEvent: 'level_3_reminder',
      };
    }
    return {
      nextLevel: 3,
      progressed: false,
      sendReminder: false,
      workingDayAge,
      nextEscalationAt: state.reminderCount < maxReminders ? reminderAt : null,
      directorEvent: null,
    };
  }

  return {
    nextLevel: state.currentLevel,
    progressed: false,
    sendReminder: false,
    workingDayAge,
    nextEscalationAt: state.currentLevel === 1 ? schedule.level2At : schedule.level3At,
    directorEvent: null,
  };
}

function computeNextReminderAt(
  level3At: Date,
  reminderCount: number,
  cal: Calendar,
  cfg: HierarchyScheduleConfig,
): Date | null {
  const maxReminders = Math.max(0, Math.min(cfg.maxReminders ?? 5, 20));
  if (reminderCount >= maxReminders) return null;
  const interval = Math.max(1, Math.min(cfg.reminderIntervalWorkingDays ?? 1, 10));
  const l3Day = localDay(level3At, cal.timezone);
  const offset = (reminderCount + 1) * interval;
  return nthNextWorkingDayOpening(l3Day.iso, l3Day.dayOfWeek, offset, cal).openAt;
}

/** Builds a deduplicated Director notification, distinguishing monitoring updates from formal Level 3 assignment. */
export function buildDirectorOversightNotification(params: {
  event: DirectorEventType;
  state: HierarchyState;
  occurredAt: Date;
  actionSequence?: number;
}): DirectorOversightNotification {
  const { event, state, occurredAt } = params;
  const seq = params.actionSequence ?? state.actions.length;
  const pendingDurationMinutes = Math.max(0, Math.round((occurredAt.getTime() - state.eligibleStartAt.getTime()) / MINUTE));
  const isFormalLevel3 = event === 'progressed_to_level_3' || event === 'level_3_reminder';
  const suffix = event === 'level_3_reminder' ? `rem-${state.reminderCount + 1}` : `seq-${seq}`;
  return {
    dedupeKey: `v2:${state.complaintRef}:${event}:L${state.currentLevel}:${suffix}`,
    category: isFormalLevel3 ? 'formal_level_3_assignment' : 'director_monitoring',
    event,
    complaintRef: state.complaintRef,
    currentLevel: state.currentLevel,
    responsibleRole: HIERARCHY_ROLE_FOR_LEVEL[state.currentLevel],
    responsibleUserId: state.responsibleUserId,
    workingDayAge: state.workingDayAge,
    pendingDurationMinutes,
    nextEscalationAt: state.nextEscalationAt ? state.nextEscalationAt.toISOString() : null,
    occurredAt: occurredAt.toISOString(),
    previousActions: [...state.actions],
  };
}
