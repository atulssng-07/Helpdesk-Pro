import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api';
import { fmtDateTime, fmtMinutes, sourceLink, statusBadgeStyle } from './shared';

type HierarchyOverviewItem = {
  id: number;
  escalationNo: string;
  sourceType: 'ticket' | 'service_call';
  ticketId: number | null;
  serviceCallId: number | null;
  status: string;
  reason: string;
  currentLevel: 1 | 2 | 3;
  responsibleRole: string;
  responsibleUserId: number | null;
  workingDayAge: number;
  nextEscalationAt: string | null;
  lastDirectorEvent: string | null;
  lastDirectorCategory: string | null;
  resolutionLevel: 1 | 2 | 3 | null;
  resolvedByUserId: number | null;
  resolutionDurationMinutes: number | null;
};

type HierarchyOverview = {
  pendingByLevel: { L1: number; L2: number; L3: number };
  totalActive: number;
  totalTracked: number;
  items: HierarchyOverviewItem[];
};

const ROLE_LABELS: Record<string, string> = {
  coordinator: 'Service Coordinator',
  manager: 'Service Manager',
  director: 'Director',
};

const CATEGORY_LABELS: Record<string, { label: string; bg: string; color: string }> = {
  director_monitoring: { label: 'Director Monitoring', bg: '#e8f0fb', color: '#1d5fbf' },
  formal_level_3_assignment: { label: 'Formal L3 Assignment', bg: '#fdecea', color: '#b42318' },
};

function levelPill(lvl: 1 | 2 | 3) {
  const palette =
    lvl === 3
      ? { background: '#fdecea', color: '#b42318' }
      : lvl === 2
        ? { background: '#fff4e5', color: '#8a5300' }
        : { background: '#e8f0fb', color: '#1d5fbf' };
  return (
    <span className="badge" style={palette}>
      Level {lvl} · {lvl === 1 ? 'Coordinator' : lvl === 2 ? 'Manager' : 'Director'}
    </span>
  );
}

export function HierarchyV2OverviewSection() {
  const [data, setData] = useState<HierarchyOverview | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    api<HierarchyOverview>('GET', '/escalations/hierarchy-v2/overview')
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (loading || !data) return null;

  return (
    <div className="card" style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ fontSize: 15, margin: 0 }}>Escalation Hierarchy V2 — Working-Day Progression</h2>
          <p className="muted" style={{ fontSize: 12, margin: '2px 0 0' }}>
            Level 1 Service Coordinator → Level 2 Service Manager → Level 3 Director (respects business hours &amp; holidays)
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
          <span className="badge" style={{ background: '#e8f0fb', color: '#1d5fbf' }}>L1 Pending: {data.pendingByLevel.L1}</span>
          <span className="badge" style={{ background: '#fff4e5', color: '#8a5300' }}>L2 Pending: {data.pendingByLevel.L2}</span>
          <span className="badge" style={{ background: '#fdecea', color: '#b42318' }}>L3 Pending: {data.pendingByLevel.L3}</span>
        </div>
      </div>

      {!data.items.length ? (
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          No escalations are currently enrolled in Hierarchy V2 tracking. Automation flags remain disabled by default.
        </p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Escalation</th>
                <th>Source</th>
                <th>Current Level</th>
                <th>Responsible</th>
                <th>Working-Day Age</th>
                <th>Next Escalation</th>
                <th>Director View</th>
                <th>Status</th>
                <th>Resolution</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => {
                const cat = item.lastDirectorCategory ? CATEGORY_LABELS[item.lastDirectorCategory] : null;
                return (
                  <tr key={item.id}>
                    <td><Link to={`/escalations/${item.id}`} className="mono">{item.escalationNo}</Link></td>
                    <td><Link to={sourceLink(item)}>{item.sourceType === 'ticket' ? `WO #${item.ticketId}` : `Call #${item.serviceCallId}`}</Link></td>
                    <td>{levelPill(item.currentLevel)}</td>
                    <td>{ROLE_LABELS[item.responsibleRole] ?? item.responsibleRole}{item.responsibleUserId ? ` (#${item.responsibleUserId})` : ''}</td>
                    <td>Day {item.workingDayAge}</td>
                    <td>{fmtDateTime(item.nextEscalationAt)}</td>
                    <td>
                      {cat ? (
                        <span className="badge" style={{ background: cat.bg, color: cat.color }}>{cat.label}</span>
                      ) : '—'}
                    </td>
                    <td><span className="badge" style={statusBadgeStyle(item.status)}>{item.status}</span></td>
                    <td style={{ fontSize: 12 }}>
                      {item.resolutionLevel ? `L${item.resolutionLevel} (${fmtMinutes(item.resolutionDurationMinutes)})` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

type SingleHierarchyResponse = {
  enabled: boolean;
  hierarchy: {
    version: 2;
    day1Date: string;
    level1At: string;
    level2At: string;
    level3At: string;
    currentLevel: 1 | 2 | 3;
    responsibleRole: string;
    responsibleUserId: number | null;
    workingDayAge: number;
    nextEscalationAt: string | null;
    reminderCount: number;
    resolutionLevel: 1 | 2 | 3 | null;
    resolvedByUserId: number | null;
    resolutionDurationMinutes: number | null;
    lastDirectorEvent: string | null;
    lastDirectorCategory: string | null;
    isTerminal: boolean;
  } | null;
};

export function HierarchyV2DetailCard({ escalationId }: { escalationId: string | number }) {
  const [data, setData] = useState<SingleHierarchyResponse | null>(null);

  useEffect(() => {
    let active = true;
    api<SingleHierarchyResponse>('GET', `/escalations/${escalationId}/hierarchy-v2`)
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData(null);
      });
    return () => {
      active = false;
    };
  }, [escalationId]);

  if (!data?.enabled || !data.hierarchy) return null;
  const h = data.hierarchy;
  const cat = h.lastDirectorCategory ? CATEGORY_LABELS[h.lastDirectorCategory] : null;

  return (
    <div className="card" style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <h2 style={{ fontSize: 15, margin: 0 }}>Hierarchy V2 Status</h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {levelPill(h.currentLevel)}
          {cat && <span className="badge" style={{ background: cat.bg, color: cat.color }}>{cat.label}</span>}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, fontSize: 13 }}>
        <div><div className="muted">Working-Day Age</div><div><strong>Day {h.workingDayAge}</strong> (started {h.day1Date})</div></div>
        <div><div className="muted">Responsible</div><div>{ROLE_LABELS[h.responsibleRole] ?? h.responsibleRole}{h.responsibleUserId ? ` (#${h.responsibleUserId})` : ''}</div></div>
        <div><div className="muted">Next Escalation</div><div>{h.isTerminal ? 'Stopped' : fmtDateTime(h.nextEscalationAt)}</div></div>
        <div><div className="muted">Level 2 Opening</div><div>{fmtDateTime(h.level2At)}</div></div>
        <div><div className="muted">Level 3 Opening</div><div>{fmtDateTime(h.level3At)}</div></div>
        <div><div className="muted">L3 Reminders Sent</div><div>{h.reminderCount}</div></div>
        {h.resolutionLevel && (
          <div><div className="muted">Resolved At Level</div><div>Level {h.resolutionLevel} by User #{h.resolvedByUserId} ({fmtMinutes(h.resolutionDurationMinutes)})</div></div>
        )}
      </div>
    </div>
  );
}
