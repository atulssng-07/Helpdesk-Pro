import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { backoffDelayMs, escapeHtml, formatEscalationEmail } from '../src/escalations/notifications.service.js';
import { ESCALATION_LOCK_KEY } from '../src/escalations/scheduler.js';

describe('Escalation Matrix Phase 4 — unit tests', () => {
  it('defaults all scheduler, worker, notification, and reminder safety flags to false', () => {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://helpdesk_test:pass@127.0.0.1:5432/helpdesk_escalation_test',
      NODE_ENV: 'test',
    });
    expect(cfg.escalation.engineEnabled).toBe(false);
    expect(cfg.escalation.schedulerEnabled).toBe(false);
    expect(cfg.escalation.deliveryWorkerEnabled).toBe(false);
    expect(cfg.escalation.inAppNotificationsEnabled).toBe(false);
    expect(cfg.escalation.externalNotificationsEnabled).toBe(false);
    expect(cfg.escalation.remindersEnabled).toBe(false);
    expect(cfg.escalation.intervalSeconds).toBe(300);
    expect(cfg.escalation.deliveryMaxAttempts).toBe(3);
  });

  it('escapes HTML safely and includes plain-text fallback in escalation emails', () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    const mail = formatEscalationEmail({
      escalationId: 42,
      escalationNo: 'ESC-2612-0042',
      level: 'L2',
      sourceRef: 'WO-2612-0099',
      reason: 'Customer <VIP> "Server Down" & SLA breached',
      status: 'OPEN',
      slaDeadlineAt: '2026-12-29T10:00:00.000Z',
      publicUrl: 'https://service.dreamzcraft.test/',
    });
    expect(mail.subject).toBe('HelpDesk Pro | Management Escalation | ESC-2612-0042');
    expect(mail.html).not.toContain('<VIP>');
    expect(mail.html).toContain('&lt;VIP&gt;');
    expect(mail.html).toContain('https://service.dreamzcraft.test/escalations/42');
    expect(mail.text).toContain('ESC-2612-0042');
    expect(mail.text).toContain('WO-2612-0099');
  });

  it('computes bounded exponential backoff with jitter and stable advisory lock key', () => {
    expect(backoffDelayMs(1, 30_000, 3_600_000, 0.5)).toBe(30_000);
    expect(backoffDelayMs(2, 30_000, 3_600_000, 0.5)).toBe(60_000);
    expect(backoffDelayMs(20, 30_000, 300_000, 0.5)).toBe(300_000);
    expect(/^\d+$/.test(ESCALATION_LOCK_KEY)).toBe(true);
  });
});
