/**
 * Error Logs: who may see what (enforced here, not only on screen), list + dashboard,
 * details with timeline, the workflow New → Acknowledged → Investigating → Resolved / Ignored,
 * assignment, notes, escalation, safe retry, Admin deletion of closed logs, retention.
 *
 *  Admin     – everything, technical details, settings, retry, delete closed logs
 *  Director  – Critical and High errors of every module (no technical details); dashboard over all
 *  Manager   – errors of modules they can open in Role Permissions; assign, status, notes
 *  Others    – errors they ran into themselves, in modules they can open; plain message only
 */
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { ERROR_CATEGORIES, ERROR_SEVERITIES, ERROR_SOURCES, ERROR_STATUSES, appSettings, errorLogDeletions, errorLogEvents, errorLogs, users } from '../db/schema.js';
import { can, type Access, type Doctype } from '../auth/permissions.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { notify } from '../notifications/notifications.service.js';
import { ERROR_DEFAULTS, MODULE_DOCTYPE, atLeast, captureError, clearErrorSettingsCache, getErrorSettings, type ErrorSettings, type RetrySpec } from './capture.js';

export type Viewer = { userId: number; access: Access };
export type Scope = 'admin' | 'director' | 'manager' | 'user';

export function capabilities(v: Viewer) {
  const r = v.access.roles;
  const scope: Scope = v.access.isAdmin ? 'admin' : r.includes('Director') ? 'director' : r.includes('Manager') ? 'manager' : 'user';
  const manager = r.includes('Manager');
  return {
    scope,
    roles: r,
    technical: scope === 'admin',
    manage: scope === 'admin' || manager, // status, assign, notes, severity
    escalate: scope === 'admin' || manager || r.includes('Director'),
    retry: scope === 'admin',
    remove: scope === 'admin',
    settings: scope === 'admin',
    seeUsers: scope !== 'user',
  };
}

const readableModules = (a: Access) => Object.entries(MODULE_DOCTYPE).filter(([, d]) => can(a, d as Doctype, 'read')).map(([m]) => m);

/** SQL condition for the logs this viewer may see (alias l = error_logs). */
function scopeSql(v: Viewer): SQL {
  if (v.access.isAdmin) return sql`true`;
  const r = v.access.roles;
  const mods = readableModules(v.access);
  const own = sql`exists (select 1 from error_occurrences o where o.log_id = l.id and o.user_id = ${v.userId})`;
  const inMods = mods.length ? sql`l.module in (${sql.join(mods.map((m) => sql`${m}`), sql`, `)})` : sql`false`;
  const parts: SQL[] = [sql`(${own} and (${inMods} or l.module not in (select unnest(${sql.raw(`array[${Object.keys(MODULE_DOCTYPE).map((m) => `'${m.replace(/'/g, "''")}'`).join(',')}]::text[]`)}))))`];
  if (r.includes('Director')) parts.push(sql`l.severity in ('Critical', 'High') and l.category not in ('User input', 'Validation')`);
  if (r.includes('Manager')) parts.push(inMods);
  return sql`(${sql.join(parts, sql` or `)})`;
}

async function loadVisible(db: Db, v: Viewer, id: number) {
  const rows = await db.execute<Record<string, unknown>>(sql`select l.* from error_logs l where l.id = ${id} and ${scopeSql(v)}`);
  const row = rows.rows[0];
  if (!row) throw notFound('Error Log');
  return row;
}

// ---- List + dashboard --------------------------------------------------------------------------

const listSchema = z.object({
  q: z.string().max(120).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  module: z.string().max(60).optional(),
  user: z.coerce.number().int().positive().optional().or(z.literal('').transform(() => undefined)),
  role: z.string().max(60).optional(),
  severity: z.enum(ERROR_SEVERITIES).optional().or(z.literal('').transform(() => undefined)),
  category: z.enum(ERROR_CATEGORIES).optional().or(z.literal('').transform(() => undefined)),
  source: z.enum(ERROR_SOURCES).optional().or(z.literal('').transform(() => undefined)),
  status: z.string().max(40).optional(), // a status, or 'open' / 'closed'
  assigned: z.string().max(20).optional(), // user id, 'me' or 'none'
  page: z.coerce.number().int().min(1).max(100000).default(1),
  sort: z.enum(['last', 'first', 'count', 'severity']).default('last'),
});
export type ListQuery = z.infer<typeof listSchema>;

function filtersSql(v: Viewer, q: ListQuery, opts: { skipStatus?: boolean } = {}): SQL {
  const c: SQL[] = [scopeSql(v)];
  const caps = capabilities(v);
  if (q.q) {
    const p = `%${q.q.trim()}%`;
    const asId = /^err-?(\d+)$/i.exec(q.q.trim());
    c.push(sql`(l.code ilike ${p} or l.title ilike ${p} or l.module ilike ${p} or l.record_id ilike ${p} or l.trace_id ilike ${p} or l.field_name ilike ${p}
      ${asId ? sql`or l.id = ${Number(asId[1])}` : sql``}
      ${caps.seeUsers ? sql`or exists (select 1 from error_occurrences o join users u on u.id = o.user_id where o.log_id = l.id and (u.full_name ilike ${p} or u.username ilike ${p}))` : sql``})`);
  }
  if (q.from) c.push(sql`l.last_at >= ${q.from}::date`);
  if (q.to) c.push(sql`l.first_at < (${q.to}::date + 1)`);
  if (q.module) c.push(sql`l.module = ${q.module}`);
  if (q.user && caps.seeUsers) c.push(sql`exists (select 1 from error_occurrences o where o.log_id = l.id and o.user_id = ${q.user})`);
  if (q.role && caps.seeUsers) c.push(sql`exists (select 1 from error_occurrences o where o.log_id = l.id and o.role ilike ${`%${q.role}%`})`);
  if (q.severity) c.push(sql`l.severity = ${q.severity}`);
  if (q.category) c.push(sql`l.category = ${q.category}`);
  if (q.source) c.push(sql`l.source = ${q.source}`);
  if (!opts.skipStatus && q.status) {
    if (q.status === 'open') c.push(sql`l.status in ('New', 'Acknowledged', 'Investigating')`);
    else if (q.status === 'closed') c.push(sql`l.status in ('Resolved', 'Ignored')`);
    else if ((ERROR_STATUSES as readonly string[]).includes(q.status)) c.push(sql`l.status = ${q.status}`);
  }
  if (q.assigned === 'me') c.push(sql`l.assigned_to = ${v.userId}`);
  else if (q.assigned === 'none') c.push(sql`l.assigned_to is null`);
  else if (q.assigned && /^\d+$/.test(q.assigned)) c.push(sql`l.assigned_to = ${Number(q.assigned)}`);
  return sql.join(c, sql` and `);
}

const SEV_ORDER = sql`case l.severity when 'Critical' then 4 when 'High' then 3 when 'Medium' then 2 else 1 end`;

export async function listErrors(db: Db, v: Viewer, raw: unknown) {
  const p = listSchema.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid filter.');
  const q = p.data;
  const where = filtersSql(v, q);
  const order = q.sort === 'first' ? sql`l.first_at desc` : q.sort === 'count' ? sql`l.occurrences desc, l.last_at desc` : q.sort === 'severity' ? sql`${SEV_ORDER} desc, l.last_at desc` : sql`l.last_at desc`;
  const size = 25;
  const [rows, total] = await Promise.all([
    db.execute(sql`select l.id, l.code, l.title, l.category, l.module, l.page, l.field_name as "fieldName", l.record_id as "recordId", l.severity, l.source, l.status,
        l.occurrences, l.first_at as "firstAt", l.last_at as "lastAt", l.assigned_to as "assignedTo", a.full_name as "assignedName",
        ${capabilities(v).seeUsers ? sql`u.full_name` : sql`null`} as "userName", ${capabilities(v).seeUsers ? sql`l.role` : sql`''`} as role, (l.retry is not null) as "canRetry"
      from error_logs l left join users a on a.id = l.assigned_to left join users u on u.id = l.user_id
      where ${where} order by ${order} limit ${size} offset ${(q.page - 1) * size}`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from error_logs l where ${where}`),
  ]);
  const n = Number(total.rows[0]?.n ?? 0);
  return { items: rows.rows, page: q.page, pageSize: size, total: n, pages: Math.max(1, Math.ceil(n / size)), capabilities: capabilities(v) };
}

export async function errorSummary(db: Db, v: Viewer, raw: unknown, tz: string) {
  const p = listSchema.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid filter.');
  const where = filtersSql(v, p.data, { skipStatus: false });
  const one = async <T>(q: SQL) => (await db.execute<T & Record<string, unknown>>(q)).rows;
  const [k] = await one<Record<string, number>>(sql`select
      count(*)::int as total,
      count(*) filter (where l.status in ('New', 'Acknowledged', 'Investigating'))::int as open,
      count(*) filter (where l.severity = 'Critical' and l.status in ('New', 'Acknowledged', 'Investigating'))::int as critical,
      count(*) filter (where l.severity = 'High' and l.status in ('New', 'Acknowledged', 'Investigating'))::int as high,
      count(*) filter (where (l.last_at at time zone ${tz})::date = (now() at time zone ${tz})::date)::int as today,
      count(*) filter (where l.last_at >= now() - interval '7 days')::int as week,
      count(*) filter (where l.status = 'Resolved')::int as resolved,
      count(*) filter (where l.category = 'Integration' and l.status in ('New', 'Acknowledged', 'Investigating'))::int as integrations,
      coalesce(sum(l.occurrences), 0)::int as occurrences
    from error_logs l where ${where}`);
  const group = (col: SQL, extra: SQL = sql`true`, limit = 12) =>
    one<{ k: string; n: number; open: number }>(sql`select ${col} as k, count(*)::int as n, count(*) filter (where l.status in ('New', 'Acknowledged', 'Investigating'))::int as open
      from error_logs l where ${where} and ${extra} group by 1 order by 2 desc limit ${limit}`);
  const caps = capabilities(v);
  const [byModule, bySeverity, byCategory, bySource, byStatus, fields, integrations, byDate, byUser] = await Promise.all([
    group(sql`l.module`),
    group(sql`l.severity`),
    group(sql`l.category`),
    group(sql`l.source`),
    group(sql`l.status`),
    one<{ k: string; n: number }>(sql`select l.field_name || ' (' || l.module || ')' as k, sum(l.occurrences)::int as n from error_logs l where ${where} and l.field_name <> '' group by 1 order by 2 desc limit 10`),
    one<{ k: string; n: number }>(sql`select coalesce(nullif(l.operation, ''), l.title) as k, sum(l.occurrences)::int as n from error_logs l where ${where} and l.category in ('Integration', 'API') group by 1 order by 2 desc limit 10`),
    one<{ k: string; n: number }>(sql`select to_char((o.at at time zone ${tz})::date, 'YYYY-MM-DD') as k, count(*)::int as n
      from error_occurrences o join error_logs l on l.id = o.log_id where ${where} and o.at >= now() - interval '30 days' group by 1 order by 1`),
    caps.seeUsers
      ? one<{ k: string; n: number }>(sql`select coalesce(u.full_name, 'System / background') as k, count(*)::int as n
          from error_occurrences o join error_logs l on l.id = o.log_id left join users u on u.id = o.user_id where ${where} and o.at >= now() - interval '30 days' group by 1 order by 2 desc limit 10`)
      : Promise.resolve([]),
  ]);
  return { kpis: k, byModule, bySeverity, byCategory, bySource, byStatus, fields, integrations, byDate, byUser, capabilities: caps };
}

/** Filter choices (modules, users, assignees) for the screen. */
export async function errorFacets(db: Db, v: Viewer) {
  const where = scopeSql(v);
  const mods = await db.execute<{ m: string }>(sql`select distinct l.module as m from error_logs l where ${where} order by 1`);
  const caps = capabilities(v);
  const people = caps.seeUsers
    ? (await db.execute<{ id: number; name: string }>(sql`select distinct u.id, u.full_name as name from error_occurrences o join error_logs l on l.id = o.log_id join users u on u.id = o.user_id where ${where} order by 2 limit 200`)).rows
    : [];
  const assignees = caps.manage ? await db.select({ id: users.id, name: users.fullName }).from(users).where(eq(users.isActive, true)).orderBy(users.fullName) : [];
  return { modules: mods.rows.map((r) => r.m), users: people, assignees, categories: ERROR_CATEGORIES, severities: ERROR_SEVERITIES, sources: ERROR_SOURCES, statuses: ERROR_STATUSES, capabilities: caps };
}

// ---- Details -------------------------------------------------------------------------------------

export async function errorDetail(db: Db, v: Viewer, id: number) {
  const row = await loadVisible(db, v, id);
  const caps = capabilities(v);
  // Viewed: once per user per 10 minutes on the timeline
  const [recent] = (await db.execute(sql`select 1 from error_log_events where log_id = ${id} and user_id = ${v.userId} and action = 'viewed' and at > now() - interval '10 minutes' limit 1`)).rows;
  if (!recent) await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'viewed', detail: '' });
  const occ = await db.execute(sql`select o.id, o.at, o.page, o.record_id as "recordId", o.trace_id as "traceId", ${caps.seeUsers ? sql`u.full_name` : sql`null`} as "userName", ${caps.seeUsers ? sql`o.role` : sql`''`} as role
    from error_occurrences o left join users u on u.id = o.user_id where o.log_id = ${id} ${caps.seeUsers ? sql`` : sql`and o.user_id = ${v.userId}`} order by o.at desc limit 50`);
  const events = await db.execute(sql`select e.id, e.at, e.action, e.detail, u.full_name as "userName" from error_log_events e left join users u on u.id = e.user_id where e.log_id = ${id} order by e.at asc, e.id asc`);
  const pick = (k: string) => row[k];
  const retry = pick('retry') ? (JSON.parse(String(pick('retry'))) as RetrySpec) : null;
  const ids = [pick('assigned_to'), pick('resolved_by'), pick('user_id')].filter(Boolean) as number[];
  const names = ids.length ? await db.select({ id: users.id, name: users.fullName }).from(users).where(inArray(users.id, ids)) : [];
  const nameOf = (x: unknown) => names.find((n) => n.id === Number(x))?.name ?? null;
  return {
    id: Number(pick('id')),
    code: pick('code'),
    title: pick('title'),
    message: pick('message'),
    category: pick('category'),
    module: pick('module'),
    page: pick('page'),
    fieldName: pick('field_name'),
    recordId: pick('record_id'),
    severity: pick('severity'),
    source: pick('source'),
    status: pick('status'),
    operation: caps.technical || caps.scope === 'manager' ? pick('operation') : '',
    httpStatus: pick('http_status'),
    userName: caps.seeUsers ? nameOf(pick('user_id')) : null,
    role: caps.seeUsers ? pick('role') : '',
    assignedTo: pick('assigned_to'),
    assignedName: nameOf(pick('assigned_to')),
    resolutionNotes: pick('resolution_notes'),
    resolvedBy: nameOf(pick('resolved_by')),
    resolvedAt: pick('resolved_at'),
    occurrences: pick('occurrences'),
    firstAt: pick('first_at'),
    lastAt: pick('last_at'),
    traceId: pick('trace_id'),
    technical: caps.technical ? pick('technical') : '',
    retry: caps.retry && retry ? describeRetry(retry) : null,
    escalatedAt: pick('escalated_at'),
    occurrenceList: occ.rows,
    timeline: events.rows,
    help: helpFor(String(pick('category')), String(pick('module')), String(pick('field_name'))),
    capabilities: caps,
  };
}

const describeRetry = (r: RetrySpec) =>
  r.kind === 'wo-sync' ? { kind: r.kind, label: 'Retry the Work Order → ERPNext sync' } : r.kind === 'dn-import' ? { kind: r.kind, label: `Re-import Delivery Note ${r.deliveryNote}` } : { kind: r.kind, label: 'Re-run the ERPNext synchronization' };

/** Recommended corrective action shown with the error. */
export function helpFor(category: string, module: string, field: string): string {
  if (category === 'User input') return field ? `Correct “${field}” on the ${module} form and save again.` : `Correct the highlighted fields on the ${module} form and save again.`;
  if (category === 'Validation') return 'The record changed or the step is not allowed in its current state. Reload the page and check the record.';
  if (category === 'Permission') return 'Ask an Admin to allow this in Settings → Role Permissions, or sign in again if the session expired.';
  if (category === 'Integration' && /ERPNext|Assets/.test(module)) return 'Check that ERPNext is online and the API user has the needed permissions. Retry when it is reachable.';
  if (category === 'Integration') return 'Check the external service (Microsoft 365, Lystloc…) and its settings, then retry.';
  if (category === 'Database') return 'Check the database server and free disk space. Contact the administrator if it continues.';
  return 'Note what you were doing and share the Error ID with the administrator.';
}

// ---- Workflow ------------------------------------------------------------------------------------

const NEXT: Record<string, string[]> = {
  New: ['Acknowledged', 'Investigating', 'Resolved', 'Ignored'],
  Acknowledged: ['Investigating', 'Resolved', 'Ignored'],
  Investigating: ['Resolved', 'Ignored', 'Acknowledged'],
  Resolved: ['New'], // reopen
  Ignored: ['New'], // reopen
};
const statusSchema = z.object({ status: z.enum(ERROR_STATUSES), note: z.string().max(4000).default('') });

function mustManage(v: Viewer) {
  if (!capabilities(v).manage) throw new HttpError(403, 'Only an Admin or a Manager can change error logs.');
}

export async function setStatus(db: Db, v: Viewer, id: number, raw: unknown) {
  mustManage(v);
  const row = await loadVisible(db, v, id);
  const p = statusSchema.safeParse(raw);
  if (!p.success) throw invalid({ status: 'Choose a status.' });
  const { status } = p.data;
  const note = p.data.note.trim();
  const cur = String(row.status);
  if (cur === status) return errorDetail(db, v, id);
  if (!NEXT[cur]?.includes(status)) throw invalid({ status: `${cur} → ${status} is not allowed.` });
  if (status === 'Ignored' && !note) throw invalid({ note: 'Give the reason for ignoring this error.' });
  if (status === 'Resolved' && row.severity === 'Critical' && !note) throw invalid({ note: 'Resolution notes are required to resolve a Critical error.' });
  if (status === 'New' && !capabilities(v).remove) throw new HttpError(403, 'Only an Admin can reopen an error.');
  try {
    await db
      .update(errorLogs)
      .set({
        status,
        ...(status === 'Resolved' || status === 'Ignored' ? { resolvedBy: v.userId, resolvedAt: new Date(), resolutionNotes: note || String(row.resolution_notes ?? '') } : {}),
        ...(status === 'New' ? { resolvedBy: null, resolvedAt: null } : {}),
      })
      .where(eq(errorLogs.id, id));
  } catch (e) {
    if ((e as { cause?: { constraint?: string } }).cause?.constraint === 'error_logs_open_fp') throw new HttpError(409, 'The same error is already open as another entry; it cannot be reopened.');
    throw e;
  }
  await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: status === 'New' ? 'reopened' : 'status', detail: `${cur} → ${status}${note ? `: ${note}` : ''}` });
  return errorDetail(db, v, id);
}

export async function assignError(db: Db, v: Viewer, id: number, raw: unknown) {
  mustManage(v);
  await loadVisible(db, v, id);
  const userId = raw && typeof raw === 'object' && 'userId' in raw && (raw as { userId: unknown }).userId !== null ? Number((raw as { userId: unknown }).userId) : null;
  let name = 'nobody';
  if (userId !== null) {
    const [u] = await db.select({ id: users.id, name: users.fullName, active: users.isActive }).from(users).where(eq(users.id, userId));
    if (!u || !u.active) throw invalid({ userId: 'Choose an active user.' });
    name = u.name;
  }
  await db.update(errorLogs).set({ assignedTo: userId }).where(eq(errorLogs.id, id));
  await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'assigned', detail: `Assigned to ${name}` });
  if (userId) {
    const [l] = await db.select({ code: errorLogs.code, title: errorLogs.title, severity: errorLogs.severity }).from(errorLogs).where(eq(errorLogs.id, id));
    await notify(db, [userId], { kind: 'error', title: `Error assigned to you (${l?.severity})`, body: `${l?.code} ${l?.title}`, link: `/system/error-logs?open=${id}`, refModule: 'Error Log', refId: id }, v.userId);
  }
  return errorDetail(db, v, id);
}

export async function setSeverity(db: Db, v: Viewer, id: number, raw: unknown) {
  mustManage(v);
  const row = await loadVisible(db, v, id);
  const s = z.object({ severity: z.enum(ERROR_SEVERITIES) }).safeParse(raw);
  if (!s.success) throw invalid({ severity: 'Choose a severity.' });
  if (s.data.severity === row.severity) return errorDetail(db, v, id);
  await db.update(errorLogs).set({ severity: s.data.severity }).where(eq(errorLogs.id, id));
  await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'severity', detail: `${row.severity} → ${s.data.severity}` });
  return errorDetail(db, v, id);
}

export async function addNote(db: Db, v: Viewer, id: number, raw: unknown) {
  mustManage(v);
  await loadVisible(db, v, id);
  const note = String((raw as { note?: unknown })?.note ?? '').trim();
  if (!note) throw invalid({ note: 'Write a note.' });
  if (note.length > 4000) throw invalid({ note: 'At most 4000 characters.' });
  await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'note', detail: note });
  return errorDetail(db, v, id);
}

/** Escalate: raise to Critical and tell the Admins. */
export async function escalateError(db: Db, v: Viewer, id: number, raw: unknown) {
  if (!capabilities(v).escalate) throw new HttpError(403, 'Not permitted to escalate errors.');
  const row = await loadVisible(db, v, id);
  const reason = String((raw as { reason?: unknown })?.reason ?? '').trim().slice(0, 1000);
  await db.update(errorLogs).set({ severity: 'Critical', escalatedAt: new Date() }).where(eq(errorLogs.id, id));
  await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'escalated', detail: `${row.severity} → Critical${reason ? `: ${reason}` : ''}` });
  const admins = await db.execute<{ id: number }>(sql`select distinct u.id from users u join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id where r.name = 'Admin' and u.is_active`);
  await notify(db, admins.rows.map((r) => Number(r.id)), { kind: 'error', title: `Escalated error · ${row.module}`, body: `${row.code} ${row.title}`, link: `/system/error-logs?open=${id}`, refModule: 'Error Log', refId: id }, v.userId);
  return errorDetail(db, v, id);
}

export type RetryRunner = (spec: RetrySpec, userId: number) => Promise<string>;

/** Retry a supported, safe operation (never a create/update from a form). */
export async function retryError(db: Db, v: Viewer, id: number, run: RetryRunner) {
  if (!capabilities(v).retry) throw new HttpError(403, 'Only an Admin can retry operations.');
  const s = await getErrorSettings(db);
  if (!s.retryEnabled) throw new HttpError(409, 'Retry is switched off in Settings → Error Management.');
  const row = await loadVisible(db, v, id);
  if (!row.retry) throw new HttpError(409, 'This error has no safe retry.');
  const spec = JSON.parse(String(row.retry)) as RetrySpec;
  let ok = true;
  let result: string;
  try {
    result = await run(spec, v.userId);
  } catch (e) {
    ok = false;
    result = e instanceof Error ? e.message : String(e);
  }
  await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'retry', detail: `${ok ? 'Succeeded' : 'Failed'}: ${result}`.slice(0, 2000) });
  if (ok && ['New', 'Acknowledged'].includes(String(row.status))) {
    await db.update(errorLogs).set({ status: 'Investigating' }).where(eq(errorLogs.id, id));
    await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'status', detail: `${row.status} → Investigating (after retry)` });
  }
  return { ok, result, detail: await errorDetail(db, v, id) };
}

/** Admin: delete a resolved / ignored log (open errors are never deleted). Kept in the deletion record. */
export async function deleteError(db: Db, v: Viewer, id: number, raw: unknown) {
  if (!capabilities(v).remove) throw new HttpError(403, 'Only an Admin can delete error logs.');
  const row = await loadVisible(db, v, id);
  if (!['Resolved', 'Ignored'].includes(String(row.status))) throw new HttpError(409, 'Only resolved or ignored errors can be deleted.');
  const reason = String((raw as { reason?: unknown })?.reason ?? '').trim().slice(0, 1000);
  await db.transaction(async (tx) => {
    await tx.insert(errorLogDeletions).values({ code: String(row.code), title: String(row.title), status: String(row.status), byUser: v.userId, reason });
    await tx.delete(errorLogs).where(eq(errorLogs.id, id));
  });
}

/** Retention (daily): resolved / ignored logs older than the setting. Open errors stay. */
export async function purgeErrorLogs(db: Db) {
  const s = await getErrorSettings(db);
  const days = Math.max(1, s.retentionDays);
  const old = await db.execute<{ code: string; title: string; status: string }>(sql`delete from error_logs where status in ('Resolved', 'Ignored') and coalesce(resolved_at, last_at) < now() - make_interval(days => ${days}) returning code, title, status`);
  if (old.rows.length) await db.insert(errorLogDeletions).values(old.rows.map((r) => ({ code: r.code, title: r.title, status: r.status, byUser: null, reason: `Retention: closed more than ${days} days ago` })));
  // Occurrences of long-open errors: keep the last 90 days
  await db.execute(sql`delete from error_occurrences where at < now() - interval '90 days'`);
  return old.rows.length;
}

// ---- Pop-ups and screen-side errors ----------------------------------------------------------------

/** Open errors for this user's pop-ups / bell (at or above the pop-up severity), newest first. */
export async function errorAlerts(db: Db, v: Viewer) {
  const s = await getErrorSettings(db);
  const sevs = ERROR_SEVERITIES.filter((x) => atLeast(x, s.popupMin));
  const rows = await db.execute(sql`select l.id, l.code, l.title, l.module, l.severity, l.category, l.status, l.occurrences, l.last_at as "lastAt", l.operation, (l.retry is not null) as "canRetry"
    from error_logs l where ${scopeSql(v)} and l.status in ('New', 'Acknowledged', 'Investigating') and l.category not in ('User input', 'Validation')
      and l.severity in (${sql.join(sevs.map((x) => sql`${x}`), sql`, `)}) and l.last_at > now() - interval '3 days'
    order by ${SEV_ORDER} desc, l.last_at desc limit 10`);
  const [c] = (await db.execute<{ open: number; critical: number }>(sql`select count(*)::int as open, count(*) filter (where l.severity = 'Critical')::int as critical
    from error_logs l where ${scopeSql(v)} and l.status in ('New', 'Acknowledged', 'Investigating') and l.category not in ('User input', 'Validation')`)).rows;
  return { items: rows.rows, open: Number(c?.open ?? 0), critical: Number(c?.critical ?? 0), popupMin: s.popupMin, capabilities: capabilities(v) };
}

/** Acknowledge from a pop-up (any user who can see it): New → Acknowledged; never deletes. */
export async function acknowledgeError(db: Db, v: Viewer, id: number) {
  const row = await loadVisible(db, v, id);
  if (row.status === 'New' && capabilities(v).manage) {
    await db.update(errorLogs).set({ status: 'Acknowledged' }).where(eq(errorLogs.id, id));
    await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'status', detail: 'New → Acknowledged (from the pop-up)' });
  } else await db.insert(errorLogEvents).values({ logId: id, userId: v.userId, action: 'viewed', detail: 'Pop-up closed' });
  return { ok: true };
}

const clientSchema = z.object({
  kind: z.enum(['exception', 'render', 'network', 'chunk']),
  message: z.string().max(2000),
  stack: z.string().max(6000).optional(),
  page: z.string().max(300).optional(),
  component: z.string().max(200).optional(),
});
const clientRate = new Map<number, { at: number; n: number }>();

/** Errors from the web app (JavaScript exceptions, crashed screens, server unreachable). Rate-limited per user. */
export function clientError(v: { userId: number; roles: string[] }, raw: unknown) {
  const p = clientSchema.safeParse(raw);
  if (!p.success) throw new HttpError(400, 'Invalid error report.');
  const r = clientRate.get(v.userId);
  const now = Date.now();
  if (r && now - r.at < 60_000 && r.n >= 20) return { traceId: null };
  clientRate.set(v.userId, r && now - r.at < 60_000 ? { at: r.at, n: r.n + 1 } : { at: now, n: 1 });
  const e = p.data;
  const page = (e.page ?? '').split('?')[0]!;
  const module = moduleOfPage(page);
  const traceId = captureError({
    title: e.kind === 'network' ? 'Server not reachable from the browser' : e.kind === 'chunk' ? 'App update: page files could not be loaded' : e.kind === 'render' ? `Screen failed to display: ${e.message}` : `Script error: ${e.message}`,
    message: e.message,
    category: e.kind === 'network' ? 'API' : 'System',
    severity: e.kind === 'render' ? 'High' : e.kind === 'chunk' ? 'Low' : 'Medium',
    source: 'Frontend',
    module,
    page,
    userId: v.userId,
    role: v.roles.join(', '),
    operation: e.component ? `screen: ${e.component}` : `page: ${page.replace(/\/\d+(?=\/|$)/g, '/:id')}`,
    technical: e.stack ?? '',
  });
  return { traceId };
}

const PAGE_MODULES: [RegExp, string][] = [
  [/^\/customers\/\d+\/assets/, 'Assets'], [/^\/customers\/\d+\/contacts/, 'Customer Contacts'], [/^\/customers\/\d+\/sites/, 'Sites'], [/^\/customers\/\d+\/dashboard/, 'Customer 360'],
  [/^\/customers/, 'Customers'], [/^\/assets/, 'Assets'], [/^\/tickets/, 'Work Orders'], [/^\/service-reports/, 'Service Reports'], [/^\/engineers/, 'Engineers'],
  [/^\/(calls|call-planner|planner)/, 'Call Planner'], [/^\/projects/, 'Projects'], [/^\/feedback/, 'Customer Feedback'], [/^\/serials/, 'Serial Numbers'],
  [/^\/settings\/(users|roles|role)/, 'User Management'], [/^\/settings\/(erp|sync)/, 'ERPNext Synchronization'], [/^\/settings/, 'Settings'], [/^\/system/, 'Error Logs'],
  [/^\/(performance|attendance|travel|reports)/, 'Reports'], [/^\/(runo|call-management)/, 'Call Management'], [/^\/(live|map)/, 'Live Location'], [/^\/?$/, 'Dashboard'],
];
const moduleOfPage = (p: string) => PAGE_MODULES.find(([re]) => re.test(p))?.[1] ?? 'System';

// ---- Settings ------------------------------------------------------------------------------------

const roleList = z.array(z.string().max(60)).max(20);
const settingsSchema = z.object({
  enabled: z.boolean(),
  logUserInput: z.boolean(),
  modulesOff: z.array(z.string().max(60)).max(60),
  severity: z.record(z.enum(ERROR_CATEGORIES), z.enum(ERROR_SEVERITIES)),
  notify: z.object({ Critical: roleList, High: roleList, integration: roleList, moduleManagers: z.boolean() }),
  escalateAfter: z.number().int().min(0).max(10000),
  notifyEveryMinutes: z.number().int().min(5).max(7 * 24 * 60),
  retentionDays: z.number().int().min(1).max(3650),
  technical: z.enum(['full', 'basic']),
  retryEnabled: z.boolean(),
  popupMin: z.enum(ERROR_SEVERITIES),
});

export async function readErrorSettings(db: Db, v: Viewer) {
  if (!capabilities(v).settings) throw new HttpError(403, 'Only an Admin can change Error Management settings.');
  const roleNames = (await db.execute<{ name: string }>(sql`select name from roles order by name`)).rows.map((r) => r.name);
  return { settings: await getErrorSettings(db), defaults: ERROR_DEFAULTS, roles: roleNames, modules: [...new Set(['Dashboard', ...Object.keys(MODULE_DOCTYPE), 'User Management', 'Role Permissions', 'Reports', 'Import / Export', 'Notifications', 'Settings', 'Call Management', 'Login', 'System'])].sort() };
}

export async function saveErrorSettings(db: Db, v: Viewer, raw: unknown) {
  if (!capabilities(v).settings) throw new HttpError(403, 'Only an Admin can change Error Management settings.');
  const cur = await getErrorSettings(db);
  const p = settingsSchema.partial().safeParse(raw);
  if (!p.success) throw new HttpError(422, `Invalid setting: ${p.error.issues[0]?.path.join('.')} ${p.error.issues[0]?.message}`);
  const next: ErrorSettings = { ...cur, ...(p.data as Partial<ErrorSettings>), notify: { ...cur.notify, ...(p.data.notify ?? {}) } };
  const value = JSON.stringify(next);
  await db.insert(appSettings).values({ key: 'error_mgmt', value }).onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
  clearErrorSettingsCache();
  // Switching monitoring off is itself recorded
  if (cur.enabled !== next.enabled) captureError({ title: `Error monitoring switched ${next.enabled ? 'on' : 'off'}`, category: 'System', severity: 'Medium', source: 'Backend', module: 'Error Logs', userId: v.userId, role: v.access.roles.join(', ') });
  return next;
}

export async function deletionHistory(db: Db, v: Viewer) {
  if (!capabilities(v).remove) throw new HttpError(403, 'Admin only.');
  return (await db.execute(sql`select d.id, d.code, d.title, d.status, d.reason, d.at, u.full_name as "byName" from error_log_deletions d left join users u on u.id = d.by_user order by d.at desc limit 100`)).rows;
}


