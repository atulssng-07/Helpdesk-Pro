/**
 * Who may see which engineers' location data (enforced on the server for every tracking API).
 *
 *  - Admin, Director, and roles not listed as team-only (e.g. Service Coordinator): all engineers.
 *  - Team-only roles (default "Manager"): engineers currently in teams they manage; for history, trips that started
 *    while the engineer was in their team. No team → nothing (and an Error Log "Team mapping missing").
 *  - Anyone else reaching these APIs (e.g. an engineer given Live Location): only themselves.
 * Teams: tracking_teams / tracking_team_members (dated membership, one current team per engineer).
 */
import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { engineers, trackingTeamMembers, trackingTeams, users, type User } from '../db/schema.js';
import type { Access } from '../auth/permissions.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { captureError } from '../errors/capture.js';
import { getGpsSettings } from './gps.service.js';

export type Scope = { kind: 'all' } | { kind: 'team'; userId: number; engineerIds: number[] } | { kind: 'self'; engineerIds: number[] };

export async function trackingScope(db: Db, user: Pick<User, 'id'>, access: Access): Promise<Scope> {
  if (access.isAdmin || access.roles.includes('Director')) return { kind: 'all' };
  const s = await getGpsSettings(db);
  const teamOnly = access.roles.some((r) => s.teamScopedRoles.includes(r));
  const wide = access.roles.some((r) => !s.teamScopedRoles.includes(r) && r !== 'Engineer' && !!access.perms['Live Location']?.read);
  if (wide && !teamOnly) return { kind: 'all' };
  if (teamOnly) {
    const rows = await db
      .select({ id: trackingTeamMembers.engineerId })
      .from(trackingTeamMembers)
      .innerJoin(trackingTeams, eq(trackingTeams.id, trackingTeamMembers.teamId))
      .where(and(eq(trackingTeams.managerUserId, user.id), eq(trackingTeams.active, true), isNull(trackingTeamMembers.endAt)));
    if (!rows.length) captureError({ title: 'Team mapping missing', message: 'A team-only manager opened tracking but manages no team, so no engineers are shown. Add a team in Live Tracking → Teams.', category: 'Permission', severity: 'Low', source: 'Backend', module: 'Live Location', userId: user.id, operation: 'Tracking access', silent: true });
    return { kind: 'team', userId: user.id, engineerIds: rows.map((r) => r.id) };
  }
  const [me] = await db.select({ id: engineers.id }).from(engineers).where(eq(engineers.userId, user.id)).limit(1);
  return { kind: 'self', engineerIds: me ? [me.id] : [] };
}

/** May the user see this engineer now? (live position, devices) */
export const seesEngineer = (s: Scope, engineerId: number) => s.kind === 'all' || s.engineerIds.includes(engineerId);

/** Throws 404 (not 403: no hint that the record exists) and logs the attempt. */
export function assertEngineer(s: Scope, engineerId: number, userId: number, what: string) {
  if (seesEngineer(s, engineerId)) return;
  captureError({ title: 'Unauthorized team access', message: `Tried to open ${what} of an engineer outside the user's team.`, category: 'Permission', severity: 'Medium', source: 'API', module: 'Live Location', userId, recordId: engineerId, operation: what });
  throw notFound(what);
}

/** SQL condition for a trip (session) row: engineer + start time decide the manager. */
export function sessionCond(s: Scope, engineerCol: SQL | unknown, startedCol: SQL | unknown): SQL | undefined {
  if (s.kind === 'all') return undefined;
  if (s.kind === 'self') return s.engineerIds.length ? sql`${engineerCol} in ${s.engineerIds}` : sql`false`;
  return sql`exists (select 1 from tracking_team_members ttm join tracking_teams ttt on ttt.id = ttm.team_id
    where ttt.manager_user_id = ${s.userId} and ttt.active and ttm.engineer_id = ${engineerCol}
      and ttm.start_at <= ${startedCol} and (ttm.end_at is null or ttm.end_at > ${startedCol}))`;
}
/** SQL condition on an engineer id column for "now" (live map, devices, links). */
export function engineerCond(s: Scope, engineerCol: SQL | unknown): SQL | undefined {
  if (s.kind === 'all') return undefined;
  return s.engineerIds.length ? sql`${engineerCol} in ${s.engineerIds}` : sql`false`;
}

// ---- Team management (Admin) ---------------------------------------------------------------------------------------

export async function listTeams(db: Db) {
  const teams = await db.select({ id: trackingTeams.id, name: trackingTeams.name, managerUserId: trackingTeams.managerUserId, managerName: users.fullName, active: trackingTeams.active }).from(trackingTeams).leftJoin(users, eq(users.id, trackingTeams.managerUserId)).orderBy(asc(trackingTeams.name));
  const members = await db
    .select({ id: trackingTeamMembers.id, teamId: trackingTeamMembers.teamId, engineerId: trackingTeamMembers.engineerId, engineerName: engineers.engineerName, employeeId: engineers.erpnextEmployeeId, startAt: trackingTeamMembers.startAt, endAt: trackingTeamMembers.endAt })
    .from(trackingTeamMembers)
    .innerJoin(engineers, eq(engineers.id, trackingTeamMembers.engineerId))
    .orderBy(asc(engineers.engineerName));
  return teams.map((t) => ({ ...t, members: members.filter((m) => m.teamId === t.id && !m.endAt), history: members.filter((m) => m.teamId === t.id && m.endAt) }));
}

const teamSchema = z.object({ name: z.string().trim().min(2).max(100), managerUserId: z.number().int().positive().nullable(), active: z.boolean().default(true) });
export async function saveTeam(db: Db, id: number | null, raw: unknown, me: User) {
  const p = teamSchema.safeParse(raw ?? {});
  if (!p.success) throw invalid({ name: 'Enter a team name (2–100 characters).' });
  const i = p.data;
  if (i.managerUserId) {
    const [u] = await db.select({ id: users.id, active: users.isActive }).from(users).where(eq(users.id, i.managerUserId));
    if (!u?.active) throw invalid({ managerUserId: 'Choose an active user.' });
  }
  try {
    if (id) {
      const [t] = await db.update(trackingTeams).set({ name: i.name, managerUserId: i.managerUserId, active: i.active }).where(eq(trackingTeams.id, id)).returning();
      if (!t) throw notFound('Team');
      return t;
    }
    return (await db.insert(trackingTeams).values({ ...i, createdBy: me.id }).returning())[0]!;
  } catch (e) {
    if ((e as { code?: string }).code === '23505' || (e as { cause?: { code?: string } }).cause?.code === '23505') throw invalid({ name: 'A team with this name exists.' });
    throw e;
  }
}

/** Put an engineer in a team (ends their current membership elsewhere: the old manager keeps only past trips). */
export async function assignEngineer(db: Db, teamId: number, engineerId: number, me: User) {
  const [t] = await db.select().from(trackingTeams).where(eq(trackingTeams.id, teamId));
  if (!t) throw notFound('Team');
  const [e] = await db.select({ id: engineers.id }).from(engineers).where(and(eq(engineers.id, engineerId), isNull(engineers.deletedAt)));
  if (!e) throw invalid({ engineerId: 'Engineer not found.' });
  return db.transaction(async (tx) => {
    const [cur] = await tx.select().from(trackingTeamMembers).where(and(eq(trackingTeamMembers.engineerId, engineerId), isNull(trackingTeamMembers.endAt))).for('update');
    if (cur?.teamId === teamId) return cur;
    const now = new Date();
    if (cur) await tx.update(trackingTeamMembers).set({ endAt: now, endedBy: me.id }).where(eq(trackingTeamMembers.id, cur.id));
    return (await tx.insert(trackingTeamMembers).values({ teamId, engineerId, startAt: now, addedBy: me.id }).returning())[0]!;
  });
}
export async function removeEngineer(db: Db, teamId: number, engineerId: number, me: User) {
  const r = await db.update(trackingTeamMembers).set({ endAt: new Date(), endedBy: me.id }).where(and(eq(trackingTeamMembers.teamId, teamId), eq(trackingTeamMembers.engineerId, engineerId), isNull(trackingTeamMembers.endAt))).returning();
  if (!r.length) throw new HttpError(409, 'This engineer is not in the team.');
  return { ok: true };
}

/** Make teams from ERPNext "Reports To" (managers who have a HelpDesk Pro login linked to their employee). */
export async function teamsFromErpnext(db: Db, me: User) {
  const rows = await db.execute<{ manager_user: number; manager_name: string; engineer_id: number }>(sql`
    select m.user_id as manager_user, m.engineer_name as manager_name, e.id as engineer_id
    from engineers e join engineers m on m.erpnext_employee_id = e.reports_to and m.user_id is not null and m.deleted_at is null
    where e.deleted_at is null and e.reports_to is not null and e.reports_to <> ''`);
  let teams = 0;
  let members = 0;
  for (const r of rows.rows) {
    let [t] = await db.select().from(trackingTeams).where(and(eq(trackingTeams.managerUserId, r.manager_user), eq(trackingTeams.active, true))).limit(1);
    if (!t) {
      t = (await db.insert(trackingTeams).values({ name: `${r.manager_name}'s team`, managerUserId: r.manager_user, createdBy: me.id }).onConflictDoNothing().returning())[0];
      if (!t) continue;
      teams++;
    }
    const [cur] = await db.select().from(trackingTeamMembers).where(and(eq(trackingTeamMembers.engineerId, r.engineer_id), isNull(trackingTeamMembers.endAt)));
    if (!cur) {
      await assignEngineer(db, t.id, r.engineer_id, me);
      members++;
    }
  }
  return { teams, members, found: rows.rows.length };
}
