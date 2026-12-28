/**
 * Assets → Import from ERPNext (Admin): ERPNext Delivery Notes → HelpDesk Pro assets.
 * 1. Item Group → category and from date   2. Test one Delivery Note (twice: no duplicates; edits kept)
 * 3. Preview   4. Import (after the test)   5. Scheduled import of new notes   6. Import log
 * Read-only on ERPNext: nothing is written there.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, formatDate, formatDateTime } from '../api';
import { useAuth } from '../App';

type Status = {
  settings: { groupMap: Record<string, string>; fromDate: string | null; scheduleOn: boolean; testPassedAt: string | null; testDn: string | null; watermark: string | null };
  state: { running: boolean; startedAt: string | null; finishedAt: string | null; progress: string; last: Summary | null; error: string };
  categories: string[];
  itemGroups: { g: string; n: number }[];
  counts: { imported: number; linked: number; notes: number };
  configured: boolean;
  erpUrl: string;
};
type Summary = { deliveryNotes: number; eligible: number; created: number; linked: number; updated: number; existing: number; skipped: number; attention: number; failed: number; errors: string[]; mode: string };
type PlanRow = { action: string; message: string; deliveryNote: string; postingDate: string; itemCode: string; itemName: string; serialNo: string; qty: number | null; customerName: string; customerId: number | null; siteName: string; assetId: number | null; assetCode: string; category: string; itemGroup: string };
type Preview = {
  fromDate: string | null; capped: boolean; canImport: boolean;
  metrics: { deliveryNotes: number; eligible: number; toCreate: number; existing: number; toUpdate: number; toLink: number; skipped: number; attention: number };
  samples: Record<'create' | 'existing' | 'skipped' | 'attention', PlanRow[]>;
};
type TestReport = {
  deliveryNote: string; passed: boolean; at: string; steps: { step: string; ok: boolean; detail: string }[];
  customer: { erp: string; name: string; id: number | null };
  assets: { id: number; assetCode: string; itemCode: string; itemName: string; serialNo: string; batchNo: string; qty: number | null; uom: string; deliveryDate: string | null; project: string; category: string; removed: boolean }[];
};
type LogRow = { id: number; mode: string; deliveryNote: string; itemCode: string; serialNo: string; erpCustomer: string; customerName: string | null; customerId: number | null; assetId: number | null; assetCode: string | null; action: string; message: string; createdAt: string };
type Msg = { ok: boolean; text: string } | null;

const err = (e: unknown, d: string) => (e instanceof ApiError ? e.message : d);
const TONE: Record<string, string> = { created: 'green', linked: 'green', updated: '', skipped: 'grey', attention: 'amber', failed: 'red', create: 'green', link: 'green', update: '', existing: 'grey' };

export function AssetImport() {
  const { user } = useAuth();
  const [st, setSt] = useState<Status | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState('');
  const [map, setMap] = useState<Record<string, string>>({});
  const [newGroup, setNewGroup] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [dnNo, setDnNo] = useState('');
  const [report, setReport] = useState<TestReport | null>(null);
  const [pv, setPv] = useState<Preview | null>(null);
  const [tab, setTab] = useState<keyof Preview['samples']>('create');
  const [logKey, setLogKey] = useState(0);

  const load = useCallback(
    () =>
      api<Status>('GET', '/asset-import')
        .then((s) => {
          setSt(s);
          return s;
        })
        .catch((e) => {
          setMsg({ ok: false, text: err(e, 'Could not load.') });
          return null;
        }),
    [],
  );
  useEffect(() => {
    void load().then((s) => {
      if (!s) return;
      setMap(s.settings.groupMap);
      setFromDate(s.settings.fromDate ?? '');
    });
  }, [load]);
  // Follow a running import
  useEffect(() => {
    if (!st?.state.running) return;
    const t = setTimeout(() => void load().then(() => setLogKey((k) => k + 1)), 2000);
    return () => clearTimeout(t);
  }, [st, load]);

  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ ok: true, text });
      await load();
      setLogKey((k) => k + 1);
    } catch (e) {
      setMsg({ ok: false, text: err(e, 'Something went wrong.') });
    } finally {
      setBusy('');
    }
  };

  if (!user?.isAdmin) return <div className="alert alert-error">Only an Admin can import assets from ERPNext.</div>;
  if (!st) return msg ? <div className="alert alert-error">{msg.text}</div> : <p className="loading">Loading…</p>;
  const s = st.settings;
  const groups = [...new Set([...Object.keys(map), ...st.itemGroups.map((g) => g.g), ...(pv ? [...pv.samples.create, ...pv.samples.attention].map((r) => r.itemGroup) : [])].filter(Boolean))].sort();
  const last = st.state.last;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Import assets from ERPNext</h1>
          <p className="muted">
            Submitted Delivery Notes → assets of the right customer. Read-only on ERPNext. <Link to="/assets">Back to Assets</Link>
          </p>
        </div>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
      {!st.configured && <div className="alert alert-warn">ERPNext is not configured on the server (.env).</div>}

      <section className="card erpwo-status">
        <div className="erpwo-kpis">
          {[
            ['Imported assets', st.counts.imported],
            ['Assets linked to a Delivery Note', st.counts.linked],
            ['Delivery Notes', st.counts.notes],
          ].map(([l, n]) => (
            <div key={String(l)} className="erpwo-kpi">
              <b>{Number(n ?? 0)}</b>
              <span>{l}</span>
            </div>
          ))}
        </div>
        {st.state.running && <p className="small">⏳ Import running… {st.state.progress}</p>}
        {!st.state.running && last && (
          <p className="small">
            Last {last.mode === 'schedule' ? 'scheduled ' : ''}import {st.state.finishedAt && formatDateTime(st.state.finishedAt)}: {last.deliveryNotes} Delivery Notes · <b>{last.created} created</b> · {last.linked} linked · {last.updated} updated · {last.existing} already there · {last.skipped} skipped ·{' '}
            <span className={last.attention ? 'text-warn' : ''}>{last.attention} need attention</span> · <span className={last.failed ? 'text-error' : ''}>{last.failed} failed</span>
            {st.state.error && <span className="text-error"> — stopped: {st.state.error}</span>}
          </p>
        )}
      </section>

      <section className="card">
        <h2 className="card-title">1. Item Group → Category</h2>
        <p className="small muted">ERPNext gives an Item Group; HelpDesk Pro uses your asset categories. Unmapped groups become “Other”. Used when an asset is first created; you can change the category on the asset later.</p>
        <div className="table-wrap erpwo-map-table">
          <table className="table compact">
            <thead>
              <tr>
                <th>ERPNext Item Group</th>
                <th>Asset category</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g} className={!map[g] ? 'row-warn' : undefined}>
                  <td>
                    {g} {st.itemGroups.find((x) => x.g === g) && <span className="muted small">({st.itemGroups.find((x) => x.g === g)!.n})</span>}
                  </td>
                  <td>
                    <select value={map[g] ?? ''} onChange={(e) => setMap({ ...map, [g]: e.target.value })} aria-label={`Category for ${g}`}>
                      <option value="">Other (not mapped)</option>
                      {st.categories.map((c) => (
                        <option key={c}>{c}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
              {groups.length === 0 && (
                <tr>
                  <td colSpan={2} className="muted small">
                    No item groups yet — add one below, or run the preview to list them.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="erpwo-row">
          <input type="text" value={newGroup} onChange={(e) => setNewGroup(e.target.value)} placeholder="Add an Item Group, e.g. CCTV Cameras" style={{ maxWidth: 260 }} aria-label="New item group" />
          <button type="button" className="btn btn-secondary btn-small" disabled={!newGroup.trim()} onClick={() => (setMap({ ...map, [newGroup.trim()]: map[newGroup.trim()] ?? '' }), setNewGroup(''))}>
            Add
          </button>
        </div>
        <div className="erpwo-row">
          <label className="small">
            Only Delivery Notes posted from{' '}
            <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} aria-label="From date" />
          </label>
          <span className="small muted">(empty = all)</span>
          <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => void act('save', async () => (await api('PUT', '/asset-import/settings', { groupMap: map, fromDate }), 'Saved.'))}>
            Save
          </button>
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">
          2. Test with one Delivery Note {s.testPassedAt && <span className="badge badge-green">Passed {formatDateTime(s.testPassedAt)} · {s.testDn}</span>}
        </h2>
        <p className="small muted">
          Imports one submitted Delivery Note, imports it again (nothing new may be created), and checks customer, site, items and serial numbers. To test that your edits are kept: edit an imported asset (site, location, status, name…), then run the test again on the same note.
        </p>
        <div className="erpwo-row">
          <input type="text" className="mono" value={dnNo} onChange={(e) => setDnNo(e.target.value)} placeholder="MAT-DN-2026-00012" aria-label="Delivery Note number" style={{ maxWidth: 220 }} />
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={!!busy || !dnNo.trim()}
            onClick={() =>
              void act('test', async () => {
                const r = await api<TestReport>('POST', '/asset-import/test', { deliveryNote: dnNo.trim() });
                setReport(r);
              })
            }
          >
            {busy === 'test' ? 'Testing…' : 'Run test'}
          </button>
        </div>
        {report && (
          <div className={`erpwo-test ${report.passed ? 'ok' : 'bad'}`}>
            <b>
              {report.passed ? '✓ Test passed' : '✗ Test needs attention'} — {report.deliveryNote} · {report.customer.name}
            </b>
            <ul>
              {report.steps.map((x) => (
                <li key={x.step} className={x.ok ? 'ok' : 'bad'}>
                  <span aria-hidden="true">{x.ok ? '✓' : '✗'}</span> {x.step} — <span className="muted">{x.detail}</span>
                </li>
              ))}
            </ul>
            {report.assets.length > 0 && (
              <div className="table-wrap">
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>Asset</th>
                      <th>Item</th>
                      <th>Serial / Qty</th>
                      <th>Batch</th>
                      <th>Delivered</th>
                      <th>Project</th>
                      <th>Category</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.assets.map((a) => (
                      <tr key={a.id}>
                        <td className="mono">{report.customer.id && !a.removed ? <Link to={`/customers/${report.customer.id}/assets/${a.id}/edit`}>{a.assetCode}</Link> : `${a.assetCode}${a.removed ? ' (removed)' : ''}`}</td>
                        <td>
                          <span className="mono small">{a.itemCode}</span> {a.itemName}
                        </td>
                        <td className="mono">{a.serialNo || `Qty ${Number(a.qty)} ${a.uom}`}</td>
                        <td className="mono small">{a.batchNo || '—'}</td>
                        <td className="small">{formatDate(a.deliveryDate)}</td>
                        <td className="mono small">{a.project || '—'}</td>
                        <td className="small">{a.category}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {report.customer.id && (
              <p className="small">
                <Link to={`/customers/${report.customer.id}/assets`}>Open {report.customer.name} → Assets ↗</Link>
              </p>
            )}
          </div>
        )}
      </section>

      <section className="card">
        <h2 className="card-title">3. Preview and import</h2>
        <div className="erpwo-row">
          <button type="button" className="btn btn-secondary btn-small" disabled={!!busy || st.state.running} onClick={() => void act('preview', async () => setPv(await api<Preview>('POST', '/asset-import/preview', {})))}>
            {busy === 'preview' ? 'Reading ERPNext…' : 'Preview assets'}
          </button>
          <span className="small muted">Reads ERPNext only. Nothing is saved.{s.fromDate && ` From ${formatDate(s.fromDate)}.`}</span>
        </div>
        {pv && (
          <>
            <div className="table-wrap" style={{ maxWidth: 460 }}>
              <table className="table compact">
                <tbody>
                  {[
                    ['Delivery Notes found', pv.metrics.deliveryNotes],
                    ['Eligible delivered items', pv.metrics.eligible],
                    ['New assets to create', pv.metrics.toCreate],
                    [`Existing assets (${pv.metrics.toUpdate} to refresh, ${pv.metrics.toLink} hand-entered to link)`, pv.metrics.existing],
                    ['Duplicate / removed records skipped', pv.metrics.skipped],
                    ['Records requiring attention', pv.metrics.attention],
                  ].map(([l, n]) => (
                    <tr key={String(l)}>
                      <td>{l}</td>
                      <td className="num">
                        <b>{Number(n)}</b>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pv.capped && <p className="small text-warn">Preview stopped at the first 5,000 Delivery Notes. Set a from date to narrow it.</p>}
            <div className="tabs small" role="tablist">
              {(['create', 'existing', 'skipped', 'attention'] as const).map((k) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
                  {{ create: 'To create', existing: 'Existing', skipped: 'Skipped', attention: 'Attention' }[k]} ({pv.samples[k].length}
                  {pv.samples[k].length === 100 ? '+' : ''})
                </button>
              ))}
            </div>
            <div className="table-wrap">
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Delivery Note</th>
                    <th>Customer</th>
                    <th>Item</th>
                    <th>Serial / Qty</th>
                    <th>Site</th>
                    <th>Category</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {pv.samples[tab].map((r, i) => (
                    <tr key={i}>
                      <td className="mono small">
                        {r.deliveryNote}
                        <div className="sub">{formatDate(r.postingDate)}</div>
                      </td>
                      <td className="small">{r.customerName}</td>
                      <td className="small">
                        <span className="mono">{r.itemCode}</span> {r.itemName}
                      </td>
                      <td className="mono small">{r.serialNo || (r.qty !== null ? `Qty ${r.qty}` : '—')}</td>
                      <td className="small">{r.siteName || '—'}</td>
                      <td className="small">{r.category}</td>
                      <td className="small">
                        {r.assetCode && <span className="mono">{r.assetCode} </span>}
                        <span className="muted">{r.message}</span>
                      </td>
                    </tr>
                  ))}
                  {pv.samples[tab].length === 0 && (
                    <tr>
                      <td colSpan={7} className="muted small">
                        None.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className="erpwo-row">
          <button
            type="button"
            className="btn btn-small"
            disabled={!!busy || st.state.running || !s.testPassedAt || !pv}
            title={!s.testPassedAt ? 'Pass the one Delivery Note test first' : !pv ? 'Run the preview first' : undefined}
            onClick={() => {
              if (!pv || !window.confirm(`Import now? About ${pv.metrics.toCreate} new assets will be created and ${pv.metrics.toUpdate + pv.metrics.toLink} existing assets updated with their ERPNext details. Nothing is changed in ERPNext.`)) return;
              void act('run', async () => (await api('POST', '/asset-import/run', {}), 'Import started. It runs in the background; the summary appears above.'));
            }}
          >
            Import assets
          </button>
          {!s.testPassedAt && <span className="small muted">Locked until the one Delivery Note test passes.</span>}
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">4. Scheduled import</h2>
        <div className="erpwo-row">
          <span className={`badge badge-${s.scheduleOn ? 'green' : 'grey'}`}>{s.scheduleOn ? 'On' : 'Off'}</span>
          <span className="small">Every 30 minutes, newly submitted Delivery Notes become assets.{s.watermark && ` Checked up to ${s.watermark}.`}</span>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={!!busy || (!s.scheduleOn && !s.testPassedAt)}
            onClick={() => void act('sched', async () => (await api('PUT', '/asset-import/settings', { scheduleOn: !s.scheduleOn }), s.scheduleOn ? 'Scheduled import switched off.' : 'Scheduled import switched on.'))}
          >
            {s.scheduleOn ? 'Switch off' : 'Switch on'}
          </button>
        </div>
      </section>

      <ImportLog key={logKey} />
    </>
  );
}

function ImportLog() {
  const [action, setAction] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<LogRow[] | null>(null);
  useEffect(() => {
    const p = new URLSearchParams({ page: String(page) });
    if (action) p.set('action', action);
    if (q.trim()) p.set('q', q.trim());
    api<{ items: LogRow[] }>('GET', `/asset-import/log?${p}`)
      .then((r) => setRows(r.items))
      .catch(() => setRows([]));
  }, [action, q, page]);
  return (
    <section className="card">
      <h2 className="card-title">Import log</h2>
      <div className="filters">
        <input type="search" value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} placeholder="Delivery Note, serial, item, customer" aria-label="Search log" />
        <select value={action} onChange={(e) => (setAction(e.target.value), setPage(1))} aria-label="Result">
          <option value="">All results</option>
          {['created', 'linked', 'updated', 'skipped', 'attention', 'failed'].map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </div>
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>When</th>
              <th>Result</th>
              <th>Delivery Note</th>
              <th>Customer</th>
              <th>Item / Serial</th>
              <th>Asset</th>
              <th>Message</th>
            </tr>
          </thead>
          <tbody>
            {rows === null && (
              <tr>
                <td colSpan={7}>Loading…</td>
              </tr>
            )}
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
                <td>
                  <span className={`badge badge-${TONE[r.action] || 'grey'}`}>{r.action}</span>
                </td>
                <td className="mono small">{r.deliveryNote}</td>
                <td className="small">{r.customerName ?? <span className="muted">{r.erpCustomer || '—'}</span>}</td>
                <td className="small">
                  <span className="mono">{r.itemCode}</span>
                  {r.serialNo && <div className="sub mono">{r.serialNo}</div>}
                </td>
                <td className="mono small">{r.assetId && r.customerId && r.assetCode ? <Link to={`/customers/${r.customerId}/assets/${r.assetId}/edit`}>{r.assetCode}</Link> : '—'}</td>
                <td className="small muted">{r.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="erpwo-row">
        <button type="button" className="btn btn-secondary btn-small" disabled={page === 1} onClick={() => setPage((p) => p - 1)}>
          Newer
        </button>
        <button type="button" className="btn btn-secondary btn-small" disabled={(rows?.length ?? 0) < 50} onClick={() => setPage((p) => p + 1)}>
          Older
        </button>
      </div>
    </section>
  );
}
