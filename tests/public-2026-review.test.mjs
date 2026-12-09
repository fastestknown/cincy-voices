// The review before someone's first go-live (decision 40): the owner and a second reviewer clear
// their page on the staged site, the leader is asked to look, and they answer or three days pass.
// Until then a go-live keeps everything of theirs staged, with the reason, and the brief says where
// each review stands. Built on the staging tests' sample batch. Made-up people, clips and ids only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REVIEW_DAYS, buildGoLive, goLiveBrief, reviewProblems, sortStaged } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { stagedLeaderOf } from '../scripts/public-2026/lib/publish-commands.mjs';
import { N2, NEWCOMER, RETURNING, ROW_2025, ROW_NEWCOMER } from './public-2026-packet-world.mjs';
import { NONCE, REVIEWED, applyGoLive, counter, finishedReview, later, stageWorld, stagedRows } from './public-2026-publish-world.mjs';

const STAGED_AT = '2026-12-01T12:10:00Z';
const APPROVED = '2026-12-01T12:15:00Z';
const CAPTURE_2 = '2026-12-01T12:20:00Z';
const NOW_2 = '2026-12-01T12:21:00Z';
const PUBLISHED = '2026-12-01T12:22:00Z';
const CAPTURE_3 = '2026-12-01T12:30:00Z';
const CAPTURE_4 = '2026-12-01T12:33:00Z';
const NOW_4 = '2026-12-01T12:34:00Z';
const GO_LIVE = '60000000-0000-4000-8000-000000000001';
const NOT_FINISHED = 'their review before going live is not finished: ';
const STAGED_MS = Date.parse(STAGED_AT);
const APPROVED_MS = Date.parse(APPROVED);
const HOUR = 60 * 60 * 1000;

// The sample batch staged at STAGED_AT; the snapshot taken at CAPTURE_2. Everyone's review is
// finished (REVIEWED) until a test changes it.
function staged() {
  const world = stageWorld();
  const snapshot = later(world.w.snapshot, CAPTURE_2, (s) => {
    s.public_state.staged = stagedRows(world.plan, { stagedAt: STAGED_AT });
  });
  return { ...world, snapshot };
}

// The world's inputs with the newcomer's review replaced, or taken out with null.
function withReview(world, review, participantId = NEWCOMER) {
  const inputs = structuredClone(world.w.inputs);
  if (review === null) delete inputs.people[participantId].review;
  else inputs.people[participantId].review = review;
  return inputs;
}

const sort = (world, inputs, extra = {}) => sortStaged({
  snapshot: world.snapshot, inputs, now: NOW_2, approvedAt: APPROVED, approvedBy: 'Sample Approver', goLiveId: GO_LIVE, ...extra,
});

// The reasons someone's items stay for, once each, and how many of their items go.
const whyFor = (sorted, participantId) => [...new Set(sorted.stays.filter(({ row }) => row.participant_id === participantId).flatMap(({ why }) => why))];
const goingFor = (sorted, participantId) => sorted.goes.filter((row) => row.participant_id === participantId).length;

// The review as reviewProblems reads it, against the sample staging and yes.
const problems = (review) => reviewProblems(review, { lastStagedMs: STAGED_MS, approvedMs: APPROVED_MS });
const at = (ms) => new Date(ms).toISOString();

test('with every review finished, nobody is held for it, and each review is listed as finished', () => {
  const world = staged();
  const sorted = sort(world, world.w.inputs);
  assert.deepEqual(sorted.stays, []);
  assert.deepEqual(sorted.reviews.map((entry) => [entry.participant_id, entry.problems]).sort(), [[NEWCOMER, []], [RETURNING, []]].sort());
  assert.deepEqual(problems(finishedReview()), []);
});

test('with no review, everything of that person stays staged, for that reason alone, and nobody else waits', () => {
  const world = staged();
  const sorted = sort(world, withReview(world, null));
  assert.equal(goingFor(sorted, NEWCOMER), 0);
  assert.deepEqual(whyFor(sorted, NEWCOMER), [
    `${NOT_FINISHED}the owner has not cleared their page; the second reviewer has not cleared their page; the email asking them to look has not gone out`,
  ]);
  assert.ok(goingFor(sorted, RETURNING) > 0);
  assert.deepEqual(whyFor(sorted, RETURNING), []);
  const neither = withReview(world, null);
  delete neither.people[RETURNING].review;
  assert.throws(() => buildGoLive({
    snapshot: world.snapshot, snapshotSha256: 'cd'.repeat(32), inputs: neither,
    now: NOW_2, approvedBy: 'Sample Approver', approvedWords: 'Yes, take it live.', approvedAt: APPROVED, recordedBy: 'Sample Runner',
    publishedBy: 'Sample Runner', goLiveId: GO_LIVE, nonce: NONCE,
  }), /nothing would go live:[\s\S]*their review before going live is not finished/);
});

test('each reviewer must clear the page after it was last staged and by the go-live yes', () => {
  const review = finishedReview();
  for (const [part, field, who] of [['owner', 'confirmed_at', 'the owner'], ['second', 'cleared_at', 'the second reviewer']]) {
    const missing = structuredClone(review);
    delete missing[part];
    assert.deepEqual(problems(missing), [`${who} has not cleared their page`]);
    const early = structuredClone(review);
    early[part][field] = at(STAGED_MS - 1000);
    assert.deepEqual(problems(early), [`${who} cleared their page before it was last staged`]);
    const late = structuredClone(review);
    late[part][field] = at(APPROVED_MS + 1000);
    assert.deepEqual(problems(late), [`${who} cleared their page after the go-live yes`]);
    const onTheDot = structuredClone(review);
    onTheDot[part][field] = STAGED_AT;
    assert.deepEqual(problems(onTheDot), []);
  }
});

test('the email must have gone out by the go-live yes', () => {
  const { sent, reply, ...rest } = finishedReview();
  assert.deepEqual(problems(rest), ['the email asking them to look has not gone out']);
  const late = { ...finishedReview(), sent: { ...sent, at: at(APPROVED_MS + 1000) }, reply: { ...reply, at: at(APPROVED_MS + 2000) } };
  assert.deepEqual(problems(late), ['the email asking them to look has not gone out']);
});

test(`with no answer, ${REVIEW_DAYS} days from the email are counted to the go-live yes`, () => {
  const { reply, ...noAnswer } = finishedReview();
  assert.equal(REVIEW_DAYS, 3);
  const threeDays = REVIEW_DAYS * 24 * HOUR;
  const sentAt = (ms) => ({ ...noAnswer, sent: { ...noAnswer.sent, at: at(ms) } });
  assert.deepEqual(problems(sentAt(APPROVED_MS - threeDays)), []);
  assert.deepEqual(problems(sentAt(APPROVED_MS - threeDays + 60 * 1000)), ['they have not answered, and their 3 days end 2026-12-01 12:16 UTC']);
  // An answer after the yes was not known to it.
  const answeredLate = { ...sentAt(APPROVED_MS - HOUR), reply: { ...reply, at: at(APPROVED_MS + 1000) } };
  assert.deepEqual(problems(answeredLate), ['they have not answered, and their 3 days end 2026-12-04 11:15 UTC']);
  // Through the go-live: sent exactly three days before the yes, with no answer, they go.
  const world = staged();
  const inputs = withReview(world, sentAt(APPROVED_MS - threeDays));
  assert.deepEqual(sort(world, inputs).stays, []);
  const tooSoon = sort(world, withReview(world, sentAt(APPROVED_MS - threeDays + 1000)));
  assert.equal(goingFor(tooSoon, NEWCOMER), 0);
  assert.deepEqual(whyFor(tooSoon, NEWCOMER), [`${NOT_FINISHED}they have not answered, and their 3 days end 2026-12-01 12:15 UTC`]);
});

test('an answer asking for no change ends the wait at once', () => {
  const answered = { ...finishedReview(), sent: { at: at(APPROVED_MS - HOUR), gmail_message_id: 'm' }, reply: { at: at(APPROVED_MS - 1000), reference: 'r', asks_for_changes: false } };
  assert.deepEqual(problems(answered), []);
});

test('a request for a change holds them, whenever it came, until the owner clears the page after it', () => {
  const review = finishedReview();
  const asked = { ...review, reply: { ...review.reply, asks_for_changes: true } };
  assert.deepEqual(problems(asked), ['they asked for a change on 2026-12-01 12:13 UTC, and the owner has not cleared their page since']);
  const clearedAgain = { ...asked, owner: { confirmed_at: at(APPROVED_MS - 1000) } };
  assert.deepEqual(problems(clearedAgain), []);
  // Asked after the yes, and after their three days: still held.
  const longAgo = APPROVED_MS - 4 * 24 * HOUR;
  const afterYes = {
    ...review,
    sent: { ...review.sent, at: at(longAgo) },
    reply: { at: at(APPROVED_MS + 60 * 1000), reference: 'r', asks_for_changes: true },
  };
  assert.deepEqual(problems(afterYes), ['they asked for a change on 2026-12-01 12:16 UTC, after the go-live yes']);
  // Cleared after that request, but after the yes too: a new yes is needed.
  const clearedAfterYes = { ...afterYes, owner: { confirmed_at: at(APPROVED_MS + 2 * 60 * 1000) } };
  assert.deepEqual(problems(clearedAfterYes), [
    'they asked for a change on 2026-12-01 12:16 UTC, after the go-live yes', 'the owner cleared their page after the go-live yes',
  ]);
});

// The two cases the independent review of this change found (cv26-B10-review-001, finding 1): an
// answer to a request for a change that is dated after the yes was counted as given by it.
test('an answer to a request for a change counts only when the owner gave it by the go-live yes', () => {
  const review = finishedReview();
  const fourDaysAgo = at(APPROVED_MS - 4 * 24 * HOUR);
  // A: asked after the yes, waived after that. The waiver is too late to stand, and so is the answer.
  const waivedLate = {
    ...review,
    sent: { ...review.sent, at: fourDaysAgo },
    reply: { at: at(APPROVED_MS + 60 * 1000), reference: 'r', asks_for_changes: true },
    waived: { confirmed_at: at(APPROVED_MS + 2 * 60 * 1000) },
  };
  assert.deepEqual(problems(waivedLate), ['they asked for a change on 2026-12-01 12:16 UTC, after the go-live yes']);
  // B: a good waiver, then a request for a change, cleared only after the yes.
  const clearedLate = {
    waived: { confirmed_at: at(STAGED_MS + 60 * 1000) },
    sent: { at: at(STAGED_MS + 2 * 60 * 1000), gmail_message_id: 'm' },
    reply: { at: at(STAGED_MS + 3 * 60 * 1000), reference: 'r', asks_for_changes: true },
    owner: { confirmed_at: at(APPROVED_MS + 5 * 60 * 1000) },
  };
  assert.deepEqual(problems(clearedLate), ['they asked for a change on 2026-12-01 12:13 UTC, and the owner cleared their page again only after the go-live yes']);
  // The same answers given by the yes let them through.
  assert.deepEqual(problems({ ...clearedLate, owner: { confirmed_at: at(APPROVED_MS) } }), []);
  assert.deepEqual(problems({ ...clearedLate, owner: undefined, waived: { confirmed_at: at(STAGED_MS + 4 * 60 * 1000) } }), []);
  // And through the go-live itself: B stays staged whole.
  const world = staged();
  const sorted = sort(world, withReview(world, clearedLate));
  assert.equal(goingFor(sorted, NEWCOMER), 0);
  assert.deepEqual(whyFor(sorted, NEWCOMER), [
    `${NOT_FINISHED}they asked for a change on 2026-12-01 12:13 UTC, and the owner cleared their page again only after the go-live yes`,
  ]);
});

test('a time that is not a time holds them, and a missing yes time stops the go-live', () => {
  assert.deepEqual(reviewProblems(finishedReview(), { lastStagedMs: NaN, approvedMs: APPROVED_MS }), ['when their page was last staged is not known']);
  assert.throws(() => reviewProblems(finishedReview(), { lastStagedMs: STAGED_MS, approvedMs: NaN }), /no time was given for it/);
  const review = finishedReview();
  const noTime = { ...review, reply: { ...review.reply, at: 'soon', asks_for_changes: true } };
  assert.deepEqual(problems(noTime)[0], 'they asked for a change, and the owner has not cleared their page since');
});

test("the owner's waiver, after the page was last staged and by the yes, stands for the rest", () => {
  const waived = { waived: { confirmed_at: at(STAGED_MS + 1000) } };
  assert.deepEqual(problems(waived), []);
  assert.deepEqual(problems({ waived: { confirmed_at: at(STAGED_MS - 1000) } }), [
    'the owner has not cleared their page', 'the second reviewer has not cleared their page', 'the email asking them to look has not gone out',
  ]);
  assert.equal(problems({ waived: { confirmed_at: at(APPROVED_MS + 1000) } }).length, 3);
  // A waiver given after a request for a change answers it; one given before does not.
  const sent = { at: at(STAGED_MS - HOUR), gmail_message_id: 'm' };
  const reply = { at: at(STAGED_MS + 2000), reference: 'r', asks_for_changes: true };
  assert.deepEqual(problems({ sent, reply, waived: { confirmed_at: at(STAGED_MS + 3000) } }), []);
  assert.deepEqual(problems({ sent, reply, waived: { confirmed_at: at(STAGED_MS + 1000) } }),
    ['they asked for a change on 2026-12-01 12:10 UTC, and the owner has not cleared their page since']);
  const world = staged();
  assert.deepEqual(sort(world, withReview(world, waived)).stays, []);
});

test('someone with something live already waits for no review for what is staged after', () => {
  const world = staged();
  const goLive = buildGoLive({
    snapshot: world.snapshot, snapshotSha256: 'cd'.repeat(32), inputs: world.w.inputs, now: NOW_2, approvedBy: 'Sample Approver',
    approvedWords: 'Yes, take it live.', approvedAt: APPROVED, recordedBy: 'Sample Runner', publishedBy: 'Sample Runner', goLiveId: GO_LIVE, nonce: NONCE,
  });
  const live = later(applyGoLive(world.snapshot, goLive, { publishedAt: PUBLISHED }), CAPTURE_3);
  const quote = stageWorld({
    change: (w) => { w.proposals.people[NEWCOMER].quotes = [{ format_id: N2, text: 'Cash is a story about timing' }]; },
    snapshot: live, createdAt: CAPTURE_3, newId: counter('f9000000-0000-4000-8000-'),
  }).plan;
  const snapshot = later(live, CAPTURE_4, (s) => { s.public_state.staged.push(...stagedRows(quote, { stagedAt: '2026-12-01T12:31:00Z' })); });
  const sorted = sortStaged({
    snapshot, inputs: withReview(world, null), now: NOW_4, approvedAt: '2026-12-01T12:33:30Z', approvedBy: 'Sample Approver', goLiveId: GO_LIVE,
  });
  assert.deepEqual(sorted.stays, []);
  assert.deepEqual(sorted.goes.map((row) => [row.participant_id, row.item_kind]), [[NEWCOMER, 'quote']]);
  assert.deepEqual(sorted.reviews, []);
});

test('the brief says where each first-time review stands', () => {
  const world = staged();
  const brief = goLiveBrief({ snapshot: world.snapshot, inputs: withReview(world, null), now: NOW_2 });
  assert.match(brief.text, /## Review before going live \(2\)\n\nFor someone with nothing live yet: both reviewers clear the page, then they are asked to look and answer or 3 days pass \(decision 40\)\.\n\n/);
  assert.match(brief.text, /- Nell Newcomer: not finished: the owner has not cleared their page; the second reviewer has not cleared their page; the email asking them to look has not gone out\. So far: nothing recorded yet\.\n/);
  assert.match(brief.text, new RegExp(`- Robin Returning: finished \\(cleared by the owner 2026-12-01 12:12 UTC; cleared by Sample Colleague 2026-12-01 12:12 UTC; asked to look 2026-12-01 12:13 UTC; answered 2026-12-01 12:13 UTC, asking for no change\\)\n`));
  assert.match(brief.text, new RegExp(`## Would stay staged \\(${brief.stays}\\)`));
  assert.ok(brief.stays > 0);
  assert.equal(REVIEWED.owner, '2026-12-01T12:12:30Z', 'the brief rounds to the minute');
});

// A leader's own link (preview-link --person) is made only when it would open on their page and
// show nothing of anyone else's.
test("a leader's link names their one profile row, from a fresh snapshot, and only when it opens their page", () => {
  const { snapshot } = staged();
  assert.deepEqual(stagedLeaderOf(snapshot, NEWCOMER, NOW_2), { id: ROW_NEWCOMER, slug: 'sample-0002' });
  assert.deepEqual(stagedLeaderOf(snapshot, RETURNING, NOW_2), { id: ROW_2025, slug: 'robin-returning' }, 'already public: no profile needs staging');
  assert.throws(() => stagedLeaderOf(snapshot, NEWCOMER, '2026-12-01T12:36:00Z'), /the snapshot is 16 minutes old/);

  const changed = (mutate) => { const next = structuredClone(snapshot); mutate(next); return next; };
  const rowsOf = (s, participantId) => s.public_state.staged.filter((row) => row.participant_id === participantId);
  const split = changed((s) => { rowsOf(s, NEWCOMER).find((row) => row.item_kind === 'clip').leader_id = ROW_2025; });
  assert.throws(() => stagedLeaderOf(split, NEWCOMER, NOW_2), /under more than one profile row/);
  const shared = changed((s) => { rowsOf(s, RETURNING)[0].leader_id = ROW_NEWCOMER; });
  assert.throws(() => stagedLeaderOf(shared, NEWCOMER, NOW_2), /also holds someone else's staged items/);
  const noSlug = changed((s) => { s.site.leaders.find((row) => row.id === ROW_NEWCOMER).slug = 'Not A Slug'; });
  assert.throws(() => stagedLeaderOf(noSlug, NEWCOMER, NOW_2), /no usable web address/);
  const noPage = changed((s) => {
    s.public_state.staged = s.public_state.staged.filter((row) => !(row.participant_id === NEWCOMER && row.item_kind === 'profile'));
  });
  assert.throws(() => stagedLeaderOf(noPage, NEWCOMER, NOW_2), /would open on a missing page/);
  const withdrawn = changed((s) => { for (const row of rowsOf(s, NEWCOMER)) row.status = 'withdrawn'; });
  assert.throws(() => stagedLeaderOf(withdrawn, NEWCOMER, NOW_2), /nothing of theirs is staged/);
});
