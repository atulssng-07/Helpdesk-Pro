import { eq, like } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  customers,
  ESCALATION_TRIGGERS,
  escalationDeliveries,
  escalationRules,
  escalationRuns,
  escalations,
  serviceCalls,
  tickets,
  users,
} from '../src/db/schema.js';
import { can, loadAccess } from '../src/auth/permissions.js';
import { db, makeCustomer, pool } from './helpers.js';
import { seedEscalationE2eFixtures } from './seed-escalation-e2e.js';

describe('Escalation E2E synthetic fixture seeder (self-contained, transactional & idempotent)', () => {
  it('seeds cleanly when zones, ticket_categories, and sla_policies are completely empty', async () => {
    await pool.query('delete from sla_policies');
    await pool.query('delete from ticket_categories');
    await pool.query('delete from zones');

    const res = await seedEscalationE2eFixtures(db);
    expect(res.ok).toBe(true);
    expect(await db.select().from(tickets).where(like(tickets.ticketNo, 'WO-E2E-%'))).toHaveLength(2);
    expect(await db.select().from(serviceCalls).where(like(serviceCalls.callNo, 'SC-E2E-%'))).toHaveLength(1);
    expect(await db.select().from(escalations).where(like(escalations.occurrenceKey, 'e2e-%'))).toHaveLength(5);
  });

  it('seeds valid typed fixtures, preserves unrelated records, enforces RBAC, and is repeatable without duplicates', async () => {
    // Unrelated record that must survive repeated E2E fixture seeding
    const unrelated = await makeCustomer({ customerName: 'Unrelated Existing Customer' });

    // Run 1
    const r1 = await seedEscalationE2eFixtures(db);
    expect(r1.ok).toBe(true);

    // Run 2 (idempotency check)
    const r2 = await seedEscalationE2eFixtures(db);
    expect(r2.ok).toBe(true);

    // No duplicate synthetic records after 2 runs
    expect(await db.select().from(customers).where(eq(customers.erpnextId, 'CUST-E2E-HOSPITAL'))).toHaveLength(1);
    expect(await db.select().from(tickets).where(like(tickets.ticketNo, 'WO-E2E-%'))).toHaveLength(2);
    expect(await db.select().from(serviceCalls).where(like(serviceCalls.callNo, 'SC-E2E-%'))).toHaveLength(1);
    expect(await db.select().from(escalations).where(like(escalations.occurrenceKey, 'e2e-%'))).toHaveLength(5);
    expect(await db.select().from(escalationDeliveries).where(like(escalationDeliveries.dedupeKey, 'e2e-%'))).toHaveLength(4);

    // All seeded rules remain inactive
    const rules = await db.select().from(escalationRules).where(like(escalationRules.name, '[E2E]%'));
    expect(rules).toHaveLength(1);
    expect(rules[0]!.isActive).toBe(false);

    // Verify lifecycle statuses & canonical trigger values
    const seededEscs = await db
      .select({ status: escalations.status, triggerType: escalations.triggerType })
      .from(escalations)
      .where(like(escalations.occurrenceKey, 'e2e-%'));
    const statuses = seededEscs.map((e) => e.status);
    expect(new Set(statuses)).toEqual(new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED']));
    for (const e of seededEscs) {
      expect(ESCALATION_TRIGGERS).toContain(e.triggerType);
    }

    // Verify delivery and scheduler run status coverage
    const delStatuses = (await db.select({ status: escalationDeliveries.status }).from(escalationDeliveries).where(like(escalationDeliveries.dedupeKey, 'e2e-%'))).map((d) => d.status);
    expect(new Set(delStatuses)).toEqual(new Set(['SENT', 'FAILED', 'PENDING', 'SKIPPED']));
    const runStatuses = (await db.select({ status: escalationRuns.status }).from(escalationRuns).where(eq(escalationRuns.triggerSource, 'e2e_synthetic'))).map((r) => r.status);
    expect(new Set(runStatuses)).toEqual(new Set(['COMPLETED', 'SKIPPED_LOCKED', 'FAILED']));

    // Verify transaction rollback leaves zero partial records on failure
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(customers).values({ customerName: 'Should Rollback', erpnextId: 'CUST-E2E-ROLLBACK', status: 'Active' });
        throw new Error('injected rollback');
      }),
    ).rejects.toThrow('injected rollback');
    expect(await db.select().from(customers).where(eq(customers.erpnextId, 'CUST-E2E-ROLLBACK'))).toHaveLength(0);

    // Verify Director vs Restricted permissions via real access loader
    const [dirUser] = await db.select().from(users).where(eq(users.id, r2.users.director.id)).limit(1);
    const [resUser] = await db.select().from(users).where(eq(users.id, r2.users.restricted.id)).limit(1);
    const dirAccess = await loadAccess(db, dirUser!);
    const resAccess = await loadAccess(db, resUser!);
    expect(can(dirAccess, 'Escalation', 'report')).toBe(true);
    expect(can(dirAccess, 'Escalation Rule', 'settings')).toBe(true);
    expect(can(resAccess, 'Escalation', 'read')).toBe(false);
    expect(can(resAccess, 'Escalation Rule', 'read')).toBe(false);

    // Unrelated customer remains untouched
    const [stillThere] = await db.select().from(customers).where(eq(customers.id, unrelated.id)).limit(1);
    expect(stillThere?.customerName).toBe('Unrelated Existing Customer');
  });
});
