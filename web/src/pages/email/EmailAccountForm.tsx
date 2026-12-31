/** New / edit email account: guided sections, provider presets, field help, live signature preview,
 *  Connection Testing Centre with result pop-ups, Send Test Email, test and audit history. */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, ApiError, formatDateTime } from '../../api';
import { PageActions } from '../../components/PageNav';
import { useAuth } from '../../App';
import { ACC_TONE, HEALTH_TONE, RESULT_TONE, type Account } from './emailShared';

type Preset = { authMethod: string; smtpHost: string; smtpPort: number; smtpSecurity: string; imapHost: string; imapPort: number; imapSecurity: string; note: string };
type Opts = { providers: string[]; purposes: string[]; authMethods: string[]; security: string[]; presets: Record<string, Preset> };
type TestResult = { test: string; key: string; result: string; startedAt: string; finishedAt: string; ms: number; code: string; message: string; field: string; solution: string; details?: Record<string, unknown> };
type Run = { runId: string; overall: string; results: TestResult[] };
type Hist = { id: number; test: string; result: string; startedAt: string; ms: number; code: string; message: string; byName: string | null };
type Aud = { id: number; action: string; field: string; previous: string; next: string; at: string; byName: string | null };

type Form = {
  name: string; email: string; company: string; provider: string; purpose: string; description: string; displayName: string; replyTo: string; enabled: boolean; isDefaultOutgoing: boolean; isDefaultIncoming: boolean;
  authMethod: string; tenantId: string; clientId: string; clientSecret: string; username: string; password: string;
  outgoingEnabled: boolean; smtpHost: string; smtpPort: string; smtpSecurity: string; smtpAuthRequired: boolean; alwaysBcc: string;
  incomingEnabled: boolean; imapHost: string; imapPort: string; imapSecurity: string; imapFolder: string; validateCert: boolean;
  signatureEnabled: boolean; signatureHtml: string; footerEnabled: boolean; footerHtml: string; timeoutSeconds: string; maxAttachmentMb: string; healthMonitoring: boolean; errorRecipient: string;
};
const BLANK: Form = {
  name: '', email: '', company: '', provider: 'Microsoft 365', purpose: 'Notifications', description: '', displayName: '', replyTo: '', enabled: true, isDefaultOutgoing: false, isDefaultIncoming: false,
  authMethod: 'OAuth (Microsoft 365 app)', tenantId: '', clientId: '', clientSecret: '', username: '', password: '',
  outgoingEnabled: true, smtpHost: 'smtp.office365.com', smtpPort: '587', smtpSecurity: 'STARTTLS', smtpAuthRequired: true, alwaysBcc: '',
  incomingEnabled: false, imapHost: 'outlook.office365.com', imapPort: '993', imapSecurity: 'SSL', imapFolder: 'INBOX', validateCert: true,
  signatureEnabled: false, signatureHtml: '', footerEnabled: false, footerHtml: '', timeoutSeconds: '20', maxAttachmentMb: '20', healthMonitoring: true, errorRecipient: '',
};
const fromAccount = (a: Account): Form => ({
  ...BLANK, ...Object.fromEntries(Object.entries(a).filter(([k]) => k in BLANK)), clientId: '', clientSecret: '', password: '',
  smtpPort: String(a.smtpPort), imapPort: String(a.imapPort), timeoutSeconds: String(a.timeoutSeconds), maxAttachmentMb: String(a.maxAttachmentMb),
} as Form);

const LABEL: Record<string, string> = {
  name: 'Account Name', email: 'Email Address', company: 'Company', provider: 'Service Provider', purpose: 'Account Purpose', authMethod: 'Authentication Method', tenantId: 'Tenant ID', clientId: 'Client ID', clientSecret: 'Client Secret',
  username: 'Username', password: 'Password', smtpHost: 'SMTP Server', smtpPort: 'SMTP Port', smtpSecurity: 'SMTP Security', smtpAuthRequired: 'Authentication Required', imapHost: 'Incoming Server', imapPort: 'Incoming Port',
  imapSecurity: 'Incoming Security', imapFolder: 'Mailbox / Folder', validateCert: 'Validate SSL Certificate', isDefaultOutgoing: 'Default Outgoing', isDefaultIncoming: 'Default Incoming', replyTo: 'Reply-To', alwaysBcc: 'Always BCC', to: 'Recipient', email_: 'Email',
};
const SECRET = ['clientSecret', 'password', 'clientId'];
const MODULE_OF: Record<string, string> = { smtp: 'Outgoing Email (SMTP)', imap: 'Incoming Email (IMAP)', auth: 'Authentication', ssl: 'Security (SSL / TLS)', oauth: 'OAuth (Microsoft 365)', incoming: 'Incoming Email' };
const TEST_BTNS: [string, string][] = [
  ['smtp', 'Test SMTP'], ['imap', 'Test IMAP'], ['auth', 'Test Authentication'], ['ssl', 'Test SSL Certificate'], ['oauth', 'Test OAuth'], ['incoming', 'Test Incoming Email'],
];

function Help({ text }: { text: string }) {
  return (
    <span className="ea-help" tabIndex={0} role="img" aria-label={text} title={text}>
      i
    </span>
  );
}

function Sec({ title, children, open = true, hint }: { title: string; children: ReactNode; open?: boolean; hint?: string }) {
  return (
    <details className="card ea-sec" open={open}>
      <summary>
        <h2 className="section-title">{title}</h2>
        {hint && <span className="muted small">{hint}</span>}
      </summary>
      <div className="ea-sec-body">{children}</div>
    </details>
  );
}

export function EmailAccountForm() {
  const { acc = 'new' } = useParams();
  const isNew = acc === 'new';
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { user: me } = useAuth();
  const [opts, setOpts] = useState<Opts | null>(null);
  const [a, setA] = useState<Account | null>(null);
  const [f, setF] = useState<Form>(BLANK);
  const [dirty, setDirty] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState('');
  const [run, setRun] = useState<Run | null>(null);
  const [pop, setPop] = useState<TestResult | null>(null);
  const [lastTest, setLastTest] = useState('all');
  const [detail, setDetail] = useState<string | null>(null);
  const [mailBox, setMailBox] = useState(false);
  const [hist, setHist] = useState<Hist[]>([]);
  const [aud, setAud] = useState<Aud[]>([]);
  const testRef = useRef<HTMLElement>(null);

  const ro = !!a?.readOnly;
  const oauth = f.authMethod.startsWith('OAuth');
  const preset = opts?.presets[f.provider];

  const loadSide = useCallback(() => {
    if (isNew) return;
    api<Hist[]>('GET', `/email-accounts/${acc}/tests`).then(setHist).catch(() => undefined);
    api<Aud[]>('GET', `/email-accounts/${acc}/audit`).then(setAud).catch(() => undefined);
  }, [acc, isNew]);
  useEffect(() => {
    api<Opts>('GET', '/email-accounts/presets').then(setOpts).catch(() => undefined);
    if (isNew) {
      api<{ companyName: string; appName: string }>('GET', '/public/branding')
        .then((b) => setF((x) => ({ ...x, company: x.company || b.companyName })))
        .catch(() => undefined);
      return;
    }
    api<Account>('GET', `/email-accounts/${acc}`)
      .then((x) => (setA(x), setF(fromAccount(x))))
      .catch((e) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not load.' }));
    loadSide();
  }, [acc, isNew, loadSide]);
  useEffect(() => {
    if (a && params.get('test')) setTimeout(() => testRef.current?.scrollIntoView({ behavior: 'smooth' }), 200);
  }, [a, params]);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => (setF((x) => ({ ...x, [k]: v })), setDirty(true), fields[k] && setFields((x) => ({ ...x, [k]: '' })));
  const pickProvider = (p: string) => {
    const pr = opts?.presets[p];
    if (!pr) return set('provider', p);
    if (!isNew && !window.confirm(`Fill in the standard ${p} settings (servers, ports, authentication)? Saved passwords stay unless you change the method.`)) return set('provider', p);
    setF((x) => ({ ...x, provider: p, authMethod: pr.authMethod, smtpHost: pr.smtpHost, smtpPort: String(pr.smtpPort), smtpSecurity: pr.smtpSecurity, imapHost: pr.imapHost, imapPort: String(pr.imapPort), imapSecurity: pr.imapSecurity }));
    setDirty(true);
  };
  const err = (k: string) => (fields[k] ? <p className="error">{fields[k]}</p> : null);
  const inv = (k: string) => ({ 'aria-invalid': !!fields[k] || undefined, id: `f-${k}` });
  const focusField = (k: string) => {
    const el = document.getElementById(`f-${k}`) as HTMLElement | null;
    el?.closest('details')?.setAttribute('open', '');
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => el?.focus(), 300);
  };

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy('save');
    setMsg(null);
    setFields({});
    const body = { ...f, smtpPort: Number(f.smtpPort), imapPort: Number(f.imapPort), timeoutSeconds: Number(f.timeoutSeconds), maxAttachmentMb: Number(f.maxAttachmentMb) };
    try {
      const r = await api<Account>(isNew ? 'POST' : 'PUT', isNew ? '/email-accounts' : `/email-accounts/${acc}`, body);
      setDirty(false);
      if (isNew) navigate(`/settings/email-accounts/${r.id}?saved=1`, { replace: true });
      else {
        setA(r);
        setF(fromAccount(r));
        setMsg({ ok: true, text: 'Saved. Run the connection tests to confirm the settings.' });
        loadSide();
      }
    } catch (x) {
      if (x instanceof ApiError && Object.keys(x.fields).length) {
        setFields(x.fields);
        const first = Object.keys(x.fields)[0]!;
        setMsg({ ok: false, text: `Please correct ${Object.keys(x.fields).length} field(s): ${Object.keys(x.fields).map((k) => LABEL[k] ?? k).join(', ')}.` });
        focusField(first);
      } else setMsg({ ok: false, text: x instanceof ApiError ? x.message : 'Could not reach the server.' });
    } finally {
      setBusy('');
    }
  };
  useEffect(() => {
    if (params.get('saved')) setMsg({ ok: true, text: 'Account created. Now run the connection tests below.' });
  }, [params]);

  const test = async (key: string) => {
    setBusy(`t-${key}`);
    setLastTest(key);
    setPop(null);
    try {
      const r = await api<Run>('POST', `/email-accounts/${acc}/test`, { test: key });
      setRun(r);
      const failed = r.results.find((x) => x.result === 'Failed');
      if (failed) setPop(failed);
      api<Account>('GET', `/email-accounts/${acc}`).then(setA).catch(() => undefined);
      loadSide();
    } catch (x) {
      setMsg({ ok: false, text: x instanceof ApiError ? x.message : 'Could not reach the server.' });
    } finally {
      setBusy('');
    }
  };
  const toggle = async (what: 'enable' | 'disable') => {
    setBusy(what);
    try {
      const r = await api<Account>('POST', `/email-accounts/${acc}/${what}`);
      setA(r);
      setF(fromAccount(r));
      loadSide();
    } catch (x) {
      setMsg({ ok: false, text: x instanceof ApiError ? Object.values(x.fields)[0] ?? x.message : 'Could not reach the server.' });
    } finally {
      setBusy('');
    }
  };
  const valueOf = (k: string) => {
    if (!k) return '';
    if (SECRET.includes(k)) return '•••••• (hidden)';
    const v = (f as Record<string, unknown>)[k];
    return typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v ?? '');
  };

  if (!opts || (!isNew && !a)) return msg ? <div className="alert alert-error">{msg.text}</div> : <p className="loading">Loading…</p>;

  const chk = (k: keyof Form, label: string, help?: string) => (
    <label className="chk">
      <input type="checkbox" id={`f-${k}`} checked={!!f[k]} disabled={ro} onChange={(e) => set(k, e.target.checked as Form[typeof k])} /> {label} {help && <Help text={help} />}
    </label>
  );
  const txt = (k: keyof Form, label: string, o: { req?: boolean; help?: string; type?: string; placeholder?: string; disabled?: boolean } = {}) => (
    <div className="field">
      <label htmlFor={`f-${k}`}>
        {label} {o.req && <span className="req">*</span>} {o.help && <Help text={o.help} />}
      </label>
      <input type={o.type ?? 'text'} value={String(f[k])} placeholder={o.placeholder} disabled={ro || o.disabled} onChange={(e) => set(k, e.target.value as Form[typeof k])} {...inv(k)} />
      {err(k)}
    </div>
  );
  const sel = (k: keyof Form, label: string, list: readonly string[], o: { req?: boolean; help?: string; onPick?: (v: string) => void } = {}) => (
    <div className="field">
      <label htmlFor={`f-${k}`}>
        {label} {o.req && <span className="req">*</span>} {o.help && <Help text={o.help} />}
      </label>
      <select value={String(f[k])} disabled={ro} onChange={(e) => (o.onPick ? o.onPick(e.target.value) : set(k, e.target.value as Form[typeof k]))} {...inv(k)}>
        {list.map((x) => (
          <option key={x}>{x}</option>
        ))}
      </select>
      {err(k)}
    </div>
  );
  const secret = (k: 'clientSecret' | 'password' | 'clientId', label: string, has: boolean, help: string, req = true) => (
    <div className="field">
      <label htmlFor={`f-${k}`}>
        {label} {req && !has && <span className="req">*</span>} <Help text={help} />
      </label>
      <input type={k === 'clientId' ? 'text' : 'password'} autoComplete="new-password" value={f[k]} disabled={ro} placeholder={has ? (k === 'clientId' ? `${a?.clientIdMasked} — leave empty to keep` : '•••••••• saved — leave empty to keep') : ''} onChange={(e) => set(k, e.target.value)} {...inv(k)} />
      {err(k)}
    </div>
  );
  const preview = `${f.signatureEnabled ? f.signatureHtml : ''}${f.footerEnabled ? `<div class="ea-foot">${f.footerHtml}</div>` : ''}`;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{isNew ? 'New Email Account' : a!.name}</h1>
          {!isNew && (
            <p className="muted">
              {a!.email} · <span className={`badge ${ACC_TONE[a!.connectionStatus] ?? ''}`}>{a!.connectionStatus}</span> <span className={`badge ${HEALTH_TONE[a!.healthStatus] ?? ''}`}>{a!.healthStatus}</span>
              {!a!.enabled && <span className="badge badge-grey"> Disabled</span>}
            </p>
          )}
        </div>
        <PageActions>
          <Link to="/settings/email-accounts" className="link-btn">
            All accounts
          </Link>
          {!isNew && !ro && (
            <button type="button" className="btn btn-small btn-secondary" disabled={!!busy} onClick={() => (a!.enabled ? window.confirm(`Disable ${a!.name}? It stops sending and is no longer a default.`) && void toggle('disable') : void toggle('enable'))}>
              {a!.enabled ? 'Disable' : 'Enable'}
            </button>
          )}
          {!ro && (
            <button type="button" className="btn" disabled={!!busy} onClick={() => void save()}>
              {busy === 'save' ? 'Saving…' : isNew ? 'Create account' : 'Save'}
            </button>
          )}
        </PageActions>
      </div>
      {ro && <div className="alert alert-warn small">This mailbox comes from the server <b>.env</b> file (MS_* / SMTP_*). It is read-only here; you can test it. It is used when no account is the default outgoing account.</div>}
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
      {a?.secretProblem && <div className="alert alert-error small">{a.secretProblem}</div>}

      <div className="ea-layout">
        <form className="ea-main" onSubmit={save} noValidate>
          <Sec title="1. Account information">
            <div className="field-row">
              {txt('name', 'Account Name', { req: true, help: 'A unique name, e.g. IT Helpdesk.' })}
              {txt('email', 'Email Address', { req: true, type: 'email', help: 'The mailbox address mail is sent from.' })}
            </div>
            <div className="field-row">
              {sel('provider', 'Service Provider', opts.providers, { req: true, onPick: pickProvider, help: 'Choosing a provider fills in its standard servers and sign-in method.' })}
              {sel('purpose', 'Account Purpose', opts.purposes, { req: true })}
            </div>
            {preset && <p className="hint ea-note">{preset.note}</p>}
            <div className="field-row">
              {txt('company', 'Company', { req: true })}
              {txt('displayName', 'Sender Display Name', { help: 'Shown as the sender name, e.g. Dreamzcraft IT Helpdesk.' })}
            </div>
            <div className="field-row">
              {txt('replyTo', 'Reply-To Email', { type: 'email', help: 'Replies go here instead of the sending mailbox (optional).' })}
              <div className="field">
                <label htmlFor="f-description">Description</label>
                <input id="f-description" type="text" value={f.description} disabled={ro} onChange={(e) => set('description', e.target.value)} />
              </div>
            </div>
            <div className="ea-checks">
              {chk('enabled', 'Enable account')}
              {chk('isDefaultOutgoing', 'Default outgoing (system mail)', 'Invitations, password resets and alerts are sent from this account.')}
              {chk('isDefaultIncoming', 'Default incoming')}
            </div>
            {err('isDefaultOutgoing')}
            {err('isDefaultIncoming')}
          </Sec>

          <Sec title="2. Authentication">
            {sel('authMethod', 'Authentication Method', opts.authMethods, { req: true, help: 'Microsoft 365: OAuth app (recommended). Gmail / Google Workspace: App Password.' })}
            {oauth ? (
              <>
                <div className="field-row">
                  {txt('tenantId', 'Tenant ID', { req: true, help: 'Entra ID → App registrations → your app → Directory (tenant) ID. Your domain (dreamzcraft.net) also works.', placeholder: ro ? '' : 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' })}
                  {secret('clientId', 'Client ID', !!a?.hasClientId, 'Application (client) ID of the app registration.')}
                </div>
                <div className="field-row">
                  {secret('clientSecret', 'Client Secret', !!a?.hasClientSecret, 'Certificates & secrets → client secret Value (not the Secret ID). Stored encrypted; never shown again.')}
                  <div className="field">
                    <label>Authorization status</label>
                    <p className="ea-ro">
                      {a?.grantedScopes ? <>Permissions: {a.grantedScopes}</> : 'Not checked — run “Test OAuth”.'}
                      {a?.lastAuthAt && <span className="sub"> · last sign-in {formatDateTime(a.lastAuthAt)}</span>}
                      {a?.tokenExpiresAt && <span className="sub"> · token valid until {formatDateTime(a.tokenExpiresAt)} (renewed automatically)</span>}
                    </p>
                  </div>
                </div>
                <p className="hint">Needs Microsoft Graph application permission <b>Mail.Send</b> (and <b>Mail.Read</b> for incoming) with admin consent. No user password is stored.</p>
              </>
            ) : f.authMethod === 'Password / App Password' ? (
              <div className="field-row">
                {txt('username', 'Username', { help: 'Usually the full email address. Empty = the email address.', placeholder: f.email })}
                {secret('password', 'Password / App Password', !!a?.hasPassword, 'Stored encrypted; never shown again. For Gmail use an App Password.')}
              </div>
            ) : (
              <p className="hint">Only for an internal SMTP relay that accepts mail without signing in.</p>
            )}
          </Sec>

          <Sec title="3. Outgoing (SMTP) settings" hint={oauth ? 'sent through Microsoft Graph' : undefined}>
            <div className="ea-checks">{chk('outgoingEnabled', 'Enable outgoing')}</div>
            {f.outgoingEnabled && !oauth && (
              <>
                <div className="field-row">
                  {txt('smtpHost', 'SMTP Server', { req: true, placeholder: 'smtp.example.com' })}
                  <div className="field-row ea-pair">
                    {txt('smtpPort', 'SMTP Port', { req: true, type: 'number', help: '587 = STARTTLS, 465 = SSL.' })}
                    {sel('smtpSecurity', 'Security', opts.security)}
                  </div>
                </div>
                <div className="ea-checks">{chk('smtpAuthRequired', 'Authentication required', 'Only an internal relay may work without it.')}</div>
                {err('smtpAuthRequired')}
              </>
            )}
            {f.outgoingEnabled && oauth && <p className="hint">Mail is sent with Microsoft Graph over HTTPS (no SMTP port needed); a copy stays in the mailbox’s Sent Items.</p>}
            {f.outgoingEnabled && txt('alwaysBcc', 'Always BCC address', { type: 'email', help: 'Every email from this account is also sent (hidden) to this address.' })}
          </Sec>

          <Sec title="4. Incoming (IMAP) settings" open={f.incomingEnabled} hint="connection test and read-only preview">
            <div className="ea-checks">{chk('incomingEnabled', 'Enable incoming')}</div>
            {f.incomingEnabled && !oauth && (
              <div className="field-row">
                {txt('imapHost', 'Incoming Server', { req: true, placeholder: 'imap.example.com' })}
                <div className="field-row ea-pair">
                  {txt('imapPort', 'Port', { req: true, type: 'number', help: '993 = SSL.' })}
                  {sel('imapSecurity', 'Security', opts.security)}
                </div>
              </div>
            )}
            {f.incomingEnabled && txt('imapFolder', 'Mailbox / Folder', { help: 'INBOX, or the exact folder name.' })}
            {f.incomingEnabled && <p className="hint">Incoming mail is only tested and previewed (nothing is marked as read, nothing is deleted). Turning emails into Work Orders needs routing rules — a later step.</p>}
          </Sec>

          <Sec title="5. Signature & footer" open={f.signatureEnabled || f.footerEnabled}>
            <div className="field-row">
              <div className="field">
                <div className="ea-checks">{chk('signatureEnabled', 'Add signature to system mail')}</div>
                <textarea id="f-signatureHtml" rows={4} disabled={ro} value={f.signatureHtml} onChange={(e) => set('signatureHtml', e.target.value)} placeholder="<p>Regards,<br>IT Helpdesk</p>" aria-label="Signature (HTML)" />
              </div>
              <div className="field">
                <div className="ea-checks">{chk('footerEnabled', 'Add footer to all mail')}</div>
                <textarea id="f-footerHtml" rows={4} disabled={ro} value={f.footerHtml} onChange={(e) => set('footerHtml', e.target.value)} placeholder="<p>Dreamzcraft Infomatics Pvt. Ltd. · www.dreamzcraft.com</p>" aria-label="Footer (HTML)" />
              </div>
            </div>
            {(f.signatureEnabled || f.footerEnabled) && (
              <div className="ea-preview">
                <div className="small muted">Preview (after the email text)</div>
                <div className="ea-preview-body">
                  <p>…your message…</p>
                  {/* Sanitized again on the server when saved */}
                  <div dangerouslySetInnerHTML={{ __html: preview.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son\w+=/gi, ' data-x=') }} />
                </div>
              </div>
            )}
          </Sec>

          <Sec title="6. Advanced" open={false}>
            <div className="field-row">
              {txt('timeoutSeconds', 'Connection timeout (seconds)', { type: 'number' })}
              {txt('maxAttachmentMb', 'Maximum attachment size (MB)', { type: 'number' })}
            </div>
            <div className="field-row">
              {txt('errorRecipient', 'Error notification recipient', { type: 'email', help: 'Kept for reference; alerts follow Settings → Error Management.' })}
              <div className="field" />
            </div>
            <div className="ea-checks">
              {chk('validateCert', 'Validate SSL certificate', 'Switch off only for an internal server with its own certificate.')}
              {chk('healthMonitoring', 'Account health monitoring (every 30 min)')}
            </div>
          </Sec>
          {!ro && (
            <div className="form-actions">
              <button type="submit" className="btn" disabled={!!busy}>
                {busy === 'save' ? 'Saving…' : isNew ? 'Create account' : 'Save'}
              </button>
              <Link to="/settings/email-accounts" className="link-btn">
                Cancel
              </Link>
            </div>
          )}
        </form>

        <aside className="ea-side">
          <section className="card ea-tests" ref={testRef}>
            <h2 className="section-title">Connection testing</h2>
            {isNew ? (
              <p className="hint">Create the account first, then test it here.</p>
            ) : (
              <>
                {dirty && <p className="alert alert-warn small">Tests use the saved settings. Save your changes first.</p>}
                <div className="ea-test-btns">
                  {TEST_BTNS.map(([k, l]) => (
                    <button key={k} type="button" className="btn btn-small btn-secondary" disabled={!!busy} onClick={() => void test(k)}>
                      {busy === `t-${k}` ? 'Testing…' : l}
                    </button>
                  ))}
                  <button type="button" className="btn btn-small btn-secondary" disabled={!!busy || (!!a && !a.enabled)} onClick={() => setMailBox(true)}>
                    Send Test Email
                  </button>
                  <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => void test('all')}>
                    {busy === 't-all' ? 'Running…' : 'Run Complete Diagnostics'}
                  </button>
                </div>
                {run && (
                  <div className="ea-run">
                    <div className="ea-overall">
                      Overall: <span className={`badge ${RESULT_TONE[run.overall] ?? ''}`}>{run.overall}</span>
                    </div>
                    <ul className="ea-results">
                      {run.results.map((r) => (
                        <li key={r.key} className={`res-${r.result.replace(/\s+/g, '-').toLowerCase()}`}>
                          <div className="ea-res-head">
                            <b>{r.test}</b>
                            <span className={`badge ${RESULT_TONE[r.result] ?? ''}`}>{r.result}</span>
                          </div>
                          <div className="sub">
                            {r.ms} ms{r.code ? ` · ${r.code}` : ''}
                          </div>
                          <div className="small">{r.message}</div>
                          {r.solution && r.result !== 'Successful' && <div className="sub">→ {r.solution}</div>}
                          {Array.isArray(r.details?.latest) && (r.details!.latest as { subject: string }[]).length > 0 && (
                            <ul className="ea-latest">
                              {(r.details!.latest as { subject: string; from: string; date: string }[]).map((m, n) => (
                                <li key={n}>
                                  {m.subject || '(no subject)'} <span className="sub">— {m.from}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                          {r.result === 'Failed' && (
                            <button type="button" className="link-btn small" onClick={() => setPop(r)}>
                              Details
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </section>
          {!isNew && (
            <section className="card">
              <h2 className="section-title">Test history</h2>
              {hist.length === 0 && <p className="hint">No tests yet.</p>}
              <ul className="ea-hist">
                {hist.slice(0, 12).map((h) => (
                  <li key={h.id}>
                    <span className={`badge ${RESULT_TONE[h.result] ?? ''}`}>{h.result}</span> <b>{h.test}</b>
                    <div className="sub">
                      {formatDateTime(h.startedAt)} · {h.ms} ms{h.byName ? ` · ${h.byName}` : ' · health check'}
                    </div>
                    {h.result === 'Failed' && <div className="sub text-warn">{h.message}</div>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!isNew && aud.length > 0 && (
            <section className="card">
              <h2 className="section-title">Changes</h2>
              <ul className="ea-hist">
                {aud.slice(0, 10).map((x) => (
                  <li key={x.id}>
                    <b>{x.action}</b>
                    {x.field && ` · ${x.field}`}
                    {(x.previous || x.next) && (
                      <div className="sub">
                        {x.previous || '—'} → {x.next || '—'}
                      </div>
                    )}
                    <div className="sub">
                      {formatDateTime(x.at)}
                      {x.byName ? ` · ${x.byName}` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>

      {pop && (
        <div className="qa-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setPop(null)}>
          <div className="qa-box card ea-pop" role="alertdialog" aria-modal="true" aria-labelledby="ea-pop-title">
            <h3 id="ea-pop-title">{pop.message.split(':')[0]}</h3>
            <dl className="ua-dl">
              <dt>Module</dt>
              <dd>{MODULE_OF[pop.key] ?? pop.test}</dd>
              <dt>Test</dt>
              <dd>{pop.test}</dd>
              {pop.field && (
                <>
                  <dt>Field</dt>
                  <dd>{LABEL[pop.field] ?? pop.field}</dd>
                  <dt>Value</dt>
                  <dd className="mono">{valueOf(pop.field) || '—'}</dd>
                </>
              )}
              <dt>Error</dt>
              <dd>{pop.code || '—'}</dd>
              <dt>Reason</dt>
              <dd>{pop.message.split(':').slice(1).join(':').trim() || pop.message}</dd>
              <dt>Suggested action</dt>
              <dd>{pop.solution || '—'}</dd>
            </dl>
            {detail === pop.key && (
              <pre className="ea-tech">
                {JSON.stringify({ started: pop.startedAt, finished: pop.finishedAt, responseMs: pop.ms, ...(pop.details ?? {}) }, null, 2)}
              </pre>
            )}
            <div className="form-actions">
              <button type="button" className="link-btn" onClick={() => setDetail(detail === pop.key ? null : pop.key)}>
                {detail === pop.key ? 'Hide details' : 'View details'}
              </button>
              <button type="button" className="btn btn-small btn-secondary" onClick={() => void test(lastTest)}>
                Retry test
              </button>
              {pop.field && !ro && (
                <button type="button" className="btn btn-small btn-secondary" onClick={() => (setPop(null), focusField(pop.field))}>
                  Edit configuration
                </button>
              )}
              <Link className="btn btn-small btn-secondary" to={pop.details?.errorCode ? `/system/error-logs?q=${encodeURIComponent(String(pop.details.errorCode))}` : '/system/error-logs?module=Email'}>
                Open Error Log
              </Link>
              <button type="button" className="btn btn-small" onClick={() => setPop(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {mailBox && a && <TestMail acc={acc} account={a} myEmail={me?.email ?? ''} onClose={() => (setMailBox(false), loadSide())} />}
    </>
  );
}

function TestMail({ acc, account, myEmail, onClose }: { acc: string; account: Account; myEmail: string; onClose: () => void }) {
  const [to, setTo] = useState(myEmail);
  const [subject, setSubject] = useState('HelpDesk Pro test email');
  const [message, setMessage] = useState('This is a test email from the HelpDesk Pro Email Account Manager.');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ ok: boolean; delivery: string; message: string; logId: number | null; errorCode?: string } | null>(null);
  const [error, setError] = useState('');
  const send = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      setRes(await api('POST', `/email-accounts/${acc}/test-email`, { to, subject, message }));
    } catch (x) {
      setError(x instanceof ApiError ? Object.values(x.fields)[0] ?? x.message : 'Could not reach the server.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="qa-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="qa-box card" role="dialog" aria-modal="true" aria-label="Send test email" onSubmit={send} noValidate>
        <h3>Send test email</h3>
        {res ? (
          <>
            <div className={`alert ${res.ok ? 'alert-success' : 'alert-error'}`}>
              <b>{res.ok ? res.delivery : 'Not sent'}</b> — {res.message}
            </div>
            <div className="form-actions">
              {res.errorCode && <Link to={`/system/error-logs?q=${encodeURIComponent(res.errorCode)}`}>Open Error Log</Link>}
              <Link to="/settings/email-accounts?tab=queue">Email Queue</Link>
              <button type="button" className="btn btn-small" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="field">
              <label>From email account</label>
              <p className="ea-ro">
                {account.name} — {account.displayName ? `${account.displayName} <${account.email}>` : account.email}
              </p>
            </div>
            <div className="field">
              <label htmlFor="tm-to">
                Recipient email <span className="req">*</span>
              </label>
              <input id="tm-to" type="email" value={to} onChange={(e) => setTo(e.target.value)} autoFocus />
            </div>
            <div className="field">
              <label htmlFor="tm-subj">Subject</label>
              <input id="tm-subj" type="text" value={subject} onChange={(e) => setSubject(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="tm-msg">Test message</label>
              <textarea id="tm-msg" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
            </div>
            {error && <p className="error">{error}</p>}
            <div className="form-actions">
              <button type="button" className="link-btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-small" disabled={busy}>
                {busy ? 'Sending…' : 'Send test email'}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
