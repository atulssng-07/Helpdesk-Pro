import { describe, expect, it } from 'vitest';
import type { Access } from '../src/auth/permissions.js';
import {
  computeWeightedScore,
  employeePerfScope,
  normalizeMetricTo100,
  validateTemplateWeights,
  type KpiWeightItem,
} from '../src/dashboard/employee-perf.service.js';

const access = (overrides: Partial<Access> = {}): Access => ({
  roles: [],
  isAdmin: false,
  perms: {},
  levels: {},
  noRead: {},
  noWrite: {},
  ...overrides,
});

const engineerWeights: KpiWeightItem[] = [
  { key: 'sla', label: 'Completion & SLA', weight: 25, target: 90, higherIsBetter: true },
  { key: 'ftf', label: 'First-visit resolution', weight: 20, target: 85, higherIsBetter: true },
  { key: 'csat', label: 'Customer quality', weight: 20, target: 4.5, higherIsBetter: true },
  { key: 'quality', label: 'Repeat work & quality', weight: 15, target: 95, higherIsBetter: true },
  { key: 'attendance', label: 'Attendance', weight: 10, target: 95, higherIsBetter: true },
  { key: 'docs', label: 'Documentation', weight: 10, target: 100, higherIsBetter: true },
];

describe('Phase 5 Employee Performance — Scoring Engine', () => {
  it('validates weights strictly sum to 100 and rejects duplicates/negatives', () => {
    expect(validateTemplateWeights(engineerWeights).valid).toBe(true);
    expect(validateTemplateWeights([{ key: 'a', label: 'A', weight: 60, target: 10, higherIsBetter: true }]).valid).toBe(false);
    expect(validateTemplateWeights([
      { key: 'a', label: 'A', weight: 50, target: 10, higherIsBetter: true },
      { key: 'a', label: 'A2', weight: 50, target: 10, higherIsBetter: true },
    ]).valid).toBe(false);
  });

  it('normalizes metrics to 0-100 and returns null on missing data', () => {
    expect(normalizeMetricTo100(90, 90, true)).toBe(100);
    expect(normalizeMetricTo100(120, 90, true)).toBe(100);
    expect(normalizeMetricTo100(45, 90, true)).toBe(50);
    expect(normalizeMetricTo100(null, 90, true)).toBeNull();
  });

  it('marks scores provisional when data is missing or sample < minSampleSize, and unavailable when zero metrics', () => {
    const partial = computeWeightedScore(engineerWeights, { sla: 90, ftf: 85 }, 10, 5);
    expect(partial.scoreStatus).toBe('provisional');
    expect(partial.dataCoveragePct).toBe(45);
    expect(partial.score).toBe(100); // re-normalized over available metrics only — no penalty!

    const lowSample = computeWeightedScore(
      engineerWeights,
      { sla: 90, ftf: 85, csat: 4.5, quality: 95, attendance: 95, docs: 100 },
      2,
      5,
    );
    expect(lowSample.scoreStatus).toBe('provisional');

    const verified = computeWeightedScore(
      engineerWeights,
      { sla: 90, ftf: 85, csat: 4.5, quality: 95, attendance: 95, docs: 100 },
      10,
      5,
    );
    expect(verified.scoreStatus).toBe('verified');
    expect(verified.score).toBe(100);

    const none = computeWeightedScore(engineerWeights, {}, 0, 5);
    expect(none.scoreStatus).toBe('unavailable');
    expect(none.score).toBeNull();
  });

  it('resolves dynamic RBAC scopes properly', () => {
    expect(employeePerfScope(access({ isAdmin: true }))).toBe('all');
    expect(employeePerfScope(access({ perms: { Ticket: { report: 'own' } } }))).toBe('own');
    expect(employeePerfScope(access({ perms: { Customer: { read: 'all' } } }))).toBe('none');
  });
});
