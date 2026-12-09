#!/usr/bin/env node
// Page checks against the local test stack. Everything it reads is made-up data.
//
//   bash tests/local-stack/up.sh        (SEED_2026=staged or SEED_2026=0 for the other seeds)
//   bash tests/local-stack/dev.sh       (in another terminal; restart it after every up.sh,
//                                        which makes a new preview setting each time)
//   node tests/local-stack/smoke.mjs [profile|site|preview|all] [--base http://localhost:3100]
//
// The script works out which seed is loaded from the data (full: 2026 is live; staged: 2026
// waits for its go-live; none: no 2026 rows), then runs the matching checks. The preview
// checks open the owner's private preview with a link signed by the local stack's own
// setting. Pages mark the parts it looks at with data attributes:
//
//   data-year-mark="2025 2026"      a year mark, years separated by a space
//   data-year-heading="2026"        a year heading above a group of clips on a profile
//   data-clip-origin="public_clip"  a clip on a profile ("segment" for 2025)
//   data-transcript                 the Transcript disclosure under a 2026 clip
//   data-copy-link                  the copy-link button on a profile
//   data-stat="clips"               a profile stat, with data-stat-value="<number>"
//   data-quote-id="<id>"            a quote on a profile: its public quote ID for 2026
//   data-class-row="2026"           the "2026 class" row on a profile
//   data-year-strip                 the homepage strip that links to /2026
//   data-thread-conversation        the 2025 conversation on a topic page
//   data-year-group="2026"          the group of 2026 clips on a topic page
//   data-class-size="first|multi"   a class-size line: today's wording, or the wording
//                                   used once a later year is public
//   data-preview-banner="on|error"  the line at the foot of every page of the private preview
//   data-preview-for="all|leader"   who that preview is for: the owner and the second reviewer,
//                                   or one leader, who sees only their own staged items
import { readFileSync } from 'node:fs';
import { EVERYONE, PREVIEW_COOKIE, signPreviewLink } from '../../lib/preview-token.ts';

const args = process.argv.slice(2);
const baseFlag = args.indexOf('--base');
const base = (baseFlag >= 0 ? args[baseFlag + 1] : 'http://localhost:3100').replace(/\/+$/, '');
const section = args.find(a => ['profile', 'site', 'preview', 'all'].includes(a)) ?? 'all';

// ── Local stack access (service role, local only) ─────
const env = Object.fromEntries(
  readFileSync(new URL('./.env.localstack.local', import.meta.url), 'utf8')
    .split('\n')
    .filter(line => line.includes('=') && !line.trim().startsWith('#'))
    .map(line => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')])
);
const api = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.LOCALSTACK_SERVICE_ROLE_KEY;
if (!api || !serviceKey) {
  console.error('FAIL setup: tests/local-stack/.env.localstack.local is incomplete. Run up.sh first.');
  process.exit(2);
}
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(api)) {
  console.error('FAIL setup: this script only talks to a local stack.');
  process.exit(2);
}

async function rows(query) {
  const res = await fetch(`${api}/rest/v1/${query}`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  if (!res.ok) throw new Error(`local database read failed (${res.status}) for ${query}`);
  return res.json();
}

// ── Page helpers ──────────────────────────────────────
// Each page is fetched once per set of cookies. `round` fetches it again, for a check that
// must see the page as it is now rather than as it was earlier in the run.
const pages = new Map();
async function page(path, { cookie = '', round = '' } = {}) {
  const key = `${round}\n${cookie}\n${path}`;
  if (!pages.has(key)) {
    const res = await fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    pages.set(key, { status: res.status, html: await res.text() });
  }
  return pages.get(key);
}

// A page with a loading state starts streaming before it knows the page is missing, so the
// status is 200 and the body is the not-found page with a noindex tag. That is how the dev
// server and the live site answer for a missing leader or topic. Pages without a loading
// state answer 404. Both count as "not found" here, and neither counts as a real page.
const isNotFoundBody = html => html.includes('NEXT_NOT_FOUND') && /<meta name="robots" content="noindex"/.test(html);

async function ok(path, options) {
  const p = await page(path, options);
  if (p.status !== 200) throw new Error(`${path} answered ${p.status}, expected 200`);
  if (isNotFoundBody(p.html)) throw new Error(`${path} is the not-found page, expected a real page`);
  return p.html;
}

async function notFound(path, options) {
  const p = await page(path, options);
  if (p.status === 404) return;
  if (p.status === 200 && isNotFoundBody(p.html)) return;
  throw new Error(`${path} answered ${p.status} with a real page, expected not found`);
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const attrValues = (html, name) => [...html.matchAll(new RegExp(`\\b${escape(name)}="([^"]*)"`, 'g'))].map(m => m[1]);
const hasAttr = (html, name) => new RegExp(`\\b${escape(name)}(=|\\s|>)`).test(html);
const attrIndex = (html, name, value) => html.indexOf(`${name}="${value}"`);
const linksTo = (html, path) => new RegExp(`href="${escape(path)}"`).test(html);
const statValue = (html, name) => {
  const m = html.match(new RegExp(`data-stat="${escape(name)}"[^>]*data-stat-value="(\\d+)"|data-stat-value="(\\d+)"[^>]*data-stat="${escape(name)}"`));
  return m ? m[1] ?? m[2] : null;
};
// Text as it may appear in a page: as written, or with the characters React escapes.
const htmlEscape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const mentions = (html, text) => html.includes(text) || html.includes(htmlEscape(text));

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

// ── Checks ────────────────────────────────────────────
const checks = [];
const check = (group, name, fn) => checks.push({ group, name, fn });

const MARKERS = ['WITHHELDMARKER', 'PRIVATEMARKER', 'localtestWITHHELD0000000000000001'];
// The seed's 2026 quotes, by the public quote ID each gets, in the order a profile shows them.
const QUOTES_2026 = {
  'sample-new-one': ['9007e026-0000-4000-8000-000000000001', '9007e026-0000-4000-8000-000000000002'],
  'sample-returning': ['9007e026-0000-4000-8000-000000000003'],
};
const RETURNING_2025_QUOTE = '9007e000-0000-4000-8000-000000000004';

// A profile's quotes in page order: the 2026 ones first, by their public quote ID, then 2025.
function expectQuotes(html, slug, label) {
  const ids = attrValues(html, 'data-quote-id');
  const want = QUOTES_2026[slug];
  expect(want.every(id => ids.filter(x => x === id).length === 1), `${label}: each 2026 quote of ${slug} should show once (found ${ids.join(' ') || 'none'})`);
  expect(ids.slice(0, want.length).join(' ') === want.join(' '), `${label}: the 2026 quotes of ${slug} should come first, in order`);
  expect(html.includes('QUOTEMARKER2026'), `${label}: the words of a 2026 quote are missing`);
}
const TOPIC = 'trust-relationships';

const clips2026 = await rows('cincy_voices_public_clips?select=id,leader_id,topic_id,leader:cincy_voices_leaders!inner(visibility)');
// The site reads with the public key, which sees a 2026 clip only under a public leader.
const public2026 = clips2026.filter(c => c.leader?.visibility === 'public');
const full = clips2026.length > 0;
// Staged items still waiting for a go-live. Drill and withdrawn items never show anywhere.
const staged = await rows('cincy_voices_staged_items?status=eq.staged&is_drill=eq.false&select=item_kind,leader_id,title,mux_playback_id,topic_id,headshot_path,leader_values,quote_text,public_quote_id');
const mode = full ? 'full' : staged.length ? 'staged' : 'none';
const modeLabel = { full: 'full (2025 and 2026)', staged: 'staged (2026 waits for its go-live)', none: 'no 2026 rows' }[mode];
console.log(`seed: ${modeLabel}   site: ${base}   checks: ${section}`);

// The hidden content must really be in the database, or its absence on pages proves nothing.
check('profile', 'seed holds the content that must stay hidden', async () => {
  const withheld = await rows('cincy_voices_segments?usage_rights=eq.withheld&visibility=eq.public&select=id,text,mux_playback_id');
  expect(withheld.some(s => s.text.includes('WITHHELDMARKER')), 'no public withheld clip with the marker text');
  expect(withheld.some(s => s.mux_playback_id === 'localtestWITHHELD0000000000000001'), 'no withheld clip with the marker video ID');
  const ids = withheld.map(s => s.id);
  const quotes = await rows(`cincy_voices_quotes?segment_id=in.(${ids.join(',')})&select=id,quote_text`);
  expect(quotes.some(q => q.quote_text.includes('WITHHELDMARKER')), 'no quote taken from the withheld clip');
  const items = await rows('cincy_voices_thread_items?select=segment_id,quote_id');
  expect(items.some(i => ids.includes(i.segment_id)), 'no thread item points at the withheld clip');
  expect(items.some(i => quotes.some(q => q.id === i.quote_id)), 'no thread item points at the quote from the withheld clip');
  if (full) {
    const hidden = await rows('cincy_voices_public_clips?select=transcript,leader:cincy_voices_leaders!inner(visibility)&leader.visibility=eq.private');
    expect(hidden.some(c => c.transcript.includes('PRIVATEMARKER')), 'no 2026 clip under a private leader');
    const hiddenQuotes = await rows('cincy_voices_public_quotes?select=quote_text,leader:cincy_voices_leaders!inner(visibility)&leader.visibility=eq.private');
    expect(hiddenQuotes.some(q => q.quote_text.includes('PRIVATEMARKER')), 'no 2026 quote under a private leader');
  }
});

const profilePaths = full
  ? ['/leaders/sample-2025-only', '/leaders/sample-returning', '/leaders/sample-new-one', '/leaders/sample-new-two']
  : ['/leaders/sample-2025-only', '/leaders/sample-returning'];

check('profile', 'no profile carries withheld or private content, in the page or its data', async () => {
  for (const path of profilePaths) {
    const html = await ok(path);
    for (const marker of MARKERS) expect(!html.includes(marker), `${path} contains ${marker}`);
  }
});

check('profile', 'a private leader has no page', async () => {
  await notFound('/leaders/sample-private');
  if (!full) {
    await notFound('/leaders/sample-new-one');
    await notFound('/leaders/sample-new-two');
  }
});

check('profile', 'every profile has a copy-link button', async () => {
  for (const path of profilePaths) expect(hasAttr(await ok(path), 'data-copy-link'), `${path} has no copy-link button`);
});

check('profile', 'a 2025 profile keeps all four stats and has no year headings', async () => {
  const html = await ok('/leaders/sample-2025-only');
  expect(attrValues(html, 'data-stat').sort().join(',') === 'clips,minutes,quotes,topics', `stats found: ${attrValues(html, 'data-stat').join(',')}`);
  expect(!hasAttr(html, 'data-year-heading'), 'a year heading is shown');
  // Three ordinary clips. The withheld one is neither shown nor counted.
  const clipsStat = html.match(/data-stat="clips"[^>]*data-stat-value="(\d+)"|data-stat-value="(\d+)"[^>]*data-stat="clips"/);
  expect(clipsStat && (clipsStat[1] ?? clipsStat[2]) === '3', `clip count is ${clipsStat ? clipsStat[1] ?? clipsStat[2] : 'missing'}, expected 3`);
  expect(attrValues(html, 'data-clip-origin').every(v => v === 'segment'), 'a clip that is not from 2025 is shown');
});

if (full) {
  check('profile', 'a returning leader shows 2026 above 2025', async () => {
    const html = await ok('/leaders/sample-returning');
    const i2026 = attrIndex(html, 'data-year-heading', '2026');
    const i2025 = attrIndex(html, 'data-year-heading', '2025');
    expect(i2026 >= 0 && i2025 >= 0, 'both year headings are expected');
    expect(i2026 < i2025, 'the 2026 heading must come first');
    expect(attrValues(html, 'data-year-mark').includes('2025 2026'), 'year mark should read 2025 2026');
    const origins = attrValues(html, 'data-clip-origin');
    expect(origins.includes('public_clip') && origins.includes('segment'), 'clips from both years are expected');
  });

  check('profile', 'a leader new in 2026 shows clips, transcripts, the class row, and no zero stat', async () => {
    const html = await ok('/leaders/sample-new-one');
    expect(attrValues(html, 'data-clip-origin').filter(v => v === 'public_clip').length === 3, 'three 2026 clips are expected');
    expect(hasAttr(html, 'data-transcript'), 'no Transcript disclosure');
    expect(/<summary[^>]*>(?:\s|<[^>]+>)*Transcript/.test(html), 'the disclosure is not labelled Transcript');
    expect(attrIndex(html, 'data-class-row', '2026') >= 0, 'no 2026 class row');
    expect(linksTo(html, '/leaders/sample-new-two'), 'the class row should link to another 2026 leader');
    expect(!hasAttr(html, 'data-year-heading'), 'a year heading is shown for a single year');
    expect(!attrValues(html, 'data-stat-value').includes('0'), 'a stat shows zero');
    expect(attrValues(html, 'data-year-mark').includes('2026'), 'year mark should read 2026');
    // The image component may carry the address URL-encoded inside its own optimizer address.
    const bucketPath = '/storage/v1/object/public/cincy-voices-public-headshots/';
    expect(html.includes(bucketPath) || html.includes(encodeURIComponent(bucketPath)), 'the headshot does not come from the bucket');
  });

  check('profile', 'a profile shows its 2026 quotes first, each with its public quote ID', async () => {
    const html = await ok('/leaders/sample-new-one');
    expectQuotes(html, 'sample-new-one', '/leaders/sample-new-one');
    expect(statValue(html, 'quotes') === '2', `the quotes stat reads ${statValue(html, 'quotes')}, expected 2`);
    const returning = await ok('/leaders/sample-returning');
    expectQuotes(returning, 'sample-returning', '/leaders/sample-returning');
    expect(attrValues(returning, 'data-quote-id').indexOf(RETURNING_2025_QUOTE) === 1, 'the 2025 quote should follow the 2026 one');
    expect(statValue(returning, 'quotes') === '2', `the returning quotes stat reads ${statValue(returning, 'quotes')}, expected 2`);
    // A profile without 2026 quotes shows none.
    expect(!(await ok('/leaders/sample-2025-only')).includes('QUOTEMARKER2026'), 'a 2026 quote shows on a 2025-only profile');
  });

  check('profile', 'a 2025 leader shows the 2025 mark once 2026 is live', async () => {
    expect(attrValues(await ok('/leaders/sample-2025-only'), 'data-year-mark').includes('2025'), 'year mark should read 2025');
  });
} else {
  check('profile', 'with no 2026 rows a profile shows no year mark and no year heading', async () => {
    for (const path of profilePaths) {
      const html = await ok(path);
      expect(!hasAttr(html, 'data-year-mark'), `${path} shows a year mark`);
      expect(!hasAttr(html, 'data-year-heading'), `${path} shows a year heading`);
      expect(!hasAttr(html, 'data-class-row'), `${path} shows a class row`);
    }
  });
}

const sitePaths = ['/', '/leaders', '/topics', `/topics/${TOPIC}`, '/about', '/2025', ...(full ? ['/2026'] : [])];

check('site', 'no page carries withheld or private content, in the page or its data', async () => {
  for (const path of sitePaths) {
    const html = await ok(path);
    for (const marker of MARKERS) expect(!html.includes(marker), `${path} contains ${marker}`);
  }
});

// A clip's share page is open to anyone with its address, so it follows the public rules too.
check('site', "a clip's share page shows a public clip under its own leader and nothing else", async () => {
  const leaders = await rows('cincy_voices_leaders?visibility=eq.public&select=id,slug');
  const slugOf = id => leaders.find(l => l.id === id)?.slug;
  const playable = await rows('cincy_voices_segments?visibility=eq.public&mux_playback_id=not.is.null&clip_quality_score=gte.5&select=id,leader_id,usage_rights');
  const withheld = playable.filter(s => s.usage_rights === 'withheld' && slugOf(s.leader_id));
  const shown = playable.filter(s => s.usage_rights !== 'withheld' && slugOf(s.leader_id));
  expect(withheld.length > 0, 'no withheld clip that would otherwise have a share page');
  expect(shown.length > 0, 'no public clip with a share page');

  for (const clip of withheld) {
    for (const leader of leaders) await notFound(`/vault/${leader.slug}/clip/${clip.id}`);
  }
  const clip = shown[0];
  const own = slugOf(clip.leader_id);
  const html = await ok(`/vault/${own}/clip/${clip.id}`);
  for (const marker of MARKERS) expect(!html.includes(marker), `the share page contains ${marker}`);
  const other = leaders.find(l => l.id !== clip.leader_id);
  expect(other, 'a second public leader is needed for this check');
  await notFound(`/vault/${other.slug}/clip/${clip.id}`);
  await notFound(`/vault/${own}/clip/not-a-clip-id`);
});

check('site', 'the 2025 page lists the 2025 leaders and invites future participants', async () => {
  const html = await ok('/2025');
  expect(linksTo(html, '/leaders/sample-2025-only') && linksTo(html, '/leaders/sample-returning'), 'a 2025 leader is missing');
  expect(!linksTo(html, '/leaders/sample-new-one') && !linksTo(html, '/leaders/sample-new-two'), 'a leader new in 2026 is listed');
  expect(!linksTo(html, '/leaders/sample-private'), 'a private leader is listed');
  expect(linksTo(html, '/connect') && html.includes('Interested in a future round?'), 'no closing link to /connect');
});

check('site', 'the sitemap lists the year pages that exist', async () => {
  const xml = await ok('/sitemap.xml');
  expect(/\/2025<\/loc>/.test(xml), '/2025 is missing');
  expect(/\/2026<\/loc>/.test(xml) === full, full ? '/2026 is missing' : '/2026 is listed');
  expect(!xml.includes('sample-private'), 'a private leader is in the sitemap');
});

if (full) {
  check('site', 'the 2026 page lists the 2026 leaders', async () => {
    const html = await ok('/2026');
    for (const slug of ['sample-new-one', 'sample-new-two', 'sample-returning']) {
      expect(linksTo(html, `/leaders/${slug}`), `${slug} is missing`);
    }
    expect(!linksTo(html, '/leaders/sample-2025-only'), 'a 2025-only leader is listed');
    expect(!linksTo(html, '/leaders/sample-private'), 'a private leader is listed');
    expect(linksTo(html, '/connect') && html.includes('Interested in a future round?'), 'no closing link to /connect');
  });

  check('site', 'the homepage strip links to the 2026 page and cards carry year marks', async () => {
    const html = await ok('/');
    expect(hasAttr(html, 'data-year-strip'), 'no homepage strip');
    expect(linksTo(html, '/2026'), 'no link to /2026');
    const marks = attrValues(html, 'data-year-mark');
    for (const mark of ['2025', '2026', '2025 2026']) expect(marks.includes(mark), `no card marked ${mark}`);
    expect(attrValues(await ok('/leaders'), 'data-year-mark').length >= 4, 'the leader directory shows too few year marks');
  });

  check('site', 'a topic page shows its 2026 group after the 2025 conversation', async () => {
    const onTopic = public2026.filter(c => c.topic_id).length;
    expect(onTopic > 0, 'the seed has no public 2026 clip filed under a topic');
    const topics = await rows('cincy_voices_topics?select=id,slug');
    const withGroup = topics.filter(t => public2026.some(c => c.topic_id === t.id));
    // A topic whose only 2026 clip sits under a private leader must show no group at all.
    const privateOnly = topics.filter(t => clips2026.some(c => c.topic_id === t.id) && !withGroup.includes(t));
    expect(privateOnly.length > 0, 'the seed has no topic whose only 2026 clip is under a private leader');
    for (const topic of privateOnly) {
      const html = await ok(`/topics/${topic.slug}`);
      expect(!hasAttr(html, 'data-year-group'), `/topics/${topic.slug} shows a 2026 group for a clip under a private leader`);
      for (const marker of MARKERS) expect(!html.includes(marker), `/topics/${topic.slug} contains ${marker}`);
    }
    let seen = 0;
    for (const topic of withGroup) {
      const html = await ok(`/topics/${topic.slug}`);
      const group = attrIndex(html, 'data-year-group', '2026');
      expect(group >= 0, `/topics/${topic.slug} has no 2026 group`);
      const conversation = html.indexOf('data-thread-conversation');
      if (conversation >= 0) {
        expect(conversation < group, `/topics/${topic.slug} shows 2026 before the 2025 conversation`);
        seen += 1;
      }
      for (const marker of MARKERS) expect(!html.includes(marker), `/topics/${topic.slug} contains ${marker}`);
    }
    expect(seen > 0, 'no topic page has both a 2025 conversation and a 2026 group to compare');
  });

  check('site', 'class-size lines use the multi-year wording', async () => {
    expect(attrValues(await ok('/'), 'data-class-size').includes('multi'), 'homepage still uses the first-year wording');
    expect(attrValues(await ok('/about'), 'data-class-size').includes('multi'), 'About still uses the first-year wording');
  });
} else {
  check('site', 'with no 2026 rows there is no 2026 page, no strip and no year mark', async () => {
    await notFound('/2026');
    const home = await ok('/');
    expect(!hasAttr(home, 'data-year-strip'), 'the homepage shows the strip');
    expect(!linksTo(home, '/2026'), 'the homepage links to /2026');
    for (const path of ['/', '/leaders', '/2025', '/topics', `/topics/${TOPIC}`, '/about']) {
      const html = await ok(path);
      expect(!hasAttr(html, 'data-year-mark'), `${path} shows a year mark`);
      expect(!hasAttr(html, 'data-year-group'), `${path} shows a 2026 group`);
    }
  });

  check('site', 'class-size lines read as they do today', async () => {
    const home = await ok('/');
    expect(home.includes('We spent one day with 17 of them and hit record.'), 'the homepage line changed');
    expect(!attrValues(home, 'data-class-size').includes('multi'), 'the homepage uses the multi-year wording');
    const about = await ok('/about');
    expect(about.includes('Seventeen leaders. Real conversations.'), 'the About heading changed');
    expect(about.includes('seventeen fractional leaders gathered'), 'the About paragraph changed');
    expect(!attrValues(about, 'data-class-size').includes('multi'), 'About uses the multi-year wording');
  });
}

// ── The private preview (plan decisions 36 and 37) ────
// The owner opens a signed link; the server sets Next.js's draft cookie and the preview cookie;
// pages then show the staged items laid over the live site, with a banner. Anyone without both
// good cookies, and every visitor, sees the live site exactly as before.
const previewSetting = env.STAGED_PREVIEW_SECRET ?? '';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const origin = new URL(base).origin;

const leadersNow = await rows('cincy_voices_leaders?select=id,slug,visibility,cohort');
const stagedProfile = id => staged.find(s => s.item_kind === 'profile' && s.leader_id === id);
const futurePublic = new Set(leadersNow
  .filter(l => l.cohort !== 'test' && (stagedProfile(l.id)?.leader_values?.visibility ?? l.visibility) === 'public')
  .map(l => l.id));
const stagedClips = staged.filter(s => s.item_kind === 'clip');
const shownInPreview = stagedClips.filter(c => futurePublic.has(c.leader_id));
const neverShown = stagedClips.filter(c => !futurePublic.has(c.leader_id));
const newSlugs = leadersNow.filter(l => futurePublic.has(l.id) && l.visibility !== 'public').map(l => l.slug);
// What only the preview may show: staged titles, staged video IDs no live clip shares, staged
// headshot files, and the lead quotes and roles staged for people who are private today.
const livePlayback = new Set((await rows('cincy_voices_segments?select=mux_playback_id')).map(s => s.mux_playback_id));
const stagedOnly = [
  ...stagedClips.map(c => c.title),
  ...stagedClips.map(c => c.mux_playback_id).filter(id => !livePlayback.has(id)),
  ...staged.filter(s => s.item_kind === 'headshot').map(s => s.headshot_path),
  ...staged.filter(s => s.item_kind === 'profile' && !leadersNow.some(l => l.id === s.leader_id && l.visibility === 'public'))
    .flatMap(s => [s.leader_values?.hero_quote, s.leader_values?.role]),
  ...staged.filter(s => s.item_kind === 'quote').flatMap(s => [s.quote_text, s.public_quote_id]),
].filter(Boolean);

const PREVIEW_PATHS = ['/', '/leaders', '/topics', `/topics/${TOPIC}`, '/about', '/2025'];
const banner = html => attrValues(html, 'data-preview-banner');

async function openPreview(params) {
  const res = await fetch(`${base}/api/preview?${new URLSearchParams(params)}`, { redirect: 'manual' });
  await res.text();
  return { status: res.status, location: res.headers.get('location'), cookies: res.headers.getSetCookie(), headers: res.headers };
}
const cookieExpiry = header => Date.parse(header.match(/;\s*Expires=([^;]+)/i)?.[1] ?? '');

// The preview is opened once per run, and each check reuses its cookies.
let previewSession;
function session() {
  previewSession ??= (async () => {
    expect(/^[0-9a-f]{64}$/.test(previewSetting), 'the env file has no preview setting. Run up.sh, then restart dev.sh.');
    const now = Date.now();
    const r = await openPreview(await signPreviewLink(previewSetting, now + HOUR, now, EVERYONE));
    expect(r.status === 303, `a good link answered ${r.status}. Restart dev.sh after up.sh: each up.sh makes a new preview setting.`);
    const pairs = r.cookies.map(c => c.split(';')[0]);
    const draft = pairs.find(p => p.startsWith('__prerender_bypass='));
    const preview = pairs.find(p => p.startsWith(`${PREVIEW_COOKIE}=`));
    expect(draft && preview, 'a good link did not set both cookies');
    // The cookie is <expiry>.<who it is for>.<signature>; each tampered copy changes one part.
    const [expiry, who, sig] = preview.slice(PREVIEW_COOKIE.length + 1).split('.');
    expect(who === 'all' && /^[A-Za-z0-9_-]{43}$/.test(sig ?? ''), 'the preview cookie is not <expiry>.all.<signature>');
    const someLeader = leadersNow.find(l => l.cohort !== 'test');
    return {
      on: `${draft}; ${preview}`,
      draftOnly: draft,
      previewOnly: preview,
      changedSig: `${draft}; ${PREVIEW_COOKIE}=${expiry}.${who}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`,
      changedExpiry: `${draft}; ${PREVIEW_COOKIE}=${Number(expiry) - 1}.${who}.${sig}`,
      changedAudience: `${draft}; ${PREVIEW_COOKIE}=${expiry}.${someLeader.id}.${sig}`,
    };
  })();
  return previewSession;
}

// A leader's own link (decision 40): the live site with their own staged items and nobody else's.
const OWN = 'sample-new-one';
let leaderSession;
function ownSession() {
  leaderSession ??= (async () => {
    expect(/^[0-9a-f]{64}$/.test(previewSetting), 'the env file has no preview setting. Run up.sh, then restart dev.sh.');
    const own = leadersNow.find(l => l.slug === OWN);
    expect(own, `the seed has no ${OWN}`);
    const now = Date.now();
    const link = await signPreviewLink(previewSetting, now + HOUR, now, { kind: 'leader', leaderId: own.id });
    const r = await openPreview({ ...link, to: `/leaders/${OWN}` });
    expect(r.status === 303 && new URL(r.location, base).pathname === `/leaders/${OWN}`, `a leader's link answered ${r.status}, to ${r.location}`);
    const pairs = r.cookies.map(c => c.split(';')[0]);
    const draft = pairs.find(p => p.startsWith('__prerender_bypass='));
    const preview = pairs.find(p => p.startsWith(`${PREVIEW_COOKIE}=`));
    expect(draft && preview, "a leader's link did not set both cookies");
    expect(preview.slice(PREVIEW_COOKIE.length + 1).split('.')[1] === own.id, "the leader's cookie does not name them");
    return { own, cookie: `${draft}; ${preview}` };
  })();
  return leaderSession;
}

check('preview', 'a missing, changed, expired or too-long link is refused and sets no cookie', async () => {
  expect(/^[0-9a-f]{64}$/.test(previewSetting), 'the env file has no preview setting. Run up.sh, then restart dev.sh.');
  const now = Date.now();
  const good = await signPreviewLink(previewSetting, now + HOUR, now, EVERYONE);
  const other = await signPreviewLink('a-made-up-setting-this-server-does-not-have', now + HOUR, now, EVERYONE);
  const [first, second] = leadersNow.filter(l => l.cohort !== 'test');
  const forFirst = await signPreviewLink(previewSetting, now + HOUR, now, { kind: 'leader', leaderId: first.id });
  const cases = {
    'no link at all': {},
    'no signature': { exp: good.exp },
    'no expiry': { sig: good.sig },
    'a link made with another setting': { exp: good.exp, sig: other.sig },
    'a changed expiry': { exp: String(Number(good.exp) + 1), sig: good.sig },
    'an expired link': await signPreviewLink(previewSetting, now - HOUR, now - 2 * HOUR, EVERYONE),
    'a link longer than 14 days': await signPreviewLink(previewSetting, now + 20 * DAY, now + 10 * DAY, EVERYONE),
    "a leader's link with who taken off": { exp: forFirst.exp, sig: forFirst.sig },
    "a leader's link with another leader in who": { ...forFirst, who: second.id },
    'a link for everyone with a who added': { ...good, who: first.id },
  };
  for (const [label, params] of Object.entries(cases)) {
    const r = await openPreview(params);
    expect(r.status === 403, `${label}: answered ${r.status}, expected 403`);
    expect(r.cookies.length === 0, `${label}: set a cookie`);
    expect((r.headers.get('cache-control') ?? '').includes('no-store'), `${label}: the answer may be cached`);
  }
});

check('preview', 'a good link turns the preview on and lands only on this site', async () => {
  await session();
  const now = Date.now();
  const link = await signPreviewLink(previewSetting, now + HOUR, now, EVERYONE);
  const landings = [
    [undefined, '/'], ['/2026', '/2026'], ['/leaders/sample-new-one', '/leaders/sample-new-one'],
    ['//elsewhere.example', '/'], ['https://elsewhere.example/x', '/'], ['/\\elsewhere.example', '/'], ['/a?b=c', '/'],
  ];
  for (const [to, landing] of landings) {
    const r = await openPreview(to === undefined ? link : { ...link, to });
    expect(r.status === 303, `to=${to}: answered ${r.status}, expected 303`);
    const where = new URL(r.location, base);
    expect(where.origin === origin && where.pathname === landing && !where.search, `to=${to}: landed on ${r.location}`);
    const draft = r.cookies.find(c => c.startsWith('__prerender_bypass='));
    const preview = r.cookies.find(c => c.startsWith(`${PREVIEW_COOKIE}=`));
    expect(draft && /;\s*HttpOnly/i.test(draft), 'no draft cookie, or one that scripts can read');
    expect(preview && /;\s*HttpOnly/i.test(preview) && /;\s*Path=\/(;|$)/i.test(preview),
      'no preview cookie for the whole site, or one that scripts can read');
    const expires = cookieExpiry(preview);
    expect(expires > now && expires <= now + HOUR + 1000, 'the preview cookie outlasts its link');
    expect((r.headers.get('cache-control') ?? '').includes('no-store'), 'the answer may be cached');
    expect(r.headers.get('x-robots-tag') === 'noindex', 'no noindex header');
    expect(r.headers.get('referrer-policy') === 'no-referrer', 'the link could travel on in a referrer');
  }
});

check('preview', 'with the preview on, every page shows the banner and nothing that stays private', async () => {
  const { on } = await session();
  const paths = [
    ...PREVIEW_PATHS,
    ...(mode === 'none' ? [] : ['/2026', '/leaders/sample-new-one', '/leaders/sample-new-two']),
    '/leaders/sample-2025-only', '/leaders/sample-returning',
  ];
  for (const path of paths) {
    const html = await ok(path, { cookie: on });
    expect(banner(html).length > 0 && banner(html).every(v => v === 'on'), `${path} has no working preview banner`);
    expect(!html.includes(previewSetting), `${path} contains the preview setting`);
    for (const marker of MARKERS) expect(!html.includes(marker), `${path} contains ${marker}`);
    for (const clip of neverShown) {
      expect(!mentions(html, clip.title) && !html.includes(clip.mux_playback_id), `${path} shows a staged clip of someone who stays private`);
    }
  }
  await notFound('/leaders/sample-private', { cookie: on });
});

if (mode === 'staged') {
  check('preview', "a leader's own link shows their staged page and nothing else staged, on any page", async () => {
    const { own, cookie } = await ownSession();
    const html = await ok(`/leaders/${OWN}`, { cookie });
    expect(banner(html).length > 0 && banner(html).every(v => v === 'on'), `/leaders/${OWN} has no working preview banner`);
    expect(attrValues(html, 'data-preview-for').includes('leader'), "the banner does not use the leader's wording");
    expect(attrValues(html, 'data-clip-origin').filter(v => v === 'public_clip').length === 3, 'their three 2026 clips are expected');
    expectQuotes(html, OWN, `the leader preview of /leaders/${OWN}`);

    const otherSlugs = newSlugs.filter(slug => slug !== OWN);
    const others = stagedClips.filter(c => c.leader_id !== own.id);
    const otherQuotes = staged.filter(s => s.item_kind === 'quote' && s.leader_id !== own.id);
    expect(otherSlugs.length > 0 && others.length > 0 && otherQuotes.length > 0, 'the staged seed has nobody else staged to hide');
    for (const slug of otherSlugs) await notFound(`/leaders/${slug}`, { cookie });
    const topics = await rows('cincy_voices_topics?select=id,slug');
    const topicPaths = topics.filter(t => stagedClips.some(c => c.topic_id === t.id)).map(t => `/topics/${t.slug}`);
    for (const path of new Set([...PREVIEW_PATHS, '/2026', ...topicPaths, '/leaders/sample-returning', '/leaders/sample-2025-only'])) {
      const page = await ok(path, { cookie });
      expect(attrValues(page, 'data-preview-for').every(v => v === 'leader'), `${path} shows the preview for everyone`);
      for (const slug of otherSlugs) expect(!linksTo(page, `/leaders/${slug}`), `${path} links to ${slug} in another leader's preview`);
      for (const clip of others) {
        expect(!clip.title || !mentions(page, clip.title), `${path} shows the title of someone else's staged clip`);
        expect(!clip.mux_playback_id || livePlayback.has(clip.mux_playback_id) || !page.includes(clip.mux_playback_id),
          `${path} shows someone else's staged video`);
      }
      for (const quote of otherQuotes) {
        expect(!quote.quote_text || !mentions(page, quote.quote_text), `${path} shows the words of someone else's staged quote`);
        expect(!quote.public_quote_id || !page.includes(quote.public_quote_id), `${path} shows someone else's staged quote`);
      }
    }
    const year = await ok('/2026', { cookie });
    expect(linksTo(year, `/leaders/${OWN}`) && !linksTo(year, '/leaders/sample-returning'), `/2026 in the preview of ${OWN} lists the wrong people`);
    const returning = await ok('/leaders/sample-returning', { cookie });
    expect(attrIndex(returning, 'data-year-heading', '2026') < 0, "the returning leader's staged 2026 clips show in another leader's preview");
  });

  check('preview', 'the preview shows the staged class as the go-live will leave it', async () => {
    const { on } = await session();
    const html = await ok('/leaders/sample-new-one', { cookie: on });
    expect(attrValues(html, 'data-clip-origin').filter(v => v === 'public_clip').length === 3, 'three 2026 clips are expected');
    expect(hasAttr(html, 'data-transcript'), 'no Transcript disclosure');
    expect(attrIndex(html, 'data-class-row', '2026') >= 0, 'no 2026 class row');
    expect(linksTo(html, '/leaders/sample-new-two'), 'the class row should link to the other new leader');
    expect(attrValues(html, 'data-year-mark').includes('2026'), 'year mark should read 2026');
    expect(!attrValues(html, 'data-stat-value').includes('0'), 'a stat shows zero');
    const bucketPath = '/storage/v1/object/public/cincy-voices-public-headshots/';
    expect(html.includes(bucketPath) || html.includes(encodeURIComponent(bucketPath)), 'the staged headshot is not shown');

    expectQuotes(html, 'sample-new-one', 'the preview of /leaders/sample-new-one');
    expect(statValue(html, 'quotes') === '2', `the preview's quotes stat reads ${statValue(html, 'quotes')}, expected 2`);

    const returning = await ok('/leaders/sample-returning', { cookie: on });
    const i2026 = attrIndex(returning, 'data-year-heading', '2026');
    expect(i2026 >= 0 && attrIndex(returning, 'data-year-heading', '2025') > i2026, 'a returning leader should show 2026 above 2025');
    expectQuotes(returning, 'sample-returning', 'the preview of /leaders/sample-returning');
    expect(attrValues(returning, 'data-quote-id').indexOf(RETURNING_2025_QUOTE) === 1, 'the 2025 quote should follow the staged 2026 one');

    const year = await ok('/2026', { cookie: on });
    for (const slug of ['sample-new-one', 'sample-new-two', 'sample-returning']) {
      expect(linksTo(year, `/leaders/${slug}`), `/2026 does not list ${slug}`);
    }
    expect(!linksTo(year, '/leaders/sample-2025-only') && !linksTo(year, '/leaders/sample-private'), '/2026 lists someone it should not');

    const home = await ok('/', { cookie: on });
    expect(hasAttr(home, 'data-year-strip') && linksTo(home, '/2026'), 'the homepage has no strip to /2026');
    expect(attrValues(home, 'data-class-size').includes('multi'), 'the homepage keeps the first-year wording');
    expect(attrValues(await ok('/about', { cookie: on }), 'data-class-size').includes('multi'), 'About keeps the first-year wording');

    const topics = await rows('cincy_voices_topics?select=id,slug');
    const withGroup = topics.filter(t => shownInPreview.some(c => c.topic_id === t.id));
    expect(withGroup.length > 0, 'no staged clip is filed under a topic');
    for (const topic of withGroup) {
      expect(attrIndex(await ok(`/topics/${topic.slug}`, { cookie: on }), 'data-year-group', '2026') >= 0, `/topics/${topic.slug} has no 2026 group`);
    }
    const privateOnly = topics.filter(t => neverShown.some(c => c.topic_id === t.id) && !withGroup.includes(t));
    expect(privateOnly.length > 0, 'the seed has no topic whose only staged clip stays private');
    for (const topic of privateOnly) {
      expect(!hasAttr(await ok(`/topics/${topic.slug}`, { cookie: on }), 'data-year-group'), `/topics/${topic.slug} shows a group for a clip that stays private`);
    }

    // The sitemap is for search engines and never lists a staged page, even in the preview.
    const xml = await ok('/sitemap.xml', { cookie: on });
    expect(!/\/2026<\/loc>/.test(xml), 'the sitemap lists /2026 in the preview');
    for (const slug of newSlugs) expect(!xml.includes(`/leaders/${slug}<`), `the sitemap lists ${slug} in the preview`);
  });
} else {
  check('preview', 'with nothing staged, the preview shows the live site and no clip twice', async () => {
    const { on } = await session();
    if (mode === 'full') {
      const html = await ok('/leaders/sample-new-one', { cookie: on });
      expect(attrValues(html, 'data-clip-origin').filter(v => v === 'public_clip').length === 3, 'three 2026 clips are expected');
      expectQuotes(html, 'sample-new-one', 'the preview of /leaders/sample-new-one');
      expect(linksTo(await ok('/2026', { cookie: on }), '/leaders/sample-new-two'), '/2026 is missing a leader');
    } else {
      await notFound('/2026', { cookie: on });
      await notFound('/leaders/sample-new-one', { cookie: on });
      expect(!hasAttr(await ok('/', { cookie: on }), 'data-year-strip'), 'the homepage shows the strip');
    }
  });
}

check('preview', 'without both good cookies there is no banner and nothing staged', async () => {
  const s = await session();
  const variants = {
    'the draft cookie alone': s.draftOnly,
    'the preview cookie alone': s.previewOnly,
    'a changed preview signature': s.changedSig,
    'a changed preview expiry': s.changedExpiry,
    'a preview cookie changed to name a leader': s.changedAudience,
  };
  for (const [label, cookie] of Object.entries(variants)) {
    for (const path of ['/', '/leaders', '/about']) {
      expect(!hasAttr(await ok(path, { cookie }), 'data-preview-banner'), `${label}: ${path} shows the banner`);
    }
    if (mode === 'staged') {
      for (const slug of newSlugs) await notFound(`/leaders/${slug}`, { cookie });
      await notFound('/2026', { cookie });
      expect(!hasAttr(await ok('/', { cookie }), 'data-year-strip'), `${label}: the homepage shows the strip`);
    }
  }
});

check('preview', 'visitors still see the live site after a preview, with nothing staged anywhere', async () => {
  await session();
  const round = 'after-preview';
  const paths = [...PREVIEW_PATHS, '/leaders/sample-2025-only', '/leaders/sample-returning', ...(mode === 'full' ? ['/2026'] : [])];
  for (const path of [...paths, '/sitemap.xml']) {
    const html = await ok(path, { round });
    expect(!hasAttr(html, 'data-preview-banner'), `${path} shows the preview banner to a visitor`);
    for (const text of mode === 'staged' ? stagedOnly : []) expect(!mentions(html, text), `${path} shows a staged item to a visitor`);
    for (const marker of MARKERS) expect(!html.includes(marker), `${path} contains ${marker}`);
  }
  if (mode === 'staged') {
    expect(stagedOnly.length > 0, 'the staged seed gave nothing to look for');
    for (const slug of newSlugs) await notFound(`/leaders/${slug}`, { round });
    await notFound('/2026', { round });
    expect(!/\/2026<\/loc>/.test((await page('/sitemap.xml', { round })).html), 'the sitemap lists /2026');
  }
});

check('preview', 'leaving the preview clears both cookies and goes home', async () => {
  const { on } = await session();
  const res = await fetch(`${base}/api/preview/exit`, { redirect: 'manual', headers: { cookie: on } });
  await res.text();
  expect(res.status === 303, `answered ${res.status}, expected 303`);
  const where = new URL(res.headers.get('location') ?? '', base);
  expect(where.origin === origin && where.pathname === '/', `landed on ${res.headers.get('location')}`);
  const cleared = res.headers.getSetCookie();
  for (const name of ['__prerender_bypass', PREVIEW_COOKIE]) {
    const header = cleared.find(h => h.startsWith(`${name}=`));
    expect(header, `${name} is not cleared`);
    expect(header.startsWith(`${name}=;`) && cookieExpiry(header) < Date.now(), `${name} is not cleared`);
    expect(/;\s*Path=\/(;|$)/i.test(header), `${name} is cleared on the wrong path, so the browser keeps it`);
  }
  expect((res.headers.get('cache-control') ?? '').includes('no-store'), 'the answer may be cached');
});

// ── Run ───────────────────────────────────────────────
let failed = 0;
for (const { group, name, fn } of checks) {
  if (section !== 'all' && section !== group) continue;
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
