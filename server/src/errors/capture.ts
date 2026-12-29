/**
 * Error capture for the whole application (server, background jobs, integrations, screens).
 *
 *  - captureError() never throws and never waits on the database: entries go to an in-memory
 *    queue that is written in the background, one at a time.
 *  - Every text is sanitized first: secrets from the configuration, tokens, passwords,
 *    e-mail addresses and phone numbers are masked.
 *  - Repeats of an open error (same fingerprint) are grouped into one Error Log row with a count;
 *    each occurrence is still recorded (who, when, which page, trace ID).
 *  - Failures of the logger itself are written to the console only (no loop).
 */
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { appSettings, errorLogEvents, errorLogs, errorOccurrences, roles, userRoles, users, type ERROR_CATEGORIES, type ERROR_SEVERITIES, type ERROR_SOURCES } from '../db/schema.js';
import { notify } from '../notifications/notifications.service.js';

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];
export type Severity = (typeof ERROR_SEVERITIES)[number];
export type ErrorSource = (typeof ERROR_SOURCES)[number];
export type RetrySpec = { kind: 'wo-sync'; ticketId: number } | { kind: 'dn-import'; deliveryNote: string } | { kind: 'erp-sync'; logId: number };

export type CaptureInput = {
  title: string;
  message?: string;
  category: ErrorCategory;
  severity?: Severity;
  source: ErrorSource;
  module?: string;
  page?: string;
  field?: string;
  recordId?: string | number | null;
  userId?: number | null;
  role?: string;
  operation?: string;
  httpStatus?: number;
  technical?: string;
  retry?: RetrySpec | null;
  traceId?: string;
  /** Logged only: the caller already alerts people about it (e.g. the ERPNext sync log). */
  silent?: boolean;
};

// ---- Settings ------------------------------------------------------------------------------

export type ErrorSettings = {
  enabled: boolean;
  logUserInput: boolean; // form mistakes as 'User input', Low, no alerts
  modulesOff: string[]; // modules not monitored
  severity: Partial<Record<ErrorCategory, Severity>>; // overrides of the default per category
  notify: {
    Critical: string[]; // roles told about a new Critical error
    High: string[];
    integration: string[]; // roles told about integration failures (any severity ≥ Medium)
    moduleManagers: boolean; // also tell Managers who can open the module
  };
  escalateAfter: number; // occurrences within an hour → raised to Critical and Admins told
  notifyEveryMinutes: number; // at most one alert per error per this many minutes
  retentionDays: number; // resolved / ignored logs older than this are deleted
  technical: 'full' | 'basic'; // full = keep sanitized stack traces
  retryEnabled: boolean;
  popupMin: Severity; // pop-ups for errors at or above this severity
};
export const ERROR_DEFAULTS: ErrorSettings = {
  enabled: true,
  logUserInput: true,
  modulesOff: [],
  severity: {},
  notify: { Critical: ['Admin', 'Director'], High: ['Admin'], integration: ['Admin'], moduleManagers: true },
  escalateAfter: 20,
  notifyEveryMinutes: 60,
  retentionDays: 30,
  technical: 'full',
  retryEnabled: true,
  popupMin: 'High',
};
let cache: { at: number; value: ErrorSettings } | null = null;
export async function getErrorSettings(db: Db): Promise<ErrorSettings> {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, 'error_mgmt'));
  let v = { ...ERROR_DEFAULTS };
  try {
    if (row) {
      const p = JSON.parse(row.value) as Partial<ErrorSettings>;
      v = { ...v, ...p, notify: { ...ERROR_DEFAULTS.notify, ...(p.notify ?? {}) } };
    }
  } catch {
    /* defaults */
  }
  cache = { at: Date.now(), value: v };
  return v;
}
export const clearErrorSettingsCache = () => {
  cache = null;
};

// ---- Sanitizing ------------------------------------------------------------------------------

let secrets: string[] = [];
/** Values that must never appear in a log (API keys, passwords from the configuration). */
export function registerSecrets(config: unknown) {
  const found: string[] = [];
  const walk = (o: unknown, key = '') => {
    if (typeof o === 'string') {
      if (/secret|password|token|key|pass|vapid|private|dsn|database_?url|connection/i.test(key) && o.length >= 6) found.push(o);
      return;
    }
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(config);
  secrets = [...new Set(found)].sort((a, b) => b.length - a.length);
}

export function sanitize(text: unknown, max = 4000): string {
  let s = typeof text === 'string' ? text : text instanceof Error ? `${text.name}: ${text.message}` : JSON.stringify(text ?? '');
  for (const v of secrets) if (v && s.includes(v)) s = s.split(v).join('[secret]');
  s = s
    // connection strings with a password
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:/\s]+:)[^@\s]+@/gi, '$1[secret]@')
    // Authorization headers / Frappe "token key:secret" / Bearer
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=:-]{8,}/gi, '$1 [secret]')
    // key=value / "key": "value" pairs with a sensitive name
    .replace(/(["']?\b[\w-]*(?:password|passwd|secret|token|api[_-]?key|apikey|authorization|cookie|session|otp|pin)\b["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1[secret]')
    // JWTs and long random strings
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[secret]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[secret]')
    // personal data
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2')
    .replace(/(?<![\w-])(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?![\w-])/g, (m) => `******${m.replace(/\D/g, '').slice(-4)}`);
  return s.length > max ? (max > 0 ? `${s.slice(0, max - 1)}…` : '') : s;
}

/** Stack trace without node_modules noise and without absolute paths. */
export function cleanStack(err: unknown): string {
  const stack = err instanceof Error ? (err.stack ?? '') : '';
  return sanitize(
    stack
      .split('\n')
      .filter((l) => !/node_modules|node:internal/.test(l))
      .slice(0, 15)
      .map((l) => l.replace(/\(?\/[^\s()]*\/(server|web)\//g, '($1/'))
      .join('\n'),
    3000,
  );
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/g, '<uuid>')
    .replace(/"[^"]*"|'[^']*'/g, '<q>')
    .replace(/\d+/g, '#')
    .slice(0, 300);
export const fingerprintOf = (i: Pick<CaptureInput, 'category' | 'module' | 'page' | 'field' | 'source' | 'title' | 'operation'>) =>
  createHash('sha1')
    .update([i.category, i.module ?? '', i.field ?? '', i.source, normalize(i.title), normalize(i.operation ?? i.page ?? '')].join('|'))
    .digest('hex');

// ---- Defaults by category --------------------------------------------------------------------

export const DEFAULT_SEVERITY: Record<ErrorCategory, Severity> = {
  'User input': 'Low',
  Validation: 'Low',
  Permission: 'Medium',
  API: 'Medium',
  Integration: 'High',
  Database: 'High',
  System: 'High',
};
const RANK: Record<Severity, number> = { Low: 1, Medium: 2, High: 3, Critical: 4 };
export const atLeast = (s: Severity, min: Severity) => RANK[s] >= RANK[min];

// ---- Queue -------------------------------------------------------------------------------------

let dbRef: Db | null = null;
const queue: (CaptureInput & { traceId: string; at: Date })[] = [];
let flushing = false;
let dropped = 0;
const MAX_QUEUE = 500;

/** Called once at start-up (app.ts) and by tests. */
export function setErrorDb(db: Db) {
  dbRef = db;
}

/** Record an error. Returns the trace ID at once; never throws, never blocks the request. */
export function captureError(input: CaptureInput): string {
  const traceId = input.traceId ?? randomUUID().slice(0, 18);
  try {
    if (!dbRef) return traceId;
    if (queue.length >= MAX_QUEUE) {
      dropped++;
      return traceId;
    }
    queue.push({ ...input, traceId, at: new Date() });
    if (!flushing) setImmediate(() => void flush());
  } catch {
    /* never let logging break the application */
  }
  return traceId;
}

/** Wait until everything queued is written (tests, shutdown). */
export async function flushErrors() {
  for (let i = 0; i < 200 && (queue.length || flushing); i++) {
    if (!flushing) await flush();
    else await new Promise((r) => setTimeout(r, 10));
  }
}

async function flush() {
  if (flushing || !dbRef) return;
  flushing = true;
  try {
    while (queue.length) {
      const item = queue.shift()!;
      try {
        await write(dbRef, item);
      } catch (e) {
        // The logger must not log itself: console only (with sanitized PG SQLSTATE if present)
        const pgCode = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
        console.error(`[error-log] could not record an error${pgCode ? ` [PG ${pgCode}]` : ''}:`, e instanceof Error ? e.message : e);
      }
    }
    if (dropped) {
      console.error(`[error-log] queue full: ${dropped} error(s) not recorded`);
      dropped = 0;
    }
  } finally {
    flushing = false;
  }
}

async function write(db: Db, raw: CaptureInput & { traceId: string; at: Date }) {
  const s = await getErrorSettings(db);
  if (!s.enabled) return;
  const module = (raw.module || 'System').slice(0, 60);
  if (s.modulesOff.includes(module)) return;
  if (raw.category === 'User input' && !s.logUserInput) return;

  const title = sanitize(raw.title, 300);
  const message = sanitize(raw.message ?? '', 4000);
  const technical = s.technical === 'full' ? sanitize(raw.technical ?? '', 6000) : '';
  const severity = raw.severity ?? s.severity[raw.category] ?? DEFAULT_SEVERITY[raw.category];
  const page = sanitize(raw.page ?? '', 300);
  const field = sanitize(raw.field ?? '', 120);
  const recordId = raw.recordId === null || raw.recordId === undefined ? '' : sanitize(String(raw.recordId), 60);
  const operation = sanitize(raw.operation ?? '', 200);
  const role = (raw.role ?? '').slice(0, 200);
  const fp = fingerprintOf({ ...raw, module, title, page, field, operation });
  const retry = raw.retry ? JSON.stringify(raw.retry) : null;

  // Group with the open error of the same kind
  const [open] = await db
    .select({ id: errorLogs.id, occurrences: errorLogs.occurrences, severity: errorLogs.severity, notifiedAt: errorLogs.notifiedAt, escalatedAt: errorLogs.escalatedAt, firstAt: errorLogs.firstAt })
    .from(errorLogs)
    .where(and(eq(errorLogs.fingerprint, fp), inArray(errorLogs.status, ['New', 'Acknowledged', 'Investigating'])))
    .limit(1);
  let logId: number;
  let isNew = false;
  if (open) {
    logId = open.id;
    await db
      .update(errorLogs)
      .set({ occurrences: sql`${errorLogs.occurrences} + 1`, lastAt: raw.at, traceId: raw.traceId, message, ...(technical ? { technical } : {}), ...(retry ? { retry } : {}), ...(recordId ? { recordId } : {}) })
      .where(eq(errorLogs.id, open.id));
  } else {
    try {
      const [row] = await db
        .insert(errorLogs)
        .values({ code: `ERR-${raw.traceId}`.slice(0, 20), fingerprint: fp, title, message, category: raw.category, module, page, fieldName: field, recordId, userId: raw.userId ?? null, role, severity, source: raw.source, operation, httpStatus: raw.httpStatus ?? null, traceId: raw.traceId, technical, retry, firstAt: raw.at, lastAt: raw.at })
        .returning({ id: errorLogs.id });
      logId = row!.id;
      isNew = true;
      await db.update(errorLogs).set({ code: `ERR-${String(logId).padStart(6, '0')}` }).where(eq(errorLogs.id, logId));
      await db.insert(errorLogEvents).values({ logId, userId: null, action: 'created', detail: `${severity} · ${raw.category} · ${raw.source}` });
    } catch (e) {
      // Another writer created it a moment ago: group with it
      if ((e as { cause?: { constraint?: string } }).cause?.constraint !== 'error_logs_open_fp') throw e;
      return write(db, raw);
    }
  }
  await db.insert(errorOccurrences).values({ logId, userId: raw.userId ?? null, role, page, recordId, traceId: raw.traceId, at: raw.at });

  // Alerts: never for form mistakes; escalate repeated failures
  if (raw.category === 'User input' || raw.category === 'Validation' || raw.silent) return;
  let sev: Severity = (open?.severity as Severity) ?? severity;
  let escalate = false;
  if (open && !open.escalatedAt && s.escalateAfter > 0) {
    const [r] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from error_occurrences where log_id = ${logId} and at > now() - interval '1 hour'`)).rows;
    if (Number(r?.n ?? 0) >= s.escalateAfter) {
      escalate = true;
      sev = 'Critical';
      await db.update(errorLogs).set({ severity: 'Critical', escalatedAt: new Date() }).where(eq(errorLogs.id, logId));
      await db.insert(errorLogEvents).values({ logId, userId: null, action: 'escalated', detail: `${r?.n} occurrences within an hour: raised to Critical` });
    }
  }
  const throttled = open?.notifiedAt && Date.now() - open.notifiedAt.getTime() < s.notifyEveryMinutes * 60_000;
  if (!isNew && !escalate) return;
  if (throttled && !escalate) return;
  const recipients = await recipientsFor(db, s, { severity: sev, category: raw.category, module, escalate });
  if (!recipients.length) return;
  const [log] = await db.select({ code: errorLogs.code }).from(errorLogs).where(eq(errorLogs.id, logId));
  await notify(
    db,
    recipients,
    {
      kind: 'error',
      title: `${escalate ? 'Escalated' : sev} error · ${module}`.slice(0, 140),
      body: `${log?.code ?? ''} ${title}`.trim(),
      link: `/system/error-logs?open=${logId}`,
      refModule: 'Error Log',
      refId: logId,
    },
    null,
  );
  await db.update(errorLogs).set({ notifiedAt: new Date() }).where(eq(errorLogs.id, logId));
  await db.insert(errorLogEvents).values({ logId, userId: null, action: 'notified', detail: `Alert sent to ${recipients.length} user(s)` });
}

/** Module → document type the user must be able to open (Manager visibility and module alerts). */
export const MODULE_DOCTYPE: Record<string, string> = {
  Customers: 'Customer', 'Customer Contacts': 'Contact', 'Customer 360': 'Customer', Sites: 'Site', Assets: 'Asset', 'AMC Contracts': 'AMC Contract',
  'Work Orders': 'Ticket', 'Service Reports': 'Service Report', 'Service Visits': 'Service Call', 'Call Planner': 'Service Call', Engineers: 'Engineer',
  Projects: 'Project', 'Customer Feedback': 'Customer Feedback', 'Serial Numbers': 'Serial Number', 'ERPNext Synchronization': 'Sync Log', Attachments: 'Attachment',
  Email: 'Communication', Communication: 'Communication', Performance: 'Engineer Performance', 'Live Location': 'Live Location', 'Travel Allowance': 'Travel Allowance',
  'Work Order Categories': 'Ticket Category', 'SLA Policies': 'SLA Policy', Zones: 'Zone', Holidays: 'Holiday', 'Rate Cards': 'Rate Card', Skills: 'Skill',
};

async function usersWithRoles(db: Db, names: string[]) {
  if (!names.length) return [];
  const rows = await db
    .selectDistinct({ id: users.id })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(inArray(roles.name, names), eq(users.isActive, true)));
  return rows.map((r) => r.id);
}

async function recipientsFor(db: Db, s: ErrorSettings, e: { severity: Severity; category: ErrorCategory; module: string; escalate: boolean }) {
  const roleNames = new Set<string>();
  if (e.escalate) roleNames.add('Admin');
  if (e.severity === 'Critical') s.notify.Critical.forEach((r) => roleNames.add(r));
  if (e.severity === 'High') s.notify.High.forEach((r) => roleNames.add(r));
  if ((e.category === 'Integration' || e.category === 'API') && atLeast(e.severity, 'Medium')) s.notify.integration.forEach((r) => roleNames.add(r));
  const ids = new Set(await usersWithRoles(db, [...roleNames]));
  // Managers who can open the module (High and above)
  if (s.notify.moduleManagers && atLeast(e.severity, 'High') && MODULE_DOCTYPE[e.module]) {
    const doctype = MODULE_DOCTYPE[e.module]!;
    const rows = await db.execute<{ id: number }>(sql`select distinct u.id from users u join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id
      join doc_permissions p on p.role_id = r.id where r.name = 'Manager' and u.is_active and p.is_enabled and p.doctype = ${doctype} and 'read' = any(p.actions)`);
    rows.rows.forEach((r) => ids.add(Number(r.id)));
  }
  return [...ids];
}

/** A background job failed (timers in server.ts). Repeats are grouped and escalate. */
export function jobFailed(job: string, module: string, err: unknown, retry?: RetrySpec | null) {
  const msg = err instanceof Error ? err.message : String(err);
  const external = /erpnext|lystloc|graph|microsoft|reach|timeout|fetch failed|ECONN|ENOTFOUND|HTTP \d{3}|socket/i.test(msg);
  return captureError({
    title: `Background job failed: ${job}`,
    message: msg,
    category: external ? 'Integration' : /database|relation|ECONNREFUSED.*5432/i.test(msg) ? 'Database' : 'System',
    source: 'Background Job',
    module,
    operation: `job: ${job}`,
    technical: cleanStack(err),
    retry: retry ?? null,
  });
}
