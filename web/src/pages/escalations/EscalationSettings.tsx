import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../../api';
import { useCan } from '../../App';
import { AUTOMATED_TRIGGERS, fmtDateTime, TRIGGER_LABELS } from './shared';

type Rule = {
  id: number;
  name: string;
  description: string;
  isActive: boolean;
  sourceType: 'ticket' | 'service_call';
  triggerType: string;
  targetLevel: 'L1' | 'L2';
  directToManagement: boolean;
  priority: string | null;
  thresholdMinutes: number;
  useBusinessHours: boolean;
  includeSaturday: boolean;
  reminderIntervalMinutes: number;
  maxReminders: number;
  recipientMode: string;
  recipientUserId: number | null;
  recipientRoleId: number | null;
  channels: string[];
  includeExistingOpen: boolean;
  updatedAt: string;
};

type AuditRow = { id: number; action: string; actorName: string | null; remarks: string; createdAt: string };

export function EscalationSettings() {
  const canRead = useCan('Escalation Rule', 'read');
  const canCreate = useCan('Escalation Rule', 'create');
  const [rules, setRules] = useState<Rule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [auditRows, setAuditRows] = useState<AuditRow[] | null>(null);
  const [previewResult, setPreviewResult] = useState<{ dryRun: boolean; matchedCount: number; evaluatedCount: number; skipped?: boolean; skipReason?: string } | null>(null);
  const [form, setForm] = useState({
    name: '',
    description: '',
    sourceType: 'ticket',
    triggerType: 'resolution_sla_breached',
    targetLevel: 'L2',
    directToManagement: true,
    priority: 'P1',
    thresholdMinutes: 0,
    useBusinessHours: true,
    includeSaturday: false,
    reminderIntervalMinutes: 30,
    maxReminders: 0,
    recipientMode: 'user',
    recipientUserId: '',
    recipientRoleId: '',
    inApp: true,
    email: false,
    includeExistingOpen: false,
    remarks: '',
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setRules(await api<Rule[]>('GET', '/escalation-rules'));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load escalation rules.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canRead) void load();
    else setLoading(false);
  }, [canRead, load]);

  const submitRule = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setMsg('');
    try {
      const channels = [...(form.inApp ? ['in_app'] : []), ...(form.email ? ['email'] : [])];
      await api('POST', '/escalation-rules', {
        name: form.name,
        description: form.description,
        isActive: false,
        sourceType: form.sourceType,
        triggerType: form.triggerType,
        targetLevel: form.targetLevel,
        directToManagement: form.targetLevel === 'L2' ? form.directToManagement : false,
        priority: form.priority || null,
        thresholdMinutes: Number(form.thresholdMinutes),
        useBusinessHours: form.useBusinessHours,
        includeSaturday: form.includeSaturday,
        reminderIntervalMinutes: Number(form.reminderIntervalMinutes),
        maxReminders: Number(form.maxReminders),
        recipientMode: form.recipientMode,
        recipientUserId: form.recipientMode === 'user' ? Number(form.recipientUserId) : null,
        recipientRoleId: form.recipientMode === 'role' ? Number(form.recipientRoleId) : null,
        channels,
        includeExistingOpen: form.includeExistingOpen,
        remarks: form.remarks,
      });
      setShowForm(false);
      setMsg('Draft escalation rule saved (inactive by default).');
      void load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save rule.');
    }
  };

  const runPreview = async () => {
    setError('');
    try {
      const r = await api<{ dryRun: boolean; matchedCount: number; evaluatedCount: number; skipped?: boolean; skipReason?: string }>('POST', '/escalations/evaluate/preview', {});
      setPreviewResult(r);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Preview denied or failed.');
    }
  };

  if (!canRead) return <div className="alert alert-error" role="alert">Not permitted to view Escalation Matrix Settings.</div>;

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Escalation Matrix Settings</h1>
          <p className="muted">Configure draft escalation rules. All rules remain inactive until activation approval is enabled.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-small" onClick={() => void runPreview()}>Dry-Run Preview</button>
          {canCreate && (
            <button type="button" className="btn btn-small btn-primary" onClick={() => setShowForm((s) => !s)}>
              <Plus size={14} aria-hidden="true" /> New Draft Rule
            </button>
          )}
          <button type="button" className="btn btn-small" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        </div>
      </div>

      {msg && <div className="alert alert-success" role="status">{msg}</div>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {previewResult && (
        <div className="alert alert-info" role="status">
          Read-only dry-run preview: {previewResult.skipped ? previewResult.skipReason : `${previewResult.evaluatedCount} records evaluated, ${previewResult.matchedCount} matched (0 written).`}
        </div>
      )}

      {showForm && (
        <form className="card" onSubmit={submitRule} style={{ padding: 16, marginBottom: 16 }}>
          <h2 style={{ fontSize: 15, marginTop: 0 }}>New Escalation Rule (Inactive Draft)</h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            <label style={{ fontSize: 12 }}>
              Rule Name
              <input required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
            </label>
            <label style={{ fontSize: 12 }}>
              Source Type
              <select value={form.sourceType} onChange={(e) => setForm((f) => ({ ...f, sourceType: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                <option value="ticket">Work Order (Ticket)</option>
                <option value="service_call">Service Call</option>
              </select>
            </label>
            <label style={{ fontSize: 12 }}>
              Trigger
              <select value={form.triggerType} onChange={(e) => setForm((f) => ({ ...f, triggerType: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                {AUTOMATED_TRIGGERS.map((t) => <option key={t} value={t}>{TRIGGER_LABELS[t]}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12 }}>
              Priority {form.triggerType === 'critical_complaint' ? '(required)' : '(optional)'}
              <select value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                {form.triggerType !== 'critical_complaint' && <option value="">Any</option>}
                <option value="P1">P1</option>
                <option value="P2">P2</option>
                <option value="P3">P3</option>
                <option value="P4">P4</option>
              </select>
            </label>
            <label style={{ fontSize: 12 }}>
              Target Level
              <select value={form.targetLevel} onChange={(e) => setForm((f) => ({ ...f, targetLevel: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                <option value="L2">L2 — Director / Management</option>
                <option value="L1">L1 — Service Coordinator</option>
              </select>
            </label>
            <label style={{ fontSize: 12 }}>
              Threshold (minutes)
              <input type="number" min={0} value={form.thresholdMinutes} onChange={(e) => setForm((f) => ({ ...f, thresholdMinutes: Number(e.target.value) }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
            </label>
            <label style={{ fontSize: 12 }}>
              Recipient Mode
              <select value={form.recipientMode} onChange={(e) => setForm((f) => ({ ...f, recipientMode: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }}>
                <option value="user">Explicit User</option>
                <option value="role">Explicit Role</option>
                <option value="sla_policy_l1">SLA Policy L1</option>
                <option value="sla_policy_l2">SLA Policy L2</option>
                <option value="coordinator">Service Call Coordinator</option>
              </select>
            </label>
            {form.recipientMode === 'user' && (
              <label style={{ fontSize: 12 }}>
                Recipient User ID
                <input required type="number" min={1} value={form.recipientUserId} onChange={(e) => setForm((f) => ({ ...f, recipientUserId: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
              </label>
            )}
            {form.recipientMode === 'role' && (
              <label style={{ fontSize: 12 }}>
                Recipient Role ID
                <input required type="number" min={1} value={form.recipientRoleId} onChange={(e) => setForm((f) => ({ ...f, recipientRoleId: e.target.value }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
              </label>
            )}
            <label style={{ fontSize: 12 }}>
              Reminder Interval (min)
              <input type="number" min={0} value={form.reminderIntervalMinutes} onChange={(e) => setForm((f) => ({ ...f, reminderIntervalMinutes: Number(e.target.value) }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
            </label>
            <label style={{ fontSize: 12 }}>
              Max Reminders
              <input type="number" min={0} max={50} value={form.maxReminders} onChange={(e) => setForm((f) => ({ ...f, maxReminders: Number(e.target.value) }))} style={{ display: 'block', width: '100%', marginTop: 4 }} />
            </label>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 12, fontSize: 13 }}>
            <label><input type="checkbox" checked={form.inApp} onChange={(e) => setForm((f) => ({ ...f, inApp: e.target.checked }))} /> In-app</label>
            <label><input type="checkbox" checked={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.checked }))} /> Email</label>
            <label><input type="checkbox" checked={form.useBusinessHours} onChange={(e) => setForm((f) => ({ ...f, useBusinessHours: e.target.checked }))} /> Business hours</label>
            <label><input type="checkbox" checked={form.directToManagement} onChange={(e) => setForm((f) => ({ ...f, directToManagement: e.target.checked }))} /> Direct L2</label>
            <label><input type="checkbox" checked={form.includeExistingOpen} onChange={(e) => setForm((f) => ({ ...f, includeExistingOpen: e.target.checked }))} /> Include existing open records</label>
          </div>
          <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
            <button type="submit" className="btn btn-small btn-primary">Save Draft Rule</button>
            <button type="button" className="btn btn-small" onClick={() => setShowForm(false)}>Cancel</button>
          </div>
        </form>
      )}

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        {!rules.length ? (
          <div style={{ padding: 20 }} className="muted">No escalation rules configured yet.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Status</th>
                <th>Source / Trigger</th>
                <th>Level</th>
                <th>Threshold</th>
                <th>Channels</th>
                <th>Updated</th>
                <th>Audit</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id}>
                  <td><strong>{r.name}</strong>{r.priority ? ` (${r.priority})` : ''}</td>
                  <td><span className="badge">{r.isActive ? 'Active' : 'Inactive (locked)'}</span></td>
                  <td>{r.sourceType} · {TRIGGER_LABELS[r.triggerType] ?? r.triggerType}</td>
                  <td>{r.targetLevel}{r.directToManagement ? ' Direct' : ''}</td>
                  <td>{r.thresholdMinutes}m {r.useBusinessHours ? '(BH)' : '(24×7)'}</td>
                  <td>{r.channels.join(', ')}</td>
                  <td>{fmtDateTime(r.updatedAt)}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => void api<AuditRow[]>('GET', `/escalation-rules/${r.id}/audit`).then(setAuditRows).catch(() => undefined)}
                    >
                      History
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {auditRows && (
        <div className="card" style={{ padding: 16, marginTop: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ fontSize: 15, margin: 0 }}>Rule Audit History</h2>
            <button type="button" className="btn btn-small" onClick={() => setAuditRows(null)}>Close</button>
          </div>
          <ul style={{ marginTop: 10, paddingLeft: 18, fontSize: 13 }}>
            {auditRows.map((a) => (
              <li key={a.id}>
                <strong>{a.action}</strong> by {a.actorName || 'System'} at {fmtDateTime(a.createdAt)} {a.remarks ? `— ${a.remarks}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
