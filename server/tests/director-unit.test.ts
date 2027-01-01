import { describe, expect, it } from 'vitest';
import type { Access } from '../src/auth/permissions.js';
import { addDaysIso, canAccessDirectorCentre, resolvePeriod } from '../src/dashboard/director.service.js';
import { dashboardsFor } from '../src/dashboard/dashboard.service.js';

const baseAccess = (overrides: Partial<Access> = {}): Access => ({
  roles: [],
  isAdmin: false,
  perms: {},
  levels: {},
  noRead: {},
  noWrite: {},
  ...overrides,
});

describe('Director Operational Command Centre — Period Resolution', () => {
  const today = '2027-01-15'; // Friday

  it('resolves today and yesterday correctly with matching comparison periods', () => {
    const t = resolvePeriod('today', today);
    expect(t.from).toBe('2027-01-15');
    expect(t.to).toBe('2027-01-15');
    expect(t.comparisonFrom).toBe('2027-01-14');
    expect(t.comparisonTo).toBe('2027-01-14');

    const y = resolvePeriod('yesterday', today);
    expect(y.from).toBe('2027-01-14');
    expect(y.to).toBe('2027-01-14');
    expect(y.comparisonFrom).toBe('2027-01-13');
    expect(y.comparisonTo).toBe('2027-01-13');
  });

  it('resolves this_week and last_week starting Monday', () => {
    const tw = resolvePeriod('this_week', today);
    expect(tw.from).toBe('2027-01-11'); // Monday
    expect(tw.to).toBe('2027-01-15');

    const lw = resolvePeriod('last_week', today);
    expect(lw.from).toBe('2027-01-04');
    expect(lw.to).toBe('2027-01-10');
    expect(lw.comparisonFrom).toBe('2026-12-28');
    expect(lw.comparisonTo).toBe('2027-01-03');
  });

  it('resolves this_month and last_month accurately across year boundary', () => {
    const tm = resolvePeriod('this_month', today);
    expect(tm.from).toBe('2027-01-01');
    expect(tm.to).toBe('2027-01-15');

    const lm = resolvePeriod('last_month', today);
    expect(lm.from).toBe('2026-12-01');
    expect(lm.to).toBe('2026-12-31');
  });

  it('validates custom periods and rejects inverted or excessive ranges', () => {
    expect(() => resolvePeriod('custom', today)).toThrow();
    expect(() => resolvePeriod('custom', today, '2027-01-20', '2027-01-10')).toThrow();
    expect(() => resolvePeriod('custom', today, '2025-01-01', '2027-01-01')).toThrow();

    const c = resolvePeriod('custom', today, '2027-01-01', '2027-01-10');
    expect(c.from).toBe('2027-01-01');
    expect(c.to).toBe('2027-01-10');
    expect(c.comparisonFrom).toBe('2026-12-22');
    expect(c.comparisonTo).toBe('2026-12-31');
  });

  it('addDaysIso handles month and leap-year boundaries', () => {
    expect(addDaysIso('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDaysIso('2027-01-01', -1)).toBe('2026-12-31');
  });
});

describe('Director Operational Command Centre — RBAC Gating', () => {
  it('allows Admin access and includes director dashboard', () => {
    const admin = baseAccess({ isAdmin: true, roles: ['Admin'] });
    expect(canAccessDirectorCentre(admin)).toBe(true);
    expect(dashboardsFor(admin).some((d) => d.key === 'director')).toBe(true);
  });

  it('allows explicit company-wide Ticket:report=all or Escalation:report=all', () => {
    const ticketAll = baseAccess({ perms: { Ticket: { read: 'all', report: 'all' } } });
    expect(canAccessDirectorCentre(ticketAll)).toBe(true);
    expect(dashboardsFor(ticketAll).some((d) => d.key === 'director')).toBe(true);

    const escAll = baseAccess({ perms: { Escalation: { read: 'all', report: 'all' } } });
    expect(canAccessDirectorCentre(escAll)).toBe(true);
    expect(dashboardsFor(escAll).some((d) => d.key === 'director')).toBe(true);
  });

  it('denies own-scope users and users without company-wide reporting access', () => {
    const ownOnly = baseAccess({ perms: { Ticket: { read: 'own', report: 'own' }, Escalation: { read: 'own', report: 'own' } } });
    expect(canAccessDirectorCentre(ownOnly)).toBe(false);
    expect(dashboardsFor(ownOnly).some((d) => d.key === 'director')).toBe(false);

    const noReport = baseAccess({ perms: { Ticket: { read: 'all' }, Engineer: { read: 'all' } } });
    expect(canAccessDirectorCentre(noReport)).toBe(false);
    expect(dashboardsFor(noReport).some((d) => d.key === 'director')).toBe(false);
  });
});
