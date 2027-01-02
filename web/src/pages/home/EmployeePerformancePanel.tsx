/**
 * Phase 5 — Company-wide Employee Performance Framework Panel.
 * Embedded inside /home?view=director (zero duplicate navigation).
 * Keeps scoring policies in Draft until management approval; no public negative rankings.
 */
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../../api';
import { BarList, Card } from '../Home';

type PerfData = {
  scope: 'all' | 'own';
  period: { from: string; to: string };
  governance: {
    policiesRequireApproval: boolean;
    leaveDataAvailable: boolean;
    noPublicNegativeRanking: boolean;
    noAutomatedDiscipline: boolean;
    note: string;
  };
  identityReconciliation: {
    totalUsers: number;
    linkedEngineers: number;
    mappedRuno: number;
    unmappedEngineers: number;
    duplicateRunoMappings: number;
  };
  templates: {
    id: number;
    templateKey: string;
    roleLabel: string;
    version: number;
    status: string;
    minSampleSize: number;
    weightsJson: { key: string; label: string; weight: number; target: number }[];
  }[];
  reviews: {
    id: number;
    employeeName: string;
    department: string;
    roleLabel: string;
    templateVersion: number;
    policyStatus: string;
    scoreStatus: 'verified' | 'provisional' | 'unavailable';
    normalizedScore: number | null;
    dataCoveragePct: number;
    confidence: string;
    reviewStatus: string;
  }[];
  recognitions: { id: number; awardType: string; periodLabel: string; reason: string; consentVerified: boolean }[];
  departmentSummary: { department: string; employees: number; avgCoverage: number | null }[];
};

export function EmployeePerformancePanel({
  preset,
  from,
  to,
  department,
}: {
  preset: string;
  from: string;
  to: string;
  department: string;
}) {
  const [data, setData] = useState<PerfData | null>(null);
  const [error, setError] = useState('');

  const qs = useMemo(() => {
    const q = new URLSearchParams();
    q.set('preset', preset);
    if (preset === 'custom' && from) q.set('from', from);
    if (preset === 'custom' && to) q.set('to', to);
    if (department) q.set('department', department);
    return q.toString();
  }, [preset, from, to, department]);

  useEffect(() => {
    if (preset === 'custom' && (!from || !to)) return;
    api<PerfData>('GET', `/director/employee-performance?${qs}`)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Employee Performance.'));
  }, [qs, preset, from, to]);

  if (error) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Employee Performance Framework & Scorecards (Phase 5)</h2>
        <div className="alert alert-error" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Employee Performance Framework & Scorecards (Phase 5)</h2>
        <div className="skeleton"><div className="sk sk-block" /></div>
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">Employee Performance Framework & Scorecards (Phase 5)</h2>
            <p className="small muted">
              <span className="badge badge-amber" style={{ marginRight: 6 }}>Draft Policies Only — No Public Ranking</span>
              {data.period.from} to {data.period.to}
            </p>
          </div>
        </div>
        <p className="small muted" style={{ marginBottom: 10 }}>{data.governance.note}</p>
        <div className="kpi-grid cc-kpis">
          <Card label="Active Users" value={data.identityReconciliation.totalUsers} />
          <Card label="Linked Engineers" value={data.identityReconciliation.linkedEngineers} />
          <Card label="Mapped Runo IDs" value={data.identityReconciliation.mappedRuno} />
          <Card label="Unmapped Engineers" value={data.identityReconciliation.unmappedEngineers} tone={data.identityReconciliation.unmappedEngineers ? 'warn' : 'good'} />
          <Card label="Duplicate Runo Maps" value={data.identityReconciliation.duplicateRunoMappings} tone={data.identityReconciliation.duplicateRunoMappings ? 'bad' : 'good'} />
          <Card label="KPI Templates" value={data.templates.length} />
        </div>
      </section>

      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Role-Based KPI Templates (Versioned)</h2>
          {data.templates.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Role Template</th><th>Ver</th><th>Status</th><th>Min Sample</th></tr></thead>
                <tbody>
                  {data.templates.map((t) => (
                    <tr key={t.id}>
                      <td>{t.roleLabel}</td>
                      <td>v{t.version}</td>
                      <td><span className={t.status === 'approved' ? 'badge badge-blue' : 'badge badge-amber'}>{t.status}</span></td>
                      <td>{t.minSampleSize}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No KPI templates configured yet.</p>}
        </section>

        <section className="card">
          <h2 className="section-title">Department Coverage</h2>
          <BarList color="#1d5fbf" items={data.departmentSummary.map((d) => ({ label: `${d.department} (${d.avgCoverage ?? '—'}% cov)`, n: d.employees }))} empty="No department data." />
        </section>

        <section className="card">
          <h2 className="section-title">Positive Recognition (Consent-Gated)</h2>
          {data.recognitions.length ? (
            <ul className="small" style={{ margin: '8px 0 0', paddingLeft: 16 }}>
              {data.recognitions.map((r) => (
                <li key={r.id}><strong>{r.awardType}</strong> ({r.periodLabel}) — {r.reason}</li>
              ))}
            </ul>
          ) : <p className="muted small">No consent-verified recognition published yet.</p>}
        </section>
      </div>

      <section className="card">
        <h2 className="section-title">Employee Scorecards (Verified / Provisional / Unavailable)</h2>
        {data.reviews.length ? (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="table small">
              <thead>
                <tr><th>Employee</th><th>Dept</th><th>Template</th><th>Score Status</th><th>Score</th><th>Coverage</th><th>Review</th></tr>
              </thead>
              <tbody>
                {data.reviews.map((r) => (
                  <tr key={r.id}>
                    <td>{r.employeeName}</td>
                    <td>{r.department}</td>
                    <td>{r.roleLabel} v{r.templateVersion}</td>
                    <td><span className={r.scoreStatus === 'verified' ? 'badge badge-blue' : r.scoreStatus === 'provisional' ? 'badge badge-amber' : 'badge'}>{r.scoreStatus}</span></td>
                    <td>{r.normalizedScore === null ? 'Unavailable' : `${r.normalizedScore}/100`}</td>
                    <td>{r.dataCoveragePct}%</td>
                    <td>{r.reviewStatus}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted small">No periodic scorecard reviews saved yet. Draft policies require approval before generating verified scores.</p>}
      </section>
    </div>
  );
}
