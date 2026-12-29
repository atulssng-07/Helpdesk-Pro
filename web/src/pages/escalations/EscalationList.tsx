import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { Plus, RefreshCw } from 'lucide-react';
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

type ListResponse = { items: EscalationItem[]; page: number; pageSize: number; total: number; pages: number };

export function EscalationList({ mode }: { mode: 'active' | 'history' }) {
  const canRead = useCan('Escalation', 'read');
  const canCreate = useCan('Escalation', 'create');
  const [data, setData] = useState<ListResponse>({ items: [], page: 1, pageSize: 25, total: 0, pages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState(mode === 'history' ? 'RESOLVED' : '');
  const [level, setLevel] = useState('');
  const [sourceType, setSourceType] = useState('');

  // Manual escalation modal state with stable idempotency key per logical submission
  const [showManual, setShowManual] = useState(false);
  const [manualForm, setManualForm] = useState({ sourceType: 'ticket', sourceId: '', level: 'L2', directManagement: true, reason: '' });
  const [manualBusy, setManualBusy] = useState(false);
  const [manualErr, setManualErr] = useState('');
  const idemKeyRef = useRef<string>('');

  useEffect(() => {
    setPage(1);
    setStatus(mode === 'history' ? 'RESOLVED' : '');
  }, [mode]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('pageSize', '25');
      if (q.trim()) params.set('q', q.trim());
      if (status) params.set('status', status);
      else if (mode === 'active') params.set('activeOnly', 'true');
      if (level) params.set('level', level);
      if (sourceType) params.set('sourceType', sourceType);
      const res = await api<ListResponse>('GET', `/escalations?${params.toString()}`);
      setData(res);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load escalations.');
    } finally {
      setLoading(false);
    }
  }, [page, q, status, level, sourceType, mode]);

  useEffect(() => {
    if (canRead) void load();
    else setLoading(false);
  }, [canRead, load]);

  const openManual = () => {
    idemKeyRef.current = `man-${crypto.randomUUID().slice(0, 16)}`;
    setManualErr('');
    setShowManual(true);
  };

  const submitManual = async (e: FormEvent) => {
    e.preventDefault();
    setManualBusy(true);
    setManualErr('');
    try {
      await api('POST', '/escalations/manual', {
        sourceType: manualForm.sourceType,
        sourceId: Number(manualForm.sourceId),
        level: manualForm.level,
        directManagement: manualForm.level === 'L2' ? manualForm.directManagement : false,
        reason: manualForm.reason,
        idempotencyKey: idemKeyRef.current,
      });
      setShowManual(false);
      setManualForm({ sourceType: 'ticket', sourceId: '', level: 'L2', directManagement: true, reason: '' });
      void load();
    } catch (err) {
      setManualErr(err instanceof ApiError ? err.message : 'Could not create manual escalation.');
    } finally {
      setManualBusy(false);
    }
  };

  if (!canRead) {
    return (
      <div className="alert alert-error" role="alert">
        You do not have permission to view escalations (requires Escalation Read permission).
      </div>
    );
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>{mode === 'active' ? 'Active Escalations' : 'Escalation History'}</h1>
          <p className="muted">
            {mode === 'active'
              ? 'Unresolved escalations requiring monitoring, acknowledgement, or management intervention.'
              : 'Historical resolved and cancelled escalation records.'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {mode === 'active' && canCreate && (
            <button type="button" className="btn btn-small btn-primary" onClick={openManual}>
              <Plus size={14} aria-hidden="true" /> Manual Escalation
            </button>
          )}
          <button type="button" className="btn btn-small" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      <div className="card" style={{ padding: 14, marginBottom: 14, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
        <label style={{ fontSize: 12, flex: '1 1 200px' }}>
          Search
          <input type="search" value={q} placeholder="ESC number, customer, reason…" onChange={(e) => (setQ(e.target.value), setPage(1))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 12 }}>
          Status
          <select value={status} onChange={(e) => (setStatus(e.target.value), setPage(1))} style={{ display: 'block', marginTop: 4 }}>
            {mode === 'active' ? (
              <>
                <option value="">All statuses</option>
                <option value="OPEN">OPEN</option>
                <option value="ACKNOWLEDGED">ACKNOWLEDGED</option>
                <option value="IN_PROGRESS">IN_PROGRESS</option>
              </>
            ) : (
              <>
                <option value="RESOLVED">RESOLVED</option>
                <option value="CANCELLED">CANCELLED</option>
              </>
            )}
          </select>
        </label>
        <label style={{ fontSize: 12 }}>
          Level
          <select value={level} onChange={(e) => (setLevel(e.target.value), setPage(1))} style={{ display: 'block', marginTop: 4 }}>
            <option value="">All</option>
            <option value="L1">L1</option>
            <option value="L2">L2</option>
          </select>
        </label>
        <label style={{ fontSize: 12 }}>
          Source
          <select value={sourceType} onChange={(e) => (setSourceType(e.target.value), setPage(1))} style={{ display: 'block', marginTop: 4 }}>
            <option value="">All</option>
            <option value="ticket">Work Order</option>
            <option value="service_call">Service Call</option>
          </select>
        </label>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        {loading && !data.items.length ? (
          <div style={{ padding: 20 }}>Loading escalations…</div>
        ) : !data.items.length ? (
          <div style={{ padding: 20 }} className="muted">No escalations found.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Reference</th>
                <th>Source</th>
                <th>Customer</th>
                <th>Level</th>
                <th>Trigger Reason</th>
                <th>Status</th>
                <th>Pending</th>
                <th>SLA Deadline</th>
                <th>Breached At</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.id}>
                  <td><Link to={`/escalations/${item.id}`} className="mono">{item.escalationNo}</Link></td>
                  <td><Link to={sourceLink(item)}>{item.sourceType === 'ticket' ? `WO #${item.ticketId}` : `Call #${item.serviceCallId}`}</Link></td>
                  <td>{item.customerName ?? '—'}</td>
                  <td><span className="badge" style={levelBadgeStyle(item.level)}>{item.level}{item.directManagement ? ' Direct' : ''}</span></td>
                  <td style={{ maxWidth: 260 }}>
                    <div style={{ fontWeight: 500 }}>{TRIGGER_LABELS[item.triggerType] ?? item.triggerType}</div>
                    <div className="muted" style={{ fontSize: 12 }}>{item.reason}</div>
                  </td>
                  <td><span className="badge" style={statusBadgeStyle(item.status)}>{item.status}</span></td>
                  <td>{item.resolvedAt || item.cancelledAt ? '—' : fmtDurationFrom(item.breachedAt)}</td>
                  <td>{fmtDateTime(item.slaDeadlineAt)}</td>
                  <td>{fmtDateTime(item.breachedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {data.pages > 1 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 12 }}>
          <span className="muted" style={{ fontSize: 13 }}>Page {data.page} of {data.pages} ({data.total} total)</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-small" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
            <button type="button" className="btn btn-small" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)}>Next</button>
          </div>
        </div>
      )}

      {showManual && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Manual escalation">
          <form className="card modal" onSubmit={submitManual} style={{ maxWidth: 460, width: '100%', padding: 20 }}>
            <h2 style={{ marginTop: 0 }}>Create Manual Escalation</h2>
            {manualErr && <div className="alert alert-error" role="alert">{manualErr}</div>}
            <label style={{ display: 'block', marginBottom: 10 }}>
              Source Type
              <select value={manualForm.sourceType} onChange={(e) => setManualForm((f) => ({ ...f, sourceType: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                <option value="ticket">Work Order (Ticket)</option>
                <option value="service_call">Service Call</option>
              </select>
            </label>
            <label style={{ display: 'block', marginBottom: 10 }}>
              Source Record ID
              <input type="number" min={1} required value={manualForm.sourceId} onChange={(e) => setManualForm((f) => ({ ...f, sourceId: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
            </label>
            <label style={{ display: 'block', marginBottom: 10 }}>
              Escalation Level
              <select value={manualForm.level} onChange={(e) => setManualForm((f) => ({ ...f, level: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                <option value="L2">L2 — Director / Management</option>
                <option value="L1">L1 — Service Coordinator</option>
              </select>
            </label>
            {manualForm.level === 'L2' && (
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                <input type="checkbox" checked={manualForm.directManagement} onChange={(e) => setManualForm((f) => ({ ...f, directManagement: e.target.checked }))} />
                Direct management escalation (bypass L1)
              </label>
            )}
            <label style={{ display: 'block', marginBottom: 14 }}>
              Reason (min 5 characters)
              <textarea required minLength={5} rows={3} value={manualForm.reason} onChange={(e) => setManualForm((f) => ({ ...f, reason: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-small" onClick={() => setShowManual(false)}>Cancel</button>
              <button type="submit" className="btn btn-small btn-primary" disabled={manualBusy}>{manualBusy ? 'Submitting…' : 'Escalate'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
