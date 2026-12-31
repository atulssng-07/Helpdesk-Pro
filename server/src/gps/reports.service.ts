/**
 * Distance & Travel Reports (from tracking sessions and validated GPS points).
 *
 * Three distances are always kept apart:
 *  - Straight line: Haversine, trip start → site pin.
 *  - Road (estimated): routing engine, start → site (stored on the session; "Unavailable" if the router failed).
 *  - Actual GPS (measured): sum of validated GPS segments; "Incomplete" when fewer than 2 valid points.
 * Nothing is invented: missing values stay empty and are counted as such in totals.
 * The same team scope as the Live Map applies to the screen, Excel and PDF.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { invalid } from '../lib/errors.js';
import { metresBetween } from '../maps/geo.js';
import { getCompany, logoImage } from '../settings/company.service.js';
import { sessionCond, type Scope } from './scope.js';

export const REPORTS = {
  daily: 'Daily Engineer Distance',
  monthly: 'Monthly Engineer Distance',
  workorder: 'Work Order-wise Travel',
  customer: 'Customer-wise Travel',
  project: 'Project-wise Travel',
  duration: 'Engineer Travel Duration',
  arrival: 'Site Arrival and Delay',
  quality: 'GPS Tracking Quality',
} as const;
export type ReportKind = keyof typeof REPORTS;

type Row = {
  id: number; ref: string; day: string; engineer: string; engineer_id: number; call_no: string; call_id: number; customer: string; customer_id: number; site: string; project: string | null; team: string | null;
  started_at: Date; arrival_at: Date | null; arrival_kind: string | null; ended_at: Date | null; status: string; gps_km: number; road_km: number | null; road_method: string | null; valid_points: number; rejected_points: number;
  start_lat: number | null; start_lng: number | null; dest_lat: number | null; dest_lng: number | null; last_lat: number | null; last_lng: number | null; avg_accuracy: number | null; slot_start: string | null; scheduled_date: string | null;
};
export type Filters = { from: string; to: string; engineerId?: number; customerId?: number; callNo?: string; projectId?: string; status?: string; teamId?: number };

export function parseFilters(q: Record<string, unknown>): Filters {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(q.from ?? '')) ? String(q.from) : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() - 29 * 86_400_000));
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(q.to ?? '')) ? String(q.to) : today;
  if (from > to) throw invalid({ from: 'The start date is after the end date.' });
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 366) throw invalid({ from: 'Choose at most one year.' });
  return {
    from, to,
    engineerId: Number(q.engineerId) || undefined, customerId: Number(q.customerId) || undefined, teamId: Number(q.teamId) || undefined,
    callNo: String(q.callNo ?? '').trim().slice(0, 40) || undefined, projectId: String(q.projectId ?? '').trim().slice(0, 140) || undefined,
    status: ['Active', 'Completed', 'Cancelled', 'Abandoned'].includes(String(q.status)) ? String(q.status) : undefined,
  };
}

async function rows(db: Db, f: Filters, scope: Scope): Promise<Row[]> {
  const conds: SQL[] = [sql`(t.started_at at time zone 'Asia/Kolkata')::date between ${f.from}::date and ${f.to}::date`];
  const sc = sessionCond(scope, sql.raw('t.engineer_id'), sql.raw('t.started_at'));
  if (sc) conds.push(sc);
  if (f.engineerId) conds.push(sql`t.engineer_id = ${f.engineerId}`);
  if (f.customerId) conds.push(sql`c.customer_id = ${f.customerId}`);
  if (f.callNo) conds.push(sql`c.call_no ilike ${`%${f.callNo}%`}`);
  if (f.projectId) conds.push(sql`tk.project_id = ${f.projectId}`);
  if (f.status) conds.push(sql`t.status = ${f.status}`);
  if (f.teamId) conds.push(sql`exists (select 1 from tracking_team_members m where m.team_id = ${f.teamId} and m.engineer_id = t.engineer_id and m.start_at <= t.started_at and (m.end_at is null or m.end_at > t.started_at))`);
  const r = await db.execute<Row>(sql`
    select t.id, t.ref, to_char(t.started_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, e.engineer_name as engineer, t.engineer_id, c.call_no, c.id as call_id, cu.customer_name as customer, cu.id as customer_id,
      s.site_name as site, coalesce(nullif(p.project_name, ''), tk.project_id) as project,
      (select tt.name from tracking_team_members m join tracking_teams tt on tt.id = m.team_id where m.engineer_id = t.engineer_id and m.start_at <= t.started_at and (m.end_at is null or m.end_at > t.started_at) limit 1) as team,
      t.started_at, coalesce(t.reached_at, t.arrival_detected_at) as arrival_at, case when t.reached_at is not null then 'Confirmed' when t.arrival_detected_at is not null then 'GPS' end as arrival_kind,
      t.ended_at, t.status, t.gps_km::float as gps_km, t.road_km::float as road_km, t.road_method, t.valid_points, t.rejected_points,
      t.start_lat::float as start_lat, t.start_lng::float as start_lng, t.dest_lat::float as dest_lat, t.dest_lng::float as dest_lng, t.last_lat::float as last_lat, t.last_lng::float as last_lng,
      (select avg(l.accuracy_m)::float from engineer_locations l where l.session_id = t.id and l.quality is null) as avg_accuracy,
      c.slot_start, c.scheduled_date::text as scheduled_date
    from tracking_sessions t
    join service_calls c on c.id = t.call_id
    join engineers e on e.id = t.engineer_id
    join customers cu on cu.id = c.customer_id
    join sites s on s.id = c.site_id
    left join tickets tk on tk.id = c.ticket_id
    left join erp_projects p on p.name = tk.project_id
    where ${sql.join(conds, sql` and `)}
    order by t.started_at desc limit 20000`);
  return r.rows;
}

const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
const minsBetween = (a: Date | null, b: Date | null) => (a && b ? Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60_000)) : null);
const straightKm = (r: Row) => (r.start_lat != null && r.start_lng != null && r.dest_lat != null && r.dest_lng != null ? r1(metresBetween({ lat: r.start_lat, lng: r.start_lng }, { lat: r.dest_lat, lng: r.dest_lng }) / 1000) : null);
const gpsKm = (r: Row) => (r.valid_points >= 2 ? r1(r.gps_km) : null); // null = incomplete
const remainingKm = (r: Row) => (r.arrival_at ? 0 : r.last_lat != null && r.last_lng != null && r.dest_lat != null && r.dest_lng != null ? r1(metresBetween({ lat: r.last_lat, lng: r.last_lng }, { lat: r.dest_lat, lng: r.dest_lng }) / 1000) : null);
const quality = (r: Row) => {
  const all = r.valid_points + r.rejected_points;
  if (!all) return 'No GPS';
  const pct = Math.round((r.valid_points / all) * 100);
  return pct >= 90 && (r.avg_accuracy ?? 0) <= 30 ? `Good (${pct}%)` : pct >= 70 ? `Fair (${pct}%)` : `Poor (${pct}%)`;
};
const fmtT = (d: Date | null) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export type Column = { key: string; label: string; unit?: 'km' | 'min' | '%' | ''; total?: 'sum' | 'avg' | 'count' };
export type Report = { kind: ReportKind; title: string; filters: Filters; columns: Column[]; rows: Record<string, string | number | null>[]; totals: Record<string, string | number | null>; notes: string[] };

/** Session-level line (Work Order report and base for the groups). */
function line(r: Row) {
  const travel = minsBetween(r.started_at, r.arrival_at);
  return {
    date: r.day, engineer: r.engineer, workOrder: r.call_no, customer: r.customer, site: r.site, project: r.project ?? '', team: r.team ?? '',
    start: fmtT(r.started_at), arrival: r.arrival_at ? `${fmtT(r.arrival_at)}${r.arrival_kind === 'GPS' ? ' (GPS)' : ''}` : '', end: fmtT(r.ended_at),
    travelMin: travel, straightKm: straightKm(r), roadKm: r.road_km === null ? null : r1(r.road_km), roadNote: r.road_km === null ? 'Unavailable' : r.road_method === 'road' ? 'Road route' : 'Estimate',
    gpsKm: gpsKm(r), gpsNote: r.valid_points >= 2 ? '' : 'Incomplete', remainingKm: remainingKm(r), accuracy: r.avg_accuracy === null ? null : Math.round(r.avg_accuracy), quality: quality(r), status: r.status,
  };
}

function group(list: Row[], keyOf: (r: Row) => string, label: (r: Row) => Record<string, string>) {
  const m = new Map<string, Row[]>();
  for (const r of list) m.set(keyOf(r), [...(m.get(keyOf(r)) ?? []), r]);
  return [...m.values()].map((g) => {
    const gps = g.filter((r) => r.valid_points >= 2);
    const road = g.filter((r) => r.road_km !== null);
    const durs = g.map((r) => minsBetween(r.started_at, r.arrival_at)).filter((x): x is number => x !== null);
    return {
      ...label(g[0]!),
      trips: g.length,
      gpsKm: gps.length ? r1(gps.reduce((a, r) => a + r.gps_km, 0)) : null,
      incomplete: g.length - gps.length,
      roadKm: road.length ? r1(road.reduce((a, r) => a + (r.road_km ?? 0), 0)) : null,
      travelMin: durs.length ? durs.reduce((a, b) => a + b, 0) : null,
      avgTravelMin: durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : null,
      minTravelMin: durs.length ? Math.min(...durs) : null,
      maxTravelMin: durs.length ? Math.max(...durs) : null,
    };
  });
}

const sumCol = (rs: Record<string, unknown>[], k: string) => {
  const v = rs.map((r) => r[k]).filter((x): x is number => typeof x === 'number');
  return v.length ? r1(v.reduce((a, b) => a + b, 0)) : null;
};

export async function buildReport(db: Db, kind: ReportKind, q: Record<string, unknown>, scope: Scope): Promise<Report> {
  if (!REPORTS[kind]) throw invalid({ kind: 'Unknown report.' });
  const f = parseFilters(q);
  const list = await rows(db, f, scope);
  const notes = ['Actual GPS = measured from validated GPS points; Road = estimated by the routing engine (start → site); Straight line = Haversine. Empty = not available (never estimated).'];
  const G: Column[] = [
    { key: 'trips', label: 'Trips', total: 'sum' },
    { key: 'gpsKm', label: 'Actual GPS', unit: 'km', total: 'sum' },
    { key: 'incomplete', label: 'Trips with incomplete GPS', total: 'sum' },
    { key: 'roadKm', label: 'Road (estimated)', unit: 'km', total: 'sum' },
    { key: 'travelMin', label: 'Travel time', unit: 'min', total: 'sum' },
  ];
  let columns: Column[];
  let out: Record<string, string | number | null>[];
  switch (kind) {
    case 'daily':
      columns = [{ key: 'date', label: 'Date' }, { key: 'engineer', label: 'Engineer' }, ...G];
      out = group(list, (r) => `${r.day}|${r.engineer_id}`, (r) => ({ date: r.day, engineer: r.engineer }));
      break;
    case 'monthly':
      columns = [{ key: 'month', label: 'Month' }, { key: 'engineer', label: 'Engineer' }, ...G];
      out = group(list, (r) => `${r.day.slice(0, 7)}|${r.engineer_id}`, (r) => ({ month: r.day.slice(0, 7), engineer: r.engineer }));
      break;
    case 'customer':
      columns = [{ key: 'customer', label: 'Customer' }, ...G];
      out = group(list, (r) => String(r.customer_id), (r) => ({ customer: r.customer }));
      break;
    case 'project':
      columns = [{ key: 'project', label: 'Project' }, ...G];
      out = group(list, (r) => r.project ?? '(no project)', (r) => ({ project: r.project ?? '(no project)' }));
      break;
    case 'duration':
      columns = [{ key: 'engineer', label: 'Engineer' }, { key: 'trips', label: 'Trips', total: 'sum' }, { key: 'avgTravelMin', label: 'Average travel', unit: 'min' }, { key: 'minTravelMin', label: 'Shortest', unit: 'min' }, { key: 'maxTravelMin', label: 'Longest', unit: 'min' }, { key: 'travelMin', label: 'Total travel', unit: 'min', total: 'sum' }];
      out = group(list, (r) => String(r.engineer_id), (r) => ({ engineer: r.engineer }));
      notes.push('Travel time = Start Visit → arrival (confirmed Reached, or GPS arrival if not confirmed). Trips without arrival are not in the averages.');
      break;
    case 'arrival': {
      columns = [{ key: 'date', label: 'Date' }, { key: 'engineer', label: 'Engineer' }, { key: 'workOrder', label: 'Work Order' }, { key: 'customer', label: 'Customer' }, { key: 'site', label: 'Site' }, { key: 'slot', label: 'Appointment' }, { key: 'arrival', label: 'Arrival' }, { key: 'delayMin', label: 'Delay', unit: 'min' }, { key: 'onTime', label: 'On time' }];
      out = list.map((r) => {
        const due = r.scheduled_date && r.slot_start ? new Date(`${r.scheduled_date}T${r.slot_start.slice(0, 5)}:00+05:30`) : null;
        const delay = due && r.arrival_at ? Math.round((new Date(r.arrival_at).getTime() - due.getTime()) / 60_000) : null;
        return { date: r.day, engineer: r.engineer, workOrder: r.call_no, customer: r.customer, site: r.site, slot: due ? fmtT(due) : '', arrival: r.arrival_at ? `${fmtT(r.arrival_at)}${r.arrival_kind === 'GPS' ? ' (GPS)' : ''}` : '', delayMin: delay === null ? null : Math.max(0, delay), onTime: delay === null ? '' : delay <= 15 ? 'Yes' : 'No' };
      });
      notes.push('Delay = arrival − appointment start (15 minutes allowed). Empty when there is no appointment time or no arrival.');
      break;
    }
    case 'quality':
      columns = [{ key: 'date', label: 'Date' }, { key: 'engineer', label: 'Engineer' }, { key: 'workOrder', label: 'Work Order' }, { key: 'valid', label: 'Valid points', total: 'sum' }, { key: 'rejected', label: 'Rejected points', total: 'sum' }, { key: 'accuracy', label: 'Avg. accuracy', unit: 'm' as never }, { key: 'quality', label: 'GPS quality' }, { key: 'status', label: 'Tracking status' }];
      out = list.map((r) => ({ date: r.day, engineer: r.engineer, workOrder: r.call_no, valid: r.valid_points, rejected: r.rejected_points, accuracy: r.avg_accuracy === null ? null : Math.round(r.avg_accuracy), quality: quality(r), status: r.status }));
      notes.push('Rejected = fake (mock), poor accuracy, jumps or out-of-order points; they never count in distances.');
      break;
    default:
      columns = [
        { key: 'date', label: 'Date' }, { key: 'engineer', label: 'Engineer' }, { key: 'workOrder', label: 'Work Order' }, { key: 'customer', label: 'Customer' }, { key: 'site', label: 'Site' }, { key: 'project', label: 'Project' },
        { key: 'start', label: 'Start' }, { key: 'arrival', label: 'Arrival' }, { key: 'end', label: 'End' }, { key: 'travelMin', label: 'Travel', unit: 'min', total: 'sum' },
        { key: 'straightKm', label: 'Straight line', unit: 'km', total: 'sum' }, { key: 'roadKm', label: 'Road (est.)', unit: 'km', total: 'sum' }, { key: 'gpsKm', label: 'Actual GPS', unit: 'km', total: 'sum' },
        { key: 'remainingKm', label: 'Distance to site', unit: 'km' }, { key: 'accuracy', label: 'Avg. accuracy (m)' }, { key: 'quality', label: 'GPS quality' }, { key: 'status', label: 'Status' },
      ];
      out = list.map(line);
  }
  const totals: Record<string, string | number | null> = { [columns[0]!.key]: `Total (${out.length} ${out.length === 1 ? 'row' : 'rows'})` };
  for (const c of columns) if (c.total === 'sum') totals[c.key] = sumCol(out, c.key);
  return { kind, title: REPORTS[kind], filters: f, columns, rows: out, totals, notes };
}

const cellText = (v: string | number | null, c: Column) => (v === null || v === '' ? (c.unit === 'km' && (c.key === 'gpsKm' || c.key === 'roadKm') ? '—' : '') : c.unit && typeof v === 'number' ? `${v}` : String(v));
export const filtersText = (f: Filters, names: Record<string, string> = {}) =>
  [`${f.from} to ${f.to}`, names.engineer && `Engineer: ${names.engineer}`, names.customer && `Customer: ${names.customer}`, names.team && `Team: ${names.team}`, f.callNo && `Work order: ${f.callNo}`, f.projectId && `Project: ${f.projectId}`, f.status && `Status: ${f.status}`].filter(Boolean).join(' · ');

export async function reportXlsx(db: Db, rep: Report, by: string, filterLine: string) {
  const company = await getCompany(db);
  const wb = new ExcelJS.Workbook();
  wb.creator = company.companyName;
  const ws = wb.addWorksheet(rep.title.slice(0, 31), { views: [{ state: 'frozen', ySplit: 6 }] });
  const n = rep.columns.length;
  const logo = await logoImage(db, 'light');
  let col0 = 1;
  if (logo && /png|jpeg/.test(logo.type)) {
    const id = wb.addImage({ buffer: logo.bytes as unknown as ExcelJS.Buffer, extension: logo.type.includes('png') ? 'png' : 'jpeg' });
    ws.addImage(id, { tl: { col: 0, row: 0 }, ext: { width: 110, height: 40 } });
    col0 = 2;
  }
  const head = (row: number, text: string, opts: Partial<ExcelJS.Font> = {}) => {
    ws.mergeCells(row, col0, row, Math.max(col0, n));
    ws.getCell(row, col0).value = text;
    ws.getCell(row, col0).font = opts;
  };
  head(1, company.companyName, { bold: true, size: 14 });
  head(2, `${rep.title} Report`, { bold: true, size: 12 });
  head(3, `Filters: ${filterLine}`, { size: 10 });
  head(4, `Generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} by ${by}`, { size: 10, color: { argb: 'FF6B7280' } });
  ws.getRow(6).values = rep.columns.map((c) => `${c.label}${c.unit ? ` (${c.unit})` : ''}`);
  ws.getRow(6).font = { bold: true };
  ws.getRow(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7EEF8' } };
  rep.columns.forEach((c, i) => (ws.getColumn(i + 1).width = Math.max(10, Math.min(36, c.label.length + 6))));
  for (const r of rep.rows) ws.addRow(rep.columns.map((c) => r[c.key] ?? (c.key === 'gpsKm' ? 'Incomplete' : c.key === 'roadKm' ? 'Unavailable' : '')));
  const t = ws.addRow(rep.columns.map((c) => rep.totals[c.key] ?? ''));
  t.font = { bold: true };
  ws.addRow([]);
  for (const note of rep.notes) ws.addRow([note]).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const require = createRequire(import.meta.url);
function fonts() {
  try {
    const dir = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
    return { R: path.join(dir, 'DejaVuSans.ttf'), B: path.join(dir, 'DejaVuSans-Bold.ttf') };
  } catch {
    return { R: 'Helvetica', B: 'Helvetica-Bold' };
  }
}

export async function reportPdf(db: Db, rep: Report, by: string, filterLine: string): Promise<Buffer> {
  const company = await getCompany(db);
  const logo = await logoImage(db, 'light');
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margins: { top: 96, bottom: 40, left: 30, right: 30 }, bufferPages: true, info: { Title: `${rep.title} Report`, Author: company.companyName } });
  const f = fonts();
  doc.registerFont('R', f.R);
  doc.registerFont('B', f.B);
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((res) => doc.on('end', () => res(Buffer.concat(chunks))));
  const L = 30;
  const W = doc.page.width - 60;
  // Column widths: text columns wider than numbers
  const weights = rep.columns.map((c) => (c.unit || ['trips', 'incomplete', 'valid', 'rejected', 'accuracy'].includes(c.key) ? 1 : ['customer', 'site', 'project', 'engineer'].includes(c.key) ? 2.2 : 1.5));
  const ws = weights.map((w) => (w / weights.reduce((a, b) => a + b, 0)) * W);
  const drawHeader = () => {
    let x = L;
    doc.font('B').fontSize(7.5).fillColor('#14213d');
    const y = doc.y;
    rep.columns.forEach((c, i) => {
      doc.text(`${c.label}${c.unit ? ` (${c.unit})` : ''}`, x + 2, y, { width: ws[i]! - 4 });
      x += ws[i]!;
    });
    doc.moveTo(L, doc.y + 2).lineTo(L + W, doc.y + 2).strokeColor('#94a3b8').stroke();
    doc.y += 5;
  };
  const drawRow = (r: Record<string, string | number | null>, bold = false) => {
    const h = Math.max(...rep.columns.map((c, i) => doc.font(bold ? 'B' : 'R').fontSize(7.5).heightOfString(cellText(r[c.key] ?? null, c) || ' ', { width: ws[i]! - 4 }))) + 4;
    if (doc.y + h > doc.page.height - 50) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    let x = L;
    rep.columns.forEach((c, i) => {
      doc.font(bold ? 'B' : 'R').fontSize(7.5).fillColor('#111827').text(cellText(r[c.key] ?? null, c), x + 2, y, { width: ws[i]! - 4 });
      x += ws[i]!;
    });
    doc.y = y + h;
  };
  drawHeader();
  for (const r of rep.rows) drawRow(r);
  doc.moveTo(L, doc.y).lineTo(L + W, doc.y).strokeColor('#94a3b8').stroke();
  doc.y += 3;
  drawRow(rep.totals, true);
  doc.moveDown();
  doc.font('R').fontSize(7).fillColor('#6b7280');
  for (const n of rep.notes) doc.text(n, L, doc.y, { width: W });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    let tx = L;
    if (logo && /png|jpeg/.test(logo.type)) {
      try {
        doc.image(logo.bytes, L, 24, { fit: [100, 40] });
        tx = L + 110;
      } catch {
        /* unsupported logo */
      }
    }
    doc.font('B').fontSize(11).fillColor('#14213d').text(company.companyName, tx, 24, { lineBreak: false });
    doc.font('B').fontSize(10).fillColor('#1d5fbf').text(`${rep.title} Report`, tx, 40, { lineBreak: false });
    doc.font('R').fontSize(7.5).fillColor('#4b5563').text(`Filters: ${filterLine}`, tx, 55, { width: W - (tx - L), lineBreak: false });
    doc.text(`Generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} by ${by}`, tx, 66, { lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, L, doc.page.height - 30, { width: W, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}
