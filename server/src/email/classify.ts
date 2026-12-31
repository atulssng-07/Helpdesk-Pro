/**
 * Turns SMTP / IMAP / TLS / Microsoft sign-in errors into a short code, a plain message, the field to check
 * and a suggested solution. Never returns secrets (the caller's text is sanitized by the Error Log anyway).
 */
export type Classified = { code: string; title: string; message: string; field: string; solution: string; kind: 'Authentication' | 'Connection' | 'Configuration' | 'Server' | 'Permission' };

const has = (s: string, ...xs: (string | RegExp)[]) => xs.some((x) => (typeof x === 'string' ? s.includes(x) : x.test(s)));

export function classify(err: unknown, area: 'SMTP' | 'IMAP' | 'OAuth' | 'Graph' | 'TLS' = 'SMTP'): Classified {
  const e = err as { code?: string; responseCode?: number; response?: string; message?: string; authenticationFailed?: boolean; serverResponseCode?: string; cause?: { code?: string; message?: string } } | null;
  // fetch() wraps network errors: TypeError("fetch failed") with the real one in .cause
  const code = String(e?.code ?? e?.cause?.code ?? '');
  const msg = `${String(e?.message ?? err ?? '')}${e?.cause?.message ? ` (${e.cause.message})` : ''}`;
  const all = `${code} ${msg} ${e?.response ?? ''} ${e?.serverResponseCode ?? ''}`;
  const host = area === 'IMAP' ? 'imapHost' : 'smtpHost';
  const port = area === 'IMAP' ? 'imapPort' : 'smtpPort';
  const sec = area === 'IMAP' ? 'imapSecurity' : 'smtpSecurity';

  // Microsoft sign-in (AADSTS codes)
  if (has(all, 'AADSTS7000215', 'AADSTS7000222', /invalid_client/)) {
    const expired = has(all, 'AADSTS7000222');
    return { code: expired ? 'OAUTH_SECRET_EXPIRED' : 'OAUTH_INVALID_SECRET', title: expired ? 'Client secret expired' : 'Invalid client secret', message: expired ? 'The client secret of the app registration has expired.' : 'Microsoft rejected the client secret.', field: 'clientSecret', kind: 'Authentication', solution: 'In Entra ID → App registrations → Certificates & secrets, create a new client secret and paste its Value (not the Secret ID).' };
  }
  if (has(all, 'AADSTS700016', /unauthorized_client/)) return { code: 'OAUTH_INVALID_CLIENT_ID', title: 'Invalid client ID', message: 'No app with this Client ID exists in the tenant.', field: 'clientId', kind: 'Configuration', solution: 'Copy the Application (client) ID from the app registration overview.' };
  if (has(all, 'AADSTS90002', 'AADSTS900023', /tenant .* not found/i)) return { code: 'OAUTH_INVALID_TENANT', title: 'Tenant not found', message: 'The tenant ID is not valid.', field: 'tenantId', kind: 'Configuration', solution: 'Copy the Directory (tenant) ID from the app registration overview.' };
  if (has(all, 'ErrorAccessDenied', 'AccessDenied', /\(403/)) return { code: 'PERMISSION_DENIED', title: 'Access denied', message: 'Microsoft 365 refused access to the mailbox.', field: area === 'Graph' ? 'email' : 'username', kind: 'Permission', solution: 'Grant the Microsoft Graph application permission (Mail.Send to send, Mail.Read to read) with admin consent, and check that no Application Access Policy blocks this mailbox.' };
  if (has(all, 'ErrorInvalidUser', 'MailboxNotEnabledForRESTAPI', 'ResourceNotFound', /\(404/)) return { code: 'MAILBOX_NOT_FOUND', title: 'Mailbox not found', message: 'The mailbox does not exist in Microsoft 365 or has no licence.', field: 'email', kind: 'Configuration', solution: 'Check the email address and that the mailbox is licensed (a shared mailbox also works).' };

  // Authentication
  if (has(all, 'SmtpClientAuthentication is disabled', '5.7.139')) return { code: 'SMTP_AUTH_DISABLED', title: 'SMTP AUTH disabled', message: 'Microsoft 365 has SMTP AUTH turned off for this mailbox or tenant.', field: 'authMethod', kind: 'Authentication', solution: 'Use “OAuth (Microsoft 365 app)” instead (recommended), or ask the Microsoft 365 admin to enable Authenticated SMTP for this mailbox.' };
  if (code === 'EAUTH' || e?.authenticationFailed || has(all, /\b535\b/, /\b534\b/, 'AUTHENTICATIONFAILED', /authentication failed/i, /invalid credentials/i, /Username and Password not accepted/i, /LOGIN failed/i))
    return { code: `${area}_AUTH_FAILED`, title: `${area} authentication failed`, message: 'The server rejected the username or password.', field: 'password', kind: 'Authentication', solution: has(all, /gmail|google/i) ? 'Gmail / Google Workspace needs an App Password (Google Account → Security → 2-Step Verification → App passwords).' : 'Check the username and password. With 2-step verification, use an app password.' };
  if (has(all, 'Must issue a STARTTLS', /\b530\b.*STARTTLS/i)) return { code: 'TLS_REQUIRED', title: 'Encryption required', message: 'The server needs STARTTLS before sign-in.', field: sec, kind: 'Configuration', solution: 'Set security to STARTTLS (port 587).' };

  // TLS
  if (has(code, 'CERT_HAS_EXPIRED')) return { code: 'SSL_CERT_EXPIRED', title: 'SSL certificate expired', message: 'The server certificate has expired.', field: host, kind: 'Server', solution: 'Ask the mail provider to renew the certificate. Do not switch off certificate validation for production.' };
  if (has(code, 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID') || has(all, /certificate/i))
    return { code: 'SSL_CERT_INVALID', title: 'SSL certificate not trusted', message: 'The server certificate could not be verified.', field: host, kind: 'Server', solution: 'Use the provider’s official hostname (the certificate must match it). For an internal server with its own certificate, “Validate SSL certificate” can be switched off.' };
  if (has(all, 'wrong version number', 'EPROTO', /SSL routines/i, 'ERR_SSL'))
    return { code: 'TLS_MISMATCH', title: 'SSL / TLS mismatch', message: 'The security setting does not match the port.', field: sec, kind: 'Configuration', solution: area === 'IMAP' ? 'Use SSL with port 993.' : 'Use STARTTLS with port 587, or SSL with port 465.' };

  // Connection
  if (has(code, 'ENOTFOUND', 'EAI_AGAIN', 'EDNS') && (area === 'OAuth' || area === 'Graph'))
    return { code: 'NETWORK_ERROR', title: 'Cannot reach Microsoft 365', message: 'The Microsoft sign-in / Graph servers could not be reached (DNS).', field: '', kind: 'Connection', solution: 'Check that the server has internet access to login.microsoftonline.com and graph.microsoft.com (firewall / proxy / DNS).' };
  if (has(code, 'ENOTFOUND', 'EAI_AGAIN', 'EDNS')) return { code: `${area}_SERVER_UNREACHABLE`, title: `${area === 'TLS' ? 'Mail' : area} server not found`, message: 'The server name could not be found (DNS).', field: host, kind: 'Connection', solution: 'Check the spelling of the server name.' };
  if (has(code, 'ECONNREFUSED')) return { code: 'CONNECTION_REFUSED', title: 'Connection refused', message: 'The server refused the connection on this port.', field: port, kind: 'Connection', solution: area === 'IMAP' ? 'IMAP normally uses port 993 (SSL).' : 'SMTP normally uses 587 (STARTTLS) or 465 (SSL). Port 25 is often blocked by hosting providers.' };
  if (has(code, 'ETIMEDOUT', 'ETIMEOUT', 'ECONNRESET', 'ESOCKET', 'UND_ERR_CONNECT_TIMEOUT') || has(all, /timeout|timed out/i, 'TimeoutError'))
    return { code: 'CONNECTION_TIMEOUT', title: 'Connection timeout', message: 'The server did not respond within the timeout.', field: host, kind: 'Connection', solution: 'Verify the hostname and port, and that the network (firewall, cloud host) allows outgoing connections to it.' };
  if (has(all, /\b55[0-4]\b.*(recipient|mailbox unavailable|user unknown)/i, /recipient.*rejected/i)) return { code: 'RECIPIENT_REJECTED', title: 'Recipient rejected', message: 'The server did not accept the recipient address.', field: 'to', kind: 'Server', solution: 'Check the recipient address.' };
  if (has(all, /SendAsDenied|not allowed to send as|sender.*rejected|5\.7\.60/i)) return { code: 'SENDER_REJECTED', title: 'Sender rejected', message: 'This login may not send as the From address.', field: 'email', kind: 'Permission', solution: 'Use the mailbox’s own address, or give the login “Send As” permission on it.' };
  if (has(all, /rate|throttl|\b421\b|\b452\b|ErrorExceededMessageLimit/i)) return { code: 'RATE_LIMITED', title: 'Sending limit reached', message: 'The provider is limiting how much this mailbox can send.', field: '', kind: 'Server', solution: 'Wait and retry later; send less at once.' };
  if (has(all, 'Mailbox doesn', 'NONEXISTENT', /folder.*not found/i, /mailbox.*not.*exist/i)) return { code: 'FOLDER_NOT_FOUND', title: 'Folder not found', message: 'The mailbox folder does not exist.', field: 'imapFolder', kind: 'Configuration', solution: 'Use INBOX, or the exact folder name.' };
  if (/fetch failed|network|socket hang up|EPIPE|EHOSTUNREACH|ENETUNREACH/i.test(all))
    return { code: 'NETWORK_ERROR', title: area === 'OAuth' || area === 'Graph' ? 'Cannot reach Microsoft 365' : `Cannot reach the ${area} server`, message: 'The server could not open a connection.', field: area === 'OAuth' || area === 'Graph' ? '' : host, kind: 'Connection', solution: area === 'OAuth' || area === 'Graph' ? 'Check that the server has internet access to login.microsoftonline.com and graph.microsoft.com (firewall / proxy).' : 'Check the server name, port and that outgoing connections are allowed (firewall / hosting provider).' };
  return { code: (code || `${area}_ERROR`).toUpperCase(), title: `${area} error`, message: msg.slice(0, 300) || 'Unknown error.', field: '', kind: 'Server', solution: 'Check the settings and try again. Open the Error Log for the technical details.' };
}
