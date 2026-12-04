import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffPages, extractPage, findNeedles, isEmptyDiff, parseSitemap } from '../scripts/public-2026/lib/site-diff.mjs';

const PAGE = 'https://prod.test/leaders/amy';
const extract = (html, options) => extractPage(html, PAGE, options);
const body = (inner) => `<!doctype html><html><head><title>t</title></head><body>${inner}</body></html>`;
const paragraphs = (...texts) => body(texts.map((text) => `<p>${text}</p>`).join(''));
const diffOf = (baseTexts, candidateTexts) => diffPages(extract(paragraphs(...baseTexts)), extract(paragraphs(...candidateTexts)));

// A JSON unicode escape as it appears in page source, built here so this file holds no literal escape.
const uEscape = (hex) => `${String.fromCharCode(92)}u${hex}`;
const REPLACEMENT = String.fromCodePoint(0xfffd);
const EMOJI = String.fromCodePoint(0x1f600);

const ID_A = 'AAAAAAAAAAAAAAAAAAAA1';
const ID_B = 'BBBBBBBBBBBBBBBBBBBB2';
const ID_C = 'CCCCCCCCCCCCCCCCCCCC3';
const ID_D = 'DDDDDDDDDDDDDDDDDDDD4';
const ID_E = 'EEEEEEEEEEEEEEEEEEEE5';
const ID_F = 'FFFFFFFFFFFFFFFFFFFF6';
const ID_G = 'GGGGGGGGGGGGGGGGGGGG7';

// ---------------------------------------------------------------------------
// parseSitemap

test('parseSitemap returns unique sorted paths from absolute locs', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url><loc>https://prod.test/leaders/zed</loc><lastmod>2026-09-01</lastmod></url>
  <url>
    <loc>
      https://prod.test/
    </loc>
  </url>
  <url><loc>https://prod.test/topics?tag=a&amp;page=2#frag</loc></url>
  <url><loc>https://prod.test/leaders/amy</loc></url>
  <url><loc>https://prod.test/leaders/amy</loc></url>
  <url><loc><![CDATA[https://prod.test/about]]></loc></url>
  <url><loc>https://prod.test/leaders/kim</loc><image:image><image:loc>https://img.test/a.jpg</image:loc></image:image></url>
</urlset>`;
  assert.deepEqual(parseSitemap(xml), ['/', '/about', '/leaders/amy', '/leaders/kim', '/leaders/zed', '/topics?tag=a&page=2']);
});

test('parseSitemap returns nothing for input without locs', () => {
  assert.deepEqual(parseSitemap(''), []);
  assert.deepEqual(parseSitemap('<urlset></urlset>'), []);
});

// ---------------------------------------------------------------------------
// Visible text

test('script, style, noscript, template, head and comments leave no text', () => {
  const facts = extract(`<!doctype html><html><head><title>Head title</title><style>.a{color:red}</style>
<script>var head = "head script";</script></head>
<body><!-- a comment --><p>Visible</p><script>window.x = "body script";</script><style>p{margin:0}</style>
<noscript><p>No script text</p></noscript>
<template><p>Template text</p><template><p>Nested template</p></template><p>After nested</p></template>
<p>Last</p></body></html>`);
  assert.deepEqual(facts.text, ['Visible', 'Last']);
});

test('entities are decoded, whitespace is collapsed and empty runs are dropped', () => {
  const facts = extract(body(`<p>  Tom &amp; Jerry&#39;s &#x201C;show&#X201D;
      &lt;b&gt; caf&eacute; &mdash; fin&nbsp;&nbsp;end &bogus; </p><p>   </p><p></p><div>&nbsp;</div>`));
  assert.deepEqual(facts.text, ["Tom & Jerry's “show” <b> café — fin end &bogus;"]);
});

test('numeric references outside the valid range become the replacement character', () => {
  const facts = extract(body('<p>&#0;|&#xD800;|&#1114112;|&#x1F600;|&#128512;</p>'));
  assert.deepEqual(facts.text, [`${REPLACEMENT}|${REPLACEMENT}|${REPLACEMENT}|${EMOJI}|${EMOJI}`]);
});

test('head content leaves no text even when the markup is malformed', () => {
  const facts = extract('<html><head><title>T</title><base target="_blank">stray head text<meta name="x" content="y"></head><body><p>Body</p></body></html>');
  assert.deepEqual(facts.text, ['Body']);
});

test('each text node is its own run', () => {
  const facts = extract(body('<p>Hello <b>big</b> world</p><ul><li>One</li><li>Two<br>Three</li></ul>'));
  assert.deepEqual(facts.text, ['Hello', 'big', 'world', 'One', 'Two', 'Three']);
});

test('text separated only by comments is one run', () => {
  const facts = extract(body('<p>Hello <!-- -->Amy<!-- -->!</p><p>a<!-- x -->b<b>c</b></p>'));
  assert.deepEqual(facts.text, ['Hello Amy!', 'ab', 'c']);
});

test('alt and aria-label values become prefixed runs in document order', () => {
  const facts = extract(body(`<p>Before</p><img alt="  A   portrait of Tom &amp; Jerry " src="/a.jpg">
<button aria-label='Close menu'>×</button><img alt=""><a aria-label="Go home" href="/">Home</a>`));
  assert.deepEqual(facts.text, [
    'Before',
    '[alt] A portrait of Tom & Jerry',
    '[aria-label] Close menu',
    '×',
    '[aria-label] Go home',
    'Home',
  ]);
});

test('attributes may be single quoted, double quoted, unquoted or split across lines', () => {
  const facts = extract(body(`<a
      href='/single'
      class=x
    >one</a><A HREF=/unquoted/path?x=1&amp;y=2>two</A><a href="/dq" data-x='a>b' title=">">three</a><a href=/trailing/>four</a>`));
  assert.deepEqual(facts.links, ['/dq', '/single', '/trailing/', '/unquoted/path?x=1&y=2']);
  assert.deepEqual(facts.text, ['one', 'two', 'three', 'four']);
});

test('raw text elements, stray angle brackets and unterminated markup do not break extraction', () => {
  const facts = extract(`<body><p>1 < 2 and 3 > 2</p><script>document.write("<p>from script</p>"); // </b>
</script><textarea><b>not markup</b> &amp; text</textarea><p>after</p><!-- never closed <p>hidden</p>`);
  assert.deepEqual(facts.text, ['1 < 2 and 3 > 2', '<b>not markup</b> & text', 'after']);
});

test('extractPage rejects an unusable page address or site origin', () => {
  assert.throws(() => extractPage('<p>x</p>', 'not a url'), TypeError);
  assert.throws(() => extractPage('<p>x</p>', PAGE, { siteOrigins: ['preview.test'] }), TypeError);
});

// ---------------------------------------------------------------------------
// Links and images

test('links on this site and on listed site origins become relative; other origins stay absolute', () => {
  const html = body(`<a href="/a?x=1#top">a</a><a href="https://prod.test/b">b</a><a href="https://preview.test/c">c</a>
<a href="https://other.test/d">d</a><a href="mailto:hi@example.test">m</a><a href="rel/e">e</a><a href="#frag">f</a><a>no href</a>
<a href="/a?x=1#top">duplicate</a>`);
  assert.deepEqual(extract(html, { siteOrigins: ['https://preview.test'] }).links, [
    '/a?x=1#top',
    '/b',
    '/c',
    '/leaders/amy#frag',
    '/leaders/rel/e',
    'https://other.test/d',
    'mailto:hi@example.test',
  ]);
  assert.ok(extract(html).links.includes('https://preview.test/c'));
});

test('_next/static addresses are ignored and the dpl parameter is removed', () => {
  const facts = extract(body(`<a href="/_next/static/chunks/app.abc123.js">x</a>
<a href="/files/report.pdf?dpl=dpl_AAA">y</a><a href="/files/report.pdf?dpl=dpl_BBB&amp;v=2">z</a>
<a href="/search?q=a%20b&amp;dpl=dpl_CCC&amp;page=2">s</a><a href="https://cdn.test/x.png?dpl=1#h">cdn</a>
<img src="/_next/static/media/logo.1a2b3c.png"><img src="https://prod.test/_next/static/media/other.9f.png">`));
  assert.deepEqual(facts.links, ['/files/report.pdf', '/files/report.pdf?v=2', '/search?q=a%20b&page=2', 'https://cdn.test/x.png#h']);
  assert.deepEqual(facts.images, []);
});

test('_next/image addresses are reduced to the decoded underlying address', () => {
  const facts = extract(body(`<img src="/_next/image?url=%2Fimages%2Famy.jpg&amp;w=640&amp;q=75"
 srcSet="/_next/image?url=%2Fimages%2Famy.jpg&amp;w=384&amp;q=75 1x, /_next/image?url=%2Fimages%2Famy.jpg&amp;w=750&amp;q=75 2x">
<img src="/_next/image?url=https%3A%2F%2Fimage.mux.com%2FABCDEFGHIJKLMNOPQRST%2Fthumbnail.jpg%3Ftime%3D3&amp;w=640&amp;q=75">
<img src="/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Flogo.1a2b3c.png&amp;w=256&amp;q=75">
<img src="https://prod.test/_next/image?url=https%3A%2F%2Fprod.test%2Fimages%2Fb.jpg&amp;w=256&amp;q=75&amp;dpl=dpl_x">
<img src="https://preview.test/_next/image?url=%2Fimages%2Fc.jpg&amp;w=256&amp;q=75">`), { siteOrigins: ['https://preview.test'] });
  assert.deepEqual(facts.images, [
    '/images/amy.jpg',
    '/images/b.jpg',
    '/images/c.jpg',
    'https://image.mux.com/ABCDEFGHIJKLMNOPQRST/thumbnail.jpg?time=3',
  ]);
});

test('every srcset candidate of img and source is found, including data: addresses with commas', () => {
  const facts = extract(body(`<picture>
<source srcset="/a-small.webp 480w, /a-large.webp 1200w" media="(min-width: 600px)" type="image/webp">
<img src="/a.jpg" srcset="/a.jpg 1x, /a@2x.jpg 2x,/a@3x.jpg 3x"></picture>
<video><source src="/video.mp4" type="video/mp4"></video>
<img srcSet="data:image/gif;base64,R0lGODlhAQABAAAAACw= 1x, /d.png 2x">`));
  assert.deepEqual(facts.images, [
    '/a-large.webp',
    '/a-small.webp',
    '/a.jpg',
    '/a@2x.jpg',
    '/a@3x.jpg',
    '/d.png',
    '/video.mp4',
    'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  ]);
});

test('poster attributes and url() values in inline styles are images', () => {
  const facts = extract(body(`<video poster="/poster.jpg" src="/clip.mp4"></video>
<div style="background-image:url(&quot;/bg/one.png&quot;);color:red"></div>
<div style="background:url('/bg/two.png') no-repeat, url(/bg/three.png)"></div>
<div style='background-image: URL( "/bg/four.png" )'></div>`));
  assert.deepEqual(facts.images, ['/bg/four.png', '/bg/one.png', '/bg/three.png', '/bg/two.png', '/poster.jpg']);
});

// ---------------------------------------------------------------------------
// The same page served from two addresses

const renderAmy = ({ self, hash, dpl }) => `<!doctype html><html lang="en"><head><title>Amy Connor | Cincy Voices</title>
<meta name="description" content="Amy&#x27;s story"><link rel="canonical" href="https://prod.test/leaders/amy">
<meta property="og:image" content="https://prod.test/og/amy.png">
<link rel="stylesheet" href="/_next/static/css/${hash}.css" data-precedence="next">
<script src="/_next/static/chunks/main-${hash}.js" async=""></script>
<script type="application/ld+json">{"@type":"Person","url":"https://prod.test/leaders/amy","name":"Amy Connor"}</script></head>
<body><main><h1>Amy Connor</h1><p>Director of Things</p>
<a href="${self}/leaders">All leaders</a><a href="/_next/static/media/icon.${hash}.svg">icon</a><a href="/topics?dpl=${dpl}">Topics</a>
<img alt="Amy" src="/_next/image?url=%2Fimages%2Famy.jpg&amp;w=640&amp;q=75&amp;dpl=${dpl}"
 srcSet="/_next/image?url=%2Fimages%2Famy.jpg&amp;w=384&amp;q=75 1x, /_next/image?url=%2Fimages%2Famy.jpg&amp;w=750&amp;q=75 2x">
<script>self.__next_f.push([1,"0:[\\"$\\",\\"build-${hash}\\",null]\\n"])</script></main></body></html>`;

test('the same page from two origins, with different build hashes and dpl, gives an empty diff', () => {
  const prod = extractPage(renderAmy({ self: 'https://prod.test', hash: 'aaa111', dpl: 'dpl_A' }), 'https://prod.test/leaders/amy', {
    siteOrigins: ['https://preview.test'],
  });
  const preview = extractPage(renderAmy({ self: 'https://preview.test', hash: 'bbb222', dpl: 'dpl_B' }), 'https://preview.test/leaders/amy', {
    siteOrigins: ['https://prod.test'],
  });
  assert.notEqual(prod.payloadText, preview.payloadText);
  assert.deepEqual(prod.links, ['/leaders', '/topics']);
  assert.deepEqual(prod.images, ['/images/amy.jpg']);
  assert.equal(prod.meta.canonical, '/leaders/amy');
  assert.deepEqual(diffPages(prod, preview), diffPages(prod, prod));
  assert.ok(isEmptyDiff(diffPages(prod, preview)));
});

test('without the other origin in siteOrigins the same pages differ in canonical, og:image and JSON-LD', () => {
  const prod = extractPage(renderAmy({ self: 'https://prod.test', hash: 'aaa111', dpl: 'dpl_A' }), 'https://prod.test/leaders/amy');
  const preview = extractPage(renderAmy({ self: 'https://preview.test', hash: 'bbb222', dpl: 'dpl_B' }), 'https://preview.test/leaders/amy');
  const diff = diffPages(prod, preview);
  assert.deepEqual(diff.metaChanged.map((change) => change.key), ['canonical', 'ogImage']);
  assert.equal(diff.jsonLdRemoved.length, 1);
  assert.equal(diff.jsonLdAdded.length, 1);
  assert.deepEqual(diff.linksRemoved, []);
});

// ---------------------------------------------------------------------------
// Flight payload and needles

test('flight payload strings are decoded as JSON string literals and joined', () => {
  const facts = extract(String.raw`<body><p>x</p>
<script>(self.__next_f=self.__next_f||[]).push([0])</script>
<script>self.__next_f.push([1,"a \"quoted\" word\nline two caf${uEscape('00e9')} ${uEscape('003c')}b${uEscape('003e')} ${uEscape('d83d')}${uEscape('de00')} back\\slash"])</script>
<script>self.__next_f.push([1,"|second chunk"])</script>
<script>window.other.push([1,"not flight"])</script></body>`);
  assert.equal(facts.payloadText, `a "quoted" word\nline two café <b> ${EMOJI} back\\slash|second chunk`);
  assert.deepEqual(facts.text, ['x']);
});

const needleFixture = () =>
  extract(String.raw`<body><p>Visible   words &amp; more</p>
<script>self.__next_f.push([1,"9:[\"$\",\"$L1\",null,{\"quote\":\"Only in the payload, never rendered\",\"note\":\"She said \\\"hello\\\"\",\"playbackId\":\"ABCDEFGHIJKLMNOPQRSTU\"}]\n"])</script></body>`);

test('a needle found only in the payload reports inPayload true and inVisibleText false', () => {
  const [hit] = findNeedles(needleFixture(), [{ id: 'payload-only', text: 'Only in the payload,   never rendered' }]);
  assert.deepEqual(hit, { id: 'payload-only', inVisibleText: false, inPayload: true, inVideoIds: false });
});

test('findNeedles ignores whitespace, case and entity encoding and finds JSON-escaped text in the payload', () => {
  const hits = findNeedles(needleFixture(), [
    { id: 'visible', text: 'visible words & MORE' },
    { id: 'entity', text: 'Visible words &amp; more' },
    { id: 'escaped', text: 'She said "hello"' },
    { id: 'gone', text: 'Nothing like this on the page' },
    { id: 'empty', text: '   ' },
    { id: 'nothing' },
  ]);
  assert.deepEqual(hits, [
    { id: 'visible', inVisibleText: true, inPayload: false, inVideoIds: false },
    { id: 'entity', inVisibleText: true, inPayload: false, inVideoIds: false },
    { id: 'escaped', inVisibleText: false, inPayload: true, inVideoIds: false },
    { id: 'gone', inVisibleText: false, inPayload: false, inVideoIds: false },
    { id: 'empty', inVisibleText: false, inPayload: false, inVideoIds: false },
    { id: 'nothing', inVisibleText: false, inPayload: false, inVideoIds: false },
  ]);
});

test('findNeedles reports video IDs from the ID list and from the payload', () => {
  const facts = needleFixture();
  assert.deepEqual(facts.videoIds, ['ABCDEFGHIJKLMNOPQRSTU']);
  const hits = findNeedles(facts, [
    { id: 'present', videoId: 'ABCDEFGHIJKLMNOPQRSTU' },
    { id: 'absent', videoId: 'ZZZZZZZZZZZZZZZZZZZZZ' },
    { id: 'both', text: 'Only in the payload', videoId: 'ZZZZZZZZZZZZZZZZZZZZZ' },
  ]);
  assert.deepEqual(hits, [
    { id: 'present', inVisibleText: false, inPayload: true, inVideoIds: true },
    { id: 'absent', inVisibleText: false, inPayload: false, inVideoIds: false },
    { id: 'both', inVisibleText: false, inPayload: true, inVideoIds: false },
  ]);
  // An ID that appears in the payload but not under a known property name is still reported as in the payload.
  const loose = extract(String.raw`<body><script>self.__next_f.push([1,"1:{\"muxId\":\"${ID_A}\"}"])</script></body>`);
  assert.deepEqual(loose.videoIds, []);
  assert.deepEqual(findNeedles(loose, [{ id: 'x', videoId: ID_A }]), [{ id: 'x', inVisibleText: false, inPayload: true, inVideoIds: false }]);
});

test('a long needle is found by its first 80 normalised characters', () => {
  const long = 'Sentence one is long enough to matter, and sentence two keeps going well past the limit. '.repeat(3).trim();
  assert.ok(long.length > 200);
  const facts = extract(paragraphs(`${long.slice(0, 120)}…`));
  const hits = findNeedles(facts, [
    { id: 'long', text: long },
    { id: 'changed-start', text: `X${long}` },
    { id: 'short-full-match-needed', text: `${long.slice(0, 60)} but different` },
  ]);
  assert.deepEqual(hits.map((hit) => hit.inVisibleText), [true, false, false]);
});

// ---------------------------------------------------------------------------
// Video IDs

test('video IDs are found in attributes, both Mux hosts and escaped JSON properties inside scripts', () => {
  const facts = extract(String.raw`<body>
<mux-player playback-id="${ID_A}"></mux-player>
<video src="https://stream.mux.com/${ID_B}.m3u8"></video>
<img src="https://image.mux.com/${ID_C}/thumbnail.jpg?time=2">
<script>self.__next_f.push([1,"7:[\"$\",\"$L8\",null,{\"playbackId\":\"${ID_D}\",\"mux_playback_id\":\"${ID_E}\"}]\n"])</script>
<script>window.__DATA__ = "{\"playback_id\":\"${ID_F}\",\"mux_master_playback_id\":\"${ID_G}\"}"</script>
<p data-note="playback-id=short">short IDs are ignored: playbackId":"tooShort123 stream.mux.com/abc</p></body>`);
  assert.deepEqual(facts.videoIds, [ID_A, ID_B, ID_C, ID_D, ID_E, ID_F, ID_G]);
});

test('video IDs are also found in a URL-encoded address and in unquoted or single-quoted attributes', () => {
  const facts = extract(`<body><img src="/_next/image?url=https%3A%2F%2Fimage.mux.com%2F${ID_A}%2Fthumbnail.jpg&amp;w=64&amp;q=75">
<mux-player playback-id=${ID_B}></mux-player><mux-player PLAYBACK-ID='${ID_C}'></mux-player></body>`);
  assert.deepEqual(facts.videoIds, [ID_A, ID_B, ID_C]);
});

test('video IDs that appear only in the payload are included', () => {
  const facts = extract(String.raw`<body><p>no video here</p><script>self.__next_f.push([1,"3:{\"playbackId\":\"${ID_A}\"}\n"])</script></body>`);
  assert.deepEqual(facts.videoIds, [ID_A]);
});

test('a playbackIds array is read in both the escaped script string and the decoded payload', () => {
  const facts = extract(String.raw`<body><script>self.__next_f.push([1,"6:[[\"$\",\"$L11\",null,{\"playbackIds\":[\"${ID_A}\",\"${ID_B}\",\"tooShort\"]}]]\n"])</script>
<script>window.__DATA__ = "{\"playbackIds\":[\"${ID_C}\"]}"</script></body>`);
  assert.deepEqual(facts.videoIds, [ID_A, ID_B, ID_C]);
});

test('a video ID split across two flight chunks is found in the joined payload', () => {
  const facts = extract(String.raw`<body>
<script>self.__next_f.push([1,"3:{\"playbackId\":\"ABCDEFGHIJ"])</script>
<script>self.__next_f.push([1,"KLMNOPQRSTU\"}\n"])</script></body>`);
  assert.deepEqual(facts.videoIds, ['ABCDEFGHIJKLMNOPQRSTU']);
});

test('a video ID written with JSON unicode escapes is found in the decoded payload', () => {
  const quote = uEscape('0022');
  const facts = extract(String.raw`<body><script>self.__next_f.push([1,"3:{${quote}playbackId${quote}:${quote}${ID_A}${quote}}"])</script></body>`);
  assert.deepEqual(facts.videoIds, [ID_A]);
});

// ---------------------------------------------------------------------------
// Text diff

test('a removed paragraph is reported as removed', () => {
  const diff = diffOf(['Intro', 'Middle', 'Outro'], ['Intro', 'Outro']);
  assert.deepEqual([diff.textRemoved, diff.textAdded], [['Middle'], []]);
});

test('an added paragraph is reported as added', () => {
  const diff = diffOf(['Intro', 'Outro'], ['Intro', 'Middle', 'Outro']);
  assert.deepEqual([diff.textRemoved, diff.textAdded], [[], ['Middle']]);
});

test('two swapped paragraphs show as removed and added', () => {
  const diff = diffOf(['One', 'Two', 'Three', 'Four'], ['One', 'Three', 'Two', 'Four']);
  assert.deepEqual([diff.textRemoved, diff.textAdded], [['Two'], ['Two']]);
});

test('a moved section shows as removed and added', () => {
  const diff = diffOf(['H1', 'a1', 'a2', 'H2', 'b1', 'Footer'], ['H2', 'b1', 'H1', 'a1', 'a2', 'Footer']);
  assert.deepEqual([diff.textRemoved, diff.textAdded], [['H2', 'b1'], ['H2', 'b1']]);
});

test('repeated runs are counted, and changed runs are removed and added in document order', () => {
  assert.deepEqual(diffOf(['A', 'A', 'B'], ['A', 'B']).textRemoved, ['A']);
  const diff = diffOf(['Keep', 'Old one', 'Keep too', 'Old two'], ['Keep', 'New one', 'Keep too', 'New two']);
  assert.deepEqual([diff.textRemoved, diff.textAdded], [['Old one', 'Old two'], ['New one', 'New two']]);
});

const factsWithText = (text) => ({
  meta: {},
  text,
  links: [],
  images: [],
  videoIds: [],
  jsonLd: [],
  payloadText: '',
});

function naiveLcsLength(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      table[i][j] = a[i - 1] === b[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  return table[a.length][b.length];
}

function isSubsequence(small, big) {
  let at = 0;
  for (const item of big) if (small[at] === item) at++;
  return at === small.length;
}

// Small deterministic generator so a failure can be reproduced.
function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('the text diff keeps a longest common subsequence', () => {
  const random = seededRandom(20260911);
  for (let round = 0; round < 400; round++) {
    const alphabet = 1 + Math.floor(random() * 6);
    const make = () => Array.from({ length: Math.floor(random() * 30) }, () => `run ${Math.floor(random() * alphabet)}`);
    const base = make();
    const candidate = make();
    const diff = diffPages(factsWithText(base), factsWithText(candidate));
    const kept = naiveLcsLength(base, candidate);
    const label = `round ${round}: ${JSON.stringify([base, candidate])}`;
    assert.equal(base.length - diff.textRemoved.length, kept, label);
    assert.equal(candidate.length - diff.textAdded.length, kept, label);
    assert.ok(isSubsequence(diff.textRemoved, base), label);
    assert.ok(isSubsequence(diff.textAdded, candidate), label);
  }
});

test('the text diff handles long pages with edits far apart', () => {
  const base = Array.from({ length: 6000 }, (_, i) => `run ${i}`);
  const candidate = base.filter((_, i) => i !== 100 && i !== 5900);
  candidate.splice(3000, 0, 'inserted in the middle');
  const diff = diffPages(factsWithText(base), factsWithText(candidate));
  assert.deepEqual(diff.textRemoved, ['run 100', 'run 5900']);
  assert.deepEqual(diff.textAdded, ['inserted in the middle']);
});

// ---------------------------------------------------------------------------
// Metadata, JSON-LD and the other categories

test('metadata is extracted with the same address rules as links', () => {
  const facts = extract(`<!doctype html><html><head>
<title>  Amy   Connor &amp; Co </title>
<meta name="description" content="A  description">
<link rel="stylesheet canonical" href="https://prod.test/leaders/amy?dpl=x">
<meta property="og:title" content="OG title"><meta property="og:description" content="OG desc">
<meta property="og:image" content="https://prod.test/og.png"><meta name="robots" content="noindex, nofollow">
<meta property="og:image" content="https://prod.test/second.png"></head>
<body><svg><title>Icon name</title></svg><p>Body</p></body></html>`);
  assert.deepEqual(facts.meta, {
    title: 'Amy Connor & Co',
    description: 'A description',
    canonical: '/leaders/amy',
    ogTitle: 'OG title',
    ogDescription: 'OG desc',
    ogImage: '/og.png',
    robots: 'noindex, nofollow',
  });
  assert.deepEqual(facts.text, ['Body']);
  assert.deepEqual(Object.values(extract('<p>No metadata</p>').meta), [null, null, null, null, null, null, null]);
  assert.equal(extract('<body><svg><title>Icon name</title></svg></body>').meta.title, null);
});

test('a metadata change is reported with its key', () => {
  const head = (title, robots) =>
    `<head><title>${title}</title><meta name="description" content="Same"><meta name="robots" content="${robots}"></head><body></body>`;
  const diff = diffPages(extract(head('One', 'index, follow')), extract(head('Two', 'noindex')));
  assert.deepEqual(diff.metaChanged, [
    { key: 'title', base: 'One', candidate: 'Two' },
    { key: 'robots', base: 'index, follow', candidate: 'noindex' },
  ]);
  const removed = diffPages(extract(head('One', 'noindex')), extract('<head><title>One</title></head>'));
  assert.deepEqual(removed.metaChanged.map((change) => [change.key, change.base, change.candidate]), [
    ['description', 'Same', null],
    ['robots', 'noindex', null],
  ]);
});

test('JSON-LD is compared regardless of key order', () => {
  const block = (json) => `<head><title>t</title><script type="application/ld+json">${json}</script></head>`;
  const first = extract(block('{"@type":"Person","name":"Amy","sameAs":["https://a.test"],"address":{"city":"Cincinnati","state":"OH"}}'));
  const reordered = extract(block('{"address":{"state":"OH","city":"Cincinnati"},"name":"Amy","@type":"Person","sameAs":["https://a.test"]}'));
  assert.deepEqual(first.jsonLd, ['{"@type":"Person","address":{"city":"Cincinnati","state":"OH"},"name":"Amy","sameAs":["https://a.test"]}']);
  assert.ok(isEmptyDiff(diffPages(first, reordered)));

  const changed = extract(block('{"@type":"Person","name":"Amy Connor"}'));
  const diff = diffPages(first, changed);
  assert.equal(diff.jsonLdRemoved.length, 1);
  assert.deepEqual(diff.jsonLdAdded, ['{"@type":"Person","name":"Amy Connor"}']);
});

test('a JSON-LD block that appears twice on one page and once on the other is reported', () => {
  const block = '<script type="application/ld+json">{"@type":"Person"}</script>';
  const diff = diffPages(extract(`<head>${block}${block}</head>`), extract(`<head>${block}</head>`));
  assert.deepEqual(diff.jsonLdRemoved, ['{"@type":"Person"}']);
  assert.deepEqual(diff.jsonLdAdded, []);
});

test('JSON-LD blocks that do not parse are kept so a change in them shows', () => {
  const facts = extract('<head><script type="application/ld+json">{ "name": oops </script><script type="application/ld+json">  </script></head>');
  assert.deepEqual(facts.jsonLd, ['[unparseable] { "name": oops']);
});

test('links, images and video IDs are reported as removed and added', () => {
  const page = (link, image, id) => extract(`<body><a href="${link}">l</a><img src="${image}"><mux-player playback-id="${id}"></mux-player></body>`);
  const diff = diffPages(page('/old', '/old.jpg', ID_A), page('/new', '/new.jpg', ID_B));
  assert.deepEqual(
    [diff.linksRemoved, diff.linksAdded, diff.imagesRemoved, diff.imagesAdded, diff.videoIdsRemoved, diff.videoIdsAdded],
    [['/old'], ['/new'], ['/old.jpg'], ['/new.jpg'], [ID_A], [ID_B]],
  );
});

test('isEmptyDiff is true for identical pages', () => {
  const facts = extract(renderAmy({ self: 'https://prod.test', hash: 'aaa111', dpl: 'dpl_A' }));
  assert.equal(isEmptyDiff(diffPages(facts, facts)), true);
});

const baseFacts = () => ({
  meta: { title: 'T', description: null },
  text: ['a'],
  links: ['/a'],
  images: ['/i.png'],
  videoIds: [ID_A],
  jsonLd: ['{}'],
  payloadText: 'payload',
});

for (const [label, change] of Object.entries({
  meta: { meta: { title: 'Other', description: null } },
  text: { text: ['b'] },
  links: { links: ['/b'] },
  images: { images: ['/j.png'] },
  videoIds: { videoIds: [ID_B] },
  jsonLd: { jsonLd: ['{"a":1}'] },
})) {
  test(`isEmptyDiff is false when only ${label} differ`, () => {
    assert.equal(isEmptyDiff(diffPages(baseFacts(), { ...baseFacts(), ...change })), false);
  });
}

test('isEmptyDiff ignores the payload', () => {
  assert.equal(isEmptyDiff(diffPages(baseFacts(), { ...baseFacts(), payloadText: 'something else entirely' })), true);
});
