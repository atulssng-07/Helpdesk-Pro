import { beforeEach, describe, expect, it } from 'vitest';
import { loggedIn, makeUser, pool, resetDb, testApp } from './helpers.js';

async function createRole(name: string, grants: { doctype: string; actions: string[]; onlyIfOwner: boolean }[]) {
  const roleRow = (await pool.query(
    `INSERT INTO roles (name, description, is_system, is_active) VALUES ($1, 'Dynamic RBAC test', false, true) RETURNING id`,
    [name],
  )).rows[0] as { id: number };
  for (const g of grants) {
    await pool.query(
      `INSERT INTO doc_permissions (role_id, doctype, actions, only_if_owner, permlevel) VALUES ($1, $2, $3::text[], $4, 0)`,
      [roleRow.id, g.doctype, g.actions, g.onlyIfOwner],
    );
  }
  return roleRow.id;
}

describe('Dynamic Runo & Lystloc RBAC DB/API security (isolated *_test DB)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('enforces Runo all vs own vs unmapped vs independent read/write scopes and multi-role resolution', async () => {
    const { app } = testApp();
    // DB enforces UNIQUE(role_id, doctype, permlevel): one only_if_owner flag per role+doctype+level.
    // Independent read=all + write=own is validly modeled via two separate roles on the same user.
    await createRole('CM All Read', [
      { doctype: 'Call Management', actions: ['read'], onlyIfOwner: false },
    ]);
    await createRole('CM Own Write', [
      { doctype: 'Call Management', actions: ['write'], onlyIfOwner: true },
    ]);
    await createRole('CM Own Only', [
      { doctype: 'Call Management', actions: ['read', 'write'], onlyIfOwner: true },
    ]);
    await createRole('CM Extra All Read', [
      { doctype: 'Call Management', actions: ['read'], onlyIfOwner: false },
    ]);
    await createRole('No CM Access', [
      { doctype: 'Customer', actions: ['read'], onlyIfOwner: false },
    ]);

    const admin = await makeUser('dr_admin', 'test-pass-123', true, 'Admin');
    const allRead = await makeUser('dr_allread', 'test-pass-123', true, 'CM All Read');
    const ownWriteRoleId = (await pool.query(`SELECT id FROM roles WHERE name = 'CM Own Write'`)).rows[0].id as number;
    await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [allRead.id, ownWriteRoleId]);
    const ownUser = await makeUser('dr_own', 'test-pass-123', true, 'CM Own Only');
    const unmapped = await makeUser('dr_unmapped', 'test-pass-123', true, 'CM Own Only');
    const noPerm = await makeUser('dr_noperm', 'test-pass-123', true, 'No CM Access');
    const multiRole = await makeUser('dr_multi', 'test-pass-123', true, 'CM Own Only');
    const extraRoleId = (await pool.query(`SELECT id FROM roles WHERE name = 'CM Extra All Read'`)).rows[0].id as number;
    await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [multiRole.id, extraRoleId]);

    await pool.query(
      `INSERT INTO runo_user_mappings (runo_user_id, user_id, reviewed_at) VALUES ('runo-a', $1, now()), ('runo-b', $2, now())`,
      [ownUser.id, allRead.id],
    );

    const insertCall = async (extId: string, runoUserId: string, phone: string, direction: string) => {
      const r = await pool.query(
        `INSERT INTO runo_call_logs (external_call_id, source_date, runo_user_id, phone_number, normalized_phone, direction, started_at, duration_seconds, contact_match_status)
         VALUES ($1, '2026-12-25', $2, $3, $3, $4, '2026-12-25T10:00:00Z', 60, 'unmatched')
         RETURNING id`,
        [extId, runoUserId, phone, direction],
      );
      return r.rows[0].id as number;
    };
    const callA = await insertCall('dr-c1', 'runo-a', '+919000000001', 'incoming');
    const callB = await insertCall('dr-c2', 'runo-b', '+919000000002', 'outgoing');
    await insertCall('dr-c3', 'runo-unmapped', '+919000000003', 'missed');

    // Admin sees all 3 incl. unmapped
    const adminA = await loggedIn(app, 'dr_admin');
    const adminCalls = await adminA.get('/api/runo/calls');
    expect(adminCalls.status).toBe(200);
    expect(adminCalls.body.total).toBe(3);
    const adminSummary = await adminA.get('/api/runo/summary');
    expect(adminSummary.status).toBe(200);
    expect(adminSummary.body.total).toBe(3);

    // Non-admin read=all sees all 3 incl. unmapped (no role name hardcoding)
    const allA = await loggedIn(app, 'dr_allread');
    const allCalls = await allA.get('/api/runo/calls');
    expect(allCalls.status).toBe(200);
    expect(allCalls.body.total).toBe(3);
    const allSummary = await allA.get('/api/runo/summary');
    expect(allSummary.status).toBe(200);
    expect(allSummary.body.total).toBe(3);
    // Independent write=own: allowed on callB, denied on callA
    const wOk = await allA.put(`/api/runo/calls/${callB}/workflow`).set('X-Requested-With', 'HelpDeskPro').send({ note: 'ok' });
    expect(wOk.status).toBe(200);
    const wDeny = await allA.put(`/api/runo/calls/${callA}/workflow`).set('X-Requested-With', 'HelpDeskPro').send({ note: 'nope' });
    expect(wDeny.status).toBe(403);

    // Own-scope user sees only own call & cannot bypass via foreign runoUserId or snapshot userId
    const ownA = await loggedIn(app, 'dr_own');
    expect((await ownA.get('/api/runo/calls')).body.total).toBe(1);
    expect((await ownA.get('/api/runo/summary')).body.total).toBe(1);
    expect((await ownA.get('/api/runo/calls?runoUserId=runo-b')).body.total).toBe(0);
    expect((await ownA.get(`/api/runo/snapshot?userId=${admin.id}`)).status).toBe(403);

    // Unmapped own-scope user gets safe empty state (mapped: false)
    const unmapA = await loggedIn(app, 'dr_unmapped');
    const unmapRes = await unmapA.get('/api/runo/calls');
    expect(unmapRes.status).toBe(200);
    expect(unmapRes.body.mapped).toBe(false);
    expect(unmapRes.body.total).toBe(0);

    // No permission -> 403
    const noA = await loggedIn(app, 'dr_noperm');
    expect((await noA.get('/api/runo/calls')).status).toBe(403);
    expect((await noA.get('/api/runo/summary')).status).toBe(403);

    // Multi-role (own + all) resolves to all
    const multiA = await loggedIn(app, 'dr_multi');
    expect((await multiA.get('/api/runo/calls')).body.total).toBe(3);

    // /api/runo/status honors dynamic all-scope (no Admin hardcoding), exposes T-1 freshness, denies own/no-perm
    const stAll = await allA.get('/api/runo/status');
    expect(stAll.status).toBe(200);
    expect(stAll.body.dataFreshness?.isRealTime).toBe(false);
    expect(stAll.body.dataFreshness?.mode).toBe('historical_t_minus_1');
    expect(stAll.body.apiKey).toBeUndefined();
    expect((await ownA.get('/api/runo/status')).status).toBe(403);
    expect((await noA.get('/api/runo/status')).status).toBe(403);
  });

  it('enforces Attendance own/all scope, refresh authorization, and Lystloc staff GPS redaction', async () => {
    const { app } = testApp();
    await createRole('Att Own Only', [
      { doctype: 'Attendance', actions: ['read'], onlyIfOwner: true },
      { doctype: 'Engineer', actions: ['read'], onlyIfOwner: false },
    ]);
    await createRole('Att All + Live Loc', [
      { doctype: 'Attendance', actions: ['read'], onlyIfOwner: false },
      { doctype: 'Engineer', actions: ['read'], onlyIfOwner: false },
      { doctype: 'Live Location', actions: ['read'], onlyIfOwner: false },
    ]);

    const engUser = await makeUser('ly_eng', 'test-pass-123', true, 'Att Own Only');
    const unmapUser = await makeUser('ly_unmap', 'test-pass-123', true, 'Att Own Only');
    const mgrUser = await makeUser('ly_mgr', 'test-pass-123', true, 'Att All + Live Loc');

    const zoneId = ((await pool.query(`SELECT id FROM zones LIMIT 1`)).rows[0]
      ?? (await pool.query(`INSERT INTO zones (name) VALUES ('Dynamic RBAC Zone') RETURNING id`)).rows[0]).id as number;

    const eng1Id = Number((await pool.query(
      `INSERT INTO engineers (engineer_name, erpnext_employee_id, mobile, base_zone_id, status, user_id, lystloc_employee_id)
       VALUES ('Eng One', 'TEST-EMP-LY-1', '9810000001', $1, 'Available', $2, 'LY-1') RETURNING id`,
      [zoneId, engUser.id],
    )).rows[0].id);
    const eng2Id = Number((await pool.query(
      `INSERT INTO engineers (engineer_name, erpnext_employee_id, mobile, base_zone_id, status, lystloc_employee_id)
       VALUES ('Eng Two', 'TEST-EMP-LY-2', '9810000002', $1, 'Available', 'LY-2') RETURNING id`,
      [zoneId],
    )).rows[0].id);

    await pool.query(
      `INSERT INTO lystloc_attendance (emp_id, emp_name, engineer_id, day, status, sessions, visits, raw, synced_at)
       VALUES ('LY-1', 'Eng One', $1, '2026-12-25', 'Present', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, now()),
              ('LY-2', 'Eng Two', $2, '2026-12-25', 'Present', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, now()),
              ('LY-UNLINKED', 'Ghost Staff', NULL, '2026-12-25', 'Present', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, now())`,
      [eng1Id, eng2Id],
    );
    await pool.query(
      `INSERT INTO lystloc_employees (emp_id, name, latitude, longitude, last_seen_at, short_address, long_address, synced_at)
       VALUES ('LY-1', 'Eng One', 28.61, 77.20, now(), 'Secret Office', 'Secret Full Address', now())`,
    );

    // Own-scope engineer sees ONLY self (no Eng Two, no Ghost Staff)
    const engA = await loggedIn(app, 'ly_eng');
    const attOwn = await engA.get('/api/lystloc/attendance?date=2026-12-25');
    expect(attOwn.status).toBe(200);
    expect(attOwn.body.people).toHaveLength(1);
    expect(attOwn.body.people[0].engineerId).toBe(eng1Id);

    // Unmapped own-scope user sees empty board
    const unmapA = await loggedIn(app, 'ly_unmap');
    const attUnmap = await unmapA.get('/api/lystloc/attendance?date=2026-12-25');
    expect(attUnmap.status).toBe(200);
    expect(attUnmap.body.people).toHaveLength(0);

    // Unauthorized refresh requests rejected with 403
    expect((await engA.post('/api/lystloc/attendance/refresh').set('X-Requested-With', 'HelpDeskPro').send({})).status).toBe(403);
    expect((await engA.post('/api/lystloc/live/refresh').set('X-Requested-With', 'HelpDeskPro').send({})).status).toBe(403);

    // Staff GPS redaction: no Live Location:read => address empty & lastSeenAt null
    const staffRedacted = await engA.get('/api/lystloc/staff');
    expect(staffRedacted.status).toBe(200);
    const ly1Red = staffRedacted.body.staff.find((s: { empId: string }) => s.empId === 'LY-1');
    expect(ly1Red.address).toBe('');
    expect(ly1Red.lastSeenAt).toBeNull();

    // Manager with Attendance:all + Live Location:read sees all 3 attendance rows & GPS address
    const mgrA = await loggedIn(app, 'ly_mgr');
    const attAll = await mgrA.get('/api/lystloc/attendance?date=2026-12-25');
    expect(attAll.status).toBe(200);
    expect(attAll.body.people).toHaveLength(3);
    const staffFull = await mgrA.get('/api/lystloc/staff');
    const ly1Full = staffFull.body.staff.find((s: { empId: string }) => s.empId === 'LY-1');
    expect(ly1Full.address).toBe('Secret Office');
    expect(ly1Full.lastSeenAt).not.toBeNull();
    expect(mgrUser.id).toBeGreaterThan(0);
  });
});
