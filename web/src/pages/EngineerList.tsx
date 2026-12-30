/** 1.6 Engineers: search and filter; ERPNext details and call counts (Work Orders "Assigned to" the engineer's login). */
import { PageActions } from '../components/PageNav';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, formatDateTime, getSkills, getZones, type EngineerList as ListData, type Skill, type Zone } from '../api';
import { Can, useAuth } from '../App';

const STATUS_BADGE: Record<string, string> = { Active: 'badge', 'On leave': 'badge badge-amber', Left: 'badge badge-grey' };
const KEYS = ['q', 'zoneId', 'skillId', 'designation', 'department', 'active', 'source', 'needsDetails', 'canLead', 'from', 'to'] as const;

export function EngineerList() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const page = Number(params.get('page') ?? '1') || 1;
  const [data, setData] = useState<ListData | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [search, setSearch] = useState(get('q'));
  const [error, setError] = useState('');

  useEffect(() => setSearch(get('q')), [params]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    getZones().then(setZones).catch(() => undefined);
    getSkills().then(setSkills).catch(() => undefined);
  }, []);
  const qs = KEYS.map((k) => `${k}=${encodeURIComponent(get(k))}`).join('&');
  useEffect(() => {
    const query = new URLSearchParams();
    for (const k of KEYS) if (get(k)) query.set(k, get(k));
    if (page > 1) query.set('page', String(page));
    setData(null);
    api<ListData>('GET', `/engineers?${query}`)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load engineers.'));
  }, [qs, page]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (changes: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) (v ? next.set(k, v) : next.delete(k));
    if (!('page' in changes)) next.delete('page');
    setParams(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    update({ q: search.trim() });
  };
  const sel = (k: string, label: string, opts: [string, string][]) => (
    <select value={get(k)} onChange={(e) => update({ [k]: e.target.value })} aria-label={label}>
      {opts.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
  const period = get('from') || get('to');

  return (
    <>
      <PageActions>
        {user?.isAdmin && (
          <Link to="/settings/erp-employee-sync" className="skills-link">
            ERPNext Employee Sync
          </Link>
        )}
        <Link to="/skills" className="skills-link">
          Skills List
        </Link>
        <Can doc="Engineer" action="create">
          <Link to="/engineers/new" className="btn">
            + Add engineer
          </Link>
        </Can>
      </PageActions>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <form className="filters" onSubmit={submit}>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Engineer, employee ID, mobile, email" aria-label="Search engineers" />
        {sel('designation', 'Designation', [['', 'All designations'], ...(data?.facets?.designations ?? []).map((d) => [d, d] as [string, string])])}
        {sel('department', 'Department', [['', 'All departments'], ...(data?.facets?.departments ?? []).map((d) => [d, d] as [string, string])])}
        {sel('active', 'Active', [['', 'Active & inactive'], ['active', 'Active'], ['inactive', 'Inactive (on leave / left)']])}
        {sel('zoneId', 'Zone', [['', 'All zones'], ...zones.map((z) => [String(z.id), z.name] as [string, string])])}
        {sel('skillId', 'Skill', [['', 'All skills'], ...skills.map((s) => [String(s.id), s.name] as [string, string])])}
        {sel('source', 'Source', [['', 'Any source'], ['ERPNext', 'From ERPNext'], ['Manual', 'Added here']])}
        {sel('needsDetails', 'Needs details', [['', 'Details: any'], ['yes', 'Needs details']])}
        <label className="filter-date">
          <span className="muted small">Calls from</span>
          <input type="date" value={get('from')} onChange={(e) => update({ from: e.target.value })} aria-label="Calls from" />
          <span className="muted small">to</span>
          <input type="date" value={get('to')} onChange={(e) => update({ to: e.target.value })} aria-label="Calls to" />
        </label>
        <button type="submit" className="btn btn-secondary">
          Search
        </button>
        {KEYS.some((k) => get(k)) && (
          <Link to="/engineers" className="link">
            Clear
          </Link>
        )}
      </form>
      <p className="small muted" style={{ margin: '-4px 0 8px' }}>
        Calls = Work Orders whose “Assigned to” is the engineer’s login{period ? ', created in the chosen period' : ''}.
      </p>

      <div className="table-wrap">
        <table className="eng-table">
          <thead>
            <tr>
              <th>Engineer</th>
              <th>Department</th>
              <th>Email · Mobile</th>
              <th className="num" title="Total assigned calls">Assigned</th>
              <th className="num">Open</th>
              <th className="num">In Progress</th>
              <th className="num" title="Resolved">Completed</th>
              <th className="num">Closed</th>
              <th>Last active</th>
              <th>Status</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {!data && (
              <tr>
                <td colSpan={11} className="empty">
                  Loading…
                </td>
              </tr>
            )}
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={11} className="empty">
                  No engineers found.
                </td>
              </tr>
            )}
            {data?.items.map((e) => (
              <tr key={e.id}>
                <td>
                  <Link to={`/engineers/${e.id}/360`}>{e.engineerName}</Link>
                  {e.canLead && <span className="badge badge-blue" style={{ marginLeft: 6 }}>Lead</span>}
                  <div className="sub">
                    {e.designation || '—'} · <span className="mono">{e.erpnextEmployeeId}</span>
                    {e.source === 'ERPNext' && <span className="badge badge-grey eng-src">ERPNext</span>}
                  </div>
                  {e.detailsPending && <span className="badge badge-amber">Needs details</span>}
                </td>
                <td className="small">{e.department || <span className="muted">—</span>}</td>
                <td className="small">
                  {e.officialEmail || <span className="muted">—</span>}
                  <div className="sub">{e.mobile || <span className="text-warn">no mobile</span>}</div>
                </td>
                {e.calls && e.userId ? (
                  <>
                    <td className="num">
                      <b>{e.calls.assigned}</b>
                    </td>
                    <td className="num">{e.calls.open}</td>
                    <td className="num">{e.calls.inProgress}</td>
                    <td className="num">{e.calls.completed}</td>
                    <td className="num">{e.calls.closed}</td>
                  </>
                ) : (
                  <td colSpan={5} className="muted small" title="Calls are counted by the Work Order's Assigned to login">
                    No login linked
                  </td>
                )}
                <td className="small nowrap">{e.calls?.lastActive ? formatDateTime(e.calls.lastActive) : '—'}</td>
                <td>
                  <span className={STATUS_BADGE[e.status] ?? 'badge'}>{e.status}</span>
                  {e.erpSyncStatus && e.erpSyncStatus !== 'Synced' && <div className="sub">{e.erpSyncStatus}</div>}
                </td>
                <td className="nowrap small">
                  <Link to={`/engineers/${e.id}/360`}>360°</Link>
                  {' · '}
                  <Link to={`/engineers/${e.id}/edit`}>Edit</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {data && data.pages > 1 && (
        <div className="step-links">
          {data.page > 1 && (
            <button type="button" className="link-btn" onClick={() => update({ page: String(data.page - 1) })}>
              ← Previous
            </button>
          )}
          <span className="muted">
            Page {data.page} of {data.pages} · {data.total} engineers
          </span>
          {data.page < data.pages && (
            <button type="button" className="link-btn" onClick={() => update({ page: String(data.page + 1) })}>
              Next →
            </button>
          )}
        </div>
      )}
    </>
  );
}
