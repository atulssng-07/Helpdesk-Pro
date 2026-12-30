/**
 * ERPNext → HelpDesk Pro engineer assignment (switched off by default; read-only on ERPNext).
 *
 * For each Maintenance Visit carrying custom_fsm_work_order_id (written by the HelpDesk → ERPNext sync):
 *   Maintenance Visit purposes[0].service_person (Sales Person) → Sales Person.employee (ERPNext Employee ID)
 *   → HelpDesk engineer with that Employee ID → the engineer's login → Work Order "Assigned to".
 *  - Same person already assigned: nothing to do
 *  - Changed in ERPNext by someone else: "proposed" (applied automatically only when switched on;
 *    an Admin can apply or dismiss each one by hand)
 *  - Anything that does not map cleanly (no Sales Person, no Employee, no engineer, no login, closed
 *    Work Order): "review" for an Admin — never assigned to a guessed person
 *  - Visits last changed by the HelpDesk API user itself are ignored (no ping-pong)
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { engineers, erpAssignReviews, erpEmployeeSyncLog, ticketActivities, tickets, users } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { captureError } from '../errors/capture.js';
import { notifyTicketAgent } from '../tickets/tickets.service.js';
import { ErpnextClient, ErpnextError } from './client.js';
import { getEmpSettings, writeEmpSettings, type EmpDeps } from './employee-sync.js';

type Row = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v)).trim();
const CLOSED = ['Resolved', 'Closed', 'Cancelled'];

export type AssignSummary = { scanned: number; same: number; proposed: number; review: number; applied: number; skipped: number; failed: number; errors: string[] };

export async function scanAssignments(d: EmpDeps, mode: 'preview' | 'schedule', userId: number | null) {
  const s = await getEmpSettings(d.db);
  if (mode === 'schedule' && !s.assign.enabled) return null;
  const c = new ErpnextClient(d.erp, d.fetchFn, d.sleep);
  const sum: AssignSummary = { scanned: 0, same: 0, proposed: 0, review: 0, applied: 0, skipped: 0, failed: 0, errors: [] };
  let apiUser = '';
  try {
    apiUser = str((await c.getMethod('frappe.auth.get_logged_user')).message);
  } catch {
    /* compare skipped */
  }
  const since = s.assign.watermark ?? new Date(Date.now() - 30 * 864e5).toISOString().replace('T', ' ').slice(0, 19);
  const filters: unknown[] = [['custom_fsm_work_order_id', 'is', 'set'], ['docstatus', '<', 2]];
  if (mode === 'schedule' || s.assign.watermark) filters.push(['modified', '>', since]);
  else filters.push(['modified', '>=', since]);
  const people = new Map<string, Promise<string>>();
  const employeeOf = (sp: string) => {
    if (!people.has(sp))
      people.set(
        sp,
        c.getDoc('Sales Person', sp).then(
          (r) => str(r.employee),
          (e) => (e instanceof ErpnextError && /HTTP 404/.test(e.message) ? '' : Promise.reject(e)),
        ),
      );
    return people.get(sp)!;
  };
  let newest = s.assign.watermark;
  try {
    for await (const mv of c.list('Maintenance Visit', ['name', 'modified', 'modified_by', 'custom_fsm_work_order_id', 'docstatus'], filters, 'modified asc')) {
      sum.scanned++;
      const name = str(mv.name);
      const modified = str(mv.modified);
      if (modified && (!newest || modified > newest)) newest = modified;
      try {
        await one(d.db, c, { name, modified, modifiedBy: str(mv.modified_by), woId: str(mv.custom_fsm_work_order_id) }, { apiUser, employeeOf, apply: mode === 'schedule' && s.assign.enabled, userId }, sum);
      } catch (e) {
        sum.failed++;
        const msg = e instanceof Error ? e.message : String(e);
        sum.errors.push(`${name}: ${msg}`);
        await d.db.insert(erpEmployeeSyncLog).values({ runId: 'assign', mode: 'assignment', employeeId: '', employeeName: name, operation: 'assignment', direction: 'erp_to_hdp', status: 'failed', message: `${name}: ${msg}`.slice(0, 2000), byUser: userId });
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    captureError({ title: 'ERPNext assignment sync could not read Maintenance Visits', message: msg, category: 'Integration', source: mode === 'schedule' ? 'Background Job' : 'API', module: 'Engineers', operation: 'assignment-sync: run', userId });
    if (mode === 'schedule') return sum;
    if (/HTTP 40[13]/.test(msg)) throw new HttpError(502, 'ERPNext permission denied for Maintenance Visit / Sales Person. Give the HelpDesk Pro API user Read on both.');
    throw new HttpError(502, `ERPNext is not reachable: ${msg.slice(0, 200)}`);
  }
  const now = await getEmpSettings(d.db);
  await writeEmpSettings(d.db, { ...now, assign: { ...now.assign, lastRunAt: new Date().toISOString(), ...(mode === 'schedule' && newest ? { watermark: newest } : {}) } });
  return sum;
}

async function one(
  db: Db,
  c: ErpnextClient,
  mv: { name: string; modified: string; modifiedBy: string; woId: string },
  o: { apiUser: string; employeeOf: (sp: string) => Promise<string>; apply: boolean; userId: number | null },
  sum: AssignSummary,
) {
  if (!/^\d+$/.test(mv.woId)) {
    sum.skipped++; // a Zoho FSM ID, not a HelpDesk work order
    return;
  }
  const [t] = await db.select().from(tickets).where(and(eq(tickets.id, Number(mv.woId)), isNull(tickets.deletedAt))).limit(1);
  if (!t) {
    sum.skipped++;
    return;
  }
  if (o.apiUser && mv.modifiedBy && mv.modifiedBy.toLowerCase() === o.apiUser.toLowerCase()) {
    sum.same++; // our own write
    return;
  }
  const doc = (await c.getDoc('Maintenance Visit', mv.name)) as Row;
  const purposes = (doc.purposes as Row[] | undefined) ?? [];
  const sp = str(purposes[0]?.service_person);
  const base = { ticketId: t.id, mvName: mv.name, salesPerson: sp, erpModified: mv.modified, currentUserId: t.agentId };
  const upsert = async (v: Partial<typeof erpAssignReviews.$inferInsert> & { state: string; reason: string }) => {
    const [open] = await db.select({ id: erpAssignReviews.id }).from(erpAssignReviews).where(and(eq(erpAssignReviews.ticketId, t.id), inArray(erpAssignReviews.state, ['proposed', 'review'])));
    if (open) await db.update(erpAssignReviews).set({ ...base, ...v }).where(eq(erpAssignReviews.id, open.id));
    else await db.insert(erpAssignReviews).values({ ...base, ...v });
  };
  const review = async (reason: string, extra: Partial<typeof erpAssignReviews.$inferInsert> = {}) => {
    sum.review++;
    await upsert({ state: 'review', reason, ...extra });
  };
  if (!sp) return void sum.skipped++;
  const emp = await o.employeeOf(sp);
  if (!emp) return review(`Sales Person "${sp}" has no Employee linked in ERPNext.`);
  const [eng] = await db
    .select({ id: engineers.id, name: engineers.engineerName, userId: engineers.userId, status: engineers.status })
    .from(engineers)
    .where(and(sql`lower(${engineers.erpnextEmployeeId}) = lower(${emp})`, isNull(engineers.deletedAt)))
    .limit(1);
  if (!eng) return review(`Employee ${emp} (Sales Person "${sp}") is not an engineer in HelpDesk Pro.`, { erpEmployeeId: emp });
  if (!eng.userId) return review(`${eng.name} has no HelpDesk login linked, so the Work Order cannot be assigned to them.`, { erpEmployeeId: emp, engineerId: eng.id });
  if (eng.userId === t.agentId) {
    sum.same++;
    await db.update(erpAssignReviews).set({ state: 'dismissed', reason: 'Now matches HelpDesk Pro.', decidedAt: new Date() }).where(and(eq(erpAssignReviews.ticketId, t.id), inArray(erpAssignReviews.state, ['proposed', 'review'])));
    return;
  }
  if (eng.status !== 'Active') return review(`${eng.name} is ${eng.status} in HelpDesk Pro.`, { erpEmployeeId: emp, engineerId: eng.id, proposedUserId: eng.userId });
  if (CLOSED.includes(t.status)) return review(`Work Order ${t.ticketNo} is ${t.status}; assignment not changed.`, { erpEmployeeId: emp, engineerId: eng.id, proposedUserId: eng.userId });
  sum.proposed++;
  await upsert({ state: 'proposed', reason: `ERPNext has ${eng.name} on ${mv.name}.`, erpEmployeeId: emp, engineerId: eng.id, proposedUserId: eng.userId });
  if (o.apply) {
    const [r] = await db.select({ id: erpAssignReviews.id }).from(erpAssignReviews).where(and(eq(erpAssignReviews.ticketId, t.id), eq(erpAssignReviews.state, 'proposed')));
    if (r) {
      await applyReview(db, r.id, o.userId);
      sum.applied++;
    }
  }
}

/** Apply a proposed ERPNext assignment (Admin click, or automatically when switched on). */
export async function applyReview(db: Db, id: number, userId: number | null) {
  const [r] = await db.select().from(erpAssignReviews).where(eq(erpAssignReviews.id, id));
  if (!r) throw new HttpError(404, 'Not found.');
  if (r.state !== 'proposed' || !r.proposedUserId) throw new HttpError(409, 'Only a proposed assignment can be applied.');
  const [t] = await db.select().from(tickets).where(eq(tickets.id, r.ticketId));
  if (!t || CLOSED.includes(t.status)) throw new HttpError(409, 'The Work Order is closed.');
  const [u] = await db.select({ name: users.fullName, active: users.isActive }).from(users).where(eq(users.id, r.proposedUserId));
  if (!u?.active) throw new HttpError(409, 'The engineer’s login is not active.');
  const now = new Date();
  const updated = await db.transaction(async (tx) => {
    const [x] = await tx.update(tickets).set({ agentId: r.proposedUserId, assignedAt: now, updatedAt: now, updatedBy: userId ?? undefined }).where(eq(tickets.id, r.ticketId)).returning();
    await tx.insert(ticketActivities).values({ ticketId: r.ticketId, activityType: 'Assignment', message: `Assigned to ${u.name} from ERPNext (Maintenance Visit ${r.mvName}).`, userId });
    await tx.update(erpAssignReviews).set({ state: 'applied', decidedBy: userId, decidedAt: now }).where(eq(erpAssignReviews.id, id));
    return x!;
  });
  await notifyTicketAgent(db, updated, userId ?? 0).catch(() => undefined);
  return { ok: true };
}

export async function dismissReview(db: Db, id: number, userId: number) {
  const [r] = await db.select().from(erpAssignReviews).where(eq(erpAssignReviews.id, id));
  if (!r) throw new HttpError(404, 'Not found.');
  if (!['proposed', 'review'].includes(r.state)) throw new HttpError(409, 'Already decided.');
  await db.update(erpAssignReviews).set({ state: 'dismissed', decidedBy: userId, decidedAt: new Date() }).where(eq(erpAssignReviews.id, id));
  return { ok: true };
}

export async function listReviews(db: Db, state = 'open') {
  const cond = state === 'open' ? sql`r.state in ('proposed', 'review')` : sql`r.state = ${state}`;
  const rows = await db.execute(sql`select r.id, r.ticket_id as "ticketId", t.ticket_no as "ticketNo", t.subject, t.status as "ticketStatus", r.mv_name as "mvName", r.sales_person as "salesPerson",
      r.erp_employee_id as "erpEmployeeId", e.engineer_name as "engineerName", r.engineer_id as "engineerId", pu.full_name as "proposedName", cu.full_name as "currentName",
      r.state, r.reason, r.created_at as "createdAt", r.decided_at as "decidedAt"
    from erp_assign_reviews r join tickets t on t.id = r.ticket_id left join engineers e on e.id = r.engineer_id
      left join users pu on pu.id = r.proposed_user_id left join users cu on cu.id = t.agent_id
    where ${cond} order by r.created_at desc limit 200`);
  return rows.rows;
}
