import { describe, expect, it } from 'vitest';
import { DOCTYPES, level, type Access } from '../src/auth/permissions.js';
import { hasAllRunoRead, hasAllRunoWrite } from '../src/runo/queries.js';
import { evaluateCallManagementCompatibility } from '../src/auth/rbac-preflight.js';

function makeAccess(perms: Access['perms'], isAdmin = false): Access {
  return {
    roles: isAdmin ? ['Admin'] : ['Custom Role'],
    isAdmin,
    perms,
    levels: {},
  } as Access;
}

describe('Dynamic Runo & Lystloc RBAC permission scopes (unit)', () => {
  it('enables owner-scoped (all vs own) configuration on Call Management and Attendance', () => {
    expect(DOCTYPES['Call Management'].owner).toBe(true);
    expect(DOCTYPES['Attendance'].owner).toBe(true);
    expect(DOCTYPES['Engineer Performance'].owner).toBe(true);
  });

  it('grants Admin company-wide Runo read and write access', () => {
    const admin = { id: 1, isAdmin: true, access: makeAccess({}, true) };
    expect(hasAllRunoRead(admin)).toBe(true);
    expect(hasAllRunoWrite(admin)).toBe(true);
  });

  it('grants non-admin company-wide Runo access strictly when permission scope is all (no role name hardcoding)', () => {
    const allReader = {
      id: 10,
      isAdmin: false,
      access: makeAccess({ 'Call Management': { read: 'all', write: 'own' } }),
    };
    expect(hasAllRunoRead(allReader)).toBe(true);
    expect(hasAllRunoWrite(allReader)).toBe(false);

    const ownReader = {
      id: 11,
      isAdmin: false,
      access: makeAccess({ 'Call Management': { read: 'own', write: 'own' } }),
    };
    expect(hasAllRunoRead(ownReader)).toBe(false);
    expect(hasAllRunoWrite(ownReader)).toBe(false);
  });

  it('denies company-wide access when viewer lacks Call Management permission or access object', () => {
    const noneViewer = { id: 12, isAdmin: false, access: makeAccess({}) };
    expect(hasAllRunoRead(noneViewer)).toBe(false);
    expect(hasAllRunoWrite(noneViewer)).toBe(false);
    expect(hasAllRunoRead({ id: 13, isAdmin: false })).toBe(false);
    expect(hasAllRunoWrite({ id: 14, isAdmin: false })).toBe(false);
  });

  it('resolves Attendance scope consistently via level()', () => {
    expect(level(makeAccess({ Attendance: { read: 'all' } }), 'Attendance', 'read')).toBe('all');
    expect(level(makeAccess({ Attendance: { read: 'own' } }), 'Attendance', 'read')).toBe('own');
    expect(level(makeAccess({}), 'Attendance', 'read')).toBe(false);
    expect(level(makeAccess({ Attendance: { read: 'all' } }, true), 'Attendance', 'read')).toBe('all');
  });

  it('evaluates Call Management compatibility preflight for compatible, incompatible, fresh-install, and custom roles', () => {
    // Fresh install (0 rows): compatible
    expect(evaluateCallManagementCompatibility([]).compatible).toBe(true);
    // Migrated Service Employee (only_if_owner=true): compatible
    expect(evaluateCallManagementCompatibility([
      { id: 161, roleName: 'Service Employee', onlyIfOwner: true, isEnabled: true, actions: ['read', 'write'] },
    ]).compatible).toBe(true);
    // Legacy Service Employee (only_if_owner=false): BLOCKED
    const bad = evaluateCallManagementCompatibility([
      { id: 161, roleName: 'Service Employee', onlyIfOwner: false, isEnabled: true, actions: ['read', 'write'] },
    ]);
    expect(bad.compatible).toBe(false);
    expect(bad.blockingGrants.map((g) => g.id)).toEqual([161]);
    // Intentional custom role with all-scope: allowed
    expect(evaluateCallManagementCompatibility([
      { id: 999, roleName: 'Regional Ops', onlyIfOwner: false, isEnabled: true, actions: ['read'] },
    ]).compatible).toBe(true);
  });
});
