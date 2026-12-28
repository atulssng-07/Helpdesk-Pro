/**
 * Turning failed API requests into Error Log entries (called by the central error handler).
 *
 *   422 / 413          → 'User input', Low — one entry per form + field (no alerts)
 *   409                → 'Validation', Low (workflow / duplicate refused)
 *   403 / 401          → 'Permission' (Medium / Low)
 *   502 / 503 / 504    → 'Integration', High (ERPNext, Microsoft 365, Lystloc… not reachable)
 *   500 database error → 'Database', High (Critical when the database cannot be reached)
 *   500 other          → 'System', High
 *   404, 429, 400 JSON → not logged (normal)
 */
import type { Request } from 'express';
import { captureError, cleanStack, type CaptureInput } from './capture.js';

const MODULES: [RegExp, string][] = [
  [/^\/customers\/\d+\/assets/, 'Assets'],
  [/^\/customers\/\d+\/contacts/, 'Customer Contacts'],
  [/^\/customers\/\d+\/sites/, 'Sites'],
  [/^\/customers\/\d+\/amc/, 'AMC Contracts'],
  [/^\/customers\/\d+\/(dashboard|360)/, 'Customer 360'],
  [/^\/customers\/\d+\/(communications|emails?)/, 'Communication'],
  [/^\/customers/, 'Customers'],
  [/^\/contacts/, 'Customer Contacts'],
  [/^\/sites/, 'Sites'],
  [/^\/(assets|asset-import)/, 'Assets'],
  [/^\/(tickets|work-orders)/, 'Work Orders'],
  [/^\/service-reports/, 'Service Reports'],
  [/^\/(calls|service-calls|call-planner|planner|visits)/, 'Call Planner'],
  [/^\/engineers/, 'Engineers'],
  [/^\/projects/, 'Projects'],
  [/^\/(feedback|portal)/, 'Customer Feedback'],
  [/^\/(serials|serial-numbers)/, 'Serial Numbers'],
  [/^\/(erp-wo-sync|erpnext|erp|sync)/, 'ERPNext Synchronization'],
  [/^\/(users|role-profiles)/, 'User Management'],
  [/^\/(roles|permissions|permission)/, 'Role Permissions'],
  [/^\/(performance|reports|attendance|travel)/, 'Reports'],
  [/^\/(import|export)/, 'Import / Export'],
  [/^\/(notifications|push)/, 'Notifications'],
  [/^\/(communications|email|mail)/, 'Email'],
  [/^\/attachments/, 'Attachments'],
  [/^\/runo/, 'Call Management'],
  [/^\/(lystloc|live|locations?)/, 'Live Location'],
  [/^\/(error-logs|client-errors)/, 'Error Logs'],
  [/^\/(dashboard|dashboards|home)/, 'Dashboard'],
  [/^\/(settings|options|zones|holidays|sla|skills|charge-rates|rate-cards|email-templates|ticket-categories|business-hours|guides|module-guides|amc-settings)/, 'Settings'],
  [/^\/auth/, 'Login'],
  [/^\/search/, 'Search'],
];
export const moduleOf = (path: string) => MODULES.find(([re]) => re.test(path))?.[1] ?? 'System';

/** "POST /api/customers/12/assets/7" → "POST /api/customers/:id/assets/:id" (no record numbers, no query). */
export const operationOf = (method: string, path: string) => `${method} /api${path.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-f-]{20,}(?=\/|$)/gi, '/:key')}`.slice(0, 200);
/** Last "collection/id" in the path, e.g. /customers/26/contacts → customers/26. */
const recordOf = (path: string) => [...path.matchAll(/\/([a-z-]+)\/(\d+)/g)].pop()?.slice(1, 3).join('/') ?? '';

/** Page on screen (sent by the web app; never trusted for anything but display). */
const pageOf = (req: Request) => {
  const p = String(req.get('x-hdp-page') ?? '').slice(0, 300);
  return /^\/[\w\-/.?=&%]*$/.test(p) ? p.split('?')[0]! : '';
};

const who = (req: Request) => ({ userId: req.user?.id ?? null, role: req.access?.roles.join(', ') ?? '' });

const DB_CODES = /^(08|53|57|58|XX|42|23|22|40|25)/; // PostgreSQL error classes
const isDbError = (e: unknown) => {
  const c = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
  return (typeof c === 'string' && DB_CODES.test(c) && c.length === 5) || /ECONNREFUSED.*5432|database|relation .* does not exist|connection terminated/i.test(String((e as Error)?.message));
};
const dbDown = (e: unknown) => {
  const c = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code ?? '';
  return /^(08|57P|53)/.test(c) || /ECONNREFUSED|connection terminated|too many clients/i.test(String((e as Error)?.message));
};

/** Records the failed request; returns the trace ID to show the user. */
export function captureHttp(req: Request, err: unknown, status: number, fields?: Record<string, string>, message?: string): string | null {
  try {
    const path = req.path.replace(/^\/api/, '');
    if (/^\/(client-errors)/.test(path)) return null;
    const base: Omit<CaptureInput, 'title' | 'category' | 'source'> = { module: moduleOf(path), page: pageOf(req), operation: operationOf(req.method, path), recordId: recordOf(path), httpStatus: status, ...who(req) };
    if (status === 422 || status === 413) {
      const entries = Object.entries(fields ?? {});
      if (!entries.length) return captureError({ ...base, title: message ?? 'The form was not accepted', category: 'User input', source: 'Backend' });
      let t = '';
      for (const [field, msg] of entries.slice(0, 10)) t = captureError({ ...base, field, title: msg, message: message ?? '', category: 'User input', source: 'Backend' });
      return t;
    }
    if (status === 409) return captureError({ ...base, title: message ?? 'Refused: conflict', category: 'Validation', source: 'Backend' });
    if (status === 403) return captureError({ ...base, title: message ?? 'Permission denied', category: 'Permission', source: 'Backend' });
    if (status === 401) return path.startsWith('/auth') ? null : captureError({ ...base, title: 'Session expired or not signed in', category: 'Permission', severity: 'Low', source: 'Backend' });
    if (status === 502 || status === 503 || status === 504)
      return captureError({ ...base, title: message ?? 'External service not reachable', message: message ?? '', category: 'Integration', source: 'API', technical: cleanStack(err) });
    if (status >= 500) {
      const db = isDbError(err);
      return captureError({
        ...base,
        title: db ? (dbDown(err) ? 'Database not reachable' : 'Database query failed') : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
        message: err instanceof Error ? err.message : String(err),
        category: db ? 'Database' : 'System',
        severity: db && dbDown(err) ? 'Critical' : 'High',
        source: db ? 'Database' : 'Backend',
        technical: cleanStack(err),
      });
    }
    return null;
  } catch {
    return null;
  }
}
