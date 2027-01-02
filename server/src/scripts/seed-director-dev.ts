/**
 * Guarded, idempotent synthetic fixture seed for helpdesk_director_dev ONLY.
 * Refuses to run against any database other than helpdesk_director_dev.
 * Usage: npx tsx server/src/scripts/seed-director-dev.ts
 */
import { hashPassword } from '../auth/auth.js';
import { createDatabase } from '../db/client.js';
import { eq } from 'drizzle-orm';
import { users, roles, userRoles } from '../db/schema.js';

const dbUrl = process.env.DATABASE_URL ?? '';
if (!dbUrl) {
  console.error('DATABASE_URL is required.');
  process.exit(1);
}

async function main() {
  const { db, pool } = createDatabase(dbUrl);
  try {
    const idCheck = await pool.query<{ db: string; usr: string }>(
      `select current_database() as db, current_user as usr`,
    );
    const cur = idCheck.rows[0];
    if (!cur || cur.db !== 'helpdesk_director_dev' || cur.usr !== 'helpdesk_director_dev') {
      throw new Error(`SAFETY ABORT: seed-director-dev only runs on helpdesk_director_dev (got ${cur?.db}|${cur?.usr}).`);
    }

    const demoPass = process.env.DIRECTOR_STAGING_PASSWORD || 'DirStage#2027!';
    const pwHash = await hashPassword(demoPass);

    // Ensure baseline zones exist
    for (const zName of ['Dehradun', 'Delhi NCR', 'Mumbai']) {
      await pool.query(
        `insert into zones (name) select $1::text where not exists (select 1 from zones where lower(name) = lower($1::text))`,
        [zName],
      );
    }
    const zoneRows = await pool.query<{ id: number; name: string }>(`select id, name from zones order by id limit 3`);
    const z1 = zoneRows.rows[0]!.id;
    const z2 = zoneRows.rows[1]?.id ?? z1;

    // Helper to ensure staging users with roles
    async function ensureUser(username: string, fullName: string, email: string, roleName: string) {
      const existing = await db.select().from(users).where(eq(users.username, username)).limit(1);
      let userId: number;
      if (existing[0]) {
        userId = existing[0].id;
      } else {
        const [u] = await db.insert(users).values({
          username,
          fullName,
          email,
          passwordHash: pwHash,
          isActive: true,
          accountStatus: 'Active',
        }).returning({ id: users.id });
        userId = u!.id;
      }
      const [r] = await db.select().from(roles).where(eq(roles.name, roleName)).limit(1);
      if (r) {
        await db.insert(userRoles).values({ userId, roleId: r.id }).onConflictDoNothing();
      }
      return userId;
    }

    // Create multi-role Director + pure Admin + Manager + Coordinator + Engineer staging accounts
    const directorId = await ensureUser('director.stage', 'Asha Director (Staging)', 'director.stage@example.local', 'Director');
    await ensureUser('director.stage', 'Asha Director (Staging)', 'director.stage@example.local', 'Admin');
    await ensureUser('admin.stage', 'Kiran Admin (Staging)', 'admin.stage@example.local', 'Admin');
    await ensureUser('manager.stage', 'Vikram Manager (Staging)', 'manager.stage@example.local', 'Manager');
    await ensureUser('coord.stage', 'Priya Coordinator (Staging)', 'coord.stage@example.local', 'Service Coordinator');
    const engUser1 = await ensureUser('eng1.stage', 'Rohan Engineer (Staging)', 'eng1.stage@example.local', 'Engineer');
    const engUser2 = await ensureUser('eng2.stage', 'Meera Engineer (Staging)', 'eng2.stage@example.local', 'Engineer');

    // Ensure engineers with department & branch
    const eng1Exists = await pool.query(`select 1 from engineers where erpnext_employee_id = 'EMP-DIR-001' limit 1`);
    if (!eng1Exists.rows.length) {
      await pool.query(`
        insert into engineers (engineer_name, erpnext_employee_id, mobile, designation, department, branch, base_zone_id, user_id, status, max_jobs_per_day)
        values ('Rohan Sharma', 'EMP-DIR-001', '9810000101', 'Senior Engineer', 'Field Service', 'Dehradun', $1, $2, 'Active', 4)
      `, [z1, engUser1]);
    }
    const eng2Exists = await pool.query(`select 1 from engineers where erpnext_employee_id = 'EMP-DIR-002' limit 1`);
    if (!eng2Exists.rows.length) {
      await pool.query(`
        insert into engineers (engineer_name, erpnext_employee_id, mobile, designation, department, branch, base_zone_id, user_id, status, max_jobs_per_day)
        values ('Meera Patel', 'EMP-DIR-002', '9810000102', 'Service Engineer', 'HVAC & Projects', 'Delhi NCR', $1, $2, 'Active', 4)
      `, [z2, engUser2]);
    }

    const engs = await pool.query<{ id: number; user_id: number }>(`select id, user_id from engineers where erpnext_employee_id in ('EMP-DIR-001','EMP-DIR-002') order by erpnext_employee_id`);
    const eng1Id = engs.rows[0]!.id;
    const eng2Id = engs.rows[1]?.id ?? eng1Id;

    // Seed customers & sites
    for (const [name, erpId] of [
      ['Himalaya Tech Parks (Synthetic)', 'SYN-CUST-001'],
      ['Apex Healthcare (Synthetic)', 'SYN-CUST-002'],
    ] as const) {
      await pool.query(
        `insert into customers (customer_name, erpnext_id, status)
         select $1::text, $2::text, 'Active'
         where not exists (select 1 from customers where erpnext_id = $2::text)`,
        [name, erpId],
      );
    }
    const custs = await pool.query<{ id: number; erpnext_id: string }>(`select id, erpnext_id from customers where erpnext_id in ('SYN-CUST-001','SYN-CUST-002') order by erpnext_id`);
    const c1 = custs.rows[0]!.id;
    const c2 = custs.rows[1]!.id;

    // Ensure categories
    for (const cName of ['Networking', 'CCTV & Security', 'Preventive Maintenance']) {
      await pool.query(
        `insert into ticket_categories (category_name, default_priority) select $1::text, 'P3' where not exists (select 1 from ticket_categories where lower(category_name) = lower($1::text))`,
        [cName],
      );
    }
    const cats = await pool.query<{ id: number; category_name: string }>(`select id, category_name from ticket_categories order by id limit 3`);
    const cat1 = cats.rows[0]!.id;
    const cat2 = cats.rows[1]?.id ?? cat1;

    // Ensure sites
    const sCheck = await pool.query<{ id: number; customer_id: number }>(`select id, customer_id from sites where customer_id in ($1,$2)`, [c1, c2]);
    let s1 = sCheck.rows.find((r) => Number(r.customer_id) === Number(c1))?.id;
    let s2 = sCheck.rows.find((r) => Number(r.customer_id) === Number(c2))?.id;
    if (!s1) {
      const r = await pool.query<{ id: number }>(`insert into sites (site_code, customer_id, site_name, address, city, state, pincode, zone_id) values ('SYN-S1', $1, 'Main Campus', 'Rajpur Road', 'Dehradun', 'Uttarakhand', '248001', $2) returning id`, [c1, z1]);
      s1 = r.rows[0]!.id;
    }
    if (!s2) {
      const r = await pool.query<{ id: number }>(`insert into sites (site_code, customer_id, site_name, address, city, state, pincode, zone_id) values ('SYN-S2', $1, 'Central Hospital', 'Connaught Place', 'Delhi', 'Delhi', '110001', $2) returning id`, [c2, z2]);
      s2 = r.rows[0]!.id;
    }

    // Ensure contacts (required by tickets.contact_id)
    const ctCheck = await pool.query<{ id: number; customer_id: number }>(`select id, customer_id from contacts where customer_id in ($1,$2)`, [c1, c2]);
    let ct1 = ctCheck.rows.find((r) => Number(r.customer_id) === Number(c1))?.id;
    let ct2 = ctCheck.rows.find((r) => Number(r.customer_id) === Number(c2))?.id;
    if (!ct1) {
      const r = await pool.query<{ id: number }>(`insert into contacts (customer_id, contact_name, mobile, is_primary) values ($1, 'Anil Verma (Synthetic)', '9820000011', true) returning id`, [c1]);
      ct1 = r.rows[0]!.id;
    }
    if (!ct2) {
      const r = await pool.query<{ id: number }>(`insert into contacts (customer_id, contact_name, mobile, is_primary) values ($1, 'Dr. Kavita Rao (Synthetic)', '9820000022', true) returning id`, [c2]);
      ct2 = r.rows[0]!.id;
    }

    // Ensure SLA policy (required by tickets.sla_policy_id)
    await pool.query(
      `insert into sla_policies (policy_name, is_default) select 'Standard SLA (Synthetic)', true where not exists (select 1 from sla_policies)`,
    );
    const slaId = (await pool.query<{ id: number }>(`select id from sla_policies order by id limit 1`)).rows[0]!.id;

    // Seed tickets only if synthetic tickets are absent
    const tExisting = await pool.query<{ n: number }>(`select count(*)::int as n from tickets where ticket_no like 'SYN-WO-%'`);
    if (tExisting.rows[0]!.n === 0) {
      const tRows = [
        { no: 'SYN-WO-001', cust: c1, site: s1, contact: ct1, cat: cat1, agent: engUser1, status: 'New', prio: 'P1', daysAgo: 1, dueDays: -1, res: false, rating: null },
        { no: 'SYN-WO-002', cust: c1, site: s1, contact: ct1, cat: cat1, agent: engUser1, status: 'In Progress', prio: 'P2', daysAgo: 4, dueDays: 1, res: false, rating: null },
        { no: 'SYN-WO-003', cust: c2, site: s2, contact: ct2, cat: cat2, agent: engUser2, status: 'On Hold: Customer', prio: 'P2', daysAgo: 10, dueDays: -2, res: false, rating: null },
        { no: 'SYN-WO-004', cust: c1, site: s1, contact: ct1, cat: cat1, agent: engUser1, status: 'Resolved', prio: 'P3', daysAgo: 5, dueDays: 2, res: true, rating: 5 },
        { no: 'SYN-WO-005', cust: c2, site: s2, contact: ct2, cat: cat2, agent: engUser2, status: 'Resolved', prio: 'P2', daysAgo: 6, dueDays: -1, res: true, rating: 4 },
        { no: 'SYN-WO-006', cust: c2, site: s2, contact: ct2, cat: cat1, agent: engUser2, status: 'Closed', prio: 'P3', daysAgo: 9, dueDays: 3, res: true, rating: 2 },
        { no: 'SYN-WO-007', cust: c1, site: s1, contact: ct1, cat: cat2, agent: engUser1, status: 'Resolved', prio: 'P1', daysAgo: 35, dueDays: 2, res: true, rating: 5 },
      ];
      for (const t of tRows) {
        await pool.query(`
          insert into tickets (
            ticket_no, customer_id, site_id, contact_id, category_id, subcategory_id, sla_policy_id, agent_id, created_by,
            subject, description, priority, status, source, coverage, charge_type,
            created_at, updated_at, response_due_at, resolution_due_at, resolved_at, feedback_rating, feedback_at
          ) values (
            $1, $2, $3, $14, $4, $4, $15, $5, $6,
            $7, 'Synthetic Phase 1 verification record', $8, $9, 'Phone', 'AMC', 'AMC Covered',
            now() - ($10::int || ' days')::interval,
            now() - ($10::int || ' days')::interval,
            now() - ($10::int || ' days')::interval + interval '2 hours',
            now() + ($11::int || ' days')::interval,
            case when $12::boolean then now() - (($10::int - 1) || ' days')::interval else null end,
            $13::int,
            case when $13::int is not null then now() - interval '1 day' else null end
          )
        `, [t.no, t.cust, t.site, t.cat, t.agent, directorId, `Synthetic ${t.status} Ticket`, t.prio, t.status, t.daysAgo, t.dueDays, t.res, t.rating, t.contact, slaId]);
      }
    }

    // Seed Runo T-1 historical call logs
    await pool.query(`
      insert into runo_call_logs (
        external_call_id, source_date, process_name, runo_user_id, phone_number, normalized_phone,
        contact_match_status, started_at, duration_seconds, direction, source_status, customer_id, engineer_id
      ) values
        ('SYN-RUNO-001', current_date - 1, 'all', 'r-eng-1', '9820000001', '9820000001', 'matched', now() - interval '1 day', 180, 'incoming', 'answered', $1, $3),
        ('SYN-RUNO-002', current_date - 1, 'all', 'r-eng-1', '9820000002', '9820000002', 'matched', now() - interval '1 day', 240, 'outgoing', 'answered', $2, $3),
        ('SYN-RUNO-003', current_date - 2, 'all', 'r-eng-2', '9899999999', '9899999999', 'unmatched', now() - interval '2 days', 0, 'missed', 'missed', null, $4),
        ('SYN-RUNO-004', current_date - 2, 'all', 'r-eng-2', '9888888888', '9888888888', 'ambiguous', now() - interval '2 days', 95, 'incoming', 'answered', null, $4)
      on conflict (external_call_id) do nothing;
    `, [c1, c2, eng1Id, eng2Id]);

    // Seed Lystloc attendance
    await pool.query(`
      insert into lystloc_attendance (emp_id, emp_name, engineer_id, day, status, worked_min, visit_count)
      values
        ('LYS-DIR-001', 'Rohan Sharma', $1, current_date, 'Present', 420, 3),
        ('LYS-DIR-002', 'Meera Patel', $2, current_date, 'Checked out', 480, 2),
        ('LYS-DIR-001', 'Rohan Sharma', $1, current_date - 1, 'Absent', 0, 0)
      on conflict (emp_id, day) do nothing;
    `, [eng1Id, eng2Id]);

    // Seed AMC contracts
    const amcCheck = await pool.query<{ n: number }>(`select count(*)::int as n from amc_contracts where contract_no like 'SYN-AMC-%'`);
    if (amcCheck.rows[0]!.n === 0) {
      await pool.query(`
        insert into amc_contracts (contract_no, customer_id, contract_type, start_date, end_date, contract_value, categories, pm_visits_per_year, renewal_alert_days, is_draft)
        values
          ('SYN-AMC-001', $1, 'Comprehensive', current_date - 180, current_date + 185, 120000, array['Networking'], 4, 30, false),
          ('SYN-AMC-002', $1, 'Non-Comprehensive', current_date - 350, current_date + 15, 75000, array['CCTV & Security'], 2, 30, false),
          ('SYN-AMC-003', $2, 'Comprehensive', current_date - 320, current_date + 45, 95000, array['Networking'], 4, 30, false)
      `, [c1, c2]);
    }

    // Seed Escalations across Hierarchy V2 Levels 1, 2, 3
    const firstTicket = await pool.query<{ id: number }>(`select id from tickets where ticket_no = 'SYN-WO-001' limit 1`);
    const tId = firstTicket.rows[0]?.id;
    if (tId) {
      await pool.query(`
        insert into escalations (
          escalation_no, source_type, ticket_id, customer_id, assigned_user_id, coordinator_user_id,
          trigger_type, level, direct_management, status, reason, occurrence_key, breached_at, acknowledged_by, acknowledged_at, context_snapshot
        ) values
          ('SYN-ESC-L1', 'ticket', $1, $2, $3, $3, 'resolution_sla_breached', 'L1', false, 'OPEN', 'Synthetic L1 Escalation', 'syn-occ-l1', now() - interval '2 hours', null, null, '{"hierarchyV2":{"version":2,"currentLevel":1}}'::jsonb),
          ('SYN-ESC-L2', 'ticket', $1, $2, $3, $3, 'resolution_sla_breached', 'L2', false, 'ACKNOWLEDGED', 'Synthetic L2 Escalation', 'syn-occ-l2', now() - interval '1 day', $3, now() - interval '20 hours', '{"hierarchyV2":{"version":2,"currentLevel":2}}'::jsonb),
          ('SYN-ESC-L3', 'ticket', $1, $2, $3, $3, 'critical_complaint', 'L2', true, 'OPEN', 'Synthetic L3 Escalation', 'syn-occ-l3', now() - interval '2 days', null, null, '{"hierarchyV2":{"version":2,"currentLevel":3}}'::jsonb)
        on conflict (occurrence_key) do nothing;
      `, [tId, c1, directorId]);
    }

    // Seed sync log for Integration Health
    const slCount = await pool.query<{ n: number }>(`select count(*)::int as n from sync_logs where message = 'Synthetic Phase 1 seed'`);
    if (slCount.rows[0]!.n === 0) {
      await pool.query(`
        insert into sync_logs (source, entity, direction, mode, trigger, status, message, started_at, finished_at)
        values ('erpnext', 'customers', 'in', 'incremental', 'manual', 'success', 'Synthetic Phase 1 seed', now() - interval '15 minutes', now() - interval '14 minutes');
      `);
    }

    // Phase 2 — Rich representative Runo call history + auditable attributions (40 calls across last 30 days)
    const p2Count = await pool.query<{ n: number }>(`select count(*)::int as n from runo_call_logs where external_call_id like 'SYN-P2-%'`);
    if (p2Count.rows[0]!.n === 0) {
      const dirs = ['incoming', 'outgoing', 'missed'] as const;
      const statuses = ['answered', 'connected', null, 'missed', 'no_answer'] as const;
      const entitlements = ['chargeable', 'amc', 'warranty', 'complimentary', 'unclassified'] as const;
      const billing = ['not_invoiced', 'unknown', 'invoiced', 'partially_paid', 'paid'] as const;
      const disps = ['new_sales_enquiry', 'existing_customer_support', 'service_complaint', 'amc_enquiry', 'warranty_enquiry', 'quotation_followup', 'unclassified'] as const;
      for (let i = 1; i <= 40; i++) {
        const daysAgo = (i % 28) + 1;
        const hour = 9 + (i % 10);
        const dir = dirs[i % dirs.length]!;
        const st = dir === 'missed' ? 'missed' : statuses[i % statuses.length]!;
        const isMatched = i % 3 !== 0;
        const isAmbig = i % 7 === 0;
        const matchStatus = isAmbig ? 'ambiguous' : isMatched ? 'matched' : 'unmatched';
        const phone = i % 5 === 0 ? '9820000001' : `98200${String(10000 + i)}`;
        const dur = dir === 'missed' ? 0 : 45 + (i * 17) % 360;
        const rUid = i % 2 === 0 ? 'r-eng-1' : 'r-eng-2';
        const eId = i % 2 === 0 ? eng1Id : eng2Id;
        const cId = isMatched && !isAmbig ? (i % 2 === 0 ? c1 : c2) : null;
        const ins = await pool.query<{ id: number }>(`
          insert into runo_call_logs (
            external_call_id, source_date, process_name, runo_user_id, phone_number, normalized_phone,
            contact_match_status, started_at, duration_seconds, direction, source_status, customer_id, engineer_id
          ) values (
            $1, current_date - $2::int, 'all', $3, $4, $4, $5,
            (current_date - $2::int)::timestamp + ($6::int || ' hours')::interval,
            $7, $8, $9, $10, $11
          ) returning id
        `, [`SYN-P2-${String(i).padStart(3, '0')}`, daysAgo, rUid, phone, matchStatus, hour, dur, dir, st, cId, eId]);
        const callId = ins.rows[0]!.id;
        if (i <= 24) {
          const disp = disps[i % disps.length]!;
          const isQual = disp === 'new_sales_enquiry' || disp === 'amc_enquiry';
          const oppKey = isQual ? `SYN-OPP-${String(Math.ceil(i / 4)).padStart(2, '0')}` : null;
          const cbStatus = dir === 'missed' ? (i % 3 === 0 ? 'completed' : i % 3 === 1 ? 'overdue' : 'pending') : 'not_required';
          await pool.query(`
            insert into director_call_attributions (
              call_id, disposition, opportunity_key, is_qualified_enquiry,
              service_entitlement, billing_status, linked_ticket_id,
              callback_status, callback_due_at, callback_completed_at, owner_user_id, reviewed_by, reviewed_at
            ) values (
              $1, $2, $3, $4, $5, $6, $7, $8::text,
              case when $8::text = 'overdue' then now() - interval '1 day' when $8::text = 'pending' then now() + interval '4 hours' else null end,
              case when $8::text = 'completed' then now() - interval '2 hours' else null end,
              $9, $9, now()
            )
          `, [callId, disp, oppKey, isQual, entitlements[i % entitlements.length], billing[i % billing.length], isQual && tId ? tId : null, cbStatus, directorId]);
        }
      }
    }

    console.log('Seeded synthetic Phase 1 & Phase 2 fixtures cleanly into helpdesk_director_dev.');

    // Phase 3 — Synthetic ERPNext financial documents (strictly marked SYN-*, no live ERPNext writes)
    await pool.query(`
      insert into erp_financial_documents (
        doctype, docname, docstatus, is_return, status, customer_id, erp_customer, project_name, department,
        posting_date, due_date, currency, conversion_rate, net_total, tax_total, grand_total,
        base_net_total, base_tax_total, base_grand_total, base_outstanding_amount, cost_verified, service_classification
      ) values
        ('Quotation', 'SYN-QTN-001', 1, false, 'Ordered', $1, 'Himalaya Tech Parks (Synthetic)', 'Campus Net Upgrade', 'Field Service', '2026-12-08', null, 'INR', 1, 250000, 45000, 295000, 250000, 45000, 295000, 0, false, 'chargeable'),
        ('Sales Order', 'SYN-SO-001', 1, false, 'To Bill', $1, 'Himalaya Tech Parks (Synthetic)', 'Campus Net Upgrade', 'Field Service', '2026-12-10', null, 'INR', 1, 250000, 45000, 295000, 250000, 45000, 295000, 0, false, 'chargeable'),
        ('Sales Invoice', 'SYN-SINV-001', 1, false, 'Partly Paid', $1, 'Himalaya Tech Parks (Synthetic)', 'Campus Net Upgrade', 'Field Service', '2026-12-15', '2026-12-26', 'INR', 1, 250000, 45000, 295000, 250000, 45000, 295000, 95000, false, 'chargeable'),
        ('Sales Invoice', 'SYN-SINV-002', 1, false, 'Paid', $2, 'Apex Healthcare (Synthetic)', 'Hospital AMC', 'HVAC & Projects', '2026-12-18', '2027-01-18', 'INR', 1, 120000, 21600, 141600, 120000, 21600, 141600, 0, false, 'amc'),
        ('Sales Invoice', 'SYN-CN-001', 1, true, 'Return', $1, 'Himalaya Tech Parks (Synthetic)', 'Campus Net Upgrade', 'Field Service', '2026-12-20', null, 'INR', 1, -25000, -4500, -29500, -25000, -4500, -29500, 0, false, 'chargeable'),
        ('Sales Invoice', 'SYN-CANC-001', 2, false, 'Cancelled', $1, 'Himalaya Tech Parks (Synthetic)', 'Campus Net Upgrade', 'Field Service', '2026-12-21', null, 'INR', 1, 500000, 0, 500000, 500000, 0, 500000, 500000, false, 'chargeable'),
        ('Purchase Invoice', 'SYN-PINV-001', 1, false, 'Paid', null, 'Network Hardware Vendor (Synthetic)', 'Campus Net Upgrade', 'Field Service', '2026-12-14', null, 'INR', 1, 165000, 0, 165000, 165000, 0, 165000, 0, true, 'chargeable'),
        ('Payment Entry', 'SYN-PE-001', 1, false, 'Submitted', $1, 'Himalaya Tech Parks (Synthetic)', '', '', '2026-12-22', null, 'INR', 1, 200000, 0, 200000, 200000, 0, 200000, 0, false, 'unclassified'),
        ('Payment Entry', 'SYN-PE-002', 1, false, 'Submitted', $2, 'Apex Healthcare (Synthetic)', '', '', '2026-12-24', null, 'INR', 1, 141600, 0, 141600, 141600, 0, 141600, 0, false, 'unclassified')
      on conflict (doctype, docname) do nothing;
    `, [c1, c2]);
    await pool.query(`
      insert into erp_payment_allocations (payment_docname, reference_doctype, reference_name, allocated_amount_base, posting_date)
      values
        ('SYN-PE-001', 'Sales Invoice', 'SYN-SINV-001', 200000, '2026-12-22'),
        ('SYN-PE-002', 'Sales Invoice', 'SYN-SINV-002', 141600, '2026-12-24')
      on conflict (payment_docname, reference_doctype, reference_name) do nothing;
    `);
    await pool.query(`
      insert into director_financial_targets (period_month, department, target_net_sales, currency, approved_by, approved_at)
      values ('2026-12', '', 400000, 'INR', $1, now())
      on conflict (period_month, department) do nothing;
    `, [directorId]);
    console.log('Seeded synthetic Phase 3 financial fixtures cleanly into helpdesk_director_dev.');
    console.log('Staging accounts created: director.stage, manager.stage, coord.stage, eng1.stage, eng2.stage');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
