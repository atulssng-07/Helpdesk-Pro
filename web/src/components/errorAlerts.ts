/** Open errors this user may see (High/Critical by the setting), polled once for the bell and the pop-ups. */
import { useEffect, useState } from 'react';
import { api } from '../api';

export type ErrorAlert = { id: number; code: string; title: string; module: string; severity: string; category: string; status: string; occurrences: number; lastAt: string; operation: string; canRetry: boolean };
export type ErrorCaps = { scope: 'admin' | 'director' | 'manager' | 'user'; technical: boolean; manage: boolean; escalate: boolean; retry: boolean; remove: boolean; settings: boolean; seeUsers: boolean };
export type AlertState = { items: ErrorAlert[]; open: number; critical: number; popupMin: string; capabilities: ErrorCaps | null };

let state: AlertState = { items: [], open: 0, critical: 0, popupMin: 'High', capabilities: null };
const subs = new Set<(s: AlertState) => void>();
let timer: number | null = null;
let users = 0;

export function refreshErrorAlerts() {
  return api<AlertState>('GET', '/error-logs/alerts')
    .then((s) => {
      state = s;
      subs.forEach((f) => f(state));
    })
    .catch(() => undefined);
}

export function useErrorAlerts() {
  const [s, setS] = useState(state);
  useEffect(() => {
    subs.add(setS);
    users++;
    if (users === 1) {
      void refreshErrorAlerts();
      timer = window.setInterval(() => void refreshErrorAlerts(), 60_000);
    }
    return () => {
      subs.delete(setS);
      users--;
      if (users === 0 && timer) {
        window.clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return s;
}
