/**
 * Phase 8A — Reusable Enterprise Analytics UI Components for all 17 Director dashboards.
 * Strictly data-driven (zero hardcoded figures), CVD-safe palette, accessible labels & interactive tooltips.
 */
import { ArrowDownRight, ArrowRight, ArrowUpRight, Minus, RefreshCw } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import './director-ui.css';

export const DIR_COLORS = {
  blue: '#1d5fbf',
  indigo: '#4f46e5',
  teal: '#0d9488',
  green: '#12805c',
  amber: '#d97706',
  orange: '#e8590c',
  red: '#b42318',
  slate: '#64748b',
  navy: '#101a33',
} as const;

export function deltaPct(current: number | null | undefined, previous: number | null | undefined): number | null {
  if (current === null || current === undefined || previous === null || previous === undefined) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

export function DataFreshnessBadge({
  tone,
  label,
  title,
}: {
  tone: 'live' | 't1' | 'cache' | 'neutral';
  label: string;
  title?: string;
}) {
  return (
    <span className={`dir-freshness tone-${tone}`} title={title}>
      <span className="dir-freshness-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

export function StatusPill({
  tone,
  children,
}: {
  tone: 'ok' | 'warn' | 'bad' | 'info' | 'neutral';
  children: ReactNode;
}) {
  return <span className={`dir-pill dir-pill-${tone}`}>{children}</span>;
}

export function DirectorPageHeader({
  eyebrow,
  title,
  subtitle,
  freshness,
  onRefresh,
  refreshing,
  actions,
}: {
  eyebrow?: string;
  title: string;
  subtitle: string;
  freshness?: ReactNode;
  onRefresh?: () => void;
  refreshing?: boolean;
  actions?: ReactNode;
}) {
  return (
    <header className="dir-header">
      <div className="dir-header-title-wrap">
        {eyebrow && <div className="dir-eyebrow">{eyebrow}</div>}
        <h1 className="dir-title">{title}</h1>
        <p className="dir-subtitle">{subtitle}</p>
      </div>
      <div className="dir-header-actions">
        {freshness}
        {actions}
        {onRefresh && (
          <button type="button" className="btn btn-secondary btn-small" onClick={onRefresh} disabled={refreshing} aria-label="Refresh dashboard data">
            <RefreshCw size={14} aria-hidden="true" />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        )}
      </div>
    </header>
  );
}

export function KpiMetricCard({
  label,
  value,
  unit,
  delta,
  deltaLabel,
  invertTrend,
  targetPct,
  targetLabel,
  source,
  accent = 'blue',
  to,
  linkLabel = 'Open',
  unavailable,
}: {
  label: string;
  value: string | number | null | undefined;
  unit?: string;
  delta?: number | null;
  deltaLabel?: string;
  invertTrend?: boolean;
  targetPct?: number | null;
  targetLabel?: string;
  source?: string;
  accent?: 'blue' | 'green' | 'amber' | 'red' | 'slate';
  to?: string;
  linkLabel?: string;
  unavailable?: boolean;
}) {
  const isUnavailable = unavailable || value === null || value === undefined || value === 'Unavailable';
  const trendDir = delta === null || delta === undefined ? null : delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  const trendClass =
    trendDir === null
      ? ''
      : trendDir === 'flat'
        ? 'flat'
        : invertTrend
          ? trendDir === 'up'
            ? 'down'
            : 'up'
          : trendDir;

  const content = (
    <>
      <div className="dir-kpi-top">
        <span className="dir-kpi-label">{label}</span>
        {trendDir && delta !== null && delta !== undefined && (
          <span className={`dir-trend-pill ${trendClass}`} title={deltaLabel ?? 'vs previous period'}>
            {trendDir === 'up' ? <ArrowUpRight size={12} aria-hidden="true" /> : trendDir === 'down' ? <ArrowDownRight size={12} aria-hidden="true" /> : <Minus size={12} aria-hidden="true" />}
            {delta > 0 ? `+${delta}%` : `${delta}%`}
          </span>
        )}
      </div>

      <div className={`dir-kpi-value${isUnavailable ? ' is-muted' : ''}`}>
        {isUnavailable ? 'Unavailable' : value}
        {!isUnavailable && unit && <span style={{ fontSize: 13, fontWeight: 600, color: '#64748b', marginLeft: 4 }}>{unit}</span>}
      </div>

      {targetPct !== null && targetPct !== undefined && Number.isFinite(targetPct) && (
        <div className="dir-target-wrap">
          <div className="dir-target-track">
            <div className="dir-target-fill" style={{ width: `${Math.max(0, Math.min(100, targetPct))}%`, background: targetPct >= 90 ? DIR_COLORS.green : targetPct >= 70 ? DIR_COLORS.amber : DIR_COLORS.red }} />
          </div>
          <span style={{ fontSize: 11, color: '#64748b' }}>{targetLabel ?? `${targetPct}% of target`}</span>
        </div>
      )}

      <div className="dir-kpi-meta">
        <span>{source ?? deltaLabel ?? ''}</span>
        {to && (
          <span className="dir-kpi-link-hint" style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            {linkLabel} <ArrowRight size={12} aria-hidden="true" />
          </span>
        )}
      </div>
    </>
  );

  if (to) {
    return (
      <Link to={to} className={`dir-kpi-card clickable accent-${accent}`}>
        {content}
      </Link>
    );
  }
  return <div className={`dir-kpi-card accent-${accent}`}>{content}</div>;
}

export function ChartContainer({
  title,
  subtitle,
  source,
  action,
  loading,
  error,
  onRetry,
  children,
}: {
  title: string;
  subtitle?: string;
  source?: string;
  action?: ReactNode;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  children: ReactNode;
}) {
  return (
    <section className="dir-card">
      <div className="dir-card-head">
        <div>
          <h2 className="dir-card-title">{title}</h2>
          {subtitle && <p className="dir-card-sub">{subtitle}</p>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {source && <span className="dir-source-tag">{source}</span>}
          {action}
        </div>
      </div>
      {loading ? (
        <div className="skeleton" aria-busy="true"><div className="sk sk-block" /></div>
      ) : error ? (
        <div className="dir-state-box error" role="alert">
          <div>{error}</div>
          {onRetry && (
            <button type="button" className="btn btn-secondary btn-small" style={{ marginTop: 10 }} onClick={onRetry}>
              Retry
            </button>
          )}
        </div>
      ) : (
        children
      )}
    </section>
  );
}

export function DirectorStateBanner({
  kind,
  message,
  onRetry,
}: {
  kind: 'loading' | 'empty' | 'error';
  message?: string;
  onRetry?: () => void;
}) {
  if (kind === 'loading') {
    return (
      <div className="dir-card" aria-busy="true" aria-label="Loading dashboard">
        <div className="skeleton">
          <div className="sk sk-title" />
          <div className="sk sk-block" />
        </div>
      </div>
    );
  }
  if (kind === 'error') {
    return (
      <div className="dir-state-box error" role="alert">
        <div>{message ?? 'Unable to load dashboard data.'}</div>
        {onRetry && (
          <button type="button" className="btn btn-secondary btn-small" style={{ marginTop: 10 }} onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    );
  }
  return <div className="dir-state-box">{message ?? 'No records found for the selected period and filters.'}</div>;
}

export function DirectorDataTable({
  headers,
  rows,
  emptyText = 'No records available for the selected filters.',
}: {
  headers: string[];
  rows: ReactNode[][];
  emptyText?: string;
}) {
  if (!rows.length) {
    return <div className="dir-state-box">{emptyText}</div>;
  }
  return (
    <div className="dir-table-wrap">
      <table className="dir-table">
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, idx) => (
            <tr key={idx}>
              {cells.map((c, ci) => (
                <td key={ci}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export type LineSeries = { name: string; color: string; values: number[]; suffix?: string };

/** Interactive SVG line chart with toggleable legends and dynamic hover tooltip. */
export function InteractiveLineChart({
  labels,
  series,
  unit = '',
  emptyText = 'No data points recorded for the selected period.',
  height = 220,
}: {
  labels: string[];
  series: LineSeries[];
  unit?: string;
  emptyText?: string;
  height?: number;
}) {
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visibleSeries = series.filter((s) => !hidden[s.name]);
  const hasData = visibleSeries.some((s) => s.values.some((v) => v > 0));
  const maxVal = Math.max(1, ...visibleSeries.flatMap((s) => s.values));

  const W = 600;
  const H = height;
  const padL = 44;
  const padR = 34;
  const padT = 14;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const xFor = (i: number) => (labels.length <= 1 ? padL + innerW / 2 : padL + (i / (labels.length - 1)) * innerW);
  const yFor = (v: number) => padT + innerH - (v / maxVal) * innerH;

  const toggleSeries = (name: string) => {
    setHidden((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="dir-legend">
        {series.map((s) => (
          <button
            key={s.name}
            type="button"
            className={`dir-legend-btn${hidden[s.name] ? ' is-hidden' : ''}`}
            onClick={() => toggleSeries(s.name)}
            aria-pressed={!hidden[s.name]}
          >
            <span className="dir-legend-swatch" style={{ background: s.color }} aria-hidden="true" />
            <span>{s.name}</span>
          </button>
        ))}
      </div>

      {!hasData ? (
        <div className="dir-state-box">{emptyText}</div>
      ) : (
        <div className="dir-chart-box" onMouseLeave={() => setHoverIdx(null)}>
          {hoverIdx !== null && labels[hoverIdx] !== undefined && (
            <div className="dir-tooltip" role="status">
              <div className="dir-tooltip-title">{labels[hoverIdx]}</div>
              {visibleSeries.map((s) => (
                <div key={s.name} className="dir-tooltip-row">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color, display: 'inline-block' }} />
                    {s.name}
                  </span>
                  <strong>
                    {s.values[hoverIdx] ?? 0}
                    {s.suffix ?? unit}
                  </strong>
                </div>
              ))}
            </div>
          )}
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ minWidth: 280, maxHeight: height + 20, display: 'block' }} role="img" aria-label={`Trend chart (${unit || 'count'})`}>
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const val = Math.round(maxVal * t);
              const y = yFor(val);
              return (
                <g key={t}>
                  <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="#eef2f6" strokeWidth={1} />
                  {(t === 0 || t === 0.5 || t === 1) && (
                    <text x={padL - 8} y={y + 4} textAnchor="end" fontSize="10.5" fill="#64748b">
                      {val}
                      {unit}
                    </text>
                  )}
                </g>
              );
            })}
            {hoverIdx !== null && (
              <line x1={xFor(hoverIdx)} x2={xFor(hoverIdx)} y1={padT} y2={padT + innerH} stroke="#cbd5e1" strokeDasharray="3 3" strokeWidth={1.2} />
            )}
            {visibleSeries.map((s) => {
              const pts = s.values.map((v, i) => `${xFor(i)},${yFor(v)}`).join(' ');
              const areaPts = `${xFor(0)},${padT + innerH} ${pts} ${xFor(s.values.length - 1)},${padT + innerH}`;
              return (
                <g key={s.name}>
                  {s.values.length > 1 && <polygon points={areaPts} fill={s.color} opacity={0.07} />}
                  <polyline fill="none" stroke={s.color} strokeWidth={2.25} strokeLinejoin="round" strokeLinecap="round" points={pts} />
                  {hoverIdx !== null && s.values[hoverIdx] !== undefined && (
                    <circle cx={xFor(hoverIdx)} cy={yFor(s.values[hoverIdx])} r={4.5} fill="#ffffff" stroke={s.color} strokeWidth={2.5} />
                  )}
                </g>
              );
            })}
            {labels.map((lbl, i) => {
              const step = Math.max(1, Math.ceil(labels.length / 6));
              const showLabel = i === 0 || i === labels.length - 1 || i % step === 0;
              const colW = labels.length <= 1 ? innerW : innerW / (labels.length - 1);
              return (
                <g key={`${lbl}-${i}`}>
                  {showLabel && (
                    <text x={xFor(i)} y={H - 8} textAnchor="middle" fontSize="10" fill="#64748b">
                      {lbl.length > 10 ? lbl.slice(5) : lbl}
                    </text>
                  )}
                  <rect
                    x={xFor(i) - colW / 2}
                    y={padT}
                    width={Math.max(12, colW)}
                    height={innerH}
                    fill="transparent"
                    onMouseEnter={() => setHoverIdx(i)}
                    onFocus={() => setHoverIdx(i)}
                    style={{ cursor: 'crosshair' }}
                  />
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}

/** Interactive horizontal bar chart with hover tooltip and optional value suffix. */
export function InteractiveBarChart({
  items,
  unit = '',
  emptyText = 'No breakdown data available.',
}: {
  items: { label: string; value: number; color?: string; secondary?: string }[];
  unit?: string;
  emptyText?: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = Math.max(1, ...items.map((i) => i.value));
  if (!items.length) return <div className="dir-state-box">{emptyText}</div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {items.map((item, idx) => {
        const pct = Math.max(0, Math.min(100, (item.value / maxVal) * 100));
        const active = hoverIdx === idx;
        return (
          <div
            key={`${item.label}-${idx}`}
            onMouseEnter={() => setHoverIdx(idx)}
            onMouseLeave={() => setHoverIdx(null)}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              padding: '4px 6px',
              margin: '0 -6px',
              borderRadius: 8,
              background: active ? '#f8fafc' : 'transparent',
              transition: 'background 0.12s ease',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, fontSize: 12.5 }}>
              <span style={{ color: '#0f172a', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {item.label}
              </span>
              <span style={{ fontWeight: 700, color: '#0f172a', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                {item.value.toLocaleString('en-IN')}
                {unit}
                {item.secondary ? <span style={{ fontWeight: 500, color: '#64748b', marginLeft: 6, fontSize: 11.5 }}>{item.secondary}</span> : null}
              </span>
            </div>
            <div style={{ height: 8, width: '100%', background: '#eef2f6', borderRadius: 999, overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  width: `${pct}%`,
                  minWidth: item.value > 0 ? 4 : 0,
                  background: item.color ?? DIR_COLORS.blue,
                  borderRadius: 999,
                  transition: 'width 0.25s ease',
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
