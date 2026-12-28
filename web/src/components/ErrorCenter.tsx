/**
 * Error pop-ups for the whole app (mounted once in Shell):
 *  - "Please correct the following information": after a form is refused (422) — lists each field,
 *    scrolls to and focuses the first highlighted field. Entered data stays in the form.
 *  - A request failed on the server / server not reachable: what failed, reference, what to do.
 *  - Open Critical / High errors the user may see (Admin, Director, Manager): one pop-up per error,
 *    shown again only if it gets worse. Closing acknowledges; it never deletes the Error Log.
 *  - JavaScript errors and crashed screens are reported to the Error Log (ErrorBoundary below).
 */
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, ApiError, formatDateTime, reportClientError } from '../api';
import { refreshErrorAlerts, useErrorAlerts, type ErrorAlert } from './errorAlerts';

type Fail = { status: number; message: string; traceId?: string; path?: string; at: Date };
type Fix = { fields: [string, string, string][]; message: string };

const SEEN_KEY = 'hdp-error-popups';
const seen = (): Record<string, number> => {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
};
const markSeen = (key: string) => {
  try {
    const s = seen();
    s[key] = Date.now();
    // keep the last 200
    const keep = Object.entries(s).sort((a, b) => b[1] - a[1]).slice(0, 200);
    localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    /* private mode */
  }
};
const RANK: Record<string, number> = { Low: 1, Medium: 2, High: 3, Critical: 4 };

/** Field label shown on screen (the <label> of the input), else the field key in words. */
function labelOf(key: string): { label: string; el: HTMLElement | null } {
  const el = (document.getElementById(key) ?? document.querySelector(`[name="${CSS.escape(key)}"]`)) as HTMLElement | null;
  const lab = el?.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
  const text = lab?.textContent?.replace(/\*/g, '').trim();
  return { label: text || key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').replace(/^./, (c) => c.toUpperCase()), el };
}

export function ErrorCenter() {
  const navigate = useNavigate();
  const [fail, setFail] = useState<Fail | null>(null);
  const [fix, setFix] = useState<Fix | null>(null);
  const [alert, setAlert] = useState<ErrorAlert | null>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const alerts = useErrorAlerts();
  const lastFail = useRef<{ key: string; at: number } | null>(null);
  const fixTimer = useRef<number | null>(null);

  // JavaScript errors anywhere in the app
  useEffect(() => {
    const onErr = (e: ErrorEvent) => {
      const msg = e.message || String(e.error);
      if (/ResizeObserver loop/.test(msg)) return; // harmless browser notice
      reportClientError({ kind: /dynamically imported module|Loading chunk/i.test(msg) ? 'chunk' : 'exception', message: msg, stack: e.error instanceof Error ? e.error.stack : undefined });
    };
    const onRej = (e: PromiseRejectionEvent) => {
      if (e.reason instanceof ApiError) return; // already handled by the screen / the server log
      const msg = e.reason instanceof Error ? e.reason.message : String(e.reason);
      reportClientError({ kind: /dynamically imported module|Loading chunk/i.test(msg) ? 'chunk' : 'exception', message: msg, stack: e.reason instanceof Error ? e.reason.stack : undefined });
    };
    window.addEventListener('error', onErr);
    window.addEventListener('unhandledrejection', onRej);
    return () => {
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onRej);
    };
  }, []);

  // A request failed on the server
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<Omit<Fail, 'at'>>).detail;
      const key = `${d.status}|${d.message}`;
      if (lastFail.current && lastFail.current.key === key && Date.now() - lastFail.current.at < 30_000) return; // no repeats
      lastFail.current = { key, at: Date.now() };
      setFail({ ...d, at: new Date() });
      void refreshErrorAlerts();
    };
    window.addEventListener('hdp:error', on);
    return () => window.removeEventListener('hdp:error', on);
  }, []);

  // A form was refused: help the user find and correct the fields
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ fields: Record<string, string>; message: string }>).detail;
      window.setTimeout(() => {
        const first = document.querySelector<HTMLElement>('.invalid, [aria-invalid="true"]');
        if (first) {
          first.scrollIntoView({ block: 'center', behavior: 'smooth' });
          first.focus({ preventScroll: true });
        }
        const list = Object.entries(d.fields).map(([k, m]) => [k, labelOf(k).label, m] as [string, string, string]);
        setFix({ fields: list, message: d.message });
        if (fixTimer.current) window.clearTimeout(fixTimer.current);
        fixTimer.current = window.setTimeout(() => setFix(null), 12_000);
      }, 60);
    };
    window.addEventListener('hdp:validation', on);
    return () => window.removeEventListener('hdp:validation', on);
  }, []);

  // Pop-up for the most serious open error not yet shown (at or above the setting)
  useEffect(() => {
    if (alert) return;
    const min = RANK[alerts.popupMin] ?? 3;
    const s = seen();
    const next = alerts.items.find((a) => (RANK[a.severity] ?? 0) >= min && !s[`${a.id}:${a.severity}`]);
    if (next) setAlert(next);
  }, [alerts, alert]);

  const closeAlert = useCallback(
    async (ack = true) => {
      if (!alert) return;
      markSeen(`${alert.id}:${alert.severity}`);
      if (ack) await api('POST', `/error-logs/${alert.id}/acknowledge`).catch(() => undefined);
      setAlert(null);
      setNote('');
      void refreshErrorAlerts();
    },
    [alert],
  );
  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    try {
      setNote(await fn());
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Not done.');
    } finally {
      setBusy('');
    }
  };

  const caps = alerts.capabilities;
  const crit = alert?.severity === 'Critical';
  const integ = alert && (alert.category === 'Integration' || alert.category === 'API');

  return (
    <>
      {fix && (
        <div className="err-toast err-fix" role="alert" aria-live="assertive">
          <div className="err-head">
            <b>Please correct the following information</b>
            <button type="button" className="err-x" aria-label="Close" onClick={() => setFix(null)}>
              ×
            </button>
          </div>
          <ul>
            {fix.fields.slice(0, 6).map(([k, label, m]) => (
              <li key={k}>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    const { el } = labelOf(k);
                    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    el?.focus({ preventScroll: true });
                  }}
                >
                  {label}
                </button>
                : {m}
              </li>
            ))}
          </ul>
          {fix.fields.length > 6 && <p className="small muted">and {fix.fields.length - 6} more, marked in red on the form.</p>}
          <p className="small muted">What you entered is kept. Correct the fields marked in red and save again.</p>
        </div>
      )}

      {fail && (
        <div className="err-toast err-fail" role="alert">
          <div className="err-head">
            <b>{fail.status === 0 ? 'Server not reachable' : fail.status >= 502 ? 'External service not reachable' : 'The action could not be completed'}</b>
            <button type="button" className="err-x" aria-label="Close" onClick={() => setFail(null)}>
              ×
            </button>
          </div>
          <p className="small">{fail.message}</p>
          <dl className="err-kv small">
            <dt>When</dt>
            <dd>{formatDateTime(fail.at.toISOString())}</dd>
            {fail.traceId && (
              <>
                <dt>Reference</dt>
                <dd className="mono">{fail.traceId}</dd>
              </>
            )}
          </dl>
          <p className="small muted">
            {fail.status === 0
              ? 'Check your internet connection. Nothing was saved; try again in a moment.'
              : fail.status >= 502
                ? 'The other system did not answer. Your data in HelpDesk Pro is safe; try again later.'
                : 'The error has been recorded for the administrator. Note the reference if you contact support.'}
          </p>
          {fail.traceId && caps && caps.scope !== 'user' && (
            <Link className="small" to={`/system/error-logs?q=${encodeURIComponent(fail.traceId)}`} onClick={() => setFail(null)}>
              View error details
            </Link>
          )}
        </div>
      )}

      {alert && (
        <div className={crit ? 'err-modal-back' : undefined} onClick={crit ? undefined : undefined}>
          <div className={`err-pop sev-${alert.severity.toLowerCase()} ${crit ? 'err-modal' : 'err-corner'}`} role={crit ? 'alertdialog' : 'alert'} aria-modal={crit || undefined} aria-labelledby="err-pop-title">
            <div className="err-head">
              <b id="err-pop-title">{integ && /ERPNext/i.test(alert.module + alert.title) ? 'ERPNext Synchronization Failed' : crit ? 'Critical Error Detected' : `${alert.severity} Priority Error`}</b>
              <button type="button" className="err-x" aria-label="Close" onClick={() => void closeAlert()}>
                ×
              </button>
            </div>
            <dl className="err-kv small">
              <dt>Error ID</dt>
              <dd className="mono">{alert.code}</dd>
              <dt>Module</dt>
              <dd>{alert.module}</dd>
              <dt>{integ ? 'Operation' : 'Affected operation'}</dt>
              <dd className="mono small">{alert.operation || '—'}</dd>
              <dt>{integ ? 'Last attempt' : 'Date & time'}</dt>
              <dd>
                {formatDateTime(alert.lastAt)}
                {alert.occurrences > 1 && ` · ${alert.occurrences} times`}
              </dd>
            </dl>
            <p className="err-desc">{alert.title}</p>
            <p className="small muted">
              {integ ? 'Check that the external system is online and its API user still has access, then retry.' : 'Open the details to see what failed, assign it and record the resolution.'}
            </p>
            {note && <p className="small err-note">{note}</p>}
            <div className="err-actions">
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  void closeAlert();
                  navigate(`/system/error-logs?open=${alert.id}`);
                }}
              >
                View error details
              </button>
              {caps?.escalate && caps.scope !== 'admin' && (
                <button type="button" className="btn btn-secondary btn-small" disabled={!!busy} onClick={() => void act('esc', async () => (await api('POST', `/error-logs/${alert.id}/escalate`, { reason: 'From the pop-up' }), 'Administrators have been notified.'))}>
                  Assign to Admin
                </button>
              )}
              {caps?.retry && alert.canRetry && (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={!!busy}
                  onClick={() =>
                    void act('retry', async () => {
                      const r = await api<{ ok: boolean; result: string }>('POST', `/error-logs/${alert.id}/retry`);
                      return `${r.ok ? '✓ Retry succeeded' : '✗ Retry failed'}: ${r.result}`;
                    })
                  }
                >
                  {busy === 'retry' ? 'Retrying…' : integ ? 'Retry synchronization' : 'Retry'}
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-small" onClick={() => void closeAlert()}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** A screen that crashes shows a short message (with a reference) instead of a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    reportClientError({ kind: /dynamically imported module|Loading chunk/i.test(error.message) ? 'chunk' : 'render', message: error.message, stack: `${error.stack ?? ''}\n${info.componentStack ?? ''}`, component: /at (\w+)/.exec(info.componentStack ?? '')?.[1] });
  }
  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (!this.state.error) return this.props.children;
    const chunk = /dynamically imported module|Loading chunk/i.test(this.state.error.message);
    return (
      <div className="card err-screen" role="alert">
        <h2>{chunk ? 'A new version of HelpDesk Pro is available' : 'This screen could not be displayed'}</h2>
        <p>{chunk ? 'Reload the page to continue.' : 'The problem has been recorded for the administrator. Your saved data is not affected.'}</p>
        <div className="err-actions">
          <button type="button" className="btn btn-small" onClick={() => window.location.reload()}>
            Reload page
          </button>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => window.history.back()}>
            Go back
          </button>
        </div>
      </div>
    );
  }
}
