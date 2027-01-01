/**
 * Phase 2 — Runo Business Intelligence & Customer Conversion Panel.
 * Rendered inside /home?view=director (no duplicate navigation).
 * Strictly local PostgreSQL data; honest T-1 freshness labeling.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../../api';
import { BarList, Card } from '../Home';

type BiData = {
  generatedAt: string;
  timezone: string;
  scope: 'all' | 'own';
  mapped: boolean;
  isRealTime: boolean;
  period: { preset: string; label: string; from: string; to: string; comparisonFrom: string; comparisonTo: string };
  freshness: { mode: string; lastSuccessAt: string | null; lastCompletedDate: string | null; latestSourceDate: string | null };
  kpis: null | {
    totalCalls: number;
    incoming: number;
    outgoing: number;
    connected: number;
    missed: number;
    unknown: number;
    uniqueAttemptedPhones: number;
    uniqueConnectedPhones: number;
    repeatContacts: number;
    totalDurationSeconds: number;
    avgConnectedDurationSeconds: number | null;
    medianConnectedDurationSeconds: number | null;
    mappingCompletenessPct: number | null;
  };
  comparison: null | { totalCalls: number; connected: number; missed: number };
  reach: null | {
    knownCustomerReach: number;
    knownContactReach: number;
    matchedCalls: number;
    ambiguousCalls: number;
    unmatchedCalls: number;
    unmatchedUniquePhones: number;
  };
  callbacks: null | {
    missedRequiringCallback: number;
    attempted: number;
    completed: number;
    pending: number;
    overdue: number;
    completionRatePct: number | null;
    avgFirstResponseMinutes: number | null;
  };
  conversionFunnel: null | {
    stages: { key: string; label: string; count: number | null; available: boolean; note?: string }[];
    enquiryToWorkOrderPct: number | null;
  };
  entitlements: { entitlement: string; count: number }[];
  billingStatuses: { status: string; count: number }[];
  trends: { day: string; incoming: number; outgoing: number; connected: number; missed: number; unknown: number }[];
  byEmployee: { employeeName: string; runoUserId: string; total: number; connected: number; missed: number; knownCustomers: number; totalDurationSeconds: number }[];
  heatmap: { dow: number; hour: number; count: number }[];
  dispositions: { disposition: string; count: number }[];
  actionQueue: {
    callId: number;
    externalCallId: string;
    sourceDate: string;
    direction: string;
    matchStatus: string;
    phoneNumber: string;
    customerName: string;
    disposition: string;
    callbackStatus: string;
    linkedTicketId: number | null;
    linkedTicketNo: string | null;
    ownerName: string;
    actionReason: string;
  }[];
  note: string;
};

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
const BLUE = '#1d5fbf';
const ORANGE = '#e8590c';
const GREEN = '#2b8a3e';

const fmtDur = (sec: number | null) => {
  if (sec === null || sec === undefined) return '—';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
};

const niceLabel = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

export function RunoIntelligencePanel({
  preset,
  from,
  to,
  engineerId,
  customerId,
}: {
  preset: string;
  from: string;
  to: string;
  engineerId: string;
  customerId: string;
}) {
  const [data, setData] = useState<BiData | null>(null);
  const [error, setError] = useState('');
  const [savingId, setSavingId] = useState<number | null>(null);

  const qs = useMemo(() => {
    const q = new URLSearchParams();
    q.set('preset', preset);
    if (preset === 'custom' && from) q.set('from', from);
    if (preset === 'custom' && to) q.set('to', to);
    if (engineerId) q.set('engineerId', engineerId);
    if (customerId) q.set('customerId', customerId);
    return q.toString();
  }, [preset, from, to, engineerId, customerId]);

  const load = () => {
    if (preset === 'custom' && (!from || !to)) return;
    api<BiData>('GET', `/director/call-intelligence?${qs}`)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Call & Customer Intelligence.'));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qs]);

  const quickMark = async (callId: number, patch: Record<string, unknown>) => {
    setSavingId(callId);
    try {
      await api('PUT', `/director/call-intelligence/${callId}/attribution`, patch);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save classification.');
    } finally {
      setSavingId(null);
    }
  };

  const heatMap = useMemo(() => {
    const m = new Map<string, number>();
    let max = 0;
    for (const h of data?.heatmap ?? []) {
      const k = `${h.dow}:${h.hour}`;
      m.set(k, h.count);
      if (h.count > max) max = h.count;
    }
    return { m, max: Math.max(1, max) };
  }, [data]);

  if (error) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Call & Customer Intelligence (Runo BI)</h2>
        <div className="alert alert-error" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Call & Customer Intelligence (Runo BI)</h2>
        <div className="skeleton"><div className="sk sk-block" /></div>
      </section>
    );
  }
  if (!data.mapped || !data.kpis || !data.reach || !data.callbacks || !data.conversionFunnel) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Call & Customer Intelligence (Runo BI)</h2>
        <p className="muted small">{data.note}</p>
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">Call & Customer Intelligence (Phase 2 — Runo BI)</h2>
            <p className="small muted">
              <span className="badge badge-amber" style={{ marginRight: 6 }}>T-1 Historical Only</span>
              {data.period.from} to {data.period.to} (prev: {data.period.comparisonFrom} to {data.period.comparisonTo})
              {data.freshness.latestSourceDate ? ` · Latest synced date: ${data.freshness.latestSourceDate}` : ''}
            </p>
          </div>
          <Link to="/call-management" className="link-btn small">Open Call Management →</Link>
        </div>
        <p className="small muted" style={{ marginBottom: 10 }}>{data.note}</p>

        {/* A. Executive KPI Cards */}
        <div className="kpi-grid cc-kpis">
          <Card label="Total Distinct Calls" value={data.kpis.totalCalls} hint={`Prev: ${data.comparison?.totalCalls ?? 0}`} />
          <Card label="Connected (Verified)" value={data.kpis.connected} tone="good" hint={`Unknown: ${data.kpis.unknown}`} />
          <Card label="Known Customer Reach" value={data.reach.knownCustomerReach} hint={`Contacts: ${data.reach.knownContactReach}`} />
          <Card label="Unmatched Phones" value={data.reach.unmatchedUniquePhones} tone={data.reach.unmatchedUniquePhones ? 'warn' : undefined} hint={`${data.reach.ambiguousCalls} ambiguous`} />
          <Card label="Missed Calls" value={data.kpis.missed} tone={data.kpis.missed ? 'warn' : 'good'} hint="Not lost sales" />
          <Card label="Pending Callbacks" value={data.callbacks.pending} tone={data.callbacks.overdue ? 'bad' : undefined} hint={`Overdue: ${data.callbacks.overdue}`} />
          <Card label="Callback Rate" value={data.callbacks.completionRatePct === null ? '—' : `${data.callbacks.completionRatePct}%`} hint={`Avg resp: ${data.callbacks.avgFirstResponseMinutes === null ? '—' : `${data.callbacks.avgFirstResponseMinutes}m`}`} />
          <Card label="Median Connected Dur." value={fmtDur(data.kpis.medianConnectedDurationSeconds)} hint={`Avg: ${fmtDur(data.kpis.avgConnectedDurationSeconds)}`} />
          <Card label="Mapping Completeness" value={data.kpis.mappingCompletenessPct === null ? '—' : `${data.kpis.mappingCompletenessPct}%`} hint={`Repeat phones: ${data.kpis.repeatContacts}`} />
        </div>
      </section>

      {/* B. Conversion Funnel, Entitlement & Billing */}
      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Verified Conversion Funnel</h2>
          <p className="small muted">Deduplicated by business opportunity key; ERPNext stages pending.</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
            {data.conversionFunnel.stages.map((st) => (
              <div key={st.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 10px', borderRadius: 6, background: st.available ? '#f1f5f9' : '#fff8e6' }}>
                <span className="small"><strong>{st.label}</strong></span>
                {st.available ? (
                  <span className="badge badge-blue">{st.count}</span>
                ) : (
                  <span className="badge badge-amber">{st.note ?? 'Pending'}</span>
                )}
              </div>
            ))}
          </div>
        </section>

        <section className="card">
          <h2 className="section-title">Service Entitlement Distribution</h2>
          <p className="small muted">Chargeable ≠ Paid · AMC/Warranty ≠ Loss</p>
          <BarList color={BLUE} items={data.entitlements.map((e) => ({ label: niceLabel(e.entitlement), n: e.count }))} empty="No calls classified." />
          <h2 className="section-title cc-sub">Billing Status</h2>
          <BarList color={GREEN} items={data.billingStatuses.map((b) => ({ label: niceLabel(b.status), n: b.count }))} empty="No billing records." />
        </section>

        <section className="card">
          <h2 className="section-title">Call Dispositions</h2>
          <p className="small muted">Auditable business outcome classification</p>
          <BarList color={ORANGE} items={data.dispositions.map((d) => ({ label: niceLabel(d.disposition), n: d.count }))} empty="No calls in period." />
        </section>
      </div>

      {/* Peak Calling Hours Heatmap + Employee Performance */}
      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Peak Calling Hours Heatmap</h2>
          <p className="small muted">Calls by weekday and hour ({data.timezone})</p>
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="table small" style={{ textAlign: 'center' }}>
              <thead>
                <tr>
                  <th>Day</th>
                  {HOURS.map((h) => <th key={h}>{h}h</th>)}
                </tr>
              </thead>
              <tbody>
                {DOW.map((dayName, dow) => (
                  <tr key={dayName}>
                    <td style={{ fontWeight: 600, textAlign: 'left' }}>{dayName}</td>
                    {HOURS.map((h) => {
                      const val = heatMap.m.get(`${dow}:${h}`) ?? 0;
                      const intensity = val > 0 ? Math.max(0.15, val / heatMap.max) : 0;
                      return (
                        <td
                          key={h}
                          title={`${dayName} ${h}:00 — ${val} call(s)`}
                          style={{
                            background: val > 0 ? `rgba(29, 95, 191, ${intensity.toFixed(2)})` : '#f8f9fa',
                            color: intensity > 0.55 ? '#fff' : '#212529',
                            padding: '4px 6px',
                          }}
                        >
                          {val || ''}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
          <h2 className="section-title">Employee-wise Call Performance</h2>
          <p className="small muted">Local Runo call logs grouped by reviewed mapping</p>
          {data.byEmployee.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead>
                  <tr><th>Employee</th><th>Total</th><th>Connected</th><th>Missed</th><th>Known Cust.</th><th>Duration</th></tr>
                </thead>
                <tbody>
                  {data.byEmployee.map((e) => (
                    <tr key={e.runoUserId}>
                      <td>{e.employeeName}</td>
                      <td>{e.total}</td>
                      <td>{e.connected}</td>
                      <td>{e.missed}</td>
                      <td>{e.knownCustomers}</td>
                      <td>{fmtDur(e.totalDurationSeconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No employee call records in this period.</p>}
        </section>
      </div>

      {/* C. Management Action Queue */}
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">Call Action Queue (Callbacks, Unclassified & Ambiguous)</h2>
            <p className="small muted">Showing up to 40 highest-priority calls requiring review or callback.</p>
          </div>
        </div>
        {data.actionQueue.length ? (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="table small">
              <thead>
                <tr>
                  <th>Call</th>
                  <th>Date</th>
                  <th>Reason</th>
                  <th>Customer / Phone</th>
                  <th>Owner</th>
                  <th>Disposition</th>
                  <th>Callback</th>
                  <th>Quick Action</th>
                </tr>
              </thead>
              <tbody>
                {data.actionQueue.map((row) => (
                  <tr key={row.callId}>
                    <td><code>{row.externalCallId}</code></td>
                    <td>{row.sourceDate}</td>
                    <td><span className={row.actionReason.includes('Overdue') ? 'badge badge-red' : 'badge badge-amber'}>{row.actionReason}</span></td>
                    <td>{row.customerName || row.phoneNumber}</td>
                    <td>{row.ownerName}</td>
                    <td>{niceLabel(row.disposition)}</td>
                    <td>{niceLabel(row.callbackStatus)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {row.linkedTicketId ? (
                        <Link to={`/tickets/${row.linkedTicketId}`} className="link-btn small">{row.linkedTicketNo ?? 'WO'}</Link>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          disabled={savingId === row.callId}
                          onClick={() => void quickMark(row.callId, { disposition: 'existing_customer_support', reason: 'Quick triage review' })}
                        >
                          {savingId === row.callId ? 'Saving…' : 'Mark Support'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted small">No pending call actions for this period.</p>}
      </section>
    </div>
  );
}
