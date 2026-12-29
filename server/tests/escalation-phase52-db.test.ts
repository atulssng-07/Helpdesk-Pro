import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { escalationDeliveries, escalations, notifications } from '../src/db/schema.js';
import { processDeliveryOutbox } from '../src/escalations/notifications.service.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, pool, testApp, ZONE } from './helpers.js';

async function seedBase() {
  const admin = await makeUser('p52_admin', 'test-pass-123', true, 'Admin');
  await pool.query(`update users set email = 'admin@example.test' where id = $1`, [admin.id]);
  const coord = await makeUser('p52_coord', 'test-pass-123', true, 'Service Coordinator');
  await pool.query(`update users set email = 'coord@example.test' where id = $1`, [coord.id]);
  const cust = await makeCustomer({ customerName: 'Phase 5.2 Customer' });
  const contact = await makeContact(cust.id);
  const site = (
    await pool.query(
      `insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status)
       values ($1, 'S-P52-1', 'P52 Site', '10 Test Rd', 'Dehradun', 'Uttarakhand', '248001', $2, 'Active') returning id`,
      [cust.id, ZONE.dehradun],
    )
  ).rows[0];
  const cat = (await pool.query(`insert into ticket_categories (category_name, default_priority) values ('P52Cat', 'P1') returning id`)).rows[0];
  const sub = (await pool.query(`insert into ticket_categories (category_name, parent_id, default_priority) values ('P52Sub', $1, 'P1') returning id`, [cat.id])).rows[0];
  const sla = (await pool.query(`insert into sla_policies (policy_name, is_default, is_active) values ('P52 SLA', true, true) returning id`)).rows[0];
  await pool.query(
    `insert into sla_policy_rules (policy_id, priority, response_hrs, resolution_hrs, business_hours_only, include_saturday, escalate_l1_user_id, escalate_l2_user_id)
     values ($1, 'P1', 1, 2, false, false, $2, $2)`,
    [sla.id, admin.id],
  );
  const t = (
    await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status)
       values ('WO-2612-8521', 'Phone', $1, $2, $3, $4, $5, 'Outage', 'Desc', 'AMC', 'P1', $6, now(), now(), 'Free (AMC)', 'New') returning id`,
      [cust.id, site.id, contact.id, cat.id, sub.id, sla.id],
    )
  ).rows[0];
  const [esc] = await db
    .insert(escalations)
    .values({
      escalationNo: 'ESC-2612-5201',
      sourceType: 'ticket',
      ticketId: Number(t.id),
      customerId: cust.id,
      triggerType: 'resolution_sla_breached',
      level: 'L2',
      directManagement: true,
      status: 'OPEN',
      reason: 'Reliability verification',
      occurrenceKey: 'p52-k1',
    })
    .returning();
  return { admin, coord, cust, ticketId: Number(t.id), esc: esc! };
}

describe('Escalation Matrix Phase 5.2 — fencing, recipient auth & sourceId scope', () => {
  it('suppresses delivery when active recipient lacks Escalation or underlying source permissions', async () => {
    const { coord, esc } = await seedBase();
    await db.insert(escalationDeliveries).values({
      escalationId: esc.id,
      recipientUserId: coord.id, // active user, but ZERO Escalation grants
      channel: 'in_app',
      dedupeKey: 'p52-revoked-1',
      status: 'PENDING',
      payloadSnapshot: { kind: 'opened', sourceRef: 'WO-2612-8521' },
    });

    const out = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: false,
    });
    expect(out.suppressed).toBe(1);
    expect(out.sent).toBe(0);
    const [d] = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.dedupeKey, 'p52-revoked-1'));
    expect(d!.status).toBe('SKIPPED');
    expect(d!.lastError).toMatch(/no longer authorized/i);
    expect(await db.select().from(notifications)).toHaveLength(0);
  });

  it('fences stale workers via claimToken and prevents blind email resend after lease expiry', async () => {
    const { admin, esc } = await seedBase();
    const [row] = await db
      .insert(escalationDeliveries)
      .values({
        escalationId: esc.id,
        recipientUserId: admin.id,
        channel: 'email',
        dedupeKey: 'p52-fence-email-1',
        status: 'PENDING',
        payloadSnapshot: { kind: 'opened', sourceRef: 'WO-2612-8521' },
      })
      .returning();

    let enteredProvider!: () => void;
    let releaseWorkerA!: () => void;
    const providerEntered = new Promise<void>((resolve) => { enteredProvider = resolve; });
    const workerAGate = new Promise<void>((resolve) => { releaseWorkerA = resolve; });

    const workerAMail = vi.fn().mockImplementation(async () => {
      enteredProvider();
      await workerAGate;
      return { messageId: 'late-ok' };
    });
    const workerBMail = vi.fn().mockResolvedValue({ messageId: 'should-not-send' });

    const t0 = new Date('2026-12-29T10:00:00.000Z');
    // 1. Worker A claims delivery and pauses inside external email provider call.
    const workerAPromise = processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: true,
      now: t0,
      emailSender: workerAMail,
    });
    await providerEntered;

    // 2. Simulate lease expiry while Worker A is still paused in-flight.
    const tExpired = new Date(t0.getTime() + 10 * 60_000);
    await db
      .update(escalationDeliveries)
      .set({ nextRetryAt: new Date(tExpired.getTime() - 1_000) })
      .where(eq(escalationDeliveries.id, row!.id));

    // 3. Worker B reclaims the row with a new claimToken. Because dispatchAttemptedAt is already stamped,
    //    Worker B MUST NOT blindly resend the email and MUST mark it FAILED / AMBIGUOUS.
    const resB = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: true,
      now: tExpired,
      emailSender: workerBMail,
    });
    expect(resB.claimed).toBe(1);
    expect(resB.ambiguous).toBe(1);
    expect(resB.sent).toBe(0);
    expect(workerBMail).not.toHaveBeenCalled();

    // 4. Worker A resumes after Worker B finalized. Stale claimToken MUST match 0 rows and MUST NOT overwrite.
    releaseWorkerA();
    const resA = await workerAPromise;
    expect(workerAMail).toHaveBeenCalledTimes(1);
    expect(resA.sent).toBe(0);

    const [finalRow] = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.id, row!.id));
    expect(finalRow!.status).toBe('FAILED');
    expect(finalRow!.lastError).toMatch(/^AMBIGUOUS:/);
  });

  it('safely retries email when a prior worker crashed before dispatchAttemptedAt was stamped', async () => {
    const { admin, esc } = await seedBase();
    await db.insert(escalationDeliveries).values({
      escalationId: esc.id,
      recipientUserId: admin.id,
      channel: 'email',
      dedupeKey: 'p52-pre-dispatch-crash-1',
      status: 'PENDING',
      payloadSnapshot: { kind: 'opened', sourceRef: 'WO-2612-8521', claimToken: 'old-pre-dispatch-token' },
    });

    const staleUpdate = await db
      .update(escalationDeliveries)
      .set({ status: 'FAILED', lastError: 'stale overwrite' })
      .where(sql`${escalationDeliveries.dedupeKey} = 'p52-pre-dispatch-crash-1' and ${escalationDeliveries.payloadSnapshot}->>'claimToken' = 'wrong-token'`)
      .returning();
    expect(staleUpdate).toHaveLength(0);

    const fakeMail = vi.fn().mockResolvedValue({ messageId: 'recovered-ok' });
    const res = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: true,
      emailSender: fakeMail,
    });
    expect(res.sent).toBe(1);
    expect(fakeMail).toHaveBeenCalledTimes(1);
  });

  it('enforces underlying Ticket scope on sourceId filtering and returns priority/aging aggregates', async () => {
    const { app } = testApp();
    const { admin, coord, ticketId } = await seedBase();
    const adminAgent = await loggedIn(app, admin.username);
    const coordAgent = await loggedIn(app, coord.username);

    // Non-admin cannot bypass authorization with sourceId filter
    expect((await coordAgent.get(`/api/escalations?sourceType=ticket&sourceId=${ticketId}`)).status).toBe(403);

    const list = await adminAgent.get(`/api/escalations?sourceType=ticket&sourceId=${ticketId}`);
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);

    const dash = await adminAgent.get(`/api/escalations/dashboard?sourceType=ticket&sourceId=${ticketId}`);
    expect(dash.status).toBe(200);
    expect(dash.body.byPriority).toEqual([{ priority: 'P1', count: 1 }]);
    expect(dash.body.pendingAckAging).toEqual([{ bucket: '< 1h', count: 1 }]);
    expect(Array.isArray(dash.body.trend)).toBe(true);
    expect(dash.body.trend).toHaveLength(1);
    expect(dash.body.trend[0].created).toBe(1);
    expect(dash.body.trend[0].resolved).toBe(0);

    // Non-matching siteId returns zero records; matching siteId returns the seeded record
    const siteRows = (await pool.query(`select site_id from tickets where id = $1`, [ticketId])).rows[0];
    const siteHit = await adminAgent.get(`/api/escalations?siteId=${siteRows.site_id}`);
    expect(siteHit.status).toBe(200);
    expect(siteHit.body.items).toHaveLength(1);
    const siteMiss = await adminAgent.get('/api/escalations?siteId=999999');
    expect(siteMiss.status).toBe(200);
    expect(siteMiss.body.items).toHaveLength(0);
    const dashMiss = await adminAgent.get('/api/escalations/dashboard?siteId=999999');
    expect(dashMiss.status).toBe(200);
    expect(dashMiss.body.cards.active).toBe(0);

    // Trend counts older escalations resolved in the selected window independently of createdAt,
    // and never counts CANCELLED as resolved.
    const todayIso = new Date().toISOString().slice(0, 10);
    await db.insert(escalations).values([
      {
        escalationNo: 'ESC-2612-5202',
        sourceType: 'ticket',
        ticketId,
        customerId: (await pool.query(`select customer_id from tickets where id = $1`, [ticketId])).rows[0].customer_id,
        triggerType: 'first_response_sla_breached',
        level: 'L1',
        directManagement: false,
        status: 'RESOLVED',
        reason: 'Old escalation resolved today',
        resolutionNote: 'Resolved cleanly',
        occurrenceKey: 'p52-trend-res-1',
        breachedAt: new Date(Date.now() - 5 * 86_400_000),
        createdAt: new Date(Date.now() - 5 * 86_400_000),
        resolvedAt: new Date(),
      },
      {
        escalationNo: 'ESC-2612-5203',
        sourceType: 'ticket',
        ticketId,
        customerId: (await pool.query(`select customer_id from tickets where id = $1`, [ticketId])).rows[0].customer_id,
        triggerType: 'manual',
        level: 'L2',
        directManagement: true,
        status: 'CANCELLED',
        reason: 'Cancelled today should not count as resolved',
        cancelReason: 'Duplicate',
        occurrenceKey: 'p52-trend-can-1',
        breachedAt: new Date(),
        cancelledAt: new Date(),
      },
    ]);
    const rangeDash = await adminAgent.get(`/api/escalations/dashboard?from=${todayIso}&to=${todayIso}`);
    expect(rangeDash.status).toBe(200);
    const todayPoint = (rangeDash.body.trend as { day: string; created: number; resolved: number }[]).find((p) => p.day === todayIso);
    expect(todayPoint?.resolved).toBe(1);

    // activeOnly=true must NEVER return terminal records even with explicit terminal status param
    const activeRes = await adminAgent.get('/api/escalations?activeOnly=true&status=RESOLVED');
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.items).toHaveLength(0);
    const activeCan = await adminAgent.get('/api/escalations?activeOnly=true&status=CANCELLED');
    expect(activeCan.status).toBe(200);
    expect(activeCan.body.items).toHaveLength(0);

    // Normal history query still returns RESOLVED record
    const histRes = await adminAgent.get('/api/escalations?status=RESOLVED');
    expect(histRes.status).toBe(200);
    expect(histRes.body.items).toHaveLength(1);

    // Mismatched customerId + siteId returns empty set (no cross-customer leak)
    const mismatch = await adminAgent.get('/api/escalations?customerId=999999&siteId=' + siteRows.site_id);
    expect(mismatch.status).toBe(200);
    expect(mismatch.body.items).toHaveLength(0);
  });
});
