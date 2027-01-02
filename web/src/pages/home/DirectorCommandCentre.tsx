/**
 * Phase 8A — Director Command Centre (17 Dedicated Dashboards).
 * Executive Overview is the default Director landing page (?view=director).
 * Individual dashboards open via ?view=director&page=<slug> from the grouped
 * collapsible navy sidebar or clickable KPI cards.
 *
 * Strictly local PostgreSQL read-only APIs — zero hardcoded business figures.
 */
import { ArrowRight, ShieldAlert, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, todayIST } from '../../api';
import { ActionCentrePanel } from './ActionCentrePanel';
import { EmployeePerformancePanel } from './EmployeePerformancePanel';
import { EngineerIntelligencePanel } from './EngineerIntelligencePanel';
import { FinancialIntelligencePanel } from './FinancialIntelligencePanel';
import { RecognitionPanel } from './RecognitionPanel';
import { RunoIntelligencePanel } from './RunoIntelligencePanel';
import { directorHref, getDirectorDashboard, type DirectorPageSlug } from './director-ui/directorNav';
import {
  ChartContainer,
  DataFreshnessBadge,
  DIR_COLORS,
  DirectorDataTable,
  DirectorPageHeader,
  DirectorStateBanner,
  InteractiveBarChart,
  InteractiveLineChart,
  KpiMetricCard,
  StatusPill,
  deltaPct,
} from './director-ui/DirectorUI';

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

type ActionSummary = {
  hierarchyV2: { l1: number; l2: number; l3: number };
  liveAlerts: { key: string; title: string; count: number; severity: string; source: string; link: string }[];
  items: { id: number; status: string }[];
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

const nice = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

export function DirectorCommandCentre({ picker }: { picker?: ReactNode } = {}) {
  const [sp, setSp] = useSearchParams();
  const activeNav = getDirectorDashboard(sp.get('page'));
  const page = activeNav.slug;

  const preset = (sp.get('preset') as Preset) || 'this_month';
  const from = sp.get('from') || todayIST();
  const to = sp.get('to') || todayIST();
  const department = sp.get('department') || '';
  const branch = sp.get('branch') || '';
  const engineerId = sp.get('engineerId') || '';
  const customerId = sp.get('customerId') || '';
  const categoryId = sp.get('categoryId') || '';

  const [filters, setFilters] = useState<FilterOptions | null>(null);
  const [data, setData] = useState<Overview | null>(null);
  const [actions, setActions] = useState<ActionSummary | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);

  const query = useMemo(() => {
    const q = new URLSearchParams();
    q.set('preset', preset);
    if (preset === 'custom') {
      q.set('from', from);
      q.set('to', to);
    }
    if (department) q.set('department', department);
    if (branch) q.set('branch', branch);
    if (engineerId) q.set('engineerId', engineerId);
    if (customerId) q.set('customerId', customerId);
    if (categoryId) q.set('categoryId', categoryId);
    return q.toString();
  }, [preset, from, to, department, branch, engineerId, customerId, categoryId]);

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(sp);
    next.set('view', 'director');
    if (value) next.set(key, value);
    else next.delete(key);
    setSp(next, { replace: true });
  };

  const clearFilters = () => {
    const next = new URLSearchParams();
    next.set('view', 'director');
    if (page !== 'overview') next.set('page', page);
    next.set('preset', 'this_month');
    setSp(next, { replace: true });
  };

  useEffect(() => {
    api<FilterOptions>('GET', '/director/filters')
      .then(setFilters)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    Promise.all([
      api<Overview>('GET', `/director/overview?${query}`),
      api<ActionSummary>('GET', '/director/action-centre').catch(() => null),
    ])
      .then(([ov, ac]) => {
        if (!active) return;
        setData(ov);
        setActions(ac);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof ApiError ? err.message : 'Unable to load Director dashboard.');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [query, refreshTick]);

  const activeExtra = useMemo(() => {
    const o: Record<string, string | undefined> = { preset };
    if (preset === 'custom') {
      o.from = from;
      o.to = to;
    }
    if (department) o.department = department;
    if (branch) o.branch = branch;
    if (engineerId) o.engineerId = engineerId;
    if (customerId) o.customerId = customerId;
    if (categoryId) o.categoryId = categoryId;
    return o;
  }, [preset, from, to, department, branch, engineerId, customerId, categoryId]);

  const linkTo = (slug: DirectorPageSlug) => directorHref(slug, activeExtra);
  const s = data?.sections;
  const openActionCount = actions ? actions.items.filter((i) => !['resolved', 'cancelled'].includes(i.status)).length : null;
  const refreshedTime = data ? new Date(data.generatedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';

  const freshnessBadge =
    page === 'runo-calls' || page === 'conversion-funnel' ? (
      <DataFreshnessBadge tone="t1" label="T-1 Historical · Runo" />
    ) : page === 'financial-overview' || page === 'receivables' || page === 'profitability' || page === 'financial-documents' ? (
      <DataFreshnessBadge tone="cache" label="ERPNext Cache · Live Sync Disabled" />
    ) : (
      <DataFreshnessBadge tone="live" label={refreshedTime ? `Local PG · ${refreshedTime}` : 'Local PostgreSQL'} />
    );

  const showFilterBar = !['action-centre', 'executive-alerts', 'recognition', 'integration-health'].includes(page);

  return (
    <div className="dir-shell">
      <DirectorPageHeader
        eyebrow={`Director Suite · ${activeNav.group}`}
        title={activeNav.label}
        subtitle={activeNav.subtitle}
        freshness={freshnessBadge}
        actions={picker}
        onRefresh={() => setRefreshTick((t) => t + 1)}
        refreshing={loading}
      />

      {showFilterBar && (
        <section className="dir-filter-bar" aria-label="Global dashboard filters">
          <div className="dir-filter-row">
            <div className="dir-preset-group" role="group" aria-label="Date range presets">
              {PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  className={`dir-preset-btn${preset === p.key ? ' active' : ''}`}
                  onClick={() => setParam('preset', p.key)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {preset === 'custom' && (
              <>
                <input type="date" className="dir-date-input" value={from} onChange={(e) => setParam('from', e.target.value)} aria-label="From date" />
                <span className="small muted">to</span>
                <input type="date" className="dir-date-input" value={to} onChange={(e) => setParam('to', e.target.value)} aria-label="To date" />
              </>
            )}
            {data && (
              <span className="small muted" style={{ marginLeft: 'auto' }}>
                {data.period.from} → {data.period.to}
              </span>
            )}
          </div>
          {filters && (
            <div className="dir-filter-row">
              <select className="dir-select" value={department} onChange={(e) => setParam('department', e.target.value)} aria-label="Filter by department">
                <option value="">All departments</option>
                {filters.departments.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
              <select className="dir-select" value={branch} onChange={(e) => setParam('branch', e.target.value)} aria-label="Filter by branch">
                <option value="">All branches</option>
                {filters.branches.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
              <select className="dir-select" value={engineerId} onChange={(e) => setParam('engineerId', e.target.value)} aria-label="Filter by engineer">
                <option value="">All engineers</option>
                {filters.engineers.map((e) => <option key={e.id} value={String(e.id)}>{e.name}</option>)}
              </select>
              <select className="dir-select" value={customerId} onChange={(e) => setParam('customerId', e.target.value)} aria-label="Filter by customer">
                <option value="">All customers</option>
                {filters.customers.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
              </select>
              <select className="dir-select" value={categoryId} onChange={(e) => setParam('categoryId', e.target.value)} aria-label="Filter by category">
                <option value="">All categories</option>
                {filters.categories.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
              </select>
              {(department || branch || engineerId || customerId || categoryId || preset !== 'this_month') && (
                <button type="button" className="btn btn-secondary btn-small" onClick={clearFilters}>
                  <X size={13} aria-hidden="true" /> Clear
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {error && <DirectorStateBanner kind="error" message={error} onRetry={() => setRefreshTick((t) => t + 1)} />}

      {!error && loading && !data && <DirectorStateBanner kind="loading" />}

      {/* ==================================================================== */}
      {/* 1. EXECUTIVE OVERVIEW (Default Director Landing Page)                */}
      {/* ==================================================================== */}
      {!error && data && s && page === 'overview' && (
        <>
          <div className="dir-kpi-grid">
            <KpiMetricCard
              label="Work Orders Logged"
              value={s.workOrders.available ? s.workOrders.cards.total : null}
              delta={s.workOrders.available ? deltaPct(s.workOrders.cards.total, s.workOrders.comparison.total) : null}
              deltaLabel={`vs ${data.period.comparisonFrom}–${data.period.comparisonTo}`}
              source={s.workOrders.available ? 'HelpDesk Pro PG' : undefined}
              accent="blue"
              to={linkTo('work-orders')}
              linkLabel="Work Orders"
            />
            <KpiMetricCard
              label="SLA Achievement"
              value={s.workOrders.available && s.workOrders.cards.slaAchievementPct !== null ? `${s.workOrders.cards.slaAchievementPct}%` : null}
              targetPct={s.workOrders.available ? s.workOrders.cards.slaAchievementPct : null}
              targetLabel={s.workOrders.available ? `${s.workOrders.cards.slaMet} of ${s.workOrders.cards.slaEligible} met` : undefined}
              source="SLA Policy Engine"
              accent={s.workOrders.available && (s.workOrders.cards.slaAchievementPct ?? 0) >= 85 ? 'green' : 'amber'}
              to={linkTo('sla-performance')}
              linkLabel="SLA & Escalations"
            />
            <KpiMetricCard
              label="Overdue Backlog"
              value={s.workOrders.available ? s.workOrders.cards.overdue : null}
              source={s.workOrders.available ? `${s.workOrders.cards.open} open · ${s.workOrders.cards.pending} pending` : undefined}
              accent={s.workOrders.available && s.workOrders.cards.overdue > 0 ? 'red' : 'green'}
              to={linkTo('work-orders')}
              linkLabel="Aging"
            />
            <KpiMetricCard
              label="Financial Reporting"
              value={data.financialReadiness.authoritativeReportingEnabled ? 'Active' : 'Pending'}
              source="ERPNext Finance Sync"
              accent="amber"
              to={linkTo('financial-overview')}
              linkLabel="Sales & Profit"
            />
            <KpiMetricCard
              label="Runo Calls (T-1)"
              value={s.runoCalls.available ? s.runoCalls.summary.total : null}
              source={s.runoCalls.available ? `${s.runoCalls.summary.incoming} in · ${s.runoCalls.summary.outgoing} out · ${s.runoCalls.summary.missed} missed` : undefined}
              accent="blue"
              to={linkTo('runo-calls')}
              linkLabel="Call BI"
            />
            <KpiMetricCard
              label="Customer Reach (Matched)"
              value={s.runoCalls.available ? s.runoCalls.summary.matched : null}
              source={s.runoCalls.available ? `${s.runoCalls.summary.ambiguous} ambig · ${s.runoCalls.summary.unmatched} unmatched` : undefined}
              accent="green"
              to={linkTo('conversion-funnel')}
              linkLabel="Conversion"
            />
            <KpiMetricCard
              label="Active Escalations"
              value={s.escalations.available ? s.escalations.cards.active : null}
              source={s.escalations.available ? `L1: ${s.escalations.cards.v2L1} · L2: ${s.escalations.cards.v2L2} · L3: ${s.escalations.cards.v2L3}` : undefined}
              accent={s.escalations.available && s.escalations.cards.v2L3 > 0 ? 'red' : 'amber'}
              to={linkTo('sla-performance')}
              linkLabel="Hierarchy V2"
            />
            <KpiMetricCard
              label="Open Action Items"
              value={openActionCount}
              source="Director Action Centre"
              accent={openActionCount && openActionCount > 0 ? 'amber' : 'slate'}
              to={linkTo('action-centre')}
              linkLabel="Action Centre"
            />
          </div>

          <div className="dir-grid-2-wide">
            <ChartContainer
              title="Work Orders Logged vs Resolved"
              subtitle={`${data.period.from} → ${data.period.to}`}
              source="HelpDesk Pro PG"
            >
              {s.workOrders.available ? (
                <InteractiveLineChart
                  labels={s.workOrders.trend.map((t) => t.day)}
                  series={[
                    { name: 'Logged', color: DIR_COLORS.blue, values: s.workOrders.trend.map((t) => t.logged) },
                    { name: 'Resolved / Closed', color: DIR_COLORS.green, values: s.workOrders.trend.map((t) => t.resolved) },
                  ]}
                  emptyText="No work orders recorded in this period."
                />
              ) : (
                <DirectorStateBanner kind="empty" message={s.workOrders.reason} />
              )}
            </ChartContainer>

            <ChartContainer
              title="SLA Achievement Trend"
              subtitle={`${data.period.from} → ${data.period.to}`}
              source="SLA Policy Engine"
            >
              {s.workOrders.available ? (
                <InteractiveLineChart
                  labels={s.workOrders.trend.map((t) => t.day)}
                  series={[
                    {
                      name: 'SLA Met %',
                      color: DIR_COLORS.teal,
                      suffix: '%',
                      values: s.workOrders.trend.map((t) => (t.slaEligible ? Math.round((t.slaMet / t.slaEligible) * 100) : 0)),
                    },
                  ]}
                  unit="%"
                  emptyText="No SLA-eligible work orders in this period."
                />
              ) : (
                <DirectorStateBanner kind="empty" message={s.workOrders.reason} />
              )}
            </ChartContainer>
          </div>

          <div className="dir-grid-2">
            <ChartContainer title="Work Order Status Distribution" subtitle="Open, resolved, and closed counts" source="HelpDesk Pro PG">
              {s.workOrders.available ? (
                <InteractiveBarChart
                  items={s.workOrders.byStatus.map((r) => ({
                    label: nice(r.status),
                    value: r.count,
                    color: r.status === 'resolved' || r.status === 'closed' ? DIR_COLORS.green : r.status === 'on_hold' ? DIR_COLORS.amber : DIR_COLORS.blue,
                  }))}
                />
              ) : (
                <DirectorStateBanner kind="empty" message={s.workOrders.reason} />
              )}
            </ChartContainer>

            <ChartContainer title="Department Backlog Comparison" subtitle="Active open vs overdue counts" source="HelpDesk Pro PG">
              {s.workOrders.available ? (
                <InteractiveBarChart
                  items={s.workOrders.byDepartment.map((d) => ({
                    label: d.department || 'Unassigned',
                    value: d.open,
                    secondary: d.overdue ? `(${d.overdue} overdue)` : undefined,
                    color: d.overdue > 0 ? DIR_COLORS.orange : DIR_COLORS.blue,
                  }))}
                />
              ) : (
                <DirectorStateBanner kind="empty" message={s.workOrders.reason} />
              )}
            </ChartContainer>
          </div>

          <div className="dir-grid-2">
            <ChartContainer title="Runo Call Activity (T-1 Historical)" subtitle="Incoming, outgoing, and missed call trends" source="Runo Local PG">
              {s.runoCalls.available ? (
                <InteractiveLineChart
                  labels={s.runoCalls.trend.map((t) => t.day)}
                  series={[
                    { name: 'Incoming', color: DIR_COLORS.blue, values: s.runoCalls.trend.map((t) => t.incoming) },
                    { name: 'Outgoing', color: DIR_COLORS.green, values: s.runoCalls.trend.map((t) => t.outgoing) },
                    { name: 'Missed', color: DIR_COLORS.orange, values: s.runoCalls.trend.map((t) => t.missed) },
                  ]}
                  height={195}
                  emptyText="No T-1 Runo call records in this period."
                />
              ) : (
                <DirectorStateBanner kind="empty" message={s.runoCalls.reason} />
              )}
            </ChartContainer>

            <ChartContainer
              title="Escalation Hierarchy V2"
              subtitle="Day 1 Coordinator · Day 2 Manager · Day 3 Director"
              source="Escalations V2"
              action={<Link to={linkTo('sla-performance')} className="link-btn small">View all <ArrowRight size={12} /></Link>}
            >
              {s.escalations.available ? (
                <InteractiveBarChart
                  items={[
                    { label: 'Level 1 — Service Coordinator', value: s.escalations.cards.v2L1, color: DIR_COLORS.blue },
                    { label: 'Level 2 — Service Manager', value: s.escalations.cards.v2L2, color: DIR_COLORS.amber },
                    { label: 'Level 3 — Director', value: s.escalations.cards.v2L3, color: DIR_COLORS.red },
                    { label: 'Resolved Cases', value: s.escalations.cards.resolved, color: DIR_COLORS.green },
                  ]}
                />
              ) : (
                <DirectorStateBanner kind="empty" message={s.escalations.reason} />
              )}
            </ChartContainer>
          </div>

          {actions && actions.liveAlerts.length > 0 && (
            <ChartContainer
              title="Top Executive Attention Alerts"
              subtitle="Evidence-based signals across all modules (external notifications disabled)"
              source="Action Centre"
              action={<Link to={linkTo('executive-alerts')} className="link-btn small">All alerts <ArrowRight size={12} /></Link>}
            >
              <DirectorDataTable
                headers={['Alert', 'Count', 'Severity', 'Source', 'Action']}
                rows={actions.liveAlerts.slice(0, 6).map((a) => [
                  <strong>{a.title}</strong>,
                  a.count,
                  <StatusPill key={a.key} tone={a.severity === 'critical' ? 'bad' : a.severity === 'high' ? 'warn' : 'info'}>{a.severity}</StatusPill>,
                  a.source,
                  <Link key={`l-${a.key}`} to={a.link} className="link-btn small">Inspect →</Link>,
                ])}
              />
            </ChartContainer>
          )}
        </>
      )}

      {/* 2 & 3. ACTION CENTRE & EXECUTIVE ALERTS */}
      {(page === 'action-centre' || page === 'executive-alerts') && <ActionCentrePanel />}

      {/* 4, 5, 6, 7. SALES & REVENUE (4 dedicated views backed by FinancialIntelligencePanel) */}
      {(page === 'financial-overview' || page === 'receivables' || page === 'profitability' || page === 'financial-documents') && (
        <FinancialIntelligencePanel preset={preset} from={from} to={to} customerId={customerId} department={department} />
      )}

      {/* 8 & 9. RUNO CALL INTELLIGENCE & CONVERSION */}
      {(page === 'runo-calls' || page === 'conversion-funnel') && (
        <RunoIntelligencePanel preset={preset} from={from} to={to} engineerId={engineerId} customerId={customerId} />
      )}

      {/* 10. CUSTOMER FEEDBACK */}
      {!error && data && s && page === 'customer-feedback' && (
        s.customerFeedback.available ? (
          <>
            <div className="dir-kpi-grid">
              <KpiMetricCard label="Total Responses" value={s.customerFeedback.responses} source={s.customerFeedback.source} accent="blue" />
              <KpiMetricCard label="Average Rating" value={s.customerFeedback.avgRating !== null ? `${s.customerFeedback.avgRating} / 5` : null} source="CSAT Surveys" accent="green" />
              <KpiMetricCard label="Positive (4–5★)" value={s.customerFeedback.positive} source="Satisfied Customers" accent="green" />
              <KpiMetricCard label="Low Ratings (1–2★)" value={s.customerFeedback.low} source="Follow-up Recommended" accent={s.customerFeedback.low > 0 ? 'red' : 'green'} />
            </div>
            <ChartContainer title="Feedback Sentiment Distribution" subtitle={`${data.period.from} → ${data.period.to}`} source={s.customerFeedback.source} action={<Link to="/feedback" className="link-btn small">Open Feedback Module →</Link>}>
              <InteractiveBarChart
                items={[
                  { label: 'Positive Ratings (4–5★)', value: s.customerFeedback.positive, color: DIR_COLORS.green },
                  { label: 'Low Ratings (1–2★)', value: s.customerFeedback.low, color: DIR_COLORS.red },
                ]}
              />
            </ChartContainer>
          </>
        ) : <DirectorStateBanner kind="empty" message={s.customerFeedback.reason} />
      )}

      {/* 11. WORK ORDERS & BACKLOG */}
      {!error && data && s && page === 'work-orders' && (
        s.workOrders.available ? (
          <>
            <div className="dir-kpi-grid">
              <KpiMetricCard label="Logged" value={s.workOrders.cards.total} delta={deltaPct(s.workOrders.cards.total, s.workOrders.comparison.total)} source={s.workOrders.source} accent="blue" />
              <KpiMetricCard label="Open / Active" value={s.workOrders.cards.open} source={`${s.workOrders.cards.pending} pending on-hold`} accent="amber" />
              <KpiMetricCard label="Resolved / Closed" value={s.workOrders.cards.resolved + s.workOrders.cards.closed} delta={deltaPct(s.workOrders.cards.resolved + s.workOrders.cards.closed, s.workOrders.comparison.resolvedOrClosed)} source="Completed Work" accent="green" />
              <KpiMetricCard label="Overdue" value={s.workOrders.cards.overdue} source="Past SLA target" accent={s.workOrders.cards.overdue > 0 ? 'red' : 'green'} />
            </div>
            <ChartContainer title="Work Orders Over Time" subtitle={`${data.period.from} → ${data.period.to}`} source={s.workOrders.source}>
              <InteractiveLineChart
                labels={s.workOrders.trend.map((t) => t.day)}
                series={[
                  { name: 'Logged', color: DIR_COLORS.blue, values: s.workOrders.trend.map((t) => t.logged) },
                  { name: 'Resolved', color: DIR_COLORS.green, values: s.workOrders.trend.map((t) => t.resolved) },
                ]}
              />
            </ChartContainer>
            <div className="dir-grid-2">
              <ChartContainer title="Status Distribution" source={s.workOrders.source}>
                <InteractiveBarChart items={s.workOrders.byStatus.map((r) => ({ label: nice(r.status), value: r.count, color: DIR_COLORS.blue }))} />
              </ChartContainer>
              <ChartContainer title="Overdue & Aging Backlog" source={s.workOrders.source}>
                <InteractiveBarChart items={s.workOrders.agingBuckets.map((b) => ({ label: b.bucket, value: b.count, color: DIR_COLORS.orange }))} />
              </ChartContainer>
            </div>
            <ChartContainer title="Department Backlog Breakdown" source={s.workOrders.source}>
              <DirectorDataTable
                headers={['Department', 'Open', 'Overdue', 'Resolved']}
                rows={s.workOrders.byDepartment.map((d) => [<strong>{d.department || 'Unassigned'}</strong>, d.open, d.overdue, d.resolved])}
              />
            </ChartContainer>
          </>
        ) : <DirectorStateBanner kind="empty" message={s.workOrders.reason} />
      )}

      {/* 12. SLA & ESCALATIONS */}
      {!error && data && s && page === 'sla-performance' && (
        <>
          <div className="dir-kpi-grid">
            <KpiMetricCard label="SLA Achievement" value={s.workOrders.available && s.workOrders.cards.slaAchievementPct !== null ? `${s.workOrders.cards.slaAchievementPct}%` : null} source="SLA Policy Engine" accent="green" />
            <KpiMetricCard label="Active Escalations" value={s.escalations.available ? s.escalations.cards.active : null} source="Escalations V2" accent="amber" />
            <KpiMetricCard label="Level 3 (Director)" value={s.escalations.available ? s.escalations.cards.v2L3 : null} source="Day 3 Escalations" accent={s.escalations.available && s.escalations.cards.v2L3 > 0 ? 'red' : 'green'} />
            <KpiMetricCard label="Resolved Escalations" value={s.escalations.available ? s.escalations.cards.resolved : null} source="Closed Hierarchy Cases" accent="green" />
          </div>
          <div className="dir-grid-2">
            <ChartContainer title="SLA Met % Trend" subtitle={`${data.period.from} → ${data.period.to}`} source="SLA Policy Engine">
              {s.workOrders.available ? (
                <InteractiveLineChart
                  labels={s.workOrders.trend.map((t) => t.day)}
                  series={[{ name: 'SLA Met %', color: DIR_COLORS.teal, suffix: '%', values: s.workOrders.trend.map((t) => (t.slaEligible ? Math.round((t.slaMet / t.slaEligible) * 100) : 0)) }]}
                  unit="%"
                />
              ) : <DirectorStateBanner kind="empty" message={s.workOrders.reason} />}
            </ChartContainer>
            <ChartContainer title="Escalation Hierarchy V2 Levels" source="Escalations V2" action={<Link to="/escalations" className="link-btn small">Escalation Hub →</Link>}>
              {s.escalations.available ? (
                <InteractiveBarChart
                  items={[
                    { label: 'Day 1 — Service Coordinator', value: s.escalations.cards.v2L1, color: DIR_COLORS.blue },
                    { label: 'Day 2 — Service Manager', value: s.escalations.cards.v2L2, color: DIR_COLORS.amber },
                    { label: 'Day 3 — Director', value: s.escalations.cards.v2L3, color: DIR_COLORS.red },
                  ]}
                />
              ) : <DirectorStateBanner kind="empty" message={s.escalations.reason} />}
            </ChartContainer>
          </div>
        </>
      )}

      {/* 13. AMC & WARRANTY */}
      {!error && data && s && page === 'amc-warranty' && (
        s.amc.available ? (
          <>
            <div className="dir-kpi-grid">
              <KpiMetricCard label="Active Contracts" value={s.amc.active} source={s.amc.source} accent="green" />
              <KpiMetricCard label="Expiring ≤30 Days" value={s.amc.expiring30} source="Immediate Renewal Focus" accent={s.amc.expiring30 > 0 ? 'red' : 'green'} />
              <KpiMetricCard label="Expiring 31–60 Days" value={s.amc.expiring60} source="Upcoming Pipeline" accent="amber" />
              <KpiMetricCard label="Renewed" value={s.amc.renewed} source="Retained Contracts" accent="blue" />
            </div>
            <ChartContainer title="AMC Renewal Pipeline" subtitle={s.amc.note} source={s.amc.source}>
              <InteractiveBarChart
                items={[
                  { label: 'Active', value: s.amc.active, color: DIR_COLORS.green },
                  { label: 'Expiring ≤30 days', value: s.amc.expiring30, color: DIR_COLORS.red },
                  { label: 'Expiring 31–60 days', value: s.amc.expiring60, color: DIR_COLORS.amber },
                  { label: 'Expiring 61–90 days', value: s.amc.expiring90, color: DIR_COLORS.blue },
                  { label: 'Expired', value: s.amc.expired, color: DIR_COLORS.slate },
                  { label: 'Renewed', value: s.amc.renewed, color: DIR_COLORS.teal },
                ]}
              />
            </ChartContainer>
          </>
        ) : <DirectorStateBanner kind="empty" message={s.amc.reason} />
      )}

      {/* 14. ENGINEER PERFORMANCE */}
      {page === 'engineer-performance' && (
        <EngineerIntelligencePanel preset={preset} from={from} to={to} department={department} branch={branch} engineerId={engineerId} />
      )}

      {/* 15. EMPLOYEE SCORECARDS */}
      {page === 'employee-scorecards' && (
        <EmployeePerformancePanel preset={preset} from={from} to={to} department={department} />
      )}

      {/* 16. WEEKLY RECOGNITION & COACHING */}
      {page === 'recognition' && <RecognitionPanel />}

      {/* 17. INTEGRATION HEALTH */}
      {!error && data && s && page === 'integration-health' && (
        <>
          <div className="dir-kpi-grid">
            <KpiMetricCard label="Open Errors" value={s.integrationHealth.available ? s.integrationHealth.errors.openErrors : null} source="Error Logs" accent={s.integrationHealth.available && s.integrationHealth.errors.openErrors > 0 ? 'amber' : 'green'} />
            <KpiMetricCard label="High / Critical Errors" value={s.integrationHealth.available ? s.integrationHealth.errors.criticalErrors : null} source="Needs Attention" accent={s.integrationHealth.available && s.integrationHealth.errors.criticalErrors > 0 ? 'red' : 'green'} />
            <KpiMetricCard label="ERPNext Live Sync" value="Disabled" source="Isolated Safety Mode" accent="slate" />
            <KpiMetricCard label="Runo Auto-Sync" value="Disabled" source="T-1 Local PG Only" accent="slate" />
          </div>
          <div className="dir-grid-2">
            <ChartContainer title="Recent Sync Jobs" source="Sync Log" action={<Link to="/sync-log" className="link-btn small">Open Sync Log →</Link>}>
              {s.integrationHealth.available ? (
                <DirectorDataTable
                  headers={['Source', 'Entity', 'Status', 'Last Run']}
                  rows={s.integrationHealth.syncs.map((x) => [
                    x.source,
                    x.entity,
                    <StatusPill key={`${x.source}:${x.entity}`} tone={x.status === 'success' ? 'ok' : x.status === 'failed' ? 'bad' : 'warn'}>{x.status}</StatusPill>,
                    new Date(x.lastStartedAt).toLocaleString('en-IN'),
                  ])}
                  emptyText="No sync runs recorded in this isolated environment."
                />
              ) : <DirectorStateBanner kind="empty" message={s.integrationHealth.reason} />}
            </ChartContainer>
            <ChartContainer title="Financial Integration Readiness" source="ERPNext Discovery" action={<ShieldAlert size={16} color={DIR_COLORS.amber} aria-hidden="true" />}>
              <DirectorDataTable
                headers={['Module', 'Status', 'Notes']}
                rows={data.financialReadiness.items.map((item) => [
                  <strong>{item.label}</strong>,
                  <StatusPill key={item.key} tone="warn">{item.status}</StatusPill>,
                  item.note,
                ])}
              />
            </ChartContainer>
          </div>
        </>
      )}
    </div>
  );
}
