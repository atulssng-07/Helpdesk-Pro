/**
 * Settings → ERPNext Employee Sync (Admin): check, designations, zones, preview, initial sync,
 * automatic sync, sync log with retry; ERPNext → HelpDesk assignment review (off by default).
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, formatDateTime } from '../../api';

type Summary = { mode: string; at: string; found: number; eligible: number; created: number; updated: number; unchanged: number; deactivated: number; reactivated: number; skipped: number; attention: number; failed: number; errors: string[] };
type Status = {
  settings: { designations: string[]; enabled: boolean; defaultZoneId: number | null; branchZones: Record<string, number>; initialDoneAt: string | null; lastSuccessAt: string | null; lastRun: Summary | null; assign: { enabled: boolean; watermark: string | null; lastRunAt: string | null } };
  counts: { synced: number; active: number; inactive: number; needsDetails: number; manual: number; failedOpen: number };
  zones: { id: number; name: string }[];
  configured: boolean;
  erpUrl: string;
};
type Check = { url: string; apiUser: string; designations: { name: string; employees: number }[]; branches: string[]; checkedAt: string };
type Item = { op: string; employeeId: string; employeeName: string; designation: string; status: string; branch: string; engineerId: number | null; engineerName: string; changes: string[]; notes: string[]; message: string; mobile: string | null };
type Preview = { metrics: Record<string, number>; items: Item[] };
type LogRow = { id: number; mode: string; employeeId: string; employeeName: string; engineerId: number | null; operation: string; direction: string; status: string; message: string; retryCount: number; createdAt: string; canRetry: boolean };
type Review = { id: number; ticketId: number; ticketNo: string; subject: string; ticketStatus: string; mvName: string; salesPerson: string; erpEmployeeId: string; engineerName: string | null; proposedName: string | null; currentName: string | null; state: string; reason: string; createdAt: string };
type Msg = { ok: boolean; text: string } | null;

const OP_LABEL: Record<string, string> = { create: 'New', update: 'Update', unchanged: 'No change', deactivate: 'Deactivate', reactivate: 'Reactivate', skip: 'Skipped', attention: 'Attention' };
const OP_TONE: Record<string, string> = { create: 'badge-green', update: 'badge-blue', deactivate: 'badge-amber', reactivate: 'badge-green', attention: 'badge-red', skip: 'badge-grey', unchanged: 'badge-grey' };
const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong.');

export function ErpEmployeeSync() {
  const [st, setSt] = useState<Status | null>(null);
  const [chk, setChk] = useState<Check | null>(null);
  const [pv, setPv] = useState<Preview | null>(null);
  const [opFilter, setOpFilter] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState('');
  const [desig, setDesig] = useState<string[]>([]);
  const [newDesig, setNewDesig] = useState('');
  const [zone, setZone] = useState('');
  const [branchZones, setBranchZones] = useState<Record<string, number>>({});
  const [logKey, setLogKey] = useState(0);

  const load = useCallback(
    () =>
      api<Status>('GET', '/erp-employee-sync')
        .then((s) => {
          setSt(s);
          setDesig(s.settings.designations);
          setZone(s.settings.defaultZoneId ? String(s.settings.defaultZoneId) : '');
          setBranchZones(s.settings.branchZones);
        })
        .catch((e) => setMsg({ ok: false, text: err(e) })),
    [],
  );
  useEffect(() => void load(), [load]);
  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setMsg(null);
    try {
      const t = await fn();
      if (t) setMsg({ ok: true, text: t });
      await load();
      setLogKey((x) => x + 1);
    } catch (e) {
      setMsg({ ok: false, text: err(e) });
    } finally {
      setBusy('');
    }
  };
  if (!st) return msg ? <div className="alert alert-error">{msg.text}</div> : <p className="loading">Loading…</p>;
  const s = st.settings;
  const branches = [...new Set([...(chk?.branches ?? []), ...Object.keys(branchZones), ...(pv?.items.map((i) => i.branch) ?? [])].filter(Boolean))].sort();
  const allDesig = [...new Set([...(chk?.designations.map((d) => d.name) ?? []), ...desig])].sort();
  const last = s.lastRun;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>ERPNext Employee Sync</h1>
        </div>
        <Link to="/engineers?source=ERPNext" className="btn btn-secondary">
          Synced engineers
        </Link>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
      {!st.configured && <div className="alert alert-warn">ERPNext is not configured on the server (.env).</div>}

      <section className="card erpwo-status">
        <div className="erpwo-kpis">
          {[
            ['Engineers from ERPNext', st.counts.synced],
            ['Active', st.counts.active],
            ['Deactivated (history kept)', st.counts.inactive],
            ['Need details (mobile / zone)', st.counts.needsDetails],
            ['Added by hand', st.counts.manual],
            ['Failed records', st.counts.failedOpen],
          ].map(([l, n]) => (
            <div key={String(l)} className="erpwo-kpi">
              <b>{Number(n ?? 0)}</b>
              <span>{l}</span>
            </div>
          ))}
        </div>
        <p className="small">
          Last successful sync: <b>{s.lastSuccessAt ? formatDateTime(s.lastSuccessAt) : 'never'}</b>
          {last && (
            <>
              {' · '}Last run ({last.mode}) {formatDateTime(last.at)}: {last.found} employees found · {last.eligible} eligible · <b>{last.created} new</b> · {last.updated} updated · {last.deactivated} deactivated · {last.reactivated} reactivated ·{' '}
              <span className={last.attention ? 'text-warn' : ''}>{last.attention} attention</span> · <span className={last.failed ? 'text-error' : ''}>{last.failed} failed</span>
            </>
          )}
        </p>
      </section>

      <section className="card">
        <h2 className="card-title">1. Check ERPNext and choose designations</h2>
        <div className="erpwo-row">
          <button type="button" className="btn btn-secondary btn-small" disabled={!!busy} onClick={() => void act('chk', async () => setChk(await api<Check>('GET', '/erp-employee-sync/check')))}>
            {busy === 'chk' ? 'Reading ERPNext…' : 'Check connection & fetch designations'}
          </button>
          {chk && (
            <span className="small">
              ✓ Connected to <b>{chk.url.replace(/^https?:\/\//, '')}</b> as <b>{chk.apiUser}</b>
            </span>
          )}
        </div>
        <p className="small muted">Only active employees with these designations become engineers. Login accounts are never created; a login is linked only when its e-mail equals the ERPNext User ID.</p>
        <div className="em-roles">
          {allDesig.map((dn) => {
            const n = chk?.designations.find((x) => x.name === dn)?.employees;
            return (
              <label key={dn} className="chk">
                <input type="checkbox" checked={desig.includes(dn)} onChange={(e) => setDesig(e.target.checked ? [...desig, dn] : desig.filter((x) => x !== dn))} /> {dn}
                {n !== undefined && <span className="muted small"> ({n})</span>}
              </label>
            );
          })}
        </div>
        <div className="erpwo-row">
          <input type="text" value={newDesig} onChange={(e) => setNewDesig(e.target.value)} placeholder="Add a designation" style={{ maxWidth: 220 }} aria-label="New designation" />
          <button type="button" className="btn btn-secondary btn-small" disabled={!newDesig.trim()} onClick={() => (setDesig([...new Set([...desig, newDesig.trim()])]), setNewDesig(''))}>
            Add
          </button>
        </div>

        <h3 className="el-sec">Zones for new engineers</h3>
        <p className="small muted">ERPNext has no zones. A branch mapped here gives the zone; otherwise the default zone is used and the engineer is flagged “Needs details”.</p>
        <label className="small">
          Default zone{' '}
          <select value={zone} onChange={(e) => setZone(e.target.value)}>
            <option value="">Choose…</option>
            {st.zones.map((z) => (
              <option key={z.id} value={z.id}>
                {z.name}
              </option>
            ))}
          </select>
        </label>
        {branches.length > 0 && (
          <div className="table-wrap erpwo-map-table">
            <table className="table compact">
              <thead>
                <tr>
                  <th>ERPNext Branch</th>
                  <th>Zone</th>
                </tr>
              </thead>
              <tbody>
                {branches.map((b) => (
                  <tr key={b}>
                    <td>{b}</td>
                    <td>
                      <select value={branchZones[b] ?? ''} onChange={(e) => setBranchZones({ ...branchZones, [b]: Number(e.target.value) || (undefined as unknown as number) })} aria-label={`Zone for ${b}`}>
                        <option value="">Default zone</option>
                        {st.zones.map((z) => (
                          <option key={z.id} value={z.id}>
                            {z.name}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="erpwo-row">
          <button
            type="button"
            className="btn btn-small"
            disabled={!!busy}
            onClick={() => void act('save', async () => (await api('PUT', '/erp-employee-sync/settings', { designations: desig, defaultZoneId: zone || null, branchZones: Object.fromEntries(Object.entries(branchZones).filter(([, v]) => v)) }), 'Saved.'))}
          >
            Save
          </button>
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">2. Preview and sync</h2>
        <div className="erpwo-row">
          <button type="button" className="btn btn-secondary btn-small" disabled={!!busy} onClick={() => void act('pv', async () => setPv(await api<Preview>('POST', '/erp-employee-sync/preview')))}>
            {busy === 'pv' ? 'Reading ERPNext…' : 'Preview employees'}
          </button>
          <span className="small muted">Reads ERPNext only; nothing is saved.</span>
        </div>
        {pv && (
          <>
            <div className="erpwo-kpis">
              {[
                ['Found (eligible designations)', pv.metrics.found],
                ['Eligible (active)', pv.metrics.eligible],
                ['New engineers', pv.metrics.create],
                ['Updates', pv.metrics.update],
                ['Deactivate', pv.metrics.deactivate],
                ['Reactivate', pv.metrics.reactivate],
                ['Need details', pv.metrics.needsDetails],
                ['Attention', pv.metrics.attention],
              ].map(([l, n]) => (
                <div key={String(l)} className="erpwo-kpi">
                  <b>{Number(n ?? 0)}</b>
                  <span>{l}</span>
                </div>
              ))}
            </div>
            <div className="filters">
              <select value={opFilter} onChange={(e) => setOpFilter(e.target.value)} aria-label="Show">
                <option value="">All rows</option>
                {Object.entries(OP_LABEL).map(([k2, l]) => (
                  <option key={k2} value={k2}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            <div className="table-wrap">
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>Employee</th>
                    <th>Designation · Status</th>
                    <th>Branch</th>
                    <th>HelpDesk engineer</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {pv.items
                    .filter((i) => !opFilter || i.op === opFilter)
                    .map((i) => (
                      <tr key={i.employeeId}>
                        <td>
                          <span className={`badge ${OP_TONE[i.op] ?? ''}`}>{OP_LABEL[i.op] ?? i.op}</span>
                        </td>
                        <td className="small">
                          {i.employeeName}
                          <div className="sub mono">{i.employeeId}</div>
                        </td>
                        <td className="small">
                          {i.designation}
                          <div className="sub">{i.status}</div>
                        </td>
                        <td className="small">{i.branch || '—'}</td>
                        <td className="small">{i.engineerId ? <Link to={`/engineers/${i.engineerId}/360`}>{i.engineerName}</Link> : '—'}</td>
                        <td className="small">
                          {i.message && <div>{i.message}</div>}
                          {i.changes.length > 0 && <div>Changes: {i.changes.join(', ')}</div>}
                          {i.notes.length > 0 && <div className="muted">{i.notes.join('; ')}</div>}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className="erpwo-row">
          <button
            type="button"
            className="btn btn-small"
            disabled={!!busy || (!s.initialDoneAt && !pv)}
            title={!s.initialDoneAt && !pv ? 'Run the preview first' : undefined}
            onClick={() => {
              if (!window.confirm(s.initialDoneAt ? 'Sync employees from ERPNext now?' : `Run the initial sync? About ${pv?.metrics.create ?? 0} engineers will be created and ${pv?.metrics.update ?? 0} updated. Nothing is changed in ERPNext.`)) return;
              void act('run', async () => {
                const r = await api<Summary>('POST', '/erp-employee-sync/run');
                setPv(null);
                return `Done: ${r.created} new, ${r.updated} updated, ${r.deactivated} deactivated, ${r.reactivated} reactivated, ${r.attention} attention, ${r.failed} failed.`;
              });
            }}
          >
            {busy === 'run' ? 'Syncing…' : s.initialDoneAt ? 'Sync now' : 'Run initial sync'}
          </button>
          {s.initialDoneAt && <span className="small muted">Initial sync done {formatDateTime(s.initialDoneAt)}.</span>}
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">3. Automatic sync</h2>
        <div className="erpwo-row">
          <span className={`badge badge-${s.enabled ? 'green' : 'grey'}`}>{s.enabled ? 'On' : 'Off'}</span>
          <span className="small">Every 30 minutes: new eligible employees, changed details or designations, disabled employees (status Left, history kept).</span>
          <button type="button" className="btn btn-secondary btn-small" disabled={!!busy || (!s.enabled && !s.initialDoneAt)} onClick={() => void act('auto', async () => (await api('PUT', '/erp-employee-sync/settings', { enabled: !s.enabled }), s.enabled ? 'Automatic sync switched off.' : 'Automatic sync switched on.'))}>
            {s.enabled ? 'Switch off' : 'Enable automatic sync'}
          </button>
        </div>
      </section>

      <Assignments enabled={s.assign.enabled} lastRunAt={s.assign.lastRunAt} canEnable={!!s.initialDoneAt} onToggle={(on) => act('assign', async () => (await api('PUT', '/erp-employee-sync/settings', { assignEnabled: on }), on ? 'ERPNext → HelpDesk assignment switched on.' : 'Switched off.'))} busy={busy} />

      <SyncLog key={logKey} onRetry={(id) => act('retry', async () => {
        const r = await api<Summary>('POST', `/erp-employee-sync/log/${id}/retry`);
        return r.failed ? `Retry failed: ${r.errors.join('; ')}` : 'Retry succeeded.';
      })} />
    </>
  );
}

function Assignments({ enabled, lastRunAt, canEnable, onToggle, busy }: { enabled: boolean; lastRunAt: string | null; canEnable: boolean; onToggle: (on: boolean) => void; busy: string }) {
  const [rows, setRows] = useState<Review[] | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [b, setB] = useState('');
  const load = () =>
    api<Review[]>('GET', '/erp-assignment-sync/reviews')
      .then(setRows)
      .catch(() => setRows([]));
  useEffect(() => void load(), []);
  const act = async (key: string, fn: () => Promise<string>) => {
    setB(key);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
      await load();
    } catch (e) {
      setMsg({ ok: false, text: err(e) });
    } finally {
      setB('');
    }
  };
  return (
    <section className="card">
      <h2 className="card-title">4. ERPNext → HelpDesk engineer assignment</h2>
      <p className="small muted">
        Reads the Sales Person on each ERPNext Maintenance Visit (→ Employee → engineer → login). When it differs from the Work Order’s “Assigned to”, it is proposed here. Anything that does not map cleanly goes to review — nobody is assigned by guess. Read-only on ERPNext.
      </p>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
      <div className="erpwo-row">
        <span className={`badge badge-${enabled ? 'green' : 'grey'}`}>{enabled ? 'Applying automatically' : 'Off (review only)'}</span>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={!!b || !!busy}
          onClick={() =>
            void act('scan', async () => {
              const r = await api<{ scanned: number; proposed: number; review: number; same: number; failed: number }>('POST', '/erp-assignment-sync/scan');
              return `Checked ${r.scanned} visits: ${r.proposed} proposed, ${r.review} to review, ${r.same} already match${r.failed ? `, ${r.failed} failed` : ''}. Nothing applied.`;
            })
          }
        >
          {b === 'scan' ? 'Reading ERPNext…' : 'Check ERPNext now'}
        </button>
        <button type="button" className="btn btn-secondary btn-small" disabled={!!busy || (!enabled && !canEnable)} onClick={() => onToggle(!enabled)}>
          {enabled ? 'Switch off' : 'Switch on (apply automatically)'}
        </button>
        {lastRunAt && <span className="small muted">Last checked {formatDateTime(lastRunAt)}</span>}
      </div>
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Work Order</th>
              <th>Maintenance Visit · Sales Person</th>
              <th>Now assigned</th>
              <th>ERPNext says</th>
              <th>Why</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {rows?.length === 0 && (
              <tr>
                <td colSpan={6} className="muted small">
                  Nothing to review.
                </td>
              </tr>
            )}
            {rows?.map((r) => (
              <tr key={r.id}>
                <td className="small">
                  <Link to={`/tickets/${r.ticketId}`} className="mono">
                    {r.ticketNo}
                  </Link>
                  <div className="sub">
                    {r.subject} · {r.ticketStatus}
                  </div>
                </td>
                <td className="small mono">
                  {r.mvName}
                  <div className="sub">{r.salesPerson || '—'}</div>
                </td>
                <td className="small">{r.currentName ?? <span className="muted">nobody</span>}</td>
                <td className="small">{r.proposedName ?? r.engineerName ?? <span className="muted">{r.erpEmployeeId || '—'}</span>}</td>
                <td className="small">
                  <span className={`badge ${r.state === 'proposed' ? 'badge-blue' : 'badge-amber'}`}>{r.state === 'proposed' ? 'Proposed' : 'Review'}</span> {r.reason}
                </td>
                <td className="nowrap">
                  {r.state === 'proposed' && (
                    <button type="button" className="btn btn-small" disabled={!!b} onClick={() => void act(`a${r.id}`, async () => (await api('POST', `/erp-assignment-sync/reviews/${r.id}/apply`), `${r.ticketNo} assigned to ${r.proposedName}.`))}>
                      Apply
                    </button>
                  )}{' '}
                  <button type="button" className="btn btn-secondary btn-small" disabled={!!b} onClick={() => void act(`d${r.id}`, async () => (await api('POST', `/erp-assignment-sync/reviews/${r.id}/dismiss`), 'Dismissed.'))}>
                    Dismiss
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SyncLog({ onRetry }: { onRetry: (id: number) => void }) {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<LogRow[] | null>(null);
  useEffect(() => {
    const p = new URLSearchParams();
    if (status) p.set('status', status);
    if (q.trim()) p.set('q', q.trim());
    api<{ items: LogRow[] }>('GET', `/erp-employee-sync/log?${p}`)
      .then((r) => setRows(r.items))
      .catch(() => setRows([]));
  }, [status, q]);
  return (
    <section className="card">
      <h2 className="card-title">Sync log</h2>
      <div className="filters">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Employee ID, name, message" aria-label="Search log" />
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All</option>
          <option value="success">Success</option>
          <option value="failed">Failed</option>
          <option value="skipped">Needs attention</option>
        </select>
      </div>
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>When</th>
              <th>Employee</th>
              <th>Operation · Direction</th>
              <th>Status</th>
              <th>Message</th>
              <th className="num">Retries</th>
              <th aria-label="Retry" />
            </tr>
          </thead>
          <tbody>
            {rows?.length === 0 && (
              <tr>
                <td colSpan={7} className="muted small">
                  Nothing yet.
                </td>
              </tr>
            )}
            {rows?.map((r) => (
              <tr key={r.id}>
                <td className="small nowrap">
                  {formatDateTime(r.createdAt)}
                  <div className="sub">{r.mode}</div>
                </td>
                <td className="small">
                  {r.engineerId ? <Link to={`/engineers/${r.engineerId}/360`}>{r.employeeName}</Link> : r.employeeName}
                  <div className="sub mono">{r.employeeId}</div>
                </td>
                <td className="small">
                  {r.operation}
                  <div className="sub">{r.direction === 'erp_to_hdp' ? 'ERPNext → HelpDesk' : r.direction}</div>
                </td>
                <td>
                  <span className={`badge ${r.status === 'success' ? 'badge-green' : r.status === 'failed' ? 'badge-red' : 'badge-amber'}`}>{r.status === 'skipped' ? 'attention' : r.status}</span>
                </td>
                <td className="small muted">{r.message}</td>
                <td className="num small">{r.retryCount}</td>
                <td>
                  {r.canRetry && (
                    <button type="button" className="btn btn-secondary btn-small" onClick={() => onRetry(r.id)}>
                      Retry
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
