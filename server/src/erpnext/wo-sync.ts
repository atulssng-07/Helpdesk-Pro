/**
 * HelpDesk Pro → ERPNext Maintenance Visit sync, using only the THREE custom fields that
 * already exist in ERPNext (no other field is ever created or changed there):
 *
 *   custom_fsm_work_order_id  ← the work order's unique HelpDesk Pro ID (tickets.id) — the cross-system key
 *   custom_fsm_work_order_no  ← the visible number, exactly as generated (TKT-… or WO-…, never renamed)
 *   custom_fsm_status         ← the work order status, through an explicit, admin-checked mapping
 *
 * Everything else goes into standard Maintenance Visit fields (customer, contact, address, date,
 * completion status, Purposes row: Sales Person, serial no, description, work done).
 *
 * One work order = one visit. Before creating, ERPNext is searched by custom_fsm_work_order_id;
 * a single match is updated, several matches stop and are reported. A visit carrying this work
 * order's number with another ID, or carrying the work order's Zoho FSM ID, is reported for
 * review — never linked or overwritten automatically.
 *
 * "Check ERPNext" reads the Maintenance Visit definition (field types, Select options, Allow on
 * Submit) and stores it; nothing is sent until the three fields are confirmed, every HelpDesk
 * status has an allowed ERPNext option, and one real "test work order" passed.
 *
 * Change detection: the fields we send are hashed; a different hash = something changed here.
 * The worker runs every 2 minutes and right after any change; ERPNext being down never blocks
 * work here (retry with back-off). Conflicts (our fields changed in ERPNext since our last write)
 * are applied by the ownership rule (HelpDesk Pro owns them) and logged for review, never silent.
 */
import { captureError } from '../errors/capture.js';
import { createHash } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { ErpnextSettings } from '../config.js';
import { appSettings, erpWoSyncLog, TICKET_STATUSES } from '../db/schema.js';
import { ErpnextClient, ErpnextError, ErpnextWriteError, type FetchFn } from './client.js';
import { HttpError } from '../lib/errors.js';

export const MV = 'Maintenance Visit';
const PURPOSE = 'Maintenance Visit Purpose';
const BATCH = 60;
export const FSM_FIELDS = ['custom_fsm_work_order_id', 'custom_fsm_work_order_no', 'custom_fsm_status'] as const;
type FsmField = (typeof FSM_FIELDS)[number];
const ID_TYPES = new Set(['Data', 'Int', 'Small Text']);
const NO_TYPES = new Set(['Data', 'Small Text']);
const STATUS_TYPES = new Set(['Select', 'Data']);

// ---------------------------------------------------------------- settings

type ErpField = { fieldname: string; exists: boolean; label: string; fieldtype: string; options: string[]; allowOnSubmit: boolean; unique: boolean; reqd: boolean };
export type Inspection = {
  checkedAt: string;
  fields: Record<FsmField, ErpField>;
  /** Standard fields found on Maintenance Visit / its Purposes table (we only fill fields that exist). */
  standard: { project: boolean; customerAddress: boolean; contactPerson: boolean; contactMobile: boolean; customerFeedback: boolean; mntcTime: boolean };
  purpose: { serialNo: boolean; itemCode: boolean; servicePerson: boolean; description: boolean; workDone: boolean };
  /** Blocking: the sync cannot run until these are fixed in ERPNext. */
  problems: string[];
  /** Not blocking, but worth knowing. */
  notes: string[];
  ok: boolean;
  source: 'doctype' | 'custom-field-list';
};
export type SubmitOn = 'never' | 'resolved' | 'closed';
export type WoSettings = {
  enabled: boolean;
  /** Work orders created from this moment are sent; older ones only after the initial sync. */
  syncFrom: string | null;
  company: string;
  /** Sales Person used when the engineer has none in ERPNext (the Purposes row needs one). */
  salesPerson: string;
  maintenanceType: 'Breakdown' | 'Unscheduled';
  inspection: Inspection | null;
  /** HelpDesk status → custom_fsm_status option. Only exact matches are filled in automatically. */
  statusMap: Record<string, string>;
  submitOn: SubmitOn;
  testPassedAt: string | null;
  testTicketId: number | null;
};
export type WoState = { lastRunAt: string | null; lastSuccessAt: string | null; connectionOk: boolean | null; connectionMessage: string };

const DEFAULTS: WoSettings = { enabled: false, syncFrom: null, company: '', salesPerson: '', maintenanceType: 'Breakdown', inspection: null, statusMap: {}, submitOn: 'never', testPassedAt: null, testTicketId: null };
const STATE0: WoState = { lastRunAt: null, lastSuccessAt: null, connectionOk: null, connectionMessage: '' };

async function readJson<T>(db: Db, key: string, dflt: T): Promise<T> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key));
  if (!row) return { ...dflt };
  try {
    return { ...dflt, ...(JSON.parse(row.value) as Partial<T>) };
  } catch {
    return { ...dflt };
  }
}
async function writeJson(db: Db, key: string, value: unknown) {
  const v = JSON.stringify(value);
  await db.insert(appSettings).values({ key, value: v }).onConflictDoUpdate({ target: appSettings.key, set: { value: v, updatedAt: new Date() } });
}
export const getWoSettings = (db: Db) => readJson<WoSettings>(db, 'erp_wo_sync', DEFAULTS);
export const getWoState = (db: Db) => readJson<WoState>(db, 'erp_wo_sync_state', STATE0);
const setWoState = async (db: Db, patch: Partial<WoState>) => writeJson(db, 'erp_wo_sync_state', { ...(await getWoState(db)), ...patch });

// ---------------------------------------------------------------- status mapping (central)

/** The ERPNext options for custom_fsm_status (null = free text, any value allowed). */
function statusOptions(s: WoSettings): string[] | null {
  const f = s.inspection?.fields.custom_fsm_status;
  if (!f || f.fieldtype !== 'Select') return null;
  return f.options.filter((o) => o !== '');
}

/** The mapping in force: the saved choice when it is still a valid option, else an exact (case-insensitive) match, else ''. */
export function effectiveStatusMap(s: WoSettings): Record<string, string> {
  const opts = statusOptions(s);
  const out: Record<string, string> = {};
  for (const st of TICKET_STATUSES) {
    if (!opts) out[st] = s.statusMap[st] || st; // free-text field: the status as it is unless mapped
    else {
      const saved = s.statusMap[st];
      out[st] = saved && opts.includes(saved) ? saved : (opts.find((o) => o.toLowerCase() === st.toLowerCase()) ?? '');
    }
  }
  return out;
}
const unmapped = (s: WoSettings) => Object.entries(effectiveStatusMap(s)).filter(([, v]) => !v).map(([k]) => k);

export function completionStatus(status: string) {
  return status === 'Resolved' || status === 'Closed' ? 'Fully Completed' : 'Partially Completed';
}
function shouldSubmit(s: WoSettings, status: string) {
  if (s.submitOn === 'resolved') return status === 'Resolved' || status === 'Closed';
  if (s.submitOn === 'closed') return status === 'Closed';
  return false;
}

/** Everything still missing before the sync may be switched on (empty = ready). */
export function readiness(s: WoSettings) {
  const missing: string[] = [];
  if (!s.inspection) missing.push('Check ERPNext (read the Maintenance Visit fields)');
  else if (!s.inspection.ok) missing.push(`fix in ERPNext: ${s.inspection.problems.join('; ')}`);
  if (!s.company) missing.push('choose the company');
  if (!s.salesPerson) missing.push('choose the default Sales Person');
  const um = s.inspection ? unmapped(s) : [];
  if (um.length) missing.push(`choose an ERPNext status for: ${um.join(', ')}`);
  return missing;
}

export async function saveWoSettings(db: Db, raw: Record<string, unknown>) {
  const cur = await getWoSettings(db);
  const next: WoSettings = { ...cur };
  if (typeof raw.company === 'string') next.company = raw.company.trim().slice(0, 140);
  if (typeof raw.salesPerson === 'string') next.salesPerson = raw.salesPerson.trim().slice(0, 140);
  if (raw.maintenanceType === 'Breakdown' || raw.maintenanceType === 'Unscheduled') next.maintenanceType = raw.maintenanceType;
  if (raw.statusMap && typeof raw.statusMap === 'object') {
    const opts = statusOptions(next);
    const map: Record<string, string> = {};
    const bad: string[] = [];
    for (const [k, v] of Object.entries(raw.statusMap as Record<string, unknown>)) {
      if (!(TICKET_STATUSES as readonly string[]).includes(k)) continue;
      const val = typeof v === 'string' ? v.trim().slice(0, 140) : '';
      if (val && opts && !opts.includes(val)) bad.push(`${k} → "${val}"`);
      else map[k] = val;
    }
    if (bad.length) throw new HttpError(422, `Not an option of custom_fsm_status in ERPNext: ${bad.join(', ')}. Run Check ERPNext again if the options changed.`);
    next.statusMap = map;
  }
  if (raw.submitOn === 'never' || raw.submitOn === 'resolved' || raw.submitOn === 'closed') {
    if (raw.submitOn === 'resolved' && next.inspection && !next.inspection.fields.custom_fsm_status.allowOnSubmit) {
      throw new HttpError(422, 'custom_fsm_status is not "Allow on Submit" in ERPNext, so a visit submitted at Resolved could never show Closed. Choose "Never" or "When Closed".');
    }
    next.submitOn = raw.submitOn;
  }
  if (typeof raw.enabled === 'boolean') {
    if (raw.enabled) {
      const missing = readiness(next);
      if (!next.testPassedAt) missing.push('pass the one-work-order test');
      if (missing.length) throw new HttpError(400, `Before switching the sync on: ${missing.join('; ')}.`);
      // Sync starts now: older work orders wait for the initial sync (preview + confirm)
      if (!next.syncFrom) next.syncFrom = new Date().toISOString();
    }
    next.enabled = raw.enabled;
  }
  await writeJson(db, 'erp_wo_sync', next);
  return next;
}

/** For the admin page: what goes where, and which system owns it. */
export const FIELD_MAP = [
  { info: 'Work Order ID (unique)', erp: 'custom_fsm_work_order_id', owner: 'HelpDesk Pro', note: 'The cross-system key; set once, never changed' },
  { info: 'Work Order number', erp: 'custom_fsm_work_order_no', owner: 'HelpDesk Pro', note: 'Exactly as generated (TKT-… or WO-…)' },
  { info: 'Work Order status', erp: 'custom_fsm_status', owner: 'HelpDesk Pro', note: 'Through the status mapping below; nothing is substituted silently' },
  { info: 'Customer', erp: 'customer', owner: 'ERPNext (master)', note: 'The customer’s ERPNext ID; customers are never created or changed' },
  { info: 'Contact person / mobile', erp: 'contact_person, contact_mobile', owner: 'HelpDesk Pro', note: 'Contact only when it is the same customer’s ERPNext contact' },
  { info: 'Site', erp: 'customer_address', owner: 'HelpDesk Pro', note: 'Only when the site is the customer’s ERPNext address' },
  { info: 'Visit date', erp: 'mntc_date', owner: 'HelpDesk Pro', note: 'Latest scheduled visit, else the day the work order was logged' },
  { info: 'Asset / serial number', erp: 'Purposes → serial_no, item_code', owner: 'HelpDesk Pro', note: 'Only a serial that exists in ERPNext and is not another customer’s' },
  { info: 'Engineer', erp: 'Purposes → service_person', owner: 'HelpDesk Pro', note: 'Sales Person linked to the engineer’s Employee, else the default (Maintenance Visit has no Employee field)' },
  { info: 'Problem observed', erp: 'Purposes → description', owner: 'HelpDesk Pro', note: 'From the service report, else the work order subject and description' },
  { info: 'Work performed + pending issues', erp: 'Purposes → work_done', owner: 'HelpDesk Pro', note: 'Pending issues added under a "Pending issues:" line (no separate standard field)' },
  { info: 'Customer remarks', erp: 'customer_feedback', owner: 'HelpDesk Pro', note: 'From the feedback form' },
  { info: 'Project', erp: 'project (only if the field exists)', owner: 'HelpDesk Pro', note: 'Standard Maintenance Visit has no Project field: not sent unless Check ERPNext finds one' },
  { info: 'Completion', erp: 'completion_status, docstatus', owner: 'HelpDesk Pro', note: 'Resolved/Closed → Fully Completed; submitted only as chosen in "Submit the visit"' },
];

// ---------------------------------------------------------------- Check ERPNext (read only)

type MetaField = { fieldname?: string; label?: string; fieldtype?: string; options?: string; allow_on_submit?: number; unique?: number; reqd?: number };

/**
 * Read the Maintenance Visit definition from ERPNext and check the three fields.
 * Nothing in ERPNext is created or changed. The result is stored and shown on the setup page.
 */
export async function inspectErpnext(deps: WoDeps) {
  const client = new ErpnextClient(deps.erp, deps.fetchFn, deps.sleep);
  if (!client.isConfigured()) throw new HttpError(400, 'ERPNext is not configured. Add ERPNEXT_URL, ERPNEXT_API_KEY and ERPNEXT_API_SECRET to .env.');

  let mvFields: MetaField[] | null = null;
  let purposeFields: MetaField[] | null = null;
  let source: Inspection['source'] = 'doctype';
  let metaError = '';
  try {
    const r = await client.getMethod('frappe.desk.form.load.getdoctype', { doctype: MV });
    const docs = (r.docs as { name?: string; fields?: MetaField[] }[] | undefined) ?? [];
    mvFields = docs.find((d) => d.name === MV)?.fields ?? null;
    purposeFields = docs.find((d) => d.name === PURPOSE)?.fields ?? null;
    if (!mvFields) metaError = 'ERPNext sent no field list for Maintenance Visit.';
  } catch (err) {
    metaError = (err as Error).message;
  }
  if (!mvFields) {
    // Fallback: the Custom Field records (needs read access to Custom Field)
    source = 'custom-field-list';
    try {
      mvFields = [];
      for await (const f of client.list('Custom Field', ['fieldname', 'label', 'fieldtype', 'options', 'allow_on_submit', 'unique', 'reqd'], [['dt', '=', MV], ['fieldname', 'in', [...FSM_FIELDS]]])) mvFields.push(f as MetaField);
    } catch (err) {
      throw new HttpError(502, `Could not read the Maintenance Visit fields from ERPNext (${metaError}; ${(err as Error).message}). The API user needs read access to Maintenance Visit.`);
    }
  }
  const byName = new Map(mvFields.filter((f) => f.fieldname).map((f) => [f.fieldname!, f]));
  const field = (fn: FsmField): ErpField => {
    const f = byName.get(fn);
    return {
      fieldname: fn,
      exists: !!f,
      label: f?.label ?? '',
      fieldtype: f?.fieldtype ?? '',
      options: f?.fieldtype === 'Select' ? String(f.options ?? '').split('\n').map((o) => o.trim()) : [],
      allowOnSubmit: Number(f?.allow_on_submit ?? 0) === 1,
      unique: Number(f?.unique ?? 0) === 1,
      reqd: Number(f?.reqd ?? 0) === 1,
    };
  };
  const fields = { custom_fsm_work_order_id: field('custom_fsm_work_order_id'), custom_fsm_work_order_no: field('custom_fsm_work_order_no'), custom_fsm_status: field('custom_fsm_status') };
  const problems: string[] = [];
  const notes: string[] = [];
  for (const f of Object.values(fields)) if (!f.exists) problems.push(`${f.fieldname} is missing on Maintenance Visit`);
  if (fields.custom_fsm_work_order_id.exists && !ID_TYPES.has(fields.custom_fsm_work_order_id.fieldtype)) problems.push(`custom_fsm_work_order_id is a ${fields.custom_fsm_work_order_id.fieldtype} field (expected Data or Int)`);
  if (fields.custom_fsm_work_order_no.exists && !NO_TYPES.has(fields.custom_fsm_work_order_no.fieldtype)) problems.push(`custom_fsm_work_order_no is a ${fields.custom_fsm_work_order_no.fieldtype} field (expected Data)`);
  const stf = fields.custom_fsm_status;
  if (stf.exists && !STATUS_TYPES.has(stf.fieldtype)) problems.push(`custom_fsm_status is a ${stf.fieldtype} field (expected Select or Data)`);
  if (stf.exists && stf.fieldtype === 'Select' && !stf.options.some((o) => o)) problems.push('custom_fsm_status is a Select field without options');
  if (stf.exists && !stf.allowOnSubmit) notes.push('custom_fsm_status is not "Allow on Submit": once a visit is submitted its status cannot change, so visits are submitted only when Closed (or never).');
  if (fields.custom_fsm_work_order_id.exists && !fields.custom_fsm_work_order_id.unique) notes.push('custom_fsm_work_order_id is not marked Unique in ERPNext; HelpDesk Pro still checks before every create.');
  const has = (fn: string) => (source === 'doctype' ? byName.has(fn) : true);
  const pHas = (fn: string) => (purposeFields ? purposeFields.some((f) => f.fieldname === fn) : true);
  const standard = { project: source === 'doctype' ? byName.has('project') : false, customerAddress: has('customer_address'), contactPerson: has('contact_person'), contactMobile: has('contact_mobile'), customerFeedback: has('customer_feedback'), mntcTime: has('mntc_time') };
  const purpose = { serialNo: pHas('serial_no'), itemCode: pHas('item_code'), servicePerson: pHas('service_person'), description: pHas('description'), workDone: pHas('work_done') };
  if (!standard.project) notes.push('Maintenance Visit has no Project field: the project is not sent.');
  if (source === 'custom-field-list') notes.push('Read from the Custom Field list (the full DocType definition was not readable); standard fields are assumed from ERPNext v15.');
  if (purposeFields && (!purpose.servicePerson || !purpose.workDone)) problems.push('the Purposes table has no service_person / work_done field');

  const inspection: Inspection = { checkedAt: new Date().toISOString(), fields, standard, purpose, problems, notes, ok: problems.length === 0, source };
  const s = await getWoSettings(deps.db);
  const next: WoSettings = { ...s, inspection };
  // A status option that disappeared is no longer a valid choice
  if (!stf.allowOnSubmit && next.submitOn === 'resolved') next.submitOn = 'closed';
  await writeJson(deps.db, 'erp_wo_sync', next);

  // Connection facts for the page: API user and read access per DocType
  let apiUser = '';
  try {
    apiUser = str(await client.method('frappe.auth.get_logged_user', {}));
  } catch {
    /* shown as unknown */
  }
  const NEED: [string, string][] = [
    ['Maintenance Visit', 'create and update the visits'],
    ['Customer', 'check the customer'],
    ['Contact', 'contact person'],
    ['Address', 'site address'],
    ['Serial No', 'serial number on the Purposes row'],
    ['Company', 'company on the visit'],
    ['Sales Person', 'engineer on the Purposes row'],
  ];
  const checks: { doctype: string; need: string; ok: boolean; message: string }[] = [];
  for (const [doctype, need] of NEED) {
    try {
      for await (const _ of client.list(doctype, ['name'], [])) break;
      checks.push({ doctype, need, ok: true, message: 'readable' });
    } catch (err) {
      checks.push({ doctype, need, ok: false, message: (err as Error).message.slice(0, 200) });
    }
  }
  const companies: string[] = [];
  const salesPersons: { name: string; employee: string }[] = [];
  try {
    for await (const c of client.list('Company', ['name'], [])) companies.push(str(c.name));
  } catch {
    /* listed as empty */
  }
  try {
    for await (const sp of client.list('Sales Person', ['name', 'employee', 'is_group'], [['is_group', '=', 0]])) salesPersons.push({ name: str(sp.name), employee: str(sp.employee) });
  } catch {
    /* listed as empty */
  }
  await log(deps.db, { direction: 'hdp_to_erp', operation: 'inspect', status: inspection.ok ? 'success' : 'failed', message: inspection.ok ? 'Maintenance Visit fields checked: all three custom fields found.' : `Maintenance Visit fields checked: ${problems.join('; ')}` });
  return {
    connection: { url: deps.erp.url, apiUser: apiUser || 'unknown', checkedAt: inspection.checkedAt },
    checks,
    inspection,
    statusMap: effectiveStatusMap(next),
    unmapped: unmapped(next),
    companies,
    salesPersons,
  };
}

// ---------------------------------------------------------------- payload

type Row = Record<string, unknown>;
type Payload = {
  std: Row; // standard fields: sent while the visit is Draft
  custom: Row; // the three custom_fsm_* fields
  purpose: Row & { employee: string };
  submit: boolean;
  /** Things not sent, and why (shown in the log; never silent). */
  notes: string[];
  /** A blocking problem with this work order's data (e.g. unmapped status). */
  invalid: string;
};
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const clip = (v: unknown, n: number) => str(v).replace(/\s+\n/g, '\n').trim().slice(0, n);

function eligibleSql(s: WoSettings): SQL {
  const from = s.syncFrom ? sql`or t.created_at >= ${s.syncFrom}::timestamptz` : sql``;
  return sql`t.erp_source = 'helpdesk' and (t.erp_mv_name is not null or t.erp_include ${from})`;
}

/** Everything the visit needs, for the eligible work orders (or one), in one query. */
async function payloadRows(db: Db, s: WoSettings, tz: string, ticketId?: number): Promise<Row[]> {
  const one = ticketId ? sql`and t.id = ${ticketId}` : sql``;
  const scope = ticketId ? sql`true` : eligibleSql(s);
  const r = await db.execute(sql`
    select t.id, t.ticket_no, t.status, t.subject, t.description, t.created_at, t.resolution_notes, t.feedback_comment, t.customer_id, t.fsm_wo_id,
      t.erp_mv_name, t.erp_sync_status, t.erp_payload_hash, t.erp_attempt_hash, t.erp_attempts, t.erp_next_retry_at, t.erp_pushed, t.erp_docstatus,
      c.erpnext_id as customer_erp,
      case when ct.customer_id = t.customer_id then ct.erpnext_id end as contact_erp,
      ct.customer_id as contact_customer,
      coalesce(nullif(t.caller_mobile, ''), ct.mobile, '') as mobile,
      case when s.customer_id = t.customer_id then s.erpnext_address_id end as address_erp,
      p.name as project,
      sr.problem_observed, sr.work_performed, sr.pending_issues,
      ser.serial_no as serial, ser.exists_in_erpnext as serial_in_erp, ser.item_code as serial_item, ser.erp_customer as serial_customer,
      coalesce(nullif(t.serial_no, ''), (select a.serial_no from ticket_assets ta join assets a on a.id = ta.asset_id where ta.ticket_id = t.id and a.serial_no <> '' order by a.id limit 1), '') as wanted_serial,
      (select to_char(max(sc.scheduled_date), 'YYYY-MM-DD') from service_calls sc where sc.ticket_id = t.id and sc.status <> 'Cancelled') as visit_date,
      (select e.erpnext_employee_id from service_calls sc join call_engineers ce on ce.call_id = sc.id join engineers e on e.id = ce.engineer_id
         where sc.ticket_id = t.id and sc.status <> 'Cancelled' and ce.is_lead order by sc.scheduled_date desc nulls last, sc.id desc limit 1) as lead_employee,
      (select string_agg(sc.work_done, E'\\n' order by sc.id) from service_calls sc where sc.ticket_id = t.id and sc.status = 'Completed' and sc.work_done <> '') as call_work_done,
      to_char(t.created_at at time zone ${tz}, 'YYYY-MM-DD') as created_day
    from tickets t
      join customers c on c.id = t.customer_id
      left join contacts ct on ct.id = t.contact_id
      left join sites s on s.id = t.site_id
      left join erp_projects p on p.name = t.project_id
      left join lateral (select r.problem_observed, r.work_performed, r.pending_issues from service_reports r
         where r.ticket_id = t.id and r.status <> 'Draft' order by r.id desc limit 1) sr on true
      left join lateral (select x.serial_no, x.exists_in_erpnext, x.item_code, x.erp_customer from erp_serials x
         where x.serial_no = coalesce(nullif(t.serial_no, ''), (select a.serial_no from ticket_assets ta join assets a on a.id = ta.asset_id where ta.ticket_id = t.id and a.serial_no <> '' order by a.id limit 1))
         limit 1) ser on true
    where ${scope} ${one}
    order by t.id`);
  return r.rows as Row[];
}

function payloadOf(r: Row, s: WoSettings): Payload {
  const insp = s.inspection;
  const notes: string[] = [];
  const status = str(r.status);
  const mapped = effectiveStatusMap(s)[status] ?? '';
  const idValue = insp?.fields.custom_fsm_work_order_id.fieldtype === 'Int' ? Number(r.id) : String(r.id);
  const custom: Row = { custom_fsm_work_order_id: idValue, custom_fsm_work_order_no: str(r.ticket_no), custom_fsm_status: mapped };

  const std: Row = {
    customer: str(r.customer_erp),
    company: s.company,
    maintenance_type: s.maintenanceType,
    mntc_date: str(r.visit_date) || str(r.created_day),
    completion_status: completionStatus(status),
  };
  if (insp?.standard.contactPerson !== false) {
    std.contact_person = str(r.contact_erp);
    if (r.contact_customer && !r.contact_erp) notes.push('contact is not an ERPNext contact (mobile sent as text)');
    if (r.contact_customer && Number(r.contact_customer) !== Number(r.customer_id)) notes.push('contact belongs to another customer (not sent)');
  }
  if (insp?.standard.contactMobile !== false) std.contact_mobile = clip(r.mobile, 40);
  if (insp?.standard.customerAddress !== false) std.customer_address = str(r.address_erp);
  if (insp?.standard.customerFeedback !== false) std.customer_feedback = clip(r.feedback_comment, 1000);
  if (insp?.standard.project && r.project) std.project = str(r.project);

  // Purposes row: problem observed → description; work performed (+ pending issues) → work done
  const problem = clip(r.problem_observed, 2000) || clip(`${str(r.subject)}${r.description ? `\n${str(r.description)}` : ''}`, 2000);
  const performed = clip(r.work_performed, 2000) || clip(r.resolution_notes, 2000) || clip(r.call_work_done, 2000);
  const pending = clip(r.pending_issues, 1000);
  const workDone = [performed || `Work order ${str(r.ticket_no)}: ${status}`, pending ? `Pending issues: ${pending}` : ''].filter(Boolean).join('\n\n');
  const purpose: Payload['purpose'] = { description: problem, work_done: workDone, employee: str(r.lead_employee) };
  const wanted = str(r.wanted_serial);
  if (wanted && insp?.purpose.serialNo !== false) {
    if (!r.serial || !r.serial_in_erp) notes.push(`serial ${wanted} is not in ERPNext (not linked)`);
    else if (r.serial_customer && str(r.serial_customer) !== str(r.customer_erp)) notes.push(`serial ${wanted} belongs to ${str(r.serial_customer)} in ERPNext (not linked)`);
    else {
      purpose.serial_no = str(r.serial);
      if (r.serial_item && insp?.purpose.itemCode !== false) purpose.item_code = str(r.serial_item);
    }
  }
  if (insp && !insp.standard.project && r.project) notes.push('project not sent (no Project field on Maintenance Visit)');
  const invalid = !mapped ? `HelpDesk status "${status}" has no ERPNext status chosen (Settings → ERPNext Work Order Sync → Status mapping).` : '';
  return { std, custom, purpose, submit: shouldSubmit(s, status), notes, invalid };
}
const hashOf = (p: Payload) => createHash('sha256').update(JSON.stringify({ std: p.std, custom: p.custom, purpose: p.purpose, submit: p.submit })).digest('hex');

// ---------------------------------------------------------------- worker

export type WoDeps = { db: Db; erp: ErpnextSettings; tz: string; fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> };
type Result = { processed: number; created: number; linked: number; updated: number; failed: number; skipped: number; conflicts: number; stoppedBy?: string };
type Opts = { ticketId?: number; force?: boolean; test?: boolean };

let busy: Promise<Result> | null = null;
/** Run one sync pass (never two at once). */
export function runWoSync(deps: WoDeps, opts: Opts = {}): Promise<Result> {
  if (busy) return busy.then(() => runWoSync(deps, opts));
  busy = pass(deps, opts).finally(() => {
    busy = null;
  });
  return busy;
}

function due(r: Row, hash: string, now: number, force: boolean): boolean {
  if (force) return true;
  const st = r.erp_sync_status as string | null;
  if (st === null || st === 'pending') return true;
  if (st === 'failed') {
    if (r.erp_next_retry_at) return new Date(r.erp_next_retry_at as string).getTime() <= now;
    return hash !== r.erp_attempt_hash; // a data error: send again only when the data changed
  }
  if (st === 'skipped' || st === 'conflict') return hash !== r.erp_attempt_hash; // blocked until the data changes (or Retry)
  return hash !== r.erp_payload_hash; // synced: only when something changed
}

async function pass(deps: WoDeps, opts: Opts): Promise<Result> {
  const { db } = deps;
  const s = await getWoSettings(db);
  const res: Result = { processed: 0, created: 0, linked: 0, updated: 0, failed: 0, skipped: 0, conflicts: 0 };
  if (!s.enabled && !opts.test) return { ...res, stoppedBy: 'The sync is switched off' };
  const notReady = readiness(s);
  if (notReady.length) return { ...res, stoppedBy: `Not ready: ${notReady.join('; ')}` };
  const client = new ErpnextClient(deps.erp, deps.fetchFn, deps.sleep);
  if (!client.isConfigured()) return { ...res, stoppedBy: 'ERPNext is not configured' };
  const rows = await payloadRows(db, s, deps.tz, opts.ticketId);
  const now = Date.now();
  const work = rows
    .map((r) => ({ r, p: payloadOf(r, s) }))
    .map((x) => ({ ...x, hash: hashOf(x.p) }))
    .filter((x) => due(x.r, x.hash, now, !!opts.force))
    .slice(0, BATCH);
  await setWoState(db, { lastRunAt: new Date().toISOString() });
  const people = new SalesPeople(client);
  for (const w of work) {
    res.processed++;
    const out = await pushOne(deps, client, s, people, w.r, w.p, w.hash);
    res[out]++;
    if (out === 'failed' && lastRetryable) {
      // ERPNext unreachable / busy: stop here, the rest waits for the next pass
      res.stoppedBy = lastRetryable;
      await setWoState(db, { connectionOk: false, connectionMessage: lastRetryable });
      return res;
    }
  }
  if (res.processed && res.processed > res.failed) await setWoState(db, { connectionOk: true, connectionMessage: '', lastSuccessAt: new Date().toISOString() });
  return res;
}
let lastRetryable = '';

/** Engineer (ERPNext Employee) → Sales Person, read once per pass. */
class SalesPeople {
  private map: Map<string, string> | null = null;
  constructor(private readonly client: ErpnextClient) {}
  async forEmployee(employee: string): Promise<string> {
    if (!employee) return '';
    if (!this.map) {
      this.map = new Map();
      try {
        for await (const sp of this.client.list('Sales Person', ['name', 'employee', 'enabled'], [['employee', 'is', 'set']])) {
          if (sp.employee && sp.enabled !== 0) this.map.set(str(sp.employee), str(sp.name));
        }
      } catch {
        /* no access to Sales Person: the default is used */
      }
    }
    return this.map.get(employee) ?? '';
  }
}

async function log(db: Db, row: typeof erpWoSyncLog.$inferInsert) {
  await db.insert(erpWoSyncLog).values(row);
}

const norm = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'number' ? String(Number(v)) : String(v).replace(/\r\n/g, '\n').trim());
const VISIT_FIELDS = ['name', 'docstatus', 'customer', ...FSM_FIELDS];

async function pushOne(deps: WoDeps, client: ErpnextClient, s: WoSettings, people: SalesPeople, r: Row, p: Payload, hash: string): Promise<'created' | 'linked' | 'updated' | 'failed' | 'skipped' | 'conflicts'> {
  const { db } = deps;
  lastRetryable = '';
  const ticketId = Number(r.id);
  const customerId = Number(r.customer_id);
  const wo = str(r.ticket_no);
  let mvName = (r.erp_mv_name as string | null) ?? '';
  const attempt = Number(r.erp_attempts ?? 0) + 1;
  const insp = s.inspection!;
  const statusOnSubmit = insp.fields.custom_fsm_status.allowOnSubmit;

  const fail = async (err: unknown, operation: string) => {
    const retryable = err instanceof ErpnextWriteError ? err.retryable : !(err instanceof ErpnextError) || /reach|timeout|HTTP 5\d\d|429/i.test(String((err as Error).message));
    const message = err instanceof Error ? err.message : String(err);
    const wait = retryable ? Math.min(60, 2 ** Math.min(attempt - 1, 6)) : 0;
    const next = retryable ? new Date(Date.now() + wait * 60_000) : null;
    if (retryable) lastRetryable = message;
    await db.execute(sql`update tickets set erp_sync_status = 'failed', erp_sync_error = ${message}, erp_attempts = ${attempt},
      erp_next_retry_at = ${next ? next.toISOString() : null}::timestamptz, erp_attempt_hash = ${retryable ? null : hash} where id = ${ticketId}`);
    await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation, status: 'failed', sourceDoc: wo, destDoc: mvName, message: retryable ? `${message} — will retry in ${wait} min` : message, attempt, nextRetryAt: next });
    captureError({
      title: retryable ? 'ERPNext not reachable: Maintenance Visit sync failed' : 'ERPNext refused the Maintenance Visit',
      message: `${wo}: ${message}`,
      category: 'Integration',
      severity: retryable ? 'High' : 'Medium',
      source: 'Background Job',
      module: 'ERPNext Synchronization',
      operation: `wo-sync: ${operation}`,
      recordId: wo,
      retry: { kind: 'wo-sync', ticketId },
    });
    return 'failed' as const;
  };
  const block = async (status: 'skipped' | 'conflict', operation: string, message: string, dest = mvName) => {
    await db.execute(sql`update tickets set erp_sync_status = ${status}, erp_sync_error = ${message}, erp_attempt_hash = ${hash}, erp_next_retry_at = null where id = ${ticketId}`);
    await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation, status, sourceDoc: wo, destDoc: dest, message });
    return status === 'skipped' ? ('skipped' as const) : ('conflicts' as const);
  };

  // Validation before anything is written
  if (!p.std.customer) return block('skipped', 'skip', 'The customer has no ERPNext Customer ID. Sync customers from ERPNext (customers are never created from HelpDesk Pro).');
  if (p.invalid) return fail(new ErpnextWriteError(p.invalid, false), mvName ? 'update' : 'create');
  const salesPerson = (await people.forEmployee(p.purpose.employee)) || s.salesPerson;
  if (!salesPerson) return fail(new ErpnextWriteError('Set the default Sales Person in Settings → ERPNext Work Order Sync (Maintenance Visit needs one).', false), mvName ? 'update' : 'create');
  const { employee: _e, ...purposeBase } = p.purpose;
  const purposeRow: Row = { ...purposeBase, service_person: salesPerson };
  const notes = p.notes.length ? ` Not sent: ${p.notes.join('; ')}.` : '';

  try {
    let operation: 'created' | 'linked' | 'updated' = 'updated';
    let doc: Row | null = null;
    if (!mvName) {
      // Duplicate guard 1: a visit that already carries this work order's ID
      const byId: Row[] = [];
      for await (const d of client.list(MV, VISIT_FIELDS, [['custom_fsm_work_order_id', '=', p.custom.custom_fsm_work_order_id]])) byId.push(d);
      if (byId.length > 1) {
        const names = byId.map((d) => str(d.name)).join(', ');
        return block('conflict', 'conflict', `Several ERPNext visits carry work order ID ${str(r.id)} (${wo}): ${names}. Nothing was changed. Keep one (cancel or delete the others in ERPNext), then retry.`, names);
      }
      if (byId.length === 1) {
        const v = byId[0]!;
        const vNo = str(v.custom_fsm_work_order_no);
        if (vNo && vNo !== wo) return block('conflict', 'conflict', `Visit ${str(v.name)} carries ID ${str(r.id)} but number ${vNo} (this work order is ${wo}). Not linked — check it in ERPNext.`, str(v.name));
        if (str(v.customer) && str(v.customer) !== str(p.std.customer)) return block('conflict', 'conflict', `Visit ${str(v.name)} carries this work order's ID but is for customer ${str(v.customer)} (the work order is for ${str(p.std.customer)}). Not linked.`, str(v.name));
        mvName = str(v.name);
        await db.execute(sql`update tickets set erp_mv_name = ${mvName} where id = ${ticketId}`);
        await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation: 'link', status: 'success', sourceDoc: wo, destDoc: mvName, message: `Linked to the existing ERPNext visit ${mvName} (found by custom_fsm_work_order_id; no duplicate made).` });
        operation = 'linked';
      } else {
        // Duplicate guard 2: same visible number with another / no ID, or this work order's Zoho FSM ID
        const byNo: Row[] = [];
        for await (const d of client.list(MV, VISIT_FIELDS, [['custom_fsm_work_order_no', '=', wo]])) byNo.push(d);
        if (byNo.length) return block('conflict', 'conflict', `ERPNext visit ${byNo.map((d) => str(d.name)).join(', ')} already shows number ${wo} with ID "${str(byNo[0]!.custom_fsm_work_order_id)}". Not created — check whether it is the same job.`, byNo.map((d) => str(d.name)).join(', '));
        const fsmId = str(r.fsm_wo_id).trim();
        if (fsmId) {
          const byFsm: Row[] = [];
          for await (const d of client.list(MV, VISIT_FIELDS, [['custom_fsm_work_order_id', '=', fsmId]])) byFsm.push(d);
          if (byFsm.length) return block('conflict', 'conflict', `ERPNext visit ${byFsm.map((d) => str(d.name)).join(', ')} carries this work order's Zoho FSM ID ${fsmId}. Not created — it may be the same job.`, byFsm.map((d) => str(d.name)).join(', '));
        }
        const created = await client.insert(MV, { ...p.std, ...p.custom, purposes: [purposeRow] });
        mvName = str(created.name);
        if (!mvName) throw new ErpnextWriteError('ERPNext did not return the new visit number.', true);
        // Save the link at once: a crash after this still never makes a second visit
        await db.execute(sql`update tickets set erp_mv_name = ${mvName}, erp_docstatus = 0 where id = ${ticketId}`);
        await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation: 'create', status: 'success', sourceDoc: wo, destDoc: mvName, message: `Created ERPNext Maintenance Visit ${mvName}.${notes}`, sent: { ...p.std, ...p.custom, purposes: [purposeRow] } });
        doc = { ...p.std, ...p.custom, docstatus: 0, purposes: [purposeRow], name: mvName };
        operation = 'created';
      }
    }

    let skipNote = '';
    if (!doc || operation !== 'created') {
      try {
        doc = await client.getDoc(MV, mvName);
      } catch (err) {
        if (/HTTP 404/.test(String((err as Error).message))) {
          return fail(new ErpnextWriteError(`The ERPNext visit ${mvName} no longer exists (deleted in ERPNext). Use "Re-create" to make a new one.`, false), 'update');
        }
        throw err;
      }
      const docstatus = Number(doc.docstatus ?? 0);
      if (docstatus === 2) return fail(new ErpnextWriteError(`The ERPNext visit ${mvName} was cancelled in ERPNext, so it can't be updated. Amend it in ERPNext or use "Re-create".`, false), 'update');
      // Never re-point a visit to another work order
      if (str(doc.custom_fsm_work_order_id) && norm(doc.custom_fsm_work_order_id) !== norm(p.custom.custom_fsm_work_order_id)) {
        return block('conflict', 'conflict', `Visit ${mvName} now carries work order ID ${str(doc.custom_fsm_work_order_id)} in ERPNext, not ${str(r.id)}. Not updated — check it in ERPNext.`);
      }

      // Draft: every field we own. Submitted: only fields ERPNext allows after submit.
      const send: Row = docstatus === 0 ? { ...p.std, ...p.custom } : statusOnSubmit ? { custom_fsm_status: p.custom.custom_fsm_status } : {};
      // Conflict check: fields we own that someone changed in ERPNext since our last write
      const pushed = (r.erp_pushed as Row | null) ?? null;
      const previous: Row = {};
      if (pushed) {
        for (const [k, v] of Object.entries(send)) {
          if (!(k in pushed) || !(k.startsWith('custom_fsm_') || k === 'completion_status' || k === 'mntc_date')) continue;
          const erpNow = norm(doc[k]);
          if (erpNow !== norm(pushed[k]) && erpNow !== norm(v)) previous[k] = doc[k] ?? '';
        }
      }
      if (docstatus === 0) {
        const rows = Array.isArray(doc.purposes) ? (doc.purposes as Row[]) : [];
        send.purposes = rows.length ? [{ ...rows[0], ...purposeRow }, ...rows.slice(1)] : [purposeRow];
      }
      if (Object.keys(send).length) await client.update(MV, mvName, send);
      else skipNote = ` The visit is submitted and ERPNext does not allow changes to it (custom_fsm_status is not "Allow on Submit"); "${str(p.custom.custom_fsm_status)}" was not written.`;
      if (Object.keys(previous).length) {
        await log(db, {
          ticketId, customerId, direction: 'hdp_to_erp', operation: 'conflict', status: 'conflict', sourceDoc: wo, destDoc: mvName,
          message: `Changed in ERPNext since the last sync: ${Object.keys(previous).join(', ')}. HelpDesk Pro owns these fields, so its values were applied; the ERPNext values are kept here. Check and mark reviewed.`,
          sent: Object.fromEntries(Object.keys(previous).map((k) => [k, send[k]])), previous,
        });
      }
      doc = { ...doc, ...send };
    }

    // Submit when chosen (Resolved / Closed)
    let docstatus = Number(doc.docstatus ?? 0);
    let submitNote = '';
    if (p.submit && docstatus === 0) {
      try {
        await client.update(MV, mvName, { docstatus: 1 });
        docstatus = 1;
      } catch (err) {
        if (err instanceof ErpnextWriteError && err.retryable) throw err;
        submitNote = `Updated, but ERPNext refused to submit the visit: ${(err as Error).message}`;
      }
    }

    const prior = (r.erp_pushed as Row | null) ?? {};
    const pushedNow = docstatus === 0 || operation === 'created' ? { ...p.std, ...p.custom } : statusOnSubmit ? { ...prior, custom_fsm_status: p.custom.custom_fsm_status } : prior;
    if (submitNote) {
      await db.execute(sql`update tickets set erp_sync_status = 'failed', erp_sync_error = ${submitNote}, erp_attempts = ${attempt}, erp_next_retry_at = null,
        erp_attempt_hash = ${hash}, erp_pushed = ${JSON.stringify(pushedNow)}::jsonb, erp_docstatus = ${docstatus} where id = ${ticketId}`);
      await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation: 'submit', status: 'failed', sourceDoc: wo, destDoc: mvName, message: submitNote, attempt });
      return 'failed';
    }
    await db.execute(sql`update tickets set erp_sync_status = 'synced', erp_synced_at = now(), erp_sync_error = ${skipNote.trim()}, erp_attempts = 0, erp_next_retry_at = null,
      erp_payload_hash = ${hash}, erp_attempt_hash = null, erp_pushed = ${JSON.stringify(pushedNow)}::jsonb, erp_docstatus = ${docstatus} where id = ${ticketId}`);
    if (operation === 'updated' || operation === 'linked') {
      await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation: skipNote ? 'skip' : 'update', status: skipNote ? 'skipped' : 'success', sourceDoc: wo, destDoc: mvName, message: skipNote ? skipNote.trim() : `Updated ${mvName}${docstatus === 1 && p.submit ? ' (submitted)' : ''}.${notes}`, sent: p.custom });
    }
    if (p.submit && docstatus === 1 && Number(r.erp_docstatus ?? 0) !== 1) {
      await log(db, { ticketId, customerId, direction: 'hdp_to_erp', operation: 'submit', status: 'success', sourceDoc: wo, destDoc: mvName, message: `Submitted ${mvName}.` });
    }
    return operation;
  } catch (err) {
    return fail(err, mvName ? 'update' : 'create');
  }
}

// ---------------------------------------------------------------- one real test work order

type Step = { step: string; ok: boolean; detail: string };

/**
 * The controlled test: sync ONE work order (chosen by its number), run it again, then read the
 * visit back from ERPNext and check the three fields, the customer and that exactly one visit
 * carries the ID. The sync can be switched on only after this passed.
 */
export async function testOne(deps: WoDeps, rawNo: unknown, userId: number) {
  const { db } = deps;
  const s = await getWoSettings(db);
  const missing = readiness(s);
  if (missing.length) throw new HttpError(400, `Before the test: ${missing.join('; ')}.`);
  const no = String(rawNo ?? '').trim();
  if (!no) throw new HttpError(422, 'Enter the number of the test work order.', { workOrder: 'Enter the number of the test work order.' });
  const t = (await db.execute(sql`select t.id, t.ticket_no, t.status, t.erp_source, c.erpnext_id from tickets t join customers c on c.id = t.customer_id where t.ticket_no = ${no}`)).rows[0] as Row | undefined;
  if (!t) throw new HttpError(404, `No work order ${no}.`);
  if (t.erp_source !== 'helpdesk') throw new HttpError(422, `${no} came from ERPNext; pick a work order created in HelpDesk Pro.`);
  const ticketId = Number(t.id);
  await db.execute(sql`update tickets set erp_include = true where id = ${ticketId}`);

  const steps: Step[] = [];
  const first = await runWoSync(deps, { ticketId, force: true, test: true });
  let info = (await db.execute(sql`select erp_mv_name, erp_sync_status, erp_sync_error from tickets where id = ${ticketId}`)).rows[0] as Row;
  steps.push({ step: 'First sync', ok: info.erp_sync_status === 'synced' && !!info.erp_mv_name, detail: info.erp_sync_status === 'synced' ? `${first.created ? 'Created' : first.linked ? 'Linked to' : 'Updated'} ${str(info.erp_mv_name)}` : str(info.erp_sync_error) || first.stoppedBy || str(info.erp_sync_status) });
  const mvName = str(info.erp_mv_name);
  let passed = steps[0]!.ok;
  let visit: Row | null = null;
  if (passed) {
    const second = await runWoSync(deps, { ticketId, force: true, test: true });
    info = (await db.execute(sql`select erp_mv_name, erp_sync_status, erp_sync_error from tickets where id = ${ticketId}`)).rows[0] as Row;
    steps.push({ step: 'Second sync (same work order again)', ok: second.created === 0 && str(info.erp_mv_name) === mvName && info.erp_sync_status === 'synced', detail: second.created ? 'A second visit was created!' : `Updated the same visit ${str(info.erp_mv_name)}` });
    const client = new ErpnextClient(deps.erp, deps.fetchFn, deps.sleep);
    try {
      visit = await client.getDoc(MV, mvName);
      const expected = payloadOf((await payloadRows(db, s, deps.tz, ticketId))[0]!, s);
      for (const f of FSM_FIELDS) {
        steps.push({ step: `ERPNext ${f}`, ok: norm(visit[f]) === norm(expected.custom[f]), detail: `ERPNext has "${str(visit[f])}", expected "${str(expected.custom[f])}"` });
      }
      steps.push({ step: 'ERPNext customer', ok: str(visit.customer) === str(t.erpnext_id), detail: `ERPNext has "${str(visit.customer)}", the work order's customer is "${str(t.erpnext_id)}"` });
      const same: Row[] = [];
      for await (const d of client.list(MV, ['name'], [['custom_fsm_work_order_id', '=', expected.custom.custom_fsm_work_order_id]])) same.push(d);
      steps.push({ step: 'Visits carrying this ID', ok: same.length === 1, detail: `${same.length} (${same.map((d) => str(d.name)).join(', ')})` });
    } catch (err) {
      steps.push({ step: 'Read the visit back from ERPNext', ok: false, detail: (err as Error).message });
    }
    passed = steps.every((x) => x.ok);
  }
  const report = { workOrder: no, ticketId, mvName: mvName || null, url: mvName && deps.erp.url ? `${deps.erp.url}/app/maintenance-visit/${encodeURIComponent(mvName)}` : null, passed, steps, at: new Date().toISOString() };
  const cur = await getWoSettings(db);
  await writeJson(db, 'erp_wo_sync', { ...cur, testPassedAt: passed ? report.at : cur.testPassedAt, testTicketId: ticketId });
  await log(db, { ticketId, direction: 'hdp_to_erp', operation: 'test', status: passed ? 'success' : 'failed', sourceDoc: no, destDoc: mvName, message: `Test ${passed ? 'passed' : 'failed'}: ${steps.map((x) => `${x.ok ? '✓' : '✗'} ${x.step}`).join(' · ')}`, reviewedBy: userId, sent: { steps } });
  return report;
}

// ---------------------------------------------------------------- one work order: status, retry, re-create

export async function ticketSyncInfo(db: Db, ticketId: number, erpUrl: string) {
  const r = await db.execute(sql`select t.erp_mv_name, t.erp_sync_status, t.erp_synced_at, t.erp_sync_error, t.erp_next_retry_at, t.erp_source, t.erp_include, t.created_at, t.erp_docstatus
    from tickets t where t.id = ${ticketId}`);
  const t = r.rows[0] as Row | undefined;
  if (!t) return null;
  const s = await getWoSettings(db);
  const eligible = t.erp_source === 'helpdesk' && (!!t.erp_mv_name || !!t.erp_include || (!!s.syncFrom && new Date(t.created_at as string) >= new Date(s.syncFrom)));
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    enabled: s.enabled,
    eligible,
    mvName: (t.erp_mv_name as string | null) ?? null,
    url: t.erp_mv_name && erpUrl ? `${erpUrl}/app/maintenance-visit/${encodeURIComponent(String(t.erp_mv_name))}` : null,
    status: eligible ? ((t.erp_sync_status as string | null) ?? 'pending') : 'not-synced',
    syncedAt: iso(t.erp_synced_at),
    nextRetryAt: iso(t.erp_next_retry_at),
    error: eligible ? str(t.erp_sync_error) : '',
    submitted: t.erp_docstatus === 1,
    source: str(t.erp_source),
  };
}

/** Retry one work order now. recreate: the linked visit was deleted/cancelled in ERPNext — make a new one. */
export async function retryTicket(deps: WoDeps, ticketId: number, recreate = false) {
  const { db } = deps;
  if (recreate) {
    const r = await db.execute(sql`select erp_mv_name from tickets where id = ${ticketId}`);
    const old = (r.rows[0] as Row | undefined)?.erp_mv_name as string | null;
    await db.execute(sql`update tickets set erp_mv_name = null, erp_pushed = null, erp_docstatus = null where id = ${ticketId}`);
    await log(db, { ticketId, direction: 'hdp_to_erp', operation: 'link', status: 'success', sourceDoc: '', destDoc: old ?? '', message: `Link to ${old ?? '—'} removed for re-create.` });
  }
  await db.execute(sql`update tickets set erp_sync_status = case when erp_sync_status is null then null else 'pending' end, erp_next_retry_at = null where id = ${ticketId}`);
  return runWoSync(deps, { ticketId, force: true });
}

/** Retry every failed work order now (e.g. after fixing a setting). */
export async function retryFailed(deps: WoDeps) {
  await deps.db.execute(sql`update tickets set erp_sync_status = 'pending', erp_next_retry_at = null, erp_attempt_hash = null where erp_sync_status in ('failed', 'skipped')`);
  return runWoSync(deps);
}

// ---------------------------------------------------------------- initial sync (history)

function historySql(s: WoSettings, from?: string): SQL {
  const before = s.syncFrom ? sql`and t.created_at < ${s.syncFrom}::timestamptz` : sql``;
  const since = from ? sql`and t.created_at >= ${from}::date` : sql``;
  return sql`t.erp_source = 'helpdesk' and t.erp_mv_name is null and not t.erp_include ${before} ${since}`;
}

type PlanRow = {
  ticketId: number;
  workOrder: string;
  created: string;
  status: string;
  customer: string;
  customerErpId: string;
  action: 'create' | 'link' | 'skip' | 'blocked';
  group: 'create' | 'link' | 'missing-customer' | 'invalid-mapping' | 'duplicate' | 'validation-error';
  visit: string;
  note: string;
};

/**
 * What the initial sync would do — nothing is written anywhere. Reads ERPNext Customers and
 * Maintenance Visits once, and classifies every older work order:
 *   create · link (a visit carries its ID) · missing customer (no ERPNext ID) ·
 *   invalid mapping (customer not in ERPNext, visit of another customer / number) ·
 *   duplicate (2+ visits with the ID, same number with another ID, or its Zoho FSM ID) ·
 *   validation error (unmapped status, no company / Sales Person).
 */
export async function initialPlan(deps: WoDeps, from?: string) {
  const { db } = deps;
  const s = await getWoSettings(db);
  const r = await db.execute(sql`
    select t.id, t.ticket_no, t.status, t.created_at, t.fsm_wo_id, c.customer_name, c.erpnext_id, t.project_id,
      ct.customer_id as contact_customer, ct.erpnext_id as contact_erp, t.customer_id,
      (select e.erpnext_employee_id from service_calls sc join call_engineers ce on ce.call_id = sc.id join engineers e on e.id = ce.engineer_id
         where sc.ticket_id = t.id and sc.status <> 'Cancelled' and ce.is_lead order by sc.scheduled_date desc nulls last, sc.id desc limit 1) as lead_employee
    from tickets t join customers c on c.id = t.customer_id
      left join contacts ct on ct.id = t.contact_id
    where ${historySql(s, from)} order by t.id`);
  const rows = r.rows as Row[];
  const totals = (await db.execute(sql`select count(*) filter (where erp_source = 'helpdesk')::int as all_wo,
      count(*) filter (where erp_mv_name is not null)::int as linked from tickets`)).rows[0] as Row;

  const client = new ErpnextClient(deps.erp, deps.fetchFn, deps.sleep);
  const erpErrors: string[] = [];
  let customers: Map<string, boolean> | null = null;
  const byId = new Map<string, { name: string; customer: string; no: string }[]>();
  const byNo = new Map<string, { name: string; id: string }[]>();
  let erpVisits: number | null = null;
  let erpWithoutId = 0;
  let fieldsMissing = false;
  if (!client.isConfigured()) erpErrors.push('ERPNext is not configured.');
  else {
    try {
      customers = new Map();
      for await (const c of client.list('Customer', ['name', 'disabled'], [])) customers.set(str(c.name), Number(c.disabled ?? 0) === 1);
    } catch (err) {
      customers = null;
      erpErrors.push(`Customers: ${(err as Error).message}`);
    }
    try {
      erpVisits = 0;
      for await (const d of client.list(MV, ['name', 'customer', ...FSM_FIELDS], [])) {
        erpVisits++;
        const id = str(d.custom_fsm_work_order_id).trim();
        const no = str(d.custom_fsm_work_order_no).trim();
        if (!id) erpWithoutId++;
        else byId.set(id, [...(byId.get(id) ?? []), { name: str(d.name), customer: str(d.customer), no }]);
        if (no) byNo.set(no, [...(byNo.get(no) ?? []), { name: str(d.name), id }]);
      }
    } catch (err) {
      fieldsMissing = /custom_fsm|Unknown column|not permitted|417|DataError/i.test((err as Error).message);
      erpVisits = null;
      erpErrors.push(`Maintenance Visits: ${(err as Error).message}`);
    }
  }
  const people = new SalesPeople(client);
  const statusMap = effectiveStatusMap(s);
  const settingsProblem = !s.inspection ? 'Run Check ERPNext first.' : !s.company ? 'No ERPNext company chosen in Setup.' : '';

  const plan: PlanRow[] = [];
  const byStatus: Record<string, number> = {};
  const hdpIds = new Set<string>();
  for (const t of rows) {
    const wo = str(t.ticket_no);
    const id = String(t.id);
    hdpIds.add(id);
    byStatus[str(t.status)] = (byStatus[str(t.status)] ?? 0) + 1;
    const cust = str(t.erpnext_id);
    const found = byId.get(id) ?? [];
    const sameNo = (byNo.get(wo) ?? []).filter((v) => v.id !== id);
    const fsmId = str(t.fsm_wo_id).trim();
    const fsmVisits = fsmId ? (byId.get(fsmId) ?? []) : [];
    const warn: string[] = [];
    if (t.contact_customer && Number(t.contact_customer) !== Number(t.customer_id)) warn.push('contact belongs to another customer (not sent)');
    else if (t.contact_customer && !t.contact_erp) warn.push('contact is not from ERPNext (mobile sent as text)');
    if (t.project_id && !s.inspection?.standard.project) warn.push('project not sent (no Project field on Maintenance Visit)');
    const base = { ticketId: Number(t.id), workOrder: wo, created: new Date(t.created_at as string).toISOString(), status: str(t.status), customer: str(t.customer_name), customerErpId: cust };
    const add = (action: PlanRow['action'], group: PlanRow['group'], visit: string, note: string) => plan.push({ ...base, action, group, visit, note: [note, ...warn].filter(Boolean).join('; ') });
    if (!cust) add('skip', 'missing-customer', '', 'Customer has no ERPNext ID');
    else if (customers && !customers.has(cust)) add('blocked', 'invalid-mapping', '', `ERPNext has no Customer "${cust}" (renamed or deleted?)`);
    else if (found.length > 1) add('blocked', 'duplicate', found.map((f) => f.name).join(', '), `${found.length} ERPNext visits carry this work order ID`);
    else if (found.length === 1 && found[0]!.no && found[0]!.no !== wo) add('blocked', 'invalid-mapping', found[0]!.name, `Visit ${found[0]!.name} carries this ID but number ${found[0]!.no}`);
    else if (found.length === 1 && found[0]!.customer && found[0]!.customer !== cust) add('blocked', 'invalid-mapping', found[0]!.name, `Visit ${found[0]!.name} is for customer ${found[0]!.customer}, the work order for ${cust}`);
    else if (!found.length && sameNo.length) add('blocked', 'duplicate', sameNo.map((v) => v.name).join(', '), `Visit ${sameNo.map((v) => v.name).join(', ')} already shows number ${wo} with another ID`);
    else if (!found.length && fsmVisits.length) add('blocked', 'duplicate', fsmVisits.map((v) => v.name).join(', '), `Visit ${fsmVisits.map((v) => v.name).join(', ')} carries this work order's Zoho FSM ID ${fsmId}`);
    else if (settingsProblem) add('blocked', 'validation-error', found[0]?.name ?? '', settingsProblem);
    else if (!statusMap[str(t.status)]) add('blocked', 'validation-error', found[0]?.name ?? '', `Status "${str(t.status)}" has no ERPNext status chosen`);
    else if (!((await people.forEmployee(str(t.lead_employee))) || s.salesPerson)) add('blocked', 'validation-error', found[0]?.name ?? '', 'No Sales Person: the engineer has none in ERPNext and no default is set');
    else if (found.length === 1) add('link', 'link', found[0]!.name, 'Visit already carries this work order ID');
    else add('create', 'create', '', customers?.get(cust) ? 'Note: the ERPNext Customer is disabled' : '');
  }
  // ERPNext visits whose ID is not a HelpDesk work order (made in ERPNext, Zoho FSM IDs, …)
  const allIds = new Set((await db.execute(sql`select id::text as id from tickets`)).rows.map((x) => str((x as Row).id)));
  const fsmIds = new Set((await db.execute(sql`select fsm_wo_id from tickets where fsm_wo_id <> ''`)).rows.map((x) => str((x as Row).fsm_wo_id).trim()));
  const orphans = [...byId.entries()].filter(([id]) => !allIds.has(id)).map(([id, v]) => ({ workOrderId: id, zohoFsmId: fsmIds.has(id), visits: v.map((x) => x.name) }));
  const dupInErp = [...byId.entries()].filter(([, v]) => v.length > 1).map(([id, v]) => ({ workOrderId: id, visits: v.map((x) => x.name) }));
  const count = (g: PlanRow['group']) => plan.filter((p) => p.group === g).length;
  const sample = (g: PlanRow['group']) => plan.filter((p) => p.group === g).slice(0, 20);
  const dates = rows.map((t) => new Date(t.created_at as string).getTime());
  return {
    settings: { company: s.company, salesPerson: s.salesPerson, syncFrom: s.syncFrom, checked: !!s.inspection?.ok },
    scope: { from: from ?? null, oldest: dates.length ? new Date(Math.min(...dates)).toISOString() : null, newest: dates.length ? new Date(Math.max(...dates)).toISOString() : null, byStatus },
    metrics: {
      totalWorkOrders: Number(totals.all_wo),
      alreadyLinked: Number(totals.linked),
      inScope: rows.length,
      existingErpRecords: erpVisits,
      matching: count('link') + Number(totals.linked),
      toCreate: count('create'),
      toUpdate: count('link'),
      unmatchedErp: erpWithoutId + orphans.length,
      duplicateCandidates: count('duplicate') + dupInErp.filter((d) => !hdpIds.has(d.workOrderId)).length,
      missingCustomers: count('missing-customer'),
      invalidMappings: count('invalid-mapping'),
      validationErrors: count('validation-error'),
      withWarnings: plan.filter((p) => /\(not sent\)|as text\)/.test(p.note)).length,
    },
    samples: { create: sample('create'), link: sample('link'), duplicate: sample('duplicate'), missingCustomer: sample('missing-customer'), invalidMapping: sample('invalid-mapping'), validationError: sample('validation-error') },
    erpnext: { visitsWithoutWorkOrder: erpWithoutId, orphans: orphans.slice(0, 50), duplicates: dupInErp.slice(0, 50), fieldsMissing, errors: erpErrors },
    plan,
  };
}

/** Preview for the screen (the full row list goes to the CSV). */
export async function initialPreview(deps: WoDeps, from?: string) {
  const { plan: _plan, ...rest } = await initialPlan(deps, from);
  return rest;
}

/** The whole preview as CSV: one row per older work order, with the planned action and why. */
export async function initialPreviewCsv(deps: WoDeps, from?: string) {
  const p = await initialPlan(deps, from);
  const q = (v: unknown) => {
    const t = str(v).replace(/^([=+\-@])/, "'$1"); // no spreadsheet formulas
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const m = p.metrics;
  const head = [
    ['HelpDesk Pro → ERPNext initial sync preview', new Date().toISOString()],
    ['Total HelpDesk Pro work orders', m.totalWorkOrders],
    ['Already linked to an ERPNext visit', m.alreadyLinked],
    ['Older work orders in this preview', m.inScope],
    ['Existing ERPNext Maintenance Visits', m.existingErpRecords ?? 'not read'],
    ['Matching records', m.matching],
    ['Records to create', m.toCreate],
    ['Records to update (link)', m.toUpdate],
    ['Unmatched ERPNext visits', m.unmatchedErp],
    ['Duplicate candidates', m.duplicateCandidates],
    ['Missing customers', m.missingCustomers],
    ['Invalid mappings', m.invalidMappings],
    ['Validation errors', m.validationErrors],
    ['Rows with warnings', m.withWarnings],
    [],
    ['Work order', 'Work order ID', 'Created', 'Status', 'Customer', 'ERPNext customer ID', 'Planned action', 'Group', 'ERPNext visit', 'Notes'],
  ];
  const body = p.plan.map((r) => [r.workOrder, r.ticketId, r.created.slice(0, 10), r.status, r.customer, r.customerErpId, r.action, r.group, r.visit, r.note]);
  return [...head, ...body].map((row) => row.map(q).join(',')).join('\r\n') + '\r\n';
}

/** Approve the old work orders for sending; the worker then sends them in batches. */
export async function initialConfirm(deps: WoDeps, userId: number, from?: string) {
  const { db } = deps;
  const s = await getWoSettings(db);
  if (!s.enabled) throw new HttpError(400, 'Switch the sync on first.');
  const r = await db.execute(sql`update tickets t set erp_include = true, erp_sync_status = 'pending' where ${historySql(s, from)} returning t.id`);
  const n = r.rows.length;
  await log(db, { direction: 'hdp_to_erp', operation: 'initial', status: 'success', message: `Initial sync approved: ${n} older work orders${from ? ` from ${from}` : ''} will be sent to ERPNext (existing visits are linked, never duplicated).`, reviewedBy: userId });
  return { approved: n };
}

// ---------------------------------------------------------------- health + log

export async function woHealth(db: Db) {
  const s = await getWoSettings(db);
  const st = await getWoState(db);
  const c = await db.execute(sql`select
      count(*) filter (where t.erp_sync_status = 'synced')::int as synced,
      count(*) filter (where (${eligibleSql(s)}) and (t.erp_sync_status is null or t.erp_sync_status = 'pending'))::int as pending,
      count(*) filter (where t.erp_sync_status = 'failed')::int as failed,
      count(*) filter (where t.erp_sync_status = 'skipped')::int as skipped,
      count(*) filter (where t.erp_sync_status = 'conflict')::int as blocked,
      count(*) filter (where t.erp_mv_name is not null)::int as linked
    from tickets t`);
  const l = await db.execute(sql`select
      count(*) filter (where operation = 'create' and status = 'success')::int as created,
      count(*) filter (where operation = 'update' and status = 'success')::int as updated,
      count(*) filter (where operation = 'link' and status = 'success' and source_doc <> '')::int as duplicates_prevented,
      count(*) filter (where status = 'conflict' and reviewed_at is null)::int as conflicts_open
    from erp_wo_sync_log where direction = 'hdp_to_erp'`);
  return {
    settings: s,
    state: st,
    counts: { ...(c.rows[0] as Row), ...(l.rows[0] as Row) },
    fieldMap: FIELD_MAP,
    statuses: [...TICKET_STATUSES],
    statusMap: effectiveStatusMap(s),
    statusOptions: statusOptions(s),
    unmapped: s.inspection ? unmapped(s) : [],
    readiness: readiness(s),
  };
}

export async function woLog(db: Db, q: Record<string, unknown>) {
  const page = Math.max(1, Number(q.page) || 1);
  const size = 30;
  const conds: SQL[] = [];
  if (typeof q.status === 'string' && q.status) conds.push(q.status === 'open-conflict' ? sql`l.status = 'conflict' and l.reviewed_at is null` : sql`l.status = ${q.status}`);
  if (typeof q.direction === 'string' && q.direction) conds.push(sql`l.direction = ${q.direction}`);
  if (q.customerId && Number(q.customerId)) conds.push(sql`l.customer_id = ${Number(q.customerId)}`);
  if (typeof q.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) conds.push(sql`l.created_at >= ${q.from}::date`);
  if (typeof q.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) conds.push(sql`l.created_at < ${q.to}::date + 1`);
  if (typeof q.q === 'string' && q.q.trim()) conds.push(sql`(l.source_doc ilike ${`%${q.q.trim()}%`} or l.dest_doc ilike ${`%${q.q.trim()}%`})`);
  const where = conds.length ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
  const total = Number(((await db.execute(sql`select count(*)::int as n from erp_wo_sync_log l ${where}`)).rows[0] as Row).n);
  const rows = await db.execute(sql`select l.*, c.customer_name, t.status as wo_status, t.erp_sync_status as wo_sync
    from erp_wo_sync_log l left join customers c on c.id = l.customer_id left join tickets t on t.id = l.ticket_id
    ${where} order by l.id desc limit ${size} offset ${(page - 1) * size}`);
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return {
    total,
    page,
    pageSize: size,
    items: (rows.rows as Row[]).map((r) => ({
      id: Number(r.id),
      ticketId: r.ticket_id === null ? null : Number(r.ticket_id),
      customerId: r.customer_id === null ? null : Number(r.customer_id),
      customerName: r.customer_name ?? null,
      direction: r.direction,
      operation: r.operation,
      status: r.status,
      sourceDoc: r.source_doc,
      destDoc: r.dest_doc,
      message: r.message,
      attempt: r.attempt,
      nextRetryAt: iso(r.next_retry_at),
      sent: r.sent ?? null,
      previous: r.previous ?? null,
      reviewedAt: iso(r.reviewed_at),
      createdAt: iso(r.created_at),
      woSync: r.wo_sync ?? null,
    })),
  };
}

export async function reviewConflict(db: Db, id: number, userId: number) {
  const r = await db.update(erpWoSyncLog).set({ reviewedAt: new Date(), reviewedBy: userId }).where(and(eq(erpWoSyncLog.id, id), eq(erpWoSyncLog.status, 'conflict'))).returning({ id: erpWoSyncLog.id });
  if (!r.length) throw new HttpError(404, 'No such conflict.');
  return { ok: true };
}

// ---------------------------------------------------------------- background trigger

let kickFn: (() => void) | null = null;
/** server.ts installs the debounced runner; tests leave it unset (they run passes themselves). */
export function setWoSyncKick(fn: (() => void) | null) {
  kickFn = fn;
}
/** Called after any change to work orders, visits, reports or feedback. */
export function kickWoSync() {
  kickFn?.();
}
