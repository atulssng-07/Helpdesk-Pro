/**
 * Phase 8A — Single source of truth for the 17 dedicated Director Command Centre dashboards.
 * Grouped into 6 collapsible sections in the main navy sidebar.
 */
import {
  Activity,
  Award,
  BellRing,
  Building2,
  ClipboardList,
  Clock,
  FileSpreadsheet,
  GitBranch,
  HardHat,
  IndianRupee,
  LayoutDashboard,
  MessageSquareHeart,
  PhoneCall,
  ShieldCheck,
  TrendingUp,
  UserCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';

export type DirectorPageSlug =
  | 'overview'
  | 'action-centre'
  | 'executive-alerts'
  | 'financial-overview'
  | 'receivables'
  | 'profitability'
  | 'financial-documents'
  | 'runo-calls'
  | 'conversion-funnel'
  | 'customer-feedback'
  | 'work-orders'
  | 'sla-performance'
  | 'amc-warranty'
  | 'engineer-performance'
  | 'employee-scorecards'
  | 'recognition'
  | 'integration-health';

export type DirectorNavItem = {
  slug: DirectorPageSlug;
  label: string;
  shortLabel: string;
  subtitle: string;
  group: DirectorNavGroupTitle;
  icon: LucideIcon;
};

export type DirectorNavGroupTitle =
  | 'Executive'
  | 'Sales & Revenue'
  | 'Customer & Calls'
  | 'Service Operations'
  | 'People & Performance'
  | 'Platform & Governance';

export const DIRECTOR_DASHBOARDS: DirectorNavItem[] = [
  // 1. Executive (3)
  {
    slug: 'overview',
    label: 'Executive Overview',
    shortLabel: 'Overview',
    subtitle: 'Unified executive snapshot across service, calls, revenue, escalations, and people.',
    group: 'Executive',
    icon: LayoutDashboard,
  },
  {
    slug: 'action-centre',
    label: 'Action Centre',
    shortLabel: 'Actions',
    subtitle: 'Track, assign, transition, and audit executive corrective actions with CSV export.',
    group: 'Executive',
    icon: ClipboardList,
  },
  {
    slug: 'executive-alerts',
    label: 'Executive Alerts',
    shortLabel: 'Alerts',
    subtitle: 'Evidence-based attention alerts across escalations, SLAs, callbacks, receivables, and AMCs.',
    group: 'Executive',
    icon: BellRing,
  },

  // 2. Sales & Revenue (4)
  {
    slug: 'financial-overview',
    label: 'Sales & Profitability',
    shortLabel: 'Sales & Profit',
    subtitle: 'Net billed sales, credit notes, gross margin, target achievement, and collections trend.',
    group: 'Sales & Revenue',
    icon: IndianRupee,
  },
  {
    slug: 'receivables',
    label: 'Receivables & Collections',
    shortLabel: 'Receivables',
    subtitle: 'Outstanding and overdue balances, aging buckets, and payment entry coverage.',
    group: 'Sales & Revenue',
    icon: TrendingUp,
  },
  {
    slug: 'profitability',
    label: 'Segment Profitability',
    shortLabel: 'Profitability',
    subtitle: 'Customer, project, and department revenue vs verified cost and gross margin.',
    group: 'Sales & Revenue',
    icon: Building2,
  },
  {
    slug: 'financial-documents',
    label: 'Financial Documents',
    shortLabel: 'Documents',
    subtitle: 'Drill-down into cached ERPNext quotations, sales orders, invoices, returns, and payments.',
    group: 'Sales & Revenue',
    icon: FileSpreadsheet,
  },

  // 3. Customer & Calls (3)
  {
    slug: 'runo-calls',
    label: 'Call Intelligence (Runo)',
    shortLabel: 'Runo Calls',
    subtitle: 'T-1 historical incoming, outgoing, missed, connected calls, peak hours, and employee activity.',
    group: 'Customer & Calls',
    icon: PhoneCall,
  },
  {
    slug: 'conversion-funnel',
    label: 'Reach & Conversion',
    shortLabel: 'Conversion',
    subtitle: 'Customer reach, verified conversion funnel, service entitlement, and callback queue.',
    group: 'Customer & Calls',
    icon: GitBranch,
  },
  {
    slug: 'customer-feedback',
    label: 'Customer Feedback',
    shortLabel: 'Feedback',
    subtitle: 'CSAT responses, average rating, positive vs low ratings, and service quality signals.',
    group: 'Customer & Calls',
    icon: MessageSquareHeart,
  },

  // 4. Service Operations (3)
  {
    slug: 'work-orders',
    label: 'Work Orders & Backlog',
    shortLabel: 'Work Orders',
    subtitle: 'Ticket throughput, status breakdown, department backlog, and aging buckets.',
    group: 'Service Operations',
    icon: Clock,
  },
  {
    slug: 'sla-performance',
    label: 'SLA & Escalations',
    shortLabel: 'SLA & Escalations',
    subtitle: 'SLA achievement trend alongside Escalation Hierarchy V2 (Day 1 / Day 2 / Day 3).',
    group: 'Service Operations',
    icon: ShieldCheck,
  },
  {
    slug: 'amc-warranty',
    label: 'AMC & Warranty',
    shortLabel: 'AMC & Warranty',
    subtitle: 'Active contracts, 30/60/90-day renewal pipeline, expired, and renewed counts.',
    group: 'Service Operations',
    icon: UserCheck,
  },

  // 5. People & Performance (3)
  {
    slug: 'engineer-performance',
    label: 'Engineer Performance',
    shortLabel: 'Engineers',
    subtitle: 'Workload, utilization, FVR, SLA, repeat complaints, and fair external-blocker exclusions.',
    group: 'People & Performance',
    icon: HardHat,
  },
  {
    slug: 'employee-scorecards',
    label: 'Employee Scorecards',
    shortLabel: 'Scorecards',
    subtitle: 'Role-based KPI templates, department coverage, draft/verified scorecards, and appeals.',
    group: 'People & Performance',
    icon: Users,
  },
  {
    slug: 'recognition',
    label: 'Recognition & Coaching',
    shortLabel: 'Recognition',
    subtitle: 'Consent-gated Employee of the Week awards, TV display wall, and confidential coaching.',
    group: 'People & Performance',
    icon: Award,
  },

  // 6. Platform & Governance (1)
  {
    slug: 'integration-health',
    label: 'Integration Health',
    shortLabel: 'Integrations',
    subtitle: 'Sync job health, open/critical errors, ERPNext readiness, and safety guard status.',
    group: 'Platform & Governance',
    icon: Activity,
  },
];

export const DIRECTOR_NAV_GROUPS: { title: DirectorNavGroupTitle; items: DirectorNavItem[] }[] = [
  'Executive',
  'Sales & Revenue',
  'Customer & Calls',
  'Service Operations',
  'People & Performance',
  'Platform & Governance',
].map((title) => ({
  title: title as DirectorNavGroupTitle,
  items: DIRECTOR_DASHBOARDS.filter((d) => d.group === title),
}));

export function getDirectorDashboard(slug: string | null | undefined): DirectorNavItem {
  return DIRECTOR_DASHBOARDS.find((d) => d.slug === slug) ?? DIRECTOR_DASHBOARDS[0];
}

export function groupForDirectorPage(slug: string | null | undefined): DirectorNavGroupTitle {
  return getDirectorDashboard(slug).group;
}

/**
 * Resolves the dedicated Director navigation experience purely from dynamic RBAC roles
 * (no hardcoded usernames or user IDs). Engineers always keep their field workspace.
 */
export function isDirectorUser(u: { roles?: string[]; engineerId?: number | null } | null | undefined): boolean {
  if (!u || u.engineerId) return false;
  return !!u.roles?.includes('Director');
}

export function directorHref(slug: DirectorPageSlug, extra?: Record<string, string | undefined>) {
  const sp = new URLSearchParams();
  sp.set('view', 'director');
  if (slug !== 'overview') sp.set('page', slug);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v) sp.set(k, v);
    }
  }
  return `/home?${sp.toString()}`;
}
