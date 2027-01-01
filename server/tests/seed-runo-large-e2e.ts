/**
 * Synthetic large-dataset mixed-source E2E seeder (125 PostgreSQL rows + 2 unique snapshot rows + 1 overlap).
 * Strictly refuses any database other than helpdesk_escalation_test via assertTestDatabase.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, runMigrations } from '../src/db/client.js';
import { docPermissions, roles, runoCallLogs, runoUserMappings, userRoles, users } from '../src/db/schema.js';
import { assertTestDatabase } from './test-db.js';

const randPass = () => `Lg-${crypto.randomBytes(12).toString('base64url')}!7`;

async function main() {
  const dbUrl = process.env.TEST_DATABASE_URL ?? '';
  assertTestDatabase(dbUrl);
  const { db, pool } = createDatabase(dbUrl);
  try {
    await runMigrations(db);
    const idCheck = await pool.query('select current_database() as db');
    if (String(idCheck.rows[0]?.db ?? '') !== 'helpdesk_escalation_test') {
      throw new Error('Refusing to seed unexpected database.');
    }

    const adminPass = randPass();
    const snapDir = process.env.RUNO_SNAPSHOT_DIR?.trim() || fs.mkdtempSync(path.join(os.tmpdir(), 'runo-large-e2e-'));
    fs.mkdirSync(snapDir, { recursive: true });
    for (const f of fs.readdirSync(snapDir)) {
      if (/^user-\d+-\d{4}-\d{2}-\d{2}\.json$/.test(f)) fs.rmSync(path.join(snapDir, f), { force: true });
    }

    const baseMs = Date.parse('2026-12-20T12:00:00.000Z');
    const result = await db.transaction(async (tx) => {
      await tx.delete(runoCallLogs);
      await tx.delete(runoUserMappings);

      const roleName = 'Hotfix Large E2E Reader';
      let [role] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, roleName)).limit(1);
      if (!role) {
        [role] = await tx.insert(roles).values({ name: roleName, description: 'Disposable large E2E role', isSystem: false, isActive: true }).returning({ id: roles.id });
      }
      const existingPerms = await tx.select({ doctype: docPermissions.doctype }).from(docPermissions).where(eq(docPermissions.roleId, role!.id));
      if (!existingPerms.some((p) => p.doctype === 'Call Management')) {
        await tx.insert(docPermissions).values({ roleId: role!.id, doctype: 'Call Management', actions: ['read'], onlyIfOwner: false, permlevel: 0 });
      }
      const [adminRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Admin')).limit(1);
      if (!adminRole) throw new Error('Seeded Admin role not found.');

      async function upsertUser(username: string, fullName: string, email: string, password: string, roleId: number) {
        const passwordHash = await bcrypt.hash(password, 10);
        const [found] = await tx.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1);
        let id: number;
        if (found) {
          await tx.update(users).set({ fullName, email, passwordHash, isActive: true, updatedAt: new Date() }).where(eq(users.id, found.id));
          id = found.id;
        } else {
          const [created] = await tx.insert(users).values({ username, fullName, email, passwordHash, isActive: true }).returning({ id: users.id });
          id = created!.id;
        }
        await tx.delete(userRoles).where(eq(userRoles.userId, id));
        await tx.insert(userRoles).values({ userId: id, roleId });
        return id;
      }

      const adminId = await upsertUser('hf_large_admin', 'Large E2E Admin', 'hf_large_admin@example.test', adminPass, adminRole.id);
      const empId = await upsertUser('hf_large_emp1', 'Large E2E Emp', 'hf_large_emp1@example.test', randPass(), role!.id);
      await tx.insert(runoUserMappings).values({ runoUserId: 'hf-large-runo-1', userId: empId, reviewedBy: adminId, reviewedAt: new Date() });

      // Insert 125 PostgreSQL call logs (lg-db-001 newest .. lg-db-125 oldest)
      const rows = Array.from({ length: 125 }, (_, i) => {
        const n = i + 1;
        const dir = n % 3 === 0 ? 'missed' : n % 2 === 0 ? 'outgoing' : 'incoming';
        return {
          externalCallId: `lg-db-${String(n).padStart(3, '0')}`,
          sourceDate: '2026-12-20',
          processName: 'Support',
          runoUserId: 'hf-large-runo-1',
          phoneNumber: `+91980000${String(n).padStart(4, '0')}`,
          normalizedPhone: `980000${String(n).padStart(4, '0')}`,
          contactMatchStatus: 'unmatched' as const,
          startedAt: new Date(baseMs - n * 60_000),
          durationSeconds: dir === 'missed' ? 0 : 60,
          direction: dir,
        };
      });
      await tx.insert(runoCallLogs).values(rows);
      return { adminId, empId };
    });

    // Write 3 snapshot items: 1 overlap (lg-db-125), 1 newest unique (lg-snap-newest), 1 oldest unique (lg-snap-oldest)
    const snapFile = path.join(snapDir, `user-${result.empId}-2026-12-20.json`);
    fs.writeFileSync(
      snapFile,
      JSON.stringify({
        targetUserId: result.empId,
        targetRunoUserId: 'hf-large-runo-1',
        date: '2026-12-20',
        complete: true,
        capturedAt: '2026-12-20T15:00:00.000Z',
        items: [
          {
            id: 'lg-snap-newest',
            callerId: 'hf-large-runo-1',
            sourceDate: '2026-12-20',
            direction: 'incoming',
            phoneNumber: '+919700009001',
            normalizedPhone: '9700009001',
            startedAt: new Date(baseMs + 10 * 60_000).toISOString(),
            durationSeconds: 120,
            contactMatchStatus: 'unmatched',
            customerId: null,
            customerName: null,
            contactName: null,
            sourceStatus: null,
            sourceTag: null,
          },
          {
            id: 'lg-db-125',
            callerId: 'hf-large-runo-1',
            sourceDate: '2026-12-20',
            direction: 'incoming',
            phoneNumber: '+919800000125',
            normalizedPhone: '9800000125',
            startedAt: new Date(baseMs - 125 * 60_000).toISOString(),
            durationSeconds: 60,
            contactMatchStatus: 'unmatched',
            customerId: null,
            customerName: null,
            contactName: null,
            sourceStatus: null,
            sourceTag: null,
          },
          {
            id: 'lg-snap-oldest',
            callerId: 'hf-large-runo-1',
            sourceDate: '2026-12-20',
            direction: 'outgoing',
            phoneNumber: '+919700009002',
            normalizedPhone: '9700009002',
            startedAt: new Date(baseMs - 200 * 60_000).toISOString(),
            durationSeconds: 90,
            contactMatchStatus: 'unmatched',
            customerId: null,
            customerName: null,
            contactName: null,
            sourceStatus: null,
            sourceTag: null,
          },
        ],
      }),
      'utf8',
    );

    const sanity = await db.execute(sql`select current_database() as db`);
    console.log(JSON.stringify({
      ok: true,
      database: String(sanity.rows[0]?.db),
      snapshotDir: snapDir,
      admin: { username: 'hf_large_admin', password: adminPass },
      expectedDbRows: 125,
      expectedUniqueSnapRows: 2,
      expectedOverlaps: 1,
      expectedTotal: 127,
    }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Large E2E seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
