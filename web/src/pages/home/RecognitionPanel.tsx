/**
 * Phase 6 — Weekly Employee Recognition & Confidential Coaching Panel.
 * Embedded inside /home?view=director (zero duplicate navigation).
 * Automated publishing is disabled by default; requires approval + verified consent.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../../api';
import { Card } from '../Home';

type RecData = {
  scope: 'all' | 'own';
  autoPublishEnabled: boolean;
  candidates: { userId: number; employeeName: string; department: string; normalizedScore: number; improvementDelta: number | null; isTiedWithPrevious: boolean }[];
  awards: { id: number; employeeName: string; department: string; awardType: string; category: string; periodLabel: string; status: string; consentVerified: boolean; reason: string }[];
  improvementPlans: { id: number; employeeName: string; summary: string; reviewDueDate: string | null; status: string; isConfidential: boolean }[];
};

export function RecognitionPanel() {
  const [data, setData] = useState<RecData | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<RecData>('GET', '/director/recognition')
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Recognition & Review.'));
  }, []);

  if (error) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Weekly Recognition & Confidential Review (Phase 6)</h2>
        <div className="alert alert-error" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Weekly Recognition & Confidential Review (Phase 6)</h2>
        <div className="skeleton"><div className="sk sk-block" /></div>
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">Weekly Recognition & Confidential Review (Phase 6)</h2>
            <p className="small muted">
              <span className="badge badge-amber" style={{ marginRight: 6 }}>Auto-Publish Disabled</span>
              Requires explicit approval & verified employee consent before display.
            </p>
          </div>
          <Link to="/recognition-display" className="btn btn-secondary btn-small">Open TV Display Wall →</Link>
        </div>
        <div className="kpi-grid cc-kpis">
          <Card label="Eligible Candidates" value={data.candidates.length} />
          <Card label="Published Awards" value={data.awards.filter((a) => a.status === 'published').length} tone="good" />
          <Card label="Pending Approval" value={data.awards.filter((a) => a.status === 'candidate').length} />
          <Card label="Confidential Coaching Plans" value={data.improvementPlans.length} hint="Private access only" />
        </div>
      </section>

      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Approved Recognition History</h2>
          {data.awards.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Employee</th><th>Award</th><th>Period</th><th>Status</th><th>Consent</th></tr></thead>
                <tbody>
                  {data.awards.map((a) => (
                    <tr key={a.id}>
                      <td>{a.employeeName}</td>
                      <td>{a.awardType}</td>
                      <td>{a.periodLabel}</td>
                      <td><span className={a.status === 'published' ? 'badge badge-blue' : a.status === 'revoked' ? 'badge badge-red' : 'badge badge-amber'}>{a.status}</span></td>
                      <td>{a.consentVerified ? 'Yes' : 'Pending'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No weekly awards recorded yet.</p>}
        </section>

        <section className="card">
          <h2 className="section-title">Confidential Performance Improvement Plans</h2>
          <p className="small muted">Restricted to authorized management and the employee. Never displayed on TV wall.</p>
          {data.improvementPlans.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Employee</th><th>Summary</th><th>Due</th><th>Status</th></tr></thead>
                <tbody>
                  {data.improvementPlans.map((p) => (
                    <tr key={p.id}>
                      <td>{p.employeeName}</td>
                      <td>{p.summary}</td>
                      <td>{p.reviewDueDate ?? '—'}</td>
                      <td><span className="badge badge-amber">{p.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No confidential coaching plans currently open.</p>}
        </section>
      </div>
    </div>
  );
}
