// One fingerprint for everything the public can see of a clip, together with the private
// version it was cut from. This is the JavaScript twin of the database function
// cincy_voices_public_clip_fingerprint in supabase/migrations/20261204190000_public_2026_clips.sql.
//
// The same value is used three times and must be the same each time:
//   - the review packet records it as what the owner saw and approved,
//   - the publisher writes it to the ledger row,
//   - the database works it out again from the public row being inserted and refuses a row
//     that does not match the ledger.
//
// Form: a version tag, then each part as "<bytes>:<text>|", or "-|" when the part is null, in
// this order: format, version, event year, kind, title, transcript, duration, topic.
// "<bytes>" is the length in UTF-8 bytes, not characters, as the database counts it.
//
// Pure: no files, network, environment or clock.
import { createHash } from 'node:crypto';

export const CLIP_FINGERPRINT_TAG = 'cv-public-clip-v1';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function refuse(field, why) {
  const error = new TypeError(`clip fingerprint: ${field} ${why}`);
  error.code = 'CV_FINGERPRINT_REFUSED';
  return error;
}

// A part is text or null. Undefined is refused: a missing field is a mistake, and the database
// would have treated it as null without saying so.
function textPart(value, field) {
  if (value === null) return null;
  if (typeof value !== 'string') throw refuse(field, 'must be text or null');
  if (value.includes('\u0000')) throw refuse(field, 'contains a character the database cannot store');
  return value;
}

function integerPart(value, field) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value)) throw refuse(field, 'must be a whole number or null');
  return String(value);
}

function uuidPart(value, field) {
  if (value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw refuse(field, 'must be a lower-case uuid or null');
  return value;
}

// The exact text that is hashed. Exported so a test can compare it with the database's own.
export function clipFingerprintText(parts) {
  if (parts === null || typeof parts !== 'object') throw refuse('input', 'must be an object');
  const ordered = [
    textPart(parts.format_id, 'format_id'),
    textPart(parts.review_version, 'review_version'),
    integerPart(parts.event_year, 'event_year'),
    textPart(parts.kind, 'kind'),
    textPart(parts.title, 'title'),
    textPart(parts.transcript, 'transcript'),
    integerPart(parts.duration_ms, 'duration_ms'),
    uuidPart(parts.topic_id, 'topic_id'),
  ];
  let all = `${CLIP_FINGERPRINT_TAG}|`;
  for (const part of ordered) {
    all += part === null ? '-|' : `${Buffer.byteLength(part, 'utf8')}:${part}|`;
  }
  return all;
}

// 64 lower-case hex characters.
export function clipFingerprint(parts) {
  return createHash('sha256').update(clipFingerprintText(parts), 'utf8').digest('hex');
}
