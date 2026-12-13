// Staging, the go-live and takedowns, as plans and SQL: what each one covers, what it leaves out
// and why, and the read-back each must give. Built on the packet tests' sample batch. Made-up
// people, clips and ids only. The SQL itself runs against the migration in
// tests/public-2026-publish-db.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOLD_REASON, buildGoLive, goLiveBrief, goLiveSql, parseHold, sortStaged } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { EMPTY_READ_BACK, pgJsonbText, readBackOf, sha256Hex } from '../scripts/public-2026/lib/sql.mjs';
import {
  PROFILE_KEYS,
  buildWithdrawal,
  profileContentSha256,
  profileValues,
  stageAbsenceSql,
  stageDryRunSql,
  stageWriteSql,
  withdrawalSql,
} from '../scripts/public-2026/lib/stage-plan.mjs';
import { buildTakedown, restoreValues, takedownObjects, takedownSql } from '../scripts/public-2026/lib/takedown-plan.mjs';
import {
  CAPTURED,
  GUEST,
  IMAGE_SHA256,
  N1,
  N2,
  N3,
  NEWCOMER,
  R1,
  RETURNING,
  RG,
  ROW_2025,
  ROW_NEWCOMER,
  SHOT_NEWCOMER,
  baseSnapshot,
  leader,
} from './public-2026-packet-world.mjs';
import {
  CLEAN_JPEG,
  HEADSHOT_NAME,
  NONCE,
  RUN_ID,
  applyGoLive,
  counter,
  itemsOf,
  later,
  playbacksOf,
  publicHeadshot,
  sha256,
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
const WORDS = 'Yes, take it live.';

const kinds = (person) => person.items.map((item) => (item.item_kind === 'clip' ? item.format_id : item.item_kind));
const itemFor = (plan, formatOrKind, participantId = NEWCOMER) => itemsOf(plan)
  .find((item) => item.person.participant_id === participantId && (item.format_id === formatOrKind || item.item_kind === formatOrKind));

// The sample batch staged: the snapshot after the plan's writes, taken at CAPTURE_2. `batch`
// changes the sample world before the plan is made.
function staged(change, batch) {
  const world = stageWorld({ change: batch });
  const snapshot = later(world.w.snapshot, CAPTURE_2, (s) => {
    s.public_state.staged = stagedRows(world.plan, { stagedAt: STAGED_AT });
    change?.(s);
  });
  return { ...world, snapshot };
}

const goLiveArgs = (world, extra = {}) => ({
  snapshot: world.snapshot, snapshotSha256: 'cd'.repeat(32), inputs: world.w.inputs, now: NOW_2, approvedBy: 'Sample Approver',
  approvedWords: WORDS, approvedAt: APPROVED, recordedBy: 'Sample Runner', publishedBy: 'Sample Runner', goLiveId: GO_LIVE,
  nonce: NONCE, ...extra,
});

// The sample batch live: everything staged went live at PUBLISHED; snapshot taken at CAPTURE_3.
function live({ holds = [], change, batch } = {}) {
  const world = staged(undefined, batch);
  const goLive = buildGoLive(goLiveArgs(world, { holds }));
  const snapshot = later(applyGoLive(world.snapshot, goLive, { publishedAt: PUBLISHED }), CAPTURE_3, change);
  return { ...world, goLive, snapshot };
}

const takedown = (world, target, extra = {}) => buildTakedown({
  snapshot: world.snapshot, target, reason: 'owner_request', by: 'Sample Owner', takedownId: TAKEDOWN, nonce: NONCE, now: NOW_3,
  names: { [RETURNING]: 'Robin Returning', [NEWCOMER]: 'Nell Newcomer', [GUEST]: 'Gus Guest' }, ...extra,
});

// ---------------------------------------------------------------------------------------------
// What a staged profile sets
// ---------------------------------------------------------------------------------------------

const NEW_CONTENT = {
  new_to_site: true, name: 'Nell Newcomer', role: 'Fractional CFO', company: 'Sample Books',
  bio: 'A short bio.', lead_quote: { format_id: N1, text: 'Listen first.' },
};

// Robin's 2025 lead clip, and a 2026 lead quote taken from their clip R1.
const SEG_2025 = 'e2025000-0000-4000-8000-000000000001';
const ROBIN_QUOTE = 'Usually the trouble is that nobody wrote down who decides what.';
const robinLeads = (w) => {
  w.proposals.people[RETURNING].lead_quote = { format_id: R1, text: ROBIN_QUOTE };
  w.snapshot.site.leaders.find((row) => row.id === ROW_2025).hero_segment_id = SEG_2025;
};

test('someone new gets every public column set or cleared, keeping the links and tags on their row', () => {
  const row = leader(ROW_NEWCOMER, { expertise_tags: ['Finance'], website_url: 'https://example.com', linkedin_url: null, hero_segment_id: 'c9000000-0000-4000-8000-000000000001', micro_clip_url: 'https://example.com/old.mp4', downloads_enabled: true });
  const values = profileValues(NEW_CONTENT, row);
  assert.deepEqual(Object.keys(values).sort(), [...PROFILE_KEYS].sort());
  assert.deepEqual(values, {
    name: 'Nell Newcomer', role: 'Fractional CFO', company: 'Sample Books', bio_summary: 'A short bio.', hero_quote: 'Listen first.',
    expertise_tags: ['Finance'], hero_segment_id: null, micro_clip_url: null, website_url: 'https://example.com', linkedin_url: null,
    downloads_enabled: false, headshot_drive_folder_id: null, visibility: 'public',
  });
  assert.equal(profileContentSha256(values), sha256Hex(`cv-staged-profile-v1|${pgJsonbText(values)}`));
});

test('anyone else gets only what changes, and nothing when nothing does', () => {
  const row = leader(ROW_2025, { name: 'Robin Returning', role: 'Fractional COO', company: 'Sample Partners', hero_quote: 'Clarity is kind.', visibility: 'public' });
  const same = { new_to_site: false, name: 'Robin Returning', role: null, company: null, bio: null, lead_quote: null };
  assert.equal(profileValues(same, row), null);
  assert.deepEqual(profileValues({ ...same, role: 'Fractional CEO', lead_quote: { format_id: R1, text: 'Clarity is kind.' } }, row), { role: 'Fractional CEO' });
  // Someone new whose row was already switched to public is treated the same way.
  assert.deepEqual(profileValues(NEW_CONTENT, leader(ROW_NEWCOMER, { visibility: 'public', name: 'Nell Newcomer' })), {
    role: 'Fractional CFO', company: 'Sample Books', hero_quote: 'Listen first.', bio_summary: 'A short bio.',
  });
});

test('a new lead quote for someone already on the site unlinks their 2025 lead clip and its card video', () => {
  const row = leader(ROW_2025, { name: 'Robin Returning', hero_quote: 'Clarity is kind.', hero_segment_id: SEG_2025, visibility: 'public' });
  const content = { new_to_site: false, name: 'Robin Returning', role: null, company: null, bio: null, lead_quote: { format_id: R1, text: ROBIN_QUOTE } };
  assert.deepEqual(profileValues(content, row), { hero_quote: ROBIN_QUOTE, hero_segment_id: null, micro_clip_url: null });
  // No lead clip to unlink: only the quote changes.
  assert.deepEqual(profileValues(content, { ...row, hero_segment_id: null }), { hero_quote: ROBIN_QUOTE });
  // No new quote: the lead clip stays linked.
  assert.deepEqual(profileValues({ ...content, role: 'Fractional CEO', lead_quote: null }, row), { role: 'Fractional CEO' });
});

// ---------------------------------------------------------------------------------------------
// The staging plan
// ---------------------------------------------------------------------------------------------

test('a staging plan covers each proposed person: clips, and for someone new a profile and headshot', () => {
  const { plan } = stageWorld();
  assert.deepEqual(plan.people.map((person) => [person.participant_id, person.leader_id, kinds(person)]), [
    [RETURNING, ROW_2025, [R1, RG]],
    [NEWCOMER, ROW_NEWCOMER, ['profile', 'headshot', N1, N2, N3]],
  ]);
  assert.deepEqual(plan.skipped_people, []);
  assert.equal(plan.run_id, RUN_ID);

  const group = itemFor(plan, RG, RETURNING);
  assert.deepEqual(group.on_camera_participant_ids, [RETURNING, GUEST]);
  assert.equal(group.kind, 'group');
  assert.equal(group.evidence.cast_known, true);
  assert.equal(itemFor(plan, R1, RETURNING).on_camera_participant_ids[0], RETURNING);

  const profile = itemFor(plan, 'profile');
  assert.equal(profile.leader_values.visibility, 'public');
  assert.equal(profile.leader_values.hero_quote, 'A good team is built one person at a time');
  assert.equal(profile.content_sha256, profileContentSha256(profile.leader_values));
  assert.deepEqual(profile.evidence.lead_quote, { format_id: N1 });
  assert.equal(profile.evidence.before.name, 'Sample Person');
  assert.equal(profile.evidence.before.visibility, 'private');
  assert.equal(profile.evidence.person.participant_id, NEWCOMER);

  const shot = itemFor(plan, 'headshot');
  assert.equal(shot.headshot_path, HEADSHOT_NAME);
  assert.equal(shot.source_deliverable_id, SHOT_NEWCOMER);
  assert.equal(shot.content_sha256, sha256(CLEAN_JPEG));
  assert.equal(shot.evidence.source_sha256, IMAGE_SHA256);
});

test('someone new is left out without the public copy of their headshot, and others still go', () => {
  for (const [publicHeadshots, why] of [
    [{}, 'its public copy has not been made'],
    [{ [NEWCOMER]: publicHeadshot({ source_sha256: 'ee'.repeat(32) }) }, 'its public copy was made from a different file'],
  ]) {
    const { plan } = stageWorld({ publicHeadshots });
    assert.deepEqual(plan.people.map((person) => person.participant_id), [RETURNING]);
    assert.deepEqual(plan.skipped_people, [{ participant_id: NEWCOMER, name: 'Nell Newcomer', why: 'someone new needs their headshot staged with them', details: [why] }]);
  }
  const located = stageWorld({ publicHeadshots: { [NEWCOMER]: publicHeadshot({ source_had_location: true }) } }).plan;
  assert.ok(located.people[1].notes.includes('the chosen headshot file carried location data; the public copy has none'));
});

test('what is staged already, staged in another form, or live is not staged again', () => {
  const first = staged();
  const again = stageWorld({ snapshot: first.snapshot, createdAt: NOW_2, newId: counter('f9000000-0000-4000-8000-') }).plan;
  assert.deepEqual(again.people, []);
  assert.deepEqual(again.skipped_people.map((row) => [row.participant_id, row.why]), [
    [RETURNING, 'nothing new to stage'],
    [NEWCOMER, 'nothing new to stage'],
  ]);
  assert.ok(again.skipped_people[1].details.includes('headshot: already staged, unchanged'));

  const changed = staged((s) => {
    s.public_state.staged.find((row) => row.format_id === RG).content_sha256 = 'ee'.repeat(32);
  });
  const conflict = stageWorld({ snapshot: changed.snapshot, createdAt: NOW_2, newId: counter('f9000000-0000-4000-8000-') }).plan;
  assert.deepEqual(conflict.skipped_people.find((row) => row.participant_id === RETURNING), {
    participant_id: RETURNING, name: 'Robin Returning', why: 'something of theirs is staged in another form',
    details: ['another version or wording of "Three people, one price" is staged; withdraw it first'],
  });

  const wentLive = live().snapshot;
  const replan = stageWorld({ snapshot: wentLive, createdAt: NOW_3, newId: counter('f9000000-0000-4000-8000-') }).plan;
  const skipped = replan.skipped_people.find((row) => row.participant_id === RETURNING);
  assert.ok(skipped.details.includes('clip "Who decides what": an earlier version is live; take it down first (G9)'));
});

test('a staging plan refuses an old or partial snapshot, and ids that repeat', () => {
  assert.throws(() => stageWorld({ createdAt: '2026-12-01T12:16:00Z' }), /16 minutes old/);
  assert.throws(() => stageWorld({ snapshot: later(baseSnapshot(), CAPTURED, (s) => { s.partial = true; }) }), /no record of what is public/);
  assert.throws(() => stageWorld({ newId: () => 'f0000000-0000-4000-8000-000000000001' }), /new lower-case uuid each time/);
});

test('each person has a dry run that stages them alone and raises their own proof; each write stages one person and reads itself back', () => {
  const { plan } = stageWorld();
  assert.equal(plan.people.reduce((sum, person) => sum + person.items.length, 0), 7);
  const dries = plan.people.map((person) => stageDryRunSql(plan, person.participant_id));
  for (const [i, dry] of dries.entries()) {
    const person = plan.people[i];
    assert.match(dry.proof, new RegExp(`^[0-9a-f]{32}:${person.items.length}$`));
    assert.equal(dry.proof.startsWith(NONCE), false, 'the proof is made from the plan nonce, not the nonce itself');
    assert.equal(dry.sql.match(/INSERT INTO public\.cincy_voices_staged_items/g).length, 1);
    const counted = [...dry.sql.matchAll(/rows written for participant %, (\d+) planned', v_rows, E'([0-9a-f-]{36})'/g)].map((m) => [m[2], Number(m[1])]);
    assert.deepEqual(counted, [[person.participant_id, person.items.length]], 'their write alone');
    assert.match(dry.sql, /RAISE EXCEPTION 'cv-dry-run-ok %'/);
    assert.doesNotMatch(dry.sql, /COMMIT|ROLLBACK/);
  }
  assert.notEqual(dries[0].proof.split(':')[0], dries[1].proof.split(':')[0], 'a proof raised for one person never passes for another');
  assert.match(dries.map((dry) => dry.sql).join('\n'), /'dryrun[0-9a-f]{26}'/);
  assert.throws(() => stageDryRunSql(plan, GUEST), /not in this staging plan/);

  const playbacks = playbacksOf(plan);
  const write = stageWriteSql(plan, NEWCOMER, playbacks);
  const lines = plan.people[1].items.map((item) => [
    item.id, item.item_kind, 'staged', item.content_sha256,
    item.item_kind === 'clip' ? playbacks[item.id] : '-',
    item.item_kind === 'headshot' ? HEADSHOT_NAME : '-',
  ].join('|'));
  assert.equal(write.expected, readBackOf(lines));
  assert.match(write.sql, /WHERE NOT p\.is_drill AND p\.takedown_at IS NULL/);
  assert.match(write.sql, /p\.item_kind = 'headshot' AND p\.leader_id = 'b0000000-0000-4000-8000-000000000002'::uuid/);
  assert.match(write.sql, /AS read_back/);
  assert.doesNotMatch(write.sql, /dryrun|cv-dry-run-ok/);
  assert.throws(() => stageWriteSql(plan, NEWCOMER, {}), /no public video ID was made/);
  assert.throws(() => stageWriteSql(plan, GUEST, playbacks), /not in this staging plan/);
  assert.equal(stageAbsenceSql(plan, NEWCOMER).expected, EMPTY_READ_BACK);
});

// ---------------------------------------------------------------------------------------------
// Withdrawing before the go-live
// ---------------------------------------------------------------------------------------------

test('a withdrawal takes staged items back, says when one is a staged lead quote, and reads itself back', () => {
  const world = staged();
  const n1 = itemFor(world.plan, N1);
  const plan = buildWithdrawal({ snapshot: world.snapshot, itemIds: [n1.id, n1.id], reason: 'owner changed their mind', by: 'Sample Owner', withdrawalId: TAKEDOWN, nonce: NONCE, createdAt: NOW_2 });
  assert.deepEqual(plan.items.map((item) => [item.id, item.mux_playback_id]), [[n1.id, playbacksOf(world.plan)[n1.id]]]);
  assert.deepEqual(plan.notes, ['"Built one person at a time" is where a staged profile\'s lead quote comes from; that profile stays staged with it']);
  assert.equal(withdrawalSql(plan, { dryRun: true }).proof, `${NONCE}:1`);
  assert.equal(withdrawalSql(plan).expected, readBackOf([`${n1.id}|withdrawn`]));

  const args = { snapshot: world.snapshot, reason: 'x', by: 'y', withdrawalId: TAKEDOWN, nonce: NONCE, createdAt: NOW_2 };
  assert.throws(() => buildWithdrawal({ ...args, itemIds: ['f9000000-0000-4000-8000-000000000001'] }), /not a staged item in this snapshot/);
  const gone = staged((s) => { s.public_state.staged[0].status = 'withdrawn'; });
  assert.throws(() => buildWithdrawal({ ...args, snapshot: gone.snapshot, itemIds: [gone.snapshot.public_state.staged[0].id] }), /is withdrawn, not staged/);
});

// ---------------------------------------------------------------------------------------------
// The go-live
// ---------------------------------------------------------------------------------------------

test('holds are read in five forms, and anything else is refused', () => {
  assert.deepEqual(parseHold(` person:${NEWCOMER} `), { kind: 'person', id: NEWCOMER, text: `person:${NEWCOMER}` });
  assert.deepEqual(parseHold(`clip:${RG}`), { kind: 'clip', id: RG, text: `clip:${RG}` });
  assert.equal(parseHold(GO_LIVE).kind, 'item');
  assert.equal(parseHold(`headshot:${NEWCOMER}`).kind, 'headshot');
  assert.throws(() => parseHold('person:Nell'), /is not a hold/);
  assert.throws(() => parseHold('everything'), /is not a hold/);
});

test('a go-live yes covers everything staged, rebuilt from what each item recorded, and publishes in one block', () => {
  const world = staged();
  const plan = buildGoLive(goLiveArgs(world));
  assert.deepEqual(plan.expected, { profiles: 1, headshots: 1, clips: 5, quotes: 0 });
  assert.deepEqual(plan.items.map((item) => item.item_kind), ['profile', 'headshot', 'clip', 'clip', 'clip', 'clip', 'clip']);
  assert.deepEqual(plan.held, []);
  assert.deepEqual(plan.stays, []);
  assert.deepEqual(plan.names, { [RETURNING]: 'Robin Returning', [NEWCOMER]: 'Nell Newcomer' });
  assert.equal(plan.approved_words, WORDS);

  const dry = goLiveSql(plan, { dryRun: true });
  assert.equal(dry.proof, `${NONCE}:7`);
  assert.match(dry.sql, /INSERT INTO public\.cincy_voices_go_lives/);
  assert.match(dry.sql, /public\.cincy_voices_go_live_publish\('60000000-0000-4000-8000-000000000001'::uuid, E'Sample Runner'\)/);
  const write = goLiveSql(plan);
  assert.equal(write.expected, readBackOf([
    ...plan.items.map((item) => `${item.id}|${item.item_kind}|published|${item.item_kind === 'profile' ? 'applied' : 'live'}`),
    `go-live|${GO_LIVE}|7`,
  ]));
});

test('a held item is withdrawn in the same block, and holding someone new\'s headshot holds all of theirs', () => {
  const world = staged();
  const rg = itemFor(world.plan, RG, RETURNING);
  const plan = buildGoLive(goLiveArgs(world, { holds: [`clip:${RG}`] }));
  assert.deepEqual(plan.held.map((item) => [item.id, item.mux_playback_id, item.title]), [[rg.id, playbacksOf(world.plan)[rg.id], 'Three people, one price']]);
  assert.deepEqual(plan.expected, { profiles: 1, headshots: 1, clips: 4, quotes: 0 });
  const dry = goLiveSql(plan, { dryRun: true });
  assert.equal(dry.proof, `${NONCE}:7`);
  assert.match(dry.sql, new RegExp(`withdrawn_reason = E'${HOLD_REASON}'`));
  assert.equal(goLiveSql(plan).expected, readBackOf([
    ...plan.items.map((item) => `${item.id}|${item.item_kind}|published|${item.item_kind === 'profile' ? 'applied' : 'live'}`),
    `${rg.id}|clip|withdrawn|held`,
    `go-live|${GO_LIVE}|6`,
  ]));

  const shotHeld = buildGoLive(goLiveArgs(world, { holds: [`headshot:${NEWCOMER}`] }));
  assert.deepEqual(shotHeld.items.map((item) => item.participant_id), [RETURNING, RETURNING]);
  assert.equal(shotHeld.stays.length, 4);
  for (const stay of shotHeld.stays) {
    assert.equal(stay.participant_id, NEWCOMER);
    assert.ok(stay.why.includes('they are new to the site, and their profile or headshot is not going live with them'));
    assert.ok(stay.why.includes('they do not qualify now (no_headshot)'), 'the rules say the same on their own');
  }
  const profileHeld = buildGoLive(goLiveArgs(world, { holds: [`profile:${NEWCOMER}`] }));
  assert.ok(profileHeld.stays.every((stay) => stay.why.includes('their profile is not public and is not going live with them, so nothing of theirs would show')));

  assert.throws(() => buildGoLive(goLiveArgs(world, { holds: ['clip:not-staged-16x9'] })), /nothing staged matches "clip:not-staged-16x9"/);
});

test('what changed after staging stays staged, with the reason', () => {
  const late = buildGoLive.bind(null, goLiveArgs(staged(), { approvedAt: '2026-12-01T12:09:00Z' }));
  assert.throws(late, /nothing would go live:[\s\S]*staged after the go-live yes/);

  const edited = staged((s) => { s.site.leaders.find((row) => row.id === ROW_NEWCOMER).role = 'Changed by hand'; });
  const plan = buildGoLive(goLiveArgs(edited));
  assert.deepEqual(plan.items.map((item) => item.participant_id), [RETURNING, RETURNING]);
  const profileStay = plan.stays.find((stay) => stay.item_kind === 'profile');
  assert.ok(profileStay.why.includes('their profile row changed after staging (role); stage it again'));

  const drifted = staged((s) => { s.public_state.staged.find((row) => row.format_id === RG).fingerprint_ok = false; });
  const drift = buildGoLive(goLiveArgs(drifted));
  assert.deepEqual(drift.stays.map((stay) => [stay.title, stay.why]), [['Three people, one price', ['its staged record does not match its own fingerprint']]]);

  assert.throws(() => buildGoLive(goLiveArgs(staged(), { approvedAt: '2026-12-01T12:40:00Z' })), /cannot come after now/);
});

test('the go-live brief groups what would go by person, with the handles a hold uses', () => {
  const world = staged((s) => { s.public_state.staged.find((row) => row.format_id === RG).fingerprint_ok = false; });
  const brief = goLiveBrief({ snapshot: world.snapshot, inputs: world.w.inputs, now: NOW_2 });
  assert.equal(brief.goes, 6);
  assert.equal(brief.stays, 1);
  assert.match(brief.text, new RegExp(`### Nell Newcomer \\(new to the site\\) \\[person:${NEWCOMER}\\]`));
  assert.match(brief.text, new RegExp(`- Profile: name, role, company, bio, lead quote, .*listed publicly \\[profile:${NEWCOMER}\\]`));
  assert.match(brief.text, new RegExp(`- Headshot \\[headshot:${NEWCOMER}\\]`));
  assert.match(brief.text, new RegExp(`- Clip "Built one person at a time" \\(solo, 1:01\\) \\[clip:${N1}\\]`));
  assert.match(brief.text, /### Robin Returning \(already on the site\)/);
  assert.match(brief.text, /## Would stay staged \(1\)\n\n- Robin Returning, Clip "Three people, one price" \(group, 1:01\): its staged record does not match its own fingerprint/);
});

// ---------------------------------------------------------------------------------------------
// Takedowns
// ---------------------------------------------------------------------------------------------

const profileRow = (id, values, before, statusAt, leadQuote = null) => ({
  id, leader_values: values, status_at: statusAt, evidence: { before, lead_quote: leadQuote },
});

test('a leader row is put back by undoing its profiles newest first, leaving what was changed by hand', () => {
  const p1 = profileRow('f0000000-0000-4000-8000-000000000001', { role: 'B', hero_quote: 'Q1' }, { role: 'A', hero_quote: null }, '2026-12-01T12:00:00Z', { format_id: N1 });
  const p2 = profileRow('f0000000-0000-4000-8000-000000000002', { role: 'C' }, { role: 'B' }, '2026-12-02T12:00:00Z');
  const row = (values) => leader(ROW_NEWCOMER, values);

  assert.deepEqual(restoreValues(row({ role: 'B', hero_quote: 'Q1' }), [p1]), { restore: { role: 'A', hero_quote: null }, current: { role: 'B', hero_quote: 'Q1' }, changed_by_hand: [] });
  assert.deepEqual(restoreValues(row({ role: 'C', hero_quote: 'Q1' }), [p1, p2]).restore, { role: 'A', hero_quote: null });
  assert.deepEqual(restoreValues(row({ role: 'Z', hero_quote: 'Q1' }), [p1, p2]), { restore: { hero_quote: null }, current: { hero_quote: 'Q1' }, changed_by_hand: ['role'] });
  // Already put back by an earlier takedown: nothing to do, and not reported as a hand edit.
  assert.deepEqual(restoreValues(row({ role: 'B', hero_quote: null }), [p1]), { restore: { role: 'A' }, current: { role: 'B' }, changed_by_hand: [] });
  // Gone public again after a takedown: the newer profile is undone, then the older one counts as undone.
  const p3 = profileRow('f0000000-0000-4000-8000-000000000003', { role: 'D' }, { role: 'A' }, '2026-12-03T12:00:00Z');
  assert.deepEqual(restoreValues(row({ role: 'D', hero_quote: null }), [p1, p3]), { restore: { role: 'A' }, current: { role: 'D' }, changed_by_hand: [] });
  // Only the lead quote that came from a clip coming down.
  const undo = (profile) => profile.evidence.lead_quote?.format_id === N1;
  assert.deepEqual(restoreValues(row({ role: 'B', hero_quote: 'Q1' }), [p1], { keys: ['hero_quote'], undo }).restore, { hero_quote: null });
  assert.deepEqual(restoreValues(row({ role: 'B', hero_quote: 'Q1' }), [p1], { keys: ['hero_quote'], undo: () => false }).restore, {});
});

test('a person\'s takedown covers the group clips they are on camera in, and names them as the asker', () => {
  const world = live();
  const plan = takedown(world, { person: GUEST }, { reason: 'participant_request' });
  assert.equal(plan.reason, `participant_request:${GUEST}`);
  assert.deepEqual(plan.clips.map((row) => [row.format_id, row.participant_id, row.public_row]), [[RG, RETURNING, true]]);
  assert.deepEqual([plan.headshots, plan.leaders, plan.staged], [[], [], []]);
  assert.deepEqual(plan.names, { [RETURNING]: 'Robin Returning', [GUEST]: 'Gus Guest' });
  const rg = itemFor(world.plan, RG, RETURNING);
  assert.equal(takedownSql(plan, { dryRun: true }).proof, `${NONCE}:2`);
  assert.equal(takedownSql(plan).expected, readBackOf([`${rg.id}|clip|down|gone`]));
  assert.deepEqual(takedownObjects(plan), { before: [{ object: 'playback', item_id: plan.clips[0].ledger_id, asset_id: 'asset2', playback_id: playbacksOf(world.plan)[rg.id] }], after: [] });

  // Before anything went live, the same takedown withdraws the staged group clip.
  const early = takedown(staged(), { person: GUEST }, { reason: 'participant_request', now: NOW_2 });
  assert.deepEqual(early.staged.map((row) => row.id), [rg.id]);
  assert.deepEqual(early.clips, []);
  assert.equal(takedownSql(early).expected, readBackOf([`${rg.id}|withdrawn`]));
});

test('everything of someone new comes down together, and their row goes back to what it was', () => {
  const world = live();
  const plan = takedown(world, { person: NEWCOMER });
  assert.deepEqual(plan.clips.map((row) => row.format_id).sort(), [N1, N2, N3].sort());
  assert.deepEqual(plan.headshots.map((row) => [row.headshot_path, row.shown]), [[HEADSHOT_NAME, true]]);
  assert.deepEqual(plan.leaders, [{
    leader_id: ROW_NEWCOMER,
    restore: { name: 'Sample Person', role: null, company: null, bio_summary: null, hero_quote: null, expertise_tags: null, visibility: 'private' },
    current: { name: 'Nell Newcomer', role: 'Fractional CFO', company: 'Sample Books', bio_summary: 'Ten years running a bakery taught her to listen first.', hero_quote: 'A good team is built one person at a time', expertise_tags: [], visibility: 'public' },
    changed_by_hand: [],
    headshot_path_after: null,
  }]);
  assert.equal(takedownSql(plan, { dryRun: true }).proof, `${NONCE}:9`);
  const sql = takedownSql(plan);
  assert.match(sql.sql, /jsonb_populate_record\(NULL::public\.cincy_voices_leaders/);
  assert.match(sql.sql, /\(pg_catalog\.to_jsonb\(l\) -> E'visibility'\) IS NOT DISTINCT FROM E'"public"'::jsonb/);
  const stagedId = (format) => itemFor(world.plan, format).id;
  assert.equal(sql.expected, readBackOf([
    ...[N1, N2, N3].map((format) => `${stagedId(format)}|clip|down|gone`),
    `${itemFor(world.plan, 'headshot').id}|headshot|down|gone`,
    `leader|${ROW_NEWCOMER}|-|restored`,
  ]));
  assert.deepEqual(takedownObjects(plan).after, [{ object: 'headshot', item_id: plan.headshots[0].ledger_id, name: HEADSHOT_NAME }]);

  const edited = live({ change: (s) => { s.site.leaders.find((row) => row.id === ROW_NEWCOMER).role = 'Changed by hand'; } });
  const kept = takedown(edited, { person: NEWCOMER });
  assert.equal(kept.leaders[0].restore.role, undefined);
  assert.deepEqual(kept.leaders[0].changed_by_hand, ['role']);
  assert.ok(kept.notes.includes('changed by hand after going live, so left as it is: role'));
});

test('a clip that comes down takes back the lead quote it gave, and a later takedown does not call that a hand edit', () => {
  const world = live();
  const plan = takedown(world, { clip: N1 });
  assert.deepEqual(plan.leaders.map((row) => [row.leader_id, row.restore, row.headshot_path_after]), [[ROW_NEWCOMER, { hero_quote: null }, HEADSHOT_NAME]]);
  assert.ok(plan.notes.includes('the lead quote on Nell Newcomer came from a clip coming down, and goes back to the one before it'));
  assert.equal(takedownSql(plan).expected, readBackOf([`${itemFor(world.plan, N1).id}|clip|down|gone`, `leader|${ROW_NEWCOMER}|${HEADSHOT_NAME}|restored`]));

  // The clip came down, the quote went back. Now the whole person comes down.
  const after = later(world.snapshot, CAPTURE_3, (s) => {
    const ledger = s.public_state.ledger.find((row) => row.format_id === N1);
    Object.assign(ledger, { takedown_at: PUBLISHED, takedown_reason: 'owner_request', takedown_by: 'Sample Owner' });
    s.public_state.clips = s.public_state.clips.filter((row) => row.ledger_id !== ledger.id);
    s.site.leaders.find((row) => row.id === ROW_NEWCOMER).hero_quote = null;
  });
  const person = takedown({ ...world, snapshot: after }, { person: NEWCOMER });
  assert.deepEqual(person.clips.map((row) => row.format_id).sort(), [N2, N3].sort());
  assert.equal(Object.hasOwn(person.leaders[0].restore, 'hero_quote'), false);
  assert.deepEqual(person.leaders[0].changed_by_hand, []);
  assert.deepEqual(person.notes, []);
});

test('a returning person\'s new lead quote unlinks their 2025 lead clip, and the takedown of its clip links it again', () => {
  const ready = staged(undefined, robinLeads);
  const brief = goLiveBrief({ snapshot: ready.snapshot, inputs: ready.w.inputs, now: NOW_2 });
  assert.match(brief.text, new RegExp(`- Profile: lead quote, link to the 2025 lead clip \\[profile:${RETURNING}\\]`));

  const world = live({ batch: robinLeads });
  const robin = world.snapshot.site.leaders.find((row) => row.id === ROW_2025);
  assert.deepEqual([robin.hero_quote, robin.hero_segment_id, robin.micro_clip_url], [ROBIN_QUOTE, null, null]);

  const plan = takedown(world, { clip: R1 });
  assert.deepEqual(plan.leaders.find((row) => row.leader_id === ROW_2025)?.restore, { hero_quote: 'Clarity is kind.', hero_segment_id: SEG_2025 });
  assert.ok(plan.notes.includes('the lead quote on Robin Returning came from a clip coming down, and goes back to the one before it'));
});

test('a headshot takedown leaves someone new public with no headshot, and there must be something to take down', () => {
  const world = live();
  const plan = takedown(world, { headshot: NEWCOMER });
  assert.deepEqual(plan.headshots.map((row) => row.headshot_path), [HEADSHOT_NAME]);
  assert.deepEqual(plan.leaders.map((row) => [row.leader_id, row.restore, row.headshot_path_after]), [[ROW_NEWCOMER, {}, null]]);
  assert.deepEqual(plan.notes, ['they joined the site in 2026; their profile stays public with no headshot']);
  assert.equal(takedownSql(plan, { dryRun: true }).proof, `${NONCE}:2`);

  assert.throws(() => takedown(world, { clip: 'not-live-16x9' }), /nothing of that is live or staged/);
  assert.throws(() => takedown(world, { person: GUEST, clip: RG }), /one person, one clip, one headshot or one quote/);
  assert.throws(() => takedown(world, { person: 'Gus' }), /not a participant id/);
  assert.throws(() => takedown(world, { person: GUEST }, { now: '2026-12-01T12:50:00Z' }), /20 minutes old/);
});
