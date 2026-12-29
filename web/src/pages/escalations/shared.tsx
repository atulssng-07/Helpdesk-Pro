export type EscalationItem = {
  id: number;
  escalationNo: string;
  sourceType: 'ticket' | 'service_call';
  ticketId: number | null;
  serviceCallId: number | null;
  customerId: number;
  customerName?: string;
  assignedUserId: number | null;
  coordinatorUserId: number | null;
  triggerType: string;
  level: 'L0' | 'L1' | 'L2';
  directManagement: boolean;
  status: 'OPEN' | 'ACKNOWLEDGED' | 'IN_PROGRESS' | 'RESOLVED' | 'CANCELLED';
  reason: string;
  slaDeadlineAt: string | null;
  breachedAt: string;
  acknowledgedAt: string | null;
  acknowledgementNote?: string;
  resolvedAt: string | null;
  resolutionNote?: string;
  cancelledAt?: string | null;
  cancelReason?: string;
  createdAt: string;
  updatedAt: string;
};

export const TRIGGER_LABELS: Record<string, string> = {
  ticket_unassigned: 'Unassigned Work Order',
  ticket_unacknowledged: 'Unacknowledged Assignment',
  first_response_sla_breached: 'First Response SLA Breached',
  resolution_sla_breached: 'Resolution SLA Breached',
  scheduled_visit_missed: 'Missed Site Visit',
  work_order_overdue: 'Work Order Overdue',
  complaint_reopened: 'Complaint Reopened',
  repeated_complaint: 'Repeated Complaint',
  critical_complaint: 'Critical Complaint',
  manual: 'Manual Escalation',
};

export const AUTOMATED_TRIGGERS = [
  'ticket_unassigned',
  'ticket_unacknowledged',
  'first_response_sla_breached',
  'resolution_sla_breached',
  'scheduled_visit_missed',
  'work_order_overdue',
  'complaint_reopened',
  'repeated_complaint',
  'critical_complaint',
] as const;

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export function fmtDurationFrom(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '0m';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function fmtMinutes(mins: number | null | undefined): string {
  if (mins === null || mins === undefined || Number.isNaN(mins)) return '—';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

export function statusBadgeStyle(status: string): { background: string; color: string } {
  switch (status) {
    case 'OPEN':
      return { background: '#fdecea', color: '#b42318' };
    case 'ACKNOWLEDGED':
      return { background: '#fff4e5', color: '#8a5300' };
    case 'IN_PROGRESS':
      return { background: '#e8f0fb', color: '#1d5fbf' };
    case 'RESOLVED':
      return { background: '#e8f6ec', color: '#1e7a3c' };
    case 'CANCELLED':
    default:
      return { background: '#eef1f5', color: '#616e7c' };
  }
}

export function levelBadgeStyle(level: string): { background: string; color: string } {
  if (level === 'L2') return { background: '#fdecea', color: '#b42318' };
  if (level === 'L1') return { background: '#fff4e5', color: '#8a5300' };
  return { background: '#eef1f5', color: '#334e68' };
}

export function sourceLink(item: { sourceType: string; ticketId: number | null; serviceCallId: number | null }): string {
  if (item.sourceType === 'ticket' && item.ticketId) return `/tickets/${item.ticketId}`;
  if (item.sourceType === 'service_call' && item.serviceCallId) return `/calls/${item.serviceCallId}`;
  return '#';
}
