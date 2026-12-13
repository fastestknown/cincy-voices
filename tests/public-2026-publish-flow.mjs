// The publishing commands as the session runs them, for the tests that drive them end to end: a
// temporary output folder laid out as the earlier commands leave it, an env file with made-up
// keys, the fake hosts, and a staging run carried through to its confirmed writes. The session's
// part is played by the test: it "runs" each SQL file by handing back the proof or read-back the
// plan says the database would give. Made-up people, clips, keys and ids only. Not a test file
// itself (npm test runs tests/*.test.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../scripts/public-2026/cli.mjs';
import { objectsOf, readJournal } from '../scripts/public-2026/lib/journal.mjs';
import { captureLabel } from '../scripts/public-2026/lib/snapshot.mjs';
import { sha256Hex } from '../scripts/public-2026/lib/sql.mjs';
import { stageDryRunSql, stageWriteSql } from '../scripts/public-2026/lib/stage-plan.mjs';
import {
  IMAGE_BYTES,
  KEY_ID,
  NEWCOMER,
  NOW,
  RETURNING,
  SIGNING_KEY,
  baseInputs,
  baseProposals,
  baseSnapshot,
  headshotsFor,
  transcriptsFor,
} from './public-2026-packet-world.mjs';
import { CLEAN_JPEG, NONCE, STORAGE_ORIGIN, counter, fakeHosts, later, sampleAssets, sha256, stagedRows, withFinishedReviews } from './public-2026-publish-world.mjs';

export const BATCH = 'pilot';
export const RUN = 'cv-stage-2026-12-01-pilot-001';
export const STAGED_AT = '2026-12-01T12:10:00Z';
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function saveSnapshot(dir, snapshot) {
  const text = JSON.stringify(snapshot);
  const label = captureLabel(snapshot);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.json`), text);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.stamp.json`), JSON.stringify({ snapshot_sha256: sha256Hex(text) }));
}

// A temporary output folder laid out as the earlier commands leave it, an env file with made-up
// keys, and the fake hosts.
export function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-publish-cli-'));
  const dir = path.join(root, BATCH);
  fs.mkdirSync(path.join(dir, 'assets', 'headshots'), { recursive: true, mode: 0o700 });
  const snapshot = baseSnapshot();
  saveSnapshot(dir, snapshot);
  fs.writeFileSync(path.join(root, 'inputs.json'), JSON.stringify(withFinishedReviews(baseInputs())));
  fs.writeFileSync(path.join(dir, 'proposals.json'), JSON.stringify(baseProposals()));
  fs.writeFileSync(path.join(dir, 'assets', 'transcripts.json'), JSON.stringify(transcriptsFor(snapshot)));
  const image = `assets/headshots/${NEWCOMER}.jpg`;
  fs.writeFileSync(path.join(dir, image), IMAGE_BYTES);
  fs.writeFileSync(path.join(dir, 'assets', 'headshots.json'), JSON.stringify({ [NEWCOMER]: { ...headshotsFor(snapshot)[NEWCOMER], image } }));
  const envFile = path.join(root, 'portal.env');
  const pem = SIGNING_KEY.export({ type: 'pkcs8', format: 'pem' }).trim().replaceAll('\n', '\\n');
  fs.writeFileSync(envFile, [
    'MUX_TOKEN_ID=sampletokenid', 'MUX_TOKEN_SECRET=sampletokensecret',
    `NEXT_PUBLIC_SUPABASE_URL=${STORAGE_ORIGIN}`, 'SUPABASE_SERVICE_ROLE_KEY=sample-service-key',
    `MUX_SIGNING_KEY_ID=${KEY_ID}`, `MUX_SIGNING_PRIVATE_KEY=${pem}`, '',
  ].join('\n'));
  const hosts = fakeHosts(sampleAssets(snapshot));
  const reencode = (source) => ({
    bytes: CLEAN_JPEG, sha256: sha256(CLEAN_JPEG), width: 1280, height: 1600, quality: 82,
    source_sha256: sha256(fs.readFileSync(source)), source_had_location: false,
  });
  const opts = { env: { CV_PUBLIC_2026_OUTPUT_ROOT: root }, fetchImpl: hosts.fetchImpl, now: NOW, newId: counter(), newNonce: () => NONCE, reencode };
  const publish = (op) => path.join(dir, 'publish', op);
  return { root, dir, snapshot, envFile, hosts, opts, publish, at: (now) => ({ ...opts, now }) };
}

// Runs one command and returns what it printed.
export async function run(t, argv, opts) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  try {
    await main(argv, opts);
  } finally {
    t.mock.restoreAll();
  }
  return lines;
}

export const stagePlan = (s) => readJson(path.join(s.publish(RUN), 'plan.json'));
export const journalOf = (s, op) => readJournal(BATCH, `publish/${op}/journal.jsonl`, s.opts);
export const proofText = (proof) => `ERROR:  cv-dry-run-ok ${proof}\nCONTEXT:  PL/pgSQL function inline_code_block line 90 at RAISE`;

// The public video IDs the journal says were made, by staged item.
export const madeIds = (s) => Object.fromEntries(objectsOf(journalOf(s, RUN)).filter((o) => o.object === 'playback' && o.state === 'created').map((o) => [o.item_id, o.playback_id]));

// What the session passes back after running one person's dry run.
export const proofFor = (plan, person) => proofText(stageDryRunSql(plan, person).proof);

// The plan, and the proof of the first person's dry run.
export async function planAndProve(t, s) {
  const lines = await run(t, ['stage-plan', '--batch', BATCH, '--staged-by', 'Sample Stager'], s.opts);
  const plan = stagePlan(s);
  return { lines, plan, proof: proofFor(plan, plan.people[0].participant_id) };
}

export const prepare = (t, s, extra = []) => run(t, ['stage-prepare', '--batch', BATCH, '--run', RUN, '--env-file', s.envFile, ...extra], s.opts);
export const confirm = (t, s, person, readBack) => run(t, ['stage-confirm', '--batch', BATCH, '--run', RUN, '--person', person, '--read-back', readBack], s.opts);
export const expectedFor = (s, plan, person) => stageWriteSql(plan, person, madeIds(s)).expected;

// Staging done; the snapshot the session takes next, with every item staged at STAGED_AT.
export async function stagedBatch(t) {
  const s = setup();
  const { plan, proof } = await planAndProve(t, s);
  await prepare(t, s, ['--proof', proof]);
  await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING));
  await prepare(t, s, ['--proof', proofFor(plan, NEWCOMER)]);
  await confirm(t, s, NEWCOMER, expectedFor(s, plan, NEWCOMER));
  const snapshot = later(s.snapshot, '2026-12-01T12:20:00Z', (next) => {
    next.public_state.staged = stagedRows(plan, { stagedAt: STAGED_AT, playbacks: madeIds(s) });
  });
  saveSnapshot(s.dir, snapshot);
  return { s, plan, snapshot };
}
