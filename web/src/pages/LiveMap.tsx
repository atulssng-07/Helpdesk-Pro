/** Live map for coordinators: where every engineer is, today's job sites, a day's GPS trail. */
import { PageActions } from '../components/PageNav';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, NavLink } from 'react-router';
import { api, ApiError, getZones, todayIST, type LiveBoard, type LiveEngineer, type Trail, type Zone } from '../api';
import { ago, escapeHtml, MapView, type MapLine, type MapMarker } from '../components/maps';
import { AttendanceDot } from './lystloc/Lystloc';

const STATE_TEXT: Record<LiveEngineer['state'], string> = { 'on the way': 'On the way', 'at site': 'At site', live: 'Live', recent: 'Seen recently', 'no signal': 'No signal' };
const STATE_KIND: Record<LiveEngineer['state'], MapMarker['kind']> = { 'on the way': 'moving', 'at site': 'atsite', live: 'live', recent: 'stale', 'no signal': 'stale' };
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

export function LiveMap() {
  const [board, setBoard] = useState<LiveBoard | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [zoneId, setZoneId] = useState('');
  const [chosen, setChosen] = useState<number | null>(null);
  const [trailDate, setTrailDate] = useState(todayIST());
  const [trail, setTrail] = useState<Trail | null>(null);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState<Date | null>(null);
  const [lyBusy, setLyBusy] = useState(false);
  const [lyMsg, setLyMsg] = useState('');
  const readLystloc = async () => {
    setLyBusy(true);
    setLyMsg('');
    try {
      const r = await api<{ employees: number; moved: number; unknownEmployeeIds: string[] }>('POST', '/lystloc/live/refresh', {});
      setLyMsg(`Lystloc: ${r.employees} staff, ${r.moved} new positions${r.unknownEmployeeIds.length ? ` · not linked: ${r.unknownEmployeeIds.join(', ')} (Attendance → Staff link)` : ''}.`);
      load();
    } catch (err) {
      setLyMsg(err instanceof ApiError ? err.message : 'Could not read Lystloc.');
    } finally {
      setLyBusy(false);
    }
  };
  // Engineer list: a slide panel (open on a big screen, closed on a phone)
  const [panel, setPanel] = useState(() => window.innerWidth > 900);

  const load = useCallback(() => {
    api<LiveBoard>('GET', `/live/engineers${zoneId ? `?zoneId=${zoneId}` : ''}`)
      .then((b) => {
        setBoard(b);
        setUpdated(new Date());
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load. Retrying…'));
  }, [zoneId]);

  useEffect(() => {
    getZones().then(setZones).catch(() => undefined);
  }, []);
  // Real-time: Server-Sent Events move markers at once; a full refresh still runs (every 20 s without the stream,
  // every 60 s with it) so derived fields (state, distance, signal) stay right. Bursts are collapsed.
  const [rt, setRt] = useState<'connecting' | 'live' | 'polling'>('connecting');
  const [flash, setFlash] = useState<Record<number, number>>({});
  useEffect(() => {
    load();
    let poll = setInterval(load, 20_000);
    let es: EventSource | null = null;
    let refresh: ReturnType<typeof setTimeout> | null = null;
    if (typeof EventSource !== 'undefined') {
      es = new EventSource('/api/live/stream');
      es.addEventListener('hello', () => {
        setRt('live');
        clearInterval(poll);
        poll = setInterval(load, 60_000);
        load(); // catch up after a reconnect
      });
      const onPos = (ev: MessageEvent) => {
        const p = JSON.parse(ev.data as string) as { id: number; lat: number | null; lng: number | null; accuracyM: number | null; speedKmh: number | null; seenAt: string | null; source: string | null };
        setBoard((b) => (b ? { ...b, engineers: b.engineers.map((e) => (e.id === p.id ? { ...e, position: p.lat != null && p.lng != null ? { lat: p.lat, lng: p.lng } : e.position, accuracyM: p.accuracyM, speedKmh: p.speedKmh, seenAt: p.seenAt, source: (p.source ?? e.source) as LiveEngineer["source"], ageMinutes: 0, signal: e.tracking ? 'Live' : e.signal } : e)) } : b));
        setFlash((f) => ({ ...f, [p.id]: Date.now() }));
        setUpdated(new Date());
        if (refresh) clearTimeout(refresh);
        refresh = setTimeout(load, 3000);
      };
      es.addEventListener('position', onPos);
      es.addEventListener('trip', onPos);
      es.onerror = () => {
        // The browser reconnects by itself; meanwhile poll every 20 s
        setRt('polling');
        clearInterval(poll);
        poll = setInterval(load, 20_000);
      };
    } else setRt('polling');
    return () => {
      clearInterval(poll);
      if (refresh) clearTimeout(refresh);
      es?.close();
    };
  }, [load]);

  useEffect(() => {
    if (!chosen) return setTrail(null);
    api<Trail>('GET', `/live/engineers/${chosen}/trail?date=${trailDate}`).then(setTrail).catch(() => setTrail(null));
  }, [chosen, trailDate, updated]);

  const eng = board?.engineers.find((e) => e.id === chosen) ?? null;
  const markers = useMemo(() => {
    const m: MapMarker[] = [];
    for (const s of board?.sites ?? []) {
      m.push({ id: `s${s.id}`, point: s, kind: 'site', title: s.name, popup: `<b>${escapeHtml(s.name)}</b><br>${escapeHtml(s.customerName)}, ${escapeHtml(s.city)}<br>${s.calls.map(escapeHtml).join(', ')}` });
    }
    for (const e of board?.engineers ?? []) {
      if (!e.position) continue;
      m.push({
        id: `e${e.id}`,
        point: e.position,
        kind: e.signal && e.signal !== 'Live' && (e.state === 'on the way' || e.state === 'live') ? 'stale' : STATE_KIND[e.state],
        label: e.name.split(' ')[0],
        accuracyM: e.id === chosen ? e.accuracyM : null,
        popup: `<b>${escapeHtml(e.name)}</b>${e.attendance ? ` · ${escapeHtml(e.attendance.status)}${e.attendance.firstIn ? ` (in ${hhmm(e.attendance.firstIn)}${e.attendance.lastOut ? `, out ${hhmm(e.attendance.lastOut)}` : ''})` : ''}` : ''}<br>${STATE_TEXT[e.state]}${e.signal ? ` · ${escapeHtml(e.signal)}` : ''} · last update ${e.seenAt ? ago(e.seenAt) : '—'}${e.source ? ` (${e.source})` : ''}${e.address ? `<br>${escapeHtml(e.address)}` : ''}${e.current ? `<br>${escapeHtml(e.current.callNo)}: ${escapeHtml(e.current.siteName)}` : ''}`,
      });
    }
    return m;
  }, [board, chosen]);
  const lines: MapLine[] = trail && trail.points.length > 1 ? [{ id: 'trail', points: trail.points.map((p) => [p.lat, p.lng]), color: '#e8590c' }] : [];

  const counts = (board?.engineers ?? []).reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.state]: (acc[e.state] ?? 0) + 1 }), {});

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Live Map</h1>
          <p className="muted">
            Engineers&apos; last known position and today&apos;s job sites.{' '}
            <span className={`rt-badge rt-${rt}`}>{rt === 'live' ? '● Real-time' : rt === 'polling' ? '◌ Reconnecting — refreshing every 20 s' : '◌ Connecting…'}</span>
            {updated ? ` · last update ${new Date(updated).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : ''}
          </p>
        </div>
        <PageActions>
        <div className="head-actions">
          <button type="button" className="btn btn-secondary btn-small" disabled={lyBusy} onClick={() => void readLystloc()} title="Read engineers' latest positions from Lystloc now">
            {lyBusy ? 'Reading…' : 'Refresh from Lystloc'}
          </button>
          <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} aria-label="Zone">
            <option value="">All zones</option>
            {zones.map((z) => (
              <option key={z.id} value={z.id}>
                {z.name}
              </option>
            ))}
          </select>
        </div>
        </PageActions>
      </div>
      <nav className="tabs record-tabs" aria-label="Field">
        <NavLink to="/live">Live Map</NavLink>
        <NavLink to="/lystloc" end>
          Attendance & site visits
        </NavLink>
      </nav>
      {error && <div className="alert alert-error">{error}</div>}
      {lyMsg && <div className="alert alert-success">{lyMsg}</div>}
      {board && board.noLocationJobs.length > 0 && (
        <div className="alert alert-warn">Today&apos;s jobs at sites with no location: {board.noLocationJobs.join(', ')}. Ask those customers for the location.</div>
      )}

      <div className={`live-layout${panel ? ' panel-open' : ''}`}>
        <div className="live-map">
          <button type="button" className="panel-toggle" onClick={() => setPanel((v) => !v)} aria-expanded={panel}>
            {panel ? '✕ Hide list' : `☰ Engineers (${board?.engineers.length ?? 0})`}
          </button>
          <MapView markers={markers} lines={lines} height="calc(100vh - 230px)" fitKey={`${zoneId}|${board ? 'loaded' : ''}|${chosen ?? ''}|${trail ? trail.points.length > 1 : ''}`} focus={eng?.position ?? null} onMarkerClick={(id) => id.startsWith('e') && setChosen(Number(id.slice(1)))} />
          <div className="legend small">
            <span className="lg moving">On the way</span>
            <span className="lg atsite">At site</span>
            <span className="lg live">Live (≤ 5 min)</span>
            <span className="lg stale">Older</span>
            <span className="lg site">Job site</span>
            <span>
              <AttendanceDot status="Present" /> Present · <AttendanceDot status="Checked out" /> Checked out (Lystloc)
            </span>
          </div>
        </div>

        {panel && <div className="live-backdrop" onClick={() => setPanel(false)} />}
        <aside className={`live-list slide-panel${panel ? ' opened' : ''}`} aria-hidden={!panel}>
          <div className="slide-head">
            <strong>Engineers</strong>
            <button type="button" className="sidebar-close-btn" onClick={() => setPanel(false)} aria-label="Close list">
              ✕
            </button>
          </div>
          <div className="chips small">
            {Object.entries(STATE_TEXT).map(([k, label]) => (counts[k] ? <span key={k} className={`chip st-${k.replace(/\s/g, '-')}`}>{label}: {counts[k]}</span> : null))}
          </div>
          {board?.engineers.map((e) => (
            <button
              type="button"
              key={e.id}
              className={`live-row${chosen === e.id ? ' active' : ''}`}
              onClick={() => {
                setChosen(chosen === e.id ? null : e.id);
                if (window.innerWidth <= 900) setPanel(false); // phone: show the map with the engineer
              }}
            >
              <span className={`dot st-${e.state.replace(/\s/g, '-')}`} />
              <span className="live-main">
                <strong>
                  {e.name} {e.attendance && <AttendanceDot status={e.attendance.status} title={`Lystloc: ${e.attendance.status}${e.attendance.firstIn ? ` · in ${hhmm(e.attendance.firstIn)}` : ''}${e.attendance.lastOut ? ` · out ${hhmm(e.attendance.lastOut)}` : ''}`} />}
                </strong>
                <span className="muted small">
                  {STATE_TEXT[e.state]}
                  {e.signal && <span className={`sig sig-${e.signal.replace(/\s+/g, '-').toLowerCase()}${flash[e.id] && Date.now() - flash[e.id]! < 4000 ? ' sig-flash' : ''}`}>{flash[e.id] && Date.now() - flash[e.id]! < 4000 ? 'Updating' : e.signal}</span>}
                  {e.seenAt ? ` · ${ago(e.seenAt)}` : ''}
                  {e.speedKmh ? ` · ${Math.round(e.speedKmh)} km/h` : ''}
                </span>
                {e.current && (
                  <span className="small">
                    {e.current.callNo}: {e.current.siteName}
                    {e.current.straightKmToSite !== null && e.state === 'on the way' ? ` · ${e.current.straightKmToSite} km left (straight)` : ''}
                  </span>
                )}
                {e.address && <span className="muted small">📍 {e.address}</span>}
                {!e.current && e.jobsToday.length > 0 && <span className="muted small">{e.jobsToday.length} job{e.jobsToday.length === 1 ? '' : 's'} today</span>}
              </span>
            </button>
          ))}

          {eng && (
            <div className="card live-detail">
              <h3>{eng.name}</h3>
              <p className="small">
                {eng.zone} · <a href={`tel:${eng.mobile}`}>{eng.mobile}</a>
              </p>
              {eng.jobsToday.length > 0 && (
                <ul className="small">
                  {eng.jobsToday.map((j) => (
                    <li key={j.callId}>
                      <Link to={`/calls/${j.callId}`}>{j.callNo}</Link> {j.slot} {j.siteName} · {j.status}
                      {j.reachedAt ? ` · reached ${hhmm(j.reachedAt)}` : j.onTheWayAt ? ` · left ${hhmm(j.onTheWayAt)}` : ''}
                    </li>
                  ))}
                </ul>
              )}
              <label className="inline small">
                Trail of <input type="date" value={trailDate} max={todayIST()} onChange={(e) => setTrailDate(e.target.value)} />
              </label>
              <p className="small">{trail ? (trail.points.length ? `${trail.points.length} points · ${trail.gpsKm} km by GPS` : 'No GPS points that day.') : 'Loading…'}</p>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}
