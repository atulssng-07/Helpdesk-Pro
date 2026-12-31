/** Types and badge colours shared by the Email Account Manager screens. */
export type Account = {
  id: number; key: string; readOnly: boolean; name: string; email: string; company: string; provider: string; purpose: string; description: string; displayName: string; replyTo: string;
  enabled: boolean; isDefaultOutgoing: boolean; isDefaultIncoming: boolean; authMethod: string; tenantId: string; clientIdMasked: string; hasClientId: boolean; hasClientSecret: boolean; hasPassword: boolean; username: string;
  outgoingEnabled: boolean; smtpHost: string; smtpPort: number; smtpSecurity: string; smtpAuthRequired: boolean; alwaysBcc: string; incomingEnabled: boolean; imapHost: string; imapPort: number; imapSecurity: string; imapFolder: string; validateCert: boolean;
  signatureEnabled: boolean; signatureHtml: string; footerEnabled: boolean; footerHtml: string; timeoutSeconds: number; maxAttachmentMb: number; healthMonitoring: boolean; errorRecipient: string;
  connectionStatus: string; healthStatus: string; healthCheckedAt: string | null; lastTestAt: string | null; lastSentAt: string | null; lastIncomingCheckAt: string | null; lastError: string; lastErrorAt: string | null;
  tokenExpiresAt: string | null; grantedScopes: string; lastAuthAt: string | null; secretProblem: string; sendProblem: string;
};
export const ACC_TONE: Record<string, string> = { Connected: '', Failed: 'badge-red', Warning: 'badge-amber', 'Not tested': 'badge-grey' };
export const HEALTH_TONE: Record<string, string> = { Healthy: '', Warning: 'badge-amber', Critical: 'badge-red', Disconnected: 'badge-red', 'Authentication Required': 'badge-red', 'Not Configured': 'badge-grey', 'Not checked': 'badge-grey' };
export const RESULT_TONE: Record<string, string> = { Successful: '', Failed: 'badge-red', Warning: 'badge-amber', 'Not Applicable': 'badge-grey', 'Not Configured': 'badge-grey' };
