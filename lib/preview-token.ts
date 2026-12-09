// Private preview links and the cookie a good link sets (plan decisions 37 and 40).
//
// A link carries an expiry, who it is for, and a signature made with the server setting
// STAGED_PREVIEW_SECRET over both. It is for everyone staged (the owner, and the colleague who
// reviews with them), or for one leader, named by their leader row id, who sees their own staged
// items and nothing else staged. A good link sets a cookie for the same audience, with its own
// expiry and signature, lasting at most 12 hours and never past the link's expiry. Changing the
// setting ends every link and every cookie.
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

// Who a link or cookie opens the preview for.
export type PreviewAudience = { kind: 'all' } | { kind: 'leader'; leaderId: string };
export const EVERYONE: PreviewAudience = Object.freeze({ kind: 'all' });

type Purpose = 'link' | 'cookie';

const encoder = new TextEncoder();
// A leader row id as the database writes it: a uuid in lower case.
const LEADER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// One key per purpose, derived from the setting, so a link signature never passes as a cookie
// and a cookie never passes as a link. The label changed from v1 when links began to name their
// audience, so nothing signed the old way opens anything.
async function purposeKey(secret: string, purpose: Purpose): Promise<CryptoKey> {
  const root = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', root, encoder.encode(`cv-staged-preview-v2|${purpose}`));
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

// How an audience is written in a cookie and inside every signature: `all`, or the leader's id.
// The two can never be confused, because an id is never the word `all`.
function audienceText(audience: PreviewAudience): string {
  if (audience?.kind === 'all') return 'all';
  if (audience?.kind === 'leader' && typeof audience.leaderId === 'string' && LEADER_ID.test(audience.leaderId)) {
    return audience.leaderId;
  }
  throw new Error('a preview is for everyone staged or for one leader, named by their leader row id');
}

function parseAudience(text: string): PreviewAudience | null {
  if (text === 'all') return EVERYONE;
  return LEADER_ID.test(text) ? { kind: 'leader', leaderId: text } : null;
}

async function sign(secret: string, purpose: Purpose, audience: string, expiry: number): Promise<string> {
  const key = await purposeKey(secret, purpose);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${purpose}|${audience}|${expiry}`));
  return toBase64Url(new Uint8Array(signature));
}

async function verify(secret: string, purpose: Purpose, audience: string, expiry: number, signature: string): Promise<boolean> {
  const bytes = fromBase64Url(signature);
  if (!bytes || bytes.length !== 32) return false;
  const key = await purposeKey(secret, purpose);
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(`${purpose}|${audience}|${expiry}`));
}

// The query values of a preview link that ends at `expiresAt`. A link for one leader also
// carries `who`, their leader row id; a link for everyone staged carries no `who`. The audience
// has no default: a caller that leaves it out gets an error, never a link to everything staged.
export async function signPreviewLink(
  secret: string,
  expiresAt: number,
  now: number,
  audience: PreviewAudience
): Promise<{ exp: string; sig: string; who?: string }> {
  if (!usableSecret(secret)) throw new Error('the preview setting is missing or too short');
  if (!Number.isInteger(expiresAt) || expiresAt <= now || expiresAt > now + PREVIEW_LINK_MAX_MS) {
    throw new Error('a preview link ends in the future and within 14 days');
  }
  const who = audienceText(audience);
  const sig = await sign(secret, 'link', who, expiresAt);
  return who === 'all' ? { exp: String(expiresAt), sig } : { exp: String(expiresAt), sig, who };
}

// Who a link opens the preview for, or null when it does not open it: made with another
// setting, expired, changed, or not written exactly as signPreviewLink writes it.
export async function readPreviewLink(
  secret: string | null | undefined,
  exp: string | null | undefined,
  sig: string | null | undefined,
  who: string | null | undefined,
  now: number
): Promise<PreviewAudience | null> {
  if (!usableSecret(secret) || typeof exp !== 'string' || typeof sig !== 'string') return null;
  const expiry = parseExpiry(exp);
  if (expiry === null || expiry <= now || expiry > now + PREVIEW_LINK_MAX_MS) return null;
  // No `who` means everyone staged; a `who` must be a leader's id, so each link has one spelling.
  const audience: PreviewAudience | null = who === null || who === undefined
    ? EVERYONE
    : typeof who === 'string' && LEADER_ID.test(who) ? { kind: 'leader', leaderId: who } : null;
  if (!audience) return null;
  return (await verify(secret, 'link', audienceText(audience), expiry, sig)) ? audience : null;
}

// True for a link made with this setting that has not yet expired.
export async function verifyPreviewLink(
  secret: string | null | undefined,
  exp: string | null | undefined,
  sig: string | null | undefined,
  now: number,
  who: string | null | undefined = null
): Promise<boolean> {
  return (await readPreviewLink(secret, exp, sig, who, now)) !== null;
}

// The cookie a good link sets, for the link's audience: at most 12 hours, and never past the
// link's own expiry. Its value is `<expiry>.<audience>.<signature>`. The audience has no default,
// as for the link.
export async function previewCookieFor(
  secret: string,
  linkExpiresAt: number,
  now: number,
  audience: PreviewAudience
): Promise<{ value: string; expires: Date }> {
  if (!usableSecret(secret)) throw new Error('the preview setting is missing or too short');
  const expiry = Math.min(linkExpiresAt, now + PREVIEW_COOKIE_MAX_MS);
  if (!Number.isInteger(expiry) || expiry <= now) throw new Error('the preview link has expired');
  const who = audienceText(audience);
  return { value: `${expiry}.${who}.${await sign(secret, 'cookie', who, expiry)}`, expires: new Date(expiry) };
}

// Who a cookie opens the preview for, or null when it does not open it.
export async function readPreviewCookie(
  secret: string | null | undefined,
  value: string | null | undefined,
  now: number
): Promise<PreviewAudience | null> {
  if (!usableSecret(secret) || typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [expiryText, who, signature] = parts;
  const expiry = parseExpiry(expiryText);
  if (expiry === null || expiry <= now || expiry > now + PREVIEW_COOKIE_MAX_MS + CLOCK_SKEW_MS) return null;
  const audience = parseAudience(who);
  if (!audience) return null;
  return (await verify(secret, 'cookie', who, expiry, signature)) ? audience : null;
}

// True for a cookie made with this setting that has not yet expired.
export async function verifyPreviewCookie(
  secret: string | null | undefined,
  value: string | null | undefined,
  now: number
): Promise<boolean> {
  return (await readPreviewCookie(secret, value, now)) !== null;
}
