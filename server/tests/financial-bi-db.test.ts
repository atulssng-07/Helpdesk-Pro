import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { runErpFinancialSync } from '../src/dashboard/erp-financial-sync.service.js';
import { ErpnextClient } from '../src/erpnext/client.js';
import { db, loggedIn, pool, testApp } from './helpers.js';

describe('Phase 3 Financial BI — PostgreSQL Reconciliation, Sync & RBAC', () => {
  beforeEach(async () => {
    await pool.query('truncate erp_payment_allocations, erp_financial_documents, director_financial_targets, director_financial_audit restart identity cascade');
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dir] = await db.insert(users).values({
      username: 'dir.fin',
      fullName: 'Director Fin',
      email: 'dir.fin@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dir!.id, roleId: adminRole!.id });

    const [limitedRole] = await db.insert(roles).values({ name: 'Limited Fin', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: limitedRole!.id, doctype: 'Ticket', permlevel: 0, actions: ['read', 'report'], onlyIfOwner: true, isEnabled: true });
    const [lim] = await db.insert(users).values({
      username: 'lim.fin',
      fullName: 'Limited Fin',
      email: 'lim.fin@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: lim!.id, roleId: limitedRole!.id });

    // Seed source financial documents covering:
    //  - Normal submitted invoice (INR 100,000 net + 18,000 tax)
    //  - Multi-currency USD invoice ($1,000 * 84 = INR 84,000 net, partial outstanding 42,000)
    //  - Credit Note return (INR -20,000 net)
    //  - Cancelled invoice (docstatus=2, MUST be excluded)
    //  - Draft invoice (docstatus=0, MUST be excluded)
    //  - Verified Purchase Invoice cost (INR 90,000)
    //  - Multi-invoice Payment Entry (total 120,000 split across 2 allocations: 80,000 + 42,000 = 122,000)
    //  - Quotation & Sales Order
    await pool.query(`
      insert into erp_financial_documents (
        doctype, docname, docstatus, is_return, status, erp_customer, project_name, department,
        posting_date, due_date, currency, conversion_rate, net_total, tax_total, grand_total,
        base_net_total, base_tax_total, base_grand_total, base_outstanding_amount, cost_verified, service_classification
      ) values
        ('Quotation', 'QTN-1', 1, false, 'Ordered', 'Acme', 'Proj A', 'Field Service', '2026-12-10', null, 'INR', 1, 100000, 18000, 118000, 100000, 18000, 118000, 0, false, 'chargeable'),
        ('Sales Order', 'SO-1', 1, false, 'To Bill', 'Acme', 'Proj A', 'Field Service', '2026-12-12', null, 'INR', 1, 100000, 18000, 118000, 100000, 18000, 118000, 0, false, 'chargeable'),
        ('Sales Invoice', 'SINV-1', 1, false, 'Partly Paid', 'Acme', 'Proj A', 'Field Service', '2026-12-15', '2026-12-25', 'INR', 1, 100000, 18000, 118000, 100000, 18000, 118000, 20000, false, 'chargeable'),
        ('Sales Invoice', 'SINV-USD', 1, false, 'Partly Paid', 'Global', 'Proj B', 'HVAC', '2026-12-18', '2027-01-20', 'USD', 84, 1000, 0, 1000, 84000, 0, 84000, 42000, false, 'amc'),
        ('Sales Invoice', 'SINV-CN', 1, true, 'Return', 'Acme', 'Proj A', 'Field Service', '2026-12-20', null, 'INR', 1, -20000, -3600, -23600, -20000, -3600, -23600, 0, false, 'chargeable'),
        ('Sales Invoice', 'SINV-CANC', 2, false, 'Cancelled', 'Acme', 'Proj A', 'Field Service', '2026-12-21', null, 'INR', 1, 999999, 0, 999999, 999999, 0, 999999, 999999, false, 'chargeable'),
        ('Sales Invoice', 'SINV-DRF', 0, false, 'Draft', 'Acme', 'Proj A', 'Field Service', '2026-12-22', null, 'INR', 1, 555555, 0, 555555, 555555, 0, 555555, 555555, false, 'chargeable'),
        ('Purchase Invoice', 'PINV-1', 1, false, 'Paid', 'Vendor X', 'Proj A', 'Field Service', '2026-12-16', null, 'INR', 1, 90000, 0, 90000, 90000, 0, 90000, 0, true, 'chargeable'),
        ('Payment Entry', 'PE-1', 1, false, 'Submitted', 'Acme', '', '', '2026-12-22', null, 'INR', 1, 122000, 0, 122000, 122000, 0, 122000, 0, false, 'unclassified');
    `);
    await pool.query(`
      insert into erp_payment_allocations (payment_docname, reference_doctype, reference_name, allocated_amount_base, posting_date)
      values
        ('PE-1', 'Sales Invoice', 'SINV-1', 80000, '2026-12-22'),
        ('PE-1', 'Sales Invoice', 'SINV-USD', 42000, '2026-12-22');
    `);
    await pool.query(`
      insert into director_financial_targets (period_month, department, target_net_sales, currency, approved_by, approved_at)
      values ('2026-12', '', 200000, 'INR', $1, now());
    `, [dir!.id]);
  });

  it('reconciles net sales, credit notes, multi-currency, allocations, margin, targets, RBAC, and audit log', async () => {
    const { app, erp } = testApp();
    erp.state.calls.length = 0;

    const dirAgent = await loggedIn(app, 'dir.fin');
    const res = await dirAgent.get('/api/director/financial-intelligence?preset=last_month');
    expect(res.status).toBe(200);
    expect(res.body.dataStatus).toBe('available');
    expect(res.body.kpis.grossBilled).toBe(184000); // 100k + 84k (excl. cancelled & draft!)
    expect(res.body.kpis.creditNotes).toBe(20000);
    expect(res.body.kpis.netBilled).toBe(164000); // 184k - 20k
    expect(res.body.kpis.taxCollected).toBe(18000);
    expect(res.body.kpis.actualCollections).toBe(122000); // 80k + 42k from allocations (no double count!)
    expect(res.body.kpis.outstandingReceivables).toBe(62000); // 20k + 42k
    expect(res.body.kpis.overdueReceivables).toBe(20000); // SINV-1 due 2026-12-25 < 2027-01-02
    expect(res.body.kpis.cancelledInvoicesExcluded).toBe(1);
    expect(res.body.kpis.draftInvoicesExcluded).toBe(1);
    expect(res.body.kpis.verifiedCost).toBe(90000);
    expect(res.body.kpis.grossProfit).toBe(74000); // 164k - 90k
    expect(res.body.kpis.targetAchievementPct).toBe(82); // 164k / 200k
    expect(res.body.funnel.quotations).toBe(1);
    expect(res.body.funnel.salesOrders).toBe(1);
    expect(res.body.funnel.invoices).toBe(2);
    expect(res.body.funnel.payments).toBe(1);
    expect(erp.state.calls.length).toBe(0);

    // Audit log recorded
    const auditCnt = (await pool.query<{ n: number }>(`select count(*)::int as n from director_financial_audit`)).rows[0]!.n;
    expect(auditCnt).toBeGreaterThanOrEqual(1);

    // Restricted user denied with 403
    const limAgent = await loggedIn(app, 'lim.fin');
    expect((await limAgent.get('/api/director/financial-intelligence?preset=last_month')).status).toBe(403);
  });

  it('skips live ERPNext sync cleanly when disabled', async () => {
    const client = new ErpnextClient({ url: '', apiKey: '', apiSecret: '', timeoutSeconds: 5, pageSize: 10, syncOverlapMinutes: 5, syncContacts: false, timezone: 'Asia/Kolkata', holidayLists: [] });
    const out = await runErpFinancialSync({ db, client, enabled: false });
    expect(out.skipped).toBe(true);
    expect(out.upserted).toBe(0);
  });
});
