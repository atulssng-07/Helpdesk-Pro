/**
 * Phase 4 — Engineer & Service Performance Intelligence Panel.
 * Embedded inside /home?view=director (extends existing Engineer 360° links; zero duplicates).
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../../api';
import { BarList, Card } from '../Home';

type EngRow = {
  id: number;
  name: string;
  department: string;
  branch: string;
  maxJobsPerDay: number;
  assigned: number;
  completed: number;
  pending: number;
  externalHold: number;
  overdueExclBlockers: number;
  reopened: number;
  fairSlaPct: number | null;
  avgResolutionHours: number | null;
  avgRating: number | null;
  feedbackCount: number;
  amcCount: number;
  warrantyCount: number;
  chargeableCount: number;
  repeatComplaints: number;
  attendanceDays: number;
  presentDays: number;
  productiveHours: number;
  travelKm: number;
  verifiedVisits: number;
  runoCalls: number;
  activeEscalations: number;
  utilizationPct: number | null;
  confidence: 'high' | 'medium' | 'low';
  insights: { code: string; label: string; severity: 'info' | 'warn' }[];
};

type EngBiData = {
  scope: 'all' | 'own';
  period: { from: string; to: string };
  governance: { finalRankingsPublished: boolean; employeeWeightsApproved: boolean; leaveDataAvailable: boolean; note: string };
  totals: {
    assigned: number;
    completed: number;
    pending: number;
    externalHold: number;
    overdueExclBlockers: number;
    repeatComplaints: number;
    reopened: number;
    fairSlaPct: number | null;
    travelKm: number;
    verifiedVisits: number;
    verifiedServiceRevenue: number | null;
    verifiedServiceCost: number | null;
  };
  weeklyTrend: { week: string; completed: number; slaPct: number | null }[];
  engineers: EngRow[];
};

const inr = (v: number | null) => (v === null ? 'Unavailable' : `₹${Math.round(v).toLocaleString('en-IN')}`);

export function EngineerIntelligencePanel({
  preset,
  from,
  to,
  department,
  branch,
  engineerId,
}: {
  preset: string;
  from: string;
  to: string;
  department: string;
  branch: string;
  engineerId: string;
}) {
  const [data, setData] = useState<EngBiData | null>(null);
  const [error, setError] = useState('');

  const qs = useMemo(() => {
    const q = new URLSearchParams();
    q.set('preset', preset);
    if (preset === 'custom' && from) q.set('from', from);
    if (preset === 'custom' && to) q.set('to', to);
    if (department) q.set('department', department);
    if (branch) q.set('branch', branch);
    if (engineerId) q.set('engineerId', engineerId);
    return q.toString();
  }, [preset, from, to, department, branch, engineerId]);

  useEffect(() => {
    if (preset === 'custom' && (!from || !to)) return;
    api<EngBiData>('GET', `/director/engineer-intelligence?${qs}`)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Engineer Intelligence.'));
  }, [qs, preset, from, to]);

  if (error) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Engineer & Service Performance Intelligence (Phase 4)</h2>
        <div className="alert alert-error" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Engineer & Service Performance Intelligence (Phase 4)</h2>
        <div className="skeleton"><div className="sk sk-block" /></div>
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">Engineer & Service Performance Intelligence (Phase 4)</h2>
            <p className="small muted">
              <span className="badge badge-amber" style={{ marginRight: 6 }}>No Final Rankings Published</span>
              {data.period.from} to {data.period.to} · Extends Engineer 360°
            </p>
          </div>
          <Link to="/performance" className="link-btn small">Open Performance →</Link>
        </div>
        <p className="small muted" style={{ marginBottom: 10 }}>{data.governance.note}</p>
        <div className="kpi-grid cc-kpis">
          <Card label="Assigned WOs" value={data.totals.assigned} />
          <Card label="Completed WOs" value={data.totals.completed} tone="good" />
          <Card label="Active Backlog" value={data.totals.pending} hint={`External hold: ${data.totals.externalHold}`} />
          <Card label="Overdue (Excl. Hold)" value={data.totals.overdueExclBlockers} tone={data.totals.overdueExclBlockers ? 'bad' : 'good'} />
          <Card label="Fair SLA %" value={data.totals.fairSlaPct === null ? '—' : `${data.totals.fairSlaPct}%`} />
          <Card label="Repeat / Reopened" value={`${data.totals.repeatComplaints} / ${data.totals.reopened}`} />
          <Card label="Travel Claimed" value={`${data.totals.travelKm} km`} hint={`Verified visits: ${data.totals.verifiedVisits}`} />
          <Card label="Verified Revenue" value={inr(data.totals.verifiedServiceRevenue)} hint={`Cost: ${inr(data.totals.verifiedServiceCost)}`} />
        </div>
      </section>

      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Weekly Completed Work Orders</h2>
          <BarList color="#1d5fbf" items={data.weeklyTrend.map((w) => ({ label: `${w.week} (SLA ${w.slaPct ?? '—'}%)`, n: w.completed }))} empty="No resolved work orders in period." />
        </section>
        <section className="card">
          <h2 className="section-title">Workload & Utilization (Active excl. Hold)</h2>
          <BarList color="#e8590c" items={data.engineers.map((e) => ({ label: `${e.name} (${e.utilizationPct ?? '—'}%)`, n: Math.max(0, e.pending - e.externalHold) }))} empty="No engineers match filter." />
        </section>
      </div>

      <section className="card">
        <h2 className="section-title">Engineer-wise Drill-Down (Fair Metrics & Confidence)</h2>
        {data.engineers.length ? (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="table small">
              <thead>
                <tr>
                  <th>Engineer</th>
                  <th>Dept</th>
                  <th>Done / Pend</th>
                  <th>Ext. Hold</th>
                  <th>SLA %</th>
                  <th>Repeat</th>
                  <th>Attend.</th>
                  <th>Calls</th>
                  <th>Confidence</th>
                  <th>Actionable Insights</th>
                </tr>
              </thead>
              <tbody>
                {data.engineers.map((e) => (
                  <tr key={e.id}>
                    <td><Link to={`/engineers/${e.id}/360`}>{e.name}</Link></td>
                    <td>{e.department}</td>
                    <td>{e.completed} / {e.pending}</td>
                    <td>{e.externalHold}</td>
                    <td>{e.fairSlaPct === null ? '—' : `${e.fairSlaPct}%`}</td>
                    <td>{e.repeatComplaints}</td>
                    <td>{e.presentDays}/{e.attendanceDays}d ({e.productiveHours}h)</td>
                    <td>{e.runoCalls}</td>
                    <td><span className={e.confidence === 'high' ? 'badge badge-blue' : e.confidence === 'medium' ? 'badge badge-amber' : 'badge'}>{e.confidence}</span></td>
                    <td>
                      {e.insights.length
                        ? e.insights.map((ins) => (
                            <span key={ins.code} className={ins.severity === 'warn' ? 'badge badge-amber' : 'badge'} style={{ marginRight: 4, marginBottom: 2, display: 'inline-block' }}>
                              {ins.label}
                            </span>
                          ))
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted small">No engineers match the active filters.</p>}
      </section>
    </div>
  );
}
