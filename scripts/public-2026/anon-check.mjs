#!/usr/bin/env node
// What the public key can and cannot read. Read-only: every request is a read (GETs, plus one
// file-list request, which the storage service takes as a POST). Nothing is written.
//
//   node --env-file=.env.local scripts/public-2026/anon-check.mjs [--expect-clips <n>]
//   node --env-file=tests/local-stack/.env.localstack.local scripts/public-2026/anon-check.mjs
//
// It uses the same address and public key the site ships to every browser, so it sees
// exactly what a visitor's browser could ask for. It never prints the key.
//
// --expect-clips <n>  fail unless the public key reads exactly n clip rows. Use 0 during the
//                     drill and before anyone is public.
//
// Lines printed when all is well:
//   checking <host>
//   leaders: <n> rows with new columns
//   public clips: readable, <n> rows
//   ledger: denied
//   hidden column: denied
//   portal tables: denied
//   headshot bucket: no listing
//
// What this cannot see: writes, the signed-in role, and whether an empty answer hides an open
// table. The privilege query run with the migration (see the plan's G2 steps) covers those.
import { PUBLIC_CLIP_COLUMNS } from '../../lib/clips.ts';

const HEADSHOT_BUCKET = 'cincy-voices-public-headshots';

const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '');
const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
if (!url || !key) {
  console.error('FAIL setup: NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set (use --env-file).');
  process.exit(2);
}

let expectClips = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--expect-clips' && /^\d+$/.test(args[i + 1] ?? '')) {
    expectClips = Number(args[i + 1]);
    i += 1;
  } else {
    console.error(`FAIL setup: unknown argument ${args[i]}. Usage: anon-check.mjs [--expect-clips <n>]`);
    process.exit(2);
  }
}

// Say which database this is, so a pass is never mistaken for a pass somewhere else.
let host;
try {
  host = new URL(url).host;
} catch {
  console.error('FAIL setup: NEXT_PUBLIC_SUPABASE_URL is not an address.');
  process.exit(2);
}
console.log(`checking ${host}`);

// Private portal tables. None of them may hand a row to the public key.
const PORTAL_TABLES = [
  'cv2_participants',
  'cv2_consents',
  'cv2_consent_revocations',
  'cv2_cohorts',
  'cv2_sessions',
  'cv2_session_participants',
  'cv2_deliverables',
  'cv2_clip_approvals',
  'cv2_private_review_formats',
  'cv2_private_review_feedback',
  'cv2_private_delivery_provenance',
  'cv2_private_review_permission_provenance',
  'cv2_private_review_source_bindings',
];

async function read(table, select, extra = '') {
  const res = await fetch(`${url}/rest/v1/${table}?select=${encodeURIComponent(select)}${extra}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body, rows: Array.isArray(body) ? body : null };
}

// Refused outright: the database said this key has no permission.
const refused = r => (r.status === 401 || r.status === 403) && r.body?.code === '42501';
// Not offered at all: the table or column is not in what the API exposes.
const absent = r => r.status === 404 || (r.status === 400 && ['PGRST204', 'PGRST205', '42703', '42P01'].includes(r.body?.code));
const describe = r => (r.rows ? `${r.status} with ${r.rows.length} row(s)` : `${r.status} ${r.body?.code ?? ''} ${r.body?.message ?? ''}`.trim());

const failures = [];
const fail = message => {
  failures.push(message);
  console.log(`FAIL ${message}`);
};

// 1. Leaders: the public columns, including the two this change adds.
const leaders = await read('cincy_voices_leaders', 'id,slug,cohort,headshot_path');
if (leaders.rows) console.log(`leaders: ${leaders.rows.length} rows with new columns`);
else fail(`leaders: could not read the new columns (${describe(leaders)})`);

// 2. Public clips: readable through the named column list.
const clips = await read('cincy_voices_public_clips', PUBLIC_CLIP_COLUMNS);
if (!clips.rows) fail(`public clips: not readable (${describe(clips)})`);
else if (expectClips !== null && clips.rows.length !== expectClips) {
  fail(`public clips: expected ${expectClips} rows, the public key reads ${clips.rows.length}`);
} else console.log(`public clips: readable, ${clips.rows.length} rows`);

// 3. The ledger is closed. An empty 200 would mean the key may ask, which is too much.
const ledger = await read('cincy_voices_publication_ledger', 'id');
if (refused(ledger)) console.log('ledger: denied');
else fail(`ledger: expected a permission error, got ${describe(ledger)}`);

// 4. Hidden columns are refused by name, and so is a wildcard that would include them.
const hidden = [
  ['cincy_voices_leaders', 'vault_token'],
  ['cincy_voices_leaders', '*'],
  ['cincy_voices_public_clips', 'ledger_id'],
  ['cincy_voices_public_clips', '*'],
];
let hiddenOk = true;
for (const [table, select] of hidden) {
  const r = await read(table, select, '&limit=1');
  if (!refused(r)) {
    hiddenOk = false;
    fail(`hidden column: ${table} select=${select} expected a permission error, got ${describe(r)}`);
  }
}
if (hiddenOk) console.log('hidden column: denied');

// 5. Portal tables: refused, or not offered. An answer with no rows fails too: it means the
// public key is allowed to ask and only row rules decide, and from here an open table that
// happens to be empty looks the same.
const outcomes = { refused: 0, absent: 0 };
let portalOk = true;
for (const table of PORTAL_TABLES) {
  const r = await read(table, '*', '&limit=1');
  if (refused(r)) outcomes.refused += 1;
  else if (absent(r)) outcomes.absent += 1;
  else {
    portalOk = false;
    fail(`portal tables: ${table} answered ${describe(r)}; the public key should not be allowed to ask`);
  }
}
if (portalOk) {
  console.log('portal tables: denied');
  console.log(`  (${PORTAL_TABLES.length} checked: ${outcomes.refused} refused, ${outcomes.absent} not offered)`);
}

// 6. The headshot bucket: files open by address only. The public key gets no list of names and
// cannot read the bucket's settings.
async function storage(method, path, body) {
  const res = await fetch(`${url}/storage/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}
const listing = await storage('POST', `object/list/${HEADSHOT_BUCKET}`, { prefix: '', limit: 5 });
const settings = await storage('GET', `bucket/${HEADSHOT_BUCKET}`);
let bucketOk = true;
if (Array.isArray(listing.body) && listing.body.length > 0) {
  bucketOk = false;
  fail(`headshot bucket: the public key can list file names (${listing.body.length} returned)`);
}
if (settings.status === 200) {
  bucketOk = false;
  fail('headshot bucket: the public key can read the bucket settings');
}
if (bucketOk) console.log('headshot bucket: no listing');

process.exit(failures.length ? 1 : 0);
