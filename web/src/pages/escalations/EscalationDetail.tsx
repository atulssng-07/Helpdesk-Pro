import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../api';
import { useCan } from '../../App';
import {
  fmtDateTime,
  fmtDurationFrom,
  levelBadgeStyle,
  sourceLink,
  statusBadgeStyle,
  TRIGGER_LABELS,
  type EscalationItem,
} from './shared';
import { HierarchyV2DetailCard } from './HierarchyV2Panel';

type ActionRow = {
  id: number;
  actionType: string;
  fromStatus: string | null;
  toStatus: string | null;
  actorId: number | null;
  actorName: string | null;
  note: string;
  createdAt: string;
};

type DeliveryRow = {
  id: number;
  recipientUserId: number;
  channel: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  sentAt: string | null;
  lastError: string;
  createdAt: string;
};

export function EscalationDetail() {
  const { escalationId } = useParams();
  const canRead = useCan('Escalation', 'read');
  const canApprove = useCan('Escalation', 'approve');
  const canWrite = useCan('Escalation', 'write');
  const canClose = useCan('Escalation', 'close');
  const canCancel = useCan('Escalation', 'cancel');

  const [item, setItem] = useState<EscalationItem | null>(null);
  const [actions, setActions] = useState<ActionRow[]>([]);
  const [deliveries, setDeliveries] = useState<DeliveryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionMsg, setActionMsg] = useState('');
  const [actionErr, setActionErr] = useState('');
  const [busy, setBusy] = useState(false);

  const [note, setNote] = useState('');
  const [markInProgress, setMarkInProgress] = useState(false);
  const [assignUserId, setAssignUserId] = useState('');
  const [resolveNote, setResolveNote] = useState('');
  const [cancelReason, setCancelReason] = useState('');

  const load = useCallback(async () => {
    if (!escalationId) return;
    setLoading(true);
    setError('');
    try {
      const [esc, acts, dels] = await Promise.all([
        api<EscalationItem>('GET', `/escalations/${escalationId}`),
        api<ActionRow[]>('GET', `/escalations/${escalationId}/actions`),
        api<DeliveryRow[]>('GET', `/escalations/${escalationId}/deliveries`),
      ]);
      setItem(esc);
      setActions(acts);
      setDeliveries(dels);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load escalation.');
    } finally {
      setLoading(false);
    }
  }, [escalationId]);

  useEffect(() => {
    if (canRead) void load();
    else setLoading(false);
  }, [canRead, load]);

  const runAction = async (path: string, body: Record<string, unknown>, okText: string, clearFn?: () => void) => {
    setBusy(true);
    setActionErr('');
    setActionMsg('');
    try {
      await api('POST', path, body);
      setActionMsg(okText);
      clearFn?.();
      await load();
    } catch (e) {
      setActionErr(e instanceof ApiError ? e.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  if (!canRead) return <div className="alert alert-error" role="alert">Not permitted to view this escalation.</div>;
  if (loading && !item) return <div className="card" style={{ padding: 20 }}>Loading escalation…</div>;
  if (error || !item) return <div className="alert alert-error" role="alert">{error || 'Escalation not found.'}</div>;

  const isTerminal = item.status === 'RESOLVED' || item.status === 'CANCELLED';

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="mono">{item.escalationNo}</h1>
          <p className="muted">
            <span className="badge" style={levelBadgeStyle(item.level)}>{item.level}{item.directManagement ? ' Direct' : ''}</span>{' '}
            <span className="badge" style={statusBadgeStyle(item.status)}>{item.status}</span>{' '}
            · {TRIGGER_LABELS[item.triggerType] ?? item.triggerType}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Link to={sourceLink(item)} className="btn btn-small">
            Open {item.sourceType === 'ticket' ? `Work Order #${item.ticketId}` : `Service Call #${item.serviceCallId}`}
          </Link>
          <button type="button" className="btn btn-small" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      {actionMsg && <div className="alert alert-success" role="status">{actionMsg}</div>}
      {actionErr && <div className="alert alert-error" role="alert">{actionErr}</div>}

      <HierarchyV2DetailCard escalationId={item.id} />

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <h2 style={{ fontSize: 15, marginTop: 0 }}>Escalation Details</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, fontSize: 13 }}>
          <div><div className="muted">Reason</div><div>{item.reason}</div></div>
          <div><div className="muted">Pending Duration</div><div>{isTerminal ? '—' : fmtDurationFrom(item.breachedAt)}</div></div>
          <div><div className="muted">SLA Deadline</div><div>{fmtDateTime(item.slaDeadlineAt)}</div></div>
          <div><div className="muted">Breached At</div><div>{fmtDateTime(item.breachedAt)}</div></div>
          <div><div className="muted">Acknowledged At</div><div>{fmtDateTime(item.acknowledgedAt)}</div></div>
          <div><div className="muted">Resolved At</div><div>{fmtDateTime(item.resolvedAt)}</div></div>
          <div><div className="muted">Assigned User ID</div><div>{item.assignedUserId ?? 'Unassigned'}</div></div>
          <div><div className="muted">Coordinator User ID</div><div>{item.coordinatorUserId ?? '—'}</div></div>
        </div>
      </div>

      {!isTerminal && (canApprove || canWrite || canClose || canCancel) && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h2 style={{ fontSize: 15, marginTop: 0 }}>Management Actions</h2>
          <p className="muted" style={{ fontSize: 12, marginTop: 0 }}>
            Acknowledging or resolving an escalation never automatically resolves or closes the underlying Work Order or Service Call.
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16 }}>
            {canApprove && item.status === 'OPEN' && (
              <div>
                <button
                  type="button"
                  className="btn btn-small btn-primary"
                  disabled={busy}
                  onClick={() => void runAction(`/escalations/${item.id}/acknowledge`, { note }, 'Escalation acknowledged.')}
                >
                  Acknowledge Escalation
                </button>
              </div>
            )}
            {canWrite && (
              <div>
                <textarea rows={2} placeholder="Management instruction…" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: '100%', marginBottom: 6 }} />
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, marginBottom: 6 }}>
                  <input type="checkbox" checked={markInProgress} onChange={(e) => setMarkInProgress(e.target.checked)} />
                  Mark IN_PROGRESS
                </label>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy || note.trim().length < 2}
                  onClick={() => void runAction(`/escalations/${item.id}/instructions`, { note, markInProgress }, 'Instruction recorded.', () => setNote(''))}
                >
                  Add Instruction
                </button>
              </div>
            )}
            {canWrite && (
              <div>
                <input type="number" min={1} placeholder="Assign User ID" value={assignUserId} onChange={(e) => setAssignUserId(e.target.value)} style={{ width: '100%', marginBottom: 6 }} />
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy || !assignUserId}
                  onClick={() => void runAction(`/escalations/${item.id}/assign`, { assignedUserId: Number(assignUserId) }, 'Escalation assigned.', () => setAssignUserId(''))}
                >
                  Assign Responsibility
                </button>
              </div>
            )}
            {canClose && (
              <div>
                <textarea rows={2} placeholder="Resolution note (min 5 chars)…" value={resolveNote} onChange={(e) => setResolveNote(e.target.value)} style={{ width: '100%', marginBottom: 6 }} />
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy || resolveNote.trim().length < 5}
                  onClick={() => {
                    if (window.confirm('Resolve this escalation? The underlying ticket/service call will remain unchanged.')) {
                      void runAction(`/escalations/${item.id}/resolve`, { note: resolveNote }, 'Escalation resolved.', () => setResolveNote(''));
                    }
                  }}
                >
                  Resolve Escalation
                </button>
              </div>
            )}
            {canCancel && (
              <div>
                <textarea rows={2} placeholder="Cancellation reason (min 5 chars)…" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} style={{ width: '100%', marginBottom: 6 }} />
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy || cancelReason.trim().length < 5}
                  onClick={() => {
                    if (window.confirm('Cancel this escalation? This terminal action cannot be undone.')) {
                      void runAction(`/escalations/${item.id}/cancel`, { reason: cancelReason }, 'Escalation cancelled.', () => setCancelReason(''));
                    }
                  }}
                >
                  Cancel Escalation
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
        <div className="card" style={{ padding: 16 }}>
          <h2 style={{ fontSize: 15, marginTop: 0 }}>Audit Timeline</h2>
          {!actions.length ? (
            <p className="muted">No actions recorded.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {actions.map((a) => (
                <div key={a.id} style={{ borderLeft: '3px solid var(--teal)', paddingLeft: 10 }}>
                  <div style={{ fontSize: 13 }}>
                    <strong>{a.actionType}</strong>
                    {a.toStatus && ` → ${a.toStatus}`}
                    <span className="muted"> · {a.actorName || (a.actorId ? `User #${a.actorId}` : 'System')} · {fmtDateTime(a.createdAt)}</span>
                  </div>
                  {a.note && <div style={{ fontSize: 13, marginTop: 2 }}>{a.note}</div>}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card" style={{ padding: 16, overflowX: 'auto' }}>
          <h2 style={{ fontSize: 15, marginTop: 0 }}>Notification Deliveries</h2>
          {!deliveries.length ? (
            <p className="muted">No notification deliveries recorded for this escalation.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Channel</th>
                  <th>Recipient</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Error / Sent</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <td>{d.channel}</td>
                    <td>User #{d.recipientUserId}</td>
                    <td>{d.status}</td>
                    <td>{d.attempts}/{d.maxAttempts}</td>
                    <td style={{ fontSize: 12 }}>{d.lastError || fmtDateTime(d.sentAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
