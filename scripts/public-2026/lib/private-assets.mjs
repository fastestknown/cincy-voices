// Finds, downloads and reads the private files behind a clip: its caption file and a person's
// headshot. Both live in private storage buckets that only the service key can open.
//
//   caption file   bucket CAPTION_BUCKET,  <cohort id>/<participant id>/review/<file name>.srt
//   headshot file  bucket HEADSHOT_BUCKET, <cohort id>/<participant id>/<file name>
//                  and is referred to as storage://<HEADSHOT_BUCKET>/<cohort id>/<participant id>/<file name>
//
// The snapshot of the portal says where a file is. This file does not trust it. captionObject and
// headshotObject check that a recorded location really is inside that person's own folder before
// anything is requested, and fetchPrivateObject checks the address, the size and the hash of what
// comes back. A refusal names the rule that failed. It never repeats a key, a path, a hash, the
// service key or the body of a response.
//
// The network is passed in as `fetchImpl`, so a test can supply a fake. Nothing here reads the
// environment or the clock.
import { createHash } from 'node:crypto';

// The two private buckets this tool reads. They are named here and nowhere else.
export const CAPTION_BUCKET = 'cincy-voices-private-review';
export const HEADSHOT_BUCKET = 'cincy-voices-private';
export const PRIVATE_BUCKETS = Object.freeze([CAPTION_BUCKET, HEADSHOT_BUCKET]);

export const CAPTION_MAX_BYTES = 2000000;
const CAPTION_MIME_TYPE = 'application/x-subrip';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CAPTION_FILE_NAME = /^[A-Za-z0-9_.-]+\.srt$/;
const HEADSHOT_FILE_NAME = /^[a-zA-Z0-9_-]+\.(jpe?g|png)$/i;
// Letters, digits and punctuation with no space or control character, as a header value must be.
const HEADER_VALUE = /^[\x21-\x7e]+$/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function refuse(code, door, why) {
  const error = new Error(`${door}: ${why}`);
  error.code = code;
  return error;
}

const refused = (door, why) => refuse('CV_ASSET_REFUSED', door, why);
const fetchProblem = why => refuse('CV_ASSET_FETCH', 'fetchPrivateObject', why);

function requireUuid(value, door, field) {
  if (typeof value !== 'string' || !UUID.test(value)) throw refused(door, `${field} must be a lower-case uuid`);
}

// A whole number given as a number or as a string of digits. Null for anything else.
function wholeNumber(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Where a file is
// ---------------------------------------------------------------------------------------------

// The caption file a clip's snapshot entry points to: { bucket, path, bytes, sha256 }. `captions`
// is the entry's { key, bytes, sha256, mime_type }.
export function captionObject({ cohortId, participantId, captions } = {}) {
  const door = 'captionObject';
  requireUuid(cohortId, door, 'cohortId');
  requireUuid(participantId, door, 'participantId');
  if (!isObject(captions)) throw refused(door, 'captions must be an object');

  const prefix = `${cohortId}/${participantId}/review/`;
  const { key } = captions;
  if (typeof key !== 'string' || !key.startsWith(prefix)) {
    throw refused(door, 'the caption key is not in the review folder of this cohort and person');
  }
  if (key.includes('..') || key.includes('//') || key.includes('\\') || key.includes('%')) {
    throw refused(door, 'the caption key has a "..", a "//", a backslash or a "%"');
  }
  if (!CAPTION_FILE_NAME.test(key.slice(prefix.length))) {
    throw refused(door, 'the caption file name must be letters, digits, dots, dashes or underscores, and end in .srt');
  }
  if (captions.mime_type !== CAPTION_MIME_TYPE) throw refused(door, `the caption mime_type must be ${CAPTION_MIME_TYPE}`);
  const bytes = wholeNumber(captions.bytes);
  if (bytes === null || bytes < 1 || bytes > CAPTION_MAX_BYTES) {
    throw refused(door, `the caption bytes must be a whole number from 1 to ${CAPTION_MAX_BYTES}`);
  }
  if (typeof captions.sha256 !== 'string' || !HEX64.test(captions.sha256)) {
    throw refused(door, 'the caption sha256 must be 64 lower-case hex characters');
  }
  return { bucket: CAPTION_BUCKET, path: key, bytes, sha256: captions.sha256 };
}

// The headshot file a reference points to: { bucket, path }. `reference` must read
// storage://<headshot bucket>/<cohort id>/<participant id>/<file name>, for this cohort and person.
export function headshotObject({ cohortId, participantId, reference } = {}) {
  const door = 'headshotObject';
  requireUuid(cohortId, door, 'cohortId');
  requireUuid(participantId, door, 'participantId');
  const prefix = `storage://${HEADSHOT_BUCKET}/${cohortId}/${participantId}/`;
  if (typeof reference !== 'string' || !reference.startsWith(prefix)) {
    throw refused(door, 'the headshot reference is not in the headshot bucket folder of this cohort and person');
  }
  const fileName = reference.slice(prefix.length);
  if (!HEADSHOT_FILE_NAME.test(fileName)) {
    throw refused(door, 'the headshot file name must be letters, digits, dashes or underscores, and end in .jpg, .jpeg or .png');
  }
  return { bucket: HEADSHOT_BUCKET, path: `${cohortId}/${participantId}/${fileName}` };
}

// ---------------------------------------------------------------------------------------------
// Downloading a file
// ---------------------------------------------------------------------------------------------

// The origin to send requests to. Only an https origin is allowed, or an http one on this
// computer (for a local test stack). Nothing else may be in the address, so the service key
// cannot be sent anywhere by a mistake in the setting.
function baseOrigin(supabaseUrl) {
  if (typeof supabaseUrl !== 'string') throw fetchProblem('supabaseUrl must be text');
  let url;
  try {
    url = new URL(supabaseUrl);
  } catch {
    throw fetchProblem('supabaseUrl is not a web address');
  }
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if (url.protocol !== 'https:' && !local) {
    throw fetchProblem('supabaseUrl must be https, or http on 127.0.0.1 or localhost');
  }
  if (url.href !== `${url.origin}/`) {
    throw fetchProblem('supabaseUrl must be an origin only, with no credentials, path, query or fragment');
  }
  return url.origin;
}

// The address of one object. Every part of the path is encoded, and no part may be empty, "." or
// "..", so the request cannot be steered to another place on the server.
function objectAddress(origin, bucket, path) {
  if (!PRIVATE_BUCKETS.includes(bucket)) throw fetchProblem('bucket is not one of the two private buckets');
  if (typeof path !== 'string') throw fetchProblem('path must be text');
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw fetchProblem('path must not have an empty part, ".", or ".."');
  }
  try {
    return `${origin}/storage/v1/object/authenticated/${bucket}/${parts.map(part => encodeURIComponent(part)).join('/')}`;
  } catch {
    throw fetchProblem('path is not valid text');
  }
}

// Lets the connection go without reading the rest of a body. A failure to do so is not worth
// reporting.
async function discard(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // nothing to do
  }
}

// The size of one chunk of a body. A chunk that is not bytes ends the read, so that a body that
// never ends cannot get past the cap by being something else.
function sizeOf(chunk) {
  if (!ArrayBuffer.isView(chunk)) throw new TypeError('a chunk of the body is not bytes');
  return chunk.byteLength;
}

// Reads a stream with a reader, one chunk at a time. Resolves to null, after letting the stream
// go, the moment the total is longer than `maxBytes`. A failure to let it go is not worth
// reporting.
async function collectFromReader(reader, maxBytes) {
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts, total);
    total += sizeOf(value);
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // nothing to do
      }
      return null;
    }
    parts.push(value);
  }
}

// The same for a body that can be looped over, such as a Node stream. Leaving the loop early lets
// the body go.
async function collectFromChunks(chunks, maxBytes) {
  const parts = [];
  let total = 0;
  for await (const chunk of chunks) {
    total += sizeOf(chunk);
    if (total > maxBytes) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts, total);
}

// Reads the body, and gives up the moment it is longer than `maxBytes`. Resolves to null then. A
// body that is a stream is read as a stream, so that an endless one is never held in memory. A
// response with no stream is read whole with arrayBuffer().
async function collect(response, maxBytes) {
  const { body } = response;
  if (body && typeof body.getReader === 'function') return collectFromReader(body.getReader(), maxBytes);
  if (body && typeof body[Symbol.asyncIterator] === 'function') return collectFromChunks(body, maxBytes);
  const whole = Buffer.from(await response.arrayBuffer());
  return whole.length > maxBytes ? null : whole;
}

async function readBody(response, maxBytes) {
  let body;
  try {
    body = await collect(response, maxBytes);
  } catch {
    throw fetchProblem('the body of the response could not be read');
  }
  if (body === null) throw fetchProblem('the file is longer than the limit');
  return body;
}

// Downloads one private object and returns its bytes as a Buffer. Refuses when the answer is not
// a plain 200, when the file is longer than `maxBytes` (reading stops as soon as that is clear),
// or when its length or SHA-256 differs from what was recorded (`expectBytes`, `expectSha256`).
export async function fetchPrivateObject({
  fetchImpl,
  supabaseUrl,
  serviceKey,
  bucket,
  path,
  maxBytes,
  expectBytes = null,
  expectSha256 = null,
} = {}) {
  if (typeof fetchImpl !== 'function') throw fetchProblem('fetchImpl must be a function');
  const origin = baseOrigin(supabaseUrl);
  if (typeof serviceKey !== 'string' || !HEADER_VALUE.test(serviceKey)) {
    throw fetchProblem('serviceKey must be text with no spaces or control characters');
  }
  const address = objectAddress(origin, bucket, path);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw fetchProblem('maxBytes must be a whole number of at least 1');
  if (expectBytes !== null && (!Number.isSafeInteger(expectBytes) || expectBytes < 0)) {
    throw fetchProblem('expectBytes must be null or a whole number');
  }
  if (expectSha256 !== null && (typeof expectSha256 !== 'string' || !HEX64.test(expectSha256))) {
    throw fetchProblem('expectSha256 must be null or 64 lower-case hex characters');
  }

  let response;
  try {
    response = await fetchImpl(address, {
      method: 'GET',
      headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey },
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    throw fetchProblem('the request could not be completed');
  }
  if (!isObject(response) || response.status !== 200) {
    const status = isObject(response) && Number.isInteger(response.status) ? response.status : 'unknown';
    if (isObject(response)) await discard(response);
    throw fetchProblem(`the request failed with status ${status}`);
  }

  const body = await readBody(response, maxBytes);
  if (expectBytes !== null && body.length !== expectBytes) throw fetchProblem('the file is not the length that was recorded');
  if (expectSha256 !== null && createHash('sha256').update(body).digest('hex') !== expectSha256) {
    throw fetchProblem('the file does not match the hash that was recorded');
  }
  return body;
}

// ---------------------------------------------------------------------------------------------
// Caption text
// ---------------------------------------------------------------------------------------------

const TIMING_LINE = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:\s.*)?$/;
const CUE_NUMBER = /^\d+$/;
// Simple formatting tags only, so that a line like "if x < y and y > z" is left alone.
const MARKUP_TAG = /<\/?(?:i|b|u|s|em|strong|font)(?:\s[^<>]*)?>/gi;
// Position and style codes such as {\an8}.
const STYLE_CODE = /\{\\[^{}]*\}/g;

// The plain words of a caption file (.srt): no cue numbers, times or formatting, in one line.
// A line of digits is a cue number only when a timing line comes right after it, so a caption
// that is just a number ("2026") stays in the text. Throws CV_ASSET_REFUSED when no words are
// left. The error does not repeat any of the text.
export function srtToText(text) {
  const door = 'srtToText';
  if (typeof text !== 'string') throw refused(door, 'the caption text must be text');
  const lines = text.replace(/^\u{FEFF}/u, '').split(/\r\n|\n|\r/).map(line => line.trim());
  const words = [];
  lines.forEach((line, index) => {
    if (TIMING_LINE.test(line)) return;
    if (CUE_NUMBER.test(line) && TIMING_LINE.test(lines[index + 1] ?? '')) return;
    const plain = line.replace(MARKUP_TAG, '').replace(STYLE_CODE, '').trim();
    if (plain !== '') words.push(plain);
  });
  const result = words.join(' ').replace(/\s+/g, ' ').trim();
  if (result === '') throw refused(door, 'the caption file has no caption text');
  return result;
}
