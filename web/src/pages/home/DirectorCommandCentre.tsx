/**
 * Director Operational Command Centre MVP (Phase 1).
 * Extends /home via the existing dashboard switcher (?view=director).
 * All figures come strictly from local PostgreSQL read-only endpoints.
 */
import { RefreshCw, ShieldAlert, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, todayIST } from '../../api';
import { BarList, Card } from '../Home';
import { RunoIntelligencePanel } from './RunoIntelligencePanel';
import { FinancialIntelligencePanel } from './FinancialIntelligencePanel';
import { EngineerIntelligencePanel } from './EngineerIntelligencePanel';
import { EmployeePerformancePanel } from './EmployeePerformancePanel';
import { RecognitionPanel } from './RecognitionPanel';
import { ActionCentrePanel } from './ActionCentrePanel';

type Preset = 'today' | 'yesterday' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'custom';

type FilterOptions = {
  departments: string[];
  branches: string[];
  engineers: { id: number; name: string }[];
  customers: { id: number; name: string }[];
  categories: { id: number; name: string }[];
  filterSupport: Record<string, string>;
};

type Unavailable = { available: false; reason: string };

type Overview = {
  generatedAt: string;
  timezone: string;
  period: { preset: Preset; label: string; from: string; to: string; comparisonFrom: string; comparisonTo: string };
  sections: {
    workOrders:
      | Unavailable
      | {
          available: true;
          source: string;
          cards: { total: number; open: number; pending: number; resolved: number; closed: number; overdue: number; slaEligible: number; slaMet: number; slaAchievementPct: number | null };
          comparison: { total: number; resolvedOrClosed: number };
          trend: { day: string; logged: number; resolved: number; slaEligible: number; slaMet: number }[];
          byStatus: { status: string; count: number }[];
          byDepartment: { department: string; open: number; overdue: number; resolved: number }[];
          agingBuckets: { bucket: string; count: number }[];
        };
    engineerWorkload:
      | Unavailable
      | { available: true; source: string; items: { id: number; name: string; department: string; branch: string; open: number; overdue: number; resolved: number; maxJobsPerDay: number }[] };
    customerFeedback:
      | Unavailable
      | { available: true; source: string; responses: number; avgRating: number | null; positive: number; low: number };
    runoCalls:
      | Unavailable
      | {
          available: true;
          source: string;
          isRealTime: boolean;
          lastSuccessAt: string | null;
          lastCompletedDate: string | null;
          summary: { total: number; incoming: number; outgoing: number; missed: number; matched: number; ambiguous: number; unmatched: number; latestSourceDate: string | null };
          trend: { day: string; incoming: number; outgoing: number; missed: number }[];
          note: string;
        };
    attendance:
      | Unavailable
      | { available: true; source: string; records: number; present: number; checkedOut: number; absent: number; employeesTracked: number; lastSyncedAt: string | null; leaveDataAvailable: boolean; note: string };
    escalations:
      | Unavailable
      | { available: true; source: string; cards: { active: number; open: number; resolved: number; v2L1: number; v2L2: number; v2L3: number }; byLevel: { level: string; active: number; resolved: number }[] };
    amc:
      | Unavailable
      | { available: true; source: string; active: number; expiring: number; expired: number; renewed: number; upcoming: number; expiring30: number; expiring60: number; expiring90: number; note: string };
    integrationHealth:
      | Unavailable
      | { available: true; source: string; syncs: { source: string; entity: string; status: string; lastStartedAt: string; lastFinishedAt: string | null }[]; errors: { openErrors: number; criticalErrors: number } };
  };
  financialReadiness: {
    authoritativeReportingEnabled: boolean;
    status: string;
    items: { key: string; label: string; status: string; note: string }[];
  };
  scoringGovernance: { employeeWeightsApproved: boolean; note: string };
};

const PRESETS: { key: Preset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This week' },
  { key: 'last_week', label: 'Last week' },
  { key: 'this_month', label: 'This month' },
  { key: 'last_month', label: 'Last month' },
  { key: 'custom', label: 'Custom' },
];

// Accessible CVD-safe series colors
const BLUE = '#1d5fbf';
const ORANGE = '#e8590c';
const GREEN = '#2b8a3e';
const SLATE = '#5c5f66';

function SeriesSvgChart({
  title,
  source,
  rangeLabel,
  labels,
  series,
  unit,
  emptyText,
}: {
  title: string;
  source: string;
  rangeLabel: string;
  labels: string[];
  series: { name: string; color: string; values: number[] }[];
  unit: string;
  emptyText: string;
}) {
  const maxVal = Math.max(1, ...series.flatMap((s) => s.values));
  const hasData = series.some((s) => s.values.some((v) => v > 0));
  const W = 560;
  const H = 180;
  const padL = 34;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const xFor = (i: number) => (labels.length <= 1 ? padL + innerW / 2 : padL + (i / (labels.length - 1)) * innerW);
  const yFor = (v: number) => padT + innerH - (v / maxVal) * innerH;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="section-title">{title}</h2>
          <p className="small muted">{rangeLabel} · {unit} · Source: {source}</p>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 8 }} className="small">
        {series.map((s) => (
          <span key={s.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 10, height: 10, borderRadius: 2, background: s.color, display: 'inline-block' }} aria-hidden="true" />
            {s.name}
          </span>
        ))}
      </div>
      {!hasData ? (
        <p className="muted small" style={{ padding: '24px 0' }}>{emptyText}</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ minWidth: 320, maxHeight: 220 }} role="img" aria-label={`${title} (${unit})`}>
            {[0, 0.5, 1].map((t) => {
              const val = Math.round(maxVal * t);
              const y = yFor(val);
              return (
                <g key={t}>
                  <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="#e9ecef" strokeWidth={1} />
                  <text x={padL - 6} y={y + 4} textAnchor="end" fontSize="10" fill={SLATE}>{val}</text>
                </g>
              );
            })}
            {series.map((s) => {
              const pts = s.values.map((v, i) => `${xFor(i)},${yFor(v)}`).join(' ');
              return (
                <g key={s.name}>
                  <polyline fill="none" stroke={s.color} strokeWidth={2.2} points={pts} />
                  {s.values.length <= 32 && s.values.map((v, i) => <circle key={i} cx={xFor(i)} cy={yFor(v)} r={2.5} fill={s.color} />)}
                </g>
              );
            })}
            {labels.length > 0 && (
              <>
                <text x={padL} y={H - 6} fontSize="10" fill={SLATE}>{labels[0]}</text>
                {labels.length > 2 && <text x={padL + innerW / 2} y={H - 6} textAnchor="middle" fontSize="10" fill={SLATE}>{labels[Math.floor(labels.length / 2)]}</text>}
                <text x={W - padR} y={H - 6} textAnchor="end" fontSize="10" fill={SLATE}>{labels[labels.length - 1]}</text>
              </>
            )}
          </svg>
        </div>
      )}
    </section>
  );
}

export function DirectorCommandCentre({ picker }: { picker?: ReactNode }) {
  const [params, setParams] = useSearchParams();
  const [filters, setFilters] = useState<FilterOptions | null>(null);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const preset = (params.get('preset') as Preset) || 'this_month';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const department = params.get('department') ?? '';
  const branch = params.get('branch') ?? '';
  const engineerId = params.get('engineerId') ?? '';
  const customerId = params.get('customerId') ?? '';
  const categoryId = params.get('categoryId') ?? '';

  const qs = useMemo(() => {
    const q = new URLSearchParams();
    q.set('preset', preset);
    if (preset === 'custom' && from) q.set('from', from);
    if (preset === 'custom' && to) q.set('to', to);
    if (department) q.set('department', department);
    if (branch) q.set('branch', branch);
    if (engineerId) q.set('engineerId', engineerId);
    if (customerId) q.set('customerId', customerId);
    if (categoryId) q.set('categoryId', categoryId);
    return q.toString();
  }, [preset, from, to, department, branch, engineerId, customerId, categoryId]);

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    next.set('view', 'director');
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };

  useEffect(() => {
    api<FilterOptions>('GET', '/director/filters').then(setFilters).catch(() => undefined);
  }, []);

  const load = () => {
    if (preset === 'custom' && (!from || !to)) return;
    setBusy(true);
    api<Overview>('GET', `/director/overview?${qs}`)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Director Command Centre.'))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qs]);

  const today = todayIST();
  const s = data?.sections;
  const rangeText = data ? `${data.period.from} to ${data.period.to}` : '';

  return (
    <div className="cc">
      <div className="page-head dash-head">
        <div>
          <h1>Director Command Centre</h1>
          <p className="muted">
            Operational MVP · Local PostgreSQL only (zero live external API calls)
            {data ? ` · Refreshed ${new Date(data.generatedAt).toLocaleTimeString('en-IN')}` : ''}
          </p>
        </div>
        <div className="head-actions">
          {picker}
          <button type="button" className="appbar-icon cc-refresh" onClick={load} title="Refresh" aria-label="Refresh" disabled={busy}>
            <RefreshCw size={16} className={busy ? 'spin' : ''} />
          </button>
        </div>
      </div>

      <div className="cc-filters card">
        <div className="seg" role="group" aria-label="Period" style={{ flexWrap: 'wrap' }}>
          {PRESETS.map((p) => (
            <button key={p.key} type="button" className={preset === p.key ? 'on' : ''} onClick={() => set({ preset: p.key, ...(p.key !== 'custom' ? { from: '', to: '' } : { from: from || `${today.slice(0, 7)}-01`, to: to || today }) })}>
              {p.label}
            </button>
          ))}
        </div>
        {preset === 'custom' && (
          <>
            <label className="inline small">From <input type="date" value={from} max={today} onChange={(e) => set({ from: e.target.value })} /></label>
            <label className="inline small">To <input type="date" value={to} max={today} onChange={(e) => set({ to: e.target.value })} /></label>
          </>
        )}
        {filters && filters.departments.length > 0 && (
          <select value={department} onChange={(e) => set({ department: e.target.value })} aria-label="Department" title={filters.filterSupport.department}>
            <option value="">All departments</option>
            {filters.departments.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        )}
        {filters && filters.branches.length > 0 && (
          <select value={branch} onChange={(e) => set({ branch: e.target.value })} aria-label="Branch" title={filters.filterSupport.branch}>
            <option value="">All branches</option>
            {filters.branches.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
        )}
        {filters && filters.engineers.length > 0 && (
          <select value={engineerId} onChange={(e) => set({ engineerId: e.target.value })} aria-label="Engineer" title={filters.filterSupport.engineer}>
            <option value="">All engineers</option>
            {filters.engineers.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        )}
        {filters && filters.customers.length > 0 && (
          <select value={customerId} onChange={(e) => set({ customerId: e.target.value })} aria-label="Customer" title={filters.filterSupport.customer}>
            <option value="">All customers</option>
            {filters.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        {filters && filters.categories.length > 0 && (
          <select value={categoryId} onChange={(e) => set({ categoryId: e.target.value })} aria-label="Service category" title={filters.filterSupport.category}>
            <option value="">All categories</option>
            {filters.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        {(department || branch || engineerId || customerId || categoryId || preset !== 'this_month') && (
          <button type="button" className="link-btn small" onClick={() => setParams(new URLSearchParams({ view: 'director' }), { replace: true })}>
            <X size={13} aria-hidden="true" /> Clear
          </button>
        )}
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {!data && !error && <div className="skeleton"><div className="sk sk-block" /></div>}

      {data && s && (
        <>
          {/* 1–5. Work Order Overview & SLA */}
          {s.workOrders.available ? (
            <>
              <div className="kpi-grid cc-kpis">
                <Card label="Work Orders Logged" value={s.workOrders.cards.total} hint={`Prev: ${s.workOrders.comparison.total}`} to={`/tickets?from=${data.period.from}&to=${data.period.to}`} />
                <Card label="Open Complaints" value={s.workOrders.cards.open} hint="Active backlog" to="/tickets?status=open" />
                <Card label="Pending (On Hold)" value={s.workOrders.cards.pending} tone={s.workOrders.cards.pending ? 'warn' : undefined} hint="Customer / Material" />
                <Card label="Resolved" value={s.workOrders.cards.resolved} tone="good" hint={`Period: ${rangeText}`} />
                <Card label="Closed" value={s.workOrders.cards.closed} hint={`Period: ${rangeText}`} />
                <Card label="Overdue" value={s.workOrders.cards.overdue} tone={s.workOrders.cards.overdue ? 'bad' : 'good'} hint="Past SLA due date" to="/tickets?overdue=1" />
                <Card label="SLA Achievement" value={s.workOrders.cards.slaAchievementPct === null ? '—' : `${s.workOrders.cards.slaAchievementPct}%`} hint={`${s.workOrders.cards.slaMet}/${s.workOrders.cards.slaEligible} eligible`} />
              </div>

              <div className="dash-row cc-row">
                <SeriesSvgChart
                  title="Work Orders Over Time"
                  source={s.workOrders.source}
                  rangeLabel={rangeText}
                  unit="Work orders"
                  labels={s.workOrders.trend.map((t) => t.day.slice(5))}
                  series={[
                    { name: 'Logged', color: BLUE, values: s.workOrders.trend.map((t) => t.logged) },
                    { name: 'Resolved/Closed', color: ORANGE, values: s.workOrders.trend.map((t) => t.resolved) },
                  ]}
                  emptyText="No work orders recorded in this period."
                />
                <SeriesSvgChart
                  title="SLA Performance Trend"
                  source={s.workOrders.source}
                  rangeLabel={rangeText}
                  unit="% SLA Met"
                  labels={s.workOrders.trend.map((t) => t.day.slice(5))}
                  series={[
                    {
                      name: 'SLA Met %',
                      color: GREEN,
                      values: s.workOrders.trend.map((t) => (t.slaEligible > 0 ? Math.round((t.slaMet / t.slaEligible) * 100) : 0)),
                    },
                  ]}
                  emptyText="No SLA-eligible resolved work orders in this period."
                />
              </div>

              <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
                <section className="card">
                  <h2 className="section-title">Open / Resolved / Closed Status Distribution</h2>
                  <p className="small muted">{rangeText} · Source: {s.workOrders.source}</p>
                  <BarList items={s.workOrders.byStatus.map((r) => ({ label: r.status, n: r.count, to: `/tickets?status=${encodeURIComponent(r.status)}` }))} empty="No work orders match these filters." />
                </section>
                <section className="card">
                  <h2 className="section-title">Overdue & Aging Backlog</h2>
                  <p className="small muted">Open work orders by age · Source: {s.workOrders.source}</p>
                  <BarList color={ORANGE} items={s.workOrders.agingBuckets.map((b) => ({ label: b.bucket, n: b.count }))} empty="No open backlog." />
                </section>
                <section className="card">
                  <h2 className="section-title">Department Backlog Comparison</h2>
                  <p className="small muted">Open work orders by engineer department</p>
                  <BarList color={BLUE} items={s.workOrders.byDepartment.map((d) => ({ label: `${d.department} (${d.overdue} overdue)`, n: d.open }))} empty="No department data." />
                </section>
              </div>
            </>
          ) : (
            <div className="card"><p className="muted small">Work Orders: {s.workOrders.reason}</p></div>
          )}

          {/* 6 & 7. Engineer Workload & Customer Feedback */}
          <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
            <section className="card">
              <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h2 className="section-title">Engineer Workload Comparison</h2>
                  <p className="small muted">Open vs resolved work orders ({rangeText})</p>
                </div>
                <Link to="/performance" className="link-btn small">Performance →</Link>
              </div>
              {s.engineerWorkload.available ? (
                s.engineerWorkload.items.length ? (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="table small">
                      <thead><tr><th>Engineer</th><th>Department</th><th>Open</th><th>Overdue</th><th>Resolved</th></tr></thead>
                      <tbody>
                        {s.engineerWorkload.items.map((e) => (
                          <tr key={e.id}>
                            <td><Link to={`/engineers/${e.id}/360`}>{e.name}</Link></td>
                            <td>{e.department}</td>
                            <td>{e.open}</td>
                            <td>{e.overdue}</td>
                            <td>{e.resolved}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <p className="muted small">No engineers match the active filters.</p>
              ) : <p className="muted small">{s.engineerWorkload.reason}</p>}
              <p className="small muted" style={{ marginTop: 8 }}>{data.scoringGovernance.note}</p>
            </section>

            <section className="card">
              <div className="card-head">
                <div>
                  <h2 className="section-title">Customer Feedback</h2>
                  <p className="small muted">{rangeText}</p>
                </div>
                <Link to="/feedback" className="link-btn small">View all →</Link>
              </div>
              {s.customerFeedback.available ? (
                <div className="kpi-grid">
                  <Card label="Responses" value={s.customerFeedback.responses} />
                  <Card label="Avg Rating" value={s.customerFeedback.avgRating === null ? '—' : `${s.customerFeedback.avgRating}/5`} />
                  <Card label="Positive (4–5★)" value={s.customerFeedback.positive} tone="good" />
                  <Card label="Low (1–2★)" value={s.customerFeedback.low} tone={s.customerFeedback.low ? 'bad' : undefined} />
                </div>
              ) : <p className="muted small">{s.customerFeedback.reason}</p>}
            </section>
          </div>

          {/* 8. Runo Historical Call Summary (T-1) */}
          {s.runoCalls.available ? (
            <div className="dash-row cc-row">
              <section className="card">
                <div className="card-head">
                  <div>
                    <h2 className="section-title">Runo Historical Call Summary (T-1)</h2>
                    <p className="small muted">{s.runoCalls.note}</p>
                  </div>
                  <Link to="/call-management" className="link-btn small">Call Management →</Link>
                </div>
                <div className="kpi-grid">
                  <Card label="Total Calls" value={s.runoCalls.summary.total} />
                  <Card label="Incoming" value={s.runoCalls.summary.incoming} />
                  <Card label="Outgoing" value={s.runoCalls.summary.outgoing} />
                  <Card label="Missed" value={s.runoCalls.summary.missed} hint="Not classified as lost sales" />
                  <Card label="Unmatched" value={s.runoCalls.summary.unmatched} hint="Preserved for review" />
                </div>
              </section>
              <SeriesSvgChart
                title="Incoming / Outgoing / Missed Call Trends"
                source="Local runo_call_logs (T-1)"
                rangeLabel={rangeText}
                unit="Calls"
                labels={s.runoCalls.trend.map((t) => t.day.slice(5))}
                series={[
                  { name: 'Incoming', color: BLUE, values: s.runoCalls.trend.map((t) => t.incoming) },
                  { name: 'Outgoing', color: GREEN, values: s.runoCalls.trend.map((t) => t.outgoing) },
                  { name: 'Missed', color: ORANGE, values: s.runoCalls.trend.map((t) => t.missed) },
                ]}
                emptyText="No synced T-1 Runo call logs in this period."
              />
            </div>
          ) : (
            <div className="card"><p className="muted small">Runo Calls: {s.runoCalls.reason}</p></div>
          )}

          {/* 9, 10, 11. Attendance, Escalations V2, AMC & Warranty */}
          <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
            <section className="card">
              <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
                <h2 className="section-title">Lystloc Attendance Summary</h2>
                <Link to="/lystloc" className="link-btn small">Attendance →</Link>
              </div>
              {s.attendance.available ? (
                <>
                  <div className="kpi-grid">
                    <Card label="Present" value={s.attendance.present} />
                    <Card label="Checked Out" value={s.attendance.checkedOut} />
                    <Card label="Absent" value={s.attendance.absent} />
                    <Card label="Staff Tracked" value={s.attendance.employeesTracked} />
                  </div>
                  <p className="small muted" style={{ marginTop: 8 }}>{s.attendance.note}</p>
                </>
              ) : <p className="muted small">{s.attendance.reason}</p>}
            </section>

            <section className="card">
              <div className="card-head">
                <h2 className="section-title">Escalation Hierarchy V2 Overview</h2>
                <Link to="/escalations" className="link-btn small">Escalations →</Link>
              </div>
              {s.escalations.available ? (
                <>
                  <div className="kpi-grid">
                    <Card label="Active" value={s.escalations.cards.active} tone={s.escalations.cards.active ? 'warn' : 'good'} />
                    <Card label="Level 1 (Coord)" value={s.escalations.cards.v2L1} />
                    <Card label="Level 2 (Mgr)" value={s.escalations.cards.v2L2} />
                    <Card label="Level 3 (Dir)" value={s.escalations.cards.v2L3} tone={s.escalations.cards.v2L3 ? 'bad' : undefined} />
                  </div>
                  <BarList items={s.escalations.byLevel.map((l) => ({ label: `${l.level} (active)`, n: l.active }))} empty="No active escalations." />
                </>
              ) : <p className="muted small">{s.escalations.reason}</p>}
            </section>

            <section className="card">
              <h2 className="section-title">AMC & Warranty Summary</h2>
              {s.amc.available ? (
                <>
                  <div className="kpi-grid">
                    <Card label="Active" value={s.amc.active} tone="good" />
                    <Card label="Expiring ≤30d" value={s.amc.expiring30} tone={s.amc.expiring30 ? 'warn' : undefined} />
                    <Card label="Expiring 31–60d" value={s.amc.expiring60} />
                    <Card label="Renewed" value={s.amc.renewed} />
                  </div>
                  <p className="small muted" style={{ marginTop: 8 }}>{s.amc.note}</p>
                </>
              ) : <p className="muted small">{s.amc.reason}</p>}
            </section>
          </div>

          {/* 12. Integration Health & Financial Readiness */}
          <div className="dash-row cc-row">
            <section className="card">
              <div className="card-head">
                <h2 className="section-title">Integration Health</h2>
                <Link to="/sync-log" className="link-btn small">Sync Log →</Link>
              </div>
              {s.integrationHealth.available ? (
                <>
                  <div className="kpi-grid" style={{ marginBottom: 10 }}>
                    <Card label="Open Errors" value={s.integrationHealth.errors.openErrors} tone={s.integrationHealth.errors.openErrors ? 'warn' : 'good'} />
                    <Card label="High / Critical" value={s.integrationHealth.errors.criticalErrors} tone={s.integrationHealth.errors.criticalErrors ? 'bad' : 'good'} />
                  </div>
                  {s.integrationHealth.syncs.length ? (
                    <div style={{ overflowX: 'auto' }}>
                    <table className="table small">
                      <thead><tr><th>Source</th><th>Entity</th><th>Status</th><th>Last Run</th></tr></thead>
                      <tbody>
                        {s.integrationHealth.syncs.map((x) => (
                          <tr key={`${x.source}:${x.entity}`}>
                            <td>{x.source}</td>
                            <td>{x.entity}</td>
                            <td>{x.status}</td>
                            <td>{new Date(x.lastStartedAt).toLocaleString('en-IN')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  ) : <p className="muted small">No sync runs recorded in this isolated environment.</p>}
                </>
              ) : <p className="muted small">{s.integrationHealth.reason}</p>}
            </section>

            <section className="card">
              <div className="card-head">
                <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ShieldAlert size={18} aria-hidden="true" /> Financial Integration Readiness
                </h2>
              </div>
              <p className="small muted">
                Authoritative financial reporting is <strong>not enabled</strong>. No unverified revenue, profit, loss, or paid/unpaid numbers are shown.
              </p>
              <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Module</th><th>Status</th><th>Notes</th></tr></thead>
                <tbody>
                  {data.financialReadiness.items.map((item) => (
                    <tr key={item.key}>
                      <td><strong>{item.label}</strong></td>
                      <td><span className="badge badge-amber">{item.status}</span></td>
                      <td>{item.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            </section>
          </div>
          {/* Phase 2 — Runo Business Intelligence & Customer Conversion */}
          <RunoIntelligencePanel
            preset={preset}
            from={from}
            to={to}
            engineerId={engineerId}
            customerId={customerId}
          />

          {/* Phase 3 — ERPNext Financial Intelligence */}
          <FinancialIntelligencePanel
            preset={preset}
            from={from}
            to={to}
            customerId={customerId}
            department={department}
          />

          {/* Phase 4 — Engineer & Service Performance Intelligence */}
          <EngineerIntelligencePanel
            preset={preset}
            from={from}
            to={to}
            department={department}
            branch={branch}
            engineerId={engineerId}
          />

          {/* Phase 5 — Employee Performance Framework & Role-Based Scorecards */}
          <EmployeePerformancePanel
            preset={preset}
            from={from}
            to={to}
            department={department}
          />

          {/* Phase 6 — Weekly Employee Recognition & Confidential Review */}
          <RecognitionPanel />

          {/* Phase 7 — Director Escalation, Executive Alerts & Business Action Centre */}
          <ActionCentrePanel />
        </>
      )}
    </div>
  );
}
