// The private preview of the staged site (plan decisions 36 and 37): its links and cookie, the
// shape check on the database's answer, and how staged rows are laid over live ones.
// Everything here is made up, including both settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVERYONE,
  MIN_SECRET_LENGTH,
  PREVIEW_COOKIE_MAX_MS,
  PREVIEW_LINK_MAX_MS,
  previewCookieFor,
  readPreviewCookie,
  readPreviewLink,
  signPreviewLink,
  verifyPreviewCookie,
  verifyPreviewLink,
} from '../lib/preview-token.ts';
import {
  mergeClipRows,
  mergeQuoteRows,
  onlyLeader,
  overlayLeaders,
  previewFor,
  parseStagedPreview,
  sortLeadersByName,
} from '../lib/staged-preview-merge.ts';
import { PREVIEW_COPY } from '../lib/site-copy.ts';
import { PUBLIC_CLIP_COLUMNS, PUBLIC_QUOTE_COLUMNS } from '../lib/clips.ts';
import { PUBLIC_LEADER_COLUMNS } from '../lib/public-leader-columns.ts';

const SECRET = 'made-up-preview-setting-for-tests-0001';
const OTHER = 'made-up-preview-setting-for-tests-0002';
const NOW = Date.UTC(2026, 11, 5, 12);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// Two made-up leader row ids.
const LEADER = 'abcdef00-0000-4000-8000-0000000000a1';
const OTHER_LEADER = 'abcdef00-0000-4000-8000-0000000000b2';
const forLeader = (leaderId = LEADER) => ({ kind: 'leader', leaderId });

// ── Links ─────────────────────────────────────────────

test('a link made with the setting opens until it expires', async () => {
  const { exp, sig } = await signPreviewLink(SECRET, NOW + DAY, NOW, EVERYONE);
  assert.equal(exp, String(NOW + DAY));
  assert.match(sig, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await verifyPreviewLink(SECRET, exp, sig, NOW), true);
  assert.equal(await verifyPreviewLink(SECRET, exp, sig, NOW + DAY - 1), true);
  assert.equal(await verifyPreviewLink(SECRET, exp, sig, NOW + DAY), false);
  assert.equal(await verifyPreviewLink(SECRET, exp, sig, NOW + 2 * DAY), false);
});

test('a link fails under another setting, or with its expiry or signature changed', async () => {
  const { exp, sig } = await signPreviewLink(SECRET, NOW + DAY, NOW, EVERYONE);
  assert.equal(await verifyPreviewLink(OTHER, exp, sig, NOW), false);
  assert.equal(await verifyPreviewLink(SECRET, String(NOW + DAY + 1), sig, NOW), false);
  const changed = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  assert.equal(await verifyPreviewLink(SECRET, exp, changed, NOW), false);
  assert.equal(await verifyPreviewLink(SECRET, exp, sig.slice(0, -1), NOW), false);
});

test('a signature has one spelling only', async () => {
  const { exp, sig } = await signPreviewLink(SECRET, NOW + DAY, NOW, EVERYONE);
  // The last of 43 characters carries 4 bits; the 2 spare bits must be zero.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(sig.at(-1));
  for (let spare = 1; spare < 4; spare += 1) {
    const respelled = sig.slice(0, -1) + alphabet[last | spare];
    assert.equal(await verifyPreviewLink(SECRET, exp, respelled, NOW), false);
  }
});

test('a link lasts at most 14 days, and none is made already expired', async () => {
  await assert.rejects(signPreviewLink(SECRET, NOW + PREVIEW_LINK_MAX_MS + 1, NOW, EVERYONE));
  await assert.rejects(signPreviewLink(SECRET, NOW, NOW, EVERYONE));
  await assert.rejects(signPreviewLink(SECRET, NOW - 1, NOW, EVERYONE));
  await assert.rejects(signPreviewLink(SECRET, NOW + 0.5, NOW, EVERYONE));
  const longest = await signPreviewLink(SECRET, NOW + PREVIEW_LINK_MAX_MS, NOW, EVERYONE);
  assert.equal(await verifyPreviewLink(SECRET, longest.exp, longest.sig, NOW), true);
  // Made under a clock 10 days ahead, this link reads here as lasting 20 days, and is refused.
  const ahead = await signPreviewLink(SECRET, NOW + 20 * DAY, NOW + 10 * DAY, EVERYONE);
  assert.equal(await verifyPreviewLink(SECRET, ahead.exp, ahead.sig, NOW), false);
});

test('a malformed link is refused without an error', async () => {
  const { exp, sig } = await signPreviewLink(SECRET, NOW + DAY, NOW, EVERYONE);
  const cases = [
    [null, sig], [exp, null], [undefined, undefined], ['', sig], [exp, ''],
    [`${exp} `, sig], [`+${exp}`, sig], [exp.slice(0, 10), sig], [`${exp}0`, sig], ['1e12', sig],
    [exp, `${sig}=`], [exp, `+${sig.slice(1)}`], [exp, `${sig}AAAA`], [exp, `${sig}.`],
  ];
  for (const [e, s] of cases) {
    assert.equal(await verifyPreviewLink(SECRET, e, s, NOW), false, `exp=${e}`);
  }
});

test('a setting shorter than 32 characters signs nothing and opens nothing', async () => {
  const short = 'x'.repeat(MIN_SECRET_LENGTH - 1);
  await assert.rejects(signPreviewLink(short, NOW + DAY, NOW, EVERYONE));
  await assert.rejects(previewCookieFor(short, NOW + DAY, NOW, EVERYONE));
  const anySig = 'A'.repeat(43);
  for (const setting of [short, '', null, undefined]) {
    assert.equal(await verifyPreviewLink(setting, String(NOW + DAY), anySig, NOW), false);
    assert.equal(await verifyPreviewCookie(setting, `${NOW + HOUR}.all.${anySig}`, NOW), false);
  }
});

// ── The cookie a good link sets ───────────────────────

test('the cookie lasts at most 12 hours, and never past its link', async () => {
  const short = await previewCookieFor(SECRET, NOW + HOUR, NOW, EVERYONE);
  assert.equal(short.expires.getTime(), NOW + HOUR);
  assert.match(short.value, new RegExp(`^${NOW + HOUR}\\.all\\.[A-Za-z0-9_-]{43}$`));
  const long = await previewCookieFor(SECRET, NOW + 5 * DAY, NOW, EVERYONE);
  assert.equal(long.expires.getTime(), NOW + PREVIEW_COOKIE_MAX_MS);
  await assert.rejects(previewCookieFor(SECRET, NOW, NOW, EVERYONE));
});

test('a cookie opens the preview until it expires, and only under its own setting', async () => {
  const { value } = await previewCookieFor(SECRET, NOW + DAY, NOW, EVERYONE);
  assert.equal(await verifyPreviewCookie(SECRET, value, NOW), true);
  assert.equal(await verifyPreviewCookie(SECRET, value, NOW + PREVIEW_COOKIE_MAX_MS - 1), true);
  assert.equal(await verifyPreviewCookie(SECRET, value, NOW + PREVIEW_COOKIE_MAX_MS), false);
  assert.equal(await verifyPreviewCookie(OTHER, value, NOW), false);
  const [expiry, who, sig] = value.split('.');
  assert.equal(who, 'all');
  assert.equal(await verifyPreviewCookie(SECRET, `${Number(expiry) + 1}.${who}.${sig}`, NOW), false);
  for (const bad of [
    '', '.', '..', expiry, `${expiry}.`, `${expiry}.${who}`, `${expiry}.${who}.`, `.${who}.${sig}`, `${expiry}..${sig}`,
    `${expiry}.${sig}`, `${expiry}.${who}.${sig}.x`, `${expiry}.${who}.${sig.slice(1)}`, `${expiry}.ALL.${sig}`, null,
  ]) {
    assert.equal(await verifyPreviewCookie(SECRET, bad, NOW), false, String(bad));
  }
});

test('a cookie from a server clock up to a minute ahead still opens; one made further ahead does not', async () => {
  const { value } = await previewCookieFor(SECRET, NOW + DAY, NOW, EVERYONE);
  assert.equal(await verifyPreviewCookie(SECRET, value, NOW - 30 * 1000), true);
  assert.equal(await verifyPreviewCookie(SECRET, value, NOW - 2 * HOUR), false);
});

test('a link signature never passes as a cookie, nor a cookie signature as a link', async () => {
  const link = await signPreviewLink(SECRET, NOW + HOUR, NOW, EVERYONE);
  assert.equal(await verifyPreviewCookie(SECRET, `${link.exp}.all.${link.sig}`, NOW), false);
  const cookie = await previewCookieFor(SECRET, NOW + HOUR, NOW, EVERYONE);
  const [expiry, , sig] = cookie.value.split('.');
  assert.equal(expiry, link.exp);
  assert.notEqual(sig, link.sig);
  assert.equal(await verifyPreviewLink(SECRET, expiry, sig, NOW), false);

  const leaderLink = await signPreviewLink(SECRET, NOW + HOUR, NOW, forLeader());
  assert.equal(await verifyPreviewCookie(SECRET, `${leaderLink.exp}.${LEADER}.${leaderLink.sig}`, NOW), false);
});

// ── Who a link is for (decision 40) ───────────────────

test('a link for everyone staged carries no who; a link for one leader carries their row id', async () => {
  const everyone = await signPreviewLink(SECRET, NOW + DAY, NOW, EVERYONE);
  assert.deepEqual(Object.keys(everyone), ['exp', 'sig']);
  assert.deepEqual(await readPreviewLink(SECRET, everyone.exp, everyone.sig, null, NOW), EVERYONE);
  assert.deepEqual(await readPreviewLink(SECRET, everyone.exp, everyone.sig, undefined, NOW), EVERYONE);

  const one = await signPreviewLink(SECRET, NOW + DAY, NOW, forLeader());
  assert.deepEqual(Object.keys(one), ['exp', 'sig', 'who']);
  assert.equal(one.who, LEADER);
  assert.notEqual(one.sig, everyone.sig, 'the audience is inside the signature');
  assert.deepEqual(await readPreviewLink(SECRET, one.exp, one.sig, one.who, NOW), forLeader());
  assert.equal(await verifyPreviewLink(SECRET, one.exp, one.sig, NOW, one.who), true);
});

test('a leader link opens nothing with its who taken away, changed, or added to a link for everyone', async () => {
  const one = await signPreviewLink(SECRET, NOW + DAY, NOW, forLeader());
  assert.equal(await readPreviewLink(SECRET, one.exp, one.sig, null, NOW), null, 'without who it would show everything staged');
  assert.equal(await readPreviewLink(SECRET, one.exp, one.sig, OTHER_LEADER, NOW), null);
  assert.equal(await readPreviewLink(SECRET, one.exp, one.sig, LEADER.toUpperCase(), NOW), null);
  assert.equal(await readPreviewLink(OTHER, one.exp, one.sig, one.who, NOW), null);
  const everyone = await signPreviewLink(SECRET, NOW + DAY, NOW, EVERYONE);
  assert.equal(await readPreviewLink(SECRET, everyone.exp, everyone.sig, LEADER, NOW), null);
  for (const who of ['', 'all', ' ', `${LEADER} `, 'not-a-row-id', 'abcdef00-0000-4000-8000-0000000000a']) {
    assert.equal(await readPreviewLink(SECRET, one.exp, one.sig, who, NOW), null, JSON.stringify(who));
    assert.equal(await readPreviewLink(SECRET, everyone.exp, everyone.sig, who, NOW), null, JSON.stringify(who));
  }
  const expired = await readPreviewLink(SECRET, one.exp, one.sig, one.who, NOW + DAY);
  assert.equal(expired, null);
});

test('only everyone staged, or one leader by their row id written in lower case, can be signed for', async () => {
  for (const audience of [
    { kind: 'leader', leaderId: LEADER.toUpperCase() }, { kind: 'leader', leaderId: 'all' }, { kind: 'leader' },
    { kind: 'someone' }, null, 'all',
  ]) {
    await assert.rejects(signPreviewLink(SECRET, NOW + DAY, NOW, audience), /one leader, named by their leader row id/, JSON.stringify(audience));
    await assert.rejects(previewCookieFor(SECRET, NOW + DAY, NOW, audience), /one leader, named by their leader row id/, JSON.stringify(audience));
  }
});

test('a leader cookie names its leader, and opens nothing with the leader changed', async () => {
  const { value } = await previewCookieFor(SECRET, NOW + DAY, NOW, forLeader());
  assert.match(value, new RegExp(`^${NOW + PREVIEW_COOKIE_MAX_MS}\\.${LEADER}\\.[A-Za-z0-9_-]{43}$`));
  assert.deepEqual(await readPreviewCookie(SECRET, value, NOW), forLeader());
  assert.equal(await verifyPreviewCookie(SECRET, value, NOW), true);
  const [expiry, , sig] = value.split('.');
  assert.equal(await readPreviewCookie(SECRET, `${expiry}.${OTHER_LEADER}.${sig}`, NOW), null);
  assert.equal(await readPreviewCookie(SECRET, `${expiry}.all.${sig}`, NOW), null, 'a leader cookie never becomes one for everyone');
  const everyone = await previewCookieFor(SECRET, NOW + DAY, NOW, EVERYONE);
  const [, , everyoneSig] = everyone.value.split('.');
  assert.equal(await readPreviewCookie(SECRET, `${expiry}.${LEADER}.${everyoneSig}`, NOW), null);
  assert.deepEqual(await readPreviewCookie(SECRET, everyone.value, NOW), EVERYONE);
});

test('links and cookies of the first form, before they named who they are for, open nothing', async () => {
  // Made the first way: the key derived with the v1 label, signing `<purpose>|<expiry>`.
  const encoder = new TextEncoder();
  const v1 = async (purpose, expiry) => {
    const root = await crypto.subtle.importKey('raw', encoder.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const derived = await crypto.subtle.sign('HMAC', root, encoder.encode(`cv-staged-preview-v1|${purpose}`));
    const key = await crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${purpose}|${expiry}`)));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const expiry = NOW + HOUR;
  const linkSig = await v1('link', expiry);
  assert.equal(await readPreviewLink(SECRET, String(expiry), linkSig, null, NOW), null);
  const cookieSig = await v1('cookie', expiry);
  assert.equal(await readPreviewCookie(SECRET, `${expiry}.${cookieSig}`, NOW), null);
  assert.equal(await readPreviewCookie(SECRET, `${expiry}.all.${cookieSig}`, NOW), null);
});

// ── The database's answer ─────────────────────────────

const leader = (patch = {}) => ({
  id: 'leader-new', name: 'Sample Newcomer', slug: 'sample-newcomer', role: 'A made-up role',
  company: null, headshot_drive_folder_id: null, bio_summary: null, expertise_tags: [],
  hero_quote: null, hero_segment_id: null, micro_clip_url: null, website_url: null,
  linkedin_url: null, created_at: '2026-01-01T00:00:00+00:00', downloads_enabled: false,
  cohort: 'round_two', headshot_path: null, ...patch,
});

const clip = (patch = {}) => ({
  id: 'clip-1', leader_id: 'leader-new', event_year: 2026, kind: 'solo', title: 'A made-up title',
  transcript: 'A made-up transcript.', duration_ms: 42000, mux_playback_id: 'stagedplayback1',
  topic_id: null, display_order: 1, published_at: '2026-12-01T10:00:00+00:00', ...patch,
});

const quote = (patch = {}) => ({
  id: 'quote-1', leader_id: 'leader-new', event_year: 2026, quote_text: 'A made-up quote.',
  display_order: 1, published_at: '2026-12-01T10:00:00+00:00', ...patch,
});

const parse = value => parseStagedPreview(value, PUBLIC_LEADER_COLUMNS, PUBLIC_CLIP_COLUMNS, PUBLIC_QUOTE_COLUMNS);
const NONE = { leaders: [], clips: [], quotes: [] };

test('the preview answer is read in exactly the shape the site reads live rows', () => {
  // The made-up rows carry exactly the columns the site reads, so these tests follow the lists.
  assert.deepEqual(Object.keys(leader()).sort(), PUBLIC_LEADER_COLUMNS.split(',').sort());
  assert.deepEqual(Object.keys(clip()).sort(), PUBLIC_CLIP_COLUMNS.split(',').sort());
  assert.deepEqual(Object.keys(quote()).sort(), PUBLIC_QUOTE_COLUMNS.split(',').sort());
  const good = {
    leaders: [leader()],
    clips: [clip(), clip({ id: 'clip-2', kind: 'group', topic_id: 'topic-1', display_order: 2 })],
    quotes: [quote(), quote({ id: 'quote-2', quote_text: 'Another made-up quote.', display_order: 2 })],
  };
  assert.deepEqual(parse(good), good);
  assert.deepEqual(parse(NONE), NONE);
});

test('any other answer is an error for the owner, never half a preview', () => {
  const { id: _dropped, ...noId } = leader();
  const bad = [
    null, [], 'text', {},
    { leaders: [leader()] },
    // The answer before quotes went through the pipeline: a database without them is an error.
    { leaders: [leader()], clips: [] },
    { leaders: [leader()], clips: [], quotes: [], extra: true },
    { leaders: {}, clips: [], quotes: [] },
    { leaders: [leader()], clips: [], quotes: {} },
    { leaders: [{ ...leader(), visibility: 'public' }], clips: [], quotes: [] },
    { leaders: [{ ...leader(), vault_token: 'made-up' }], clips: [], quotes: [] },
    { leaders: [noId], clips: [], quotes: [] },
    { leaders: [leader({ id: 7 })], clips: [], quotes: [] },
    { leaders: [leader({ cohort: null })], clips: [], quotes: [] },
    { leaders: [leader(), leader()], clips: [], quotes: [] },
    { leaders: [leader()], clips: [{ ...clip(), extra: 1 }], quotes: [] },
    { leaders: [leader()], clips: [clip({ kind: 'other' })], quotes: [] },
    { leaders: [leader()], clips: [clip({ event_year: 2026.5 })], quotes: [] },
    { leaders: [leader()], clips: [clip({ duration_ms: '42000' })], quotes: [] },
    { leaders: [leader()], clips: [clip({ topic_id: 3 })], quotes: [] },
    { leaders: [leader()], clips: [clip({ mux_playback_id: null })], quotes: [] },
    { leaders: [leader()], clips: [clip({ leader_id: 'someone-not-listed' })], quotes: [] },
    { leaders: [], clips: [clip()], quotes: [] },
    { leaders: [leader()], clips: [], quotes: [{ ...quote(), ledger_id: 'made-up' }] },
    { leaders: [leader()], clips: [], quotes: [{ ...quote(), segment_id: null }] },
    { leaders: [leader()], clips: [], quotes: [quote({ quote_text: '' })] },
    { leaders: [leader()], clips: [], quotes: [quote({ quote_text: '   ' })] },
    { leaders: [leader()], clips: [], quotes: [quote({ quote_text: null })] },
    { leaders: [leader()], clips: [], quotes: [quote({ display_order: 1.5 })] },
    { leaders: [leader()], clips: [], quotes: [quote({ event_year: '2026' })] },
    { leaders: [leader()], clips: [], quotes: [quote({ published_at: null })] },
    { leaders: [leader()], clips: [], quotes: [quote({ leader_id: 'someone-not-listed' })] },
    { leaders: [], clips: [], quotes: [quote()] },
  ];
  for (const value of bad) assert.equal(parse(value), null, JSON.stringify(value));
});

// ── Laying staged rows over live ones ─────────────────

test('with no preview the live rows come back untouched', () => {
  const live = [leader({ id: 'a', name: 'Avery' })];
  assert.equal(overlayLeaders(live, null), live);
  assert.equal(overlayLeaders(live, null, () => true), live);
  const rows = [clip()];
  assert.equal(mergeClipRows(rows, null), rows);
  assert.equal(mergeClipRows(rows, NONE), rows);
  const quotes = [quote()];
  assert.equal(mergeQuoteRows(quotes, null, 'leader-new'), quotes);
  assert.equal(mergeQuoteRows(quotes, NONE, 'leader-new'), quotes);
  // Staged quotes of someone else leave this person's rows as they were.
  assert.equal(mergeQuoteRows(quotes, { ...NONE, quotes: [quote({ id: 'q-other', leader_id: 'leader-other' })] }, 'leader-new'), quotes);
});

test('a staged row replaces the live one; a new person is added only where the page asks', () => {
  const live = [leader({ id: 'a', name: 'Avery' }), leader({ id: 'b', name: 'Blair' })];
  const preview = {
    leaders: [leader({ id: 'b', name: 'Blair', role: 'A new role' }), leader({ id: 'c', name: 'Casey', slug: 'casey' })],
    clips: [],
    quotes: [],
  };
  assert.deepEqual(overlayLeaders(live, preview).map(r => [r.id, r.role]), [['a', 'A made-up role'], ['b', 'A new role']]);
  assert.deepEqual(overlayLeaders(live, preview, () => true).map(r => r.id), ['a', 'b', 'c']);
  assert.deepEqual(overlayLeaders(live, preview, l => l.slug === 'nobody').map(r => r.id), ['a', 'b']);
  assert.equal(live[1].role, 'A made-up role');
});

test('a list the preview adds to is sorted by name, leaving the given list as it was', () => {
  const rows = [{ name: 'Casey' }, { name: 'Avery' }, { name: 'Blair' }];
  assert.deepEqual(sortLeadersByName(rows).map(r => r.name), ['Avery', 'Blair', 'Casey']);
  assert.deepEqual(rows.map(r => r.name), ['Casey', 'Avery', 'Blair']);
});

test('staged clips join the live ones in the order the database reads them', () => {
  const live = [
    clip({ id: 'live-1', display_order: 1, published_at: '2026-06-01T00:00:00+00:00' }),
    clip({ id: 'live-2', display_order: 3 }),
  ];
  const preview = {
    leaders: [],
    clips: [
      clip({ id: 'staged-1', display_order: 2 }),
      clip({ id: 'live-1', display_order: 9, title: 'Not this one' }),
      clip({ id: 'staged-0', display_order: 1, published_at: '2026-05-01T00:00:00+00:00' }),
    ],
    quotes: [],
  };
  const merged = mergeClipRows(live, preview);
  assert.deepEqual(merged.map(r => r.id), ['staged-0', 'live-1', 'staged-1', 'live-2']);
  assert.equal(merged.find(r => r.id === 'live-1').title, 'A made-up title');
});

test("a person's staged quotes join their live ones in the order the database reads them", () => {
  const live = [
    quote({ id: 'live-1', display_order: 1, published_at: '2026-06-01T00:00:00+00:00' }),
    quote({ id: 'live-2', display_order: 3 }),
  ];
  const preview = {
    leaders: [],
    clips: [],
    quotes: [
      quote({ id: 'staged-1', display_order: 2 }),
      quote({ id: 'live-1', display_order: 9, quote_text: 'Not this one.' }),
      quote({ id: 'staged-0', display_order: 1, published_at: '2026-05-01T00:00:00+00:00' }),
      quote({ id: 'someone-else', leader_id: 'leader-other', display_order: 0 }),
    ],
  };
  const merged = mergeQuoteRows(live, preview, 'leader-new');
  assert.deepEqual(merged.map(r => r.id), ['staged-0', 'live-1', 'staged-1', 'live-2']);
  assert.equal(merged.find(r => r.id === 'live-1').quote_text, 'A made-up quote.');
  assert.deepEqual(mergeQuoteRows([], preview, 'leader-other').map(r => r.id), ['someone-else']);
  assert.deepEqual(live.map(r => r.id), ['live-1', 'live-2']);
});

// ── Where the preview must never reach ────────────────

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test("a leader's own preview keeps their staged items and drops everyone else's", () => {
  const preview = {
    leaders: [leader({ id: LEADER }), leader({ id: OTHER_LEADER, name: 'Someone Else', slug: 'someone-else' })],
    clips: [clip({ id: 'clip-1', leader_id: LEADER }), clip({ id: 'clip-2', leader_id: OTHER_LEADER })],
    quotes: [quote({ id: 'quote-1', leader_id: OTHER_LEADER }), quote({ id: 'quote-2', leader_id: LEADER })],
  };
  const own = onlyLeader(preview, LEADER);
  assert.deepEqual(own.leaders.map(row => row.id), [LEADER]);
  assert.deepEqual(own.clips.map(row => row.id), ['clip-1']);
  assert.deepEqual(own.quotes.map(row => row.id), ['quote-2']);
  assert.deepEqual(onlyLeader(preview, '10000000-0000-4000-8000-000000000009'), NONE, 'nothing staged: the live site');
  assert.equal(preview.leaders.length, 2, 'the preview it was given is left as it was');
});

test('what a preview shows depends on who it is for: everything staged, or one leader\'s own', () => {
  const preview = {
    leaders: [leader({ id: LEADER }), leader({ id: OTHER_LEADER, name: 'Someone Else', slug: 'someone-else' })],
    clips: [clip({ id: 'clip-1', leader_id: LEADER }), clip({ id: 'clip-2', leader_id: OTHER_LEADER })],
    quotes: [quote({ id: 'quote-1', leader_id: OTHER_LEADER }), quote({ id: 'quote-2', leader_id: LEADER })],
  };
  assert.equal(previewFor(preview, EVERYONE), preview, 'the owner and the second reviewer see everything staged');
  assert.deepEqual(previewFor(preview, forLeader()), onlyLeader(preview, LEADER));
  assert.deepEqual(previewFor(preview, forLeader(OTHER_LEADER)).clips.map(row => row.id), ['clip-2']);
  for (const audience of [{ kind: 'someone' }, { kind: 'leader' }, { kind: 'leader', leaderId: null }]) {
    assert.deepEqual(previewFor(preview, audience), NONE, `${JSON.stringify(audience)} shows nothing staged`);
  }
});

// Comments taken out, so a line that only mentions the code cannot pass for it.
const code = path => read(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sourceFiles = dir => readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry.name))
  .map(entry => relative(ROOT, join(entry.parentPath ?? entry.path, entry.name)));

test('the staged items reach the site through one reader, which filters them for who the preview is for', () => {
  const readers = ['app', 'components', 'lib'].flatMap(sourceFiles).filter(file => code(file).includes('cincy_voices_staged_preview'));
  assert.deepEqual(readers, ['lib/staged-preview.ts'], 'only the preview reader asks the database for staged items');
  const reader = code('lib/staged-preview.ts');
  assert.equal(reader.match(/\.rpc\(/g).length, 1, 'one read of the staged items');
  assert.match(reader, /const preview = parseStagedPreview\(data,/);
  assert.match(reader, /return \{ status: 'on', audience, preview: previewFor\(preview, audience\) \};/);
  assert.doesNotMatch(reader, /verifyPreviewCookie/, 'the cookie is read for who it is for, not only whether it is good');
  const route = code('app/api/preview/route.ts');
  assert.match(route, /readPreviewLink\(secret, exp, url\.searchParams\.get\('sig'\), url\.searchParams\.get\('who'\), now\)/);
  assert.match(route, /previewCookieFor\(secret, Number\(exp\), now, audience\)/);
});

test('a link or cookie is never made without saying who it is for', async () => {
  await assert.rejects(signPreviewLink(SECRET, NOW + DAY, NOW), /one leader, named by their leader row id/);
  await assert.rejects(previewCookieFor(SECRET, NOW + DAY, NOW), /one leader, named by their leader row id/);
});

test("a leader's preview has its own wording at the foot of each page, kept in the copy file", () => {
  const banner = read('components/layout/preview-banner.tsx');
  assert.match(banner, /PREVIEW_COPY\.leader\b/);
  assert.match(banner, /PREVIEW_COPY\.leaderError/);
  assert.doesNotMatch(banner, /'Preview/, 'no wording written in the banner itself');
  for (const line of Object.values(PREVIEW_COPY)) assert.doesNotMatch(line, /[\u2013\u2014]/);
});

test('the sitemap, share images and vault pages never read staged items', () => {
  assert.match(read('app/sitemap.ts'), /hasPublic2026\(\{ preview: false \}\)/);
  for (const path of [
    'app/(site)/leaders/[slug]/opengraph-image.tsx',
    'app/vault/[slug]/page.tsx',
    'app/vault/[slug]/clip/[segmentId]/page.tsx',
  ]) {
    const source = read(path);
    assert.match(source, /getLeaderBySlug\(slug, \{ preview: false \}\)/, path);
    assert.doesNotMatch(source, /getLeaderBySlug\(slug\)/, path);
  }
});

test('draft mode is checked before any cookie is read, and the setting is read on the server only', () => {
  const source = read('lib/staged-preview.ts');
  const draft = source.indexOf('if (!draftModeOn())');
  assert.ok(draft > 0 && draft < source.indexOf('cookies().get('), 'draft mode must be checked first');

  // No browser-side file reaches the module that holds the setting.
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(path);
    }
  };
  walk('app');
  walk('components');
  walk('lib');
  const users = files.filter(path => /process\.env\.STAGED_PREVIEW_SECRET/.test(read(path)));
  assert.deepEqual(users, ['lib/staged-preview.ts']);
  for (const path of files) {
    const source = read(path);
    if (!/^\s*['"]use client['"]/m.test(source)) continue;
    assert.doesNotMatch(source, /staged-preview|preview-token|lib\/queries/, `${path} runs in the browser`);
  }
});
