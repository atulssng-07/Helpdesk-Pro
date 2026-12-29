/**
 * Isolated Migration Certification: 0000–0050 -> 0051 Upgrade + Data Preservation + Idempotency.
 *
 * Strictly guarded by assertTestDatabase() and assertConnectedTestDatabase().
 * NEVER connects to helpdesk_pro_senior. Uses synthetic fixtures only.
 *
 * Run inside the worktree with TEST_DATABASE_URL set:
 *   npx.cmd tsx server/tests/verify-escalation-upgrade.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase, runMigrations } from '../src/db/client.js';
import { TEST_DATABASE_URL, assertConnectedTestDatabase, assertTestDatabase } from './test-db.js';

function sha256(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function buildTemp0050Folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdp-mig-0050-'));
  const src = path.resolve('drizzle');
  const metaSrc = path.join(src, 'meta');
  const metaDst = path.join(dir, 'meta');
  fs.mkdirSync(metaDst, { recursive: true });

  const journal = JSON.parse(fs.readFileSync(path.join(metaSrc, '_journal.json'), 'utf8')) as {
    version: string;
    dialect: string;
    entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
  };
  const upTo50 = journal.entries.filter((e) => e.idx <= 50);
  if (upTo50.length !== 51) {
    throw new Error(`Expected 51 journal entries (0000-0050), found ${upTo50.length}`);
  }
  for (const e of upTo50) {
    fs.copyFileSync(path.join(src, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  }
  fs.writeFileSync(path.join(metaDst, '_journal.json'), JSON.stringify({ ...journal, entries: upTo50 }, null, 2));
  return dir;
}

async function captureBaseline(pool: ReturnType<typeof createDatabase>['pool']) {
  const tables = ['customers', 'contacts', 'sites', 'ticket_categories', 'sla_policies', 'sla_policy_rules', 'tickets', 'service_calls', 'runo_sync_state', 'doc_permissions'];
  const counts: Record<string, number> = {};
  const hashes: Record<string, string> = {};
  for (const t of tables) {
    const res = await pool.query(`select * from "${t}" order by 1`);
    counts[t] = res.rows.length;
    // Exclude tickets.assigned_at (added as NULL in 0051) when comparing pre- vs post-upgrade row fingerprints.
    const normalized = t === 'tickets'
      ? res.rows.map((r: Record<string, unknown>) => {
          const copy = { ...r };
          delete copy.assigned_at;
          return copy;
        })
      : res.rows;
    hashes[t] = sha256(normalized);
  }
  return { counts, hashes };
}

async function main() {
  assertTestDatabase(TEST_DATABASE_URL);
  const { db, pool } = createDatabase(TEST_DATABASE_URL);
  const temp0050 = buildTemp0050Folder();

  try {
    await assertConnectedTestDatabase(pool);
    const id = await pool.query(`
      select current_database() db, current_user role,
        (select pg_get_userbyid(datdba) from pg_database where datname = current_database()) owner,
        r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls
      from pg_roles r where r.rolname = current_user
    `);

    // 1. Reset isolated test DB and apply ONLY 0000-0050
    await pool.query('drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;');
    await runMigrations(db, temp0050);

    const migs50 = await pool.query('select count(*)::int as count from drizzle.__drizzle_migrations');
    if (migs50.rows[0].count !== 51) throw new Error(`Expected 51 migrations at 0050, got ${migs50.rows[0].count}`);

    // Confirm tickets.assigned_at does NOT exist yet at 0050
    const colBefore = await pool.query(`select count(*)::int as count from information_schema.columns where table_schema='public' and table_name='tickets' and column_name='assigned_at'`);
    if (colBefore.rows[0].count !== 0) throw new Error('tickets.assigned_at should not exist at migration 0050');

    // 2. Seed representative synthetic business records (reusing migration-seeded zones & categories)
    const u = await pool.query(`insert into users (username, full_name, password_hash, is_active) values ('mig_user', 'Migration User', 'synthetic-hash-not-real', true) returning id`);
    const userId = Number(u.rows[0].id);
    const z = await pool.query(`select id from zones where lower(name) = lower('Dehradun') and deleted_at is null limit 1`);
    if (z.rows.length !== 1) throw new Error('Expected migration-seeded zone "Dehradun" to exist at 0050');
    const zoneId = Number(z.rows[0].id);
    const c = await pool.query(`insert into customers (customer_name, erpnext_id, status) values ('Synthetic Mig Customer', 'ERP-MIG-001', 'Active') returning id`);
    const customerId = Number(c.rows[0].id);
    const ct = await pool.query(`insert into contacts (customer_id, contact_name, mobile, email) values ($1, 'Synth Contact', '9876500099', 'mig@example.test') returning id`, [customerId]);
    const contactId = Number(ct.rows[0].id);
    const s = await pool.query(`insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status) values ($1, 'SITE-MIG1', 'Mig Site', '1 Test Ave', 'Dehradun', 'Uttarakhand', '248001', $2, 'Active') returning id`, [customerId, zoneId]);
    const siteId = Number(s.rows[0].id);
    const cat = await pool.query(`select id from ticket_categories where parent_id is null and lower(category_name) = lower('AV') and deleted_at is null limit 1`);
    if (cat.rows.length !== 1) throw new Error('Expected migration-seeded category "AV" to exist at 0050');
    const categoryId = Number(cat.rows[0].id);
    const sub = await pool.query(`select id from ticket_categories where parent_id = $1 and deleted_at is null order by id limit 1`, [categoryId]);
    if (sub.rows.length !== 1) throw new Error('Expected migration-seeded subcategory under "AV" to exist at 0050');
    const subcategoryId = Number(sub.rows[0].id);
    const sla = await pool.query(`insert into sla_policies (policy_name, is_default, is_active) values ('Synthetic Mig SLA', true, true) returning id`);
    await pool.query(`insert into sla_policy_rules (policy_id, priority, response_hrs, resolution_hrs, business_hours_only, include_saturday, escalate_l1_user_id, escalate_l2_user_id) values ($1, 'P2', 2, 8, false, false, $2, $2)`, [sla.rows[0].id, userId]);

    // Existing historical ticket WITH agent_id set — assigned_at MUST stay NULL after upgrade
    await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, agent_id, charge_type, status)
       values ('WO-2612-7001', 'Phone', $1, $2, $3, $4, $5, 'Historical WO', 'Pre-0051 ticket', 'AMC', 'P2', $6, now() + interval '2 hour', now() + interval '8 hour', $7, 'Free (AMC)', 'In Progress')`,
      [customerId, siteId, contactId, categoryId, subcategoryId, sla.rows[0].id, userId],
    );
    await pool.query(
      `insert into service_calls (call_no, call_type, customer_id, site_id, contact_id, category_id, subject, priority, coverage, charge_type, status)
       values ('CALL-2612-7001', 'Complaint', $1, $2, $3, $4, 'Standalone Call', 'P2', 'AMC', 'Free (AMC)', 'Pending Assignment')`,
      [customerId, siteId, contactId, categoryId],
    );
    await pool.query(`insert into runo_sync_state (process_name) values ('synthetic_upgrade_check')`);

    // 3. Capture baseline fingerprints
    const before = await captureBaseline(pool);

    // 4. Upgrade 0050 -> 0051
    await runMigrations(db, 'drizzle');
    const after = await captureBaseline(pool);

    // Verify 100% preservation of original data & values
    for (const table of Object.keys(before.counts)) {
      if (before.counts[table] !== after.counts[table]) {
        throw new Error(`Row count mismatch on ${table}: before=${before.counts[table]}, after=${after.counts[table]}`);
      }
      if (before.hashes[table] !== after.hashes[table]) {
        throw new Error(`Data fingerprint mismatch on ${table} after upgrade to 0051`);
      }
    }

    // Verify historical tickets.assigned_at is NULL
    const assignedNull = await pool.query(`select assigned_at from tickets where ticket_no = 'WO-2612-7001'`);
    if (assignedNull.rows[0]?.assigned_at !== null) {
      throw new Error('Historical ticket assigned_at was NOT null after 0051 upgrade!');
    }

    // Verify migration counts, Runo tables, escalation tables, zero auto grants, zero active rules
    const checkState = async () => {
      const migs = await pool.query('select count(*)::int as count from drizzle.__drizzle_migrations');
      const runo = await pool.query(`select count(*)::int as count from pg_tables where schemaname='public' and tablename like 'runo_%'`);
      const esc = await pool.query(`select tablename from pg_tables where schemaname='public' and tablename like 'escalation%' order by tablename`);
      const errTables = await pool.query(`select count(*)::int as count from pg_tables where schemaname='public' and tablename like 'error_%'`);
      const dnLog = await pool.query(`select count(*)::int as count from pg_tables where schemaname='public' and tablename = 'erp_dn_asset_log'`);
      const grants = await pool.query(`select count(*)::int as count from doc_permissions where doctype in ('Escalation', 'Escalation Rule')`);
      const activeRules = await pool.query(`select count(*)::int as count from escalation_rules where is_active = true`);
      return {
        migrations: migs.rows[0].count,
        runoTables: runo.rows[0].count,
        escalationTables: esc.rows.map((r: { tablename: string }) => r.tablename),
        errorTables: errTables.rows[0].count,
        dnAssetLogExists: dnLog.rows[0].count === 1,
        autoRoleGrants: grants.rows[0].count,
        activeRules: activeRules.rows[0].count,
      };
    };

    const afterUpgrade = await checkState();
    if (afterUpgrade.migrations !== 52) throw new Error(`Expected 52 migrations, got ${afterUpgrade.migrations}`);
    if (afterUpgrade.runoTables !== 10) throw new Error(`Expected 10 Runo tables, got ${afterUpgrade.runoTables}`);
    if (afterUpgrade.escalationTables.length !== 6) throw new Error(`Expected 6 escalation tables, got ${afterUpgrade.escalationTables.length}`);
    if (afterUpgrade.autoRoleGrants !== 0) throw new Error(`Expected 0 auto grants, got ${afterUpgrade.autoRoleGrants}`);
    if (afterUpgrade.activeRules !== 0) throw new Error(`Expected 0 active rules, got ${afterUpgrade.activeRules}`);

    // 5. Idempotency check: re-run runMigrations() again
    await runMigrations(db, 'drizzle');
    const afterIdempotent = await checkState();
    const afterIdempotentData = await captureBaseline(pool);

    if (JSON.stringify(afterUpgrade) !== JSON.stringify(afterIdempotent)) {
      throw new Error('Schema state changed after second migration run (not idempotent)!');
    }
    if (JSON.stringify(after.hashes) !== JSON.stringify(afterIdempotentData.hashes)) {
      throw new Error('Data changed after second migration run (not idempotent)!');
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          identity: id.rows[0],
          historicalAssignedAtNull: true,
          baselineCounts: before.counts,
          afterUpgrade,
          idempotentReRunMatches: true,
          dataFingerprintsPreserved: true,
        },
        null,
        2,
      ),
    );
  } finally {
    fs.rmSync(temp0050, { recursive: true, force: true });
    await pool.end();
  }
}

main().catch((err) => {
  const pgCode = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code;
  console.error(
    `Upgrade verification failed${pgCode ? ` [PG ${pgCode}]` : ''}:`,
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
