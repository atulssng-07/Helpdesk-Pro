import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggedIn, makeUser, pool, testApp } from './helpers.js';

function writeSnapshotFile(
  dir: string,
  userId: number,
  runoUserId: string,
  date: string,
  items: Array<{
    id: string;
    direction: 'incoming' | 'outgoing' | 'missed';
    duration: number;
    phoneNumber: string;
    startTime: number;
  }>,
  overrideMeta?: { targetUserId?: number; targetRunoUserId?: string; fileDate?: string },
) {
  const fileDate = overrideMeta?.fileDate ?? date;
  const file = path.join(dir, `user-${userId}-${fileDate}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      targetUserId: overrideMeta?.targetUserId ?? userId,
      targetRunoUserId: overrideMeta?.targetRunoUserId ?? runoUserId,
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

async function seedCallReadRole(name: string, onlyIfOwner = true) {
  const roleRow = (await pool.query(
    `INSERT INTO roles (name, description, is_system, is_active) VALUES ($1, 'Test', false, true) RETURNING id`,
    [name],
  )).rows[0];
  await pool.query(
    `INSERT INTO doc_permissions (role_id, doctype, actions, only_if_owner, permlevel) VALUES ($1, 'Call Management', ARRAY['read']::text[], $2, 0)`,
    [roleRow.id, onlyIfOwner],
  );
}

describe('Runo Admin aggregate snapshot RBAC (isolated *_test database only)', () => {
  let snapDir = '';
  const prevSnapDir = process.env.RUNO_SNAPSHOT_DIR;
  const prevRunoEnabled = process.env.RUNO_ENABLED;
  const fetchSpy = vi.spyOn(globalThis, 'fetch');

  beforeEach(() => {
    snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runo-rbac-hotfix-'));
    process.env.RUNO_SNAPSHOT_DIR = snapDir;
    process.env.RUNO_ENABLED = 'false';
    fetchSpy.mockClear();
  });

  afterEach(() => {
    if (prevSnapDir === undefined) delete process.env.RUNO_SNAPSHOT_DIR;
    else process.env.RUNO_SNAPSHOT_DIR = prevSnapDir;
    if (prevRunoEnabled === undefined) delete process.env.RUNO_ENABLED;
    else process.env.RUNO_ENABLED = prevRunoEnabled;
    if (snapDir && fs.existsSync(snapDir)) {
      fs.rmSync(snapDir, { recursive: true, force: true });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const { app } = testApp();
    const res = await request(app).get('/api/runo/snapshot');
    expect(res.status).toBe(401);
  });

  it('aggregates across all active mapped employees for admin without personal mapping, excludes inactive, and supports date filters', async () => {
    const { app } = testApp();
    await seedCallReadRole('Hotfix Call Read Agg');
    await makeUser('admin_nomap', 'test-pass-123', true, 'Admin');
    const emp1 = await makeUser('emp_agg_1', 'test-pass-123', true, 'Hotfix Call Read Agg');
    const emp2 = await makeUser('emp_agg_2', 'test-pass-123', true, 'Hotfix Call Read Agg');
    const inactiveEmp = await makeUser('emp_inactive', 'test-pass-123', false, 'Hotfix Call Read Agg');
    await pool.query(
      `INSERT INTO runo_user_mappings (runo_user_id, user_id, reviewed_at) VALUES
        ('runo-agg-1', $1, now()),
        ('runo-agg-2', $2, now()),
        ('runo-inactive', $3, now())`,
      [emp1.id, emp2.id, inactiveEmp.id],
    );
    writeSnapshotFile(snapDir, emp1.id, 'runo-agg-1', '2026-12-20', [
      { id: 'c1', direction: 'incoming', duration: 60, phoneNumber: '+919876543210', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
      { id: 'c2', direction: 'missed', duration: 0, phoneNumber: '+919876543211', startTime: Math.floor(Date.parse('2026-12-20T10:00:00Z') / 1000) },
    ]);
    writeSnapshotFile(snapDir, emp1.id, 'runo-agg-1', '2026-12-21', [
      { id: 'c3', direction: 'outgoing', duration: 120, phoneNumber: '+919876543212', startTime: Math.floor(Date.parse('2026-12-21T11:00:00Z') / 1000) },
    ]);
    writeSnapshotFile(snapDir, emp2.id, 'runo-agg-2', '2026-12-20', [
      { id: 'c4', direction: 'outgoing', duration: 150, phoneNumber: '+919876543213', startTime: Math.floor(Date.parse('2026-12-20T12:00:00Z') / 1000) },
      { id: 'c5', direction: 'incoming', duration: 90, phoneNumber: '+919876543214', startTime: Math.floor(Date.parse('2026-12-20T13:00:00Z') / 1000) },
    ]);
    writeSnapshotFile(snapDir, inactiveEmp.id, 'runo-inactive', '2026-12-20', [
      { id: 'inact-c1', direction: 'incoming', duration: 999, phoneNumber: '+919999999999', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
    ]);

    const agent = await loggedIn(app, 'admin_nomap');
    // Default admin view aggregates emp1 (3 calls, 180s) + emp2 (2 calls, 240s) = 5 calls, 420s; excludes inactiveEmp
    const allRes = await agent.get('/api/runo/snapshot');
    expect(allRes.status).toBe(200);
    expect(allRes.body.available).toBe(true);
    expect(allRes.body.summary).toMatchObject({
      total: 5,
      incoming: 2,
      outgoing: 2,
      missed: 1,
      totalDurationSeconds: 420,
      avgDurationSeconds: 84,
    });
    expect(allRes.body.employees.map((e: { userId: number }) => e.userId).sort((a: number, b: number) => a - b)).toEqual(
      [emp1.id, emp2.id].sort((a, b) => a - b),
    );

    // Explicit individual filter
    const emp1Res = await agent.get(`/api/runo/snapshot?userId=${emp1.id}`);
    expect(emp1Res.status).toBe(200);
    expect(emp1Res.body.summary).toMatchObject({ total: 3, incoming: 1, outgoing: 1, missed: 1, totalDurationSeconds: 180 });

    const emp2Res = await agent.get(`/api/runo/snapshot?userId=${emp2.id}`);
    expect(emp2Res.status).toBe(200);
    expect(emp2Res.body.summary).toMatchObject({ total: 2, incoming: 1, outgoing: 1, missed: 0, totalDurationSeconds: 240 });

    // Inactive employee rejected cleanly
    const inactiveRes = await agent.get(`/api/runo/snapshot?userId=${inactiveEmp.id}`);
    expect(inactiveRes.status).toBe(200);
    expect(inactiveRes.body.available).toBe(false);
    expect(inactiveRes.body.items).toEqual([]);

    // Date boundary filter across aggregate
    const dateRes = await agent.get('/api/runo/snapshot?fromDate=2026-12-21&toDate=2026-12-21');
    expect(dateRes.status).toBe(200);
    expect(dateRes.body.summary).toMatchObject({ total: 1, outgoing: 1, totalDurationSeconds: 120 });

    // Malformed userId rejected with 400
    for (const bad of ['abc', '0', '-1', '1.5', '1e2', '+4', '1;drop']) {
      const badRes = await agent.get(`/api/runo/snapshot?userId=${encodeURIComponent(bad)}`);
      expect(badRes.status).toBe(400);
    }
    expect((await agent.get(`/api/runo/snapshot?userId=${emp1.id}&userId=${emp2.id}`)).status).toBe(400);
  });

  it('excludes overlapping PostgreSQL external_call_id rows from snapshots so totals are never double-counted', async () => {
    const { app } = testApp();
    await seedCallReadRole('Hotfix Call Read Overlap');
    await makeUser('admin_overlap', 'test-pass-123', true, 'Admin');
    const emp = await makeUser('emp_overlap', 'test-pass-123', true, 'Hotfix Call Read Overlap');
    await pool.query(
      `INSERT INTO runo_user_mappings (runo_user_id, user_id, reviewed_at) VALUES ('runo-ov-1', $1, now())`,
      [emp.id],
    );
    await pool.query(
      `INSERT INTO runo_call_logs (external_call_id, source_date, runo_user_id, phone_number, normalized_phone, contact_match_status, started_at, duration_seconds, direction)
       VALUES ('ov-dup-1', '2026-12-20', 'runo-ov-1', '+919800000001', '9800000001', 'unmatched', '2026-12-20T09:00:00Z', 60, 'incoming')`,
    );
    writeSnapshotFile(snapDir, emp.id, 'runo-ov-1', '2026-12-20', [
      { id: 'ov-dup-1', direction: 'incoming', duration: 60, phoneNumber: '+919800000001', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
      { id: 'ov-only-snap', direction: 'outgoing', duration: 120, phoneNumber: '+919800000002', startTime: Math.floor(Date.parse('2026-12-20T10:00:00Z') / 1000) },
    ]);

    const agent = await loggedIn(app, 'admin_overlap');
    const snapRes = await agent.get('/api/runo/snapshot');
    expect(snapRes.status).toBe(200);
    expect(snapRes.body.dbOverlapsExcluded).toBe(1);
    expect(snapRes.body.summary).toMatchObject({ total: 1, outgoing: 1, totalDurationSeconds: 120 });
    expect(snapRes.body.items.map((i: { externalCallId: string }) => i.externalCallId)).toEqual(['ov-only-snap']);
  });

  it('skips mismatched snapshot ownership metadata and blocks revoked mappings', async () => {
    const { app } = testApp();
    await seedCallReadRole('Hotfix Call Read Ownership');
    const emp = await makeUser('emp_owner', 'test-pass-123', true, 'Hotfix Call Read Ownership');
    await pool.query(
      `INSERT INTO runo_user_mappings (runo_user_id, user_id, reviewed_at) VALUES ('runo-owner', $1, now())`,
      [emp.id],
    );
    writeSnapshotFile(snapDir, emp.id, 'runo-owner', '2026-12-20', [
      { id: 'valid-c1', direction: 'incoming', duration: 75, phoneNumber: '+919200000001', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
    ]);
    writeSnapshotFile(snapDir, emp.id, 'runo-owner', '2026-12-21', [
      { id: 'stale-c1', direction: 'outgoing', duration: 500, phoneNumber: '+919200000002', startTime: Math.floor(Date.parse('2026-12-21T09:00:00Z') / 1000) },
    ], { targetRunoUserId: 'runo-someone-else' });

    const agent = await loggedIn(app, 'emp_owner');
    const res = await agent.get('/api/runo/snapshot');
    expect(res.status).toBe(200);
    expect(res.body.skippedIdentityMismatchFiles).toBe(1);
    expect(res.body.summary).toMatchObject({ total: 1, incoming: 1, totalDurationSeconds: 75 });

    await pool.query(`DELETE FROM runo_user_mappings WHERE user_id = $1`, [emp.id]);
    const revokedRes = await agent.get('/api/runo/snapshot');
    expect(revokedRes.status).toBe(200);
    expect(revokedRes.body.available).toBe(false);
    expect(revokedRes.body.items).toEqual([]);
  });

  it('restricts non-admin users to their own mapping and rejects foreign userId with 403', async () => {
    const { app } = testApp();
    await seedCallReadRole('Hotfix Call Read Own');
    const emp1 = await makeUser('emp_own', 'test-pass-123', true, 'Hotfix Call Read Own');
    const emp2 = await makeUser('emp_other', 'test-pass-123', true, 'Hotfix Call Read Own');
    await pool.query(
      `INSERT INTO runo_user_mappings (runo_user_id, user_id, reviewed_at) VALUES ('runo-own', $1, now()), ('runo-other', $2, now())`,
      [emp1.id, emp2.id],
    );
    writeSnapshotFile(snapDir, emp1.id, 'runo-own', '2026-12-20', [
      { id: 'own-c1', direction: 'incoming', duration: 30, phoneNumber: '+919111111111', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
    ]);
    writeSnapshotFile(snapDir, emp2.id, 'runo-other', '2026-12-20', [
      { id: 'other-c1', direction: 'outgoing', duration: 600, phoneNumber: '+919222222222', startTime: Math.floor(Date.parse('2026-12-20T09:00:00Z') / 1000) },
    ]);

    const agent = await loggedIn(app, 'emp_own');
    const ownRes = await agent.get('/api/runo/snapshot');
    expect(ownRes.status).toBe(200);
    expect(ownRes.body.summary.total).toBe(1);
    expect(ownRes.body.items[0].externalCallId).toBe('own-c1');

    expect((await agent.get(`/api/runo/snapshot?userId=${emp1.id}`)).status).toBe(200);
    expect((await agent.get(`/api/runo/snapshot?userId=${emp2.id}`)).status).toBe(403);

    const dbCheck = await pool.query('select current_database() as db');
    expect(String(dbCheck.rows[0]?.db)).toMatch(/_test$/);
  });

  it('deduplicates overlaps beyond 100 PostgreSQL rows and preserves exact full-dataset KPI totals', async () => {
    const { app } = testApp();
    await seedCallReadRole('Hotfix Call Read 120');
    await makeUser('admin_120', 'test-pass-123', true, 'Admin');
    const emp = await makeUser('emp_120', 'test-pass-123', true, 'Hotfix Call Read 120');
    await pool.query(
      `INSERT INTO runo_user_mappings (runo_user_id, user_id, reviewed_at) VALUES ('runo-120', $1, now())`,
      [emp.id],
    );

    // Insert 120 PostgreSQL rows; row #120 is the OLDEST row (beyond page 1 of pageSize=100)
    const values: string[] = [];
    for (let i = 1; i <= 120; i++) {
      const ts = new Date(Date.parse('2026-12-20T12:00:00Z') - i * 60_000).toISOString();
      const dir = i % 3 === 0 ? 'missed' : i % 2 === 0 ? 'outgoing' : 'incoming';
      const dur = dir === 'missed' ? 0 : 60;
      const extId = `db-row-${i}`;
      values.push(`('${extId}', '2026-12-20', 'runo-120', '+919800000${String(i).padStart(3, '0')}', '9800000${String(i).padStart(3, '0')}', 'unmatched', '${ts}', ${dur}, '${dir}')`);
    }
    await pool.query(
      `INSERT INTO runo_call_logs (external_call_id, source_date, runo_user_id, phone_number, normalized_phone, contact_match_status, started_at, duration_seconds, direction)
       VALUES ${values.join(',')}`,
    );

    // Snapshot contains an overlap with oldest DB row #120 (must be excluded!) + 2 unique snapshot rows
    writeSnapshotFile(snapDir, emp.id, 'runo-120', '2026-12-20', [
      { id: 'db-row-120', direction: 'outgoing', duration: 60, phoneNumber: '+919800000120', startTime: Math.floor((Date.parse('2026-12-20T12:00:00Z') - 120 * 60_000) / 1000) },
      { id: 'snap-only-1', direction: 'incoming', duration: 90, phoneNumber: '+919700000001', startTime: Math.floor(Date.parse('2026-12-20T13:00:00Z') / 1000) },
      { id: 'snap-only-2', direction: 'missed', duration: 0, phoneNumber: '+919700000002', startTime: Math.floor(Date.parse('2026-12-20T14:00:00Z') / 1000) },
    ]);

    const agent = await loggedIn(app, 'admin_120');
    const sumRes = await agent.get('/api/runo/summary');
    expect(sumRes.status).toBe(200);
    expect(sumRes.body.total).toBe(120);

    const page2Res = await agent.get('/api/runo/calls?page=2&pageSize=100');
    expect(page2Res.status).toBe(200);
    expect(page2Res.body.items).toHaveLength(20);
    expect(page2Res.body.items.some((r: { externalCallId: string }) => r.externalCallId === 'db-row-120')).toBe(true);

    const searchRes = await agent.get('/api/runo/calls?search=db-row-120&page=1&pageSize=10');
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.items.map((r: { externalCallId: string }) => r.externalCallId)).toEqual(['db-row-120']);

    const snapRes = await agent.get('/api/runo/snapshot');
    expect(snapRes.status).toBe(200);
    expect(snapRes.body.dbOverlapsExcluded).toBe(1);
    expect(snapRes.body.summary).toMatchObject({ total: 2, incoming: 1, missed: 1, totalDurationSeconds: 90 });

    // Combined full-dataset total = 120 DB + 2 disjoint snapshot = 122 (no page-1 truncation, no double-count!)
    expect(sumRes.body.total + snapRes.body.summary.total).toBe(122);
  });
});
