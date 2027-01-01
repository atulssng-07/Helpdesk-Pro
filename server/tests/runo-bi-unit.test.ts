import { describe, expect, it } from 'vitest';
import type { Access } from '../src/auth/permissions.js';
import { canReadAllRunoBi, canReadRunoBi, canWriteRunoBi, classifyCallStatus } from '../src/dashboard/runo-bi.service.js';

const access = (overrides: Partial<Access> = {}): Access => ({
  roles: [],
  isAdmin: false,
  perms: {},
  levels: {},
  noRead: {},
  noWrite: {},
  ...overrides,
});

describe('Phase 2 Runo BI — Status Classification (never from duration)', () => {
  it('classifies explicit connected statuses', () => {
    expect(classifyCallStatus({ direction: 'incoming', sourceStatus: 'answered', sourceTag: null })).toBe('connected');
    expect(classifyCallStatus({ direction: 'outgoing', sourceStatus: 'Connected', sourceTag: null })).toBe('connected');
    expect(classifyCallStatus({ direction: 'outgoing', sourceStatus: 'completed', sourceTag: null })).toBe('connected');
  });

  it('classifies unanswered tag and missed direction strictly', () => {
    expect(classifyCallStatus({ direction: 'incoming', sourceStatus: 'answered', sourceTag: 'unanswered' })).toBe('unanswered');
    expect(classifyCallStatus({ direction: 'missed', sourceStatus: null, sourceTag: null })).toBe('missed');
    expect(classifyCallStatus({ direction: 'outgoing', sourceStatus: 'no_answer', sourceTag: null })).toBe('unanswered');
    expect(classifyCallStatus({ direction: 'outgoing', sourceStatus: 'busy', sourceTag: null })).toBe('unanswered');
  });

  it('returns unknown when source_status and source_tag are missing/unrecognized', () => {
    expect(classifyCallStatus({ direction: 'incoming', sourceStatus: null, sourceTag: null })).toBe('unknown');
    expect(classifyCallStatus({ direction: 'outgoing', sourceStatus: 'custom_mystery', sourceTag: null })).toBe('unknown');
  });
});

describe('Phase 2 Runo BI — Dynamic RBAC Helpers', () => {
  it('distinguishes admin, all-scope, own-scope, and unauthorized users', () => {
    expect(canReadAllRunoBi(access({ isAdmin: true }))).toBe(true);
    expect(canReadRunoBi(access({ perms: { 'Call Management': { read: 'all' } } }))).toBe(true);
    expect(canReadAllRunoBi(access({ perms: { 'Call Management': { read: 'all' } } }))).toBe(true);

    const own = access({ perms: { 'Call Management': { read: 'own', write: 'own' } } });
    expect(canReadRunoBi(own)).toBe(true);
    expect(canWriteRunoBi(own)).toBe(true);
    expect(canReadAllRunoBi(own)).toBe(false);

    const none = access({ perms: { Ticket: { read: 'all' } } });
    expect(canReadRunoBi(none)).toBe(false);
    expect(canWriteRunoBi(none)).toBe(false);
  });
});
