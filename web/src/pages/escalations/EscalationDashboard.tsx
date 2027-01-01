import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../api';
import { useCan } from '../../App';
import {
  fmtDateTime,
  fmtMinutes,
  levelBadgeStyle,
  sourceLink,
  statusBadgeStyle,
  TRIGGER_LABELS,
  type EscalationItem,
} from './shared';
import { HierarchyV2OverviewSection } from './HierarchyV2Panel';

type DashboardData = {
  cards: {
    active: number;
    uniqueActiveComplaints: number;
    critical: number;
    slaBreached: number;
    pendingAck: number;
    unassigned: number;
    missedVisits: number;
    resolved: number;
    cancelled: number;
    avgResolutionMinutes: number | null;
  };
  byStatus: { status: string; count: number }[];
  byLevel: { level: string; count: number }[];
  byTrigger: { triggerType: string; count: number }[];
  byPriority?: { priority: string; count: number }[];
  pendingAckAging?: { bucket: string; count: number }[];
  trend?: { day: string; created: number; resolved: number }[];
  recent: EscalationItem[];
};

function TrendChart({ rows }: { rows: { day: string; created: number; resolved: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => Math.max(r.created, r.resolved)));
  return (
    <div className="card" style={{ padding: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
        <h2 style={{ fontSize: 15, margin: 0 }}>Created vs Resolved Trend</h2>
        <div style={{ display: 'flex', gap: 10, fontSize: 11 }} aria-label="Trend chart legend">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: '#1d5fbf', display: 'inline-block' }} /> Created
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: '#1e7a3c', display: 'inline-block' }} /> Resolved
          </span>
        </div>
      </div>
      {!rows.length ? (
        <p className="muted" style={{ fontSize: 13 }}>No escalation activity for the selected filters.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rows.map((r) => (
            <div key={r.day} title={`${r.day}: ${r.created} created, ${r.resolved} resolved`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                <span className="mono">{r.day}</span>
                <span>
                  <strong style={{ color: '#1d5fbf' }}>{r.created}</strong> created ·{' '}
                  <strong style={{ color: '#1e7a3c' }}>{r.resolved}</strong> resolved
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div style={{ height: 6, background: '#eef2f6', borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${Math.round((r.created / max) * 100)}%`, background: '#1d5fbf', borderRadius: 3 }} />
                </div>
                <div style={{ height: 6, background: '#eef2f6', borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${Math.round((r.resolved / max) * 100)}%`, background: '#1e7a3c', borderRadius: 3 }} />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function BarChart({ title, rows }: { title: string; rows: { label: string; count: number; color?: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <div className="card" style={{ padding: 16 }}>
      <h2 style={{ fontSize: 15, marginBottom: 12 }}>{title}</h2>
      {!rows.length ? (
        <p className="muted" style={{ fontSize: 13 }}>No escalations match the current filters.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rows.map((r) => (
            <div key={r.label}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}>
                <span>{r.label}</span>
                <strong>{r.count}</strong>
              </div>
              <div style={{ height: 8, background: '#eef2f6', borderRadius: 4, overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${Math.round((r.count / max) * 100)}%`, background: r.color ?? 'var(--teal)', borderRadius: 4 }} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function EscalationDashboard() {
  const canReport = useCan('Escalation', 'report');
  const canReadCustomers = useCan('Customer', 'read');
  const canReadSites = useCan('Site', 'read');
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [customers, setCustomers] = useState<{ id: number; customerName: string }[]>([]);
  const [sites, setSites] = useState<{ id: number; siteName: string; customerId: number }[]>([]);
  const [filters, setFilters] = useState({ from: '', to: '', level: '', status: '', triggerType: '', sourceType: '', customerId: '', siteId: '' });

  useEffect(() => {
    if (!canReport || !canReadCustomers) return;
    api<{ items: { id: number; customerName: string }[] }>('GET', '/customers')
      .then((r) => setCustomers(r.items ?? []))
      .catch(() => setCustomers([]));
  }, [canReport, canReadCustomers]);

  useEffect(() => {
    if (!canReport || !canReadSites) return;
    const qs = filters.customerId ? `?customerId=${encodeURIComponent(filters.customerId)}` : '';
    api<{ items: { id: number; siteName: string; customerId: number }[] }>('GET', `/sites${qs}`)
      .then((r) => setSites(r.items ?? []))
      .catch(() => setSites([]));
  }, [canReport, canReadSites, filters.customerId]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== '')).toString();
      const res = await api<DashboardData>('GET', `/escalations/dashboard${qs ? `?${qs}` : ''}`);
      setData(res);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load escalation dashboard.');
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    if (canReport) void load();
    else setLoading(false);
  }, [canReport, load]);

  if (!canReport) {
    return (
      <div className="alert alert-error" role="alert">
        You do not have permission to view the Management Escalation Dashboard (requires Escalation Report permission).
      </div>
    );
  }

  const c = data?.cards;
  const kpis = [
    { label: 'Active Escalations', value: c?.active ?? 0, sub: `${c?.uniqueActiveComplaints ?? 0} unique complaints`, color: '#1d5fbf' },
    { label: 'Critical / Direct L2', value: c?.critical ?? 0, sub: 'Active L2 or critical', color: '#b42318' },
    { label: 'SLA Breached', value: c?.slaBreached ?? 0, sub: 'Response or resolution', color: '#b42318' },
    { label: 'Pending Ack', value: c?.pendingAck ?? 0, sub: 'OPEN status', color: '#8a5300' },
    { label: 'Unassigned', value: c?.unassigned ?? 0, sub: 'Active unassigned trigger', color: '#8a5300' },
    { label: 'Missed Visits', value: c?.missedVisits ?? 0, sub: 'Active missed site visits', color: '#8a5300' },
    { label: 'Resolved', value: c?.resolved ?? 0, sub: `${c?.cancelled ?? 0} cancelled`, color: '#1e7a3c' },
    { label: 'Avg Resolution Time', value: fmtMinutes(c?.avgResolutionMinutes), sub: 'Escalation lifecycle', color: '#14213d' },
  ];

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Management Escalation Dashboard</h1>
          <p className="muted">Direct visibility into unattended, overdue, and SLA-breached Work Orders and Service Calls.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Link to="/escalations/active" className="btn btn-small">Active Escalations</Link>
          <button type="button" className="btn btn-small" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      <div className="card" style={{ padding: 14, marginBottom: 16, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
        <label style={{ fontSize: 12 }}>
          From
          <input type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} style={{ display: 'block', marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 12 }}>
          To
          <input type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} style={{ display: 'block', marginTop: 4 }} />
        </label>
        <label style={{ fontSize: 12 }}>
          Level
          <select value={filters.level} onChange={(e) => setFilters((f) => ({ ...f, level: e.target.value }))} style={{ display: 'block', marginTop: 4 }}>
            <option value="">All</option>
            <option value="L1">L1</option>
            <option value="L2">L2</option>
          </select>
        </label>
        <label style={{ fontSize: 12 }}>
          Status
          <select value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))} style={{ display: 'block', marginTop: 4 }}>
            <option value="">All</option>
            <option value="OPEN">OPEN</option>
            <option value="ACKNOWLEDGED">ACKNOWLEDGED</option>
            <option value="IN_PROGRESS">IN_PROGRESS</option>
            <option value="RESOLVED">RESOLVED</option>
            <option value="CANCELLED">CANCELLED</option>
          </select>
        </label>
        <label style={{ fontSize: 12 }}>
          Source
          <select value={filters.sourceType} onChange={(e) => setFilters((f) => ({ ...f, sourceType: e.target.value }))} style={{ display: 'block', marginTop: 4 }}>
            <option value="">All</option>
            <option value="ticket">Work Order</option>
            <option value="service_call">Service Call</option>
          </select>
        </label>
        <label style={{ fontSize: 12 }}>
          Trigger
          <select value={filters.triggerType} onChange={(e) => setFilters((f) => ({ ...f, triggerType: e.target.value }))} style={{ display: 'block', marginTop: 4 }}>
            <option value="">All</option>
            {Object.entries(TRIGGER_LABELS).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </label>
        {canReadCustomers && (
          <label htmlFor="esc-filter-customer" style={{ fontSize: 12 }}>
            Customer
            <select
              id="esc-filter-customer"
              value={filters.customerId}
              onChange={(e) => setFilters((f) => ({ ...f, customerId: e.target.value, siteId: '' }))}
              style={{ display: 'block', marginTop: 4, maxWidth: 190 }}
            >
              <option value="">All Customers</option>
              {customers.map((c) => (
                <option key={c.id} value={String(c.id)}>{c.customerName}</option>
              ))}
            </select>
          </label>
        )}
        {canReadSites && (
          <label htmlFor="esc-filter-site" style={{ fontSize: 12 }}>
            Site
            <select
              id="esc-filter-site"
              value={filters.siteId}
              onChange={(e) => setFilters((f) => ({ ...f, siteId: e.target.value }))}
              style={{ display: 'block', marginTop: 4, maxWidth: 190 }}
            >
              <option value="">All Sites</option>
              {sites
                .filter((s) => !filters.customerId || String(s.customerId) === filters.customerId)
                .map((s) => (
                  <option key={s.id} value={String(s.id)}>{s.siteName}</option>
                ))}
            </select>
          </label>
        )}
        <button type="button" className="btn btn-small" onClick={() => setFilters({ from: '', to: '', level: '', status: '', triggerType: '', sourceType: '', customerId: '', siteId: '' })}>
          Reset
        </button>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {loading && !data && <div className="card" style={{ padding: 24 }}>Loading dashboard…</div>}

      {data && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginBottom: 16 }}>
            {kpis.map((k) => (
              <div key={k.label} className="card" style={{ padding: 14 }}>
                <div className="muted" style={{ fontSize: 12 }}>{k.label}</div>
                <div style={{ fontSize: 26, fontWeight: 700, color: k.color, margin: '4px 0' }}>{k.value}</div>
                <div className="muted" style={{ fontSize: 12 }}>{k.sub}</div>
              </div>
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12, marginBottom: 16 }}>
            <BarChart
              title="By Status"
              rows={data.byStatus.map((s) => ({ label: s.status, count: s.count, color: statusBadgeStyle(s.status).color }))}
            />
            <BarChart
              title="By Escalation Level"
              rows={data.byLevel.map((l) => ({ label: l.level, count: l.count, color: levelBadgeStyle(l.level).color }))}
            />
            <BarChart
              title="By Trigger Reason"
              rows={data.byTrigger.map((t) => ({ label: TRIGGER_LABELS[t.triggerType] ?? t.triggerType, count: t.count }))}
            />
            {data.byPriority && (
              <BarChart
                title="By Priority"
                rows={data.byPriority.map((p) => ({
                  label: p.priority,
                  count: p.count,
                  color: p.priority === 'P1' ? '#b42318' : p.priority === 'P2' ? '#8a5300' : 'var(--teal)',
                }))}
              />
            )}
            {data.pendingAckAging && (
              <BarChart
                title="Pending Acknowledgement Aging"
                rows={data.pendingAckAging.map((a) => ({
                  label: a.bucket,
                  count: a.count,
                  color: a.bucket === '> 24h' ? '#b42318' : '#8a5300',
                }))}
              />
            )}
            {data.trend && <TrendChart rows={data.trend} />}
          </div>

          <HierarchyV2OverviewSection />

          <div className="card" style={{ padding: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h2 style={{ fontSize: 15, margin: 0 }}>Recent Escalations</h2>
              <Link to="/escalations/active">View all →</Link>
            </div>
            {!data.recent.length ? (
              <p className="muted">No escalations recorded yet.</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Escalation</th>
                      <th>Source</th>
                      <th>Customer</th>
                      <th>Level</th>
                      <th>Trigger</th>
                      <th>Status</th>
                      <th>Breached</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recent.map((e) => (
                      <tr key={e.id}>
                        <td><Link to={`/escalations/${e.id}`} className="mono">{e.escalationNo}</Link></td>
                        <td><Link to={sourceLink(e)}>{e.sourceType === 'ticket' ? `WO #${e.ticketId}` : `Call #${e.serviceCallId}`}</Link></td>
                        <td>{e.customerName ?? '—'}</td>
                        <td><span className="badge" style={levelBadgeStyle(e.level)}>{e.level}{e.directManagement ? ' Direct' : ''}</span></td>
                        <td>{TRIGGER_LABELS[e.triggerType] ?? e.triggerType}</td>
                        <td><span className="badge" style={statusBadgeStyle(e.status)}>{e.status}</span></td>
                        <td>{fmtDateTime(e.breachedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
