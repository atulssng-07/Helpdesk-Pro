import { describe, expect, it } from 'vitest';
import type { Access } from '../src/auth/permissions.js';
import { canAccessActionCentre, isValidActionTransition } from '../src/dashboard/action-centre.service.js';

const access = (overrides: Partial<Access> = {}): Access => ({
  roles: [],
  isAdmin: false,
  perms: {},
  levels: {},
  noRead: {},
  noWrite: {},
  ...overrides,
});

describe('Phase 7 Action Centre — Transition & RBAC Guards', () => {
  it('enforces valid lifecycle transitions and supports reopen from resolved/cancelled', () => {
    expect(isValidActionTransition('open', 'acknowledged')).toBe(true);
    expect(isValidActionTransition('acknowledged', 'in_progress')).toBe(true);
    expect(isValidActionTransition('in_progress', 'resolved')).toBe(true);
    expect(isValidActionTransition('resolved', 'open')).toBe(true);
    expect(isValidActionTransition('resolved', 'in_progress')).toBe(false);
    expect(isValidActionTransition('cancelled', 'resolved')).toBe(false);
  });

  it('requires explicit company-wide reporting access', () => {
    expect(canAccessActionCentre(access({ isAdmin: true }))).toBe(true);
    expect(canAccessActionCentre(access({ perms: { Escalation: { report: 'all' } } }))).toBe(true);
    expect(canAccessActionCentre(access({ perms: { Ticket: { report: 'all' } } }))).toBe(true);
    expect(canAccessActionCentre(access({ perms: { Ticket: { report: 'own' } } }))).toBe(false);
    expect(canAccessActionCentre(access({}))).toBe(false);
  });
});
