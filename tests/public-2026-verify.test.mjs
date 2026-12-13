// verify and audit (Task B4), end to end through the command line, with the fake video host,
// public bucket and site from tests/public-2026-publish-world.mjs. The fake site draws its pages
// from a snapshot the way the real one does: each public leader's page with their name, role,
// company, lead quote, LinkedIn link, headshot and clip pictures, each topic's clip pictures, and the
// year page's links. Made-up people, clips, keys and ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/public-2026/cli.mjs';
import { goLiveSql } from '../scripts/public-2026/lib/go-live-plan.mjs';
import { PUBLIC_HEADSHOT_BUCKET } from '../scripts/public-2026/lib/headshot-store.mjs';
import { withdrawalSql } from '../scripts/public-2026/lib/stage-plan.mjs';
import { takedownSql } from '../scripts/public-2026/lib/takedown-plan.mjs';
import { htmlText, judgeAnswer, runChecks, siteOrigin, verifyChecks } from '../scripts/public-2026/lib/verify.mjs';
import { N3, NEWCOMER, R1, RG } from './public-2026-packet-world.mjs';
import { BATCH, madeIds, proofText, readJson, run, saveSnapshot, stagedBatch } from './public-2026-publish-flow.mjs';
import { CLEAN_JPEG, SITE_ORIGIN, STORAGE_ORIGIN, applyGoLive, applyTakedown, later } from './public-2026-publish-world.mjs';

// ---------------------------------------------------------------------------------------------
// The fake site
// ---------------------------------------------------------------------------------------------

const html = (parts) => `<!DOCTYPE html><html><body>${parts.filter(Boolean).join('')}</body></html>`;
// What the live site sends, with a 200, for a profile that is not there: the loading screen, then
// the not-found page, marked noindex.
const LIVE_NOT_FOUND_PAGE = '<!DOCTYPE html><html><head><meta name="robots" content="noindex"/></head><body><div class="h-screen"></div><template data-dgst="NEXT_NOT_FOUND"></template><h1>Leader Not Found</h1></body></html>';
const picture = (playbackId) => `<img src="https://image.mux.com/${playbackId}/thumbnail.jpg?time=2&amp;width=640"/>`;

// The pages a visitor gets for a snapshot.
function renderSite(snapshot) {
  const pages = new Map();
  const state = snapshot.public_state;
  const live = new Set(state.ledger.filter((row) => row.takedown_at === null).map((row) => row.id));
  const clips = state.clips.filter((clip) => live.has(clip.ledger_id));
  const leaders = snapshot.site.leaders.filter((leader) => leader.visibility === 'public' && leader.slug);
  for (const leader of leaders) {
    const shot = leader.headshot_path
      ? `/_next/image?url=${encodeURIComponent(`${STORAGE_ORIGIN}/storage/v1/object/public/${PUBLIC_HEADSHOT_BUCKET}/${leader.headshot_path}`)}&amp;w=640&amp;q=75`
      : `/headshots/${leader.slug}.jpg`;
    pages.set(`/leaders/${leader.slug}`, {
      status: 200,
      html: html([
        `<img alt="${htmlText(leader.name)}" src="${shot}"/>`,
        `<h1>${htmlText(leader.name)}</h1>`,
        leader.role || leader.company ? `<p>${htmlText(leader.role ?? '')}<!-- --> · <!-- -->${htmlText(leader.company ?? '')}</p>` : '',
        leader.hero_quote ? `<blockquote>“<!-- -->${htmlText(leader.hero_quote)}<!-- -->”</blockquote>` : '',
        leader.linkedin_url ? `<a href="${htmlText(leader.linkedin_url)}" target="_blank">LinkedIn</a>` : '',
        ...clips.filter((clip) => clip.leader_id === leader.id).map((clip) => picture(clip.mux_playback_id)),
      ]),
    });
  }
  for (const topic of snapshot.site.topics) {
    pages.set(`/topics/${topic.slug}`, { status: 200, html: html(clips.filter((clip) => clip.topic_id === topic.id).map((clip) => picture(clip.mux_playback_id))) });
  }
  const year = leaders.filter((leader) => clips.some((clip) => clip.leader_id === leader.id && clip.event_year === 2026));
  if (year.length > 0) pages.set('/2026', { status: 200, html: html(year.map((leader) => `<a href="/leaders/${leader.slug}">${htmlText(leader.name)}</a>`)) });
  return pages;
}

const verifyArgs = (s, op, site = SITE_ORIGIN) => ['verify', '--batch', BATCH, '--op', op, '--site', site, '--env-file', s.envFile];

// A printed result line for `what`, with this outcome ("ok", "FAIL" or "unchecked").
function lineFor(lines, outcome, what) {
  return lines.find((line) => {
    if (!line.startsWith(outcome)) return false;
    const rest = line.slice(9).trim();
    return rest === what || rest.startsWith(`${what}: `);
  });
}

// Runs a command that is expected to refuse, and returns what it printed and the error.
async function runRefused(t, argv, opts) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  let error = null;
  try {
    await main(argv, opts);
  } catch (caught) {
    error = caught;
  } finally {
    t.mock.restoreAll();
  }
  assert.ok(error, `expected ${argv[0]} to refuse`);
  return { lines, error };
}

// The go-live of everything staged but the group clip, confirmed. Returns the snapshot the site
// shows once the database has it.
async function wentLive(t) {
  const { s, plan, snapshot } = await stagedBatch(t);
  const opts = s.at('2026-12-01T12:21:00Z');
  const words = path.join(s.root, 'words.txt');
  fs.writeFileSync(words, 'Yes, take it live, but hold the group clip.\n');
  const planned = await run(t, ['go-live-plan', '--batch', BATCH, '--approved-by', 'Sample Approver', '--approved-at', '2026-12-01T12:15:00Z',
    '--words-file', words, '--run-by', 'Sample Runner', '--hold', `clip:${RG}`], opts);
  const op = /^go-live (go-live-\S+) planned/.exec(planned[0])[1];
  const goLive = readJson(path.join(s.publish(op), 'plan.json'));
  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(goLiveSql(goLive, { dryRun: true }).proof)], opts);
  return { s, plan, snapshot, op, goLive, opts, after: applyGoLive(snapshot, goLive, { publishedAt: '2026-12-01T12:22:00Z' }) };
}

// ---------------------------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------------------------

test('verify after a go-live: pages, video addresses, the headshot file, the held clip, and the private copies', async (t) => {
  const { s, plan, op, goLive, opts, after } = await wentLive(t);
  await assert.rejects(() => run(t, verifyArgs(s, op), opts), /is not confirmed yet\. Run verify after confirm/);
  await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', goLiveSql(goLive).expected, '--env-file', s.envFile], opts);
  await assert.rejects(() => run(t, verifyArgs(s, op, 'https://voices.sample.test/leaders'), opts), /--site is the site's address alone/);
  await assert.rejects(() => run(t, verifyArgs(s, op, 'http://voices.sample.test'), opts), /--site is the site's address alone/);

  // Before the redeploy the site still shows what it showed before: verify fails and says why.
  s.hosts.site = renderSite(s.snapshot);
  await assert.rejects(() => run(t, verifyArgs(s, op), opts), /checks failed .*Pages can be cached for up to an hour: redeploy, then run verify again/);

  s.hosts.site = renderSite(after);
  s.hosts.calls.length = 0;
  const lines = await run(t, verifyArgs(s, op), opts);
  const summary = lines.at(-1);
  assert.match(summary, new RegExp(`^verify ${op} on ${SITE_ORIGIN}: \\d+ ok, 0 failed, 0 not checked$`));
  assert.ok(lines.slice(0, -1).every((line) => line.startsWith('ok ')), lines.join('\n'));

  const items = plan.people.flatMap((person) => person.items);
  const title = (formatId) => items.find((item) => item.format_id === formatId).title;
  for (const what of [
    'profile name on /leaders/sample-0002',
    'profile role on /leaders/sample-0002',
    'profile company on /leaders/sample-0002',
    'profile lead quote on /leaders/sample-0002',
    'headshot file answers',
    'headshot on /leaders/sample-0002',
    `clip "${title(R1)}" on /leaders/robin-returning`,
    'link to /leaders/robin-returning on /2026',
    'link to /leaders/sample-0002 on /2026',
    `"${title(R1)}": public video address answers`,
    `"${title(R1)}": the private version still plays with a signed link`,
    `held clip "${title(RG)}" on /leaders/robin-returning`,
    `held "${title(RG)}": public video address stopped`,
  ]) assert.ok(lineFor(lines, 'ok', what), `expected "ok ${what}" in:\n${lines.join('\n')}`);

  // Each page is asked once; nothing is sent but GETs; the private copies are asked with tokens
  // the fake host accepted, so the signed checks passed on good links only.
  const pageCalls = s.hosts.calls.filter((call) => call.startsWith('GET site '));
  assert.equal(new Set(pageCalls).size, pageCalls.length);
  assert.ok(s.hosts.calls.every((call) => call.startsWith('GET ')));
  assert.ok(s.hosts.calls.includes(`GET stream /${madeIds(s)[items.find((item) => item.format_id === R1).id]}.m3u8`));
  const saved = fs.readdirSync(s.publish(op)).filter((name) => /^verify-\d{8}T\d{6}Z\.txt$/.test(name));
  assert.equal(saved.length, 1);
  assert.match(fs.readFileSync(path.join(s.publish(op), saved[0]), 'utf8'), /0 failed, 0 not checked/);
});

test('verify after a person\'s takedown checks the reverse: pages gone or without them, video and file stopped', async (t) => {
  const { s, snapshot } = await stagedBatch(t);
  const goLive = {
    go_live_id: '60000000-0000-4000-8000-000000000001', approved_by: 'Sample Approver', approved_at: '2026-12-01T12:15:00Z',
    recorded_by: 'Sample Runner', published_by: 'Sample Runner', held: [],
    items: snapshot.public_state.staged.map((row) => ({ id: row.id, content_sha256: row.content_sha256 })),
  };
  const live = later(applyGoLive(snapshot, goLive, { publishedAt: '2026-12-01T12:22:00Z' }), '2026-12-01T12:30:00Z');
  saveSnapshot(s.dir, live);
  const opts = s.at('2026-12-01T12:31:00Z');
  const planned = await run(t, ['takedown-plan', '--batch', BATCH, '--person', NEWCOMER, '--reason', 'participant_request', '--by', 'Sample Owner'], opts);
  const op = /^takedown (takedown-\S+) planned/.exec(planned[0])[1];
  const takedown = readJson(path.join(s.publish(op), 'plan.json'));
  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(takedownSql(takedown, { dryRun: true }).proof), '--env-file', s.envFile], opts);
  await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', takedownSql(takedown).expected, '--env-file', s.envFile], opts);

  // The site as it was: the video and the file have stopped, the pages have not.
  s.hosts.site = renderSite(live);
  const { lines: stale, error } = await runRefused(t, verifyArgs(s, op), opts);
  assert.match(error.message, /checks? failed/);
  assert.ok(lineFor(stale, 'FAIL', 'profile on /leaders/sample-0002'), stale.join('\n'));
  assert.ok(stale.some((line) => line.startsWith('ok') && line.includes('public video address stopped')));
  assert.ok(lineFor(stale, 'ok', 'headshot file removed'));

  s.hosts.site = renderSite(applyTakedown(live, takedown, '2026-12-01T12:32:00Z'));
  const lines = await run(t, verifyArgs(s, op), opts);
  assert.match(lines.at(-1), /: \d+ ok, 0 failed, 0 not checked$/);
  for (const what of ['profile on /leaders/sample-0002', 'link to /leaders/sample-0002 on /2026', 'headshot file removed']) {
    assert.ok(lineFor(lines, 'ok', what), `expected "ok ${what}" in:\n${lines.join('\n')}`);
  }
  assert.equal(lines.filter((line) => line.startsWith('ok') && line.endsWith('the private version still plays with a signed link')).length, 3);
  assert.ok(!lines.some((line) => line.includes('robin-returning')), 'the returning leader\'s page is not part of the newcomer\'s takedown');

  // The live site answers 200 with its not-found page, not 404, for a profile that is not there
  // (seen in the G6 drill, 2026-12-09). That counts as gone too.
  s.hosts.site.set('/leaders/sample-0002', { status: 200, html: LIVE_NOT_FOUND_PAGE });
  const asLive = await run(t, verifyArgs(s, op), opts);
  assert.ok(lineFor(asLive, 'ok', 'profile on /leaders/sample-0002'), asLive.join('\n'));
  assert.match(asLive.at(-1), /: \d+ ok, 0 failed, 0 not checked$/);
});

test('verify after a withdrawal: the video address stopped and the private copy still plays', async (t) => {
  const { s, plan } = await stagedBatch(t);
  const opts = s.at('2026-12-01T12:21:00Z');
  const n3 = plan.people[1].items.find((item) => item.format_id === N3);
  const planned = await run(t, ['withdraw-plan', '--batch', BATCH, '--item', n3.id, '--reason', 'owner changed their mind', '--by', 'Sample Owner'], opts);
  const op = /^withdrawal (withdraw-\S+) planned/.exec(planned[0])[1];
  const withdrawal = readJson(path.join(s.publish(op), 'plan.json'));
  await run(t, ['prepare', '--batch', BATCH, '--op', op, '--proof', proofText(withdrawalSql(withdrawal, { dryRun: true }).proof)], opts);
  await run(t, ['confirm', '--batch', BATCH, '--op', op, '--read-back', withdrawalSql(withdrawal).expected, '--env-file', s.envFile], opts);
  const lines = await run(t, verifyArgs(s, op), opts);
  assert.deepEqual(lines.slice(0, 2), [
    `ok        withdrawn "${n3.title}": public video address stopped`,
    `ok        "${n3.title}": the private version still plays with a signed link`,
  ]);
  assert.match(lines.at(-1), /: 2 ok, 0 failed, 0 not checked$/);
});

test('an answer that is not clear is never a pass', async () => {
  const page = { what: 'clip on /leaders/x', expect: 'lacks', url: `${SITE_ORIGIN}/leaders/x`, find: { any: ['abc'] } };
  assert.equal(judgeAnswer(page, { error: 'no answer' }).outcome, 'unchecked');
  assert.equal(judgeAnswer(page, { status: 500 }).outcome, 'unchecked');
  assert.equal(judgeAnswer(page, { status: 302 }).outcome, 'unchecked');
  assert.equal(judgeAnswer(page, { status: 403 }).outcome, 'unchecked');
  assert.equal(judgeAnswer(page, { status: 404 }).outcome, 'ok');
  assert.equal(judgeAnswer(page, { status: 200, text: '<img src="x/abc/y">' }).outcome, 'fail');
  assert.equal(judgeAnswer({ ...page, expect: 'shows' }, { status: 404 }).outcome, 'fail');
  assert.equal(judgeAnswer({ ...page, expect: 'gone' }, { status: 200, text: '' }).outcome, 'fail');
  assert.equal(judgeAnswer({ what: 'file', expect: 'stopped', url: 'x' }, { status: 400 }).outcome, 'ok');
  assert.equal(judgeAnswer({ what: 'file', expect: 'stopped', url: 'x' }, { status: 200 }).outcome, 'fail');
  assert.equal(judgeAnswer({ what: 'video', expect: 'plays', url: 'x' }, { status: 403 }).outcome, 'fail');
  // Only an answer that shows the address no longer serves counts as stopped.
  for (const status of [403, 404, 410]) assert.equal(judgeAnswer({ what: 'video', expect: 'stopped', url: 'x' }, { status }).outcome, 'ok', String(status));
  for (const status of [401, 408, 412, 429]) assert.equal(judgeAnswer({ what: 'video', expect: 'stopped', url: 'x' }, { status }).outcome, 'unchecked', String(status));
  assert.equal(judgeAnswer({ what: 'video', expect: 'plays', url: 'x' }, { status: 429 }).outcome, 'unchecked');
  assert.equal(judgeAnswer(page, { status: 429 }).outcome, 'unchecked');

  // The live site's not-found page answers 200. It counts as not there, and only it does: a live
  // profile also carries the not-found words in its page data, but no noindex tag or digest.
  const profile = { what: 'profile on /leaders/x', expect: 'gone', url: `${SITE_ORIGIN}/leaders/x` };
  assert.deepEqual(judgeAnswer(profile, { status: 200, text: LIVE_NOT_FOUND_PAGE }), { outcome: 'ok', detail: 'the site shows its not-found page' });
  assert.equal(judgeAnswer(profile, { status: 200, text: '<html><body><h1>Max</h1><script>self.__next_f.push([1,"Leader Not Found"])</script></body></html>' }).outcome, 'fail');
  assert.equal(judgeAnswer(profile, { status: 200, text: '<html><head><meta name="robots" content="noindex"/></head><body>A page</body></html>' }).outcome, 'fail');
  assert.equal(judgeAnswer(page, { status: 200, text: LIVE_NOT_FOUND_PAGE }).outcome, 'ok');
  assert.deepEqual(judgeAnswer({ ...page, expect: 'shows' }, { status: 200, text: LIVE_NOT_FOUND_PAGE }), { outcome: 'fail', detail: 'the site shows its not-found page' });

  const checks = [
    page,
    { ...page, find: { any: ['def'] } },
    { what: 'video', expect: 'plays', url: 'https://stream.mux.com/abc.m3u8' },
    { what: 'private', expect: 'plays', signed: 'abc' },
    { what: 'no address', expect: 'shows', url: null, blocked: 'their profile row has no usable web address' },
  ];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    throw new TypeError('fetch failed');
  };
  const results = await runChecks(checks, { fetchImpl, sign: () => { throw new Error('no key'); } });
  assert.deepEqual(results.map((result) => [result.outcome, result.detail]), [
    ['unchecked', 'no answer'], ['unchecked', 'no answer'], ['unchecked', 'no answer'],
    ['unchecked', 'a signed link could not be made'], ['unchecked', 'their profile row has no usable web address'],
  ]);
  assert.deepEqual(calls, [`${SITE_ORIGIN}/leaders/x`, 'https://stream.mux.com/abc.m3u8'], 'a page is asked once, and nothing is asked without an address');
});

test('the site address is an origin: https, or http on this computer', () => {
  assert.equal(siteOrigin('https://voices.sample.test'), 'https://voices.sample.test');
  assert.equal(siteOrigin('https://voices.sample.test/'), 'https://voices.sample.test');
  assert.equal(siteOrigin('http://localhost:3000'), 'http://localhost:3000');
  for (const bad of ['voices.sample.test', 'http://voices.sample.test', 'https://voices.sample.test/2026', 'https://user:pw@voices.sample.test', 'https://voices.sample.test?x=1']) {
    assert.throws(() => siteOrigin(bad), /--site/, bad);
  }
});

test('a value taken back is not looked for inside the value put back, and names are matched as the page writes them', () => {
  const snapshot = {
    site: { leaders: [{ id: 'L', name: 'Pat O\'Neil & Co', slug: 'pat' }], topics: [] },
    public_state: { staged: [], clips: [] },
    clips: [],
  };
  const plan = {
    clips: [], headshots: [], staged: [],
    leaders: [{ leader_id: 'L', restore: { role: 'Fractional CFO', company: 'Old Books' }, current: { role: 'CFO', company: 'New Books' }, changed_by_hand: [], headshot_path_after: null }],
  };
  const { checks } = verifyChecks({ kind: 'takedown', plan, snapshot, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  assert.deepEqual(checks.map((check) => [check.what, check.expect, check.find.any[0]]), [
    ['profile role put back on /leaders/pat', 'shows', 'Fractional CFO'],
    ['profile company taken back on /leaders/pat', 'lacks', 'New Books'],
    ['profile company put back on /leaders/pat', 'shows', 'Old Books'],
  ]);
  assert.equal(htmlText('Pat O\'Neil & Co <b>"x"</b>'), 'Pat O&#x27;Neil &amp; Co &lt;b&gt;&quot;x&quot;&lt;/b&gt;');
});

test('a LinkedIn address is looked for as a whole link, going live, taken back and put back', () => {
  const snapshot = {
    site: { leaders: [{ id: 'L', name: 'Pat Sample', slug: 'pat' }, { id: 'M', name: 'Max Sample', slug: 'max' }], topics: [] },
    public_state: { staged: [{ id: 'S', item_kind: 'profile', leader_id: 'L', leader_values: { linkedin_url: 'https://www.linkedin.com/in/pat-sample' } }], clips: [] },
    clips: [],
  };
  const goLive = verifyChecks({ kind: 'go-live', plan: { items: [{ id: 'S' }], held: [] }, snapshot, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  assert.deepEqual(goLive.checks.map((check) => [check.what, check.expect, check.find.any]), [
    ['profile LinkedIn link on /leaders/pat', 'shows', ['https://www.linkedin.com/in/pat-sample"', 'https://www.linkedin.com/in/pat-sample\\"', 'https://www.linkedin.com/in/pat-sample?', 'https://www.linkedin.com/in/pat-sample#']],
  ]);

  // A shorter address put back is still looked for as gone: whole links cannot be found inside each other.
  const plan = {
    clips: [], headshots: [], staged: [],
    leaders: [
      { leader_id: 'L', restore: { linkedin_url: null }, current: { linkedin_url: 'https://www.linkedin.com/in/pat-sample' }, changed_by_hand: [], headshot_path_after: null },
      { leader_id: 'M', restore: { linkedin_url: 'https://www.linkedin.com/in/max' }, current: { linkedin_url: 'https://www.linkedin.com/in/max-sample' }, changed_by_hand: [], headshot_path_after: null },
    ],
  };
  const { checks } = verifyChecks({ kind: 'takedown', plan, snapshot, site: SITE_ORIGIN, storageOrigin: STORAGE_ORIGIN });
  assert.deepEqual(checks.map((check) => [check.what, check.expect, check.find.any[0]]), [
    ['profile LinkedIn link taken back on /leaders/pat', 'lacks', 'https://www.linkedin.com/in/pat-sample"'],
    ['profile LinkedIn link taken back on /leaders/max', 'lacks', 'https://www.linkedin.com/in/max-sample"'],
    ['profile LinkedIn link put back on /leaders/max', 'shows', 'https://www.linkedin.com/in/max"'],
  ]);
  const pageWith = (url) => `<a href="${url}" target="_blank">LinkedIn</a>`;
  const holds = (html, find) => find.any.some((needle) => html.includes(needle));
  assert.equal(holds(pageWith('https://www.linkedin.com/in/max'), checks[1].find), false, 'the longer address taken back is not found in the shorter one put back');
  assert.equal(holds(pageWith('https://www.linkedin.com/in/max-sample'), checks[2].find), false, 'the shorter address put back is not found in the longer one');
});

// ---------------------------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------------------------

test('the audit finds nothing when all is as recorded, then flags a changed version, a missing video, a lost public ID and orphans', async (t) => {
  const { s, snapshot } = await stagedBatch(t);
  const goLive = {
    go_live_id: '60000000-0000-4000-8000-000000000001', approved_by: 'Sample Approver', approved_at: '2026-12-01T12:15:00Z',
    recorded_by: 'Sample Runner', published_by: 'Sample Runner', held: [],
    items: snapshot.public_state.staged.map((row) => ({ id: row.id, content_sha256: row.content_sha256 })),
  };
  const live = later(applyGoLive(snapshot, goLive, { publishedAt: '2026-12-01T12:22:00Z' }), '2026-12-01T12:30:00Z');
  saveSnapshot(s.dir, live);
  const opts = s.at('2026-12-01T12:31:00Z');
  const audit = ['audit', '--batch', BATCH, '--env-file', s.envFile];
  const clean = await run(t, audit, opts);
  assert.deepEqual(clean, [`audit: 0 findings, saved in ${path.join(s.dir, 'audit-20261201T123000Z.md')}. Nothing was changed.`]);
  assert.ok(s.hosts.calls.slice(-7).every((call) => call.startsWith('GET mux') || call.startsWith('POST storage /storage/v1/object/list')));

  // A newer version of the first clip in the portal, its video gone at the host for another, the
  // public ID of a third deleted by hand, a public ID and a file nothing accounts for.
  saveSnapshot(s.dir, later(live, '2026-12-01T12:40:00Z', (next) => {
    next.clips.find((clip) => clip.format_id === R1).review_version = 'v2';
  }));
  delete s.hosts.assets.asset3;
  s.hosts.assets.asset4.playback_ids = s.hosts.assets.asset4.playback_ids.filter((entry) => entry.policy !== 'public');
  s.hosts.assets.asset6.playback_ids.push({ id: 'stray6', policy: 'public' });
  s.hosts.files.set('f9000000-0000-4000-8000-000000000009.jpg', CLEAN_JPEG);
  const before = structuredClone(s.hosts.assets);
  const files = [...s.hosts.files.keys()];
  const { lines, error } = await runRefused(t, audit, s.at('2026-12-01T12:41:00Z'));
  assert.match(error.message, /the audit found 5 problems\. Each one is for the owner to decide/);
  assert.deepEqual(s.hosts.assets, before, 'the audit changes nothing at the video host');
  assert.deepEqual([...s.hosts.files.keys()], files, 'or in the bucket');

  const report = fs.readFileSync(path.join(s.dir, 'audit-20261201T124000Z.md'), 'utf8');
  for (const code of ['no_longer_qualifies', 'video_missing', 'public_id_missing', 'orphan_public_id', 'orphan_file']) {
    assert.match(report, new RegExp(`\\[${code}\\]`), report);
  }
  assert.match(report, /live clip "[^"]+" \(Robin Returning\): The live clip is version v1\. The portal's active version is v2\. /);
  assert.match(report, /Live: 5 clips, 1 headshot and 0 quotes\. Staged: 0 items\./);
  assert.match(report, /asset asset6: public video ID stray6 has neither a staged nor a live row/);
  assert.match(report, /file f9000000-0000-4000-8000-000000000009\.jpg: it is in the public bucket with neither a staged nor a live row/);
  assert.ok(lines.at(-1).startsWith('audit: 5 findings, saved in '));
});

test('the audit refuses an old snapshot', async (t) => {
  const { s } = await stagedBatch(t);
  await assert.rejects(() => run(t, ['audit', '--batch', BATCH, '--env-file', s.envFile], s.at('2026-12-01T14:00:00Z')), /minutes old\. Take a new one/);
});
