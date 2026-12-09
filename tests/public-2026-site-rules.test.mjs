// Unit tests for the page-difference rules. Synthetic people and words only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPage } from '../scripts/public-2026/lib/site-diff.mjs';
import {
  buildCorpus,
  buildTruth,
  classifyPage,
  classifySharePage,
  classifySitemap,
  isNotFoundBody,
  mergeSavedRows,
  pageStates,
  rowsToSave,
  truthProblem,
  tally,
} from '../scripts/public-2026/lib/site-rules.mjs';

const V1 = 'publicvideo0000000001A';
const V2 = 'publicvideo0000000002B';
const V4 = 'sharedvideo0000000004D';
const V6 = 'publicvideo0000000006F';
const V7 = 'publicvideo0000000007G';
const VW = 'withheldvideo00000003C';

const WITHHELD_FIRST = 'I walked away from the biggest contract of my career because it felt wrong.';
const WITHHELD_SECOND = 'What I tell owners is that fractional leadership gives a small company a seat it could never fill.';
const WITHHELD_TITLE = 'Fractional Chief Marketing Officer is the title on my card.';
const WITHHELD_SHARED = 'My partner and I nearly closed the firm over one bad quarter in the spring.';
const PUBLIC_ONE = 'Trust is the foundation of every client relationship I have built.';
const PUBLIC_TWO = 'The first ninety days decide whether a fractional engagement works.';
const PUBLIC_FOUR = 'Cash flow tells you the truth before anyone in the room will.';
const PUBLIC_SIX = 'A good operator makes the owner feel less alone in the decisions that matter.';
const PUBLIC_SEVEN = 'Hiring slowly is the cheapest insurance a growing company can buy.';
const QUOTE_NO_CLIP = 'Numbers are a language, and most owners were never taught to read it.';
const QUOTE_LOST_CLIP = 'We almost missed payroll twice before we fixed our pricing for good.';

const rows = () => ({
  leaders: [
    { id: 'l1', slug: 'ada-stone', name: 'Ada Stone', role: 'Fractional Chief Marketing Officer', company: 'Stone Works' },
    { id: 'l2', slug: 'ben-reed', name: 'Ben Reed', role: 'Fractional CFO', company: 'Reed Advisory' },
  ],
  segments: [
    { id: 's1', leader_id: 'l1', usage_rights: 'public', mux_playback_id: V1, duration_ms: 60000, text: `${PUBLIC_ONE} People hire you for what you know and keep you for how you listen.` },
    { id: 's2', leader_id: 'l1', usage_rights: 'public', mux_playback_id: V2, duration_ms: 45000, text: `${PUBLIC_TWO} You earn the right to lead by learning the business first.` },
    { id: 's3', leader_id: 'l1', usage_rights: 'withheld', mux_playback_id: VW, duration_ms: 90000, text: `${WITHHELD_FIRST} ${WITHHELD_SECOND} ${WITHHELD_TITLE} It was short.` },
    { id: 's4', leader_id: 'l2', usage_rights: 'public', mux_playback_id: V4, duration_ms: 50000, text: `${PUBLIC_FOUR} I learned that the hard way in my second year.` },
    { id: 's5', leader_id: 'l2', usage_rights: 'withheld', mux_playback_id: V4, duration_ms: 30000, text: WITHHELD_SHARED },
    { id: 's6', leader_id: 'l1', usage_rights: null, mux_playback_id: V6, duration_ms: 40000, text: PUBLIC_SIX },
    { id: 's7', leader_id: 'l1', usage_rights: 'public', mux_playback_id: V7, duration_ms: 40000, text: PUBLIC_SEVEN },
  ],
  quotes: [
    { id: 'q1', leader_id: 'l1', segment_id: 's3', quote_text: WITHHELD_FIRST },
    { id: 'q2', leader_id: 'l1', segment_id: 's1', quote_text: PUBLIC_ONE },
    { id: 'q3', leader_id: 'l2', segment_id: null, quote_text: QUOTE_NO_CLIP },
    { id: 'q4', leader_id: 'l2', segment_id: 's-not-readable', quote_text: QUOTE_LOST_CLIP },
  ],
});
const truth = buildTruth(rows());
const expect = {
  newPages: ['/2025'],
  copyLinkRuns: ['Copy profile link', '[aria-label] Copy profile link'],
  rotatingPosterPaths: ['/'],
};

const html = (body, head = '<title>Site</title>') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const side = (path, body, head) => ({ status: 200, facts: extractPage(html(body, head), `https://site.test${path}`) });
const thumb = (id, time = 2, width = 640) => `https://image.mux.com/${id}/thumbnail.jpg?time=${time}&amp;width=${width}`;
const clipCard = (id, name, words, length) =>
  `<article><img src="${thumb(id)}" alt="${name} speaking"><p>“${words}”</p><span>${length}</span></article>`;
const stats = (clips, quotes, minutes) =>
  `<div><span>${clips}</span><span>Clips</span><span>${quotes}</span><span>Quotes</span><span>${minutes}</span><span>Minutes</span></div>`;
const kinds = list => list.map(item => item.kind).sort();
const classify = (path, base, candidate, more = {}) => classifyPage({ path, base, candidate, truth, expect, ...more });

const ADA = '/leaders/ada-stone';
const adaHead = '<h1>Ada Stone</h1><p>Fractional Chief Marketing Officer, Stone Works</p>';

test('truth: withheld clips, hidden quotes, bounds and needles', () => {
  assert.deepEqual(truth.withheld.map(clip => clip.id), ['s3', 's5']);
  assert.equal(truth.withheld[0].videoId, VW);
  assert.equal(truth.withheld[1].videoId, null, 'a video shared with a public clip is not a withheld video');
  assert.equal(truth.withheld[1].sharedVideoId, V4);
  assert.deepEqual(truth.hiddenQuotes.map(quote => [quote.id, quote.group]), [['q1', 'clip:s3'], ['q4', 'quote:q4']]);
  assert.deepEqual(truth.perLeader.get('ada-stone'), { clips: 1, quotes: 1, minutes: 1.5 });
  assert.deepEqual(truth.perLeader.get('ben-reed'), { clips: 1, quotes: 1, minutes: 0.5 });
  assert.deepEqual(truth.totals, { clips: 2, quotes: 2, minutes: 2 });
  assert.ok(truth.needles.some(needle => needle.id === 'clip:s3' && needle.videoId === VW));
  assert.ok(truth.needles.some(needle => needle.id === 'clip:s3' && needle.text === WITHHELD_SECOND));
  assert.ok(truth.needles.some(needle => needle.id === 'quote:q4' && needle.text === QUOTE_LOST_CLIP));
  assert.ok(!truth.needles.some(needle => needle.text === 'It was short.'), 'a very short sentence proves nothing');
  assert.ok(!truth.needles.some(needle => needle.videoId === V4));
  assert.deepEqual(truth.overlaps, []);
  assert.ok(truth.attributions.has('adastonespeaking'));
});

test('truth: words a public clip also says are counted and not searched for', () => {
  const data = rows();
  data.segments.push({ id: 's8', leader_id: 'l2', usage_rights: 'public', mux_playback_id: V7, duration_ms: 1000, text: `As she put it: ${WITHHELD_SECOND}` });
  const overlapping = buildTruth(data);
  assert.deepEqual(overlapping.overlaps, ['clip:s3']);
  assert.ok(!overlapping.needles.some(needle => needle.text === WITHHELD_SECOND));
  assert.ok(overlapping.needles.some(needle => needle.text === WITHHELD_FIRST));
});

test('identical pages: nothing in any bin', () => {
  const body = adaHead + stats(2, 1, 2) + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00');
  const out = classify(ADA, side(ADA, body), side(ADA, body));
  assert.deepEqual([out.noise, out.expected, out.follows, out.unexpected], [[], [], [], []]);
});

test('a withheld clip leaves a profile: expected, with its stats and lines following', () => {
  const base = side(ADA, adaHead + stats(3, 2, 4) + clipCard(VW, 'Ada Stone', WITHHELD_FIRST, '1:30') + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00'));
  const candidate = side(ADA, adaHead + stats(2, 1, 3) + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00'));
  const out = classify(ADA, base, candidate);
  assert.deepEqual(out.unexpected, []);
  assert.deepEqual(kinds(out.expected), ['withheld-text', 'withheld-thumbnail', 'withheld-video']);
  assert.ok(out.expected.every(item => item.id === 'clip:s3'));
  assert.deepEqual(kinds(out.follows), ['accompanying-line', 'accompanying-line', 'stat', 'stat', 'stat']);
  assert.ok(!JSON.stringify(out).includes('biggest contract'), 'a matched item never carries the withheld words');
});

test('a public clip takes the freed place: one for one', () => {
  const base = side(ADA, adaHead + clipCard(VW, 'Ada Stone', WITHHELD_FIRST, '1:30') + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00'));
  const one = side(ADA, adaHead + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00') + clipCard(V6, 'Ada Stone', PUBLIC_SIX, '0:40'));
  const out = classify(ADA, base, one);
  assert.deepEqual(out.unexpected, []);
  assert.deepEqual(kinds(out.follows).filter(kind => kind.startsWith('backfill')), ['backfill-text', 'backfill-thumbnail', 'backfill-video']);

  const two = side(ADA, adaHead + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00') + clipCard(V6, 'Ada Stone', PUBLIC_SIX, '0:40') + clipCard(V7, 'Ada Stone', PUBLIC_SEVEN, '0:41'));
  const over = classify(ADA, base, two);
  assert.deepEqual(kinds(over.unexpected), ['image-added', 'text-added', 'video-added']);
});

test('a public clip that appears on a page with nothing withheld is a surprise', () => {
  const base = side(ADA, adaHead + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00'));
  const candidate = side(ADA, adaHead + clipCard(V1, 'Ada Stone', PUBLIC_ONE, '1:00') + clipCard(V6, 'Ada Stone', PUBLIC_SIX, '0:40'));
  const out = classify(ADA, base, candidate);
  assert.deepEqual(out.follows, []);
  assert.deepEqual(kinds(out.unexpected), ['image-added', 'text-added', 'text-added', 'text-added', 'video-added']);
});

test('stats: a drop within the bound follows, anything else is a surprise', () => {
  const page = (clips, quotes = 2, minutes = 4) => side(ADA, adaHead + stats(clips, quotes, minutes));
  assert.deepEqual(kinds(classify(ADA, page(3), page(2)).follows), ['stat']);
  const tooFar = classify(ADA, page(3), page(1));
  assert.deepEqual(tooFar.unexpected, [{ kind: 'stat', label: 'clips', base: 3, candidate: 1, allowedDrop: 1 }]);
  assert.deepEqual(kinds(classify(ADA, page(3), page(4)).unexpected), ['stat']);
  assert.deepEqual(kinds(classify(ADA, page(3, 2, 4), page(3, 2, 1)).follows), ['stat'], 'minutes may drop by the withheld length, rounded up, plus one');
  assert.deepEqual(kinds(classify(ADA, page(3, 2, 9), page(3, 2, 5)).unexpected), ['stat']);

  const about = (clips, quotes, leaders) =>
    side('/about', `<p>${clips}</p><p>Video</p><p>Clips</p><p>${quotes}</p><p>Pull</p><p>Quotes</p><p>${leaders}</p><p>Leaders</p><p>Captured</p>`);
  const within = classify('/about', about(262, 113, 17), about(260, 111, 17));
  assert.deepEqual(within.unexpected, []);
  assert.deepEqual(within.follows.map(item => item.label), ['video clips', 'pull quotes']);
  assert.deepEqual(kinds(classify('/about', about(262, 113, 17), about(259, 113, 17)).unexpected), ['stat']);
  assert.deepEqual(kinds(classify('/about', about(262, 113, 17), about(262, 113, 16)).unexpected), ['stat'], 'the number of leaders never changes');

  const joined = n => side('/topics/trust', `<p>${n} Clips</p>`);
  assert.deepEqual(classify('/topics/trust', joined(12), joined(11)).follows, [{ kind: 'stat', label: 'clips', base: 12, candidate: 11 }]);
  assert.deepEqual(classify('/topics/trust', joined(12), joined(11)).unexpected, []);
});

test('the copy-link button is expected on a profile and nowhere else', () => {
  const button = '<button aria-label="Copy profile link">Copy profile link</button>';
  const profile = classify(ADA, side(ADA, adaHead), side(ADA, adaHead + button));
  assert.deepEqual(profile.unexpected, []);
  assert.deepEqual(kinds(profile.expected), ['copy-link', 'copy-link']);
  const elsewhere = classify('/about', side('/about', '<h1>About</h1>'), side('/about', `<h1>About</h1>${button}`));
  assert.deepEqual(kinds(elsewhere.unexpected), ['text-added', 'text-added']);
});

test('pages that appear, disappear or change status', () => {
  const live = side('/2025', '<h1>One day in September 2025.</h1>');
  const missing = { status: 404, facts: null };
  assert.deepEqual(classify('/2025', missing, live).expected, [{ kind: 'new-page' }]);
  assert.deepEqual(classify('/2026', missing, side('/2026', '<h1>Hello</h1>')).unexpected, [{ kind: 'page-appeared', baseStatus: 404 }]);
  assert.deepEqual(classify('/about', side('/about', '<h1>About</h1>'), missing).unexpected, [{ kind: 'page-missing', candidateStatus: 404 }]);
  assert.deepEqual(classify('/x', missing, { status: 500, facts: null }).unexpected, [{ kind: 'status-changed', baseStatus: 404, candidateStatus: 500 }]);
  const both = classify('/x', missing, missing);
  assert.deepEqual([both.expected, both.unexpected], [[], []]);
  const moved = to => ({ status: 308, facts: null, location: to });
  assert.deepEqual(classify('/old', moved('/connect'), moved('/connect')).unexpected, []);
  assert.deepEqual(classify('/old', moved('/connect'), moved('/about')).unexpected, [{ kind: 'redirect-changed', base: '/connect', candidate: '/about' }]);
});

test('the rotating first poster on the home page is noise, and only there', () => {
  const list = `<script>self.__next_f.push([1,"{\\"playbackIds\\":[\\"${V1}\\",\\"${V2}\\"]}"])</script>`;
  const hero = id => `<video poster="${thumb(id, 2, 1920)}"></video>${list}`;
  const home = classify('/', side('/', hero(V1)), side('/', hero(V2)));
  assert.deepEqual(home.unexpected, []);
  assert.deepEqual(kinds(home.noise), ['poster-rotation', 'poster-rotation']);
  const other = classify('/about', side('/about', hero(V1)), side('/about', hero(V2)));
  assert.deepEqual(kinds(other.unexpected), ['image-added', 'image-removed']);
});

test('a build hash in the share image is noise; a real change to the head is not', () => {
  const head = (image, title = 'Ada Stone') => `<title>${title}</title><meta property="og:image" content="${image}">`;
  const a = side(ADA, adaHead, head('https://site.test/leaders/ada-stone/opengraph-image-abc123?9f1c'));
  const b = side(ADA, adaHead, head('https://site.test/leaders/ada-stone/opengraph-image-def456?77aa'));
  const hashed = classify(ADA, a, b);
  assert.deepEqual(hashed.unexpected, []);
  assert.deepEqual(hashed.noise, [{ kind: 'build-hash', key: 'ogImage' }]);
  const retitled = classify(ADA, a, side(ADA, adaHead, head('https://site.test/leaders/ada-stone/opengraph-image-abc123?9f1c', 'Somebody Else')));
  assert.deepEqual(kinds(retitled.unexpected), ['meta-changed']);
});

test('withheld content still in the candidate is always reported', () => {
  const clean = side(ADA, adaHead);
  const shown = classify(ADA, clean, side(ADA, adaHead + `<p>“${WITHHELD_SECOND}”</p>`));
  assert.ok(shown.unexpected.some(item => item.kind === 'withheld-still-present' && item.id === 'clip:s3' && item.where.includes('visible text')));
  assert.deepEqual(kinds(shown.unexpected), ['withheld-still-present', 'withheld-text-added']);

  const cut = classify(ADA, clean, side(ADA, adaHead + '<p>“What I tell owners is that fractional…”</p>'));
  assert.ok(cut.unexpected.some(item => item.kind === 'withheld-still-present' && item.id === 'clip:s3'), 'a sentence cut short still counts');

  const data = `<script>self.__next_f.push([1,"{\\"text\\":\\"${WITHHELD_SECOND}\\"}"])</script>`;
  const hidden = classify(ADA, clean, side(ADA, adaHead + data));
  assert.deepEqual(hidden.unexpected, [{ kind: 'withheld-still-present', id: 'clip:s3', where: 'page data' }]);

  const video = `<script>self.__next_f.push([1,"{\\"playbackId\\":\\"${VW}\\"}"])</script>`;
  const playable = classify(ADA, clean, side(ADA, adaHead + video));
  assert.ok(playable.unexpected.some(item => item.kind === 'withheld-still-present' && item.id === 'clip:s3' && item.where.includes('video')));

  const unchanged = side(ADA, adaHead + clipCard(VW, 'Ada Stone', WITHHELD_FIRST, '1:30'));
  const both = classify(ADA, unchanged, unchanged);
  assert.deepEqual([...new Set(both.unexpected.map(item => item.kind))], ['withheld-still-present'], 'reported even when the two sides are the same');
  assert.ok(!JSON.stringify([shown, cut, hidden, playable, both]).includes('tell owners'));

  const lostQuote = classify('/', side('/', '<h1>Home</h1>'), side('/', `<h1>Home</h1><blockquote>${QUOTE_LOST_CLIP}</blockquote>`));
  assert.ok(lostQuote.unexpected.some(item => item.kind === 'withheld-still-present' && item.id === 'quote:q4'));
});

test('ordinary site wording is not mistaken for withheld words', () => {
  const clean = side('/about', '<h1>About</h1>');
  // The phrase sits in the middle of a withheld sentence.
  const heading = classify('/about', clean, side('/about', '<h1>About</h1><h2>Fractional leadership gives a small company</h2>'));
  assert.deepEqual(kinds(heading.unexpected), ['text-added']);
  // A job title, even though a withheld sentence starts with it.
  const title = classify(ADA, side(ADA, '<h1>Ada Stone</h1>'), side(ADA, '<h1>Ada Stone</h1><p>Fractional Chief Marketing Officer</p>'));
  assert.deepEqual(kinds(title.unexpected), ['text-added']);
  // Too short to say anything.
  const short = classify('/about', clean, side('/about', '<h1>About</h1><p>It was short.</p>'));
  assert.deepEqual(kinds(short.unexpected), ['text-added']);
});

test('a hidden quote leaves the home page and the next public quote arrives', () => {
  const quote = (words, name) => `<blockquote>“${words}”</blockquote><p>— ${name}</p>`;
  const base = side('/', '<h1>Home</h1>' + quote(WITHHELD_FIRST, 'Ada Stone') + quote(PUBLIC_ONE, 'Ada Stone'));
  const candidate = side('/', '<h1>Home</h1>' + quote(PUBLIC_ONE, 'Ada Stone') + quote(QUOTE_NO_CLIP, 'Ben Reed'));
  const out = classify('/', base, candidate);
  assert.deepEqual(out.unexpected, []);
  assert.deepEqual(out.expected, [{ kind: 'withheld-text', id: 'clip:s3' }]);
  assert.deepEqual(kinds(out.follows), ['accompanying-line', 'accompanying-line', 'backfill-text']);

  const lost = classify('/', side('/', '<h1>Home</h1>' + quote(QUOTE_LOST_CLIP, 'Ben Reed')), side('/', '<h1>Home</h1>'));
  assert.deepEqual(lost.expected, [{ kind: 'withheld-text', id: 'quote:q4' }]);
  assert.deepEqual(lost.unexpected, []);
});

test('quote marks the page sets on their own leave with the quote', () => {
  const quote = (words, name) => `<div><span>“</span><blockquote>${words}</blockquote><span>”</span><p>— ${name}</p></div>`;
  const base = side('/', '<h1>Home</h1>' + quote(WITHHELD_FIRST, 'Ada Stone') + quote(PUBLIC_ONE, 'Ada Stone'));
  const candidate = side('/', '<h1>Home</h1>' + quote(PUBLIC_ONE, 'Ada Stone'));
  const out = classify('/', base, candidate);
  assert.deepEqual(out.unexpected, []);
  assert.deepEqual(out.expected, [{ kind: 'withheld-text', id: 'clip:s3' }]);
  assert.deepEqual(kinds(out.follows), ['accompanying-line', 'accompanying-line', 'accompanying-line']);

  // Where nothing withheld was shown, a mark that goes missing is still a surprise.
  const alone = classify('/about', side('/about', '<h1>About</h1><span>“</span>'), side('/about', '<h1>About</h1>'));
  assert.deepEqual(kinds(alone.unexpected), ['text-removed']);
});

test('a clip and the quote taken from it, shown apart, each bring their own lines', () => {
  // As on a topic page: the headshot sits inside the leader's link, then the name links again.
  const who =
    '<a href="/leaders/ada-stone"><img src="/headshots/ada-stone.jpg" alt="Ada Stone"></a><a href="/leaders/ada-stone">Ada Stone</a><span>Fractional Chief Marketing Officer</span>';
  const clipEntry = (id, words) => `<section>${who}<img src="${thumb(id)}" alt="Ada Stone speaking"><p>“${words}”</p></section>`;
  const quoteEntry = words => `<section>${who}<blockquote>“${words}”</blockquote></section>`;
  const path = '/topics/trust';
  const kept = clipEntry(V1, PUBLIC_ONE);
  const base = side(path, '<h1>Trust</h1>' + kept + clipEntry(VW, WITHHELD_SECOND) + quoteEntry(WITHHELD_FIRST));
  const candidate = side(path, '<h1>Trust</h1>' + kept);
  const out = classify(path, base, candidate);
  assert.deepEqual(out.unexpected, []);
  assert.deepEqual(kinds(out.expected), ['withheld-text', 'withheld-text', 'withheld-thumbnail', 'withheld-video']);
  // Four lines beside the clip and three beside its quote: seven for one withheld item.
  assert.equal(out.follows.filter(item => item.kind === 'accompanying-line').length, 7);
  // Each of the two showings also had the leader's link twice and the headshot once. The page
  // still has all three, beside the clip that stayed, so they are places and not removals.
  assert.deepEqual(
    out.follows.filter(item => item.kind === 'accompanying-place').map(item => item.entry).sort(),
    [
      '[img] /headshots/ada-stone.jpg in /leaders/ada-stone',
      '[img] /headshots/ada-stone.jpg in /leaders/ada-stone',
      '[link] /leaders/ada-stone',
      '[link] /leaders/ada-stone',
      '[link] /leaders/ada-stone',
      '[link] /leaders/ada-stone',
    ],
  );

  // One showing still explains six lines and no more.
  const crowd = '<p>Ada Stone</p>'.repeat(7);
  const over = classify(path, side(path, '<h1>Trust</h1>' + kept + clipEntry(VW, WITHHELD_SECOND) + crowd), side(path, '<h1>Trust</h1>' + kept));
  assert.equal(over.follows.filter(item => item.kind === 'accompanying-line').length, 6);
  assert.deepEqual(kinds(over.unexpected), ['text-removed', 'text-removed', 'text-removed', 'text-removed', 'text-removed']);
});

test('a withheld clip cut from a shared recording: its thumbnail and link follow', () => {
  const item = (time, words) =>
    `<article><a href="/leaders/ben-reed"><img src="${thumb(V4, time)}" alt="Ben Reed speaking"></a><p>“${words}”</p></article>`;
  const other = `<article><a href="/leaders/ada-stone"><img src="${thumb(V1)}" alt="Ada Stone speaking"></a><p>“${PUBLIC_ONE}”</p></article>`;
  const path = '/topics/trust';
  const base = side(path, '<h1>Trust</h1>' + other + item(95, WITHHELD_SHARED));
  const candidate = side(path, '<h1>Trust</h1>' + other);
  const out = classify(path, base, candidate);
  assert.deepEqual(out.unexpected, []);
  assert.deepEqual(out.expected, [{ kind: 'withheld-text', id: 'clip:s5' }]);
  assert.deepEqual(kinds(out.follows), ['accompanying-line', 'accompanying-link', 'accompanying-thumbnail', 'accompanying-video']);
});

test('whatever the rules cannot explain is a surprise', () => {
  const base = side('/about', '<h1>About</h1><p>One day.</p><a href="/connect">Connect</a>');
  const candidate = side('/about', '<h1>About</h1><p>Two days.</p><a href="/2026">Class of 2026</a><img src="/new.png" alt="New">');
  const out = classify('/about', base, candidate);
  assert.deepEqual(kinds(out.unexpected), ['image-added', 'link-added', 'link-removed', 'text-added', 'text-added', 'text-added', 'text-removed', 'text-removed']);
  assert.deepEqual([out.expected, out.follows], [[], []]);
});

test('sitemap: only pages meant to be new may appear, none may leave', () => {
  const added = classifySitemap({ basePaths: ['/', '/about'], candidatePaths: ['/', '/2025', '/2026', '/about'], expect });
  assert.deepEqual(added.expected, [{ kind: 'sitemap-entry', entry: '/2025' }]);
  assert.deepEqual(added.unexpected, [{ kind: 'sitemap-entry-added', entry: '/2026' }]);
  const removed = classifySitemap({ basePaths: ['/', '/about'], candidatePaths: ['/'], expect });
  assert.deepEqual(removed.unexpected, [{ kind: 'sitemap-entry-removed', entry: '/about' }]);
});

test('tally counts each bin and the withheld items still present', () => {
  const clean = side(ADA, adaHead);
  const leak = classify(ADA, clean, side(ADA, adaHead + `<p>${WITHHELD_SECOND}</p><p>Something new entirely.</p>`));
  const year = side('/2025', '<h1>2025</h1>');
  const fine = classify('/2025', { status: 404, facts: null }, year, { corpus: buildCorpus([year.facts]) });
  assert.deepEqual(tally([leak, fine]), { pages: 2, noise: 0, expected: 1, follows: 0, unexpected: leak.unexpected.length, stillPresent: 1 });
  assert.ok(leak.unexpected.length >= 2);
  assert.deepEqual(pageStates([leak, fine]), { compared: 1, 'candidate-only': 1 });
});

test('a not-found body served with a 200 is recognised', () => {
  assert.equal(isNotFoundBody('<html><head><meta name="robots" content="noindex"/></head><body><template data-dgst="NEXT_NOT_FOUND"></template></body></html>'), true);
  assert.equal(isNotFoundBody('<html><head></head><body><template data-dgst="NEXT_NOT_FOUND"></template></body></html>'), false);
  assert.equal(isNotFoundBody('<html><head><meta name="robots" content="noindex"/></head><body>Private page</body></html>'), false);
});

// ---------------------------------------------------------------------------
// Cases from the second review. Before the rules were tightened each of these passed unnoticed.

const R = (() => {
  const leaders = [
    { id: 'L-A', slug: 'alex-a', name: 'Alex Avery', role: 'Fractional CFO', company: 'Avery Co' },
    { id: 'L-B', slug: 'bo-b', name: 'Bo Baker', role: 'Fractional CMO', company: 'Baker Co' },
    { id: 'L-C', slug: 'cy-c', name: 'Cy Carter', role: 'Fractional COO', company: 'Carter Co' },
  ];
  const WITHHELD = 'I learned early that clients talk to each other, and that is why trust, for me, is the whole job. Nobody tells you that on day one.';
  const PUBLIC = 'The first ninety days are about listening before you change a single thing in the business. That is the part people skip.';
  const VIDEO_W = 'WITHHELDplaybackid0000000001';
  const VIDEO_P = 'PUBLICplaybackid000000000001';
  const withheldRow = { id: 'S-W', leader_id: 'L-A', text: WITHHELD, mux_playback_id: VIDEO_W, duration_ms: 60000, usage_rights: 'withheld' };
  const publicRow = { id: 'S-P', leader_id: 'L-B', text: PUBLIC, mux_playback_id: VIDEO_P, duration_ms: 60000, usage_rights: 'approved' };
  return { leaders, WITHHELD, PUBLIC, VIDEO_W, VIDEO_P, withheldRow, publicRow, truth: buildTruth({ leaders, segments: [withheldRow, publicRow], quotes: [] }) };
})();
const review = (path, base, candidate, more = {}) => classifyPage({ path, base, candidate, truth: R.truth, expect, ...more });
const pairs = (list, ...fields) => list.map(item => fields.map(field => item[field]));
const ALEX = '/leaders/alex-a';
const WITHHELD_LINE = 'I learned early that clients talk to each other, and that is why trust, for me, is the whole job.';
const flight = text => `<script>self.__next_f.push([1,"5:[\\"$\\",\\"blockquote\\",null,{\\"children\\":\\"${text}\\"}]\\n"])</script>`;

test('review D1: a head tag that changes after a question mark is a change, not noise', () => {
  const path = '/topics/trust';
  const head = (title, description, og) =>
    `<title>${title}</title><meta name="description" content="${description}"><meta property="og:description" content="${og}">`;
  const base = side(path, '<h1>Trust</h1>', head('Why go fractional? Seventeen leaders answer', 'What does trust look like? Seventeen leaders weigh in.', 'What does trust look like? Seventeen leaders weigh in.'));
  const candidate = side(path, '<h1>Trust</h1>', head('Why go fractional? Anything at all', 'What does trust look like? Zero leaders.', 'What does trust look like? A different sentence.'));
  const out = review(path, base, candidate);
  assert.deepEqual(out.noise, []);
  assert.deepEqual(pairs(out.unexpected, 'kind', 'key'), [['meta-changed', 'title'], ['meta-changed', 'description'], ['meta-changed', 'ogDescription']]);
});

test('review D1b: a changed query in the canonical link or the share image is a change', () => {
  const path = '/leaders/bo-b';
  const head = (canonical, image) => `<link rel="canonical" href="${canonical}"><meta property="og:image" content="${image}">`;
  const base = side(path, '<h1>Bo Baker</h1>', head('https://site.test/leaders/bo-b', `https://image.mux.com/${R.VIDEO_P}/thumbnail.jpg?time=3`));
  const candidate = side(path, '<h1>Bo Baker</h1>', head('https://site.test/leaders/bo-b?ref=someone-else', `https://image.mux.com/${R.VIDEO_P}/thumbnail.jpg?time=999&amp;width=1`));
  const out = review(path, base, candidate);
  assert.deepEqual(out.noise, []);
  assert.deepEqual(pairs(out.unexpected, 'kind', 'key'), [['meta-changed', 'canonical'], ['meta-changed', 'ogImage']]);

  // Only the name and token a build gives its own share image are set aside, in the two tags that hold it.
  const image = address => `<meta property="og:image" content="${address}"><meta name="twitter:image" content="${address}">`;
  const built = (address, other) => review(path, side(path, '<h1>Bo Baker</h1>', image(address)), side(path, '<h1>Bo Baker</h1>', image(other)));
  assert.deepEqual(built('/leaders/bo-b/opengraph-image-abc123?9f1c', '/leaders/bo-b/opengraph-image-def456?77aa').noise, [
    { kind: 'build-hash', key: 'ogImage' },
    { kind: 'build-hash', key: 'twitterImage' },
  ]);
  assert.deepEqual(kinds(built('/leaders/bo-b/opengraph-image-abc123?9f1c', '/leaders/alex-a/opengraph-image-abc123?9f1c').unexpected), ['meta-changed', 'meta-changed']);
  assert.deepEqual(kinds(built('/leaders/bo-b/opengraph-image-abc123?9f1c', '/leaders/bo-b/opengraph-image-abc123?size=small').unexpected), ['meta-changed', 'meta-changed']);
  assert.deepEqual(kinds(built('/share/photo-abc123.png?v=1', '/share/photo-abc123.png?v=2').unexpected), ['meta-changed', 'meta-changed']);
});

test('review D2: withheld words in the head alone are found, with or without page data', () => {
  const head = `<meta name="description" content="${R.WITHHELD}"><meta property="og:description" content="${R.WITHHELD}"><meta name="twitter:description" content="${R.WITHHELD}">`;
  const page = side(ALEX, '<h1>Alex Avery</h1>', head);
  const out = review(ALEX, page, page);
  assert.deepEqual(out.unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'page metadata' }]);
  const data = side(ALEX, '<h1>Alex Avery</h1>' + flight(R.WITHHELD), head);
  assert.deepEqual(review(ALEX, data, data).unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'page data, page metadata' }]);

  // The video in the share image counts as well.
  const image = side(ALEX, '<h1>Alex Avery</h1>', `<meta property="og:image" content="https://image.mux.com/${R.VIDEO_W}/thumbnail.jpg?time=1">`);
  assert.deepEqual(review(ALEX, image, image).unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'page metadata, video' }]);
});

test('review D2: withheld words leaving the head are expected, and what replaces them is judged', () => {
  const head = description => `<title>Alex Avery</title><meta name="description" content="${description}">`;
  const base = side(ALEX, '<h1>Alex Avery</h1>', head(WITHHELD_LINE));
  const dropped = review(ALEX, base, side(ALEX, '<h1>Alex Avery</h1>', '<title>Alex Avery</title>'));
  assert.deepEqual([dropped.expected, dropped.follows, dropped.unexpected], [[{ kind: 'withheld-metadata', key: 'description', id: 'clip:S-W' }], [], []]);

  const taken = review(ALEX, base, side(ALEX, '<h1>Alex Avery</h1>', head('The first ninety days are about listening before you change a single thing in the business.')));
  assert.deepEqual([taken.expected, taken.follows, taken.unexpected], [
    [{ kind: 'withheld-metadata', key: 'description', id: 'clip:S-W' }],
    [{ kind: 'backfill-metadata', key: 'description' }],
    [],
  ]);

  const other = review(ALEX, base, side(ALEX, '<h1>Alex Avery</h1>', head('A sentence nobody approved.')));
  assert.deepEqual(other.unexpected, [{ kind: 'meta-changed', key: 'description', base: '(withheld, clip:S-W)', candidate: 'A sentence nobody approved.' }]);
  assert.ok(!JSON.stringify([dropped, taken, other]).includes('whole job'), 'the withheld words are never carried in a result');
});

test('review D3: the new page is held to the base site and its approved wording', () => {
  const nav = '<nav><a href="/">Site</a><a href="/connect">Connect</a></nav>';
  const card = (slug, name, line, photo = slug) =>
    `<a href="/leaders/${slug}"><img src="/headshots/${photo}.jpg" alt="${name}"><h3>${name}</h3><p>${line}</p></a>`;
  const alex = card('alex-a', 'Alex Avery', 'Fractional CFO, Avery Co');
  const bo = card('bo-b', 'Bo Baker', 'Fractional CMO, Baker Co');
  const home = side('/', nav + '<h2>Meet the Voices</h2>' + alex + bo);
  const corpus = buildCorpus([home.facts]);
  const copy = { text: ['One day in September 2025.', 'Meet the 2025 Voices'], meta: ['The Class of 2025 | Site'] };
  const check = (body, head = '<title>The Class of 2025 | Site</title>', more = {}) =>
    classifyPage({
      path: '/2025',
      base: { status: 404, facts: null },
      candidate: side('/2025', body, head),
      truth: R.truth,
      expect: { ...expect, newPageCopy: { '/2025': copy } },
      corpus,
      ...more,
    });

  const good = check(nav + '<h1>One day in September 2025.</h1><h2>Meet the 2025 Voices</h2>' + alex + bo);
  assert.deepEqual([good.expected, good.unexpected, good.state], [[{ kind: 'new-page' }], [], 'candidate-only']);

  const wrong = check(
    nav + '<h1>One day in September 2025.</h1><h2>Meet the 2025 Voices</h2><p>0 leaders</p><a href="/leaders/someone-never-public">A Name Nobody Approved</a><p>Any text at all.</p>',
    '<title>Another title</title>',
  );
  assert.deepEqual(pairs(wrong.unexpected, 'kind'), [['new-page-text'], ['new-page-link'], ['new-page-text'], ['new-page-text'], ['new-page-meta']]);
  assert.deepEqual(wrong.unexpected[1], { kind: 'new-page-link', link: '/leaders/someone-never-public' });

  // A name or a photo under another leader's link.
  const swappedName = check(nav + card('alex-a', 'Bo Baker', 'Fractional CFO, Avery Co', 'alex-a').replace('alt="Bo Baker"', 'alt="Alex Avery"'));
  assert.deepEqual(swappedName.unexpected, [{ kind: 'new-page-mismatch', run: 'Bo Baker', link: '/leaders/alex-a' }]);
  const swappedPhoto = check(nav + card('alex-a', 'Alex Avery', 'Fractional CFO, Avery Co', 'bo-b'));
  assert.deepEqual(swappedPhoto.unexpected, [{ kind: 'new-page-image', entry: '[img] /headshots/bo-b.jpg in /leaders/alex-a' }]);

  // Video, images that are not an <img>, and a share image from another page.
  const media = check(nav + `<video poster="/posters/new.jpg" src="https://stream.mux.com/${R.VIDEO_P}.m3u8"></video>`);
  assert.deepEqual(media.unexpected, [{ kind: 'new-page-image', entry: '/posters/new.jpg' }, { kind: 'new-page-video', id: R.VIDEO_P }]);

  // With nothing to hold it to, the page is not waved through.
  assert.deepEqual(check(nav, undefined, { corpus: null }).unexpected, [{ kind: 'new-page-unchecked' }]);
});

test('review D3b: withheld words and a withheld thumbnail on the new page are found', () => {
  const body = `<h1>2025</h1><blockquote>“${WITHHELD_LINE}”</blockquote><img src="https://image.mux.com/${R.VIDEO_W}/thumbnail.jpg?time=2">`;
  const candidate = side('/2025', body);
  const out = review('/2025', { status: 404, facts: null }, candidate, { corpus: buildCorpus([candidate.facts]) });
  assert.deepEqual(out.unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'video, visible text' }]);
});

test('review D4: a public quote that changes hands beside a withheld removal is a surprise', () => {
  const path = '/topics/trust';
  const entry = (words, name, role) => `<article><p>“${words}”</p><p>— ${name}</p><p>${role}</p></article>`;
  const base = side(path, '<h1>Trust</h1>' + entry(R.WITHHELD, 'Alex Avery', 'Fractional CFO') + entry(R.PUBLIC, 'Bo Baker', 'Fractional CMO'));
  const candidate = side(path, '<h1>Trust</h1>' + entry(R.PUBLIC, 'Cy Carter', 'Fractional COO'));
  const out = review(path, base, candidate);
  assert.deepEqual(out.expected, [{ kind: 'withheld-text', id: 'clip:S-W' }]);
  // The withheld item's own name and title leave with it.
  assert.deepEqual(pairs(out.follows, 'kind', 'run'), [['accompanying-line', '— Alex Avery'], ['accompanying-line', 'Fractional CFO']]);
  assert.deepEqual(pairs(out.unexpected, 'kind', 'run'), [
    ['text-removed', '— Bo Baker'],
    ['text-removed', 'Fractional CMO'],
    ['text-added', '— Cy Carter'],
    ['text-added', 'Fractional COO'],
  ]);
});

test('review D4b: other leaders do not lose their name, title or link beside a withheld removal', () => {
  const path = '/topics/trust';
  const voice = leader => `<a href="/leaders/${leader.slug}"><p>${leader.name}</p><p>${leader.role}</p></a>`;
  const base = side(
    path,
    `<h1>Trust</h1><article><p>“${R.WITHHELD}”</p><p>— Alex Avery</p></article><article><p>“${R.PUBLIC}”</p><p>— Bo Baker</p></article>` +
      `<section><h2>Voices in This Thread</h2>${R.leaders.map(voice).join('')}</section>`,
  );
  const candidate = side(
    path,
    `<h1>Trust</h1><article><p>“${R.PUBLIC}”</p><p>— Bo Baker</p></article><section><h2>Voices in This Thread</h2><a href="/leaders/bo-b"><p>Bo Baker</p></a></section>`,
  );
  const out = review(path, base, candidate);
  assert.deepEqual(pairs(out.follows, 'kind'), [['accompanying-line'], ['accompanying-line'], ['accompanying-line'], ['accompanying-link']]);
  assert.deepEqual(out.follows[3], { kind: 'accompanying-link', link: '/leaders/alex-a' });
  assert.deepEqual(out.unexpected, [
    { kind: 'text-removed', run: 'Fractional CMO' },
    { kind: 'text-removed', run: 'Cy Carter' },
    { kind: 'text-removed', run: 'Fractional COO' },
    { kind: 'link-removed', link: '/leaders/cy-c' },
  ]);
});

test('review D5: withheld words shown from the middle of a sentence, or lightly edited, are found', () => {
  const middle = '…and that is why trust, for me, is the whole job.';
  const edited = 'I learned early on that clients talk to each other — and that is why trust, for me, is the whole job.';
  const base = side(ALEX, '<h1>Alex Avery</h1>');
  const candidate = side(ALEX, `<h1>Alex Avery</h1><blockquote>“${middle}”</blockquote><blockquote>“${edited}”</blockquote>`, `<title>Site</title><meta name="description" content="${middle}">`);
  const out = review(ALEX, base, candidate);
  assert.deepEqual(out.unexpected, [
    { kind: 'withheld-still-present', id: 'clip:S-W', where: 'page metadata, visible text' },
    { kind: 'meta-changed', key: 'description', base: null, candidate: '(withheld, clip:S-W)' },
    { kind: 'withheld-text-added', id: 'clip:S-W' },
    { kind: 'withheld-text-added', id: 'clip:S-W' },
  ]);
  assert.ok(!JSON.stringify(out).includes('whole job'));

  // D5b: the same words on both sides, so nothing changed, and they are still reported.
  assert.deepEqual(review(ALEX, candidate, candidate).unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'page metadata, visible text' }]);

  // A line split over several elements is still the same words in a row.
  const split = side(ALEX, '<h1>Alex Avery</h1><p>and that is why <em>trust, for me,</em> is the whole job</p>');
  assert.deepEqual(review(ALEX, split, split).unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'visible text' }]);

  // Seven of the words are not enough, and neither are eight that a public clip says too.
  const seven = side(ALEX, '<h1>Alex Avery</h1><p>that is why trust, for me, is</p>');
  assert.deepEqual(review(ALEX, seven, seven).unexpected, []);
  const shared = buildTruth({
    leaders: R.leaders,
    segments: [R.withheldRow, { ...R.publicRow, text: `${R.PUBLIC} As Alex says, that is why trust, for me, is the whole job.` }],
    quotes: [],
  });
  const quoted = side('/leaders/bo-b', '<h1>Bo Baker</h1><p>that is why trust, for me, is the whole job</p>');
  assert.deepEqual(classifyPage({ path: '/leaders/bo-b', base: quoted, candidate: quoted, truth: shared, expect }).unexpected, []);
});

test('review D6: public clips in a new order are a surprise; one that takes the lead place follows', () => {
  const P2 = 'Second public clip sentence that is long enough to be matched against the database.';
  const P3 = 'Third public clip sentence that is long enough to be matched against the database too.';
  const more = buildTruth({
    leaders: R.leaders,
    segments: [
      R.withheldRow,
      R.publicRow,
      { id: 'S-P2', leader_id: 'L-A', text: P2, mux_playback_id: 'PUBLICplaybackid000000000002', duration_ms: 1000, usage_rights: 'approved' },
      { id: 'S-P3', leader_id: 'L-A', text: P3, mux_playback_id: 'PUBLICplaybackid000000000003', duration_ms: 1000, usage_rights: 'approved' },
    ],
    quotes: [],
  });
  const page = (...lines) => side(ALEX, lines.map(line => `<p>“${line}”</p>`).join(''));
  const run = (base, candidate) => classifyPage({ path: ALEX, base, candidate, truth: more, expect });

  // The withheld clip led the page; one public clip moves up to lead and the rest keep their order.
  const lead = run(page(R.WITHHELD, P2, P3, R.PUBLIC), page(P3, P2, R.PUBLIC));
  assert.deepEqual([kinds(lead.expected), kinds(lead.follows), lead.unexpected], [['withheld-text'], ['moved'], []]);

  // Three clips in another order is more than one freed place explains.
  const shuffled = run(page(R.WITHHELD, P2, P3, R.PUBLIC), page(R.PUBLIC, P3, P2));
  assert.deepEqual(kinds(shuffled.follows), ['moved']);
  assert.deepEqual(kinds(shuffled.unexpected), ['text-added', 'text-removed']);

  // D6b: with nothing withheld on the page, any new order is a surprise.
  const plain = run(page(P2, P3, R.PUBLIC), page(R.PUBLIC, P3, P2));
  assert.deepEqual([plain.follows, kinds(plain.unexpected)], [[], ['text-added', 'text-added', 'text-removed', 'text-removed']]);
});

test('review D7: links and photos swapped between two cards, or shown once less, are seen', () => {
  const card = (leader, slug, photo) => `<a href="/leaders/${slug}"><img src="/headshots/${photo}.jpg" alt="${leader.name}"><p>${leader.name}</p></a>`;
  const [alex, bo] = R.leaders;
  const path = '/leaders';
  const base = side(path, card(alex, 'alex-a', 'alex-a') + card(bo, 'bo-b', 'bo-b'));
  const swapped = review(path, base, side(path, card(alex, 'bo-b', 'bo-b') + card(bo, 'alex-a', 'alex-a')));
  // Which entries the comparison pairs up is its own business. Either the links and photos
  // show as moved, or the names do: every one of the eight entries that changed place is listed.
  assert.equal(swapped.unexpected.length, 8);
  assert.ok(swapped.unexpected.every(item => /^(?:link-place|image-place|text)-(?:added|removed)$/.test(item.kind)));
  assert.ok(swapped.unexpected.some(item => item.kind === 'link-place-removed') && swapped.unexpected.some(item => item.kind === 'image-place-added'));
  assert.deepEqual([swapped.expected, swapped.follows], [[], []]);

  // D7b: the second showing of a link and its photo goes missing; no text is involved.
  const twice = side('/topics/trust', card(alex, 'alex-a', 'alex-a') + '<section><a href="/leaders/alex-a"><img src="/headshots/alex-a.jpg" alt=""></a></section>');
  const once = side('/topics/trust', card(alex, 'alex-a', 'alex-a') + '<section></section>');
  assert.deepEqual(review('/topics/trust', twice, once).unexpected, [
    { kind: 'link-place-removed', entry: '[link] /leaders/alex-a' },
    { kind: 'image-place-removed', entry: '[img] /headshots/alex-a.jpg in /leaders/alex-a' },
  ]);

  // A photo that stays on the page but now sits under another leader's link.
  const moved = review(path, base, side(path, card(alex, 'alex-a', 'bo-b') + card(bo, 'bo-b', 'alex-a')));
  assert.ok(moved.unexpected.length >= 2 && moved.unexpected.every(item => item.kind.startsWith('image-place-')));
});

test('review D7: beside a withheld removal, only so many places of that leader may go', () => {
  const path = '/topics/trust';
  const place = '<a href="/leaders/alex-a"><img src="/headshots/alex-a.jpg" alt=""></a>';
  const other = '<a href="/leaders/bo-b"><img src="/headshots/bo-b.jpg" alt=""></a>';
  const kept = `${place}${other}<p>“${R.PUBLIC}”</p>`;
  const base = side(path, kept + `<p>“${R.WITHHELD}”</p>` + place.repeat(3) + other);
  const out = review(path, base, side(path, kept));
  // One showing explains four places: here six of Alex's leave, and two of Bo's.
  assert.equal(out.follows.filter(item => item.kind === 'accompanying-place').length, 4);
  assert.deepEqual(kinds(out.unexpected), ['image-place-removed', 'image-place-removed', 'link-place-removed', 'link-place-removed']);
  assert.ok(out.unexpected.some(item => item.entry === '[link] /leaders/bo-b'), 'another leader is never explained by this one');
});

test('review D8: a title attribute and the remaining head tags are compared', () => {
  const base = side('/about', '<h1 title="One day.">About</h1>');
  const candidate = side(
    '/about',
    '<h1 title="Something else entirely">About</h1>',
    '<title>Site</title><meta name="twitter:description" content="A different description"><meta property="og:url" content="https://elsewhere.example/">',
  );
  const out = review('/about', base, candidate);
  assert.deepEqual(pairs(out.unexpected, 'kind', 'key', 'run'), [
    ['meta-changed', 'ogUrl', undefined],
    ['meta-changed', 'twitterDescription', undefined],
    ['text-removed', undefined, '[title] One day.'],
    ['text-added', undefined, '[title] Something else entirely'],
  ]);
});

test('review D9: the drops of one kind on a page cannot add up to more than was withheld', () => {
  const topics = (...counts) => side('/topics', counts.map((count, index) => `<section><h2>Topic ${index}</h2><p>${count} Clips</p></section>`).join(''));
  const out = review('/topics', topics(30, 20, 10), topics(29, 19, 9));
  assert.deepEqual(out.follows, [{ kind: 'stat', label: 'clips', base: 30, candidate: 29 }]);
  assert.deepEqual(out.unexpected, [
    { kind: 'stat', label: 'clips', base: 20, candidate: 19, allowedDrop: 1 },
    { kind: 'stat', label: 'clips', base: 10, candidate: 9, allowedDrop: 1 },
  ]);
  // The same number shown twice is one drop.
  const twice = review('/topics', topics(30, 30), topics(29, 29));
  assert.deepEqual([twice.follows.length, twice.unexpected], [2, []]);

  // D9b: on the profile of a leader with nothing withheld, no count may drop.
  const profile = clips => side('/leaders/bo-b', `<h1>Bo Baker</h1><p>${clips} Clips</p>`);
  assert.deepEqual(review('/leaders/bo-b', profile(12), profile(11)).unexpected, [{ kind: 'stat', label: 'clips', base: 12, candidate: 11, allowedDrop: 0 }]);
});

test('review D10: a page neither side served is reported, not counted as compared', () => {
  const answer = status => ({ status, facts: null, location: null });
  for (const status of [0, 401, 403, 429, 500]) {
    const out = review('/leaders/bo-b', answer(status), answer(status));
    assert.deepEqual([out.state, out.unexpected], ['not-compared', [{ kind: 'not-compared', status }]]);
  }
  const missing = review('/2026', answer(404), answer(404));
  assert.deepEqual([missing.state, missing.unexpected], ['missing-both', []]);
  const moved = review('/old', { status: 308, facts: null, location: '/connect' }, { status: 308, facts: null, location: '/connect' });
  assert.deepEqual([moved.state, moved.unexpected], ['redirect-both', []]);
  const page = side('/about', '<h1>About</h1>');
  assert.equal(review('/about', page, page).state, 'compared');
  assert.equal(review('/about', page, answer(404)).state, 'base-only');
  assert.deepEqual(pageStates([missing, moved, review('/about', page, page)]), { 'missing-both': 1, 'redirect-both': 1, compared: 1 });
});

test('review D11: an edited lead quote from a withheld clip that stays on a profile is found', () => {
  const edited = 'Clients talk to each other. That is why trust, for me, is the whole job.';
  const head = `<title>Alex Avery</title><meta name="description" content="${edited}"><meta property="og:description" content="${edited}">`;
  const base = side(ALEX, `<h1>Alex Avery</h1><blockquote>“${edited}”</blockquote>` + flight(edited), head);
  const candidate = side(ALEX, `<h1>Alex Avery</h1><blockquote>“${edited}”</blockquote><button aria-label="Copy profile link">Copy profile link</button>` + flight(edited), head);
  const out = review(ALEX, base, candidate);
  assert.deepEqual(out.unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'page data, page metadata, visible text' }]);
  assert.deepEqual(kinds(out.expected), ['copy-link', 'copy-link']);

  // D11b: word for word from the start of the sentence, in the head and the text.
  const verbatim = side(ALEX, `<h1>Alex Avery</h1><blockquote>“${WITHHELD_LINE}”</blockquote>`, `<title>Alex Avery</title><meta name="description" content="${WITHHELD_LINE}">`);
  assert.deepEqual(review(ALEX, verbatim, verbatim).unexpected, [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'page metadata, visible text' }]);
});

test('review: with no withheld row to look for the comparison says so, and saved rows restore it', () => {
  const page = side(
    ALEX,
    `<h1>Alex Avery</h1><blockquote>“${WITHHELD_LINE}”</blockquote><video src="https://stream.mux.com/${R.VIDEO_W}.m3u8"></video>`,
    `<title>Alex Avery</title><meta name="description" content="${WITHHELD_LINE}">`,
  );
  const stillPresent = truthNow => tally([classifyPage({ path: ALEX, base: page, candidate: page, truth: truthNow, expect })]).stillPresent;
  assert.equal(stillPresent(R.truth), 1);
  assert.equal(truthProblem(R.truth), null);

  // The withheld row has been made private: the public key no longer reads it.
  const live = { leaders: R.leaders, segments: [R.publicRow], quotes: [] };
  const blind = buildTruth(live);
  assert.equal(stillPresent(blind), 0, 'the rules alone cannot know');
  assert.match(truthProblem(blind), /no withheld clip/);
  assert.equal(truthProblem(blind, { expectNoWithheld: true }), null);

  // Rows kept from a run made while they were readable.
  const quote = { id: 'Q-W', leader_id: 'L-A', segment_id: 'S-W', quote_text: 'Trust is the whole job.' };
  const kept = rowsToSave({ leaders: R.leaders, segments: [R.withheldRow, R.publicRow], quotes: [quote, { id: 'Q-P', leader_id: 'L-B', segment_id: 'S-P', quote_text: 'Listen first.' }] });
  assert.deepEqual([kept.leaders.map(row => row.id), kept.segments.map(row => row.id), kept.quotes.map(row => row.id)], [['L-A'], ['S-W'], ['Q-W']]);
  const restored = buildTruth(mergeSavedRows(live, kept));
  assert.equal(truthProblem(restored), null);
  assert.equal(stillPresent(restored), 1);
  assert.deepEqual(restored.hiddenQuotes.map(row => row.id), ['Q-W']);

  // A row the key reads today wins over the kept copy, for example once its mark is cleared.
  const cleared = mergeSavedRows({ leaders: R.leaders, segments: [{ ...R.withheldRow, usage_rights: 'approved' }, R.publicRow], quotes: [] }, kept);
  assert.equal(buildTruth(cleared).withheld.length, 0);
});

test('truth: whose line a name or title is, what each item has to look for', () => {
  assert.deepEqual([...R.truth.attributions.get('alexavery')], ['alex-a']);
  assert.deepEqual([...R.truth.attributions.get('fractionalcmo,bakerco')], ['bo-b']);
  assert.equal(R.truth.leaderOf.get('clip:S-W'), 'alex-a');
  assert.ok(R.truth.withheldRuns.size > 0);
  assert.deepEqual(R.truth.unsearchable, []);
  const sameTitle = buildTruth({ leaders: [...R.leaders, { id: 'L-D', slug: 'di-d', name: 'Di Dale', role: 'Fractional CFO', company: '' }], segments: [], quotes: [] });
  assert.deepEqual([...sameTitle.attributions.get('fractionalcfo')].sort(), ['alex-a', 'di-d']);
  assert.ok(!sameTitle.attributions.has(''), 'an empty name or company is nobody\'s line');

  // Too short to look for, with no video of its own.
  const short = buildTruth({
    leaders: R.leaders,
    segments: [R.publicRow, { id: 'S-S', leader_id: 'L-A', text: 'Trust matters.', mux_playback_id: R.VIDEO_P, duration_ms: 1000, usage_rights: 'withheld' }],
    quotes: [],
  });
  assert.deepEqual(short.unsearchable, ['clip:S-S']);
});

test('a share page asked for on purpose: the new site must not serve it', () => {
  const answer = status => ({ status, facts: null, location: null });
  const path = '/vault/alex-a/clip/S-W';
  const fixed = classifySharePage({ path, id: 'clip:S-W', base: answer(200), candidate: answer(404) });
  assert.deepEqual([fixed.expected, fixed.unexpected, fixed.state], [[{ kind: 'withheld-share-page', id: 'clip:S-W' }], [], 'compared']);
  const served = classifySharePage({ path, id: 'clip:S-W', base: answer(200), candidate: answer(200) });
  assert.deepEqual([served.expected, served.unexpected], [[], [{ kind: 'withheld-still-present', id: 'clip:S-W', where: 'share page' }]]);
  assert.equal(tally([served]).stillPresent, 1);
  const never = classifySharePage({ path, id: 'clip:S-W', base: answer(404), candidate: answer(404) });
  assert.deepEqual([never.expected, never.unexpected, never.state], [[], [], 'missing-both']);
  const broken = classifySharePage({ path, id: 'clip:S-W', base: answer(200), candidate: answer(500) });
  assert.deepEqual([broken.expected, broken.unexpected, broken.state], [[], [{ kind: 'share-page-status', id: 'clip:S-W', candidateStatus: 500 }], 'not-compared']);
  const blocked = classifySharePage({ path, id: 'clip:S-W', base: answer(403), candidate: answer(404) });
  assert.deepEqual([blocked.unexpected, blocked.state], [[{ kind: 'share-page-status', id: 'clip:S-W', baseStatus: 403 }], 'not-compared']);

  // A public clip under another leader's name.
  const other = '/vault/bo-b/clip/S-P2';
  const closed = classifySharePage({ path: other, id: 'clip:S-P2', why: 'wrong-leader', base: answer(200), candidate: answer(404) });
  assert.deepEqual([closed.expected, closed.unexpected], [[{ kind: 'share-page-wrong-leader', id: 'clip:S-P2' }], []]);
  const open = classifySharePage({ path: other, id: 'clip:S-P2', why: 'wrong-leader', base: answer(200), candidate: answer(200) });
  assert.deepEqual(open.unexpected, [{ kind: 'share-page-wrong-leader-served', id: 'clip:S-P2' }]);
});

test('a quote unlinked from a withheld clip is public text, even where it repeats that clip', () => {
  // The clip stays withheld and its quote is kept. Once the quote has no clip, the site shows it
  // as a stand-alone quote, so finding its words on a page is not a leak. While the quote is
  // still linked to the withheld clip, the same page is reported.
  const CLIP = 'My pitch in one breath? I help owners run the place. What sets my firm apart is that, besides the coaching, clients send their fee to a food bank instead of to me. The client gets the credit for it.';
  const KEPT = 'What sets my firm apart: clients send their fee to a food bank instead of to me.';
  const truthFor = segmentId => buildTruth({
    leaders: [{ id: 'l9', slug: 'cal-moss', name: 'Cal Moss', role: 'Fractional COO', company: 'Moss Ops' }],
    segments: [{ id: 's9', leader_id: 'l9', usage_rights: 'withheld', mux_playback_id: 'withheldvideo00000009Z', duration_ms: 75000, text: CLIP }],
    quotes: [{ id: 'q9', leader_id: 'l9', segment_id: segmentId, quote_text: KEPT }],
  });
  const path = '/leaders/cal-moss';
  const data = `<script>self.__next_f.push([1,"{\\"quote_text\\":\\"${KEPT}\\"}"])</script>`;
  const page = side(path, `<h1>Cal Moss</h1><blockquote><p>“${KEPT}”</p><cite>Cal Moss</cite></blockquote>${data}`);

  const unlinked = classifyPage({ path, base: page, candidate: page, truth: truthFor(null), expect });
  assert.deepEqual(unlinked.unexpected, []);

  const linked = classifyPage({ path, base: page, candidate: page, truth: truthFor('s9'), expect });
  const flagged = linked.unexpected.filter(item => item.kind === 'withheld-still-present').map(item => item.id).sort();
  assert.deepEqual(flagged, ['clip:s9', 'quote:q9']);
});
