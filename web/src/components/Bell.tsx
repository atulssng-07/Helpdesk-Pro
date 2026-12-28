/** Bell in the top bar: unread count, latest notifications, opens the linked page. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, formatDateTime } from '../api';
import { useErrorAlerts } from './errorAlerts';

export type NoticeRow = { id: number; kind: string; title: string; body: string; link: string; readAt: string | null; createdAt: string };

export function Bell() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<NoticeRow[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<'all' | 'notices' | 'errors'>('all');
  const errs = useErrorAlerts();

  const load = useCallback(() => {
    api<{ unread: number; items: NoticeRow[] }>('GET', '/notifications?limit=12')
      .then((r) => {
        setUnread((old) => {
          // Show the new count in the browser tab title too
          document.title = r.unread ? `(${r.unread}) HelpDesk Pro` : 'HelpDesk Pro';
          return r.unread !== old ? r.unread : old;
        });
        setItems(r.items);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
    const t = window.setInterval(load, 30_000);
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    // The service worker tells open windows when a push arrives, and which page to open on tap
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'notification') load();
      if (e.data?.type === 'open' && typeof e.data.link === 'string') navigate(e.data.link);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', onFocus);
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, [load, navigate]);

  useEffect(() => {
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const openItem = async (n: NoticeRow) => {
    setOpen(false);
    if (!n.readAt) await api('POST', '/notifications/read', { ids: [n.id] }).catch(() => undefined);
    load();
    navigate(n.link || '/notifications');
  };
  const readAll = async () => {
    await api('POST', '/notifications/read', { all: true }).catch(() => undefined);
    load();
  };

  return (
    <div className="bell" ref={box}>
      <button type="button" className="bell-btn" aria-label={`Notifications, ${unread} unread`} onClick={() => { setOpen(!open); if (!open) load(); }}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z" />
        </svg>
        {unread > 0 && <span className="bell-count">{unread > 99 ? '99+' : unread}</span>}
        {errs.critical > 0 && (
          <span className="bell-crit" title={`${errs.critical} critical error(s) open`}>
            !
          </span>
        )}
      </button>
      {open && (
        <div className="bell-panel" role="dialog" aria-label="Notifications">
          <div className="bell-head">
            <b>Notifications</b>
            {unread > 0 && (
              <button type="button" className="link-btn small" onClick={readAll}>
                Mark all read
              </button>
            )}
          </div>
          <div className="bell-tabs" role="tablist">
            {(
              [
                ['all', 'All'],
                ['notices', 'Notifications'],
                ['errors', `Errors${errs.open ? ` (${errs.open})` : ''}`],
              ] as const
            ).map(([k, l]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
                {l}
              </button>
            ))}
          </div>
          {tab === 'errors' && (
            <>
              {errs.items.length === 0 && <p className="muted small" style={{ padding: 12 }}>No open errors for you.</p>}
              <ul>
                {errs.items.map((e) => (
                  <li key={`e${e.id}`} className={`unread sev-${e.severity.toLowerCase()}`}>
                    <button type="button" onClick={() => (setOpen(false), navigate(`/system/error-logs?open=${e.id}`))}>
                      <span className="bell-title">
                        <span className={`badge sev sev-${e.severity.toLowerCase()}`}>{e.severity}</span> {e.module}
                      </span>
                      <span className="bell-body">
                        <span className="mono">{e.code}</span> {e.title}
                      </span>
                      <span className="muted small">
                        {formatDateTime(e.lastAt)} · {e.status}
                        {e.occurrences > 1 ? ` · ${e.occurrences}×` : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {tab !== 'errors' && items.filter((n) => tab === 'all' || n.kind !== 'error').length === 0 && <p className="muted small" style={{ padding: 12 }}>Nothing yet.</p>}
          <ul>
            {(tab === 'errors' ? [] : items.filter((n) => tab === 'all' || n.kind !== 'error')).map((n) => (
              <li key={n.id} className={n.readAt ? '' : 'unread'}>
                <button type="button" onClick={() => openItem(n)}>
                  <span className="bell-title">
                    {n.kind === 'error' && <span className="badge sev sev-high">Error</span>} {n.title}
                  </span>
                  <span className="bell-body">{n.body}</span>
                  <span className="muted small">{formatDateTime(n.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="bell-foot">
            {tab === 'errors' ? (
              <Link to="/system/error-logs" onClick={() => setOpen(false)}>
                Open Error Logs
              </Link>
            ) : (
              <Link to="/notifications" onClick={() => setOpen(false)}>
                All notifications &amp; phone setup
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
