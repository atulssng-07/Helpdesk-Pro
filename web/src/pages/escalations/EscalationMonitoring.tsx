import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../api';
import { useAuth } from '../../App';
import { fmtDateTime } from './shared';

type RunRow = {
  id: number;
  triggerSource: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  evaluatedCount: number;
  openedCount: number;
  errorSummary: string;
};

type OpsStatus = {
  lastSuccessRun: RunRow | null;
  lastFailedRun: RunRow | null;
  recentRuns: RunRow[];
  deliveries: { pending: number; retryable: number; failed: number; sent: number; skipped: number };
  cursor: { ticketCursorId: number | null; callCursorId: number | null; updatedAt: string | null };
};

export function EscalationMonitoring() {
  const { user } = useAuth();
  const canOps = !!user && (user.isAdmin || user.perms['Escalation Rule']?.settings === 'all');
  const [data, setData] = useState<OpsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await api<OpsStatus>('GET', '/escalations/operations/status'));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load operational status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canOps) void load();
    else setLoading(false);
  }, [canOps, load]);

  if (!canOps) {
    return <div className="alert alert-error" role="alert">Not permitted: Operational monitoring requires Admin or Escalation Rule settings access.</div>;
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Escalation Scheduler &amp; Notification Monitoring</h1>
          <p className="muted">Read-only operational health for the advisory-locked scheduler and persistent notification outbox.</p>
        </div>
        <button type="button" className="btn btn-small" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {loading && !data && <div className="card" style={{ padding: 20 }}>Loading status…</div>}

      {data && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 16 }}>
            <div className="card" style={{ padding: 14 }}><div className="muted" style={{ fontSize: 12 }}>Pending Deliveries</div><div style={{ fontSize: 24, fontWeight: 700 }}>{data.deliveries.pending}</div></div>
            <div className="card" style={{ padding: 14 }}><div className="muted" style={{ fontSize: 12 }}>Retry Scheduled</div><div style={{ fontSize: 24, fontWeight: 700 }}>{data.deliveries.retryable}</div></div>
            <div className="card" style={{ padding: 14 }}><div className="muted" style={{ fontSize: 12 }}>Provider Accepted / Sent</div><div style={{ fontSize: 24, fontWeight: 700, color: '#1e7a3c' }}>{data.deliveries.sent}</div></div>
            <div className="card" style={{ padding: 14 }}><div className="muted" style={{ fontSize: 12 }}>Failed / Ambiguous</div><div style={{ fontSize: 24, fontWeight: 700, color: '#b42318' }}>{data.deliveries.failed}</div></div>
            <div className="card" style={{ padding: 14 }}><div className="muted" style={{ fontSize: 12 }}>Suppressed / Skipped</div><div style={{ fontSize: 24, fontWeight: 700 }}>{data.deliveries.skipped}</div></div>
          </div>

          <div className="card" style={{ padding: 16, marginBottom: 16, fontSize: 13 }}>
            <h2 style={{ fontSize: 15, marginTop: 0 }}>Scheduler Cursor &amp; Last Outcomes</h2>
            <div>Last Successful Run: <strong>{data.lastSuccessRun ? fmtDateTime(data.lastSuccessRun.finishedAt) : 'None yet'}</strong></div>
            <div>Last Failed Run: <strong>{data.lastFailedRun ? fmtDateTime(data.lastFailedRun.finishedAt) : 'None'}</strong></div>
            <div>Ticket Cursor ID: <span className="mono">{data.cursor.ticketCursorId ?? 'reset (head)'}</span> · Service Call Cursor ID: <span className="mono">{data.cursor.callCursorId ?? 'reset (head)'}</span></div>
          </div>

          <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
            {!data.recentRuns.length ? (
              <div style={{ padding: 20 }} className="muted">No scheduler runs recorded yet. Scheduler remains disabled by default.</div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Run ID</th>
                    <th>Trigger</th>
                    <th>Status</th>
                    <th>Started</th>
                    <th>Evaluated</th>
                    <th>Opened</th>
                    <th>Summary</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recentRuns.map((r) => (
                    <tr key={r.id}>
                      <td className="mono">#{r.id}</td>
                      <td>{r.triggerSource}</td>
                      <td>{r.status}</td>
                      <td>{fmtDateTime(r.startedAt)}</td>
                      <td>{r.evaluatedCount}</td>
                      <td>{r.openedCount}</td>
                      <td>{r.errorSummary || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}
