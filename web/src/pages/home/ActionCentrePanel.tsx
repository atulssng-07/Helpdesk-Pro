/**
 * Phase 7 — Director Escalation, Executive Alerts & Business Action Centre Panel.
 * Embedded inside /home?view=director (zero duplicate navigation).
 * Reuses existing Escalation Hierarchy V2; zero duplicate schedulers or outbound notifications.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../../api';
import { Card } from '../Home';

type ActionData = {
  notificationsEnabled: boolean;
  schedulerNote: string;
  hierarchyV2: { l1: number; l2: number; l3: number };
  liveAlerts: { key: string; title: string; count: number; severity: string; source: string; link: string }[];
  items: {
    id: number;
    title: string;
    category: string;
    severity: string;
    sourceSystem: string;
    department: string;
    ownerName: string | null;
    dueDate: string | null;
    status: string;
    verifiedFinancialImpact: number | null;
    impactKind: string;
    confidence: string;
  }[];
};

export function ActionCentrePanel() {
  const [data, setData] = useState<ActionData | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = () => {
    api<ActionData>('GET', '/director/action-centre')
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Action Centre.'));
  };

  useEffect(() => {
    load();
  }, []);

  const move = async (itemId: number, status: string) => {
    setBusyId(itemId);
    try {
      await api('POST', `/director/action-centre/items/${itemId}/transition`, {
        status,
        note: `Updated via Director Action Centre to ${status}`,
      });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update action item.');
    } finally {
      setBusyId(null);
    }
  };

  if (error) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Director Action Centre & Executive Alerts (Phase 7)</h2>
        <div className="alert alert-error" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">Director Action Centre & Executive Alerts (Phase 7)</h2>
        <div className="skeleton"><div className="sk sk-block" /></div>
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">Director Action Centre & Executive Alerts (Phase 7)</h2>
            <p className="small muted">
              <span className="badge badge-amber" style={{ marginRight: 6 }}>External Notifications Disabled</span>
              {data.schedulerNote}
            </p>
          </div>
          <a href="/api/director/action-centre/export.csv" className="btn btn-secondary btn-small">Export CSV</a>
        </div>

        <div className="kpi-grid cc-kpis">
          <Card label="Day 1 (Coordinator)" value={data.hierarchyV2.l1} />
          <Card label="Day 2 (Manager)" value={data.hierarchyV2.l2} tone={data.hierarchyV2.l2 ? 'warn' : undefined} />
          <Card label="Day 3 (Director)" value={data.hierarchyV2.l3} tone={data.hierarchyV2.l3 ? 'bad' : 'good'} />
          <Card label="Open Action Items" value={data.items.filter((i) => !['resolved', 'cancelled'].includes(i.status)).length} />
        </div>
      </section>

      <section className="card">
        <h2 className="section-title">Evidence-Based Executive Alerts</h2>
        <div style={{ overflowX: 'auto', marginTop: 8 }}>
          <table className="table small">
            <thead><tr><th>Alert</th><th>Count</th><th>Severity</th><th>Source</th><th>Drill-Down</th></tr></thead>
            <tbody>
              {data.liveAlerts.map((a) => (
                <tr key={a.key}>
                  <td>{a.title}</td>
                  <td><strong>{a.count}</strong></td>
                  <td><span className={a.severity === 'critical' ? 'badge badge-red' : a.severity === 'high' ? 'badge badge-amber' : 'badge'}>{a.severity}</span></td>
                  <td>{a.source}</td>
                  <td><Link to={a.link} className="link-btn small">Open →</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2 className="section-title">Tracked Management Action Items</h2>
        {data.items.length ? (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="table small">
              <thead><tr><th>Title</th><th>Severity</th><th>Source</th><th>Dept</th><th>Impact</th><th>Status</th><th>Action</th></tr></thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={item.id}>
                    <td>{item.title}</td>
                    <td><span className={item.severity === 'critical' ? 'badge badge-red' : item.severity === 'high' ? 'badge badge-amber' : 'badge'}>{item.severity}</span></td>
                    <td>{item.sourceSystem}</td>
                    <td>{item.department || '—'}</td>
                    <td>{item.verifiedFinancialImpact === null ? 'Unavailable' : `₹${Math.round(item.verifiedFinancialImpact).toLocaleString('en-IN')}`} ({item.impactKind})</td>
                    <td>{item.status}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {item.status === 'open' && (
                        <button type="button" className="btn btn-secondary btn-small" disabled={busyId === item.id} onClick={() => void move(item.id, 'acknowledged')}>Ack</button>
                      )}
                      {['open', 'acknowledged', 'in_progress', 'blocked'].includes(item.status) && (
                        <button type="button" className="btn btn-secondary btn-small" style={{ marginLeft: 4 }} disabled={busyId === item.id} onClick={() => void move(item.id, 'resolved')}>Resolve</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted small">No tracked management action items created yet.</p>}
      </section>
    </div>
  );
}
