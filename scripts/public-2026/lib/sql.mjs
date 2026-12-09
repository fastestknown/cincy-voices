// Writing SQL for the public-2026 tools: values as literals, one write as one block, and the dry
// run of that block.
//
// Every write these tools make goes through the Supabase connector in the session as one piece of
// text. That text is generated here and nowhere else, so that:
//   - every value is a literal written one way only. Text is an escape string (E'...'), whose
//     reading does not depend on the server's standard_conforming_strings setting. A NUL
//     character, which the database cannot store, is refused.
//   - a write is one DO block, so it is all or nothing whatever the caller does around it.
//   - the dry run is the same block with one more line at the end that raises an error naming a
//     proof. The error undoes everything the block did, and the proof shows the block ran to its
//     last line. A dry run can never commit.
//   - the block's quote tag is worked out from its own text, so nothing inside it can end it.
//
// Pure: no files, network, environment or clock.
import { createHash } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// What the database prints for a timestamp with a zone, and what JavaScript prints with toISOString.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
// The proof a dry run raises: a word, then a nonce and a count.
const PROOF_WORD = 'cv-dry-run-ok';

export const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function refuse(message) {
  const error = new Error(`sql: ${message}`);
  error.code = 'CV_SQL_REFUSED';
  return error;
}

// Text as an escape-string literal. Backslashes and quotes are doubled; nothing else changes.
export function sqlText(value) {
  if (typeof value !== 'string') throw refuse('a text value must be text');
  if (value.includes('\u0000')) throw refuse('text cannot hold a NUL character');
  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
}

export const sqlTextOrNull = (value) => (value === null ? 'NULL' : sqlText(value));

export function sqlUuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw refuse('not a lower-case uuid');
  return `'${value}'::uuid`;
}

export const sqlUuidOrNull = (value) => (value === null ? 'NULL::uuid' : sqlUuid(value));

export function sqlUuidArray(values) {
  if (!Array.isArray(values)) throw refuse('a list of uuids must be a list');
  for (const value of values) if (typeof value !== 'string' || !UUID.test(value)) throw refuse('not a lower-case uuid');
  return values.length === 0 ? "'{}'::uuid[]" : `ARRAY[${values.map((value) => `'${value}'`).join(', ')}]::uuid[]`;
}

export function sqlInt(value) {
  if (!Number.isSafeInteger(value)) throw refuse('not a whole number');
  return String(value);
}

export const sqlIntOrNull = (value) => (value === null ? 'NULL' : sqlInt(value));

export function sqlBool(value) {
  if (typeof value !== 'boolean') throw refuse('not true or false');
  return value ? 'true' : 'false';
}

export function sqlHex64(value) {
  if (typeof value !== 'string' || !HEX64.test(value)) throw refuse('not a 64-character hex hash');
  return `'${value}'`;
}

export function sqlTimestamp(value) {
  if (typeof value !== 'string' || !TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) {
    throw refuse('not a timestamp with a zone');
  }
  return `'${value}'::timestamptz`;
}

// Plain JSON data as a jsonb literal. Only what JSON can carry is accepted.
export function sqlJsonb(value) {
  return `${sqlText(plainJson(value))}::jsonb`;
}

function plainJson(value) {
  const walk = (v) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw refuse('JSON numbers must be finite');
      return;
    }
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      Object.values(v).forEach(walk);
      return;
    }
    throw refuse('only plain JSON data can be written as jsonb');
  };
  walk(value);
  return JSON.stringify(value);
}

// One DO block around `body` (plpgsql statements). `declare` holds the variable lines. The quote
// tag comes from the hash of the block's own text, so the text cannot contain it.
export function doBlock({ declare = [], body }) {
  if (typeof body !== 'string' || body.trim() === '') throw refuse('a block needs a body');
  const inner = `${declare.length ? `DECLARE\n${declare.map((line) => `  ${line}`).join('\n')}\n` : ''}BEGIN\n${body}\nEND`;
  const tag = `$cv_${sha256Hex(inner).slice(0, 16)}$`;
  if (inner.includes(tag)) throw refuse('the block text contains its own quote tag');
  return `DO ${tag}\n${inner}\n${tag};`;
}

// How long after it is planned a go-live, withdrawal or takedown may still run. Its block, dry run
// and write alike, starts by refusing to run after that, so a write prepared and then forgotten
// cannot be run later against a site that has moved on.
export const RUN_BY_MS = 30 * 60 * 1000;

export const runByTime = (createdAt) => new Date(Date.parse(createdAt) + RUN_BY_MS).toISOString();

// The first statement of such a block.
export function runByStatement(createdAt) {
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) throw refuse('a run-by time needs the time the plan was made');
  const deadline = runByTime(createdAt);
  return `  IF pg_catalog.clock_timestamp() > ${sqlTimestamp(deadline)} THEN
    RAISE EXCEPTION 'cv-expired: this had to run by %. Nothing was changed. Plan it again.', ${sqlText(deadline)};
  END IF;`;
}

// The last line of a dry run. `nonce` is the plan's own, `count` what the block wrote.
export function dryRunRaise(nonce, countExpression) {
  if (typeof nonce !== 'string' || !/^[0-9a-f]{16,64}$/.test(nonce)) throw refuse('a dry run needs a hex nonce');
  return `  RAISE EXCEPTION '${PROOF_WORD} %', ${sqlText(`${nonce}:`)} || (${countExpression})::text;`;
}

// The proof a dry run of this plan must have raised.
export const dryRunProof = (nonce, count) => `${nonce}:${count}`;

// Reads the proof out of the error text a dry run ended with. The session passes either the whole
// message or the proof alone. Null when there is none.
export function readDryRunProof(text) {
  if (typeof text !== 'string') return null;
  const found = new RegExp(`(?:^|\\b${PROOF_WORD}\\s+)([0-9a-f]{16,64}:\\d+)\\b`).exec(text.trim());
  return found ? found[1] : null;
}

// A read-back: one row, one column `read_back`, the SHA-256 of `lineExpression` for every row of
// `from`, joined by line breaks. The lines are sorted byte by byte (collation "C"), the way
// JavaScript sorts plain ASCII text, so every line must be ASCII. The tools work out the same
// hash from their plan, so the session passes back only the hash. With no rows the hash is that
// of empty text.
export function readBackSql({ lineExpression, from }) {
  return `SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
         coalesce(pg_catalog.string_agg(r.line, E'\\n' ORDER BY r.line COLLATE "C"), ''), 'UTF8')), 'hex') AS read_back
  FROM (SELECT ${lineExpression} AS line FROM ${from}) AS r;`;
}

// The hash a read-back gives for these lines, in any order.
export function readBackOf(lines) {
  for (const line of lines) {
    if (typeof line !== 'string' || !/^[\x20-\x7e]*$/.test(line)) throw refuse('a read-back line is plain ASCII text');
  }
  return sha256Hex([...lines].sort().join('\n'));
}

export const EMPTY_READ_BACK = sha256Hex('');

export const isReadBack = (value) => typeof value === 'string' && HEX64.test(value);

// The text Postgres gives for a jsonb value (jsonb::text): object keys sorted by their length in
// bytes and then byte by byte, ", " between items and ": " after a key, and strings escaped the
// way Postgres escapes them. A profile's fingerprint is the hash of this text, worked out by the
// database, so the tools can say in advance what it will be. Only what a staged profile holds is
// accepted: objects, lists, text, true, false and null.
export function pgJsonbText(value) {
  if (value === null) return 'null';
  if (value === true || value === false) return String(value);
  if (typeof value === 'string') return pgJsonString(value);
  if (Array.isArray(value)) return `[${value.map(pgJsonbText).join(', ')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).sort((a, b) => {
      const left = Buffer.from(a, 'utf8');
      const right = Buffer.from(b, 'utf8');
      return left.length - right.length || Buffer.compare(left, right);
    });
    return `{${keys.map((key) => `${pgJsonString(key)}: ${pgJsonbText(value[key])}`).join(', ')}}`;
  }
  throw refuse('only objects, lists, text, true, false and null are written this way');
}

const JSON_ESCAPES = { '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '"': '\\"', '\\': '\\\\' };

function pgJsonString(text) {
  if (text.includes('\u0000')) throw refuse('text cannot hold a NUL character');
  if (!text.isWellFormed()) throw refuse('text holds a broken character');
  let out = '"';
  for (const char of text) {
    if (Object.hasOwn(JSON_ESCAPES, char)) out += JSON_ESCAPES[char];
    else if (char < ' ') out += `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    else out += char;
  }
  return `${out}"`;
}
