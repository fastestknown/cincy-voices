// The clips feed another WWM app reads: the contract, what it leaves out, and that it shares the
// page's own rule for which 2025 clips show.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { clipsFeed } from '../lib/clips-feed.ts';

const SITE = 'https://voices.example.test';
const leader = { id: 'l1', slug: 'sample-person', name: 'Sample Person', role: 'Fractional CFO', company: null, private_note: 'never' };
const clip2025 = {
  id: 'c25', origin: 'segment', eventYear: 2025, kind: null, leaderId: 'l1', playbackId: 'OwnVideo0025', title: null,
  text: 'What I said in 2025.', durationMs: 30500, words: [{ text: 'What' }], trimStartMs: 12340, trimEndMs: 42840, topicId: 't1',
};
const clip2026 = {
  id: 'c26', origin: 'public_clip', eventYear: 2026, kind: 'solo', leaderId: 'l1', playbackId: 'OwnVideo0026', title: 'A title',
  text: 'What I said in 2026.', durationMs: 61000, words: null, trimStartMs: null, trimEndMs: null, topicId: null,
};
const feed = (clips, sessions = new Set()) => clipsFeed(leader, clips, sessions, SITE);

test('a finished 2026 clip plays whole, with its captions in the picture', () => {
  const [clip] = feed([clip2026]).clips;
  assert.equal(clip.embedUrl, 'https://player.mux.com/OwnVideo0026');
  assert.equal(clip.captionsInPicture, true);
  assert.equal(clip.posterUrl, 'https://image.mux.com/OwnVideo0026/thumbnail.jpg?time=2&width=640');
});

test('a 2025 clip plays only its own window, and the poster is a frame inside it', () => {
  const [clip] = feed([clip2025]).clips;
  assert.equal(clip.embedUrl, 'https://player.mux.com/OwnVideo0025?asset-start-time=12.34&asset-end-time=42.84');
  assert.equal(clip.posterUrl, 'https://image.mux.com/OwnVideo0025/thumbnail.jpg?time=14.34&width=640');
  assert.equal(clip.captionsInPicture, false);
  assert.equal(clip.durationSeconds, 30.5);
});

test('a clip that plays inside a full session video is left out', () => {
  assert.deepEqual(feed([clip2025, clip2026], new Set(['OwnVideo0025'])).clips.map(c => c.id), ['c26']);
});

test('a clip without a usable video ID is left out', () => {
  assert.deepEqual(feed([{ ...clip2026, playbackId: '../x?y' }, { ...clip2026, playbackId: '' }]).clips, []);
});

test('only the fields in the contract are sent', () => {
  const body = feed([clip2025, clip2026]);
  assert.deepEqual(Object.keys(body), ['feedVersion', 'leader', 'clips']);
  assert.deepEqual(Object.keys(body.leader), ['id', 'slug', 'name', 'role', 'company', 'pageUrl']);
  for (const clip of body.clips) {
    assert.deepEqual(Object.keys(clip), ['id', 'version', 'year', 'title', 'transcript', 'durationSeconds', 'captionsInPicture', 'posterUrl', 'embedUrl']);
  }
  assert.equal(JSON.stringify(body).includes('never'), false);
});

test('the version holds still until something a viewer can see changes', () => {
  const version = clip => feed([clip]).clips[0].version;
  assert.equal(version(clip2025), version({ ...clip2025, topicId: 'other', words: null }));
  for (const change of [{ trimEndMs: 42000 }, { text: 'Other words.' }, { title: 'New' }, { playbackId: 'OtherVideo01' }]) {
    assert.notEqual(version(clip2025), version({ ...clip2025, ...change }));
  }
});

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('the feed picks 2025 clips by the same rule as the page', () => {
  const rule = (file, from) => {
    const body = read(file).slice(read(file).indexOf(from));
    const chain = body.slice(body.indexOf(".from('cincy_voices_segments')"));
    return chain.slice(0, chain.indexOf(';')).split('\n').map(line => line.trim());
  };
  const page = rule('lib/queries.ts', 'export async function getLeaderSegments');
  assert.ok(page.includes(".neq('usage_rights', WITHHELD)") && page.length === 10, page.join('\n'));
  assert.deepEqual(rule('lib/clips-feed-data.ts', 'function leaderSegmentsQuery'), page);
  for (const name of ['LIVE_STREAM_SOURCE_ID', 'WITHHELD']) {
    const value = file => read(file).match(new RegExp(`const ${name} = '([^']+)'`))[1];
    assert.equal(value('lib/clips-feed-data.ts'), value('lib/queries.ts'), name);
  }
});

test('the feed never reads the private preview', () => {
  for (const file of ['lib/clips-feed.ts', 'lib/clips-feed-data.ts', 'app/api/public/v1/leaders/[slug]/clips/route.ts']) {
    assert.doesNotMatch(read(file), /^import .*staged-preview|^import .*next\/headers|^import .*queries/m, file);
  }
});
