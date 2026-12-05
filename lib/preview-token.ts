// Private preview links and the cookie a good link sets (plan decision 37).
//
// A link carries an expiry and a signature made with the server setting STAGED_PREVIEW_SECRET.
// A good link sets a cookie with its own expiry and signature, lasting at most 12 hours and
// never past the link's expiry. Changing the setting ends every link and every cookie.
//
// Pure: Web Crypto only, no Next.js and no environment, so it runs on both server runtimes and
// in the tests. Signatures are checked with crypto.subtle.verify, which takes the same time
// whatever the bytes.

export const PREVIEW_COOKIE = 'cv_preview';
export const MIN_SECRET_LENGTH = 32;
export const PREVIEW_COOKIE_MAX_MS = 12 * 60 * 60 * 1000;
export const PREVIEW_LINK_MAX_MS = 14 * 24 * 60 * 60 * 1000;
// Room for a server clock a little ahead of the one that made a cookie.
const CLOCK_SKEW_MS = 60 * 1000;

type Purpose = 'link' | 'cookie';

const encoder = new TextEncoder();

// One key per purpose, derived from the setting, so a link signature never passes as a cookie
// and a cookie never passes as a link.
async function purposeKey(secret: string, purpose: Purpose): Promise<CryptoKey> {
  const root = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', root, encoder.encode(`cv-staged-preview-v1|${purpose}`));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Only the one way of writing these bytes is accepted, so a signature has exactly one spelling.
function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  try {
    const bytes = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    return toBase64Url(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

// An expiry is milliseconds since 1970, written as 13 digits.
function parseExpiry(text: string): number | null {
  return /^\d{13}$/.test(text) ? Number(text) : null;
}

function usableSecret(secret: string | null | undefined): secret is string {
  return typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH;
}

async function sign(secret: string, purpose: Purpose, expiry: number): Promise<string> {
  const key = await purposeKey(secret, purpose);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${purpose}|${expiry}`));
  return toBase64Url(new Uint8Array(signature));
}

async function verify(secret: string, purpose: Purpose, expiry: number, signature: string): Promise<boolean> {
  const bytes = fromBase64Url(signature);
  if (!bytes || bytes.length !== 32) return false;
  const key = await purposeKey(secret, purpose);
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(`${purpose}|${expiry}`));
}

// The two query values of a preview link that ends at `expiresAt`.
export async function signPreviewLink(
  secret: string,
  expiresAt: number,
  now: number
): Promise<{ exp: string; sig: string }> {
  if (!usableSecret(secret)) throw new Error('the preview setting is missing or too short');
  if (!Number.isInteger(expiresAt) || expiresAt <= now || expiresAt > now + PREVIEW_LINK_MAX_MS) {
    throw new Error('a preview link ends in the future and within 14 days');
  }
  return { exp: String(expiresAt), sig: await sign(secret, 'link', expiresAt) };
}

// True for a link made with this setting that has not yet expired.
export async function verifyPreviewLink(
  secret: string | null | undefined,
  exp: string | null | undefined,
  sig: string | null | undefined,
  now: number
): Promise<boolean> {
  if (!usableSecret(secret) || typeof exp !== 'string' || typeof sig !== 'string') return false;
  const expiry = parseExpiry(exp);
  if (expiry === null || expiry <= now || expiry > now + PREVIEW_LINK_MAX_MS) return false;
  return verify(secret, 'link', expiry, sig);
}

// The cookie a good link sets: at most 12 hours, and never past the link's own expiry.
export async function previewCookieFor(
  secret: string,
  linkExpiresAt: number,
  now: number
): Promise<{ value: string; expires: Date }> {
  if (!usableSecret(secret)) throw new Error('the preview setting is missing or too short');
  const expiry = Math.min(linkExpiresAt, now + PREVIEW_COOKIE_MAX_MS);
  if (!Number.isInteger(expiry) || expiry <= now) throw new Error('the preview link has expired');
  return { value: `${expiry}.${await sign(secret, 'cookie', expiry)}`, expires: new Date(expiry) };
}

// True for a cookie made with this setting that has not yet expired.
export async function verifyPreviewCookie(
  secret: string | null | undefined,
  value: string | null | undefined,
  now: number
): Promise<boolean> {
  if (!usableSecret(secret) || typeof value !== 'string') return false;
  const dot = value.indexOf('.');
  if (dot < 0) return false;
  const expiry = parseExpiry(value.slice(0, dot));
  if (expiry === null || expiry <= now || expiry > now + PREVIEW_COOKIE_MAX_MS + CLOCK_SKEW_MS) return false;
  return verify(secret, 'cookie', expiry, value.slice(dot + 1));
}
