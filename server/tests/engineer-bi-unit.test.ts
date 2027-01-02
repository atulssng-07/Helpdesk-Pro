import { describe, expect, it } from 'vitest';
import type { Access } from '../src/auth/permissions.js';
import { computeDataConfidence, computeFairSlaPct, deriveEngineerInsights, engineerBiScope } from '../src/dashboard/engineer-bi.service.js';

const access = (overrides: Partial<Access> = {}): Access => ({
  roles: [],
  isAdmin: false,
  perms: {},
  levels: {},
  noRead: {},
  noWrite: {},
  ...overrides,
});

describe('Phase 4 Engineer BI — Fair Measurement & Insights', () => {
  it('computes data confidence without penalizing missing GPS', () => {
    expect(computeDataConfidence({ assigned: 5, hasAttendance: true, hasVerifiedVisits: true })).toBe('high');
    expect(computeDataConfidence({ assigned: 2, hasAttendance: false, hasVerifiedVisits: false })).toBe('medium');
    expect(computeDataConfidence({ assigned: 0, hasAttendance: false, hasVerifiedVisits: false })).toBe('low');
  });

  it('computes fair SLA % and returns null when eligible denominator is 0', () => {
    expect(computeFairSlaPct(3, 4)).toBe(75);
    expect(computeFairSlaPct(0, 0)).toBeNull();
  });

  it('generates constructive coaching/redistribution insights and non-penalizing GPS note', () => {
    const out = deriveEngineerInsights({
      open: 10,
      maxJobsPerDay: 4,
      repeatComplaints: 2,
      reopened: 0,
      overdueExclBlockers: 1,
      hasAttendance: false,
      verifiedVisits: 0,
    });
    const codes = out.map((x) => x.code);
    expect(codes).toContain('overloaded');
    expect(codes).toContain('repeat_failures');
    expect(codes).toContain('delayed_resolution');
    expect(codes).toContain('limited_gps');
  });

  it('resolves dynamic RBAC scope properly', () => {
    expect(engineerBiScope(access({ isAdmin: true }))).toBe('all');
    expect(engineerBiScope(access({ perms: { 'Engineer Performance': { read: 'all' } } }))).toBe('all');
    expect(engineerBiScope(access({ perms: { 'Engineer Performance': { read: 'own' } } }))).toBe('own');
    expect(engineerBiScope(access({ perms: { Customer: { read: 'all' } } }))).toBe('none');
  });
});
