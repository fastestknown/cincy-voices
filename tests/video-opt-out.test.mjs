import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NO_VIDEO_LEADER_IN, showsVideo, withVideoShown, withoutHiddenHoverClip } from '../lib/video-opt-out.ts';

const AMY = 'd1c3bdea-adc5-438a-b5be-35e321a10523';
const OTHER = '00000000-0000-0000-0000-000000000001';
const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('Amy Sheehy asked that her videos not be shown', () => {
  assert.equal(showsVideo(AMY), false);
  assert.equal(showsVideo(OTHER), true);
  assert.equal(showsVideo(null), true);
  assert.equal(NO_VIDEO_LEADER_IN, `(${AMY})`);
});

test('her clip rows are dropped and everyone else keeps theirs', () => {
  const rows = [{ id: 'a', leader_id: AMY }, { id: 'b', leader_id: OTHER }];
  assert.deepEqual(withVideoShown(rows).map(row => row.id), ['b']);
});

test('her hover clip goes and her lead quote stays', () => {
  const [amy, other] = withoutHiddenHoverClip([
    { id: AMY, hero_quote: 'Her words.', micro_clip_url: 'https://example.test/a.mp4' },
    { id: OTHER, hero_quote: 'Theirs.', micro_clip_url: 'https://example.test/b.mp4' },
  ]);
  assert.equal(amy.micro_clip_url, null);
  assert.equal(amy.hero_quote, 'Her words.');
  assert.equal(other.micro_clip_url, 'https://example.test/b.mp4');
});

// Every public read of a video checks the rule. Quotes are read elsewhere and never check it.
test('every public video read checks the rule', () => {
  const body = (file, from) => {
    const text = read(file);
    const start = text.indexOf(from);
    assert.ok(start >= 0, `${file}: ${from}`);
    return text.slice(start, text.indexOf('\n}\n', start));
  };
  const guarded = [
    ['lib/queries.ts', 'async function getPublicClipRows', 'withVideoShown('],
    ['lib/queries.ts', 'async function withShowableLead', 'withoutHiddenHoverClip('],
    ['lib/queries.ts', 'export async function getLeaderSegments', 'if (!showsVideo(leaderId)) return [];'],
    ['lib/queries.ts', 'export async function getHeroSegment', 'showsVideo(data.leader_id)'],
    ['lib/queries.ts', 'export async function getLeaderStats', 'if (!showsVideo(leaderId))'],
    ['lib/queries.ts', 'export async function getThreadItems', 'showsVideo(item.leader_id)'],
    ['lib/queries.ts', 'export async function getBrollPlaybackIds', 'withVideoShown(data)'],
    ['lib/queries.ts', 'export async function getGlobalStats', "not('leader_id', 'in', NO_VIDEO_LEADER_IN)"],
    ['lib/queries.ts', 'export async function getSegmentById', 'if (!showsVideo(leaderId)) return null;'],
    ['lib/clips-feed-data.ts', 'export async function readClipsFeed', 'if (!showsVideo(row.id))'],
    ['components/leader/profile-hero.tsx', 'export function ProfileHero', 'showsVideo(leader.id)'],
  ];
  for (const [file, from, check] of guarded) assert.ok(body(file, from).includes(check), `${from} in ${file}`);
  assert.doesNotMatch(body('lib/queries.ts', 'export async function getLeaderQuotes'), /showsVideo/);
});
