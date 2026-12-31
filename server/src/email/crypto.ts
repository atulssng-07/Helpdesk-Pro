/**
 * Secrets of email accounts (passwords, OAuth client secrets) at rest: AES-256-GCM.
 * Stored as "v1:<iv>:<tag>:<data>" (base64url). The key comes from EMAIL_ENCRYPTION_KEY,
 * or from SESSION_SECRET when that is empty (HKDF with its own label, so the two never mix).
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

let key: Buffer | null = null;

export function configureEmailKey(material: string) {
  key = material ? Buffer.from(hkdfSync('sha256', Buffer.from(material, 'utf8'), Buffer.from('helpdesk-pro', 'utf8'), Buffer.from('email-account-secrets-v1', 'utf8'), 32)) : null;
}

export function encryptSecret(plain: string): string {
  if (!key) throw new Error('No encryption key: set EMAIL_ENCRYPTION_KEY (or SESSION_SECRET) in .env.');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64url')}:${c.getAuthTag().toString('base64url')}:${data.toString('base64url')}`;
}

/** null when empty; throws when the key changed (the secret must be entered again). */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!key) throw new Error('No encryption key configured.');
  const [v, iv, tag, data] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || data === undefined) throw new Error('Saved secret has an unknown format.');
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch {
    throw new Error('The saved secret cannot be read (the encryption key changed). Enter it again.');
  }
}
