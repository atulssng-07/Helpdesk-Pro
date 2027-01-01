/**
 * Isolated synthetic E2E fixture seeder for Phase 11.4.2 Runo RBAC + Lystloc guard verification.
 * Strictly refuses any database other than an approved isolated *_test database via assertTestDatabase.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, runMigrations } from '../src/db/client.js';
import { docPermissions, roles, runoUserMappings, userRoles, users } from '../src/db/schema.js';
import { assertTestDatabase } from './test-db.js';

const randPass = () => `Hf-${crypto.randomBytes(12).toString('base64url')}!7`;

function writeSnap(
  dir: string,
  userId: number,
  runoUserId: string,
  date: string,
  items: Array<{ id: string; direction: 'incoming' | 'outgoing' | 'missed'; duration: number; phoneNumber: string; startTime: number }>,
) {
  const filePath = path.join(dir, `user-${userId}-${date}.json`);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      targetUserId: userId,
      targetRunoUserId: runoUserId,
      date,
      complete: true,
      capturedAt: `${date}T12:00:00.000Z`,
      items: items.map((it) => ({
        id: it.id,
        callerId: runoUserId,
        sourceDate: date,
        direction: it.direction,
        phoneNumber: it.phoneNumber,
        normalizedPhone: it.phoneNumber.replace(/\D/g, '').slice(-10),
        startedAt: new Date(it.startTime * 1000).toISOString(),
        durationSeconds: it.duration,
        contactMatchStatus: 'unmatched',
        customerId: null,
        customerName: null,
        contactName: null,
        sourceStatus: null,
        sourceTag: null,
      })),
    }),
    'utf8',
  );
}

async function main() {
  const dbUrl = process.env.TEST_DATABASE_URL ?? '';
  assertTestDatabase(dbUrl);
  const { db, pool } = createDatabase(dbUrl);
  try {
    await runMigrations(db);
    const idCheck = await pool.query('select current_database() as db, current_user as usr');
    const actualDb = String(idCheck.rows[0]?.db ?? '');
    if (actualDb !== 'helpdesk_escalation_test') {
      throw new Error(`Refusing to seed unexpected database: ${actualDb}`);
    }

    const adminPass = randPass();
    const emp1Pass = randPass();
    const emp2Pass = randPass();

    const snapDir = process.env.RUNO_SNAPSHOT_DIR?.trim() || fs.mkdtempSync(path.join(os.tmpdir(), 'hotfix-runo-e2e-'));
    fs.mkdirSync(snapDir, { recursive: true });
    // Clear any stale synthetic snapshot files from a previous run
    for (const f of fs.readdirSync(snapDir)) {
      if (/^user-\d+-\d{4}-\d{2}-\d{2}\.json$/.test(f)) {
        fs.rmSync(path.join(snapDir, f), { force: true });
      }
    }

    const result = await db.transaction(async (tx) => {
      // Clear only Runo user mappings to guarantee deterministic multi-map state
      await tx.delete(runoUserMappings);

      // Ensure disposable Call Management read role exists
      const roleName = 'Hotfix E2E Call Reader';
      let [callRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, roleName)).limit(1);
      if (!callRole) {
        [callRole] = await tx
          .insert(roles)
          .values({ name: roleName, description: 'Disposable E2E role', isSystem: false, isActive: true })
          .returning({ id: roles.id });
      }
      const existingPerms = await tx
        .select({ id: docPermissions.id, doctype: docPermissions.doctype })
        .from(docPermissions)
        .where(eq(docPermissions.roleId, callRole!.id));
      const existingCallPerm = existingPerms.find((p) => p.doctype === 'Call Management');
      if (!existingCallPerm) {
        await tx.insert(docPermissions).values({
          roleId: callRole!.id,
          doctype: 'Call Management',
          actions: ['read'],
          onlyIfOwner: true,
          permlevel: 0,
        });
      } else {
        await tx
          .update(docPermissions)
          .set({ actions: ['read'], onlyIfOwner: true, isEnabled: true })
          .where(eq(docPermissions.id, existingCallPerm.id));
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
          const [created] = await tx
            .insert(users)
            .values({ username, fullName, email, passwordHash, isActive: true })
            .returning({ id: users.id });
          id = created!.id;
        }
        await tx.delete(userRoles).where(eq(userRoles.userId, id));
        await tx.insert(userRoles).values({ userId: id, roleId });
        return id;
      }

      const adminId = await upsertUser('hf_e2e_admin', 'Hotfix E2E Admin', 'hf_admin@example.test', adminPass, adminRole.id);
      const emp1Id = await upsertUser('hf_e2e_emp1', 'Aarav E2E', 'hf_emp1@example.test', emp1Pass, callRole!.id);
      const emp2Id = await upsertUser('hf_e2e_emp2', 'Meera E2E', 'hf_emp2@example.test', emp2Pass, callRole!.id);

      await tx.insert(runoUserMappings).values([
        { runoUserId: 'hf-runo-1', userId: emp1Id, reviewedBy: adminId, reviewedAt: new Date() },
        { runoUserId: 'hf-runo-2', userId: emp2Id, reviewedBy: adminId, reviewedAt: new Date() },
      ]);

      return { adminId, emp1Id, emp2Id };
    });

    // Synthetic snapshot records for Emp 1 (Aarav E2E): 3 calls across 2 dates (total 180s)
    writeSnap(snapDir, result.emp1Id, 'hf-runo-1', '2026-12-20', [
      { id: 'hf1-c1', direction: 'incoming', duration: 60, phoneNumber: '+919800001001', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
      { id: 'hf1-c2', direction: 'missed', duration: 0, phoneNumber: '+919800001002', startTime: Math.floor(Date.parse('2026-12-20T10:00:00Z') / 1000) },
    ]);
    writeSnap(snapDir, result.emp1Id, 'hf-runo-1', '2026-12-21', [
      { id: 'hf1-c3', direction: 'outgoing', duration: 120, phoneNumber: '+919800001003', startTime: Math.floor(Date.parse('2026-12-21T11:00:00Z') / 1000) },
    ]);

    // Synthetic snapshot records for Emp 2 (Meera E2E): 2 calls on 1 date (total 210s)
    writeSnap(snapDir, result.emp2Id, 'hf-runo-2', '2026-12-20', [
      { id: 'hf2-c1', direction: 'outgoing', duration: 150, phoneNumber: '+919800002001', startTime: Math.floor(Date.parse('2026-12-20T09:30:00Z') / 1000) },
      { id: 'hf2-c2', direction: 'incoming', duration: 60, phoneNumber: '+919800002002', startTime: Math.floor(Date.parse('2026-12-20T12:00:00Z') / 1000) },
    ]);

    const sanity = await db.execute(sql`select current_database() as db`);
    console.log(JSON.stringify({
      ok: true,
      database: String(sanity.rows[0]?.db ?? actualDb),
      snapshotDir: snapDir,
      users: {
        admin: { id: result.adminId, username: 'hf_e2e_admin', password: adminPass },
        emp1: { id: result.emp1Id, username: 'hf_e2e_emp1', password: emp1Pass, expectedTotal: 3, expectedDuration: 180 },
        emp2: { id: result.emp2Id, username: 'hf_e2e_emp2', password: emp2Pass, expectedTotal: 2, expectedDuration: 210 },
      },
    }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Hotfix E2E seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
