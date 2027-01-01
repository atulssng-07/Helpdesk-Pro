import type { Config } from '../config.js';

export function runoStatus(settings: Config['runo']) {
  const autoSyncActive = Boolean(settings.enabled && settings.autoSync);
  const state = !settings.enabled ? 'disabled' : !settings.apiKey ? 'unconfigured' : autoSyncActive ? 'scheduled' : 'awaiting_provider_verification';
  // Never claim real-time live sync: REST GET /v1/call/logs serves historical data through yesterday (T-1) only.
  return {
    state,
    configured: !!settings.apiKey,
    connected: false,
    automaticSync: autoSyncActive,
    lastVerifiedAt: null,
  };
}
