// The publishing commands end to end, with the session's part played by the test: it "runs" each
// SQL file by handing back the proof or read-back the plan says the database would give. The
// video host and the public bucket are fakes that answer from memory, and everything is written
// to a temporary output folder. Made-up people, clips, keys and ids only. The same SQL runs
// against the real migration in tests/public-2026-publish-db.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { goLiveSql } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { EMPTY_READ_BACK } from '../scripts/public-2026/lib/sql.mjs';
import { stageDryRunSql, withdrawalSql } from '../scripts/public-2026/lib/stage-plan.mjs';
import { takedownSql } from '../scripts/public-2026/lib/takedown-plan.mjs';
import { readPreviewLink, verifyPreviewLink } from '../lib/preview-token.ts';
import { GUEST, N3, NEWCOMER, NOW, RETURNING, RG, ROW_2025, ROW_NEWCOMER } from './public-2026-packet-world.mjs';
import {
  BATCH,
  RUN,
  confirm,
  expectedFor,
  madeIds,
  planAndProve,
  prepare,
  proofFor,
  proofText,
  readJson,
  run,
  saveSnapshot,
  setup,
  stagedBatch,
} from './public-2026-publish-flow.mjs';
import { CLEAN_JPEG, NONCE, applyGoLive, later } from './public-2026-publish-world.mjs';

test('staging goes one person at a time: their dry run, video IDs and headshot, write, read-back', async (t) => {
  const s = setup();
  const { lines, plan, proof } = await planAndProve(t, s);
  assert.equal(lines[0], `staging run ${RUN} planned`);
  assert.equal(lines[1], '  2 people: 1 profile, 1 headshot, 5 clips, 0 quotes');
  // Each person has a dry run of their own, small enough for the connector (decision 24). Its
  // proof is never printed, so it cannot be passed back without running it.
  assert.deepEqual(lines.slice(-2), [
    `  next: run ${path.join(s.publish(RUN), 'dry-run-01.sql')} through the connector, the dry run for Robin Returning. It must fail with an error that starts "cv-dry-run-ok".`,
    `  then: stage-prepare --batch ${BATCH} --run ${RUN} --env-file <portal env file> --proof "<that error text>"`,
  ]);
  const proofs = plan.people.map((person) => stageDryRunSql(plan, person.participant_id).proof);
  assert.equal(new Set(proofs).size, 2, 'each person has their own proof');
  assert.ok(proofs.every((one) => !one.startsWith(NONCE) && lines.every((line) => !line.includes(one))));
  assert.ok(lines.every((line) => !line.includes(NONCE)));
  const shot = plan.people[1].items.find((item) => item.item_kind === 'headshot');
  assert.deepEqual(fs.readFileSync(path.join(s.dir, shot.file)), CLEAN_JPEG);
  assert.deepEqual(['dry-run-01.sql', 'dry-run-02.sql', 'dry-run.sql'].map((name) => fs.existsSync(path.join(s.publish(RUN), name))), [true, true, false]);
  assert.deepEqual(s.hosts.calls, [], 'planning calls nothing outside');

  await assert.rejects(() => prepare(t, s), /the dry run for Robin Returning is not proved yet: run publish\/\S+\/dry-run-01\.sql through the connector/);
  await assert.rejects(() => prepare(t, s, ['--proof', proofText(`${NONCE}:2`)]), /not the proof the dry run for Robin Returning raises\. Run publish\/\S+\/dry-run-01\.sql again/);
  await assert.rejects(() => prepare(t, s, ['--proof', proofFor(plan, NEWCOMER)]), /not the proof the dry run for Robin Returning raises/, 'another person\'s proof is not theirs');
  assert.deepEqual(s.hosts.calls, [], 'nothing is called before their dry run is proved');
  const first = await prepare(t, s, ['--proof', proof]);
  assert.equal(first[0], 'Robin Returning: 2 public video IDs made, 0 headshots stored');
  assert.deepEqual(s.hosts.calls, [
    'GET mux /video/v1/assets/asset1', 'GET mux /video/v1/assets/asset2',
    'POST mux /video/v1/assets/asset1/playback-ids', 'POST mux /video/v1/assets/asset2/playback-ids',
  ]);
  assert.ok(fs.readFileSync(path.join(s.publish(RUN), 'write-01.sql'), 'utf8').includes("E'madepublic1'"));

  await assert.rejects(() => confirm(t, s, RETURNING, 'ee'.repeat(32)), /not what the plan says/);
  const done = await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING));
  assert.deepEqual(done, [
    'Robin Returning is staged: clip, clip',
    '  1 person to go',
    `  next: run ${path.join(s.publish(RUN), 'dry-run-02.sql')} through the connector, the dry run for Nell Newcomer. It must fail with an error that starts "cv-dry-run-ok".`,
    `  then: stage-prepare --batch ${BATCH} --run ${RUN} --env-file <portal env file> --proof "<that error text>"`,
  ]);
  assert.deepEqual(await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING)), ['Robin Returning was confirmed already']);
  await assert.rejects(() => confirm(t, s, NEWCOMER, 'ee'.repeat(32)), new RegExp(`${RUN} was never prepared for Nell Newcomer`));

  // The next person's dry run is theirs to prove; the first person's proof does not carry over.
  const madeBefore = s.hosts.made;
  await assert.rejects(() => prepare(t, s), /the dry run for Nell Newcomer is not proved yet: run publish\/\S+\/dry-run-02\.sql/);
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /not the proof the dry run for Nell Newcomer raises/);
  assert.equal(s.hosts.made, madeBefore, 'nothing is made for them before their dry run is proved');
  const second = await prepare(t, s, ['--proof', proofFor(plan, NEWCOMER)]);
  assert.equal(second[0], 'Nell Newcomer: 3 public video IDs made, 1 headshot stored');
  assert.deepEqual(s.hosts.files.get(shot.headshot_path), CLEAN_JPEG);
  const last = await confirm(t, s, NEWCOMER, expectedFor(s, plan, NEWCOMER));
  assert.equal(last[1], `  everyone in ${RUN} is staged; the private preview shows them`);
  assert.deepEqual(await prepare(t, s), [`everyone in ${RUN} is staged or undone`]);
  await assert.rejects(() => run(t, ['stage-undo', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--env-file', s.envFile], s.opts), /was confirmed\. To take it back, withdraw/);
});

test('a call that never answered stops the run until the undo proves nothing was written and removes what was made', async (t) => {
  const s = setup();
  const { plan, proof } = await planAndProve(t, s);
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

  const next = await prepare(t, s, ['--proof', proofFor(plan, NEWCOMER)]);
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
  await assert.rejects(() => prepare(t, s, ['--proof', proofFor(plan, NEWCOMER)]), /public headshot copy for Nell Newcomer changed after the plan was made\. Nothing was made/);
});

test('the brief says how many people are still in review, whose items all stay staged', async (t) => {
  const { s } = await stagedBatch(t);
  const file = path.join(s.root, 'inputs.json');
  const inputs = readJson(file);
  delete inputs.people[NEWCOMER].review;
  fs.writeFileSync(file, JSON.stringify(inputs));
  const brief = await run(t, ['go-live-brief', '--batch', BATCH], s.at('2026-12-01T12:21:00Z'));
  assert.deepEqual(brief.slice(1), [
    '  2 items would go live with a yes, 5 would stay staged',
    '  1 person still in review (decision 40): everything of theirs stays staged',
  ]);
  const text = fs.readFileSync(path.join(s.dir, 'go-live-brief-20261201T122000Z.md'), 'utf8');
  assert.match(text, /- Nell Newcomer: not finished: the owner has not cleared their page;/);
});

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
  const op = /^go-live (go-live-\S+) planned: 1 profile, 1 headshot, 4 clips, 0 quotes$/.exec(planned[0])[1];
  assert.equal(planned[1], '  held, to be withdrawn: Robin Returning, clip "Three people, one price"');
  const goLive = readJson(path.join(s.publish(op), 'plan.json'));
  assert.equal(goLive.approved_words, 'Yes, take it live, but hold the group clip.');

  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(goLiveSql(goLive, { dryRun: true }).proof)], opts);
  const readBack = goLiveSql(goLive).expected;
  await assert.rejects(() => run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', readBack], opts), /--env-file is needed to remove 1 outside object/);
  const rg = plan.people[0].items.find((item) => item.format_id === RG);
  assert.equal(s.hosts.assets.asset2.playback_ids.some((entry) => entry.id === madeIds(s)[rg.id]), true);
  const confirmed = await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', readBack, '--env-file', s.envFile], opts);
  assert.deepEqual(confirmed, ['  1 outside object removed', 'go-live confirmed: 1 profile, 1 headshot, 4 clips, 0 quotes published; 1 held and withdrawn']);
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
  assert.deepEqual(confirmed, ['  1 outside object removed', 'takedown confirmed: 3 clips, 1 headshot, 0 quotes taken down']);
  assert.equal(s.hosts.files.size, 0);
});

test('the owner\'s preview link is saved to a private file, never printed, and the site accepts it', async (t) => {
  const s = setup();
  const env = path.join(s.root, 'site.env');
  const secret = 'sample-preview-setting-made-up-for-tests';
  fs.writeFileSync(env, `STAGED_PREVIEW_SECRET=${secret}\n`);
  const args = ['preview-link', '--batch', BATCH, '--site', 'https://voices.sample.test', '--env-file', env];
  const lines = await run(t, [...args, '--days', '2'], s.opts);
  const file = path.join(s.dir, 'preview-link-20261201T120500Z.txt');
  assert.equal(lines[0], `preview link saved in ${file}; it works until 2026-12-03T12:05:00.000Z`);
  assert.ok(lines.every((line) => !line.includes('sig=') && !line.includes(secret)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const link = new URL(fs.readFileSync(file, 'utf8').trim());
  assert.equal(`${link.origin}${link.pathname}`, 'https://voices.sample.test/api/preview');
  assert.equal(await verifyPreviewLink(secret, link.searchParams.get('exp'), link.searchParams.get('sig'), Date.parse(NOW)), true);
  assert.equal(await verifyPreviewLink(`${secret}-changed`, link.searchParams.get('exp'), link.searchParams.get('sig'), Date.parse(NOW)), false);
  await assert.rejects(() => run(t, [...args, '--days', '15'], s.opts), /--days is a whole number from 1 to 14/);
  await assert.rejects(() => run(t, ['preview-link', '--batch', BATCH, '--site', 'https://voices.sample.test/api', '--env-file', env], s.opts), /--site is the site's address alone/);
  fs.writeFileSync(env, 'STAGED_PREVIEW_SECRET=too-short\n');
  await assert.rejects(() => run(t, args, s.opts), /the preview setting is missing or too short/);
});

test("a leader's preview link is for them alone, opens on their page and lasts a week", async (t) => {
  const { s } = await stagedBatch(t);
  const env = path.join(s.root, 'site.env');
  const secret = 'sample-preview-setting-made-up-for-tests';
  fs.writeFileSync(env, `STAGED_PREVIEW_SECRET=${secret}\n`);
  const args = ['preview-link', '--batch', BATCH, '--site', 'https://voices.sample.test', '--env-file', env];
  // A leader's link is made from a fresh snapshot: this one was taken at 12:20.
  const opts = s.at('2026-12-01T12:21:00Z');
  const lines = await run(t, [...args, '--person', NEWCOMER], opts);
  const file = path.join(s.dir, 'preview-link-20261201T122100Z-sample-0002.txt');
  assert.deepEqual(lines, [
    `preview link saved in ${file}; it works until 2026-12-08T12:21:00.000Z`,
    '  for one leader: it opens on /leaders/sample-0002 and shows their own staged items, and nothing else staged.',
    '  it goes in the email the owner approves (decision 40). Changing STAGED_PREVIEW_SECRET on the site ends it, with every other link.',
    '  after each deploy of the site, open it again.',
  ]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const link = new URL(fs.readFileSync(file, 'utf8').trim());
  assert.equal(`${link.origin}${link.pathname}`, 'https://voices.sample.test/api/preview');
  assert.deepEqual([...link.searchParams.keys()], ['exp', 'sig', 'who', 'to']);
  assert.equal(link.searchParams.get('to'), '/leaders/sample-0002');
  const [exp, sig, who] = ['exp', 'sig', 'who'].map((name) => link.searchParams.get(name));
  assert.equal(who, ROW_NEWCOMER);
  const at = Date.parse('2026-12-01T12:21:00Z');
  assert.deepEqual(await readPreviewLink(secret, exp, sig, who, at), { kind: 'leader', leaderId: ROW_NEWCOMER });
  assert.equal(await readPreviewLink(secret, exp, sig, null, at), null, 'never a link to everything staged');
  assert.equal(await readPreviewLink(secret, exp, sig, ROW_2025, at), null);

  // Someone returning lands on the page they already have; --days still sets how long it lasts.
  const returning = await run(t, [...args, '--person', RETURNING, '--days', '2'], opts);
  assert.equal(returning[0], `preview link saved in ${path.join(s.dir, 'preview-link-20261201T122100Z-robin-returning.txt')}; it works until 2026-12-03T12:21:00.000Z`);

  // Nobody can be sent a link to a page with nothing of theirs staged, or by anything but their id.
  await assert.rejects(() => run(t, [...args, '--person', GUEST], opts), /nothing of theirs is staged in the latest snapshot/);
  await assert.rejects(() => run(t, [...args, '--person', 'Nell Newcomer'], opts), /--person is their participant id/);
  await assert.rejects(() => run(t, [...args, '--person', NEWCOMER.toUpperCase()], opts), /--person is their participant id/);
  // An old snapshot may no longer say what is staged.
  await assert.rejects(() => run(t, [...args, '--person', NEWCOMER], s.at('2026-12-01T12:40:00Z')), /the snapshot is 20 minutes old/);
});
