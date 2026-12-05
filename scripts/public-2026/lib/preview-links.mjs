// Signs 72-hour preview links for private videos on the video host (Mux), the same way the
// portal does. A link is the address of the video plus a short signed token. The host checks
// the token against our public signing key, so only someone holding the private key can make a
// link that works, and a link stops working when its time is up.
//
// A token is three base64url parts (no padding) joined by dots:
//
//   header     {"alg":"RS256","typ":"JWT","kid":"<key id>"}
//   payload    {"sub":"<playback id>","aud":"v","exp":<seconds since 1970>,"kid":"<key id>"}
//   signature  RSASSA-PKCS1-v1_5 with SHA-256 over "<header>.<payload>"
//
// "aud" says what the token is for: v for the video stream, t for its thumbnail.
//
// The private key arrives as text from a local env file, in one of two forms: the PEM with each
// line break written as a backslash and an n, or the PEM encoded as base64. Neither the key nor
// a token is ever put in an error message. An error names the field or the rule instead.
//
// The time is passed in as `now`. Nothing here reads the clock, the environment or the network.
import crypto from 'node:crypto';

export const PREVIEW_TTL_SECONDS = 72 * 60 * 60;

const MIN_TTL_SECONDS = 60;
const ID = /^[A-Za-z0-9]{1,128}$/;
const AUDIENCES = ['v', 't'];

function refuse(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const keyProblem = why => refuse('CV_PREVIEW_KEY', `preview link: the signing key ${why}`);
const refusal = why => refuse('CV_PREVIEW_REFUSED', `preview link: ${why}`);

// A signing key must be an RSA private key, because the signature is RS256.
function requireRsaPrivateKey(key) {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'rsa') throw keyProblem('is not an RSA private key');
  return key;
}

// Turns the key text from the env file into a private key object. Throws CV_PREVIEW_KEY, without
// any of the key text, when the text cannot be used.
export function decodeSigningKey(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw keyProblem('is empty or not text');
  // A PEM always starts with "-----BEGIN", which base64 text can never hold.
  const pem = raw.includes('-----BEGIN') ? raw.replaceAll('\\n', '\n') : Buffer.from(raw, 'base64').toString('utf8');
  let key;
  try {
    key = crypto.createPrivateKey(pem);
  } catch {
    throw keyProblem('is not an unencrypted private key in PEM form');
  }
  return requireRsaPrivateKey(key);
}

function toKeyObject(privateKey) {
  if (typeof privateKey === 'string') return decodeSigningKey(privateKey);
  if (privateKey instanceof crypto.KeyObject) return requireRsaPrivateKey(privateKey);
  throw keyProblem('is not text or a key object');
}

function requireId(value, field) {
  if (typeof value !== 'string' || !ID.test(value)) throw refusal(`${field} must be 1 to 128 letters and digits`);
}

// The moment the token stops working, in whole seconds since 1970. `now` is a Date or epoch
// milliseconds, and is required: there is no fallback to the clock.
function expiry(now, ttlSeconds) {
  const millis = now instanceof Date ? now.getTime() : now;
  if (typeof millis !== 'number' || !Number.isFinite(millis) || millis < 0) {
    throw refusal('now must be a Date or epoch milliseconds');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < MIN_TTL_SECONDS || ttlSeconds > PREVIEW_TTL_SECONDS) {
    throw refusal(`ttlSeconds must be a whole number from ${MIN_TTL_SECONDS} to ${PREVIEW_TTL_SECONDS}`);
  }
  const exp = Math.floor(millis / 1000) + ttlSeconds;
  if (!Number.isSafeInteger(exp)) throw refusal('now is too large');
  return exp;
}

const encode = part => Buffer.from(JSON.stringify(part), 'utf8').toString('base64url');

// One signed token. `audience` is 'v' (video) or 't' (thumbnail). `privateKey` is a key object
// or the raw key text from the env file.
export function signPlaybackToken({ playbackId, keyId, privateKey, audience, now, ttlSeconds = PREVIEW_TTL_SECONDS } = {}) {
  requireId(playbackId, 'playbackId');
  requireId(keyId, 'keyId');
  if (!AUDIENCES.includes(audience)) throw refusal('audience must be v (video) or t (thumbnail)');
  const exp = expiry(now, ttlSeconds);
  const key = toKeyObject(privateKey);
  const signingInput = `${encode({ alg: 'RS256', typ: 'JWT', kid: keyId })}.${encode({ sub: playbackId, aud: audience, exp, kid: keyId })}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), key).toString('base64url');
  return `${signingInput}.${signature}`;
}

// The two addresses a reviewer needs for one video, and when they stop working. Nothing else.
export function previewLinks({ playbackId, keyId, privateKey, now, ttlSeconds = PREVIEW_TTL_SECONDS } = {}) {
  const key = toKeyObject(privateKey);
  const sign = audience => signPlaybackToken({ playbackId, keyId, privateKey: key, audience, now, ttlSeconds });
  const videoToken = sign('v');
  const thumbnailToken = sign('t');
  return {
    stream: `https://stream.mux.com/${playbackId}.m3u8?token=${videoToken}`,
    thumbnail: `https://image.mux.com/${playbackId}/thumbnail.jpg?token=${thumbnailToken}`,
    expires_at: new Date(expiry(now, ttlSeconds) * 1000).toISOString(),
  };
}
