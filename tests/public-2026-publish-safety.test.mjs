// The safeguards a review of the publishing tools asked for, one test each: a lead quote goes
// live only with the clip it comes from, a takedown never brings back a quote whose clip is down,
// a request to take something down keeps what was named off staging until the owner says so, every
// write has a run-by time and the go-live refuses a profile row that moved, a run that stopped
// part way finishes what is missing, one command runs at a time, an unanswered call is waited
// for, a proof belongs to one plan and one dry run, someone new goes private with their last
// clip, verify and the audit check what the portal holds now, and the preview's key is written
// with its own command. Made-up people, clips, keys and ids only. The SQL runs against the real
// migration in tests/public-2026-publish-db.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/public-2026/cli.mjs';
import { STAGED_TAKEDOWN_PREFIX, evaluate } from '../scripts/public-2026/lib/eligibility.mjs';
import { buildGoLive, goLiveSql } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { stagingContent } from '../scripts/public-2026/lib/packet.mjs';
import { previewAccessSql } from '../scripts/public-2026/lib/preview-access.mjs';
import { EMPTY_READ_BACK, RUN_BY_MS, readBackOf, runByTime, sha256Hex } from '../scripts/public-2026/lib/sql.mjs';
import { buildWithdrawal, withdrawalSql } from '../scripts/public-2026/lib/stage-plan.mjs';
import { buildTakedown, takedownSql } from '../scripts/public-2026/lib/takedown-plan.mjs';
import { auditFindings, runChecks, verifyChecks } from '../scripts/public-2026/lib/verify.mjs';
import { GUEST, N1, N2, N3, N4, NEWCOMER, R1, RETURNING, RG, ROW_NEWCOMER } from './public-2026-packet-world.mjs';
import {
  BATCH,
  RUN,
  confirm,
  expectedFor,
  journalOf,
  planAndProve,
  prepare,
  proofText,
  readJson,
  run,
  setup,
  stagedBatch,
} from './public-2026-publish-flow.mjs';
import {
  CLEAN_JPEG,
  HEADSHOT_NAME,
  NONCE,
  SITE_ORIGIN,
  STORAGE_ORIGIN,
  applyGoLive,
  itemsOf,
  later,
  stageWorld,
  stagedRows,
} from './public-2026-publish-world.mjs';

const STAGED_AT = '2026-12-01T12:10:00Z';
const APPROVED = '2026-12-01T12:15:00Z';
const CAPTURE_2 = '2026-12-01T12:20:00Z';
const NOW_2 = '2026-12-01T12:21:00Z';
const PUBLISHED = '2026-12-01T12:22:00Z';
const CAPTURE_3 = '2026-12-01T12:30:00Z';
const NOW_3 = '2026-12-01T12:31:00Z';
const GO_LIVE = '60000000-0000-4000-8000-000000000001';
const TAKEDOWN = '70000000-0000-4000-8000-000000000001';

const itemFor = (plan, formatOrKind, participantId = NEWCOMER) => itemsOf(plan)
  .find((item) => item.person.participant_id === participantId && (item.format_id === formatOrKind || item.item_kind === formatOrKind));

// The sample batch staged: the snapshot after the plan's writes, taken at CAPTURE_2.
function staged(change) {
  const world = stageWorld();
  const snapshot = later(world.w.snapshot, CAPTURE_2, (s) => {
    s.public_state.staged = stagedRows(world.plan, { stagedAt: STAGED_AT });
    change?.(s);
  });
  return { ...world, snapshot };
}

const goLiveArgs = (world, extra = {}) => ({
  snapshot: world.snapshot, snapshotSha256: 'cd'.repeat(32), inputs: world.w.inputs, now: NOW_2, approvedBy: 'Sample Approver',
  approvedWords: 'Yes, take it live.', approvedAt: APPROVED, recordedBy: 'Sample Runner', publishedBy: 'Sample Runner',
  goLiveId: GO_LIVE, nonce: NONCE, ...extra,
});

// The sample batch live: what the go-live took went live at PUBLISHED; snapshot taken at CAPTURE_3.
function live({ holds = [], change } = {}) {
  const world = staged();
  const goLive = buildGoLive(goLiveArgs(world, { holds }));
  const snapshot = later(applyGoLive(world.snapshot, goLive, { publishedAt: PUBLISHED }), CAPTURE_3, change);
  return { ...world, goLive, snapshot };
}

const takedown = (world, target, extra = {}) => buildTakedown({
  snapshot: world.snapshot, target, reason: 'owner_request', by: 'Sample Owner', takedownId: TAKEDOWN, nonce: NONCE, now: NOW_3,
  names: { [RETURNING]: 'Robin Returning', [NEWCOMER]: 'Nell Newcomer', [GUEST]: 'Gus Guest' }, ...extra,
});

// What a confirmed takedown leaves in the database, applied to a snapshot.
function applyTakedown(snapshot, plan, at) {
  return later(snapshot, snapshot.captured_at, (next) => {
    const state = next.public_state;
    const down = new Set([...plan.clips, ...plan.headshots].map((row) => row.ledger_id));
    state.clips = state.clips.filter((clip) => !down.has(clip.ledger_id));
    for (const row of state.ledger) if (down.has(row.id)) Object.assign(row, { takedown_at: at, takedown_reason: plan.reason, takedown_by: plan.by });
    const leaders = new Map(next.site.leaders.map((leader) => [leader.id, leader]));
    for (const row of plan.leaders) Object.assign(leaders.get(row.leader_id), row.restore, { headshot_path: row.headshot_path_after });
    for (const item of plan.staged) {
      Object.assign(state.staged.find((row) => row.id === item.id), {
        status: 'withdrawn', status_at: at, withdrawn_reason: `${STAGED_TAKEDOWN_PREFIX}${plan.reason}`, withdrawn_by: plan.by,
      });
    }
  });
}

// Runs a command that must be refused; returns what it printed first and the error.
async function refused(t, argv, opts) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  try {
    await main(argv, opts);
  } catch (error) {
    return { lines, error };
  } finally {
    t.mock.restoreAll();
  }
  return assert.fail(`${argv[0]} was not refused`);
}

// The proposals without the person already staged or live, so a staging run is about them alone.
function proposalsFor(world, participantId) {
  const proposals = structuredClone(world.w.proposals);
  for (const id of Object.keys(proposals.people)) if (id !== participantId) delete proposals.people[id];
  return proposals;
}

const stageAgain = (world, snapshot, inputs, now) => stagingContent({
  evaluation: evaluate({ snapshot, inputs, now }), snapshot, inputs, proposals: proposalsFor(world, NEWCOMER),
  transcripts: world.w.transcripts, headshots: world.w.headshots, batchId: 'pilot',
});

const withRestage = (inputs, recordedAt) => {
  const next = structuredClone(inputs);
  next.people[NEWCOMER].restage = { reference: 'sample-restage-0002', recorded_at: recordedAt };
  return next;
};

// ---------------------------------------------------------------------------------------------
// A lead quote and the clip it comes from (R3-1, R3-2)
// ---------------------------------------------------------------------------------------------

test('a lead quote goes live only with the clip it comes from, and someone new only with a clip of theirs', () => {
  const world = staged();
  const n1 = itemFor(world.plan, N1);
  const profile = itemFor(world.plan, 'profile');
  assert.equal(profile.evidence.lead_quote.format_id, N1, 'the sample quote comes from N1');
  const quoteWhy = `its lead quote comes from the clip "${n1.title}", which is not going live with it; let that clip go live too, or stage the profile again with another quote`;
  const newWhy = 'they are new to the site, and their profile or headshot is not going live with them';

  // Holding the clip holds the profile, and with it everything of someone new.
  const held = buildGoLive(goLiveArgs(world, { holds: [`clip:${N1}`] }));
  assert.deepEqual(held.held.map((item) => item.id), [n1.id]);
  assert.deepEqual(held.items.map((item) => item.participant_id), [RETURNING, RETURNING]);
  assert.deepEqual(held.stays.find((stay) => stay.item_kind === 'profile').why, [quoteWhy, newWhy]);
  assert.ok(held.stays.filter((stay) => stay.item_kind !== 'profile').every((stay) => stay.why.includes(newWhy)));
  assert.doesNotMatch(goLiveSql(held).sql, new RegExp(profile.id));

  // The clip failing its check does the same.
  const changed = buildGoLive(goLiveArgs(staged((s) => { s.clips.find((clip) => clip.format_id === N1).manifest_sha256 = 'ef'.repeat(32); })));
  assert.ok(changed.stays.find((stay) => stay.id === n1.id).why.some((why) => why.startsWith('it does not qualify now')));
  assert.ok(changed.stays.find((stay) => stay.item_kind === 'profile').why.includes(quoteWhy));
  assert.deepEqual(changed.items.map((item) => item.participant_id), [RETURNING, RETURNING]);

  // Someone new goes public with at least one clip of theirs, even with a quote from nowhere.
  const noSource = staged((s) => { s.public_state.staged.find((row) => row.item_kind === 'profile').evidence.lead_quote = null; });
  const noClip = buildGoLive(goLiveArgs(noSource, { holds: [N1, N2, N3].map((format) => `clip:${format}`) }));
  assert.deepEqual(noClip.items.map((item) => item.participant_id), [RETURNING, RETURNING]);
  for (const kind of ['profile', 'headshot']) {
    assert.deepEqual(noClip.stays.find((stay) => stay.item_kind === kind).why, ['they are new to the site, and no clip of theirs is going live with them']);
  }

  // With the clip going, everything goes.
  const all = buildGoLive(goLiveArgs(world));
  assert.equal(all.stays.length, 0);
  assert.equal(all.items.length, 7);
});

test('a takedown never puts back a lead quote whose own clip is already down', () => {
  const world = live();
  const first = world.snapshot.public_state.staged.find((row) => row.item_kind === 'profile');
  const firstQuote = first.leader_values.hero_quote;
  assert.ok(firstQuote, 'the first profile set a quote');
  // A later profile gave a quote from the second clip.
  const second = {
    ...structuredClone(first),
    id: 'f0000000-0000-4000-8000-0000000000aa',
    leader_values: { hero_quote: 'A quote from the second clip' },
    evidence: { ...structuredClone(first.evidence), before: { hero_quote: firstQuote }, lead_quote: { format_id: N2, text: 'A quote from the second clip' } },
    staged_at: '2026-12-01T12:24:00Z',
    status_at: '2026-12-01T12:26:00Z',
  };
  const both = later(world.snapshot, CAPTURE_3, (s) => {
    s.public_state.staged.push(second);
    s.site.leaders.find((row) => row.id === ROW_NEWCOMER).hero_quote = second.leader_values.hero_quote;
  });

  // The first clip comes down: the newer quote is not its, so it stays.
  const n1Down = takedown({ ...world, snapshot: both }, { clip: N1 });
  assert.deepEqual(n1Down.leaders, []);
  const after = applyTakedown(both, n1Down, PUBLISHED);

  // Then the second: its quote goes, and the first quote does not come back, its clip being down.
  const n2Down = takedown({ ...world, snapshot: after }, { clip: N2 });
  assert.deepEqual(n2Down.leaders.map((row) => [row.leader_id, row.restore]), [[ROW_NEWCOMER, { hero_quote: null }]]);

  // While the first clip is still live, its quote is the one put back.
  const n2First = takedown({ ...world, snapshot: both }, { clip: N2 });
  assert.deepEqual(n2First.leaders.map((row) => row.restore), [{ hero_quote: firstQuote }]);
});

// ---------------------------------------------------------------------------------------------
// A request to take something down (R3-3, and decision 39 since 2026-12-07)
// ---------------------------------------------------------------------------------------------

test('a request for everything of theirs, made while it was only staged, keeps them off staging until the owner says so', () => {
  const world = staged();
  const request = takedown(world, { person: NEWCOMER }, { reason: 'participant_request', now: NOW_2 });
  assert.equal(request.reason, `participant_request:${NEWCOMER}`);
  assert.equal(request.staged.length, 5);
  assert.match(takedownSql(request).sql, new RegExp(`withdrawn_reason = E'${STAGED_TAKEDOWN_PREFIX}participant_request:${NEWCOMER}'`));

  const after = later(applyTakedown(world.snapshot, request, PUBLISHED), CAPTURE_3);
  const person = evaluate({ snapshot: after, inputs: world.w.inputs, now: NOW_3 }).people.find((item) => item.participant_id === NEWCOMER);
  assert.equal(person.ready_for_packet, false);
  assert.ok(person.reasons.includes('asked_for_takedown'));
  assert.ok(person.warnings.includes('asked_for_takedown'));
  const blocked = stageAgain(world, after, world.w.inputs, NOW_3);
  assert.ok(blocked.problems.some((problem) => problem.includes(`people ${NEWCOMER}: `) && problem.includes('asked_for_takedown')), blocked.problems.join('\n'));

  // A restage recorded before the request does not count; one after it does.
  assert.ok(stageAgain(world, after, withRestage(world.w.inputs, '2026-12-01T12:21:30Z'), NOW_3).problems.length > 0);
  const lifted = stageAgain(world, after, withRestage(world.w.inputs, '2026-12-01T12:25:00Z'), NOW_3);
  assert.deepEqual(lifted.problems, []);
  assert.deepEqual(lifted.people.map((item) => item.participant_id), [NEWCOMER]);
});

test('a request for everything of theirs that took live items down keeps them off staging too, and their group clips with them', () => {
  const world = live();
  const request = takedown(world, { person: NEWCOMER }, { reason: 'participant_request' });
  const after = later(applyTakedown(world.snapshot, request, '2026-12-01T12:32:00Z'), '2026-12-01T12:33:00Z');
  const evaluation = evaluate({ snapshot: after, inputs: world.w.inputs, now: '2026-12-01T12:34:00Z' });
  assert.ok(evaluation.people.find((item) => item.participant_id === NEWCOMER).reasons.includes('asked_for_takedown'));
  assert.ok(stageAgain(world, after, world.w.inputs, '2026-12-01T12:34:00Z').problems.some((problem) => problem.includes('asked_for_takedown')));
  assert.deepEqual(stageAgain(world, after, withRestage(world.w.inputs, '2026-12-01T12:33:30Z'), '2026-12-01T12:34:00Z').problems, []);

  // A guest who asked takes the group clip they are in off staging, though it is not theirs.
  const guest = takedown(world, { person: GUEST }, { reason: 'participant_request' });
  const down = later(applyTakedown(world.snapshot, guest, '2026-12-01T12:32:00Z'), '2026-12-01T12:33:00Z');
  const clips = evaluate({ snapshot: down, inputs: world.w.inputs, now: '2026-12-01T12:34:00Z' }).clips;
  assert.ok(clips.find((clip) => clip.format_id === RG).reasons.includes('on_camera_asked_for_takedown'));
  assert.equal(clips.find((clip) => clip.format_id === R1).reasons.includes('on_camera_asked_for_takedown'), false);
});

test('a request about one clip keeps that clip alone off staging, and the rest of theirs carries on', () => {
  const world = live();
  const request = takedown(world, { clip: N2 }, { reason: 'participant_request' });
  assert.equal(request.reason, 'participant_request');
  assert.deepEqual(request.clips.map((row) => row.format_id), [N2]);
  const after = later(applyTakedown(world.snapshot, request, '2026-12-01T12:32:00Z'), '2026-12-01T12:33:00Z');
  const evaluation = evaluate({ snapshot: after, inputs: world.w.inputs, now: '2026-12-01T12:34:00Z' });
  const person = evaluation.people.find((item) => item.participant_id === NEWCOMER);
  assert.deepEqual(person.reasons, []);
  assert.ok(person.warnings.includes('asked_for_takedown'));
  assert.deepEqual(evaluation.clips.find((clip) => clip.format_id === N2).reasons, ['taken_down_on_request', 'not_approved']);
  for (const formatId of [N1, N3, N4]) assert.ok(!evaluation.clips.find((clip) => clip.format_id === formatId).reasons.includes('taken_down_on_request'), formatId);

  // Proposed again, the clip is refused. Another clip of theirs is staged with no word from the owner.
  const proposing = (clip, quote) => {
    const proposals = proposalsFor(world, NEWCOMER);
    Object.assign(proposals.people[NEWCOMER], { clips: [clip], alternates: [], lead_quote: quote });
    return stagingContent({
      evaluation, snapshot: after, inputs: world.w.inputs, proposals, transcripts: world.w.transcripts, headshots: world.w.headshots, batchId: 'pilot',
    });
  };
  const again = proposing({ format_id: N2, title: 'Cash is a story about timing', topic_id: null }, { format_id: N2, text: 'Cash is a story about timing' });
  assert.ok(again.problems.some((problem) => problem.includes(`clips ${N2}: taken_down_on_request`)), again.problems.join('\n'));
  const other = proposing({ format_id: N4, title: 'Write it down first', topic_id: null }, { format_id: N4, text: 'Write the process down before you hand it to someone' });
  assert.deepEqual(other.problems, []);
  assert.deepEqual(other.people.map((item) => [item.participant_id, item.clips.map((clip) => clip.clip.item.format_id)]), [[NEWCOMER, [N4]]]);

  // The owner's word, recorded after the request, lets the clip come back.
  const lifted = evaluate({ snapshot: after, inputs: withRestage(world.w.inputs, '2026-12-01T12:33:30Z'), now: '2026-12-01T12:34:00Z' });
  assert.deepEqual(lifted.clips.find((clip) => clip.format_id === N2).reasons, ['not_approved']);
});

test('the takedown tool writes a participant id into the reason itself, and refuses one typed in', () => {
  const world = live();
  for (const target of [{ clip: N2 }, { headshot: NEWCOMER }, { person: NEWCOMER }]) {
    assert.throws(() => takedown(world, target, { reason: `participant_request:${GUEST}` }), /give the reason as plain "participant_request"/, JSON.stringify(target));
  }
  assert.equal(takedown(world, { person: NEWCOMER }, { reason: 'participant_request' }).reason, `participant_request:${NEWCOMER}`);
  assert.equal(takedown(world, { headshot: NEWCOMER }, { reason: 'participant_request' }).reason, 'participant_request');
});

test('before go-live, a clip withdrawn at someone\'s request stays off staging alone, and a profile cannot be withdrawn that way', () => {
  const world = staged();
  const n2 = itemFor(world.plan, N2);
  const withdraw = (itemIds, reason) => buildWithdrawal({
    snapshot: world.snapshot, itemIds, reason, by: 'Sample Owner', withdrawalId: '80000000-0000-4000-8000-000000000002', nonce: NONCE, createdAt: NOW_2,
  });
  // What a confirmed withdrawal leaves in the database, applied to a snapshot.
  const withdrawn = (reason) => later(world.snapshot, CAPTURE_3, (s) => {
    Object.assign(s.public_state.staged.find((row) => row.id === n2.id), { status: 'withdrawn', status_at: PUBLISHED, withdrawn_reason: reason, withdrawn_by: 'Sample Owner' });
  });
  const after = withdrawn(withdraw([n2.id], 'participant_request').reason);
  const evaluation = evaluate({ snapshot: after, inputs: world.w.inputs, now: NOW_3 });
  assert.ok(evaluation.clips.find((clip) => clip.format_id === N2).reasons.includes('taken_down_on_request'));
  const person = evaluation.people.find((item) => item.participant_id === NEWCOMER);
  assert.ok(!person.reasons.includes('asked_for_takedown'));
  assert.ok(person.warnings.includes('asked_for_takedown'));
  for (const formatId of [N1, N3]) assert.ok(!evaluation.clips.find((clip) => clip.format_id === formatId).reasons.includes('taken_down_on_request'), formatId);

  // The owner's word, recorded after it, lifts it. Withdrawn for any other reason, nothing is held back.
  const lifted = evaluate({ snapshot: after, inputs: withRestage(world.w.inputs, '2026-12-01T12:25:00Z'), now: NOW_3 });
  assert.ok(!lifted.clips.find((clip) => clip.format_id === N2).reasons.includes('taken_down_on_request'));
  const changedMind = evaluate({ snapshot: withdrawn('owner changed their mind'), inputs: world.w.inputs, now: NOW_3 });
  assert.ok(!changedMind.clips.find((clip) => clip.format_id === N2).reasons.includes('taken_down_on_request'));
  assert.ok(!changedMind.people.find((item) => item.participant_id === NEWCOMER).warnings.includes('asked_for_takedown'));

  // A profile is not withdrawn on its own at someone's request, and the named form is the takedown tool's.
  const profile = itemFor(world.plan, 'profile');
  assert.throws(() => withdraw([profile.id], 'participant_request'), /use takedown-plan --person/);
  assert.throws(() => withdraw([n2.id], `participant_request:${NEWCOMER}`), /give the reason as plain "participant_request"/);
  assert.equal(withdraw([profile.id], 'owner changed their mind').items.length, 1);
});

// ---------------------------------------------------------------------------------------------
// The SQL itself (R3-4)
// ---------------------------------------------------------------------------------------------

test('every write refuses to run past its run-by time, and the go-live refuses a profile row that moved', () => {
  const world = staged();
  const goLive = buildGoLive(goLiveArgs(world));
  assert.equal(RUN_BY_MS, 30 * 60 * 1000);
  assert.equal(runByTime(goLive.created_at), '2026-12-01T12:51:00.000Z');
  const runBy = /IF pg_catalog\.clock_timestamp\(\) > '2026-12-01T12:51:00\.000Z'::timestamptz THEN\n {4}RAISE EXCEPTION 'cv-expired: this had to run by %\. Nothing was changed\. Plan it again\.', E'2026-12-01T12:51:00\.000Z';/;
  for (const dryRun of [false, true]) {
    const { sql } = goLiveSql(goLive, { dryRun });
    assert.match(sql, runBy);
    assert.ok(sql.indexOf('cv-expired') < sql.indexOf('INTO v_moved'), 'the run-by comes first');
    assert.ok(sql.indexOf('INTO v_moved') < sql.indexOf('INSERT INTO public.cincy_voices_go_lives'), 'the profile check comes before any write');
    assert.match(sql, /RAISE EXCEPTION 'cv-go-live: the profile row of staged item % changed after it was staged\. Nothing was changed\. Take a new snapshot and plan again\.', v_moved;/);
  }
  // With no profile going, there is no profile check.
  const noProfile = buildGoLive(goLiveArgs(world, { holds: [`profile:${NEWCOMER}`] }));
  assert.doesNotMatch(goLiveSql(noProfile).sql, /INTO v_moved/);
  assert.match(goLiveSql(noProfile).sql, /cv-expired/);

  const withdrawal = buildWithdrawal({
    snapshot: world.snapshot, itemIds: [itemFor(world.plan, R1, RETURNING).id], reason: 'owner changed their mind', by: 'Sample Owner',
    withdrawalId: '80000000-0000-4000-8000-000000000001', nonce: NONCE, createdAt: NOW_2,
  });
  for (const dryRun of [false, true]) assert.match(withdrawalSql(withdrawal, { dryRun }).sql, runBy);

  const down = takedown(live(), { clip: N2 });
  assert.equal(runByTime(down.created_at), '2026-12-01T13:01:00.000Z');
  for (const dryRun of [false, true]) {
    const { sql } = takedownSql(down, { dryRun });
    assert.match(sql, /IF pg_catalog\.clock_timestamp\(\) > '2026-12-01T13:01:00\.000Z'::timestamptz THEN/);
    assert.ok(sql.indexOf('cv-expired') < sql.indexOf('DELETE FROM public.cincy_voices_public_clips'));
  }
});

// ---------------------------------------------------------------------------------------------
// The commands (R3-5 to R3-8)
// ---------------------------------------------------------------------------------------------

test('a run that stopped after the video IDs and before the headshot stores the headshot before it writes', async (t) => {
  const s = setup();
  const { plan, proof } = await planAndProve(t, s);
  await prepare(t, s, ['--proof', proof]);
  await confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING));
  await prepare(t, s);
  // As if the command stopped right after the last video ID: no trace of the headshot.
  const journalFile = path.join(s.publish(RUN), 'journal.jsonl');
  const entries = fs.readFileSync(journalFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const shotAttempts = new Set(entries.filter((entry) => entry.event === 'intent' && entry.object === 'headshot').map((entry) => entry.attempt));
  assert.equal(shotAttempts.size, 1);
  fs.writeFileSync(journalFile, entries.filter((entry) => !shotAttempts.has(entry.attempt)).map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  s.hosts.files.clear();
  const made = s.hosts.made;

  const resumed = await prepare(t, s);
  assert.equal(resumed[0], 'Nell Newcomer: 0 public video IDs made, 1 headshot stored, the rest made earlier (3)');
  assert.equal(s.hosts.made, made, 'no video ID is made twice');
  const shot = itemFor(plan, 'headshot');
  assert.deepEqual(s.hosts.files.get(shot.headshot_path), CLEAN_JPEG);
  const again = await prepare(t, s);
  assert.match(again[0], /^Nell Newcomer: made earlier and not confirmed yet\. Run .*write-02\.sql, then stage-confirm /);
  await confirm(t, s, NEWCOMER, expectedFor(s, plan, NEWCOMER));
});

test('one publishing command at a time: a second is refused while the first runs, and the lock goes when it ends', async (t) => {
  const s = setup();
  const { proof } = await planAndProve(t, s);
  const lock = path.join(s.root, '.publish.lock');
  const args = ['stage-prepare', '--batch', BATCH, '--run', RUN, '--env-file', s.envFile, '--proof', proof];
  t.mock.method(console, 'log', () => {});
  // As the command line runs it: a refusal before any await is thrown straight away.
  const start = async () => main(args, s.opts);
  const results = await Promise.allSettled([start(), start()]);
  t.mock.restoreAll();
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
  assert.match(results[1].reason.message, /^another publishing command is running \(process \d+, since 2026-12-01T12:05:00\.000Z\)\. Wait for it to finish\./);
  assert.equal(s.hosts.made, 2, 'one set of video IDs, for one person');
  assert.equal(fs.existsSync(lock), false);

  // A lock left behind by a command that died is named, with what to do.
  fs.writeFileSync(lock, `${JSON.stringify({ pid: 4242, at: '2026-12-01T12:00:00.000Z' })}\n`);
  const stale = await refused(t, ['stage-confirm', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--read-back', 'ee'.repeat(32)], s.opts);
  assert.equal(stale.error.message, `another publishing command is running (process 4242, since 2026-12-01T12:00:00.000Z). Wait for it to finish. If none is running, one stopped without cleaning up: remove ${lock} and run this again.`);
  fs.rmSync(lock);
  // A command that is refused leaves no lock behind.
  await assert.rejects(() => run(t, ['stage-confirm', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--read-back', 'ee'.repeat(32)], s.opts), /the read-back is not what the plan says/);
  assert.equal(fs.existsSync(lock), false);
  await assert.rejects(() => run(t, ['prepare', '--batch', BATCH, '--op', 'not-an-op'], s.opts), /--op is an operation id/);
  assert.equal(fs.existsSync(lock), false);
});

test('an undo waits for a call that never answered, and removes what it made if it turns up late', async (t) => {
  const s = setup();
  const { proof } = await planAndProve(t, s);
  s.hosts.trouble = (call) => (call === 'POST mux /video/v1/assets/asset2/playback-ids' ? 'fail' : null);
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /Whether a video ID was made is not known/);
  s.hosts.trouble = () => null;
  const undo = ['stage-undo', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--env-file', s.envFile, '--absent', EMPTY_READ_BACK];

  const early = await refused(t, undo, s.at('2026-12-01T12:10:00Z'));
  assert.deepEqual(early.lines, ['Robin Returning: 1 outside object removed so far']);
  assert.equal(early.error.message, '1 call that never answered may still finish, and nothing of it is there yet. Run this undo again after 2026-12-01T12:15:00.000Z.');
  assert.equal(journalOf(s, RUN).some((entry) => entry.event === 'missing'), false, 'nothing is called gone yet');

  // The call finishes late at the video host.
  s.hosts.assets.asset2.playback_ids.push({ id: 'late2', policy: 'public' });
  assert.deepEqual(await run(t, undo, s.at('2026-12-01T12:16:00Z')), ['Robin Returning: undone; 1 outside object removed']);
  assert.deepEqual(s.hosts.assets.asset2.playback_ids, [{ id: 'playback2', policy: 'signed' }]);
  assert.deepEqual(await run(t, undo, s.at('2026-12-01T12:17:00Z')), ['Robin Returning: nothing was made, so nothing to remove']);
});

test('after the wait, a call that never answered and left nothing counts as never made', async (t) => {
  const s = setup();
  const { proof } = await planAndProve(t, s);
  s.hosts.trouble = (call) => (call === 'POST mux /video/v1/assets/asset2/playback-ids' ? 'fail' : null);
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /Whether a video ID was made is not known/);
  s.hosts.trouble = () => null;
  const undo = ['stage-undo', '--batch', BATCH, '--run', RUN, '--person', RETURNING, '--env-file', s.envFile, '--absent', EMPTY_READ_BACK];
  assert.deepEqual(await run(t, undo, s.at('2026-12-01T12:15:00Z')), ['Robin Returning: undone; 1 outside object removed']);
  const missing = journalOf(s, RUN).filter((entry) => entry.event === 'missing');
  assert.deepEqual(missing.map((entry) => [entry.object, entry.asset_id, entry.playback_id]), [['playback', 'asset2', null]]);
});

test('a proof belongs to one plan and one dry run: an edited plan or dry run is refused, and the proof is never printed', async (t) => {
  const s = setup();
  const { lines, plan, proof } = await planAndProve(t, s);
  assert.ok(lines.every((line) => !line.includes(`${NONCE}:`)), 'the proof is not printed');
  const dryFile = path.join(s.publish(RUN), 'dry-run.sql');
  const dry = fs.readFileSync(dryFile, 'utf8');
  fs.writeFileSync(dryFile, `${dry}-- edited\n`);
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /dry-run\.sql is not the dry run this plan writes: it was changed or is missing\. Plan again\./);
  fs.rmSync(dryFile);
  await assert.rejects(() => prepare(t, s, ['--proof', proof]), /is not the dry run this plan writes/);
  fs.writeFileSync(dryFile, dry);
  await assert.rejects(() => confirm(t, s, RETURNING, 'ee'.repeat(32)), new RegExp(`${RUN} was never prepared`));
  assert.equal(s.hosts.made, 0);

  await prepare(t, s, ['--proof', proof]);
  assert.deepEqual(Object.keys(journalOf(s, RUN).find((entry) => entry.event === 'dry_run_ok')).sort(), ['at', 'dry_run_sha256', 'event', 'plan_sha256', 'proof']);
  const planFile = path.join(s.publish(RUN), 'plan.json');
  fs.writeFileSync(planFile, `${JSON.stringify({ ...readJson(planFile), staged_by: 'Someone Else' }, null, 2)}\n`);
  const changed = /plan\.json changed after its dry run was proved\. A plan is never edited: plan again\./;
  await assert.rejects(() => prepare(t, s), changed);
  await assert.rejects(() => confirm(t, s, RETURNING, expectedFor(s, plan, RETURNING)), changed);
  await assert.rejects(() => run(t, ['stage-undo', '--batch', BATCH, '--run', RUN, '--person', RETURNING], s.opts), changed);
});

test('a go-live plan edited after it was planned or after its proof is refused at prepare and at confirm', async (t) => {
  const { s } = await stagedBatch(t);
  const opts = s.at('2026-12-01T12:21:00Z');
  const words = path.join(s.root, 'words.txt');
  fs.writeFileSync(words, 'Yes, take it live.\n');
  const planned = await run(t, ['go-live-plan', '--batch', BATCH, '--approved-by', 'Sample Approver', '--approved-at', APPROVED,
    '--words-file', words, '--run-by', 'Sample Runner'], opts);
  const op = /^go-live (go-live-\S+) planned/.exec(planned[0])[1];
  assert.ok(planned.every((line) => !line.includes(`${NONCE}:`)), 'the proof is not printed');
  const planFile = path.join(s.publish(op), 'plan.json');
  const original = fs.readFileSync(planFile, 'utf8');
  const goLive = JSON.parse(original);
  const proof = proofText(goLiveSql(goLive, { dryRun: true }).proof);
  const edited = `${JSON.stringify({ ...goLive, approved_words: 'Completely different words' }, null, 2)}\n`;
  assert.equal(goLiveSql(JSON.parse(edited), { dryRun: true }).proof, goLiveSql(goLive, { dryRun: true }).proof, 'the same proof');

  fs.writeFileSync(planFile, edited);
  await assert.rejects(() => run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proof], opts), /dry-run\.sql is not the dry run this plan writes/);
  await assert.rejects(() => run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', goLiveSql(JSON.parse(edited)).expected], opts), new RegExp(`${op} was never prepared`));

  fs.writeFileSync(planFile, original);
  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proof], opts);
  fs.writeFileSync(planFile, edited);
  const changed = /plan\.json changed after its dry run was proved\. A plan is never edited: plan again\./;
  await assert.rejects(() => run(t, ['prepare', '--batch', BATCH, '--op', op], opts), changed);
  await assert.rejects(() => run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', goLiveSql(JSON.parse(edited)).expected], opts), changed);
  fs.writeFileSync(planFile, original);
  const confirmed = await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', goLiveSql(goLive).expected], opts);
  assert.equal(confirmed.at(-1), 'go-live confirmed: 1 profile, 1 headshot, 5 clips published');
});

// ---------------------------------------------------------------------------------------------
// Someone new and their last clip (R3-9)
// ---------------------------------------------------------------------------------------------

test('when the last live clip of someone new comes down, their profile goes back to private and their headshot comes down too', () => {
  const world = live({ holds: [`clip:${N2}`, `clip:${N3}`] });
  assert.deepEqual(world.goLive.items.filter((item) => item.participant_id === NEWCOMER).map((item) => item.format_id ?? item.item_kind).sort(), [N1, 'headshot', 'profile'].sort());
  const plan = takedown(world, { clip: N1 });
  assert.deepEqual(plan.clips.map((row) => row.format_id), [N1]);
  assert.deepEqual(plan.headshots.map((row) => row.headshot_path), [HEADSHOT_NAME]);
  assert.deepEqual(plan.leaders, [{
    leader_id: ROW_NEWCOMER,
    restore: { name: 'Sample Person', role: null, company: null, bio_summary: null, hero_quote: null, expertise_tags: null, visibility: 'private' },
    current: { name: 'Nell Newcomer', role: 'Fractional CFO', company: 'Sample Books', bio_summary: 'Ten years running a bakery taught her to listen first.', hero_quote: 'A good team is built one person at a time', expertise_tags: [], visibility: 'public' },
    changed_by_hand: [],
    headshot_path_after: null,
  }]);
  assert.deepEqual(plan.notes, ['Nell Newcomer joined the site in 2026 and would have no clip left on it, so their profile goes back to private and their headshot comes down too (decision 26)']);
  assert.equal(takedownSql(plan).expected, readBackOf([
    `${itemFor(world.plan, N1).id}|clip|down|gone`,
    `${itemFor(world.plan, 'headshot').id}|headshot|down|gone`,
    `leader|${ROW_NEWCOMER}|-|restored`,
  ]));

  // Someone who was on the site before 2026 keeps their profile with no clip.
  const returning = takedown(world, { clip: R1 });
  assert.deepEqual([returning.leaders, returning.headshots, returning.notes], [[], [], []]);
  const both = applyTakedown(world.snapshot, takedown(world, { clip: RG }), '2026-12-01T12:31:30Z');
  assert.deepEqual(takedown({ ...world, snapshot: both }, { clip: R1 }).leaders, []);
});

// ---------------------------------------------------------------------------------------------
// verify and the audit (R3-11, R3-12)
// ---------------------------------------------------------------------------------------------

test('verify checks the private copy the portal plays now, and leaves the check open when there is none', async () => {
  const world = live();
  const what = (title) => `"${title}": the private version still plays with a signed link`;
  const n1 = itemFor(world.plan, N1);
  const moved = later(world.snapshot, CAPTURE_3, (s) => {
    Object.assign(s.clips.find((clip) => clip.format_id === N1).video, { asset_id: 'replacementasset', playback_id: 'replacementsigned' });
  });
  const plan = takedown({ ...world, snapshot: moved }, { clip: N1 });
  const found = verifyChecks({ kind: 'takedown', plan, snapshot: moved, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  assert.equal(found.checks.find((check) => check.what === what(n1.title)).signed, 'replacementsigned');
  assert.ok(found.notes.includes(`"${n1.title}": the portal now plays another video for this clip, so its private check uses that one`));

  const gone = later(world.snapshot, CAPTURE_3, (s) => { s.clips = s.clips.filter((clip) => clip.format_id !== N1); });
  const none = verifyChecks({ kind: 'takedown', plan: takedown({ ...world, snapshot: gone }, { clip: N1 }), snapshot: gone, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  const open = none.checks.filter((check) => check.what === what(n1.title));
  assert.deepEqual(open.map((check) => [check.expect, check.url, check.blocked]), [['plays', null, 'the portal\'s private copy is not in this snapshot']]);
  const [result] = await runChecks(open, { fetchImpl: () => assert.fail('nothing is asked'), sign: () => assert.fail('nothing is signed') });
  assert.equal(result.outcome, 'unchecked');
});

test('a live clip whose files, kind or length changed since it was published no longer qualifies, and the audit says so', () => {
  const world = live();
  const drifted = later(world.snapshot, CAPTURE_3, (s) => {
    const clip = s.clips.find((entry) => entry.format_id === N1);
    clip.manifest_sha256 = 'ef'.repeat(32);
    clip.duration_ms += 1000;
  });
  const evaluation = evaluate({ snapshot: drifted, inputs: world.w.inputs, now: NOW_3 });
  const n1 = evaluation.clips.find((clip) => clip.format_id === N1);
  assert.equal(n1.eligible, false);
  assert.match(n1.details.approval_stale, /Changed since it was published: the version's file list, the length\./);
  assert.equal(evaluation.clips.find((clip) => clip.format_id === N2).eligible, true, 'the others are as they were');

  const assets = Object.fromEntries(drifted.clips.map((clip) => [clip.video.asset_id, { status: 'ready', playback_ids: [{ id: clip.video.playback_id, policy: 'signed' }] }]));
  for (const row of drifted.public_state.ledger.filter((entry) => entry.item_kind === 'clip')) assets[row.mux_asset_id].playback_ids.push({ id: row.mux_playback_id, policy: 'public' });
  const files = drifted.public_state.ledger.filter((row) => row.item_kind === 'headshot').map((row) => row.headshot_path);
  const audit = auditFindings({ snapshot: drifted, evaluation, assets, files });
  assert.deepEqual(audit.findings.map((finding) => finding.code), ['no_longer_qualifies']);
  assert.match(audit.findings[0].detail, /Changed since it was published: the version's file list, the length\./);

  const kind = later(world.snapshot, CAPTURE_3, (s) => { s.clips.find((entry) => entry.format_id === N1).kind = 'group'; });
  assert.match(evaluate({ snapshot: kind, inputs: world.w.inputs, now: NOW_3 }).clips.find((clip) => clip.format_id === N1).details.approval_stale, /solo or group/);
});

// ---------------------------------------------------------------------------------------------
// The preview's key (R3-13)
// ---------------------------------------------------------------------------------------------

test('the preview key is written as its hash, set or replaced in one row, and removed with --off', () => {
  const secret = 'sample-preview-setting-made-up-for-tests';
  const hash = sha256Hex(secret);
  const set = previewAccessSql({ secret, setBy: 'Sample Owner' });
  assert.ok(set.sql.includes(`'${hash}'`));
  assert.equal(set.sql.includes(secret), false);
  assert.match(set.sql, /INSERT INTO public\.cincy_voices_preview_access AS a \(id, secret_sha256, set_by, set_at\)/);
  assert.match(set.sql, /ON CONFLICT \(id\) DO UPDATE/);
  assert.equal(set.expected, readBackOf([`${hash}|Sample Owner`]));
  const off = previewAccessSql({ off: true });
  assert.match(off.sql, /DELETE FROM public\.cincy_voices_preview_access;/);
  assert.equal(off.expected, EMPTY_READ_BACK);
  assert.throws(() => previewAccessSql({ secret: 'too-short', setBy: 'Sample Owner' }), /at least 32 characters/);
  for (const setBy of ['', ' Sample Owner', 'Sample Owner ', 'Sample\nOwner', null]) {
    assert.throws(() => previewAccessSql({ secret, setBy }), /--set-by is a name in plain letters/);
  }
});

test('preview-access writes the SQL, checks the read-back, and never prints the setting or its hash', async (t) => {
  const s = setup();
  const env = path.join(s.root, 'site.env');
  const secret = 'sample-preview-setting-made-up-for-tests';
  const hash = sha256Hex(secret);
  fs.writeFileSync(env, `STAGED_PREVIEW_SECRET=${secret}\n`);
  const printed = [];
  const say = async (argv) => {
    const lines = await run(t, argv, s.opts);
    printed.push(...lines);
    return lines;
  };

  const set = ['preview-access', '--batch', BATCH, '--env-file', env, '--set-by', 'Sample Owner'];
  const file = path.join(s.dir, 'preview-access-20261201T120500Z.sql');
  assert.deepEqual(await say(set), [`next: run ${file} through the connector, then: preview-access --batch ${BATCH} --env-file <the same file> --set-by <the same name> --read-back <read_back>`]);
  assert.equal(fs.readFileSync(file, 'utf8'), previewAccessSql({ secret, setBy: 'Sample Owner' }).sql);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const { expected } = previewAccessSql({ secret, setBy: 'Sample Owner' });
  assert.deepEqual(await say([...set, '--read-back', expected]), ['the preview key is set: links signed with this STAGED_PREVIEW_SECRET open the staged site, and links signed with an earlier one no longer do']);
  await assert.rejects(() => run(t, [...set, '--read-back', EMPTY_READ_BACK], s.opts), /the read-back is not what this STAGED_PREVIEW_SECRET gives, so the key in the database is not this one/);

  const off = ['preview-access', '--batch', BATCH, '--off'];
  const offFile = path.join(s.dir, 'preview-access-off-20261201T120500Z.sql');
  assert.deepEqual(await say(off), [`next: run ${offFile} through the connector, then: preview-access --batch ${BATCH} --off --read-back <read_back>`]);
  assert.deepEqual(await say([...off, '--read-back', EMPTY_READ_BACK]), ['the preview is off: no preview link opens the staged site until a key is set again']);
  await assert.rejects(() => run(t, [...off, '--read-back', expected], s.opts), /not that of an empty table, so the preview is not off/);
  await assert.rejects(() => run(t, [...off, '--env-file', env], s.opts), /--off takes neither --env-file nor --set-by/);
  await assert.rejects(() => run(t, ['preview-access', '--batch', BATCH, '--env-file', env], s.opts), /--set-by is required/);
  fs.writeFileSync(env, 'STAGED_PREVIEW_SECRET=too-short\n');
  await assert.rejects(() => run(t, set, s.opts), /at least 32 characters/);

  assert.ok(printed.every((line) => !line.includes(secret) && !line.includes(hash)));
});
