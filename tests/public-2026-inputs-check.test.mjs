// inputs-check end to end: the inputs file read alone, and read against a batch's snapshot and
// proposals. Everything goes to a temporary output folder outside the repository. Made-up people,
// clips and ids only (tests/public-2026-packet-world.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/public-2026/cli.mjs';
import { evaluate } from '../scripts/public-2026/lib/eligibility.mjs';
import { inputsReport } from '../scripts/public-2026/lib/inputs-check.mjs';
import { captureLabel, sha256Hex } from '../scripts/public-2026/lib/snapshot.mjs';
import {
  CONFIRMED,
  GUEST,
  NEWCOMER,
  NOW,
  RETURNING,
  ROW_2025,
  baseInputs,
  baseProposals,
  baseSnapshot,
  person,
} from './public-2026-packet-world.mjs';

const BATCH = 'pilot';
const STRANGER = 'a0000000-0000-4000-8000-000000000009';
const FROM_FILE_ALONE = '  read from the file alone, so people are shown by participant id. Pass --batch <id> to name them and use the packet\'s rules.';
const ALL_WORDS = '  every confirmation carries the owner\'s words and date (1 statement of theirs recorded)';

// The base inputs, with the owner's words for the one time everything in them was confirmed.
function inputsWithWords() {
  const inputs = baseInputs();
  inputs.confirmations = [{ at: CONFIRMED, words: 'Sample yes, confirm', about: 'Sample: the inputs as filled in' }];
  return inputs;
}

// A temporary output folder laid out as the real commands leave it. Pass null to leave a file out.
function setup(t, { inputs = inputsWithWords(), proposals = baseProposals(), snapshot = baseSnapshot() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-inputs-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, BATCH);
  fs.mkdirSync(dir, { mode: 0o700 });
  const text = JSON.stringify(snapshot);
  const label = captureLabel(snapshot);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.json`), text);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.stamp.json`), JSON.stringify({ snapshot_sha256: sha256Hex(text) }));
  if (inputs !== null) fs.writeFileSync(path.join(root, 'inputs.json'), JSON.stringify(inputs));
  if (proposals !== null) fs.writeFileSync(path.join(dir, 'proposals.json'), JSON.stringify(proposals));
  return { root, label, opts: { env: { CV_PUBLIC_2026_OUTPUT_ROOT: root }, now: NOW } };
}

// Runs a command with its printed lines collected instead of shown.
function run(t, argv, opts) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  try {
    main(argv, opts);
  } finally {
    t.mock.restoreAll();
  }
  return lines;
}

const checkedAgainst = (s, proposals = 'the proposals') => `checked against snapshot-${s.label}.json (captured 2026-12-01T12:00:00Z) and ${proposals} in batch ${BATCH}`;

// Every file under a folder, with its bytes, so a run can be shown to write nothing.
function contents(root) {
  const out = {};
  for (const name of fs.readdirSync(root, { recursive: true })) {
    const file = path.join(root, name);
    if (fs.statSync(file).isFile()) out[name] = fs.readFileSync(file, 'utf8');
  }
  return out;
}

test('from the file alone: inputs ok, and each person by id with nothing missing', (t) => {
  const s = setup(t);
  assert.deepEqual(run(t, ['inputs-check'], s.opts), [
    'inputs ok: 3 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    ALL_WORDS,
    FROM_FILE_ALONE,
    `  ${RETURNING}: nothing missing`,
    `  ${NEWCOMER}: nothing missing`,
    `  ${GUEST}: nothing missing`,
    '3 people checked: 3 with nothing missing, 0 still missing something',
  ]);
});

test('from the file alone: a file with no confirmations list shows every confirmation that lacks the owner\'s words', (t) => {
  const s = setup(t, { inputs: baseInputs() });
  const words = (section) => `    - the owner's words for the ${section} confirmed at ${CONFIRMED}`;
  assert.deepEqual(run(t, ['inputs-check'], s.opts), [
    'inputs ok: 3 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    '  9 confirmations carry none of the owner\'s words (the file has no confirmations list)',
    FROM_FILE_ALONE,
    `  ${RETURNING}: still missing`,
    words('match'),
    words('delivery'),
    `  ${NEWCOMER}: still missing`,
    words('match'),
    words('profile'),
    words('delivery'),
    `  ${GUEST}: still missing`,
    words('match'),
    words('profile'),
    words('delivery'),
    `  group_rosters.GS-1.confirmed_at: no words from the owner for the confirmation at ${CONFIRMED}`,
    '3 people checked: 0 with nothing missing, 3 still missing something; 1 roster or on-camera confirmation without words',
  ]);
});

test('from the file alone: a missing match, and a new person\'s missing profile and headshot', (t) => {
  const inputs = inputsWithWords();
  delete inputs.people[RETURNING].match;
  delete inputs.people[NEWCOMER].profile;
  delete inputs.people[NEWCOMER].headshot;
  inputs.people[STRANGER] = {};
  const s = setup(t, { inputs });
  assert.deepEqual(run(t, ['inputs-check'], s.opts), [
    'inputs ok: 4 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    ALL_WORDS,
    FROM_FILE_ALONE,
    `  ${RETURNING}: still missing`,
    '    - whether they have a 2025 page (match)',
    `  ${NEWCOMER}: still missing`,
    '    - their role and company, as they are new in 2026 (profile)',
    '    - a headshot choice, as they are new in 2026 (headshot)',
    `  ${GUEST}: nothing missing`,
    `  ${STRANGER}: still missing`,
    '    - whether they have a 2025 page (match)',
    '4 people checked: 1 with nothing missing, 3 still missing something',
  ]);
});

test('with a batch: people by name, judged as the packet judges them, and nothing is written', (t) => {
  const s = setup(t);
  const before = contents(s.root);
  assert.deepEqual(run(t, ['inputs-check', '--batch', BATCH], s.opts), [
    'inputs ok: 3 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    ALL_WORDS,
    checkedAgainst(s),
    '  Gus Guest: nothing missing',
    '  Nell Newcomer: nothing missing',
    '  Robin Returning: nothing missing',
    '3 people checked: 3 with nothing missing, 0 still missing something',
  ]);
  assert.deepEqual(contents(s.root), before);
});

test('with a batch: what each person still lacks, and who in the snapshot is outside the batch', (t) => {
  const inputs = inputsWithWords();
  delete inputs.people[RETURNING].match;
  delete inputs.people[NEWCOMER].profile;
  delete inputs.people[NEWCOMER].headshot;
  delete inputs.people[GUEST];
  inputs.people[STRANGER] = {};
  const s = setup(t, { inputs });
  assert.deepEqual(run(t, ['inputs-check', '--batch', BATCH], s.opts), [
    'inputs ok: 3 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    ALL_WORDS,
    checkedAgainst(s),
    '  Nell Newcomer: still missing',
    '    - their role and company, as they are new in 2026 (profile)',
    '    - a headshot choice, as they are new in 2026 (headshot)',
    '  Robin Returning: still missing',
    '    - whether they have a 2025 page (match)',
    `  in the file but not in the snapshot: ${STRANGER}`,
    '  not in this batch (in the snapshot, but not proposed and not in the file): Gus Guest',
    '2 people checked: 0 with nothing missing, 2 still missing something',
  ]);
});

test('with a batch: a profile row two people share, a headshot that cannot be used, and a note on the match', (t) => {
  const inputs = inputsWithWords();
  inputs.people[GUEST].match.public_leader_id = ROW_2025;
  inputs.people[NEWCOMER].headshot.deliverable_id = 'e0000000-0000-4000-8000-000000000099';
  const s = setup(t, { inputs });
  assert.deepEqual(run(t, ['inputs-check', '--batch', BATCH], s.opts), [
    'inputs ok: 3 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    ALL_WORDS,
    checkedAgainst(s),
    '  Gus Guest: still missing',
    '    - a profile row they can be published under (match): 2 people point at the same profile row.',
    '    note: The portal lists no 2025 match for them.',
    '  Nell Newcomer: still missing',
    '    - a headshot that can be used (headshot): The chosen file is not among their headshots in the portal.',
    '  Robin Returning: still missing',
    '    - a profile row they can be published under (match): 2 people point at the same profile row.',
    '3 people checked: 0 with nothing missing, 3 still missing something',
  ]);
});

test('with a batch: a name the snapshot holds twice is listed once, with how many', (t) => {
  const snapshot = baseSnapshot();
  snapshot.people.push(person('a0000000-0000-4000-8000-000000000004', null, 'Gus Guest'));
  snapshot.people.push(person('a0000000-0000-4000-8000-000000000005', null, 'Ann Other'));
  const inputs = inputsWithWords();
  delete inputs.people[GUEST];
  const s = setup(t, { inputs, snapshot });
  const lines = run(t, ['inputs-check', '--batch', BATCH], s.opts);
  assert.equal(lines.at(-2), '  not in this batch (in the snapshot, but not proposed and not in the file): Ann Other, Gus Guest (2 records)');
});

test('with a batch and no proposals file, everyone in the snapshot is checked', (t) => {
  const inputs = inputsWithWords();
  delete inputs.people[GUEST];
  const s = setup(t, { inputs, proposals: null });
  assert.deepEqual(run(t, ['inputs-check', '--batch', BATCH], s.opts), [
    'inputs ok: 2 people, 1 group roster, 0 on-camera lists, 0 confidential clips',
    ALL_WORDS,
    checkedAgainst(s, 'no proposals file'),
    '  Gus Guest: still missing',
    '    - whether they have a 2025 page (match)',
    '  Nell Newcomer: nothing missing',
    '  Robin Returning: nothing missing',
    '3 people checked: 2 with nothing missing, 1 still missing something',
  ]);
});

test('an empty file says nothing is confirmed yet', (t) => {
  const s = setup(t, { inputs: { schema_version: 1, people: {}, group_rosters: {}, on_camera_overrides: {}, confidential_clips: [] } });
  assert.deepEqual(run(t, ['inputs-check'], s.opts), [
    'inputs ok: 0 people, 0 group rosters, 0 on-camera lists, 0 confidential clips',
    '  nothing in the file is confirmed yet',
    FROM_FILE_ALONE,
    '0 people checked: 0 with nothing missing, 0 still missing something',
  ]);
});

test('a review is not needed to stage anyone, and the owner\'s clearing and waiver in it need words like the rest', (t) => {
  const inputs = inputsWithWords();
  inputs.people[NEWCOMER].review = {
    owner: { confirmed_at: '2026-12-09T15:00:00Z' },
    second: { by: 'Sample Colleague', cleared_at: '2026-12-09T14:00:00Z', reference: 'sample colleague note' },
    waived: { confirmed_at: '2026-12-09T16:00:00Z' },
  };
  inputs.confirmations.push({ at: '2026-12-09T15:00:00Z', words: 'Sample: their page looks good', about: 'Sample: is their page ready' });
  const broken = setup(t, { inputs });
  assert.throws(() => main(['inputs-check'], broken.opts), /review\.waived\.confirmed_at: no entry in confirmations at this time/);

  delete inputs.confirmations;
  const s = setup(t, { inputs });
  const printed = run(t, ['inputs-check'], s.opts);
  assert.ok(printed.includes(`    - the owner's words for clearing their page (review) confirmed at 2026-12-09T15:00:00Z`));
  assert.ok(printed.includes(`    - the owner's words for waiving their review confirmed at 2026-12-09T16:00:00Z`));
  assert.equal(printed.some((line) => /review/.test(line) && !/the owner's words for/.test(line)), false, 'nothing else about the review');
});

test('the report never repeats a role, a company or the owner\'s words from the file', (t) => {
  const s = setup(t);
  const printed = [...run(t, ['inputs-check'], s.opts), ...run(t, ['inputs-check', '--batch', BATCH], s.opts)].join('\n');
  for (const value of ['Fractional CFO', 'Sample Books', 'Sample Shop', 'Sample yes, confirm', 'Sample: the inputs as filled in', 'Sample Visitor']) {
    assert.equal(printed.includes(value), false, `printed ${value}`);
  }
});

test('with no inputs file, or one that is not valid, the check refuses', (t) => {
  const missing = setup(t, { inputs: null });
  assert.throws(() => main(['inputs-check'], missing.opts), /^Error: there is no inputs file at .*inputs\.json\./);
  const broken = inputsWithWords();
  broken.confirmations = [];
  const s = setup(t, { inputs: broken });
  assert.throws(() => main(['inputs-check'], s.opts), { code: 'CV_INPUTS_INVALID' });
  const good = setup(t);
  assert.throws(() => main(['inputs-check', '--batches', BATCH], good.opts), /unknown option --batches/);
  assert.throws(() => main(['inputs-check', '--batch', 'no-such-batch'], good.opts), /there is no batch folder/);
});

test('inputsReport takes only an evaluation from this process, and proposals only with one', () => {
  const inputs = inputsWithWords();
  const evaluation = evaluate({ snapshot: baseSnapshot(), inputs, decisions: null, now: NOW });
  assert.equal(inputsReport({ inputs, evaluation, proposals: baseProposals() }).people.length, 3);
  assert.throws(() => inputsReport({ inputs, evaluation: structuredClone(evaluation) }), /an evaluation from evaluate\(\) in this process/);
  assert.throws(() => inputsReport({ inputs, proposals: baseProposals() }), /proposals only with an evaluation/);
  assert.throws(() => inputsReport({ inputs, evaluation, proposals: { people: [] } }), /proposals only with an evaluation/);
  assert.throws(() => inputsReport({ inputs: { ...inputs, confirmations: 'x' } }), /the inputs file is not valid/);
});
