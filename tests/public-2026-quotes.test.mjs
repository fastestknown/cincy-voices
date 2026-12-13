// The quotes on a person's page, their LinkedIn address, and a role or company that stands in for
// the confirmed ones, through each step of publishing: the proposals read for staging, the review
// packet, the staging plan and its SQL, the go-live, the rules that hold a quote's words back, and
// takedowns, and what verify and the audit check. Built on the packet tests' sample batch. Made-up people, clips and ids only. The SQL
// runs against the migration in tests/public-2026-access.sql and tests/public-2026-publish-db.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { evaluate } from '../scripts/public-2026/lib/eligibility.mjs';
import { quoteFingerprint } from '../scripts/public-2026/lib/fingerprint.mjs';
import { buildGoLive, goLiveBrief, goLiveSql, sortStaged } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { stagingContent } from '../scripts/public-2026/lib/packet.mjs';
import { comparableQuote, quoteWordsSha256 } from '../scripts/public-2026/lib/proposals.mjs';
import { readBackOf } from '../scripts/public-2026/lib/sql.mjs';
import { buildWithdrawal, profileValues, quoteWordsSql, stageDryRunSql, stageWriteSql } from '../scripts/public-2026/lib/stage-plan.mjs';
import { buildTakedown, takedownSql } from '../scripts/public-2026/lib/takedown-plan.mjs';
import { auditFindings, auditReport, verifyChecks } from '../scripts/public-2026/lib/verify.mjs';
import {
  GUEST,
  N1,
  N2,
  N3,
  N4,
  NEWCOMER,
  R1,
  RETURNING,
  RG,
  ROW_2025,
  ROW_GUEST,
  ROW_NEWCOMER,
  batch,
  build,
  leader,
  render,
} from './public-2026-packet-world.mjs';
import {
  HEADSHOT_NAME,
  NONCE,
  SITE_ORIGIN,
  STORAGE_ORIGIN,
  applyGoLive,
  applyTakedown,
  counter,
  itemsOf,
  later,
  playbacksOf,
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
const TAKEN_DOWN = '2026-12-01T12:32:00Z';
const RESTAGE_SAID = '2026-12-01T12:32:30Z';
const CAPTURE_4 = '2026-12-01T12:33:00Z';
const NOW_4 = '2026-12-01T12:34:00Z';
const GO_LIVE = '60000000-0000-4000-8000-000000000001';
const TAKEDOWN = '70000000-0000-4000-8000-000000000001';
const WORDS = 'Yes, take it live.';

const CASH = 'Cash is a story about timing';
const PROCESS = 'Write the process down before you hand it to someone';
const WHO_DECIDES = 'Usually the trouble is that nobody wrote down who decides what';
const LINKEDIN = 'https://www.linkedin.com/in/sample-nell';
const NAMES = { [RETURNING]: 'Robin Returning', [NEWCOMER]: 'Nell Newcomer', [GUEST]: 'Gus Guest' };
const HELD_BACK = "Nell Newcomer: quotes[0] was taken down at someone's request and stays off until the owner says it may come back (people.<id>.restage in the inputs file); leave it out of the proposals";

// The sample batch with quotes: two for the newcomer, one from a proposed clip and one from the
// clip to swap in, and one for the returning leader. The newcomer also gets a LinkedIn address and
// a role that carries the company, with no company, as the site's own rows often have it.
function withQuotes(w) {
  Object.assign(w.proposals.people[NEWCOMER], {
    quotes: [{ format_id: N2, text: CASH }, { format_id: N4, text: PROCESS }],
    linkedin_url: LINKEDIN,
    role: 'Fractional CFO at Sample Books',
    company: null,
  });
  w.proposals.people[RETURNING].quotes = [{ format_id: R1, text: WHO_DECIDES }];
}

const kinds = (person) => person.items.map((item) => (item.item_kind === 'clip' ? item.format_id : item.item_kind));
const quotesOf = (plan, participantId) => itemsOf(plan).filter((item) => item.item_kind === 'quote' && item.person.participant_id === participantId);
const goingLine = (item) => `${item.id}|${item.item_kind}|published|${item.item_kind === 'profile' ? 'applied' : 'live'}`;
const contentFrom = (w, snapshot = w.snapshot, inputs = w.inputs, now = NOW_4) => stagingContent({
  evaluation: evaluate({ snapshot, inputs, decisions: null, now }), snapshot, inputs, proposals: w.proposals,
  transcripts: w.transcripts, headshots: w.headshots, batchId: 'pilot',
});
const heldBackOf = (snapshot, inputs, participantId = NEWCOMER) => evaluate({ snapshot, inputs, decisions: null, now: NOW_4 })
  .people.find((person) => person.participant_id === participantId).quotes_held_back;
const withRestage = (inputs, recordedAt = RESTAGE_SAID) => {
  const next = structuredClone(inputs);
  next.people[NEWCOMER].restage = { reference: 'owner chat', recorded_at: recordedAt };
  return next;
};

// The batch with quotes staged: the snapshot after the plan's writes, taken at CAPTURE_2.
function staged(change) {
  const world = stageWorld({ change: withQuotes });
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

// Everything staged went live at PUBLISHED; the snapshot is taken at CAPTURE_3.
function live() {
  const world = staged();
  const goLive = buildGoLive(goLiveArgs(world));
  const snapshot = later(applyGoLive(world.snapshot, goLive, { publishedAt: PUBLISHED }), CAPTURE_3);
  return { ...world, goLive, snapshot };
}

const takedown = (world, target, extra = {}) => buildTakedown({
  snapshot: world.snapshot, target, reason: 'owner_request', by: 'Sample Owner', takedownId: TAKEDOWN, nonce: NONCE, now: NOW_3,
  names: NAMES, ...extra,
});

const publicQuoteId = (snapshot, text) => snapshot.public_state.quotes.find((row) => row.quote_text === text).id;

// The same proposals staged again on a later snapshot (the plan's own checks are what this tests).
const restage = (snapshot, { change = withQuotes, createdAt = NOW_3 } = {}) => stageWorld({
  change, snapshot, createdAt, newId: counter('f9000000-0000-4000-8000-'),
}).plan;

// A staged copy of a published quote, as when a plan made before a takedown was written after it.
function stagedCopy(snapshot, text) {
  return later(snapshot, snapshot.captured_at, (s) => {
    const row = s.public_state.staged.find((entry) => entry.item_kind === 'quote' && entry.quote_text === text);
    s.public_state.staged.push({
      ...structuredClone(row), id: 'f8000000-0000-4000-8000-000000000001', public_quote_id: 'f8000000-0000-4000-8000-000000000002',
      status: 'staged', status_at: STAGED_AT,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// What the proposals give
// ---------------------------------------------------------------------------------------------

test('each quote is read with the version and title of the clip it comes from, a clip to swap in included', () => {
  const w = batch(withQuotes);
  const content = contentFrom(w, w.snapshot, w.inputs, '2026-12-01T12:05:00Z');
  assert.deepEqual(content.problems, []);
  const quote = (formatId, text, order, sourceTitle) => ({
    order, format_id: formatId, review_version: 'v1', text, source_title: sourceTitle,
    content_sha256: quoteFingerprint({ format_id: formatId, review_version: 'v1', event_year: 2026, quote_text: text }),
  });
  const of = (id) => content.people.find((person) => person.participant_id === id);
  assert.deepEqual(of(NEWCOMER).quotes, [quote(N2, CASH, 0, 'Cash is a story about timing'), quote(N4, PROCESS, 1, 'Write it down first')]);
  assert.deepEqual(of(RETURNING).quotes, [quote(R1, WHO_DECIDES, 0, 'Who decides what')]);
  // The clip to swap in is where a quote comes from, and is still not staged.
  assert.deepEqual(of(NEWCOMER).clips.map((entry) => entry.clip.item.format_id), [N1, N2, N3]);

  // What is shown stands in for the confirmed role and company; what the rules compare with the
  // inputs file stays the confirmed ones, and what is shown is in the content hash.
  const { person } = of(NEWCOMER);
  assert.deepEqual([person.content.role, person.content.company, person.content.linkedin_url], ['Fractional CFO at Sample Books', null, LINKEDIN]);
  assert.deepEqual([person.seen.role, person.seen.company, person.seen.content_sha256], ['Fractional CFO', 'Sample Books', person.content_sha256]);
  const plain = contentFrom(batch(), undefined, undefined, '2026-12-01T12:05:00Z');
  const before = plain.people.find((entry) => entry.participant_id === NEWCOMER).person;
  assert.deepEqual([before.content.role, before.content.company, before.content.linkedin_url, before.content.quotes], ['Fractional CFO', 'Sample Books', null, []]);
  assert.notEqual(before.content_sha256, person.content_sha256);
  assert.deepEqual([before.seen.role, before.seen.company], [person.seen.role, person.seen.company]);
});

test('the review packet shows each person\'s quotes, the clips they come from, and the LinkedIn address', () => {
  const html = render(build(batch(withQuotes)));
  assert.match(html, /<p><strong>Quotes for their page \(2\)<\/strong><\/p><ol class="quotes">/);
  assert.ok(html.includes('<li>&quot;Cash is a story about timing&quot; (from &quot;Cash is a story about timing&quot;)</li>'));
  assert.ok(html.includes('<li>&quot;Write the process down before you hand it to someone&quot; (from &quot;Write it down first&quot;)</li>'));
  assert.ok(html.includes(`<th>LinkedIn</th><td>${LINKEDIN}</td>`));
  assert.ok(html.includes('<th>Role</th><td>Fractional CFO at Sample Books</td>'));
  // Someone returning sees that 2026 quotes come first on their page.
  assert.match(html, /<strong>Quotes for their page \(1\)<\/strong> <span class="small">\(2026 quotes come first on their page\)<\/span>/);
  assert.ok(render(build(batch())).includes('No quotes proposed for their page.'));
});

// ---------------------------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------------------------

test('each quote is staged as its own item, with its words, place, source version and fingerprint', () => {
  const { content, plan } = stageWorld({ change: withQuotes });
  assert.deepEqual(plan.people.map((person) => [person.participant_id, kinds(person)]), [
    [RETURNING, [R1, RG, 'quote']],
    [NEWCOMER, ['profile', 'headshot', N1, N2, N3, 'quote', 'quote']],
  ]);
  const items = itemsOf(plan).filter((item) => item.item_kind === 'quote');
  const expected = content.people.flatMap((person) => person.quotes.map((quote) => ({
    who: person.participant_id, format_id: quote.format_id, review_version: quote.review_version, event_year: 2026,
    quote_text: quote.text, display_order: quote.order, content_sha256: quote.content_sha256, source_title: quote.source_title,
  })));
  assert.deepEqual(items.map((item) => ({
    who: item.person.participant_id, format_id: item.format_id, review_version: item.review_version, event_year: item.event_year,
    quote_text: item.quote_text, display_order: item.display_order, content_sha256: item.content_sha256, source_title: item.evidence.source_title,
  })), expected);
  const ids = new Set(itemsOf(plan).map((item) => item.id));
  for (const item of items) {
    assert.match(item.public_quote_id, /^f0000000-0000-4000-8000-\d{12}$/);
    assert.equal(ids.has(item.public_quote_id), false, 'a public quote id is not a staged item id');
    assert.equal(item.evidence.person.participant_id, item.person.participant_id);
  }

  // The profile sets the LinkedIn address and the role that stands in, and records the confirmed
  // role and company as what the rules saw.
  const profile = itemsOf(plan).find((item) => item.item_kind === 'profile');
  assert.deepEqual([profile.leader_values.role, profile.leader_values.company, profile.leader_values.linkedin_url], ['Fractional CFO at Sample Books', null, LINKEDIN]);
  assert.deepEqual([profile.evidence.seen.role, profile.evidence.seen.company], ['Fractional CFO', 'Sample Books']);

  // The SQL writes each quote's own columns, and refuses words of theirs that are live or staged
  // already, compared the way the tools compare them.
  assert.equal(plan.people.reduce((sum, person) => sum + Number(stageDryRunSql(plan, person.participant_id).proof.split(':')[1]), 0), 10);
  const playbacks = playbacksOf(plan);
  const write = stageWriteSql(plan, NEWCOMER, playbacks);
  const words = `ARRAY[${quoteWordsSql(`E'${CASH}'`)}, ${quoteWordsSql(`E'${PROCESS}'`)}]::text[]`;
  assert.match(write.sql, /FROM public\.cincy_voices_public_quotes q\s+WHERE q\.leader_id = 'b0000000-0000-4000-8000-000000000002'::uuid/);
  assert.ok(write.sql.includes(`${quoteWordsSql('q.quote_text')} = ANY (${words})`));
  assert.match(write.sql, /RAISE EXCEPTION 'cv-stage: a quote of participant % is live already; take it down first'/);
  assert.match(write.sql, /FROM public\.cincy_voices_staged_items s\s+WHERE s\.item_kind = 'quote' AND s\.status = 'staged' AND s\.leader_id = 'b0000000-0000-4000-8000-000000000002'::uuid/);
  assert.ok(write.sql.includes(`${quoteWordsSql('s.quote_text')} = ANY (${words})`));
  assert.match(write.sql, /RAISE EXCEPTION 'cv-stage: the same words of participant % are staged already; withdraw that quote first'/);
  for (const item of quotesOf(plan, NEWCOMER)) {
    assert.ok(write.sql.includes(`E'${item.quote_text}', '${item.public_quote_id}'::uuid`), `${item.quote_text} is written with its public id`);
  }
  assert.equal(write.expected, readBackOf(plan.people[1].items.map((item) => [
    item.id, item.item_kind, 'staged', item.content_sha256,
    item.item_kind === 'clip' ? playbacks[item.id] : '-',
    item.item_kind === 'headshot' ? HEADSHOT_NAME : '-',
  ].join('|'))));
  // Someone with no quote has no quote check.
  const none = stageWorld().plan;
  assert.doesNotMatch(stageWriteSql(none, NEWCOMER, playbacksOf(none)).sql, /cincy_voices_public_quotes/);
});

test('a LinkedIn address is set on a new profile, and on a returning one only when it changes', () => {
  const content = {
    new_to_site: true, name: 'Nell Newcomer', role: 'Fractional CFO', company: 'Sample Books', bio: 'A short bio.',
    lead_quote: { format_id: N1, text: 'Listen first.' }, linkedin_url: LINKEDIN,
  };
  const row = leader(ROW_NEWCOMER, { linkedin_url: 'https://www.linkedin.com/in/old-nell' });
  assert.equal(profileValues(content, row).linkedin_url, LINKEDIN);
  assert.equal(profileValues({ ...content, linkedin_url: null }, row).linkedin_url, 'https://www.linkedin.com/in/old-nell');
  assert.equal(profileValues({ ...content, linkedin_url: null }, leader(ROW_NEWCOMER)).linkedin_url, null);

  const returning = leader(ROW_2025, {
    name: 'Robin Returning', role: 'Fractional COO', company: 'Sample Partners', hero_quote: 'Clarity is kind.', visibility: 'public',
    linkedin_url: 'https://www.linkedin.com/in/robin-r',
  });
  const same = { new_to_site: false, name: 'Robin Returning', role: null, company: null, bio: null, lead_quote: null, linkedin_url: null };
  assert.equal(profileValues(same, returning), null);
  assert.equal(profileValues({ ...same, linkedin_url: 'https://www.linkedin.com/in/robin-r' }, returning), null);
  assert.deepEqual(profileValues({ ...same, linkedin_url: 'https://www.linkedin.com/in/robin-returning' }, returning), {
    linkedin_url: 'https://www.linkedin.com/in/robin-returning',
  });
  // A null role or company keeps what a returning profile has.
  assert.deepEqual(profileValues({ ...same, role: 'Fractional COO at Sample Partners' }, returning), { role: 'Fractional COO at Sample Partners' });
});

test('a quote staged or live already is not staged again, and the same words in another form wait', () => {
  const first = staged();
  const again = restage(first.snapshot, { createdAt: NOW_2 });
  assert.deepEqual(again.people, []);
  const detailsOf = (plan, id) => plan.skipped_people.find((row) => row.participant_id === id).details;
  assert.ok(detailsOf(again, RETURNING).includes('quote 1: already staged, unchanged'));
  assert.ok(detailsOf(again, NEWCOMER).includes('quote 2: already staged, unchanged'));

  // The same words with other capitals are the same quote.
  const shouted = (w) => {
    withQuotes(w);
    w.proposals.people[NEWCOMER].quotes[0].text = 'cash is a story about timing';
  };
  assert.deepEqual(restage(first.snapshot, { change: shouted, createdAt: NOW_2 }).skipped_people.find((row) => row.participant_id === NEWCOMER), {
    participant_id: NEWCOMER, name: 'Nell Newcomer', why: 'something of theirs is staged in another form',
    details: ['the same words are staged as quote 1 in another form; withdraw that quote first'],
  });

  const wentLive = live().snapshot;
  assert.ok(detailsOf(restage(wentLive), NEWCOMER).includes('quote 1: already live, unchanged'));
  assert.ok(detailsOf(restage(wentLive, { change: shouted }), NEWCOMER)
    .includes('quote 1: the same words are live in another form (another version of the clip, or other capitals or spacing); take that quote down first (G9)'));
});

test('a person never has more quotes live or staged than their page shows', () => {
  // Other words from the same two clips, each word for word in its transcript.
  const MORE = [
    { format_id: N2, text: 'When you see it that way' },
    { format_id: N2, text: 'the monthly close stops being scary' },
    { format_id: N2, text: 'Cash is a story' },
    { format_id: N2, text: 'a story about timing' },
    { format_id: N4, text: 'or you are handing them a guess' },
    { format_id: N4, text: 'before you hand it to someone' },
    { format_id: N4, text: 'Write the process down' },
  ];
  const more = (n) => (w) => {
    withQuotes(w);
    w.proposals.people[NEWCOMER].quotes = MORE.slice(0, n);
  };
  const wentLive = live().snapshot;
  // Two of the newcomer's quotes are live: six more make eight, which all show.
  const eight = restage(wentLive, { change: more(6) });
  assert.equal(quotesOf(eight, NEWCOMER).length, 6);
  // Seven more would make nine, and the ninth would never show, so nothing of theirs is staged.
  const nine = restage(wentLive, { change: more(7) });
  assert.equal(quotesOf(nine, NEWCOMER).length, 0);
  assert.deepEqual(nine.skipped_people.find((row) => row.participant_id === NEWCOMER), {
    participant_id: NEWCOMER, name: 'Nell Newcomer', why: 'more than 8 quotes of theirs would be live or staged',
    details: ['9 in all; take some down or withdraw some first'],
  });
});

test('the database compares a person\'s quote words the way the tools do', () => {
  // Both indexes that keep the same words from being staged or live twice use the tools' own
  // comparison: curly quotes straight, whitespace runs one space, the ends trimmed, capitals small.
  const migration = fs.readFileSync(new URL('../supabase/migrations/20261204190000_public_2026_clips.sql', import.meta.url), 'utf8');
  const index = `(leader_id, pg_catalog.md5(${quoteWordsSql('quote_text')}))`;
  assert.ok(migration.includes(`ON public.cincy_voices_staged_items ${index}\n  WHERE item_kind = 'quote' AND status = 'staged';`));
  assert.ok(migration.includes(`ON public.cincy_voices_public_quotes ${index};`));
  assert.equal(comparableQuote('  ‘Cash’ IS a story\t\tabout “timing” '), '\'cash\' is a story about "timing"');
});

test('withdrawing a clip before the go-live leaves the quotes taken from it staged, and says so', () => {
  const world = staged();
  const n2 = itemsOf(world.plan).find((item) => item.format_id === N2 && item.item_kind === 'clip');
  const plan = buildWithdrawal({
    snapshot: world.snapshot, itemIds: [n2.id], reason: 'owner changed their mind', by: 'Sample Owner', withdrawalId: TAKEDOWN,
    nonce: NONCE, createdAt: NOW_2,
  });
  assert.ok(plan.notes.includes('"Cash is a story about timing" is where a staged quote comes from; it stays staged on its own'));
});

// ---------------------------------------------------------------------------------------------
// The go-live
// ---------------------------------------------------------------------------------------------

test('quotes go live with the go-live yes, each its own item, counted and read back', () => {
  const world = staged();
  const plan = buildGoLive(goLiveArgs(world));
  assert.deepEqual(plan.expected, { profiles: 1, headshots: 1, clips: 5, quotes: 3 });
  assert.deepEqual(plan.stays, []);
  assert.deepEqual(plan.items.slice(-3).map((item) => item.item_kind), ['quote', 'quote', 'quote']);
  assert.deepEqual(plan.items.filter((item) => item.item_kind === 'quote').map((item) => item.id).sort(),
    itemsOf(world.plan).filter((item) => item.item_kind === 'quote').map((item) => item.id).sort());
  const dry = goLiveSql(plan, { dryRun: true });
  assert.equal(dry.proof, `${NONCE}:10`);
  assert.match(dry.sql, /\(v_result ->> 'quotes'\)::integer/);
  const write = goLiveSql(plan);
  assert.match(write.sql, /WHEN s\.item_kind = 'quote' THEN CASE WHEN EXISTS \(\s+SELECT 1 FROM public\.cincy_voices_public_quotes q WHERE q\.id = s\.public_quote_id\)/);
  assert.equal(write.expected, readBackOf([...plan.items.map(goingLine), `go-live|${GO_LIVE}|10`]));
});

test('a quote added for someone already staged goes live with everything else of theirs', () => {
  // Run 1 stages two quotes for the newcomer. Run 2 adds a third and stages only that quote, since
  // their profile is staged already and unchanged. The newest approval of them now covers three
  // quotes, but nothing their profile writes changed, so the profile goes live, and with it the rest.
  const first = staged();
  const EXTRA = 'the monthly close stops being scary';
  const withThird = (w) => {
    withQuotes(w);
    w.proposals.people[NEWCOMER].quotes.push({ format_id: N2, text: EXTRA });
  };
  const second = restage(first.snapshot, { change: withThird, createdAt: NOW_2 });
  assert.deepEqual(second.people.map((person) => [person.participant_id, kinds(person)]), [[NEWCOMER, ['quote']]]);
  const snapshot = later(first.snapshot, CAPTURE_3, (s) => {
    s.public_state.staged.push(...stagedRows(second, { stagedAt: '2026-12-01T12:22:00Z' }));
  });
  const profileRow = snapshot.public_state.staged.find((row) => row.item_kind === 'profile' && row.participant_id === NEWCOMER);
  const added = snapshot.public_state.staged.find((row) => row.item_kind === 'quote' && row.quote_text === EXTRA);
  assert.notEqual(profileRow.evidence.seen.content_sha256, added.evidence.person.seen.content_sha256, 'the newest approval covers the added quote');

  // Their page changed after both reviewers cleared it, so it waits until both clear it again
  // (decision 40); their earlier answer still stands.
  const approvedAt = '2026-12-01T12:25:00Z';
  const notAgain = buildGoLive(goLiveArgs({ ...first, snapshot }, { now: NOW_3, approvedAt }));
  assert.deepEqual([...new Set(notAgain.stays.map((stay) => stay.participant_id))], [NEWCOMER]);
  assert.ok(notAgain.stays.every((stay) => stay.why.includes('their review before going live is not finished: '
    + 'the owner cleared their page before it was last staged; the second reviewer cleared their page before it was last staged')));
  const inputs = structuredClone(first.w.inputs);
  inputs.people[NEWCOMER].review.second.cleared_at = '2026-12-01T12:23:00Z';
  inputs.people[NEWCOMER].review.owner.confirmed_at = '2026-12-01T12:23:30Z';
  const plan = buildGoLive(goLiveArgs({ ...first, snapshot }, { now: NOW_3, approvedAt, inputs }));
  assert.deepEqual(plan.stays, []);
  assert.deepEqual(plan.expected, { profiles: 1, headshots: 1, clips: 5, quotes: 4 });

  // A profile staged under other confirmed facts than the newest approval still waits.
  const older = later(snapshot, CAPTURE_3, (s) => {
    s.public_state.staged.find((row) => row.item_kind === 'profile' && row.participant_id === NEWCOMER).evidence.seen.role = 'Former role';
  });
  const sorted = sortStaged({ snapshot: older, inputs, now: NOW_3, approvedAt, approvedBy: 'Sample Approver', goLiveId: GO_LIVE });
  const stays = sorted.stays.find(({ row }) => row.item_kind === 'profile' && row.participant_id === NEWCOMER);
  assert.ok(stays.why.includes('their confirmed details changed after the profile was staged; withdraw the profile and stage it again'));
});

test('the same words staged twice, in another form, go live once', () => {
  // Two plans made from one snapshot could each stage the same words. This copy differs by a
  // no-break space, which the tools count as a space and the database may not.
  const world = staged();
  const copyId = 'f8000000-0000-4000-8000-000000000001';
  const NBSP = 'Cash is a story about timing';
  const snapshot = later(world.snapshot, world.snapshot.captured_at, (s) => {
    const row = s.public_state.staged.find((entry) => entry.item_kind === 'quote' && entry.quote_text === CASH);
    s.public_state.staged.push({
      ...structuredClone(row), id: copyId, public_quote_id: 'f8000000-0000-4000-8000-000000000002', quote_text: NBSP,
      content_sha256: quoteFingerprint({ format_id: row.format_id, review_version: row.review_version, event_year: row.event_year, quote_text: NBSP }),
      staged_at: '2026-12-01T12:11:00Z', status_at: '2026-12-01T12:11:00Z',
    });
  });
  assert.equal(quoteWordsSha256(NBSP), quoteWordsSha256(CASH));
  const sorted = sortStaged({ snapshot, inputs: world.w.inputs, now: NOW_2, approvedAt: APPROVED, approvedBy: 'Sample Approver', goLiveId: GO_LIVE });
  assert.deepEqual(sorted.stays.map(({ row, why }) => [row.id, why]), [[copyId, ['the same words are going live in another quote of theirs; withdraw one of the two']]]);
  assert.equal(sorted.goes.filter((row) => row.item_kind === 'quote' && quoteWordsSha256(row.quote_text) === quoteWordsSha256(CASH)).length, 1);
});

test('a go-live never puts more quotes on a page than it shows, the live ones counted first', () => {
  // Two plans made from one snapshot could stage past the limit between them. The newcomer has two
  // quotes live and seven staged: six go, in page order, and the last waits.
  const MORE = [
    { format_id: N2, text: 'When you see it that way' },
    { format_id: N2, text: 'the monthly close stops being scary' },
    { format_id: N2, text: 'Cash is a story' },
    { format_id: N2, text: 'a story about timing' },
    { format_id: N4, text: 'or you are handing them a guess' },
    { format_id: N4, text: 'before you hand it to someone' },
  ];
  const SEVENTH = 'Write the process down';
  const world = live();
  const six = restage(world.snapshot, { change: (w) => { withQuotes(w); w.proposals.people[NEWCOMER].quotes = MORE; } });
  assert.equal(quotesOf(six, NEWCOMER).length, 6);
  const copyId = 'f8000000-0000-4000-8000-000000000001';
  const snapshot = later(world.snapshot, CAPTURE_4, (s) => {
    s.public_state.staged.push(...stagedRows(six, { stagedAt: '2026-12-01T12:31:30Z' }));
    const row = s.public_state.staged.find((entry) => entry.item_kind === 'quote' && entry.quote_text === MORE[5].text);
    s.public_state.staged.push({
      ...structuredClone(row), id: copyId, public_quote_id: 'f8000000-0000-4000-8000-000000000002', quote_text: SEVENTH,
      display_order: row.display_order + 1,
      content_sha256: quoteFingerprint({ format_id: row.format_id, review_version: row.review_version, event_year: row.event_year, quote_text: SEVENTH }),
    });
  });
  const sorted = sortStaged({
    snapshot, inputs: world.w.inputs, now: NOW_4, approvedAt: '2026-12-01T12:33:30Z', approvedBy: 'Sample Approver', goLiveId: GO_LIVE,
  });
  assert.deepEqual(sorted.stays.map(({ row, why }) => [row.id, why]),
    [[copyId, ['their page shows at most 8 quotes, and 8 of theirs are live or going; take one down first (G9)']]]);
  assert.equal(sorted.goes.filter((row) => row.item_kind === 'quote' && row.participant_id === NEWCOMER).length, 6);
});

test('the go-live brief lists each quote with the clip it comes from and its own hold handle', () => {
  const world = staged();
  const brief = goLiveBrief({ snapshot: world.snapshot, inputs: world.w.inputs, now: NOW_2 });
  assert.equal(brief.goes, 10);
  const [cash, process] = quotesOf(world.plan, NEWCOMER);
  const [robin] = quotesOf(world.plan, RETURNING);
  assert.ok(brief.text.includes(`- Quote 1: "${CASH}" (from "Cash is a story about timing") [${cash.id}]`));
  assert.ok(brief.text.includes(`- Quote 2: "${PROCESS}" (from "Write it down first") [${process.id}]`));
  assert.ok(brief.text.includes(`- Quote 1: "${WHO_DECIDES}" (from "Who decides what") [${robin.id}]`));
  assert.ok(brief.text.includes('Holding a clip does not hold the quotes taken from it.'));
});

test('a quote is held by its own item id; holding a clip holds none of its quotes, and holding a person holds theirs', () => {
  const world = staged();
  const [cash] = quotesOf(world.plan, NEWCOMER);
  const one = buildGoLive(goLiveArgs(world, { holds: [cash.id] }));
  assert.deepEqual(one.held.map((row) => [row.id, row.item_kind]), [[cash.id, 'quote']]);
  assert.deepEqual(one.expected, { profiles: 1, headshots: 1, clips: 5, quotes: 2 });
  assert.equal(goLiveSql(one).expected, readBackOf([...one.items.map(goingLine), `${cash.id}|quote|withdrawn|held`, `go-live|${GO_LIVE}|9`]));

  const clipHeld = buildGoLive(goLiveArgs(world, { holds: [`clip:${N2}`] }));
  assert.deepEqual(clipHeld.expected, { profiles: 1, headshots: 1, clips: 4, quotes: 3 });
  assert.ok(clipHeld.items.some((item) => item.id === cash.id), 'the quote from the held clip still goes');

  const personHeld = buildGoLive(goLiveArgs(world, { holds: [`person:${RETURNING}`] }));
  assert.deepEqual(personHeld.expected, { profiles: 1, headshots: 1, clips: 3, quotes: 2 });
});

test('a staged quote stays staged when its clip changed, is confidential or gone, or its record fails its fingerprint', () => {
  const process = (world) => quotesOf(world.plan, NEWCOMER)[1];
  const staysOf = (plan) => plan.stays.map((stay) => [stay.id, stay.item_kind, stay.why]);

  // The quote from the clip to swap in goes live although that clip is not staged...
  assert.ok(buildGoLive(goLiveArgs(staged())).items.some((item) => item.id === process(staged()).id));
  // ...and stays when that clip has a newer version now, is listed as confidential, or is gone.
  const newer = staged((s) => { s.clips.find((row) => row.format_id === N4).review_version = 'v2'; });
  assert.deepEqual(staysOf(buildGoLive(goLiveArgs(newer))), [[process(newer).id, 'quote', ['the clip it comes from has a newer version now; stage the quote again']]]);
  const world = staged();
  const inputs = structuredClone(world.w.inputs);
  inputs.confidential_clips = [N4];
  assert.deepEqual(staysOf(buildGoLive(goLiveArgs(world, { inputs }))), [[process(world).id, 'quote', ['the clip it comes from is listed as confidential']]]);
  const gone = staged((s) => { s.clips = s.clips.filter((row) => row.format_id !== N4); });
  assert.deepEqual(staysOf(buildGoLive(goLiveArgs(gone))), [[process(gone).id, 'quote', ['the clip it comes from is not in this snapshot']]]);

  const drifted = staged((s) => { s.public_state.staged.find((row) => row.quote_text === CASH).fingerprint_ok = false; });
  assert.deepEqual(staysOf(buildGoLive(goLiveArgs(drifted))), [[quotesOf(drifted.plan, NEWCOMER)[0].id, 'quote', ['its staged record does not match its own fingerprint']]]);
});

test('a staged quote whose words are live, or were taken down at someone\'s request, stays staged', () => {
  const sort = (snapshot, inputs) => sortStaged({
    snapshot, inputs, now: NOW_4, approvedAt: '2026-12-01T12:33:30Z', approvedBy: 'Sample Approver', goLiveId: GO_LIVE,
  });
  const world = live();
  const copyId = 'f8000000-0000-4000-8000-000000000001';

  // The same words live already.
  const twice = stagedCopy(later(world.snapshot, CAPTURE_4), CASH);
  const liveAgain = sort(twice, world.w.inputs);
  assert.deepEqual(liveAgain.stays.map(({ row, why }) => [row.id, why]), [[copyId, ['the same words are live on their page; take that quote down first (G9)']]]);

  // The live quote taken down at someone's request: its words stay off until the owner says so.
  const request = takedown(world, { quote: publicQuoteId(world.snapshot, CASH) }, { reason: 'participant_request' });
  const after = stagedCopy(later(applyTakedown(world.snapshot, request, TAKEN_DOWN), CAPTURE_4), CASH);
  assert.deepEqual(sort(after, world.w.inputs).stays.map(({ row, why }) => [row.id, why]),
    [[copyId, ['these words were taken down at someone\'s request, and the owner has not said they may come back']]]);
  assert.deepEqual(sort(after, withRestage(world.w.inputs)).goes.map((row) => row.id), [copyId]);
});

// ---------------------------------------------------------------------------------------------
// Words held back at someone's request (decision 39)
// ---------------------------------------------------------------------------------------------

test('words taken down at someone\'s request are held back until the owner says otherwise, and only those words', () => {
  const world = live();
  const cashId = publicQuoteId(world.snapshot, CASH);
  const request = takedown(world, { quote: cashId }, { reason: 'participant_request' });
  assert.equal(request.reason, 'participant_request', 'a quote taken down on its own keeps the bare reason');
  const after = later(applyTakedown(world.snapshot, request, TAKEN_DOWN), CAPTURE_4);
  assert.deepEqual(heldBackOf(after, world.w.inputs), [quoteWordsSha256(CASH)]);
  assert.deepEqual(heldBackOf(after, world.w.inputs, RETURNING), []);
  assert.equal(quoteWordsSha256(' CASH is a  story about timing '), quoteWordsSha256(CASH), 'the same words in any capitals or spacing');

  // Proposing those words again is refused; the other quote of theirs is not.
  const problems = contentFrom(world.w, after).problems;
  assert.ok(problems.includes(HELD_BACK));
  assert.ok(!problems.some((problem) => problem.includes('quotes[1]')));

  // The owner's word, recorded after the request, lifts it; one recorded before does not.
  assert.deepEqual(heldBackOf(after, withRestage(world.w.inputs)), []);
  assert.ok(!contentFrom(world.w, after, withRestage(world.w.inputs)).problems.includes(HELD_BACK));
  assert.deepEqual(heldBackOf(after, withRestage(world.w.inputs, '2026-12-01T12:00:00Z')), [quoteWordsSha256(CASH)]);

  // A takedown the owner asked for holds nothing back.
  const owner = later(applyTakedown(world.snapshot, takedown(world, { quote: cashId }), TAKEN_DOWN), CAPTURE_4);
  assert.deepEqual(heldBackOf(owner, world.w.inputs), []);
});

test('a staged quote withdrawn at someone\'s request before the go-live holds its words back the same way', () => {
  const world = staged();
  const [cash] = quotesOf(world.plan, NEWCOMER);
  const plan = buildWithdrawal({
    snapshot: world.snapshot, itemIds: [cash.id], reason: 'participant_request', by: 'Sample Owner', withdrawalId: TAKEDOWN,
    nonce: NONCE, createdAt: NOW_2,
  });
  assert.equal(plan.reason, 'participant_request');
  const after = later(world.snapshot, CAPTURE_4, (s) => {
    Object.assign(s.public_state.staged.find((row) => row.id === cash.id), {
      status: 'withdrawn', status_at: TAKEN_DOWN, withdrawn_reason: plan.reason, withdrawn_by: plan.by,
    });
  });
  assert.deepEqual(heldBackOf(after, world.w.inputs), [quoteWordsSha256(CASH)]);
  assert.deepEqual(heldBackOf(after, withRestage(world.w.inputs)), []);
});

// ---------------------------------------------------------------------------------------------
// Takedowns
// ---------------------------------------------------------------------------------------------

test('one quote comes down on its own: its public row removed before the ledger is stamped, then read back', () => {
  const world = live();
  const cashId = publicQuoteId(world.snapshot, CASH);
  const [cash] = quotesOf(world.plan, NEWCOMER);
  const plan = takedown(world, { quote: cashId });
  assert.deepEqual(plan.target, { quote: cashId });
  assert.deepEqual([plan.clips, plan.headshots, plan.leaders, plan.staged], [[], [], [], []]);
  assert.deepEqual(plan.quotes.map((row) => [row.staged_item_id, row.public_quote_id, row.quote_text, row.public_row]), [[cash.id, cashId, CASH, true]]);
  assert.deepEqual(plan.names, { [NEWCOMER]: 'Nell Newcomer' });
  assert.equal(takedownSql(plan, { dryRun: true }).proof, `${NONCE}:2`);
  const sql = takedownSql(plan);
  const remove = sql.sql.indexOf('DELETE FROM public.cincy_voices_public_quotes q');
  assert.ok(remove > 0, 'the public quote row is removed');
  assert.ok(sql.sql.includes('public quote rows removed'));
  assert.ok(remove < sql.sql.indexOf('UPDATE public.cincy_voices_publication_ledger'), 'before the ledger is stamped');
  assert.equal(sql.expected, readBackOf([`${cash.id}|quote|down|gone`]));

  assert.throws(() => takedown(world, { quote: 'not-a-uuid' }), /quote: not a public quote id/);
  assert.throws(() => takedown(world, { quote: 'f7000000-0000-4000-8000-000000000001' }), /nothing of that is live or staged/);
  // The same words staged again stay staged, with a note.
  const again = takedown({ ...world, snapshot: stagedCopy(world.snapshot, CASH) }, { quote: cashId });
  assert.ok(again.notes.includes('the same words are staged again; they stay staged, and the go-live holds them back only when the takedown was at someone\'s request'));
});

test('a clip that comes down leaves the quotes from it up, and a person\'s takedown takes their quotes too', () => {
  const world = live();
  const clip = takedown(world, { clip: R1 });
  assert.deepEqual(clip.quotes, []);
  assert.ok(clip.notes.includes('a live quote comes from this clip and stays up; take it down on its own if they should go too'));

  const person = takedown(world, { person: RETURNING });
  assert.deepEqual(person.quotes.map((row) => row.quote_text), [WHO_DECIDES]);
  const sql = takedownSql(person);
  assert.ok(sql.sql.includes('DELETE FROM public.cincy_voices_public_quotes q'));
  const stagedId = (format) => itemsOf(world.plan).find((item) => item.format_id === format && item.item_kind === 'clip').id;
  assert.equal(sql.expected, readBackOf([
    `${stagedId(R1)}|clip|down|gone`, `${stagedId(RG)}|clip|down|gone`, `${quotesOf(world.plan, RETURNING)[0].id}|quote|down|gone`,
  ]));
  assert.equal(takedownSql(person, { dryRun: true }).proof, `${NONCE}:6`, "two clip rows and a quote row removed, three ledger rows stamped");
});

test('someone new whose last clip comes down goes private, with their headshot and quotes', () => {
  const world = live();
  const twoDown = later(world.snapshot, CAPTURE_3, (s) => {
    for (const format of [N1, N2]) {
      const ledger = s.public_state.ledger.find((row) => row.format_id === format && row.item_kind === 'clip');
      Object.assign(ledger, { takedown_at: PUBLISHED, takedown_reason: 'owner_request', takedown_by: 'Sample Owner' });
      s.public_state.clips = s.public_state.clips.filter((row) => row.ledger_id !== ledger.id);
    }
  });
  const plan = takedown({ ...world, snapshot: twoDown }, { clip: N3 });
  assert.deepEqual(plan.quotes.map((row) => row.quote_text).sort(), [CASH, PROCESS].sort());
  assert.deepEqual(plan.headshots.map((row) => row.headshot_path), [HEADSHOT_NAME]);
  assert.equal(plan.leaders[0].restore.visibility, 'private');
  assert.ok(plan.notes.includes('Nell Newcomer joined the site in 2026 and would have no clip left on it, so their profile goes back to private and their headshot and quotes come down too (decision 26)'));
  const after = applyTakedown(twoDown, plan, TAKEN_DOWN);
  assert.deepEqual(after.public_state.quotes.map((row) => row.quote_text), [WHO_DECIDES]);
});

// ---------------------------------------------------------------------------------------------
// Verify and the audit
// ---------------------------------------------------------------------------------------------

test('verify looks for each quote by its own id on the profile: shown after a go-live, gone after a takedown', () => {
  const world = staged();
  const [cash, process] = quotesOf(world.plan, NEWCOMER);
  const [robin] = quotesOf(world.plan, RETURNING);
  const plan = buildGoLive(goLiveArgs(world, { holds: [process.id] }));
  const quoteChecks = (checks) => checks.filter((check) => /^(held )?quote "/.test(check.what)).map((check) => [check.what, check.expect, check.url, check.find]);
  const goLive = verifyChecks({ kind: 'go-live', plan, snapshot: world.snapshot, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  assert.deepEqual(quoteChecks(goLive.checks), [
    [`quote "${WHO_DECIDES}" on /leaders/robin-returning`, 'shows', `${SITE_ORIGIN}/leaders/robin-returning`, { any: [robin.public_quote_id] }],
    [`quote "${CASH}" on /leaders/sample-0002`, 'shows', `${SITE_ORIGIN}/leaders/sample-0002`, { any: [cash.public_quote_id] }],
    [`held quote "${PROCESS}" on /leaders/sample-0002`, 'lacks', `${SITE_ORIGIN}/leaders/sample-0002`, { any: [process.public_quote_id] }],
  ]);

  const lived = live();
  const cashId = publicQuoteId(lived.snapshot, CASH);
  const down = verifyChecks({ kind: 'takedown', plan: takedown(lived, { quote: cashId }), snapshot: lived.snapshot, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  assert.deepEqual(quoteChecks(down.checks), [[`quote "${CASH}" on /leaders/sample-0002`, 'lacks', `${SITE_ORIGIN}/leaders/sample-0002`, { any: [cashId] }]]);
  assert.equal(down.checks.length, 1, 'nothing else changes');
});

test('the audit checks each live quote against its owner, the clip it comes from, and its public row', () => {
  const world = live();
  const audit = (snapshot, inputs = world.w.inputs) => auditFindings({
    snapshot, evaluation: evaluate({ snapshot, inputs, decisions: null, now: NOW_3 }), assets: {}, files: [],
  });
  const quoteFindings = (result) => result.findings.filter((finding) => finding.what.includes('quote')).map((finding) => [finding.code, finding.what, finding.detail]);
  const cashName = `live quote of Nell Newcomer ("${CASH}")`;

  const clean = audit(world.snapshot);
  assert.deepEqual(quoteFindings(clean), []);
  assert.equal(clean.counts.live_quotes, 3);
  assert.match(auditReport(clean, { capturedAt: CAPTURE_3, auditedAt: NOW_3 }), /Live: 5 clips, 1 headshot and 3 quotes\./);

  const changed = later(world.snapshot, CAPTURE_3, (s) => { s.public_state.quotes.find((row) => row.quote_text === CASH).fingerprint_ok = false; });
  assert.deepEqual(quoteFindings(audit(changed)), [['no_longer_qualifies', cashName, 'The public row no longer matches what was approved.']]);

  const confidential = structuredClone(world.w.inputs);
  confidential.confidential_clips = [N2];
  assert.deepEqual(quoteFindings(audit(world.snapshot, confidential)), [['no_longer_qualifies', cashName, 'The clip it comes from is listed as confidential.']]);

  const moved = structuredClone(world.w.inputs);
  moved.people[NEWCOMER].match.public_leader_id = ROW_GUEST;
  const owner = quoteFindings(audit(world.snapshot, moved)).filter(([, what]) => what.startsWith('live quote of Nell Newcomer'));
  assert.equal(owner.length, 2);
  for (const [code, , detail] of owner) {
    assert.equal(code, 'no_longer_qualifies');
    assert.match(detail, /^Its owner does not qualify now \(.*approval_stale.*\)\.$/);
  }

  const missing = later(world.snapshot, CAPTURE_3, (s) => { s.public_state.quotes = s.public_state.quotes.filter((row) => row.quote_text !== CASH); });
  assert.deepEqual(quoteFindings(audit(missing)), [['live_not_shown', cashName, 'the ledger says it is live, and no public quote row shows it']]);

  const stray = later(world.snapshot, CAPTURE_3, (s) => {
    const shown = s.public_state.quotes.find((row) => row.quote_text === CASH);
    Object.assign(s.public_state.ledger.find((row) => row.id === shown.ledger_id), { takedown_at: PUBLISHED, takedown_reason: 'owner_request', takedown_by: 'Sample Owner' });
  });
  assert.deepEqual(quoteFindings(audit(stray)), [['shown_not_live', `public quote "${CASH}"`, 'it shows on the site with no live ledger row']]);
});
