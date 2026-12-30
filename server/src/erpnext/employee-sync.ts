/**
 * ERPNext Employee → HelpDesk Pro Engineer sync (ERPNext is the master for employee details).
 *
 *  - Eligible = Employee.status "Active" and Employee.designation in the chosen list
 *    (default: Engineer, Network Engineer, Field Engineer)
 *  - One engineer per ERPNext Employee ID (any letter case): existing engineers are updated, never duplicated
 *  - ERPNext-owned on the engineer: name, designation, department, company, email, employment status,
 *    date of joining, branch, reports to, ERPNext user ID, image. HelpDesk-owned: zone, skills, can lead,
 *    max jobs, Lystloc ID, base location, mobile once filled in here
 *  - Missing mobile / no zone for the branch: synced anyway (zone = branch mapping, else the default zone),
 *    flagged "needs details" for the team to fill in
 *  - No longer eligible (left / disabled / other designation): status "Left" — Work Orders and history stay.
 *    Becomes eligible again: Active again (only if the sync had made it Left)
 *  - Engineers entered by hand are never deactivated by the sync; they are reported instead
 *  - Logins: never created. Linked only when an active HelpDesk user has the ERPNext User ID as e-mail
 *    and is not linked to another engineer
 *  - Read-only on ERPNext
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { ErpnextSettings } from '../config.js';
import { appSettings, engineers, erpEmployeeSyncLog, users, zones, type Engineer } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { isValidMobile, normalizePhone } from '../lib/phone.js';
import { captureError } from '../errors/capture.js';
import { ErpnextClient, ErpnextError, type FetchFn } from './client.js';

type Row = Record<string, unknown>;
export type EmpDeps = { db: Db; erp: ErpnextSettings; fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> };

export type EmpSettings = {
  designations: string[];
  enabled: boolean; // scheduled reconciliation (every 30 minutes)
  defaultZoneId: number | null;
  branchZones: Record<string, number>; // ERPNext Branch → zone
  initialDoneAt: string | null;
  lastSuccessAt: string | null;
  lastRun: Summary | null;
  assign: { enabled: boolean; watermark: string | null; lastRunAt: string | null };
};
const DEFAULTS: EmpSettings = {
  designations: ['Engineer', 'Network Engineer', 'Field Engineer'],
  enabled: false,
  defaultZoneId: null,
  branchZones: {},
  initialDoneAt: null,
  lastSuccessAt: null,
  lastRun: null,
  assign: { enabled: false, watermark: null, lastRunAt: null },
};
export async function getEmpSettings(db: Db): Promise<EmpSettings> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, 'erp_employee_sync'));
  if (!row) return structuredClone(DEFAULTS);
  try {
    const p = JSON.parse(row.value) as Partial<EmpSettings>;
    return { ...structuredClone(DEFAULTS), ...p, assign: { ...DEFAULTS.assign, ...(p.assign ?? {}) } };
  } catch {
    return structuredClone(DEFAULTS);
  }
}
export async function writeEmpSettings(db: Db, s: EmpSettings) {
  const v = JSON.stringify(s);
  await db.insert(appSettings).values({ key: 'erp_employee_sync', value: v }).onConflictDoUpdate({ target: appSettings.key, set: { value: v, updatedAt: new Date() } });
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v)).trim();
const client = (d: EmpDeps) => new ErpnextClient(d.erp, d.fetchFn, d.sleep);
function explain(e: unknown, doctype: string): HttpError {
  if (e instanceof HttpError) return e;
  const m = e instanceof Error ? e.message : String(e);
  if (/HTTP 40[13]/.test(m)) return new HttpError(502, `ERPNext permission denied for ${doctype}. Give the HelpDesk Pro API user Read on ${doctype}.`);
  if (/not configured/i.test(m)) return new HttpError(503, m);
  return new HttpError(502, `ERPNext is not reachable: ${m.slice(0, 200)}`);
}

// ---- Reading ERPNext ------------------------------------------------------------------------

export type Emp = {
  id: string; name: string; designation: string; department: string; company: string; email: string; mobile: string; status: string;
  dateOfJoining: string | null; branch: string; reportsTo: string; reportsToName: string; userId: string; image: string;
};
const FIELDS = ['name', 'employee_name', 'designation', 'department', 'company', 'company_email', 'prefered_email', 'personal_email', 'cell_number', 'status', 'date_of_joining', 'branch', 'reports_to', 'user_id', 'image'];
const toEmp = (r: Row): Emp => ({
  id: str(r.name),
  name: str(r.employee_name) || str(r.name),
  designation: str(r.designation),
  department: str(r.department),
  company: str(r.company),
  email: str(r.company_email) || str(r.prefered_email),
  mobile: str(r.cell_number),
  status: str(r.status) || 'Active',
  dateOfJoining: /^\d{4}-\d{2}-\d{2}$/.test(str(r.date_of_joining)) ? str(r.date_of_joining) : null,
  branch: str(r.branch),
  reportsTo: str(r.reports_to),
  reportsToName: '',
  userId: str(r.user_id),
  image: str(r.image),
});

async function listEmployees(c: ErpnextClient, filters: unknown[]): Promise<Emp[]> {
  const out: Emp[] = [];
  try {
    for await (const r of c.list('Employee', FIELDS, filters, 'name asc')) out.push(toEmp(r));
  } catch (e) {
    // Some fields may not exist on older sites: retry with the core ones
    if (e instanceof ErpnextError && /HTTP 417|Field not permitted|Unknown column|DataError/i.test(e.message)) {
      for await (const r of c.list('Employee', ['name', 'employee_name', 'designation', 'department', 'company', 'status', 'cell_number', 'branch', 'user_id'], filters, 'name asc')) out.push(toEmp(r));
    } else throw explain(e, 'Employee');
  }
  return out;
}

/** Eligible-designation employees (any status), plus the current state of every engineer the sync made. */
async function readErp(d: EmpDeps, s: EmpSettings) {
  const c = client(d);
  const byDesignation = await listEmployees(c, [['designation', 'in', s.designations]]);
  const seen = new Set(byDesignation.map((e) => e.id.toLowerCase()));
  const synced = await d.db
    .select({ id: engineers.erpnextEmployeeId })
    .from(engineers)
    .where(and(eq(engineers.source, 'ERPNext'), isNull(engineers.deletedAt)));
  const missing = synced.map((x) => x.id).filter((id) => !seen.has(id.toLowerCase()));
  const others: Emp[] = [];
  for (let i = 0; i < missing.length; i += 100) others.push(...(await listEmployees(c, [['name', 'in', missing.slice(i, i + 100)]])));
  const all = [...byDesignation, ...others];
  // Reports To: names
  const names = new Map(all.map((e) => [e.id.toLowerCase(), e.name]));
  const need = [...new Set(all.map((e) => e.reportsTo).filter((r) => r && !names.has(r.toLowerCase())))];
  for (let i = 0; i < need.length; i += 100) {
    try {
      for await (const r of c.list('Employee', ['name', 'employee_name'], [['name', 'in', need.slice(i, i + 100)]])) names.set(str(r.name).toLowerCase(), str(r.employee_name));
    } catch {
      /* names are a nicety */
    }
  }
  for (const e of all) e.reportsToName = names.get(e.reportsTo.toLowerCase()) ?? '';
  return { employees: all, notFound: missing.filter((id) => !others.some((o) => o.id.toLowerCase() === id.toLowerCase())) };
}

// ---- Planning --------------------------------------------------------------------------------

export type Op = 'create' | 'update' | 'unchanged' | 'deactivate' | 'reactivate' | 'skip' | 'attention';
export type PlanItem = {
  op: Op; employeeId: string; employeeName: string; designation: string; status: string; branch: string; engineerId: number | null; engineerName: string;
  changes: string[]; notes: string[]; message: string; emp: Emp | null; values: Partial<Engineer>;
};

const isEligible = (e: Emp, s: EmpSettings) => e.status === 'Active' && s.designations.some((d) => d.toLowerCase() === e.designation.toLowerCase());

function erpValues(e: Emp) {
  return {
    engineerName: e.name.slice(0, 140),
    designation: e.designation.slice(0, 140),
    department: e.department.slice(0, 140),
    company: e.company.slice(0, 140),
    officialEmail: e.email.slice(0, 200),
    employmentStatus: e.status.slice(0, 30),
    dateOfJoining: e.dateOfJoining,
    branch: e.branch.slice(0, 140),
    reportsTo: e.reportsTo.slice(0, 140),
    reportsToName: e.reportsToName.slice(0, 140),
    erpUserId: e.userId.slice(0, 200),
    imageUrl: e.image.slice(0, 500),
  };
}
const LABEL: Record<string, string> = { engineerName: 'name', designation: 'designation', department: 'department', company: 'company', officialEmail: 'email', employmentStatus: 'employment status', dateOfJoining: 'date of joining', branch: 'branch', reportsTo: 'reports to', reportsToName: 'reports to', erpUserId: 'ERPNext user', imageUrl: 'image' };

async function loginFor(db: Db, userId: string, engineerId: number | null) {
  if (!userId) return null;
  const [u] = await db
    .select({ id: users.id, name: users.fullName })
    .from(users)
    .where(and(sql`lower(${users.email}) = lower(${userId})`, eq(users.isActive, true)))
    .limit(1);
  if (!u) return null;
  const [taken] = await db
    .select({ id: engineers.id, name: engineers.engineerName })
    .from(engineers)
    .where(and(eq(engineers.userId, u.id), isNull(engineers.deletedAt)))
    .limit(1);
  if (taken && taken.id !== engineerId) return { ...u, takenBy: taken.name };
  return { ...u, takenBy: null };
}

export async function planEmployees(db: Db, s: EmpSettings, emps: Emp[], notFound: string[] = []): Promise<PlanItem[]> {
  const out: PlanItem[] = [];
  const zoneRows = await db.select({ id: zones.id, name: zones.name, isActive: zones.isActive }).from(zones);
  const zoneOk = (id: number | null | undefined) => !!id && zoneRows.some((z) => z.id === id && z.isActive);
  const mobilesInPlan = new Set<string>();
  for (const e of emps) {
    const base: PlanItem = { op: 'skip', employeeId: e.id, employeeName: e.name, designation: e.designation, status: e.status, branch: e.branch, engineerId: null, engineerName: '', changes: [], notes: [], message: '', emp: e, values: {} };
    out.push(base);
    if (!e.id) {
      base.op = 'attention';
      base.message = 'Employee without an ID.';
      continue;
    }
    const [eng] = await db
      .select()
      .from(engineers)
      .where(and(sql`lower(${engineers.erpnextEmployeeId}) = lower(${e.id})`, isNull(engineers.deletedAt)))
      .limit(1);
    const eligible = isEligible(e, s);
    const v = erpValues(e);
    // Mobile: from ERPNext only while HelpDesk has none
    const m = normalizePhone(e.mobile);
    let mobile = '';
    if (m && isValidMobile(m)) {
      const [other] = await db
        .select({ id: engineers.id, name: engineers.engineerName })
        .from(engineers)
        .where(and(eq(engineers.mobile, m), isNull(engineers.deletedAt)))
        .limit(1);
      if (other && other.id !== eng?.id) base.notes.push(`mobile ${m} already used by ${other.name}; left blank`);
      else if (mobilesInPlan.has(m)) base.notes.push(`mobile ${m} is on two employees; left blank`);
      else {
        mobile = m;
        mobilesInPlan.add(m);
      }
    } else if (e.mobile) base.notes.push('mobile in ERPNext is not a valid Indian mobile; left blank');

    if (!eng) {
      if (!eligible) {
        base.op = 'skip';
        base.message = e.status !== 'Active' ? `Not active in ERPNext (${e.status}).` : `Designation "${e.designation}" is not in the list.`;
        continue;
      }
      const branchZone = e.branch ? s.branchZones[e.branch] : undefined;
      const zoneId = zoneOk(branchZone) ? branchZone! : zoneOk(s.defaultZoneId) ? s.defaultZoneId! : null;
      if (!zoneId) {
        base.op = 'attention';
        base.message = 'Choose a default zone (or map this branch to a zone) in ERPNext Employee Sync settings.';
        continue;
      }
      if (!mobile) base.notes.push('no mobile: fill it in here');
      if (zoneId !== branchZone) base.notes.push(`default zone used${e.branch ? ` (branch "${e.branch}" not mapped)` : ''}`);
      const login = await loginFor(db, e.userId, null);
      if (login?.takenBy) base.notes.push(`login of ${e.userId} is already linked to ${login.takenBy}`);
      else if (login) base.notes.push(`login linked: ${login.name}`);
      else if (e.userId) base.notes.push(`no HelpDesk login with e-mail ${e.userId}`);
      base.op = 'create';
      base.values = {
        ...v,
        erpnextEmployeeId: e.id,
        mobile,
        whatsapp: mobile,
        baseZoneId: zoneId,
        status: 'Active',
        source: 'ERPNext',
        erpSyncStatus: 'Synced',
        detailsPending: !mobile || zoneId !== branchZone,
        userId: login && !login.takenBy ? login.id : null,
      };
      continue;
    }

    base.engineerId = eng.id;
    base.engineerName = eng.engineerName;
    const cur = eng as unknown as Record<string, unknown>;
    const changes = Object.entries(v).filter(([k, val]) => String(cur[k] ?? '') !== String(val ?? ''));
    const upd: Partial<Engineer> = Object.fromEntries(changes) as Partial<Engineer>;
    base.changes = [...new Set(changes.map(([k]) => LABEL[k] ?? k))];
    if (!eng.mobile && mobile) {
      upd.mobile = mobile;
      if (!eng.whatsapp) upd.whatsapp = mobile;
      base.changes.push('mobile');
    }
    if (!eng.userId) {
      const login = await loginFor(db, e.userId, eng.id);
      if (login && !login.takenBy) {
        upd.userId = login.id;
        base.changes.push(`login linked: ${login.name}`);
      } else if (login?.takenBy) base.notes.push(`login of ${e.userId} is already linked to ${login.takenBy}`);
    }

    if (eng.source !== 'ERPNext') {
      // Entered by hand: link it, refresh the ERPNext details, never deactivate
      if (!eligible) {
        base.op = 'attention';
        base.message = `Entered by hand in HelpDesk Pro; in ERPNext ${e.status !== 'Active' ? `the employee is ${e.status}` : `the designation is "${e.designation}"`}. Not changed — check it.`;
        continue;
      }
      upd.source = 'ERPNext';
      upd.erpSyncStatus = 'Synced';
      base.op = 'update';
      base.changes.unshift('linked to ERPNext');
      base.values = upd;
      continue;
    }

    if (!eligible) {
      if (eng.status === 'Left' && !eng.deactivatedBySync) {
        base.op = changes.length ? 'update' : 'unchanged';
        base.values = upd;
        continue;
      }
      if (eng.deactivatedBySync && eng.status === 'Left') {
        base.op = changes.length ? 'update' : 'unchanged';
        base.values = { ...upd, erpSyncStatus: e.status !== 'Active' ? 'Left in ERPNext' : 'Not an engineer designation' };
        continue;
      }
      base.op = 'deactivate';
      base.message = e.status !== 'Active' ? `${e.status} in ERPNext.` : `Designation changed to "${e.designation}".`;
      base.values = { ...upd, status: 'Left', deactivatedBySync: true, erpSyncStatus: e.status !== 'Active' ? 'Left in ERPNext' : 'Not an engineer designation' };
      continue;
    }
    if (eng.deactivatedBySync && eng.status === 'Left') {
      base.op = 'reactivate';
      base.message = 'Eligible again in ERPNext.';
      base.values = { ...upd, status: 'Active', deactivatedBySync: false, erpSyncStatus: 'Synced' };
      continue;
    }
    if (eng.erpSyncStatus !== 'Synced') upd.erpSyncStatus = 'Synced';
    base.op = Object.keys(upd).length ? 'update' : 'unchanged';
    base.values = upd;
  }
  for (const id of notFound) {
    const [eng] = await db.select().from(engineers).where(and(sql`lower(${engineers.erpnextEmployeeId}) = lower(${id})`, isNull(engineers.deletedAt))).limit(1);
    out.push({ op: 'attention', employeeId: id, employeeName: eng?.engineerName ?? '', designation: eng?.designation ?? '', status: '', branch: '', engineerId: eng?.id ?? null, engineerName: eng?.engineerName ?? '', changes: [], notes: [], message: 'Employee not found in ERPNext (deleted or renamed). Not changed — check it.', emp: null, values: {} });
  }
  return out;
}

// ---- Applying ---------------------------------------------------------------------------------

export type Summary = { runId: string; mode: string; at: string; found: number; eligible: number; created: number; updated: number; unchanged: number; deactivated: number; reactivated: number; skipped: number; attention: number; failed: number; errors: string[] };
const emptySummary = (runId: string, mode: string): Summary => ({ runId, mode, at: new Date().toISOString(), found: 0, eligible: 0, created: 0, updated: 0, unchanged: 0, deactivated: 0, reactivated: 0, skipped: 0, attention: 0, failed: 0, errors: [] });

async function applyItem(db: Db, p: PlanItem, mode: string, runId: string, userId: number | null, sum: Summary, retryCount = 0) {
  const log = (operation: string, status: string, message: string, engineerId = p.engineerId) =>
    db.insert(erpEmployeeSyncLog).values({ runId, mode, employeeId: p.employeeId, employeeName: p.employeeName, engineerId, operation, direction: 'erp_to_hdp', status, message: message.slice(0, 2000), retryCount, byUser: userId });
  const extra = p.notes.length ? ` (${p.notes.join('; ')})` : '';
  try {
    if (p.op === 'create') {
      const [row] = await db
        .insert(engineers)
        .values({ ...(p.values as typeof engineers.$inferInsert), canLead: false, maxJobsPerDay: 4, erpSyncedAt: new Date(), createdBy: userId ?? undefined, updatedBy: userId ?? undefined })
        .returning({ id: engineers.id });
      sum.created++;
      await log('created', 'success', `Engineer created${extra}.`, row!.id);
    } else if (p.op === 'update' || p.op === 'deactivate' || p.op === 'reactivate' || p.op === 'unchanged') {
      await db
        .update(engineers)
        .set({ ...p.values, erpSyncedAt: new Date(), ...(p.op === 'unchanged' ? {} : { updatedAt: new Date(), updatedBy: userId ?? undefined }) })
        .where(eq(engineers.id, p.engineerId!));
      if (p.op === 'unchanged') sum.unchanged++;
      else if (p.op === 'update') {
        sum.updated++;
        await log('updated', 'success', `Updated: ${p.changes.join(', ')}${extra}.`);
      } else if (p.op === 'deactivate') {
        sum.deactivated++;
        await log('deactivated', 'success', `Status set to Left: ${p.message} Work Orders and history kept.`);
      } else {
        sum.reactivated++;
        await log('reactivated', 'success', `Active again: ${p.message}`);
      }
    } else if (p.op === 'skip') sum.skipped++;
    else {
      sum.attention++;
      await log('attention', 'skipped', p.message);
    }
  } catch (e) {
    const c = (e as { cause?: { constraint?: string } }).cause?.constraint;
    const msg =
      c === 'engineers_erpnext_id_unique' ? 'Another engineer already has this ERPNext Employee ID.' :
      c === 'engineers_mobile_unique' ? 'Mobile already used by another engineer.' :
      c === 'engineers_user_unique' ? 'The login is already linked to another engineer.' :
      e instanceof Error ? e.message.slice(0, 300) : String(e);
    sum.failed++;
    sum.errors.push(`${p.employeeId} ${p.employeeName}: ${msg}`);
    await log(p.op === 'create' ? 'create' : p.op, 'failed', msg);
    captureError({ title: 'ERPNext employee sync failed for an employee', message: `${p.employeeId}: ${msg}`, category: 'Integration', severity: 'Medium', source: mode === 'schedule' ? 'Background Job' : 'API', module: 'Engineers', operation: `employee-sync: ${p.op}`, recordId: p.employeeId, userId });
  }
}

const count = (items: PlanItem[], op: Op) => items.filter((x) => x.op === op).length;
const view = (p: PlanItem) => ({ op: p.op, employeeId: p.employeeId, employeeName: p.employeeName, designation: p.designation, status: p.status, branch: p.branch, engineerId: p.engineerId, engineerName: p.engineerName, changes: p.changes, notes: p.notes, message: p.message, mobile: (p.values as { mobile?: string }).mobile ?? null });

/** Read-only: what a sync would do. */
export async function previewEmployees(d: EmpDeps) {
  const s = await getEmpSettings(d.db);
  const { employees, notFound } = await readErp(d, s);
  const plan = await planEmployees(d.db, s, employees, notFound);
  return {
    settings: s,
    metrics: {
      found: employees.length,
      eligible: employees.filter((e) => isEligible(e, s)).length,
      create: count(plan, 'create'),
      update: count(plan, 'update'),
      unchanged: count(plan, 'unchanged'),
      deactivate: count(plan, 'deactivate'),
      reactivate: count(plan, 'reactivate'),
      skip: count(plan, 'skip'),
      attention: count(plan, 'attention'),
      needsDetails: plan.filter((p) => p.op === 'create' && (p.values as { detailsPending?: boolean }).detailsPending).length,
    },
    items: plan.map(view),
  };
}

/** Initial sync (Admin, after the preview) or the scheduled reconciliation. */
export async function runEmployeeSync(d: EmpDeps, mode: 'initial' | 'manual' | 'schedule', userId: number | null) {
  const s = await getEmpSettings(d.db);
  if (mode === 'schedule' && (!s.enabled || !s.initialDoneAt)) return null;
  if (mode !== 'initial' && !s.initialDoneAt) throw new HttpError(409, 'Run the initial sync first (after the preview).');
  const runId = randomUUID();
  const sum = emptySummary(runId, mode);
  try {
    const { employees, notFound } = await readErp(d, s);
    sum.found = employees.length;
    sum.eligible = employees.filter((e) => isEligible(e, s)).length;
    const plan = await planEmployees(d.db, s, employees, notFound);
    for (const p of plan) await applyItem(d.db, p, mode, runId, userId, sum);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    sum.failed++;
    sum.errors.push(msg);
    await d.db.insert(erpEmployeeSyncLog).values({ runId, mode, operation: 'run', status: 'failed', message: msg.slice(0, 2000), byUser: userId });
    captureError({ title: 'ERPNext employee sync could not run', message: msg, category: 'Integration', source: mode === 'schedule' ? 'Background Job' : 'API', module: 'Engineers', operation: 'employee-sync: run', userId });
    const now = await getEmpSettings(d.db);
    await writeEmpSettings(d.db, { ...now, lastRun: sum });
    if (mode !== 'schedule') throw e;
    return sum;
  }
  const now = await getEmpSettings(d.db);
  await writeEmpSettings(d.db, { ...now, lastRun: sum, ...(sum.failed === 0 ? { lastSuccessAt: sum.at } : {}), ...(mode === 'initial' && !now.initialDoneAt ? { initialDoneAt: sum.at } : {}) });
  return sum;
}

/** Retry one failed record from the log. */
export async function retryEmployee(d: EmpDeps, logId: number, userId: number) {
  const [l] = await d.db.select().from(erpEmployeeSyncLog).where(eq(erpEmployeeSyncLog.id, logId));
  if (!l) throw new HttpError(404, 'Log entry not found.');
  if (l.status !== 'failed' || !l.employeeId) throw new HttpError(409, 'Only a failed employee record can be retried.');
  const s = await getEmpSettings(d.db);
  const found = await listEmployees(client(d), [['name', '=', l.employeeId]]);
  const runId = randomUUID();
  const sum = emptySummary(runId, 'retry');
  const plan = await planEmployees(d.db, s, found, found.length ? [] : [l.employeeId]);
  for (const p of plan) await applyItem(d.db, p, 'retry', runId, userId, sum, l.retryCount + 1);
  return sum;
}

// ---- Settings, status, log ----------------------------------------------------------------------

export async function saveEmpSettings(db: Db, raw: Record<string, unknown>) {
  const s = await getEmpSettings(db);
  if (raw.designations !== undefined) {
    const list = [...new Set((Array.isArray(raw.designations) ? raw.designations : []).map(str).filter(Boolean))];
    if (!list.length) throw new HttpError(422, 'Choose at least one designation.', { designations: 'Choose at least one designation.' });
    if (list.some((x) => x.length > 140)) throw new HttpError(422, 'Designation too long.');
    s.designations = list;
  }
  const zoneIds = (await db.select({ id: zones.id, isActive: zones.isActive }).from(zones)).filter((z) => z.isActive).map((z) => z.id);
  if (raw.defaultZoneId !== undefined) {
    const z = raw.defaultZoneId === null || raw.defaultZoneId === '' ? null : Number(raw.defaultZoneId);
    if (z !== null && !zoneIds.includes(z)) throw new HttpError(422, 'Choose an active zone.', { defaultZoneId: 'Choose an active zone.' });
    s.defaultZoneId = z;
  }
  if (raw.branchZones !== undefined) {
    const m: Record<string, number> = {};
    for (const [b, z] of Object.entries((raw.branchZones ?? {}) as Record<string, unknown>)) {
      if (z === '' || z === null || z === undefined) continue;
      if (!zoneIds.includes(Number(z))) throw new HttpError(422, `Choose an active zone for branch "${b}".`);
      m[str(b)] = Number(z);
    }
    s.branchZones = m;
  }
  if (raw.enabled !== undefined) {
    if (raw.enabled && !s.initialDoneAt) throw new HttpError(409, 'Run the initial sync first, then switch on automatic sync.');
    s.enabled = !!raw.enabled;
  }
  if (raw.assignEnabled !== undefined) {
    if (raw.assignEnabled && !s.initialDoneAt) throw new HttpError(409, 'Sync the employees first.');
    s.assign.enabled = !!raw.assignEnabled;
    if (s.assign.enabled && !s.assign.watermark) s.assign.watermark = new Date().toISOString().replace('T', ' ').slice(0, 19);
  }
  await writeEmpSettings(db, s);
  return s;
}

/** Connection check + the designations that exist in ERPNext (with employee counts). Read-only. */
export async function checkEmployees(d: EmpDeps) {
  const c = client(d);
  let apiUser = '';
  try {
    apiUser = String((await c.getMethod('frappe.auth.get_logged_user')).message ?? '');
  } catch (e) {
    throw explain(e, 'the API user');
  }
  const designations: { name: string; employees: number }[] = [];
  try {
    const counts = new Map<string, number>();
    for await (const r of c.list('Employee', ['designation'], [['status', '=', 'Active']])) {
      const k = str(r.designation);
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [name, employees] of [...counts.entries()].sort((a, b) => b[1] - a[1])) designations.push({ name, employees });
  } catch (e) {
    throw explain(e, 'Employee');
  }
  const branches = new Set<string>();
  try {
    for await (const r of c.list('Employee', ['branch'], [['status', '=', 'Active']])) if (str(r.branch)) branches.add(str(r.branch));
  } catch {
    /* optional */
  }
  return { url: d.erp.url, apiUser, designations, branches: [...branches].sort(), checkedAt: new Date().toISOString() };
}

export async function empStatus(db: Db) {
  const s = await getEmpSettings(db);
  const [c] = (await db.execute<Record<string, number>>(sql`select
      count(*) filter (where source = 'ERPNext')::int as synced,
      count(*) filter (where source = 'ERPNext' and status = 'Active')::int as active,
      count(*) filter (where source = 'ERPNext' and status <> 'Active')::int as inactive,
      count(*) filter (where details_pending)::int as "needsDetails",
      count(*) filter (where source = 'Manual')::int as manual
    from engineers where deleted_at is null`)).rows;
  const [f] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from erp_employee_sync_log l where l.status = 'failed' and l.employee_id <> ''
    and not exists (select 1 from erp_employee_sync_log x where lower(x.employee_id) = lower(l.employee_id) and x.id > l.id and x.status = 'success')`)).rows;
  const zoneRows = await db.select({ id: zones.id, name: zones.name }).from(zones).where(eq(zones.isActive, true)).orderBy(zones.name);
  return { settings: s, counts: { ...c, failedOpen: Number(f?.n ?? 0) }, zones: zoneRows };
}

export async function empLog(db: Db, raw: { status?: string; q?: string; page?: number }) {
  const page = Math.max(1, Number(raw.page) || 1);
  const c = [sql`true`];
  if (raw.status) c.push(sql`l.status = ${raw.status}`);
  if (raw.q) c.push(sql`(l.employee_id ilike ${`%${raw.q}%`} or l.employee_name ilike ${`%${raw.q}%`} or l.message ilike ${`%${raw.q}%`})`);
  const rows = await db.execute(sql`select l.id, l.mode, l.employee_id as "employeeId", l.employee_name as "employeeName", l.engineer_id as "engineerId", l.operation, l.direction,
      l.status, l.message, l.retry_count as "retryCount", l.created_at as "createdAt",
      (l.status = 'failed' and l.employee_id <> '' and not exists (select 1 from erp_employee_sync_log x where lower(x.employee_id) = lower(l.employee_id) and x.id > l.id and x.status = 'success')) as "canRetry"
    from erp_employee_sync_log l where ${sql.join(c, sql` and `)} order by l.id desc limit 50 offset ${(page - 1) * 50}`);
  return { items: rows.rows, page };
}
