// The publishing commands end to end, with the session's part played by the test: it "runs" each
// SQL file by handing back the proof or read-back the plan says the database would give. The
// video host and the public bucket are fakes that answer from memory, and everything is written
// to a temporary output folder. Made-up people, clips, keys and ids only. The same SQL runs
// against the real migration in tests/public-2026-publish-db.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/public-2026/cli.mjs';
import { goLiveSql } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { readJournal, objectsOf } from '../scripts/public-2026/lib/journal.mjs';
import { captureLabel } from '../scripts/public-2026/lib/snapshot.mjs';
import { EMPTY_READ_BACK, sha256Hex } from '../scripts/public-2026/lib/sql.mjs';
import { stageDryRunSql, stageWriteSql, withdrawalSql } from '../scripts/public-2026/lib/stage-plan.mjs';
import { takedownSql } from '../scripts/public-2026/lib/takedown-plan.mjs';
import {
  IMAGE_BYTES,
  N3,
  NEWCOMER,
  NOW,
  RETURNING,
  RG,
  baseInputs,
  baseProposals,
  baseSnapshot,
  headshotsFor,
  transcriptsFor,
} from './public-2026-packet-world.mjs';
import { CLEAN_JPEG, NONCE, STORAGE_ORIGIN, applyGoLive, counter, fakeHosts, later, sampleAssets, sha256, stagedRows } from './public-2026-publish-world.mjs';

const BATCH = 'pilot';
const RUN = 'cv-stage-2026-12-01-pilot-001';
const STAGED_AT = '2026-12-01T12:10:00Z';
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function saveSnapshot(dir, snapshot) {
  const text = JSON.stringify(snapshot);
  const label = captureLabel(snapshot);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.json`), text);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.stamp.json`), JSON.stringify({ snapshot_sha256: sha256Hex(text) }));
}

// A temporary output folder laid out as the earlier commands leave it, an env file with made-up
// keys, and the fake hosts.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-publish-cli-'));
  const dir = path.join(root, BATCH);
  fs.mkdirSync(path.join(dir, 'assets', 'headshots'), { recursive: true, mode: 0o700 });
  const snapshot = baseSnapshot();
  saveSnapshot(dir, snapshot);
  fs.writeFileSync(path.join(root, 'inputs.json'), JSON.stringify(baseInputs()));
  fs.writeFileSync(path.join(dir, 'proposals.json'), JSON.stringify(baseProposals()));
  fs.writeFileSync(path.join(dir, 'assets', 'transcripts.json'), JSON.stringify(transcriptsFor(snapshot)));
  const image = `assets/headshots/${NEWCOMER}.jpg`;
  fs.writeFileSync(path.join(dir, image), IMAGE_BYTES);
  fs.writeFileSync(path.join(dir, 'assets', 'headshots.json'), JSON.stringify({ [NEWCOMER]: { ...headshotsFor(snapshot)[NEWCOMER], image } }));
  const envFile = path.join(root, 'portal.env');
  fs.writeFileSync(envFile, [
    'MUX_TOKEN_ID=sampletokenid', 'MUX_TOKEN_SECRET=sampletokensecret',
    `NEXT_PUBLIC_SUPABASE_URL=${STORAGE_ORIGIN}`, 'SUPABASE_SERVICE_ROLE_KEY=sample-service-key', '',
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

async function run(t, argv, opts) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  try {
    await main(argv, opts);
  } finally {
    t.mock.restoreAll();
  }
  return lines;
}

const stagePlan = (s) => readJson(path.join(s.publish(RUN), 'plan.json'));
const journalOf = (s, op) => readJournal(BATCH, `publish/${op}/journal.jsonl`, s.opts);
const proofText = (proof) => `ERROR:  cv-dry-run-ok ${proof}\nCONTEXT:  PL/pgSQL function inline_code_block line 90 at RAISE`;

// The public video IDs the journal says were made, by staged item.
const madeIds = (s) => Object.fromEntries(objectsOf(journalOf(s, RUN)).filter((o) => o.object === 'playback' && o.state === 'created').map((o) => [o.item_id, o.playback_id]));

async function planAndProve(t, s) {
  const lines = await run(t, ['stage-plan', '--batch', BATCH, '--staged-by', 'Sample Stager'], s.opts);
  const plan = stagePlan(s);
  return { lines, plan, proof: proofText(stageDryRunSql(plan).proof) };
}

const prepare = (t, s, extra = []) => run(t, ['stage-prepare', '--batch', BATCH, '--run', RUN, '--env-file', s.envFile, ...extra], s.opts);
const confirm = (t, s, person, readBack) => run(t, ['stage-confirm', '--batch', BATCH, '--run', RUN, '--person', person, '--read-back', readBack], s.opts);
const expectedFor = (s, plan, person) => stageWriteSql(plan, person, madeIds(s)).expected;

test('staging goes one person at a time: proof, video IDs and headshot, write, read-back', async (t) => {
  const s = setup();
  const { lines, plan, proof } = await planAndProve(t, s);
  assert.equal(lines[0], `staging run ${RUN} planned`);
  assert.equal(lines[1], '  2 people: 1 profile, 1 headshot, 5 clips');
  assert.ok(lines.some((line) => line.includes(`cv-dry-run-ok ${NONCE}:7`)));
  const shot = plan.people[1].items.find((item) => item.item_kind === 'headshot');
  assert.deepEqual(fs.readFileSync(path.join(s.dir, shot.file)), CLEAN_JPEG);
  assert.ok(fs.existsSync(path.join(s.publish(RUN), 'dry-run.sql')));
  assert.deepEqual(s.hosts.calls, [], 'planning calls nothing outside');

  await assert.rejects(() => prepare(t, s), /not proved yet/);
  await assert.rejects(() => prepare(t, s, ['--proof', proofText(`${NONCE}:6`)]), /not the proof this plan's dry run raises/);
  const first = await prepare(t, s, ['--proof', proof]);
  assert.equal(first[0], 'Robin Returning: 2 public video IDs made, 0 headshots stored');
  assert.deepEqual(s.hosts.calls, [
    'GET mux /video/v1/assets/asset1', 'GET mux /video/v1/assets/asset2',
    'POST mux /video/v1/assets/asset1/playback-ids', 'POST mux /video/v1/assets/asset2/playback-ids',
  ]);
  assert.ok(fs.readFileSync(path.join(s.publish(RUN), 'write-01.sql'), 'utf8').includes("E'madepublic1'"));

  await assert.rejects(() => confirm(t, s, RETURNING, 'ee'.repeat(32)), /not what the plan says/);
  const done = await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING));
  assert.deepEqual(done, ['Robin Returning is staged: clip, clip', `  1 person to go: stage-prepare --batch ${BATCH} --run ${RUN} --env-file <portal env file>`]);
  assert.deepEqual(await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING)), ['Robin Returning was confirmed already']);

  const second = await prepare(t, s);
  assert.equal(second[0], 'Nell Newcomer: 3 public video IDs made, 1 headshot stored');
  assert.deepEqual(s.hosts.files.get(shot.headshot_path), CLEAN_JPEG);
  const last = await confirm(t, s, NEWCOMER, expectedFor(s, plan, NEWCOMER));
  assert.equal(last[1], `  everyone in ${RUN} is staged; the private preview shows them`);
  assert.deepEqual(await prepare(t, s), [`everyone in ${RUN} is staged or undone`]);
  await assert.rejects(() => run(t, ['stage-undo', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--env-file', s.envFile], s.opts), /was confirmed\. To take it back, withdraw/);
});

test('a call that never answered stops the run until the undo proves nothing was written and removes what was made', async (t) => {
  const s = setup();
  const { proof } = await planAndProve(t, s);
  s.hosts.trouble = (call) => (call === 'POST mux /video/v1/assets/asset2/playback-ids' ? 'lost' : null);
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /Whether a video ID was made is not known: run stage-undo/);
  s.hosts.trouble = () => null;
  assert.deepEqual(s.hosts.assets.asset2.playback_ids.map((entry) => entry.policy), ['signed', 'public'], 'the host made it anyway');
  await assert.rejects(() => prepare(t, s), /never answered\. Run stage-undo/);

  const undo = ['stage-undo', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--env-file', s.envFile];
  const ask = await run(t, undo, s.opts);
  assert.match(ask[0], /absence-01\.sql through the connector, then pass its read_back value with --absent/);
  await assert.rejects(() => run(t, [...undo, '--absent', 'ee'.repeat(32)], s.opts), /are in the table, so the write went through/);
  const undone = await run(t, [...undo, '--absent', EMPTY_READ_BACK], s.opts);
  assert.deepEqual(undone, ['Robin Returning: undone; 2 outside objects removed']);
  assert.deepEqual(s.hosts.assets.asset1.playback_ids, [{ id: 'playback1', policy: 'signed' }]);
  assert.deepEqual(s.hosts.assets.asset2.playback_ids, [{ id: 'playback2', policy: 'signed' }]);
  await assert.rejects(() => confirm(t, s, RETURNING, 'ee'.repeat(32)), /was undone in this run/);

  const next = await prepare(t, s);
  assert.equal(next[0], 'Nell Newcomer: 3 public video IDs made, 1 headshot stored', 'the run goes on with the next person');
});

test('nothing is made when an asset has a public ID nothing accounts for, or the headshot copy changed', async (t) => {
  const s = setup();
  const { plan, proof } = await planAndProve(t, s);
  s.hosts.assets.asset1.playback_ids.push({ id: 'stray1', policy: 'public' });
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /1 public video id that no staged or live row accounts for\. Nothing was made for Robin Returning/);
  assert.equal(s.hosts.calls.filter((call) => call.startsWith('POST')).length, 0);
  s.hosts.assets.asset1.playback_ids.pop();
  await prepare(t, s);
  await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING));
  fs.writeFileSync(path.join(s.dir, plan.people[1].items.find((item) => item.item_kind === 'headshot').file), Buffer.concat([CLEAN_JPEG, Buffer.from([0])]));
  await assert.rejects(() => prepare(t, s), /public headshot copy for Nell Newcomer changed after the plan was made\. Nothing was made/);
});

// Staging done; the snapshot the session takes next, with every item staged at STAGED_AT.
async function stagedBatch(t) {
  const s = setup();
  const { plan, proof } = await planAndProve(t, s);
  await prepare(t, s, ['--proof', proof]);
  await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING));
  await prepare(t, s);
  await confirm(t, s, NEWCOMER, expectedFor(s, plan, NEWCOMER));
  const snapshot = later(s.snapshot, '2026-12-01T12:20:00Z', (next) => {
    next.public_state.staged = stagedRows(plan, { stagedAt: STAGED_AT, playbacks: madeIds(s) });
  });
  saveSnapshot(s.dir, snapshot);
  return { s, plan, snapshot };
}

test('the go-live: brief, plan with a hold, dry run, write, and the held clip\'s video ID removed after', async (t) => {
  const { s, plan } = await stagedBatch(t);
  const opts = s.at('2026-12-01T12:21:00Z');
  const brief = await run(t, ['go-live-brief', '--batch', BATCH], opts);
  assert.equal(brief[1], '  7 items would go live with a yes, 0 would stay staged');
  assert.match(fs.readFileSync(path.join(s.dir, 'go-live-brief-20261201T122000Z.md'), 'utf8'), /## Would go live with a yes \(7\)/);

  const words = path.join(s.root, 'words.txt');
  fs.writeFileSync(words, 'Yes, take it live, but hold the group clip.\n');
  const planned = await run(t, ['go-live-plan', '--batch', BATCH, '--approved-by', 'Sample Approver', '--approved-at', '2026-12-01T12:15:00Z',
    '--words-file', words, '--run-by', 'Sample Runner', '--hold', `clip:${RG}`], opts);
  const op = /^go-live (go-live-\S+) planned: 1 profile, 1 headshot, 4 clips$/.exec(planned[0])[1];
  assert.equal(planned[1], '  held, to be withdrawn: Robin Returning, clip "Three people, one price"');
  const goLive = readJson(path.join(s.publish(op), 'plan.json'));
  assert.equal(goLive.approved_words, 'Yes, take it live, but hold the group clip.');

  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(goLiveSql(goLive, { dryRun: true }).proof)], opts);
  const readBack = goLiveSql(goLive).expected;
  await assert.rejects(() => run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', readBack], opts), /--env-file is needed to remove 1 outside object/);
  const rg = plan.people[0].items.find((item) => item.format_id === RG);
  assert.equal(s.hosts.assets.asset2.playback_ids.some((entry) => entry.id === madeIds(s)[rg.id]), true);
  const confirmed = await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', readBack, '--env-file', s.envFile], opts);
  assert.deepEqual(confirmed, ['  1 outside object removed', 'go-live confirmed: 1 profile, 1 headshot, 4 clips published; 1 held and withdrawn']);
  assert.equal(s.hosts.assets.asset2.playback_ids.some((entry) => entry.id === madeIds(s)[rg.id]), false);
  await assert.rejects(() => run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', 'x'], opts), /written and confirmed already/);
});

test('a withdrawal before the go-live removes the item\'s video ID once its read-back proves it', async (t) => {
  const { s, plan } = await stagedBatch(t);
  const opts = s.at('2026-12-01T12:21:00Z');
  const n3 = plan.people[1].items.find((item) => item.format_id === N3);
  const planned = await run(t, ['withdraw-plan', '--batch', BATCH, '--item', n3.id, '--reason', 'owner changed their mind', '--by', 'Sample Owner'], opts);
  const op = /^withdrawal (withdraw-\S+) planned: 1 staged item$/.exec(planned[0])[1];
  const withdrawal = readJson(path.join(s.publish(op), 'plan.json'));
  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(withdrawalSql(withdrawal, { dryRun: true }).proof)], opts);
  const confirmed = await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', withdrawalSql(withdrawal).expected, '--env-file', s.envFile], opts);
  assert.deepEqual(confirmed, ['  1 outside object removed', 'withdrawal confirmed: 1 staged item withdrawn']);
  assert.deepEqual(s.hosts.assets.asset5.playback_ids, [{ id: 'playback5', policy: 'signed' }]);
});

test('a takedown stops the clips playing first, then writes, then removes the headshot file', async (t) => {
  const { s, snapshot } = await stagedBatch(t);
  const goLive = {
    go_live_id: '60000000-0000-4000-8000-000000000001', approved_by: 'Sample Approver', approved_at: '2026-12-01T12:15:00Z',
    recorded_by: 'Sample Runner', published_by: 'Sample Runner', held: [],
    items: snapshot.public_state.staged.map((row) => ({ id: row.id, content_sha256: row.content_sha256 })),
  };
  saveSnapshot(s.dir, later(applyGoLive(snapshot, goLive, { publishedAt: '2026-12-01T12:22:00Z' }), '2026-12-01T12:30:00Z'));
  const opts = s.at('2026-12-01T12:31:00Z');
  const planned = await run(t, ['takedown-plan', '--batch', BATCH, '--person', NEWCOMER, '--reason', 'participant_request', '--by', 'Sample Owner'], opts);
  const op = /^takedown (takedown-\S+) planned \(reason: participant_request:a0000000-0000-4000-8000-000000000002\)$/.exec(planned[0])[1];
  assert.ok(planned.includes('  headshot of Nell Newcomer'));
  assert.ok(planned.includes('  profile row put back: name, role, company, bio_summary, hero_quote, expertise_tags, visibility'));
  const takedown = readJson(path.join(s.publish(op), 'plan.json'));
  const prove = ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(takedownSql(takedown, { dryRun: true }).proof)];
  await assert.rejects(() => run(t, prove, opts), /--env-file is required/);
  const prepared = await run(t, [...prove, '--env-file', s.envFile], opts);
  assert.equal(prepared[0], '  3 public video IDs deleted at the video host');
  for (const asset of ['asset3', 'asset4', 'asset5']) assert.equal(s.hosts.assets[asset].playback_ids.length, 1);
  assert.equal(s.hosts.files.size, 1, 'the headshot stays until the write is proved');
  const confirmed = await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', takedownSql(takedown).expected, '--env-file', s.envFile], opts);
  assert.deepEqual(confirmed, ['  1 outside object removed', 'takedown confirmed: 3 clips, 1 headshot taken down']);
  assert.equal(s.hosts.files.size, 0);
});
