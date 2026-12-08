// One fingerprint for everything the public can see of a clip, together with the private
// version it was cut from. This is the JavaScript twin of the database function
// cincy_voices_public_clip_fingerprint in supabase/migrations/20261204190000_public_2026_clips.sql.
// A quote has its own, the twin of cincy_voices_public_quote_fingerprint: the words the public
// sees, the clip version they come from, and the event year.
//
// The same value is used three times and must be the same each time:
//   - the review packet records it as what the owner saw and approved,
//   - the publisher writes it to the ledger row,
//   - the database works it out again from the public row being inserted and refuses a row
//     that does not match the ledger.
//
// Form: a version tag, then each part as "<bytes>:<text>|", or "-|" when the part is null, in
// this order: format, version, event year, kind, title, transcript, duration, topic. A quote's
// parts: format, version, event year, quote text.
// "<bytes>" is the length in UTF-8 bytes, not characters, as the database counts it.
//
// Pure: no files, network, environment or clock.
import { createHash } from 'node:crypto';

export const CLIP_FINGERPRINT_TAG = 'cv-public-clip-v1';
export const QUOTE_FINGERPRINT_TAG = 'cv-public-quote-v1';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function refuse(what, field, why) {
  const error = new TypeError(`${what} fingerprint: ${field} ${why}`);
  error.code = 'CV_FINGERPRINT_REFUSED';
  return error;
}

// A part is text or null. Undefined is refused: a missing field is a mistake, and the database
// would have treated it as null without saying so.
function textPart(what, value, field) {
  if (value === null) return null;
  if (typeof value !== 'string') throw refuse(what, field, 'must be text or null');
  if (value.includes('\u0000')) throw refuse(what, field, 'contains a character the database cannot store');
  return value;
}

function integerPart(what, value, field) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value)) throw refuse(what, field, 'must be a whole number or null');
  return String(value);
}

function uuidPart(what, value, field) {
  if (value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw refuse(what, field, 'must be a lower-case uuid or null');
  return value;
}

function joined(tag, ordered) {
  let all = `${tag}|`;
  for (const part of ordered) {
    all += part === null ? '-|' : `${Buffer.byteLength(part, 'utf8')}:${part}|`;
  }
  return all;
}

// The exact text that is hashed. Exported so a test can compare it with the database's own.
export function clipFingerprintText(parts) {
  if (parts === null || typeof parts !== 'object') throw refuse('clip', 'input', 'must be an object');
  return joined(CLIP_FINGERPRINT_TAG, [
    textPart('clip', parts.format_id, 'format_id'),
    textPart('clip', parts.review_version, 'review_version'),
    integerPart('clip', parts.event_year, 'event_year'),
    textPart('clip', parts.kind, 'kind'),
    textPart('clip', parts.title, 'title'),
    textPart('clip', parts.transcript, 'transcript'),
    integerPart('clip', parts.duration_ms, 'duration_ms'),
    uuidPart('clip', parts.topic_id, 'topic_id'),
  ]);
}

// 64 lower-case hex characters.
export function clipFingerprint(parts) {
  return createHash('sha256').update(clipFingerprintText(parts), 'utf8').digest('hex');
}

export function quoteFingerprintText(parts) {
  if (parts === null || typeof parts !== 'object') throw refuse('quote', 'input', 'must be an object');
  return joined(QUOTE_FINGERPRINT_TAG, [
    textPart('quote', parts.format_id, 'format_id'),
    textPart('quote', parts.review_version, 'review_version'),
    integerPart('quote', parts.event_year, 'event_year'),
    textPart('quote', parts.quote_text, 'quote_text'),
  ]);
}

export function quoteFingerprint(parts) {
  return createHash('sha256').update(quoteFingerprintText(parts), 'utf8').digest('hex');
}
