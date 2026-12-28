/**
 * ERPNext Delivery Note → HelpDesk Pro Asset import (one way, read-only on ERPNext).
 *
 *  - only submitted, non-return Delivery Notes (docstatus 1, is_return 0)
 *  - serialized row: one asset per serial (row serial_no text and v15 Serial and Batch Bundle)
 *  - non-serialized row: one asset per Delivery Note row, with its quantity (no invented serials)
 *  - duplicate key: Delivery Note Item row ID + serial (removed assets count, so they are not re-created)
 *  - a serial already on another asset: same customer → linked (ERPNext fields filled in), another customer → attention
 *  - re-import refreshes only the ERPNext fields; site, floor, location, status, category, brand, model,
 *    warranty, AMC, remarks and the asset name set in HelpDesk Pro are never overwritten
 *  - site: shipping address → customer address on the note → the customer's first active site
 *  - nothing is written to ERPNext
 */
import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { appSettings, assets, customers, erpDnAssetLog, sites } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { captureError, cleanStack } from '../errors/capture.js';
import { activeOptions } from '../options/options.service.js';
import type { ErpnextSettings } from '../config.js';
import { ErpnextClient, ErpnextError, type FetchFn } from './client.js';

type Row = Record<string, unknown>;
export type DnDeps = { db: Db; erp: ErpnextSettings; fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> };

export const DN_SOURCE = 'ERPNext Delivery Note';

export type DnSettings = {
  groupMap: Record<string, string>; // ERPNext Item Group → HelpDesk Pro asset category
  fromDate: string | null; // only Delivery Notes posted on/after this date
  scheduleOn: boolean; // import newly submitted Delivery Notes every 30 minutes
  testPassedAt: string | null;
  testDn: string | null;
  watermark: string | null; // ERPNext "modified" of the newest Delivery Note seen by the schedule
};
type DnState = { running: boolean; runId: string | null; startedAt: string | null; finishedAt: string | null; progress: string; last: Summary | null; error: string };
const DEFAULTS: DnSettings = { groupMap: {}, fromDate: null, scheduleOn: false, testPassedAt: null, testDn: null, watermark: null };
const STATE0: DnState = { running: false, runId: null, startedAt: null, finishedAt: null, progress: '', last: null, error: '' };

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
export const getDnSettings = (db: Db) => readJson<DnSettings>(db, 'erp_dn_assets', DEFAULTS);
const getState = (db: Db) => readJson<DnState>(db, 'erp_dn_assets_state', STATE0);
const setState = async (db: Db, patch: Partial<DnState>) => writeJson(db, 'erp_dn_assets_state', { ...(await getState(db)), ...patch });

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v)).trim();
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const tokens = (text: unknown) => [...new Set(str(text).split(/[\n,]+/).map((x) => x.trim()).filter(Boolean))];

// ---- Reading ERPNext ------------------------------------------------------------------

export type DnLine = {
  dnItem: string; itemCode: string; itemName: string; description: string; itemGroup: string; qty: number | null; uom: string; warehouse: string;
  serials: string[]; batch: string; salesOrder: string; project: string; hasSerialNo: boolean | null; brand: string; warrantyDays: number | null; itemMissing: boolean;
};
export type DnDoc = {
  name: string; customer: string; customerName: string; postingDate: string; project: string; company: string; shippingAddress: string; customerAddress: string;
  docstatus: number; isReturn: boolean; lines: DnLine[];
};

class Reader {
  private items = new Map<string, Promise<Row | null>>();
  constructor(readonly client: ErpnextClient) {}
  private async soft(doctype: string, name: string): Promise<Row | null> {
    try {
      return await this.client.getDoc(doctype, name);
    } catch (e) {
      if (e instanceof ErpnextError && /HTTP 404/.test(e.message)) return null;
      throw explain(e, doctype);
    }
  }
  item(code: string) {
    if (!this.items.has(code)) this.items.set(code, this.soft('Item', code));
    return this.items.get(code)!;
  }
  async dn(name: string): Promise<DnDoc | null> {
    const d = await this.soft('Delivery Note', name);
    if (!d) return null;
    const lines: DnLine[] = [];
    for (const r of (d.items as Row[] | undefined) ?? []) {
      const code = str(r.item_code);
      const item = code ? await this.item(code) : null;
      const serials = tokens(r.serial_no);
      const batches = new Set(tokens(r.batch_no));
      if (str(r.serial_and_batch_bundle)) {
        const b = await this.soft('Serial and Batch Bundle', str(r.serial_and_batch_bundle));
        for (const e of (b?.entries as Row[] | undefined) ?? []) {
          if (str(e.serial_no) && !serials.includes(str(e.serial_no))) serials.push(str(e.serial_no));
          if (str(e.batch_no)) batches.add(str(e.batch_no));
        }
      }
      lines.push({
        dnItem: str(r.name),
        itemCode: code,
        itemName: str(r.item_name) || str(item?.item_name),
        description: str(r.description) || str(item?.description),
        itemGroup: str(r.item_group) || str(item?.item_group),
        qty: num(r.qty),
        uom: str(r.uom) || str(r.stock_uom),
        warehouse: str(r.warehouse),
        serials,
        batch: [...batches].join(', '),
        salesOrder: str(r.against_sales_order),
        project: str(r.project),
        hasSerialNo: item ? Number(item.has_serial_no) === 1 : null,
        brand: str(r.brand) || str(item?.brand),
        warrantyDays: num(item?.warranty_period),
        itemMissing: !!code && !item,
      });
    }
    return {
      name: str(d.name) || name,
      customer: str(d.customer),
      customerName: str(d.customer_name),
      postingDate: str(d.posting_date),
      project: str(d.project),
      company: str(d.company),
      shippingAddress: str(d.shipping_address_name),
      customerAddress: str(d.customer_address),
      docstatus: Number(d.docstatus ?? 0),
      isReturn: Number(d.is_return ?? 0) === 1,
      lines,
    };
  }
  /** Names of submitted, non-return Delivery Notes, page by page. */
  async *names(opts: { fromDate?: string | null; customer?: string; modifiedAfter?: string | null }) {
    const filters: unknown[] = [['docstatus', '=', 1], ['is_return', '=', 0]];
    if (opts.fromDate) filters.push(['posting_date', '>=', opts.fromDate]);
    if (opts.customer) filters.push(['customer', '=', opts.customer]);
    if (opts.modifiedAfter) filters.push(['modified', '>', opts.modifiedAfter]);
    try {
      for await (const r of this.client.list('Delivery Note', ['name', 'modified'], filters, 'modified asc')) yield { name: str(r.name), modified: str(r.modified) };
    } catch (e) {
      throw explain(e, 'Delivery Note');
    }
  }
}

function explain(e: unknown, doctype: string): HttpError {
  const m = e instanceof Error ? e.message : String(e);
  if (/HTTP 40[13]/.test(m)) return new HttpError(502, `ERPNext permission denied for ${doctype}. Give the HelpDesk Pro API user Read on ${doctype}.`);
  if (/not configured/i.test(m)) return new HttpError(503, m);
  return new HttpError(502, `ERPNext is not reachable: ${m.slice(0, 200)}`);
}

// ---- Planning ------------------------------------------------------------------------

export type Action = 'create' | 'link' | 'update' | 'existing' | 'skipped' | 'attention';
export type PlanItem = {
  action: Action; message: string; deliveryNote: string; postingDate: string; dnItem: string; itemCode: string; itemName: string; serialNo: string; qty: number | null;
  erpCustomer: string; customerName: string; customerId: number | null; siteId: number | null; siteName: string; assetId: number | null; assetCode: string;
  category: string; line: DnLine; dn: DnDoc;
};

/** ERPNext-owned values of an asset (refreshed on every import). */
function erpValues(dn: DnDoc, l: DnLine) {
  return {
    itemName: l.itemName.slice(0, 200),
    itemGroup: l.itemGroup.slice(0, 140),
    description: l.description,
    batchNo: l.batch.slice(0, 140),
    deliveredQty: l.qty,
    uom: l.uom.slice(0, 40),
    erpDeliveryNote: dn.name,
    erpDnItem: l.dnItem,
    deliveryDate: isDate(dn.postingDate) ? dn.postingDate : null,
    erpProject: (l.project || dn.project).slice(0, 140),
    erpnextItemCode: l.itemCode.slice(0, 140),
    erpnextSo: l.salesOrder.slice(0, 140),
  };
}
type ErpValues = ReturnType<typeof erpValues>;
const KEYS = Object.keys(erpValues({ name: '', postingDate: '', project: '' } as DnDoc, { itemName: '', itemGroup: '', description: '', batch: '', qty: null, uom: '', dnItem: '', itemCode: '', salesOrder: '', project: '' } as unknown as DnLine)) as (keyof ErpValues)[];
const norm = (v: unknown) => (v === null || v === undefined ? '' : String(v));
function changed(cur: Record<string, unknown>, next: ErpValues) {
  return KEYS.filter((k) => {
    if (k === 'deliveredQty') return (cur[k] === null ? null : Number(cur[k])) !== (next[k] === null ? null : Number(next[k]));
    return norm(cur[k]) !== norm(next[k]);
  });
}

async function siteFor(db: Db, customerId: number, dn: DnDoc) {
  for (const addr of [dn.shippingAddress, dn.customerAddress].filter(Boolean)) {
    const [s] = await db
      .select({ id: sites.id, siteName: sites.siteName })
      .from(sites)
      .where(and(eq(sites.customerId, customerId), eq(sites.erpnextAddressId, addr), isNull(sites.deletedAt)))
      .limit(1);
    if (s) return { ...s, how: addr === dn.shippingAddress ? 'shipping address' : 'customer address' };
  }
  const [s] = await db
    .select({ id: sites.id, siteName: sites.siteName })
    .from(sites)
    .where(and(eq(sites.customerId, customerId), eq(sites.status, 'Active'), isNull(sites.deletedAt)))
    .orderBy(asc(sites.id))
    .limit(1);
  return s ? { ...s, how: "customer's main site" } : null;
}

export async function planDn(db: Db, dn: DnDoc, s: DnSettings, categories: string[]): Promise<PlanItem[]> {
  const out: PlanItem[] = [];
  const [cust] = dn.customer
    ? await db.select({ id: customers.id, name: customers.customerName }).from(customers).where(and(eq(customers.erpnextId, dn.customer), isNull(customers.deletedAt))).limit(1)
    : [];
  const site = cust ? await siteFor(db, cust.id, dn) : null;
  const header = (l: DnLine, serial: string): PlanItem => ({
    action: 'attention', message: '', deliveryNote: dn.name, postingDate: dn.postingDate, dnItem: l.dnItem, itemCode: l.itemCode, itemName: l.itemName, serialNo: serial,
    qty: serial ? 1 : l.qty, erpCustomer: dn.customer, customerName: cust?.name ?? dn.customerName, customerId: cust?.id ?? null, siteId: site?.id ?? null,
    siteName: site ? `${site.siteName} (${site.how})` : '', assetId: null, assetCode: '', category: s.groupMap[l.itemGroup] && categories.includes(s.groupMap[l.itemGroup]!) ? s.groupMap[l.itemGroup]! : 'Other', line: l, dn,
  });
  const dnProblem =
    dn.docstatus !== 1 ? `Delivery Note ${dn.name} is not submitted (docstatus ${dn.docstatus}).` :
    dn.isReturn ? `Delivery Note ${dn.name} is a return.` :
    !dn.customer ? `Delivery Note ${dn.name} has no customer.` :
    !cust ? `Customer ${dn.customer} (${dn.customerName}) is not in HelpDesk Pro. Run the customer sync first.` :
    !site ? `${cust.name} has no site in HelpDesk Pro. Add a site, then import again.` :
    !dn.lines.length ? `Delivery Note ${dn.name} has no items.` : '';

  for (const l of dn.lines) {
    const units = l.serials.length ? l.serials : [''];
    for (const serial of units) {
      const p = header(l, serial);
      out.push(p);
      if (dnProblem) { p.message = dnProblem; continue; }
      if (!l.itemCode) { p.message = `Row ${l.dnItem} has no item code.`; continue; }
      if (!l.dnItem) { p.message = 'The Delivery Note row has no ID.'; continue; }
      if (!serial && l.hasSerialNo) { p.message = `${l.itemCode} is a serialized item in ERPNext, but this Delivery Note row has no serial number.`; continue; }
      if (serial.length > 80) { p.message = `Serial number longer than 80 characters: ${serial.slice(0, 40)}…`; continue; }

      // 1. This Delivery Note row (+ serial) already imported? Removed assets count too.
      const [own] = await db
        .select()
        .from(assets)
        .where(and(eq(assets.erpDnItem, l.dnItem), sql`lower(${assets.serialNo}) = lower(${serial})`))
        .limit(1);
      if (own) {
        p.assetId = own.id;
        p.assetCode = own.assetCode;
        if (own.deletedAt) { p.action = 'skipped'; p.message = `${own.assetCode} was removed in HelpDesk Pro; not re-created.`; continue; }
        if (own.customerId !== cust!.id) { p.message = `${own.assetCode} belongs to another customer in HelpDesk Pro. Check before importing.`; continue; }
        const diff = changed(own as unknown as Record<string, unknown>, erpValues(dn, l));
        p.action = diff.length ? 'update' : 'existing';
        p.message = diff.length ? `ERPNext changed: ${diff.join(', ')}.` : 'Already imported, nothing changed.';
        continue;
      }
      // 2. The serial is already on another asset (entered by hand, or from another Delivery Note)
      if (serial) {
        const others = await db
          .select({ id: assets.id, code: assets.assetCode, customerId: assets.customerId, dn: assets.erpDeliveryNote, deletedAt: assets.deletedAt })
          .from(assets)
          .where(and(sql`lower(${assets.serialNo}) = lower(${serial})`, isNull(assets.deletedAt)));
        if (others.length > 1) { p.message = `Serial ${serial} is on ${others.length} assets (${others.map((o) => o.code).join(', ')}). Resolve the duplicate first.`; continue; }
        const o = others[0];
        if (o) {
          p.assetId = o.id;
          p.assetCode = o.code;
          if (o.customerId !== cust!.id) { p.message = `Serial ${serial} is already registered as ${o.code} for another customer.`; continue; }
          if (o.dn && o.dn !== dn.name) { p.message = `Serial ${serial} was already imported as ${o.code} from Delivery Note ${o.dn}.`; continue; }
          p.action = 'link';
          p.message = `Serial already registered as ${o.code}; the Delivery Note details will be added to it.`;
          continue;
        }
      }
      // 3. Same serial twice in this plan (e.g. typed twice in ERPNext)
      if (serial && out.some((x) => x !== p && x.action === 'create' && x.serialNo.toLowerCase() === serial.toLowerCase())) {
        p.action = 'skipped';
        p.message = `Serial ${serial} appears twice in the Delivery Notes; imported once.`;
        continue;
      }
      p.action = 'create';
      const notes = [];
      if (l.serials.length && l.qty !== null && l.serials.length !== l.qty) notes.push(`row quantity ${l.qty}, ${l.serials.length} serial numbers`);
      if (l.itemMissing) notes.push(`item ${l.itemCode} not found in ERPNext (row details used)`);
      if (!s.groupMap[l.itemGroup]) notes.push(`item group "${l.itemGroup || '—'}" not mapped → category Other`);
      p.message = notes.join('; ');
    }
  }
  return out;
}

// ---- Applying -----------------------------------------------------------------------

export type Summary = { runId: string; mode: string; deliveryNotes: number; eligible: number; created: number; linked: number; updated: number; existing: number; skipped: number; attention: number; failed: number; errors: string[] };
const emptySummary = (runId: string, mode: string): Summary => ({ runId, mode, deliveryNotes: 0, eligible: 0, created: 0, linked: 0, updated: 0, existing: 0, skipped: 0, attention: 0, failed: 0, errors: [] });

async function applyItem(db: Db, p: PlanItem, mode: string, runId: string, userId: number | null, sum: Summary) {
  const log = (action: string, message: string, assetId = p.assetId) =>
    db.insert(erpDnAssetLog).values({ runId, mode, deliveryNote: p.deliveryNote, dnItem: p.dnItem, itemCode: p.itemCode, serialNo: p.serialNo, erpCustomer: p.erpCustomer, customerId: p.customerId, assetId, action, message, byUser: userId });
  const v = erpValues(p.dn, p.line);
  try {
    if (p.action === 'create') {
      const warrantyEnd = p.line.warrantyDays && v.deliveryDate ? addDays(v.deliveryDate, p.line.warrantyDays) : null;
      const [row] = await db
        .insert(assets)
        .values({
          ...v, customerId: p.customerId!, siteId: p.siteId!, category: p.category as never, brand: p.line.brand.slice(0, 80), modelNo: '', serialNo: p.serialNo,
          assetName: v.itemName, source: DN_SOURCE, warrantyEnd, status: 'Active', erpSyncedAt: new Date(), createdBy: userId ?? undefined, updatedBy: userId ?? undefined,
        })
        .returning({ id: assets.id, code: assets.assetCode });
      sum.created++;
      await log('created', `${row!.code} created${p.message ? ` (${p.message})` : ''}.`, row!.id);
    } else if (p.action === 'link' || p.action === 'update') {
      await db.update(assets).set({ ...v, erpSyncedAt: new Date(), updatedBy: userId ?? undefined, updatedAt: new Date() }).where(eq(assets.id, p.assetId!));
      if (p.action === 'link') sum.linked++;
      else sum.updated++;
      await log(p.action === 'link' ? 'linked' : 'updated', p.message);
    } else if (p.action === 'existing') {
      sum.existing++;
    } else if (p.action === 'skipped') {
      sum.skipped++;
      await log('skipped', p.message);
    } else {
      sum.attention++;
      await log('attention', p.message);
    }
  } catch (e) {
    const constraint = (e as { cause?: { constraint?: string } }).cause?.constraint;
    const msg = constraint === 'assets_dn_row_serial' ? 'Already imported (by another run at the same moment).' : constraint === 'assets_serial_per_brand' ? `Serial ${p.serialNo} is already registered for this brand.` : e instanceof Error ? e.message.slice(0, 300) : String(e);
    sum.failed++;
    sum.errors.push(`${p.deliveryNote} / ${p.itemCode}${p.serialNo ? ` / ${p.serialNo}` : ''}: ${msg}`);
    await log('failed', msg);
    captureError({ title: 'Asset import failed for a delivered item', message: `${p.deliveryNote} / ${p.itemCode}${p.serialNo ? ` / ${p.serialNo}` : ''}: ${msg}`, category: 'Integration', severity: 'Medium', source: mode === 'test' ? 'API' : 'Background Job', module: 'Assets', operation: 'dn-import: item', recordId: p.deliveryNote, userId, retry: { kind: 'dn-import', deliveryNote: p.deliveryNote } });
  }
}

const client = (d: DnDeps) => new ErpnextClient(d.erp, d.fetchFn, d.sleep);

// ---- Preview -------------------------------------------------------------------------

export async function preview(d: DnDeps, raw: { customerId?: number | null; limit?: number }) {
  const s = await getDnSettings(d.db);
  const cats = (await activeOptions(d.db)).assetCategories ?? [];
  const rd = new Reader(client(d));
  const erpCustomer = raw.customerId ? await erpIdOf(d.db, raw.customerId) : undefined;
  const items: PlanItem[] = [];
  let notes = 0;
  const limit = Math.min(Math.max(raw.limit ?? 5000, 1), 20000);
  for await (const n of rd.names({ fromDate: s.fromDate, customer: erpCustomer })) {
    const dn = await rd.dn(n.name);
    if (!dn) continue;
    notes++;
    items.push(...(await planDn(d.db, dn, s, cats)));
    if (notes >= limit) break;
  }
  const c = (a: Action) => items.filter((x) => x.action === a).length;
  const sample = (a: Action[]) => items.filter((x) => a.includes(x.action)).slice(0, 100).map(view);
  return {
    fromDate: s.fromDate,
    capped: notes >= limit,
    metrics: {
      deliveryNotes: notes,
      eligible: items.length,
      toCreate: c('create'),
      existing: c('existing') + c('update') + c('link'),
      toUpdate: c('update'),
      toLink: c('link'),
      skipped: c('skipped'),
      attention: c('attention'),
    },
    samples: { create: sample(['create']), existing: sample(['update', 'link']), skipped: sample(['skipped']), attention: sample(['attention']) },
    canImport: !!s.testPassedAt,
  };
}
const view = (p: PlanItem) => ({
  action: p.action, message: p.message, deliveryNote: p.deliveryNote, postingDate: p.postingDate, itemCode: p.itemCode, itemName: p.itemName, serialNo: p.serialNo, qty: p.qty,
  customerName: p.customerName, customerId: p.customerId, siteName: p.siteName, assetId: p.assetId, assetCode: p.assetCode, category: p.category, itemGroup: p.line.itemGroup,
});

async function erpIdOf(db: Db, customerId: number) {
  const [c] = await db.select({ e: customers.erpnextId }).from(customers).where(eq(customers.id, customerId));
  if (!c) throw new HttpError(404, 'Customer not found.');
  return c.e;
}

// ---- One Delivery Note test ----------------------------------------------------------

const LOCAL = ['siteId', 'floorId', 'locationDetail', 'status', 'category', 'brand', 'modelNo', 'assetName', 'remarks', 'warrantyEnd', 'amcId', 'installedOn'] as const;

export async function testDn(d: DnDeps, rawName: unknown, userId: number) {
  const name = str(rawName);
  if (!name) throw new HttpError(422, 'Enter a Delivery Note number, e.g. MAT-DN-2026-00012.', { deliveryNote: 'Enter a Delivery Note number.' });
  const s = await getDnSettings(d.db);
  const cats = (await activeOptions(d.db)).assetCategories ?? [];
  const rd = new Reader(client(d));
  const dn = await rd.dn(name);
  if (!dn) throw new HttpError(404, `Delivery Note ${name} was not found in ERPNext.`, { deliveryNote: 'Not found in ERPNext.' });
  const runId = randomUUID();
  const steps: { step: string; ok: boolean; detail: string }[] = [];

  // Local values before (for the re-import test of edited assets)
  const before = await d.db.select().from(assets).where(eq(assets.erpDeliveryNote, dn.name));

  const plan1 = await planDn(d.db, dn, s, cats);
  const sum1 = emptySummary(runId, 'test');
  sum1.deliveryNotes = 1;
  sum1.eligible = plan1.length;
  for (const p of plan1) await applyItem(d.db, p, 'test', runId, userId, sum1);
  steps.push({ step: 'Customer match', ok: !!plan1[0]?.customerId, detail: plan1[0]?.customerId ? `${dn.customer} → ${plan1[0].customerName}` : `${dn.customer} not found in HelpDesk Pro` });
  steps.push({ step: 'Site', ok: !!plan1[0]?.siteId, detail: plan1[0]?.siteName || 'no site' });
  steps.push({ step: 'Delivered rows', ok: dn.lines.length > 0, detail: `${dn.lines.length} row(s), ${dn.lines.reduce((n, l) => n + l.serials.length, 0)} serial number(s)` });
  steps.push({ step: 'First import', ok: sum1.failed === 0, detail: `${sum1.created} created, ${sum1.linked} linked, ${sum1.updated} updated, ${sum1.existing} already there, ${sum1.skipped} skipped, ${sum1.attention} need attention, ${sum1.failed} failed` });

  // Second run must create nothing
  const plan2 = await planDn(d.db, dn, s, cats);
  const sum2 = emptySummary(runId, 'test');
  for (const p of plan2) await applyItem(d.db, p, 'test', runId, userId, sum2);
  steps.push({ step: 'Second import (same Delivery Note again)', ok: sum2.created === 0 && sum2.failed === 0, detail: `${sum2.created} created — duplicates ${sum2.created === 0 ? 'prevented' : 'NOT prevented'}` });

  const after = await d.db.select().from(assets).where(eq(assets.erpDeliveryNote, dn.name)).orderBy(asc(assets.assetCode));
  // Local edits kept
  const kept = before.filter((b) => {
    const a = after.find((x) => x.id === b.id);
    return a && LOCAL.every((k) => String(a[k] ?? '') === String(b[k] ?? ''));
  });
  if (before.length) steps.push({ step: 'HelpDesk Pro edits kept', ok: kept.length === before.length, detail: `${kept.length} of ${before.length} previously imported asset(s) unchanged in site, floor, location, status, category, brand, model, name, remarks, warranty, AMC` });
  // Duplicate check on the key
  const dup = await d.db.execute<{ n: number }>(sql`select count(*)::int as n from (select erp_dn_item, lower(serial_no) from assets where erp_delivery_note = ${dn.name} group by 1, 2 having count(*) > 1) x`);
  steps.push({ step: 'Duplicates by Delivery Note row + serial', ok: Number(dup.rows[0]?.n ?? 0) === 0, detail: `${Number(dup.rows[0]?.n ?? 0)} found` });
  const missingSerial = plan1.filter((p) => p.action === 'attention');
  steps.push({ step: 'Rows needing attention', ok: missingSerial.length === 0, detail: missingSerial.length ? missingSerial.map((p) => `${p.itemCode}${p.serialNo ? ` ${p.serialNo}` : ''}: ${p.message}`).join(' | ') : 'none' });

  const passed = steps.every((x) => x.ok) && after.length > 0;
  const report = {
    deliveryNote: dn.name, passed, at: new Date().toISOString(), steps,
    customer: { erp: dn.customer, name: plan1[0]?.customerName ?? dn.customerName, id: plan1[0]?.customerId ?? null },
    assets: after.map((a) => ({ id: a.id, assetCode: a.assetCode, itemCode: a.erpnextItemCode, itemName: a.itemName, serialNo: a.serialNo, batchNo: a.batchNo, qty: a.deliveredQty, uom: a.uom, dnItem: a.erpDnItem, deliveryDate: a.deliveryDate, project: a.erpProject, category: a.category, removed: !!a.deletedAt })),
  };
  if (passed) await writeJson(d.db, 'erp_dn_assets', { ...(await getDnSettings(d.db)), testPassedAt: report.at, testDn: dn.name });
  return report;
}

// ---- Bulk import (background) and schedule ---------------------------------------------

export async function startImport(d: DnDeps, raw: { customerId?: number | null }, userId: number) {
  const s = await getDnSettings(d.db);
  if (!s.testPassedAt) throw new HttpError(409, 'Test one Delivery Note first. Bulk import is locked until the test passes.');
  const st = await getState(d.db);
  if (st.running && st.startedAt && Date.now() - Date.parse(st.startedAt) < 60 * 60_000) throw new HttpError(409, 'An import is already running.');
  const runId = randomUUID();
  await setState(d.db, { running: true, runId, startedAt: new Date().toISOString(), finishedAt: null, progress: 'Starting…', error: '' });
  const erpCustomer = raw.customerId ? await erpIdOf(d.db, raw.customerId) : undefined;
  void runImport(d, { runId, mode: 'import', userId, fromDate: s.fromDate, customer: erpCustomer }).catch(() => {});
  return { runId };
}

async function runImport(d: DnDeps, o: { runId: string; mode: string; userId: number | null; fromDate: string | null; customer?: string; modifiedAfter?: string | null }) {
  const s = await getDnSettings(d.db);
  const cats = (await activeOptions(d.db)).assetCategories ?? [];
  const rd = new Reader(client(d));
  const sum = emptySummary(o.runId, o.mode);
  let newest = o.modifiedAfter ?? null;
  try {
    for await (const n of rd.names({ fromDate: o.fromDate, customer: o.customer, modifiedAfter: o.modifiedAfter })) {
      try {
        const dn = await rd.dn(n.name);
        if (!dn) continue;
        sum.deliveryNotes++;
        const plan = await planDn(d.db, dn, s, cats);
        sum.eligible += plan.length;
        for (const p of plan) await applyItem(d.db, p, o.mode, o.runId, o.userId, sum);
      } catch (e) {
        // One Delivery Note failing does not stop the rest
        sum.failed++;
        const msg = e instanceof Error ? e.message : String(e);
        sum.errors.push(`${n.name}: ${msg}`);
        await d.db.insert(erpDnAssetLog).values({ runId: o.runId, mode: o.mode, deliveryNote: n.name, action: 'failed', message: msg.slice(0, 500), byUser: o.userId });
        captureError({ title: 'Asset import failed for a Delivery Note', message: `${n.name}: ${msg}`, category: 'Integration', source: o.mode === 'schedule' ? 'Background Job' : 'API', module: 'Assets', operation: 'dn-import: delivery note', recordId: n.name, userId: o.userId, retry: { kind: 'dn-import', deliveryNote: n.name } });
      }
      if (n.modified && (!newest || n.modified > newest)) newest = n.modified;
      if (sum.deliveryNotes % 10 === 0) await setState(d.db, { progress: `${sum.deliveryNotes} Delivery Notes read, ${sum.created} assets created…` });
    }
    await setState(d.db, { running: false, finishedAt: new Date().toISOString(), progress: '', last: sum, error: '' });
    if (o.mode === 'schedule' && newest) await writeJson(d.db, 'erp_dn_assets', { ...(await getDnSettings(d.db)), watermark: newest });
  } catch (e) {
    await setState(d.db, { running: false, finishedAt: new Date().toISOString(), progress: '', last: sum, error: e instanceof Error ? e.message : String(e) });
    captureError({ title: 'Asset import stopped', message: e instanceof Error ? e.message : String(e), category: 'Integration', source: o.mode === 'schedule' ? 'Background Job' : 'API', module: 'Assets', operation: 'dn-import: run', userId: o.userId, technical: cleanStack(e) });
  }
  return sum;
}

/** Every 30 minutes (server.ts): newly submitted / changed Delivery Notes since the last run. */
export async function scheduledDnImport(d: DnDeps) {
  const s = await getDnSettings(d.db);
  if (!s.scheduleOn || !s.testPassedAt) return null;
  const st = await getState(d.db);
  if (st.running) return null;
  const runId = randomUUID();
  await setState(d.db, { running: true, runId, startedAt: new Date().toISOString(), progress: 'Scheduled import…', error: '' });
  return runImport(d, { runId, mode: 'schedule', userId: null, fromDate: s.fromDate, modifiedAfter: s.watermark });
}

// ---- Settings, status, log ---------------------------------------------------------------

export async function saveDnSettings(db: Db, raw: Record<string, unknown>) {
  const cur = await getDnSettings(db);
  const cats = (await activeOptions(db)).assetCategories ?? [];
  const next = { ...cur };
  if (raw.groupMap !== undefined) {
    const m: Record<string, string> = {};
    for (const [g, c] of Object.entries((raw.groupMap ?? {}) as Record<string, unknown>)) {
      const cat = str(c);
      if (!cat) continue;
      if (!cats.includes(cat)) throw new HttpError(422, `"${cat}" is not an asset category.`);
      m[str(g)] = cat;
    }
    next.groupMap = m;
  }
  if (raw.fromDate !== undefined) {
    const v = str(raw.fromDate);
    if (v && !isDate(v)) throw new HttpError(422, 'Enter the from date as YYYY-MM-DD.');
    next.fromDate = v || null;
  }
  if (raw.scheduleOn !== undefined) {
    if (raw.scheduleOn && !cur.testPassedAt) throw new HttpError(409, 'Test one Delivery Note first.');
    next.scheduleOn = !!raw.scheduleOn;
    if (next.scheduleOn && !cur.scheduleOn && !cur.watermark) next.watermark = new Date().toISOString().replace('T', ' ').slice(0, 19); // only Delivery Notes changed from now on
  }
  await writeJson(db, 'erp_dn_assets', next);
  return next;
}

export async function dnStatus(db: Db) {
  const s = await getDnSettings(db);
  const st = await getState(db);
  const cats = (await activeOptions(db)).assetCategories ?? [];
  const groups = await db.execute<{ g: string; n: number }>(sql`select item_group as g, count(*)::int as n from assets where source = ${DN_SOURCE} and deleted_at is null and item_group <> '' group by 1 order by 2 desc`);
  const [counts] = (await db.execute<Record<string, number>>(sql`select count(*) filter (where source = ${DN_SOURCE} and deleted_at is null)::int as imported,
      count(*) filter (where erp_delivery_note is not null and deleted_at is null)::int as linked,
      count(distinct erp_delivery_note)::int as notes from assets`)).rows;
  return { settings: s, state: st, categories: cats, itemGroups: groups.rows, counts };
}

export async function dnLog(db: Db, raw: { action?: string; q?: string; page?: number }) {
  const page = Math.max(1, Number(raw.page) || 1);
  const conds = [sql`true`];
  if (raw.action) conds.push(sql`l.action = ${raw.action}`);
  if (raw.q) conds.push(sql`(l.delivery_note ilike ${`%${raw.q}%`} or l.serial_no ilike ${`%${raw.q}%`} or l.item_code ilike ${`%${raw.q}%`} or c.customer_name ilike ${`%${raw.q}%`})`);
  const where = sql.join(conds, sql` and `);
  const rows = await db.execute(sql`select l.id, l.run_id as "runId", l.mode, l.delivery_note as "deliveryNote", l.item_code as "itemCode", l.serial_no as "serialNo",
      l.erp_customer as "erpCustomer", c.customer_name as "customerName", l.customer_id as "customerId", l.asset_id as "assetId", a.asset_code as "assetCode",
      l.action, l.message, l.created_at as "createdAt"
    from erp_dn_asset_log l left join customers c on c.id = l.customer_id left join assets a on a.id = l.asset_id
    where ${where} order by l.id desc limit 50 offset ${(page - 1) * 50}`);
  return { items: rows.rows, page };
}


/** Re-import one Delivery Note (Error Log → Retry). Safe to repeat: existing assets are never duplicated. */
export async function importOne(d: DnDeps, name: string, userId: number) {
  const s = await getDnSettings(d.db);
  if (!s.testPassedAt) throw new HttpError(409, 'Test one Delivery Note first (Assets → Import from ERPNext).');
  const cats = (await activeOptions(d.db)).assetCategories ?? [];
  const dn = await new Reader(client(d)).dn(name);
  if (!dn) throw new HttpError(404, `Delivery Note ${name} was not found in ERPNext.`);
  const runId = randomUUID();
  const sum = emptySummary(runId, 'retry');
  sum.deliveryNotes = 1;
  const plan = await planDn(d.db, dn, s, cats);
  sum.eligible = plan.length;
  for (const p of plan) await applyItem(d.db, p, 'retry', runId, userId, sum);
  return sum;
}
