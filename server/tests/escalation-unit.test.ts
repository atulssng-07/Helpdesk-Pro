import { describe, expect, it } from 'vitest';
import { buildDeliveryDedupeKey, buildOccurrenceKey } from '../src/escalations/identity.js';
import { loadConfig } from '../src/config.js';
import { DOCTYPES } from '../src/auth/permissions.js';

describe('Escalation Matrix Phase 2 — unit tests', () => {
  it('builds deterministic occurrence keys that separate legitimate cycles', () => {
    const base = {
      ruleId: 12,
      sourceType: 'ticket' as const,
      sourceId: 405,
      triggerType: 'resolution_sla_breached' as const,
      cycleToken: 'res_due:2026-12-29T10:00:00.000Z:reopen:0',
    };
    expect(buildOccurrenceKey(base)).toBe(buildOccurrenceKey({ ...base }));
    expect(buildOccurrenceKey(base)).not.toBe(
      buildOccurrenceKey({ ...base, cycleToken: 'res_due:2026-12-29T10:00:00.000Z:reopen:1' }),
    );
    expect(buildOccurrenceKey(base)).not.toBe(
      buildOccurrenceKey({ ...base, ruleId: null, triggerType: 'manual', cycleToken: 'manual:abc-1' }),
    );
  });

  it('builds deterministic notification delivery dedupe keys', () => {
    const k1 = buildDeliveryDedupeKey({
      escalationId: 7,
      recipientUserId: 99,
      channel: 'in_app',
      kind: 'opened',
      sequence: 0,
    });
    const k2 = buildDeliveryDedupeKey({
      escalationId: 7,
      recipientUserId: 99,
      channel: 'email',
      kind: 'opened',
      sequence: 0,
    });
    const k3 = buildDeliveryDedupeKey({
      escalationId: 7,
      recipientUserId: 99,
      channel: 'in_app',
      kind: 'reminder',
      sequence: 1,
    });
    expect(k1).toBe('esc7:u99:in_app:opened:0');
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it('defaults safety feature flags to false', () => {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://helpdesk_test:pass@127.0.0.1:5432/helpdesk_escalation_test',
      NODE_ENV: 'test',
    });
    expect(cfg.escalation.engineEnabled).toBe(false);
    expect(cfg.escalation.externalNotificationsEnabled).toBe(false);
  });

  it('registers Escalation and Escalation Rule RBAC doctypes with expected actions', () => {
    expect(DOCTYPES.Escalation.owner).toBe(true);
    expect(DOCTYPES.Escalation.actions).toEqual(['read', 'create', 'write', 'approve', 'close', 'cancel', 'report', 'export']);
    expect(DOCTYPES['Escalation Rule'].owner).toBe(false);
    expect(DOCTYPES['Escalation Rule'].actions).toEqual(['read', 'create', 'write', 'settings']);
  });
});
