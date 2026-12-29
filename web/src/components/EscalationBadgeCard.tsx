/**
 * Permission-aware inline Escalation indicators for Ticket Detail, Service Call Detail,
 * and the Home Command Centre. Never fires unauthorized API calls.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { AlertTriangle, Plus } from 'lucide-react';
import { api, ApiError } from '../api';
import { useCan } from '../App';
import { levelBadgeStyle, statusBadgeStyle, TRIGGER_LABELS, type EscalationItem } from '../pages/escalations/shared';

export function EscalationBadgeCard({ sourceType, sourceId }: { sourceType: 'ticket' | 'service_call'; sourceId: number }) {
  const canRead = useCan('Escalation', 'read');
  const canCreate = useCan('Escalation', 'create');
  const [items, setItems] = useState<EscalationItem[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [level, setLevel] = useState<'L1' | 'L2'>('L2');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const idemRef = useRef('');

  const load = useCallback(async () => {
    if (!canRead) return;
    try {
      const res = await api<{ items: EscalationItem[] }>('GET', `/escalations?sourceType=${sourceType}&sourceId=${sourceId}&pageSize=25`);
      setItems(res.items);
    } catch {
      /* gracefully stay hidden on transient/denied errors */
    }
  }, [canRead, sourceType, sourceId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!canRead && !canCreate) return null;

  const active = items.filter((i) => i.status !== 'RESOLVED' && i.status !== 'CANCELLED');
  const highest = active.some((i) => i.level === 'L2') ? 'L2' : active.some((i) => i.level === 'L1') ? 'L1' : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api('POST', '/escalations/manual', {
        sourceType,
        sourceId,
        level,
        directManagement: level === 'L2',
        reason,
        idempotencyKey: idemRef.current,
      });
      setShowForm(false);
      setReason('');
      await load();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.message : 'Could not escalate record.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: 12, marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <AlertTriangle size={15} color={active.length ? '#b42318' : '#616e7c'} aria-hidden="true" />
          <strong>Escalations:</strong>
          {active.length ? (
            <>
              <span>{active.length} active</span>
              {highest && <span className="badge" style={levelBadgeStyle(highest)}>{highest}</span>}
            </>
          ) : (
            <span className="muted">None active</span>
          )}
        </div>
        {canCreate && (
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              idemRef.current = `inl-${crypto.randomUUID().slice(0, 16)}`;
              setErr('');
              setShowForm((s) => !s);
            }}
          >
            <Plus size={13} aria-hidden="true" /> Escalate
          </button>
        )}
      </div>

      {active.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {active.map((i) => (
            <Link key={i.id} to={`/escalations/${i.id}`} className="badge" style={{ ...statusBadgeStyle(i.status), textDecoration: 'none' }}>
              {i.escalationNo} · {i.status} · {TRIGGER_LABELS[i.triggerType] ?? i.triggerType}
            </Link>
          ))}
        </div>
      )}

      {showForm && (
        <form onSubmit={submit} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', paddingTop: 6, borderTop: '1px solid var(--line)' }}>
          {err && <div className="alert alert-error" style={{ width: '100%', margin: 0 }}>{err}</div>}
          <label style={{ fontSize: 12 }}>
            Level
            <select value={level} onChange={(e) => setLevel(e.target.value as 'L1' | 'L2')} style={{ display: 'block', marginTop: 2 }}>
              <option value="L2">L2 — Director (Direct)</option>
              <option value="L1">L1 — Coordinator</option>
            </select>
          </label>
          <label style={{ fontSize: 12, flex: '1 1 220px' }}>
            Reason (min 5 chars)
            <input required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is management intervention needed?" style={{ display: 'block', width: '100%', marginTop: 2 }} />
          </label>
          <button type="submit" className="btn btn-small btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Submit Escalation'}</button>
          <button type="button" className="btn btn-small" onClick={() => setShowForm(false)}>Cancel</button>
        </form>
      )}
    </div>
  );
}

export function EscalationSummaryCard() {
  const canReport = useCan('Escalation', 'report');
  const [cards, setCards] = useState<{ active: number; critical: number; pendingAck: number; slaBreached: number } | null>(null);

  useEffect(() => {
    if (!canReport) return;
    api<{ cards: { active: number; critical: number; pendingAck: number; slaBreached: number } }>('GET', '/escalations/dashboard')
      .then((r) => setCards(r.cards))
      .catch(() => undefined);
  }, [canReport]);

  if (!canReport || !cards) return null;

  return (
    <div className="card" style={{ padding: 14, marginBottom: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <strong style={{ fontSize: 14 }}>Management Escalations</strong>
        <Link to="/escalations" style={{ fontSize: 12 }}>Open Escalation Dashboard →</Link>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8, fontSize: 13 }}>
        <div><span className="muted">Active: </span><strong>{cards.active}</strong></div>
        <div><span className="muted">Critical / L2: </span><strong style={{ color: cards.critical ? '#b42318' : undefined }}>{cards.critical}</strong></div>
        <div><span className="muted">Pending Ack: </span><strong style={{ color: cards.pendingAck ? '#8a5300' : undefined }}>{cards.pendingAck}</strong></div>
        <div><span className="muted">SLA Breached: </span><strong style={{ color: cards.slaBreached ? '#b42318' : undefined }}>{cards.slaBreached}</strong></div>
      </div>
    </div>
  );
}
