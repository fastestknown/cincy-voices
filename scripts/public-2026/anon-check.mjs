#!/usr/bin/env node
// What the public key can and cannot read. Read-only: every request is a GET.
//
//   node --env-file=.env.local scripts/public-2026/anon-check.mjs
//   node --env-file=tests/local-stack/.env.localstack.local scripts/public-2026/anon-check.mjs
//
// It uses the same address and public key the site ships to every browser, so it sees
// exactly what a visitor's browser could ask for. It never prints the key.
//
// Lines printed when all is well:
//   leaders: <n> rows with new columns
//   public clips: readable, <n> rows
//   ledger: denied
//   hidden column: denied
//   portal tables: denied
import { PUBLIC_CLIP_COLUMNS } from '../../lib/clips.ts';

const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '');
const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
if (!url || !key) {
  console.error('FAIL setup: NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set (use --env-file).');
  process.exit(2);
}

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
if (clips.rows) console.log(`public clips: readable, ${clips.rows.length} rows`);
else fail(`public clips: not readable (${describe(clips)})`);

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

// 5. Portal tables: refused, not offered, or empty under row security. Never a row.
const outcomes = { refused: 0, absent: 0, empty: 0 };
let portalOk = true;
for (const table of PORTAL_TABLES) {
  const r = await read(table, '*', '&limit=1');
  if (refused(r)) outcomes.refused += 1;
  else if (absent(r)) outcomes.absent += 1;
  else if (r.rows && r.rows.length === 0) outcomes.empty += 1;
  else {
    portalOk = false;
    fail(`portal tables: ${table} answered ${describe(r)}`);
  }
}
if (portalOk) {
  console.log('portal tables: denied');
  console.log(`  (${PORTAL_TABLES.length} checked: ${outcomes.refused} refused, ${outcomes.absent} not offered, ${outcomes.empty} empty under row security)`);
}

process.exit(failures.length ? 1 : 0);
