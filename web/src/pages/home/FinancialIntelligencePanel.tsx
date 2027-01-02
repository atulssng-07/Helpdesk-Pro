/**
 * Phase 3 — Director ERPNext Financial Intelligence Panel.
 * Rendered inside /home?view=director (zero duplicate navigation).
 * Strictly distinguishes unavailable data (shown as "Unavailable", never ₹0),
 * outstanding payments, actual realized losses (credit notes), and estimated opportunities.
 */
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../../api';
import { BarList, Card } from '../Home';

type ProfitRow = {
  customer?: string;
  project?: string;
  department?: string;
  netBilled: number;
  verifiedCost: number | null;
  grossProfit: number | null;
  grossMarginPct: number | null;
  outstanding?: number;
};

type FinData = {
  generatedAt: string;
  period: { from: string; to: string; comparisonFrom: string; comparisonTo: string };
  liveSyncEnabled: boolean;
  dataStatus: 'available' | 'unavailable';
  lastSyncedAt: string | null;
  currency: string;
  kpis: {
    grossBilled: number | null;
    creditNotes: number | null;
    netBilled: number | null;
    taxCollected: number | null;
    bookedSalesOrders: number | null;
    actualCollections: number | null;
    outstandingReceivables: number | null;
    overdueReceivables: number | null;
    openInvoices: number;
    cancelledInvoicesExcluded: number;
    draftInvoicesExcluded: number;
    verifiedCost: number | null;
    grossProfit: number | null;
    grossMarginPct: number | null;
    targetNetSales: number | null;
    targetAchievementPct: number | null;
  };
  comparison: { prevNetBilled: number | null };
  distinction: {
    outstandingPayments: number | null;
    actualRealizedLosses: number | null;
    estimatedOpportunities: number | null;
    estimatedOpportunitiesNote: string;
    unavailableData: string[];
  };
  aging: { bucket: string; amount: number; count: number }[];
  trend: { day: string; netBilled: number; collected: number }[];
  byCustomer: ProfitRow[];
  byProject: ProfitRow[];
  byDepartment: ProfitRow[];
  byServiceClass: { classification: string; netBilled: number; count: number }[];
  funnel: { quotations: number; salesOrders: number; invoices: number; payments: number };
  documents: {
    id: number;
    doctype: string;
    docname: string;
    docstatus: number;
    isReturn: boolean;
    customer: string;
    project: string;
    department: string;
    postingDate: string;
    currency: string;
    conversionRate: number;
    baseNetTotal: number;
    baseTaxTotal: number;
    baseOutstandingAmount: number;
    serviceClassification: string;
  }[];
  reconciliation: {
    totalCachedDocs: number;
    paymentAllocationsCount: number;
    cancelledExcluded: number;
    draftsExcluded: number;
  };
};

const inr = (v: number | null | undefined) => {
  if (v === null || v === undefined) return 'Unavailable';
  return `₹${Math.round(v).toLocaleString('en-IN')}`;
};
const pct = (v: number | null | undefined) => (v === null || v === undefined ? 'Unavailable' : `${v}%`);
const BLUE = '#1d5fbf';
const GREEN = '#2b8a3e';
const ORANGE = '#e8590c';

export function FinancialIntelligencePanel({
  preset,
  from,
  to,
  customerId,
  department,
}: {
  preset: string;
  from: string;
  to: string;
  customerId: string;
  department: string;
}) {
  const [data, setData] = useState<FinData | null>(null);
  const [error, setError] = useState('');

  const qs = useMemo(() => {
    const q = new URLSearchParams();
    q.set('preset', preset);
    if (preset === 'custom' && from) q.set('from', from);
    if (preset === 'custom' && to) q.set('to', to);
    if (customerId) q.set('customerId', customerId);
    if (department) q.set('department', department);
    return q.toString();
  }, [preset, from, to, customerId, department]);

  useEffect(() => {
    if (preset === 'custom' && (!from || !to)) return;
    api<FinData>('GET', `/director/financial-intelligence?${qs}`)
      .then((d) => {
        setData(d);
        setError('');
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load Financial Intelligence.'));
  }, [qs, preset, from, to]);

  if (error) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">ERPNext Financial Intelligence (Phase 3)</h2>
        <div className="alert alert-error" role="alert">{error}</div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="card" style={{ marginTop: 16 }}>
        <h2 className="section-title">ERPNext Financial Intelligence (Phase 3)</h2>
        <div className="skeleton"><div className="sk sk-block" /></div>
      </section>
    );
  }

  const maxTrend = Math.max(1, ...data.trend.flatMap((t) => [t.netBilled, t.collected]));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 className="section-title">ERPNext Financial Intelligence (Phase 3)</h2>
            <p className="small muted">
              <span className={`badge ${data.liveSyncEnabled ? 'badge-blue' : 'badge-amber'}`} style={{ marginRight: 6 }}>
                {data.liveSyncEnabled ? 'Live Sync Enabled' : 'Live Sync Disabled — Isolated Cache Only'}
              </span>
              {data.period.from} to {data.period.to} (prev: {data.period.comparisonFrom} to {data.period.comparisonTo}) · Currency: {data.currency}
            </p>
          </div>
          <span className="small muted">
            Cancelled excl.: {data.reconciliation.cancelledExcluded} · Drafts excl.: {data.reconciliation.draftsExcluded}
          </span>
        </div>

        <div className="kpi-grid cc-kpis">
          <Card label="Net Billed Sales" value={inr(data.kpis.netBilled)} hint={`Prev: ${inr(data.comparison.prevNetBilled)}`} />
          <Card label="Credit Notes / Returns" value={inr(data.kpis.creditNotes)} tone={data.kpis.creditNotes ? 'warn' : undefined} hint={`Gross: ${inr(data.kpis.grossBilled)}`} />
          <Card label="Actual Collections" value={inr(data.kpis.actualCollections)} tone="good" hint={`${data.reconciliation.paymentAllocationsCount} allocations`} />
          <Card label="Outstanding Receivables" value={inr(data.kpis.outstandingReceivables)} hint={`${data.kpis.openInvoices} open invoices`} />
          <Card label="Overdue Receivables" value={inr(data.kpis.overdueReceivables)} tone={data.kpis.overdueReceivables ? 'bad' : 'good'} hint="Past due date" />
          <Card label="Booked Sales Orders" value={inr(data.kpis.bookedSalesOrders)} hint={`Tax: ${inr(data.kpis.taxCollected)}`} />
          <Card label="Gross Profit" value={inr(data.kpis.grossProfit)} hint={`Margin: ${pct(data.kpis.grossMarginPct)}`} />
          <Card label="Target Achievement" value={pct(data.kpis.targetAchievementPct)} hint={`Target: ${inr(data.kpis.targetNetSales)}`} />
        </div>
      </section>

      {/* Explicit 4-Bucket Financial Distinction */}
      <section className="card">
        <h2 className="section-title">Financial Integrity & Classification Distinction</h2>
        <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', marginTop: 8 }}>
          <div style={{ padding: 10, borderRadius: 6, background: '#f1f5f9' }}>
            <div className="small muted">Outstanding Payments</div>
            <div style={{ fontWeight: 700, fontSize: 18 }}>{inr(data.distinction.outstandingPayments)}</div>
          </div>
          <div style={{ padding: 10, borderRadius: 6, background: '#fff5f5' }}>
            <div className="small muted">Actual Realized Losses (Returns)</div>
            <div style={{ fontWeight: 700, fontSize: 18 }}>{inr(data.distinction.actualRealizedLosses)}</div>
          </div>
          <div style={{ padding: 10, borderRadius: 6, background: '#fff8e6' }}>
            <div className="small muted">Estimated Opportunities</div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Unavailable</div>
            <div className="small muted">{data.distinction.estimatedOpportunitiesNote}</div>
          </div>
          <div style={{ padding: 10, borderRadius: 6, background: '#f8f9fa' }}>
            <div className="small muted">Unavailable Financial Data</div>
            <ul className="small muted" style={{ margin: '4px 0 0', paddingLeft: 16 }}>
              {data.distinction.unavailableData.length
                ? data.distinction.unavailableData.map((msg) => <li key={msg}>{msg}</li>)
                : <li>All configured fields available.</li>}
            </ul>
          </div>
        </div>
      </section>

      {/* Trend, Aging, Funnel & Service Classification */}
      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Net Billed vs Collections Trend</h2>
          <p className="small muted">{data.period.from} to {data.period.to} · INR base</p>
          {data.trend.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <svg viewBox="0 0 420 150" width="100%" style={{ minWidth: 260, maxHeight: 180 }} role="img" aria-label="Net Billed vs Collections">
                {data.trend.map((t, i) => {
                  const slot = 380 / Math.max(1, data.trend.length);
                  const x = 30 + i * slot;
                  const bw = Math.max(4, Math.min(18, slot / 2 - 4));
                  const hb = (Math.max(0, t.netBilled) / maxTrend) * 100;
                  const hc = (Math.max(0, t.collected) / maxTrend) * 100;
                  return (
                    <g key={t.day}>
                      <rect x={x} y={120 - hb} width={bw} height={hb} fill={BLUE} />
                      <rect x={x + bw + 2} y={120 - hc} width={bw} height={hc} fill={GREEN} />
                      <text x={x + bw} y={136} fontSize="8" textAnchor="middle" fill="#5c5f66">{t.day.slice(5)}</text>
                    </g>
                  );
                })}
              </svg>
            </div>
          ) : <p className="muted small">No billing/collection activity in this period.</p>}
        </section>

        <section className="card">
          <h2 className="section-title">Receivables Aging</h2>
          <p className="small muted">Submitted open invoices by overdue bucket (INR)</p>
          <BarList color={ORANGE} items={data.aging.map((a) => ({ label: `${a.bucket} (${a.count})`, n: Math.round(a.amount) }))} empty="No open receivables." />
        </section>

        <section className="card">
          <h2 className="section-title">Quotation → Payment Funnel</h2>
          <p className="small muted">Submitted ERPNext cached documents</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', background: '#f1f5f9', borderRadius: 6 }} className="small"><span>Quotations</span><strong>{data.funnel.quotations}</strong></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', background: '#f1f5f9', borderRadius: 6 }} className="small"><span>Sales Orders</span><strong>{data.funnel.salesOrders}</strong></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', background: '#f1f5f9', borderRadius: 6 }} className="small"><span>Sales Invoices</span><strong>{data.funnel.invoices}</strong></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', background: '#ebfbee', borderRadius: 6 }} className="small"><span>Payment Entries</span><strong>{data.funnel.payments}</strong></div>
          </div>
        </section>
      </div>

      {/* Profitability Breakdowns */}
      <div className="dash-row cc-row" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="card">
          <h2 className="section-title">Customer Profitability</h2>
          {data.byCustomer.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Customer</th><th>Net Billed</th><th>Cost</th><th>Gross Profit</th></tr></thead>
                <tbody>
                  {data.byCustomer.map((c) => (
                    <tr key={c.customer}>
                      <td>{c.customer}</td>
                      <td>{inr(c.netBilled)}</td>
                      <td>{inr(c.verifiedCost)}</td>
                      <td>{inr(c.grossProfit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No customer invoices in period.</p>}
        </section>

        <section className="card">
          <h2 className="section-title">Project Profitability</h2>
          {data.byProject.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Project</th><th>Net Billed</th><th>Cost</th><th>Margin</th></tr></thead>
                <tbody>
                  {data.byProject.map((p) => (
                    <tr key={p.project}>
                      <td>{p.project}</td>
                      <td>{inr(p.netBilled)}</td>
                      <td>{inr(p.verifiedCost)}</td>
                      <td>{pct(p.grossMarginPct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No project financials in period.</p>}
        </section>

        <section className="card">
          <h2 className="section-title">Department Profitability</h2>
          {data.byDepartment.length ? (
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="table small">
                <thead><tr><th>Department</th><th>Net Billed</th><th>Cost</th><th>Margin</th></tr></thead>
                <tbody>
                  {data.byDepartment.map((d) => (
                    <tr key={d.department}>
                      <td>{d.department}</td>
                      <td>{inr(d.netBilled)}</td>
                      <td>{inr(d.verifiedCost)}</td>
                      <td>{pct(d.grossMarginPct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted small">No department financials in period.</p>}
        </section>
      </div>

      {/* Source Document Drill-down */}
      <section className="card">
        <h2 className="section-title">Source Financial Documents (Drill-Down)</h2>
        {data.documents.length ? (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            <table className="table small">
              <thead>
                <tr><th>DocType</th><th>Name</th><th>Date</th><th>Customer</th><th>Status</th><th>Currency</th><th>Base Net (INR)</th><th>Outstanding</th></tr>
              </thead>
              <tbody>
                {data.documents.map((doc) => (
                  <tr key={doc.id}>
                    <td>{doc.doctype}{doc.isReturn ? ' (Return)' : ''}</td>
                    <td><code>{doc.docname}</code></td>
                    <td>{doc.postingDate}</td>
                    <td>{doc.customer}</td>
                    <td><span className={doc.docstatus === 2 ? 'badge badge-red' : doc.docstatus === 0 ? 'badge badge-amber' : 'badge badge-blue'}>{doc.docstatus === 2 ? 'Cancelled' : doc.docstatus === 0 ? 'Draft' : 'Submitted'}</span></td>
                    <td>{doc.currency}{doc.currency !== 'INR' ? ` ×${doc.conversionRate}` : ''}</td>
                    <td>{inr(doc.baseNetTotal)}</td>
                    <td>{inr(doc.baseOutstandingAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted small">No cached ERPNext financial documents in this period.</p>}
      </section>
    </div>
  );
}
