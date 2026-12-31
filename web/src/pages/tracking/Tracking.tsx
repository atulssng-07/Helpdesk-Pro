/** Live Engineer Tracking: GPS devices (Traccar Client), tracking sessions with routes, settings. */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, ApiError, formatDateTime } from '../../api';
import { useAuth } from '../../App';
import { PageActions } from '../../components/PageNav';
import { ago, MapView, type MapLine, type MapMarker } from '../../components/maps';

type Summary = { devices: number; online: number; pending: number; active: number; arrived: number; stale: number; today: number; km_today: number; settings: Settings };
type Settings = { enabled: boolean; onlyDuringVisit: boolean; maxAccuracyM: number; maxSpeedKmh: number; minMoveM: number; staleMinutes: number; abandonHours: number; arrivalDetection: boolean; requireDevice: boolean; linkExpiryHours: number; showEngineerName: boolean; showDistance: boolean; showEta: boolean; showOfficePhone: boolean };
type Device = {
  id: number; engineerId: number; engineerName: string; employeeId: string | null; deviceName: string; identifierHint: string; platform: string; model: string; mobile: string; status: string; remarks: string;
  registeredAt: string; registeredByName: string | null; verifiedAt: string | null; lastOnlineAt: string | null; lastPositionAt: string | null; lastAccuracyM: number | null; lastBatteryPct: number | null; lastCharging: boolean | null; messagesToday: number; connection: string;
};
type Reg = { device: Device; identifier: string; serverUrl: string | null };
type Sess = {
  id: number; ref: string; status: string; startedAt: string; arrivalDetectedAt: string | null; reachedAt: string | null; endedAt: string | null; endReason: string; gpsKm: number; roadKm: number | null; roadMethod: string | null;
  validPoints: number; rejectedPoints: number; lastAt: string | null; lastAccuracyM: number | null; callId: number; callNo: string; engineerId: number; engineerName: string; customerName: string; siteName: string;
};
const TONE: Record<string, string> = { Active: '', Online: '', Pending: 'badge-amber', Offline: 'badge-grey', 'Offline (1 day+)': 'badge-red', 'Never connected': 'badge-amber', Disabled: 'badge-grey', Replaced: 'badge-grey', Completed: '', Cancelled: 'badge-grey', Abandoned: 'badge-red' };
const QUALITY: Record<string, string> = { jump: 'GPS jump', poor_accuracy: 'Poor accuracy', out_of_order: 'Out of order', mock: 'Fake (mock) location' };
const mins = (a: string, b: string | null) => (b ? Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60_000)) : null);

function Kpis({ s }: { s: Summary | null }) {
  if (!s) return null;
  const k = (n: number | string, l: string, tone = '', to?: string) =>
    to ? (
      <Link to={to} className={`el-kpi ${tone}`}>
        <b>{n}</b>
        <span>{l}</span>
      </Link>
    ) : (
      <div className={`el-kpi ${tone}`}>
        <b>{n}</b>
        <span>{l}</span>
      </div>
    );
  return (
    <section className="el-kpis trk-kpis">
      {k(s.devices, 'GPS devices', '', '/tracking/devices')}
      {k(s.online, 'Phones online', 'ok', '/tracking/devices')}
      {k(s.pending, 'Not verified yet', s.pending ? 'warn' : '', '/tracking/devices')}
      {k(s.active, 'Trips being tracked', s.active ? 'ok' : '', '/tracking/sessions?status=Active')}
      {k(s.arrived, 'Arrival detected', '', '/tracking/sessions?status=Active')}
      {k(s.stale, 'GPS stale (active trips)', s.stale ? 'high' : '', '/tracking/sessions?status=Active')}
      {k(s.today, 'Trips today', '', '/tracking/sessions')}
      {k(`${Math.round(s.km_today * 10) / 10}`, 'GPS km today')}
    </section>
  );
}
function useSummary() {
  const [s, setS] = useState<Summary | null>(null);
  const load = useCallback(() => void api<Summary>('GET', '/live/gps/summary').then(setS).catch(() => undefined), []);
  useEffect(load, [load]);
  return [s, load] as const;
}

// ---- Devices -------------------------------------------------------------------------------------------------------

export function TrackingDevices() {
  const { user } = useAuth();
  const admin = !!user?.isAdmin;
  const [sum, reloadSum] = useSummary();
  const [rows, setRows] = useState<Device[] | null>(null);
  const [engs, setEngs] = useState<{ id: number; name: string }[]>([]);
  const [form, setForm] = useState<{ replaceId?: number; engineerId: string; platform: string; model: string; mobile: string; deviceName: string } | null>(null);
  const [reg, setReg] = useState<Reg | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<{ device: Device; events: { id: number; action: string; detail: string; at: string; byName: string | null }[]; recent: { lat: number; lng: number; at: string; accuracyM: number | null; quality: string | null; batteryPct: number | null }[] } | null>(null);
  const load = useCallback(() => {
    api<Device[]>('GET', '/live/gps/devices').then(setRows).catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load.'));
    reloadSum();
  }, [reloadSum]);
  useEffect(() => {
    load();
    api<{ engineers: { id: number; name: string; status: string }[] }>('GET', '/live/engineers').then((b) => setEngs(b.engineers)).catch(() => undefined);
  }, [load]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setBusy(true);
    setErr('');
    try {
      const body = { engineerId: Number(form.engineerId), platform: form.platform, model: form.model, mobile: form.mobile, deviceName: form.deviceName };
      const r = await api<Reg>('POST', form.replaceId ? `/live/gps/devices/${form.replaceId}/replace` : '/live/gps/devices', body);
      setReg(r);
      setForm(null);
      load();
    } catch (x) {
      setErr(x instanceof ApiError ? Object.values(x.fields)[0] ?? x.message : 'Could not reach the server.');
    } finally {
      setBusy(false);
    }
  };
  const act = async (d: Device, what: 'disable' | 'enable') => {
    const reason = what === 'disable' ? window.prompt(`Disable ${d.engineerName}'s device? Its GPS is refused from now on. Reason:`, 'Phone lost / changed') : '';
    if (reason === null) return;
    try {
      await api('POST', `/live/gps/devices/${d.id}/${what}`, { reason });
      setMsg(what === 'disable' ? 'Device disabled.' : 'Device enabled.');
      load();
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : 'Could not reach the server.');
    }
  };
  const open = (d: Device) => void api<NonNullable<typeof detail>>('GET', `/live/gps/devices/${d.id}`).then(setDetail).catch(() => undefined);
  const without = engs.filter((e) => !rows?.some((d) => d.engineerId === e.id && ['Pending', 'Active'].includes(d.status)));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>GPS Devices</h1>
          <p className="muted">Engineers’ phones running Traccar Client. GPS is stored only during a visit (Start Visit → Reached).</p>
        </div>
        <PageActions>
          {admin && (
            <button type="button" className="btn" onClick={() => (setReg(null), setForm({ engineerId: '', platform: 'Android', model: '', mobile: '', deviceName: '' }))}>
              + Register device
            </button>
          )}
        </PageActions>
      </div>
      <Kpis s={sum} />
      {err && <div className="alert alert-error">{err}</div>}
      {msg && <div className="alert alert-success">{msg}</div>}
      {reg && <SetupCard reg={reg} onClose={() => setReg(null)} />}
      {form && (
        <form className="card form" onSubmit={submit} noValidate>
          <h2 className="section-title">{form.replaceId ? 'Replace device' : 'Register a phone'}</h2>
          <div className="field-row">
            <div className="field">
              <label htmlFor="g-eng">
                Engineer <span className="req">*</span>
              </label>
              <select id="g-eng" value={form.engineerId} disabled={!!form.replaceId} onChange={(e) => setForm({ ...form, engineerId: e.target.value })}>
                <option value="">— Choose —</option>
                {(form.replaceId ? engs : without).map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="g-os">Operating system</label>
              <select id="g-os" value={form.platform} onChange={(e) => setForm({ ...form, platform: e.target.value })}>
                <option>Android</option>
                <option>iOS</option>
              </select>
            </div>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="g-model">Phone model</label>
              <input id="g-model" value={form.model} placeholder="Redmi Note 13" onChange={(e) => setForm({ ...form, model: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="g-mob">Mobile number</label>
              <input id="g-mob" value={form.mobile} placeholder="Engineer's mobile (optional)" onChange={(e) => setForm({ ...form, mobile: e.target.value })} />
            </div>
          </div>
          <p className="hint">A secret device identifier is created. You type it into Traccar Client on the phone; it is shown only once.</p>
          <div className="form-actions">
            <button type="submit" className="btn" disabled={busy || !form.engineerId}>
              {busy ? 'Creating…' : form.replaceId ? 'Replace device' : 'Register'}
            </button>
            <button type="button" className="link-btn" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Engineer</th>
              <th>Device</th>
              <th>Status</th>
              <th>Last message</th>
              <th>Battery</th>
              <th>Registered</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {!rows && (
              <tr>
                <td colSpan={7} className="empty">
                  Loading…
                </td>
              </tr>
            )}
            {rows?.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  No phones registered yet.{admin ? ' Press “+ Register device”.' : ''}
                </td>
              </tr>
            )}
            {rows?.map((d) => (
              <tr key={d.id} className={['Disabled', 'Replaced'].includes(d.status) ? 'row-muted' : ''}>
                <td>
                  <b>{d.engineerName}</b>
                  <div className="sub">{d.employeeId ?? ''}</div>
                </td>
                <td className="small">
                  {d.platform}
                  {d.model ? ` · ${d.model}` : ''}
                  <div className="sub mono">ID …{d.identifierHint}</div>
                </td>
                <td>
                  <span className={`badge ${TONE[d.connection] ?? ''}`}>{d.connection}</span>
                </td>
                <td className="small nowrap">{d.lastOnlineAt ? `${ago(d.lastOnlineAt)}` : '—'}{d.lastAccuracyM != null && <div className="sub">± {d.lastAccuracyM} m</div>}</td>
                <td className="small">{d.lastBatteryPct != null ? `${d.lastBatteryPct}%${d.lastCharging ? ' ⚡' : ''}` : '—'}</td>
                <td className="small nowrap">{formatDateTime(d.registeredAt)}</td>
                <td>
                  <div className="row-actions">
                    <button type="button" className="link-btn" onClick={() => open(d)}>
                      Test GPS / history
                    </button>
                    {admin && ['Pending', 'Active'].includes(d.status) && (
                      <>
                        <button type="button" className="link-btn" onClick={() => (setReg(null), setForm({ replaceId: d.id, engineerId: String(d.engineerId), platform: d.platform, model: '', mobile: d.mobile, deviceName: '' }))}>
                          Replace
                        </button>
                        <button type="button" className="link-btn danger" onClick={() => void act(d, 'disable')}>
                          Disable
                        </button>
                      </>
                    )}
                    {admin && d.status === 'Disabled' && (
                      <button type="button" className="link-btn" onClick={() => void act(d, 'enable')}>
                        Enable
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {detail && (
        <div className="el-drawer-back" onClick={() => setDetail(null)}>
          <aside className="el-drawer" role="dialog" aria-modal="true" aria-label="Device" onClick={(e) => e.stopPropagation()}>
            <div className="el-drawer-head">
              <div>
                <div className="small muted">GPS device …{detail.device.identifierHint}</div>
                <h2>{detail.device.engineerName}</h2>
                <span className={`badge ${TONE[detail.device.status] ?? ''}`}>{detail.device.status}</span>
              </div>
              <button type="button" className="err-x" aria-label="Close" onClick={() => setDetail(null)}>
                ×
              </button>
            </div>
            <h3 className="section-title">Test GPS — last positions stored</h3>
            {detail.recent.length === 0 ? (
              <p className="hint">{detail.device.lastOnlineAt ? `The phone is connected (last message ${ago(detail.device.lastOnlineAt)}), but positions are stored only during a visit. Start a test visit to see points here.` : 'Nothing received yet. Check the identifier and server URL in Traccar Client and switch Service status ON.'}</p>
            ) : (
              <>
                <MapView height={220} markers={detail.recent.filter((p) => !p.quality).slice(0, 1).map((p) => ({ id: 'last', point: { lat: p.lat, lng: p.lng }, kind: 'live' as const, accuracyM: p.accuracyM, title: formatDateTime(p.at) }))} lines={[{ id: 'r', points: detail.recent.filter((p) => !p.quality).map((p) => [p.lat, p.lng] as [number, number]).reverse() }]} />
                <ul className="ea-hist">
                  {detail.recent.map((p, n) => (
                    <li key={n}>
                      {formatDateTime(p.at)} · ± {p.accuracyM ?? '?'} m{p.batteryPct != null ? ` · battery ${p.batteryPct}%` : ''} {p.quality && <span className="badge badge-amber">{QUALITY[p.quality] ?? p.quality}</span>}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <h3 className="section-title">History</h3>
            <ol className="el-timeline">
              {detail.events.map((ev) => (
                <li key={ev.id}>
                  <span className="small muted">{formatDateTime(ev.at)}</span> <b>{ev.action}</b>
                  {ev.byName && <span className="small"> · by {ev.byName}</span>}
                  {ev.detail && <div className="small muted">{ev.detail}</div>}
                </li>
              ))}
            </ol>
          </aside>
        </div>
      )}
    </>
  );
}

function SetupCard({ reg, onClose }: { reg: Reg; onClose: () => void }) {
  const [copied, setCopied] = useState('');
  const copy = (v: string, what: string) => void navigator.clipboard?.writeText(v).then(() => setCopied(what));
  return (
    <section className="card trk-setup" aria-label="Phone setup">
      <h2 className="section-title">Set up {reg.device.deviceName}</h2>
      <p className="alert alert-warn small">Copy the device identifier now — it will not be shown again. (Lost it? Use Replace.)</p>
      <ol>
        <li>
          On the engineer’s phone install <b>Traccar Client</b> (Google Play / App Store, free).
        </li>
        <li>
          <b>Device identifier:</b> <code className="trk-code">{reg.identifier}</code>{' '}
          <button type="button" className="btn btn-small btn-secondary" onClick={() => copy(reg.identifier, 'id')}>
            {copied === 'id' ? 'Copied' : 'Copy'}
          </button>
        </li>
        <li>
          <b>Server URL:</b>{' '}
          {reg.serverUrl ? (
            <>
              <code className="trk-code">{reg.serverUrl}</code>{' '}
              <button type="button" className="btn btn-small btn-secondary" onClick={() => copy(reg.serverUrl!, 'url')}>
                {copied === 'url' ? 'Copied' : 'Copy'}
              </button>
            </>
          ) : (
            <span className="error">PUBLIC_URL is not set on the server — set it to the HTTPS address first.</span>
          )}
        </li>
        <li>
          Location accuracy <b>High</b>, frequency about <b>60 seconds</b>; allow location <b>“All the time”</b>; turn off <b>battery optimisation</b> for Traccar Client.
        </li>
        <li>
          Switch <b>Service status ON</b>. The device turns <b>Active</b> here when the first message arrives.
        </li>
      </ol>
      <p className="hint">Positions are stored only during a visit the engineer started in HelpDesk Pro; off duty the phone only reports that it is online.</p>
      <button type="button" className="btn btn-small" onClick={onClose}>
        Done
      </button>
    </section>
  );
}

// ---- Sessions ------------------------------------------------------------------------------------------------------

export function TrackingSessions() {
  const [params, setParams] = useSearchParams();
  const [sum] = useSummary();
  const [data, setData] = useState<{ items: Sess[]; total: number; page: number; pages: number } | null>(null);
  const qs = params.toString();
  useEffect(() => {
    api<typeof data>('GET', `/live/gps/sessions?${qs}`).then(setData).catch(() => undefined);
  }, [qs]);
  const set = (k: string, v: string) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v);
    else p.delete(k);
    p.delete('page');
    setParams(p, { replace: true });
  };
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Tracking Sessions</h1>
          <p className="muted">One row per trip: Start Visit → Reached. GPS km is measured from validated points; road km is the estimated route.</p>
        </div>
      </div>
      <Kpis s={sum} />
      <div className="filters">
        <input type="search" defaultValue={params.get('q') ?? ''} placeholder="Call no., customer, TRK ref (Enter)" onKeyDown={(e) => e.key === 'Enter' && set('q', (e.target as HTMLInputElement).value)} aria-label="Search" />
        <select value={params.get('status') ?? ''} onChange={(e) => set('status', e.target.value)} aria-label="Status">
          <option value="">All statuses</option>
          {['Active', 'Completed', 'Cancelled', 'Abandoned'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <label className="filter-date">
          <input type="date" value={params.get('from') ?? ''} onChange={(e) => set('from', e.target.value)} aria-label="From" />
          <span className="muted small">to</span>
          <input type="date" value={params.get('to') ?? ''} onChange={(e) => set('to', e.target.value)} aria-label="To" />
        </label>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Session</th>
              <th>Engineer</th>
              <th>Call · customer</th>
              <th>Started</th>
              <th>Arrival</th>
              <th>Travel</th>
              <th>GPS km</th>
              <th>Road km</th>
              <th>GPS quality</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={10} className="empty">
                  No tracking sessions match.
                </td>
              </tr>
            )}
            {data?.items.map((s) => {
              const travel = mins(s.startedAt, s.reachedAt ?? s.arrivalDetectedAt);
              const total = s.validPoints + s.rejectedPoints;
              const stale = s.status === 'Active' && s.lastAt && Date.now() - new Date(s.lastAt).getTime() > (sum?.settings.staleMinutes ?? 10) * 60_000;
              return (
                <tr key={s.id}>
                  <td>
                    <Link to={`/tracking/sessions/${s.id}`} className="mono">
                      {s.ref}
                    </Link>
                  </td>
                  <td className="small">{s.engineerName}</td>
                  <td className="small">
                    <Link to={`/calls/${s.callId}`}>{s.callNo}</Link>
                    <div className="sub">
                      {s.customerName} · {s.siteName}
                    </div>
                  </td>
                  <td className="small nowrap">{formatDateTime(s.startedAt)}</td>
                  <td className="small nowrap">
                    {s.reachedAt ? formatDateTime(s.reachedAt) : s.arrivalDetectedAt ? <span>{formatDateTime(s.arrivalDetectedAt)} <span className="sub">(GPS)</span></span> : '—'}
                  </td>
                  <td className="small">{travel != null ? `${travel} min` : '—'}</td>
                  <td className="small">{s.validPoints > 1 ? `${s.gpsKm} km` : '—'}</td>
                  <td className="small">{s.roadKm != null ? `${s.roadKm} km${s.roadMethod === 'estimated' ? ' (est.)' : ''}` : '—'}</td>
                  <td className="small">{total ? `${s.validPoints}/${total} points used` : 'no GPS'}</td>
                  <td>
                    <span className={`badge ${TONE[s.status] ?? ''}`}>{s.status}</span>
                    {stale && <div className="sub text-warn">GPS stale</div>}
                    {s.endReason && s.status !== 'Active' && <div className="sub">{s.endReason}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function TrackingSessionDetail() {
  const { sessId } = useParams();
  const [d, setD] = useState<{ session: Sess & { startLat: number | null; startLng: number | null; destLat: number | null; destLng: number | null; lastLat: number | null; lastLng: number | null }; route: { lat: number; lng: number; at: string; accuracyM: number | null; speedKmh: number | null }[]; rejected: { lat: number; lng: number; at: string; quality: string }[]; rejectedBy: Record<string, number> } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api<NonNullable<typeof d>>('GET', `/live/gps/sessions/${sessId}`).then(setD).catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load.'));
  }, [sessId]);
  const { markers, lines } = useMemo(() => {
    const m: MapMarker[] = [];
    const l: MapLine[] = [];
    if (!d) return { markers: m, lines: l };
    const s = d.session;
    if (s.destLat != null && s.destLng != null) m.push({ id: 'site', point: { lat: s.destLat, lng: s.destLng }, kind: 'site', label: s.siteName });
    if (s.startLat != null && s.startLng != null) m.push({ id: 'start', point: { lat: s.startLat, lng: s.startLng }, kind: 'base', title: 'Start' });
    if (s.lastLat != null && s.lastLng != null) m.push({ id: 'last', point: { lat: s.lastLat, lng: s.lastLng }, kind: s.status === 'Active' ? 'moving' : 'engineer', label: s.engineerName, accuracyM: s.lastAccuracyM });
    for (const [n, r] of d.rejected.entries()) m.push({ id: `x${n}`, point: { lat: r.lat, lng: r.lng }, kind: 'stale', title: `${QUALITY[r.quality] ?? r.quality} · ${formatDateTime(r.at)}` });
    if (d.route.length > 1) l.push({ id: 'route', points: d.route.map((p) => [p.lat, p.lng] as [number, number]) });
    return { markers: m, lines: l };
  }, [d]);
  if (err) return <div className="alert alert-error">{err}</div>;
  if (!d) return <p className="loading">Loading…</p>;
  const s = d.session;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{s.ref}</h1>
          <p className="muted">
            {s.engineerName} → <Link to={`/calls/${s.callId}`}>{s.callNo}</Link> · {s.customerName} · {s.siteName} · <span className={`badge ${TONE[s.status] ?? ''}`}>{s.status}</span>
          </p>
        </div>
      </div>
      <div className="trk-detail">
        <div className="card">
          <MapView markers={markers} lines={lines} height={460} />
          <p className="hint">Blue line: validated GPS points. Grey dots: points not used ({Object.entries(d.rejectedBy).map(([k, v]) => `${QUALITY[k] ?? k} ${v}`).join(', ') || 'none'}).</p>
        </div>
        <div className="card">
          <dl className="ua-dl">
            <dt>Started</dt>
            <dd>{formatDateTime(s.startedAt)}</dd>
            <dt>Arrival (GPS)</dt>
            <dd>{s.arrivalDetectedAt ? formatDateTime(s.arrivalDetectedAt) : '—'}</dd>
            <dt>Reached (confirmed)</dt>
            <dd>{s.reachedAt ? formatDateTime(s.reachedAt) : '—'}</dd>
            <dt>Ended</dt>
            <dd>{s.endedAt ? `${formatDateTime(s.endedAt)} — ${s.endReason}` : 'still active'}</dd>
            <dt>Travel time</dt>
            <dd>{mins(s.startedAt, s.reachedAt ?? s.arrivalDetectedAt) ?? '—'} min</dd>
            <dt>GPS distance</dt>
            <dd>{s.gpsKm} km <span className="sub">(measured, {s.validPoints} points)</span></dd>
            <dt>Road distance</dt>
            <dd>{s.roadKm != null ? `${s.roadKm} km` : '—'} <span className="sub">{s.roadKm != null ? (s.roadMethod === 'road' ? '(estimated, road route start → site)' : '(estimated, straight line × factor)') : ''}</span></dd>
            <dt>Last GPS</dt>
            <dd>{s.lastAt ? `${formatDateTime(s.lastAt)}${s.lastAccuracyM != null ? ` · ± ${s.lastAccuracyM} m` : ''}` : '—'}</dd>
          </dl>
        </div>
      </div>
    </>
  );
}

// ---- Settings ------------------------------------------------------------------------------------------------------

export function TrackingSettings() {
  const { user } = useAuth();
  const [s, setS] = useState<Settings | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  useEffect(() => {
    api<{ settings: Settings; serverUrl: string | null }>('GET', '/live/gps/settings').then((r) => (setS(r.settings), setUrl(r.serverUrl))).catch(() => undefined);
  }, []);
  if (!s) return <p className="loading">Loading…</p>;
  const ro = !user?.isAdmin;
  const save = async () => {
    setMsg(null);
    setFields({});
    try {
      setS(await api<Settings>('PUT', '/live/gps/settings', s));
      setMsg({ ok: true, text: 'Saved.' });
    } catch (x) {
      if (x instanceof ApiError) setFields(x.fields);
      setMsg({ ok: false, text: x instanceof ApiError ? x.message : 'Could not reach the server.' });
    }
  };
  const chk = (k: keyof Settings, label: string, hint?: string) => (
    <label className="chk">
      <input type="checkbox" checked={!!s[k]} disabled={ro} onChange={(e) => setS({ ...s, [k]: e.target.checked })} /> {label}
      {hint && <span className="sub"> — {hint}</span>}
    </label>
  );
  const numF = (k: keyof Settings, label: string, unit: string) => (
    <div className="field">
      <label htmlFor={`ts-${k}`}>{label}</label>
      <div className="trk-num">
        <input id={`ts-${k}`} type="number" value={Number(s[k])} disabled={ro} onChange={(e) => setS({ ...s, [k]: Number(e.target.value) })} /> <span className="muted small">{unit}</span>
      </div>
      {fields[k] && <p className="error">{fields[k]}</p>}
    </div>
  );
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Tracking Settings</h1>
          <p className="muted">Background GPS from Traccar Client on engineers’ phones.</p>
        </div>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
      <section className="card">
        <h2 className="section-title">Connection</h2>
        <p>
          Server URL for Traccar Client: {url ? <code className="trk-code">{url}</code> : <span className="error">set PUBLIC_URL (HTTPS) on the server first</span>}
        </p>
        <p className="hint">The phone must reach this address over the internet (HTTPS). A Codespaces address works only while the Codespace is running and port 3000 is Public.</p>
      </section>
      <section className="card">
        <h2 className="section-title">Tracking &amp; privacy</h2>
        <div className="ua-grid">
          {chk('enabled', 'GPS tracking on')}
          {chk('onlyDuringVisit', 'Store GPS only during an active visit', 'recommended; no off-duty tracking')}
          {chk('arrivalDetection', 'Detect arrival in the site geo-fence', 'notifies the coordinator; engineer still confirms Reached')}
          {chk('requireDevice', 'Start Visit only with a registered phone sending GPS')}
        </div>
      </section>
      <section className="card">
        <h2 className="section-title">Customer tracking link</h2>
        <div className="ua-grid">
          {chk('showEngineerName', 'Show the engineer’s name')}
          {chk('showDistance', 'Show distance remaining')}
          {chk('showEta', 'Show estimated arrival (only from a real road route)')}
          {chk('showOfficePhone', 'Show “Call Dreamzcraft” button')}
        </div>
        <div className="field-row">
          {numF('linkExpiryHours', 'Link stops after the visit ends', 'hours')}
          <div className="field" />
        </div>
        <p className="hint">The customer never sees the engineer’s phone number, other engineers or other customers. Links can be withdrawn from the call or from Tracking Links.</p>
      </section>
      <section className="card">
        <h2 className="section-title">GPS validation</h2>
        <div className="field-row">
          {numF('maxAccuracyM', 'Ignore points less accurate than', 'm')}
          {numF('maxSpeedKmh', 'Treat faster movement as a GPS jump', 'km/h')}
        </div>
        <div className="field-row">
          {numF('minMoveM', 'Do not store moves smaller than', 'm')}
          {numF('staleMinutes', 'Show position as stale after', 'minutes')}
        </div>
        <div className="field-row">
          {numF('abandonHours', 'Close a trip with no GPS after', 'hours')}
          <div className="field" />
        </div>
        {!ro && (
          <div className="form-actions">
            <button type="button" className="btn" onClick={() => void save()}>
              Save settings
            </button>
          </div>
        )}
      </section>
    </>
  );
}

// ---- Customer tracking links -----------------------------------------------------------------------------------------

type LinkRow = { id: number; callId: number; callNo: string; customerName: string; siteName: string; state: string; createdAt: string; createdByName: string | null; sharedAt: string | null; sharedVia: string; accessCount: number; lastAccessAt: string | null; expiresAt: string; revokedAt: string | null; revokeReason: string };
export function TrackingLinks() {
  const [rows, setRows] = useState<LinkRow[] | null>(null);
  const [q, setQ] = useState('');
  const [state, setState] = useState('');
  const [log, setLog] = useState<{ row: LinkRow; items: { at: string; result: string; device: string; visitor: string }[] } | null>(null);
  const load = useCallback(() => void api<LinkRow[]>('GET', `/live/gps/links?q=${encodeURIComponent(q)}&state=${state}`).then(setRows).catch(() => setRows([])), [q, state]);
  useEffect(load, [load]);
  const revoke = async (r: LinkRow) => {
    if (!window.confirm(`Withdraw the tracking link for ${r.callNo}? The customer can no longer open it.`)) return;
    await api('POST', `/calls/${r.callId}/track-link/revoke`, { reason: 'Withdrawn from Tracking Links' }).catch(() => undefined);
    load();
  };
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Customer Tracking Links</h1>
          <p className="muted">Links sent to customers. Tokens are stored hashed; each link opens only its own visit.</p>
        </div>
      </div>
      <div className="filters">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Call no. or customer" aria-label="Search" />
        <select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="">All</option>
          <option>Active</option>
          <option>Expired</option>
          <option>Revoked</option>
        </select>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Call · customer</th>
              <th>Status</th>
              <th>Created</th>
              <th>Shared</th>
              <th>Opened</th>
              <th>Stops</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {rows?.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  No links yet. They are made from a call (“Customer tracking link”).
                </td>
              </tr>
            )}
            {rows?.map((r) => (
              <tr key={r.id} className={r.state === 'Active' ? '' : 'row-muted'}>
                <td className="small">
                  <Link to={`/calls/${r.callId}#tracking`}>{r.callNo}</Link>
                  <div className="sub">
                    {r.customerName} · {r.siteName}
                  </div>
                </td>
                <td>
                  <span className={`badge ${r.state === 'Active' ? '' : r.state === 'Revoked' ? 'badge-red' : 'badge-grey'}`}>{r.state}</span>
                  {r.revokeReason && <div className="sub">{r.revokeReason}</div>}
                </td>
                <td className="small nowrap">
                  {formatDateTime(r.createdAt)}
                  {r.createdByName && <div className="sub">{r.createdByName}</div>}
                </td>
                <td className="small">{r.sharedAt ? `${r.sharedVia} · ${ago(r.sharedAt)}` : '—'}</td>
                <td className="small">{r.accessCount ? `${r.accessCount}× · last ${ago(r.lastAccessAt)}` : 'not opened'}</td>
                <td className="small nowrap">{formatDateTime(r.expiresAt)}</td>
                <td>
                  <div className="row-actions">
                    <button type="button" className="link-btn" onClick={() => void api<{ at: string; result: string; device: string; visitor: string }[]>('GET', `/live/gps/links/${r.id}/access`).then((items) => setLog({ row: r, items }))}>
                      Access log
                    </button>
                    {r.state === 'Active' && (
                      <button type="button" className="link-btn danger" onClick={() => void revoke(r)}>
                        Withdraw
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {log && (
        <div className="el-drawer-back" onClick={() => setLog(null)}>
          <aside className="el-drawer" role="dialog" aria-modal="true" aria-label="Access log" onClick={(e) => e.stopPropagation()}>
            <div className="el-drawer-head">
              <div>
                <div className="small muted">Who opened the link</div>
                <h2>{log.row.callNo}</h2>
              </div>
              <button type="button" className="err-x" aria-label="Close" onClick={() => setLog(null)}>
                ×
              </button>
            </div>
            {log.items.length === 0 && <p className="muted">Not opened yet.</p>}
            <ul className="ea-hist">
              {log.items.map((x, n) => (
                <li key={n}>
                  {formatDateTime(x.at)} · <b>{x.result}</b> · {x.device} <span className="sub mono">visitor {x.visitor.slice(0, 6)}</span>
                </li>
              ))}
            </ul>
            <p className="hint">Visitors are recorded as an anonymous code (no IP address is stored); repeat views within 10 minutes count once.</p>
          </aside>
        </div>
      )}
    </>
  );
}
