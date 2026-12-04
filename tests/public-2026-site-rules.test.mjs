// Unit tests for the page-difference rules. Synthetic people and words only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPage } from '../scripts/public-2026/lib/site-diff.mjs';
import { buildTruth, classifyPage, classifySitemap, isNotFoundBody, tally } from '../scripts/public-2026/lib/site-rules.mjs';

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
  const who = '<img src="/headshots/ada-stone.jpg" alt="Ada Stone"><a href="/leaders/ada-stone">Ada Stone</a><span>Fractional Chief Marketing Officer</span>';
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
  const fine = classify('/2025', { status: 404, facts: null }, side('/2025', '<h1>2025</h1>'));
  assert.deepEqual(tally([leak, fine]), { pages: 2, noise: 0, expected: 1, follows: 0, unexpected: leak.unexpected.length, stillPresent: 1 });
  assert.ok(leak.unexpected.length >= 2);
});

test('a not-found body served with a 200 is recognised', () => {
  assert.equal(isNotFoundBody('<html><head><meta name="robots" content="noindex"/></head><body><template data-dgst="NEXT_NOT_FOUND"></template></body></html>'), true);
  assert.equal(isNotFoundBody('<html><head></head><body><template data-dgst="NEXT_NOT_FOUND"></template></body></html>'), false);
  assert.equal(isNotFoundBody('<html><head><meta name="robots" content="noindex"/></head><body>Private page</body></html>'), false);
});
