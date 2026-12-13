import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PROFILE_QUOTE_LIMIT,
  PUBLIC_CLIP_COLUMNS,
  PUBLIC_QUOTE_COLUMNS,
  clipFromPublicRow,
  clipFromSegment,
  clipsFromSources,
  groupClipsByYear,
  hideWithheldLead,
  inBatches,
  leaderYears,
  mergeClipStats,
  mergeTopicCounts,
  profileQuotes,
  visibleQuotes,
  yearMark,
} from '../lib/clips.ts';
import { HEADSHOT_BUCKET, headshotSrc } from '../lib/headshots.ts';
import { QUOTES_MAX } from '../scripts/public-2026/lib/proposals.mjs';

// Everything here is made up.
const segment = (patch = {}) => ({
  id: 'seg-1',
  source_id: 'src-1',
  leader_id: 'leader-a',
  text: 'A made-up sentence from 2025.',
  start_time_ms: 10_000,
  end_time_ms: 70_000,
  mux_playback_id: 'playback2025',
  topic_thread_id: 'topic-1',
  clip_quality_score: 8,
  words: [{ text: 'A', start: 10_000, end: 10_200, confidence: 0.9 }],
  trim_start_ms: 12_000,
  trim_end_ms: 42_000,
  created_at: '2025-10-01T00:00:00Z',
  ...patch,
});

const publicRow = (patch = {}) => ({
  id: 'clip-1',
  leader_id: 'leader-a',
  event_year: 2026,
  kind: 'solo',
  title: 'A made-up title',
  transcript: 'A made-up transcript from 2026.',
  duration_ms: 95_000,
  mux_playback_id: 'playback2026',
  topic_id: 'topic-2',
  display_order: 1,
  published_at: '2026-12-01T00:00:00Z',
  ...patch,
});

test('a segment maps to a 2025 clip with its trims and words', () => {
  const clip = clipFromSegment(segment());
  assert.deepEqual(clip, {
    id: 'seg-1',
    origin: 'segment',
    eventYear: 2025,
    kind: null,
    leaderId: 'leader-a',
    playbackId: 'playback2025',
    title: null,
    text: 'A made-up sentence from 2025.',
    durationMs: 30_000,
    words: [{ text: 'A', start: 10_000, end: 10_200, confidence: 0.9 }],
    trimStartMs: 12_000,
    trimEndMs: 42_000,
    topicId: 'topic-1',
  });
});

test('a segment with no trims uses its own start and end, and tolerates missing words', () => {
  const clip = clipFromSegment(segment({ trim_start_ms: null, trim_end_ms: null, words: undefined, topic_thread_id: null }));
  assert.equal(clip.durationMs, 60_000);
  assert.equal(clip.trimStartMs, null);
  assert.equal(clip.trimEndMs, null);
  assert.equal(clip.words, null);
  assert.equal(clip.topicId, null);
});

test('a segment with no video is not a clip', () => {
  assert.equal(clipFromSegment(segment({ mux_playback_id: null })), null);
});

test('a public row maps to a 2026 clip with no trims and no words', () => {
  assert.deepEqual(clipFromPublicRow(publicRow({ kind: 'group' })), {
    id: 'clip-1',
    origin: 'public_clip',
    eventYear: 2026,
    kind: 'group',
    leaderId: 'leader-a',
    playbackId: 'playback2026',
    title: 'A made-up title',
    text: 'A made-up transcript from 2026.',
    durationMs: 95_000,
    words: null,
    trimStartMs: null,
    trimEndMs: null,
    topicId: 'topic-2',
  });
});

test('a leader with both sources gets 2026 clips first, each source in the order given', () => {
  const clips = clipsFromSources(
    [segment({ id: 'seg-1' }), segment({ id: 'seg-none', mux_playback_id: null }), segment({ id: 'seg-2' })],
    [publicRow({ id: 'clip-1' }), publicRow({ id: 'clip-2' })]
  );
  assert.deepEqual(clips.map(c => c.id), ['clip-1', 'clip-2', 'seg-1', 'seg-2']);
});

test('grouping returns years newest first and keeps the order inside a year', () => {
  const clips = clipsFromSources(
    [segment({ id: 'seg-1' }), segment({ id: 'seg-2' })],
    [publicRow({ id: 'clip-1' }), publicRow({ id: 'clip-2' })]
  );
  const groups = groupClipsByYear([clips[2], clips[0], clips[3], clips[1]]);
  assert.deepEqual(groups.map(g => g.year), [2026, 2025]);
  assert.deepEqual(groups[0].clips.map(c => c.id), ['clip-1', 'clip-2']);
  assert.deepEqual(groups[1].clips.map(c => c.id), ['seg-1', 'seg-2']);
});

test('grouping returns one group when only one year exists, and none for no clips', () => {
  const only2025 = groupClipsByYear(clipsFromSources([segment()], []));
  assert.equal(only2025.length, 1);
  assert.equal(only2025[0].year, 2025);

  const only2026 = groupClipsByYear(clipsFromSources([], [publicRow()]));
  assert.equal(only2026.length, 1);
  assert.equal(only2026[0].year, 2026);

  assert.deepEqual(groupClipsByYear([]), []);
});

test('years come from data: first cohort means 2025, a live 2026 clip means 2026', () => {
  assert.deepEqual(leaderYears('round_one', []), [2025]);
  assert.deepEqual(leaderYears('round_two', [2026, 2026]), [2026]);
  assert.deepEqual(leaderYears('round_one', [2026]), [2025, 2026]);
  assert.deepEqual(leaderYears('round_two', []), []);
  assert.deepEqual(leaderYears(null, []), []);
});

test('year marks stay empty until the site has a public leader from a later year', () => {
  assert.deepEqual(yearMark([2025], false), []);
  assert.deepEqual(yearMark([2025, 2026], false), []);
  assert.deepEqual(yearMark([2025], true), [2025]);
  assert.deepEqual(yearMark([2026], true), [2026]);
  assert.deepEqual(yearMark([2025, 2026], true), [2025, 2026]);
});

test('clip stats merge both sources', () => {
  assert.deepEqual(mergeClipStats([60_000, 90_000, null], [30_000]), { clipCount: 4, totalMinutes: 3 });
  assert.deepEqual(mergeClipStats([60_000], []), { clipCount: 1, totalMinutes: 1 });
  assert.deepEqual(mergeClipStats([], [120_000, 61_000]), { clipCount: 2, totalMinutes: 3 });
  assert.deepEqual(mergeClipStats([], []), { clipCount: 0, totalMinutes: 0 });
});

test('topic counts merge thread items and 2026 clips, skipping clips with no topic', () => {
  const counts = mergeTopicCounts(['topic-1', 'topic-1', 'topic-2'], ['topic-2', null, 'topic-3', undefined]);
  assert.deepEqual(Object.fromEntries(counts), { 'topic-1': 2, 'topic-2': 2, 'topic-3': 1 });
  assert.equal(mergeTopicCounts([], [null]).size, 0);
});

test('a quote from a withheld or unreadable clip is dropped and a quote with no clip is kept', () => {
  const quotes = [
    { id: 'q-none', segment_id: null },
    { id: 'q-ordinary', segment_id: 'seg-ordinary' },
    { id: 'q-withheld', segment_id: 'seg-withheld' },
    { id: 'q-unreadable', segment_id: 'seg-private' },
    { id: 'q-undefined' },
  ];
  // Only clips that are readable and not withheld make it into this set.
  const showable = new Set(['seg-ordinary']);
  assert.deepEqual(visibleQuotes(quotes, showable).map(q => q.id), ['q-none', 'q-ordinary', 'q-undefined']);
  // A failed read gives an empty set: quotes taken from clips stay hidden.
  assert.deepEqual(visibleQuotes(quotes, new Set()).map(q => q.id), ['q-none', 'q-undefined']);
});

test('the headshot helper returns the bucket address when a path is set', () => {
  const path = '0f8fad5b-d9cb-469f-a165-70867728950e.jpg';
  assert.equal(
    headshotSrc({ slug: 'sample-new-one', headshot_path: path }, 'https://example.test'),
    `https://example.test/storage/v1/object/public/${HEADSHOT_BUCKET}/${path}`
  );
  assert.equal(
    headshotSrc({ slug: 'sample-new-one', headshot_path: path }, 'https://example.test/'),
    `https://example.test/storage/v1/object/public/${HEADSHOT_BUCKET}/${path}`
  );
});

test('the headshot helper returns the file address when no path is set', () => {
  assert.equal(headshotSrc({ slug: 'sample-2025-only', headshot_path: null }, 'https://example.test'), '/headshots/sample-2025-only.jpg');
  assert.equal(headshotSrc({ slug: 'sample-2025-only' }, 'https://example.test'), '/headshots/sample-2025-only.jpg');
  // No storage address known: fall back to the file rather than build a broken address.
  assert.equal(headshotSrc({ slug: 'sample-new-one', headshot_path: 'x.jpg' }, ''), '/headshots/sample-new-one.jpg');
});

// The rules below are checked against the source text, so a later edit cannot quietly drop them.
const queries = readFileSync(new URL('../lib/queries.ts', import.meta.url), 'utf8');
const publicPart = queries.split('// ── Vault')[0];

test('the query file still has its vault section marker', () => {
  assert.equal(queries.split('// ── Vault').length, 2);
});

test('the public clip column list names its columns and leaves out the ledger link', () => {
  const columns = PUBLIC_CLIP_COLUMNS.split(',');
  assert.equal(columns.includes('ledger_id'), false);
  assert.equal(PUBLIC_CLIP_COLUMNS.includes('*'), false);
  for (const column of ['id', 'leader_id', 'event_year', 'kind', 'title', 'transcript', 'duration_ms', 'mux_playback_id', 'topic_id', 'display_order', 'published_at']) {
    assert.ok(columns.includes(column), `missing ${column}`);
  }
});

test('every read of the public clips table uses the named column list', () => {
  const reads = [...queries.matchAll(/\.from\('cincy_voices_public_clips'\)\s*\.select\(([^)]*)\)/g)].map(m => m[1]);
  assert.ok(reads.length >= 1);
  assert.ok(reads.every(projection => projection === 'PUBLIC_CLIP_COLUMNS'), `found ${reads.join(' | ')}`);
  assert.equal([...queries.matchAll(/\.from\('cincy_voices_public_clips'\)/g)].length, reads.length);
});

test('the public quote column list names its columns and leaves out the ledger link', () => {
  const columns = PUBLIC_QUOTE_COLUMNS.split(',');
  assert.equal(columns.includes('ledger_id'), false);
  assert.equal(PUBLIC_QUOTE_COLUMNS.includes('*'), false);
  assert.deepEqual(columns.sort(), ['display_order', 'event_year', 'id', 'leader_id', 'published_at', 'quote_text']);
  // The same columns the migration grants the public key, so a read of them is never refused.
  const migration = readFileSync(new URL('../supabase/migrations/20261204190000_public_2026_clips.sql', import.meta.url), 'utf8');
  const grant = migration.match(/GRANT SELECT \(([^)]*)\)\s*ON public\.cincy_voices_public_quotes TO anon, authenticated;/);
  assert.ok(grant, 'the migration grants the public quote columns');
  assert.deepEqual(grant[1].split(',').map(c => c.trim()).sort(), columns.sort());
});

test('every read of the public quotes table uses the named column list, or only counts rows', () => {
  const reads = [...queries.matchAll(/\.from\('cincy_voices_public_quotes'\)\s*\.select\(([^)]*)\)/g)].map(m => m[1]);
  // A profile's quotes, the count of 2026 quotes, and the homepage ticker
  assert.equal(reads.length, 3);
  for (const projection of reads) {
    assert.ok(
      projection === 'PUBLIC_QUOTE_COLUMNS' || projection === "'id', { count: 'exact', head: true }",
      `found ${projection}`
    );
  }
  assert.equal([...queries.matchAll(/\.from\('cincy_voices_public_quotes'\)/g)].length, reads.length);
});

test('a profile shows its 2026 quotes first, then its 2025 ones, up to the limit', () => {
  const newer = [
    { id: 'q26-1', leader_id: 'leader-a', event_year: 2026, quote_text: 'First of 2026.', display_order: 1, published_at: '2026-12-01T00:00:00+00:00' },
    { id: 'q26-2', leader_id: 'leader-a', event_year: 2026, quote_text: 'Second of 2026.', display_order: 2, published_at: '2026-12-01T00:00:00+00:00' },
  ];
  const older = Array.from({ length: 9 }, (_, i) => ({
    id: `q25-${i + 1}`, leader_id: 'leader-a', quote_text: `From 2025, number ${i + 1}.`,
    segment_id: null, suggested_uses: null, created_at: '2025-06-01T00:00:00+00:00',
  }));
  assert.equal(PROFILE_QUOTE_LIMIT, 8);
  // The pipeline never lets more quotes be live or staged for one person than a page shows.
  assert.equal(QUOTES_MAX, PROFILE_QUOTE_LIMIT);
  const shown = profileQuotes(newer, older);
  assert.deepEqual(shown.map(q => q.id), ['q26-1', 'q26-2', 'q25-1', 'q25-2', 'q25-3', 'q25-4', 'q25-5', 'q25-6']);
  // Each keeps only what the page shows: its ID, so a check can find it, and its words.
  assert.deepEqual(shown[0], { id: 'q26-1', quote_text: 'First of 2026.' });
  assert.deepEqual(Object.keys(shown[2]).sort(), ['id', 'quote_text']);
  assert.deepEqual(profileQuotes([], older.slice(0, 2)).map(q => q.id), ['q25-1', 'q25-2']);
  assert.deepEqual(profileQuotes(newer, []).map(q => q.id), ['q26-1', 'q26-2']);
  assert.deepEqual(profileQuotes(newer, older, 1).map(q => q.id), ['q26-1']);
  assert.deepEqual(profileQuotes([], []), []);
});

test('the quote mosaic puts each quote ID on the page, where the go-live check looks for it', () => {
  const mosaic = readFileSync(new URL('../components/leader/quote-mosaic.tsx', import.meta.url), 'utf8');
  assert.match(mosaic, /<blockquote\s+data-quote-id=\{quote\.id\}/);
  const verify = readFileSync(new URL('../scripts/public-2026/lib/verify.mjs', import.meta.url), 'utf8');
  assert.match(verify, /idOnPage\(row\.public_quote_id\)/);
});

test('every public read of the clip table skips withheld clips', () => {
  const reads = publicPart.split(".from('cincy_voices_segments')").slice(1).map(rest => rest.split(';')[0]);
  // Six reads that show or count clips, plus the one that decides which quotes may show.
  assert.equal(reads.length, 7);
  for (const read of reads) {
    assert.ok(read.includes(".neq('usage_rights', WITHHELD)"), `no withheld filter in: ${read.slice(0, 120)}`);
  }
  assert.match(queries, /const WITHHELD = 'withheld';/);
});

test('every public read of quotes that returns text passes through the quote rule', () => {
  const reads = publicPart.split(".from('cincy_voices_quotes')").length - 1;
  // Topic cards, profile quotes, topic threads, the homepage ticker, and two reads for the count.
  assert.equal(reads, 6);
  assert.equal(publicPart.split('visibleQuotes(').length - 1, 5);
});

test('the lead quote and hover clip go when the lead clip is withheld or unreadable', () => {
  const leaders = [
    { id: 'a', hero_segment_id: 'seg-ok', hero_quote: 'Shown.', micro_clip_url: 'https://example.test/a.mp4' },
    { id: 'b', hero_segment_id: 'seg-withheld', hero_quote: 'Hidden.', micro_clip_url: 'https://example.test/b.mp4' },
    { id: 'c', hero_segment_id: null, hero_quote: 'No lead clip to check against.', micro_clip_url: null },
  ];
  const out = hideWithheldLead(leaders, new Set(['seg-ok']));
  assert.deepEqual(out.map(leader => leader.hero_quote), ['Shown.', null, 'No lead clip to check against.']);
  assert.deepEqual(out.map(leader => leader.micro_clip_url), ['https://example.test/a.mp4', null, null]);
  // The rest of the row is kept, and the rows passed in are not changed.
  assert.equal(out[1].id, 'b');
  assert.equal(out[1].hero_segment_id, 'seg-withheld');
  assert.equal(leaders[1].hero_quote, 'Hidden.');
  // A failed check gives an empty set, which hides every lead quote that has a clip.
  assert.deepEqual(hideWithheldLead(leaders, new Set()).map(leader => leader.hero_quote), [null, null, 'No lead clip to check against.']);
});

test('a long list of IDs is split into parts', () => {
  assert.deepEqual(inBatches([], 3), []);
  assert.deepEqual(inBatches([1, 2, 3, 4, 5, 6, 7], 3), [[1, 2, 3], [4, 5, 6], [7]]);
  assert.deepEqual(inBatches([1, 2], 5), [[1, 2]]);
  assert.throws(() => inBatches([1], 0), RangeError);
  assert.throws(() => inBatches([1], 1.5), RangeError);
});

test('every leader read that returns a whole row applies the lead clip rule', () => {
  const reads = queries.split('.select(PUBLIC_LEADER_COLUMNS)').length - 1;
  assert.equal(reads, 6);
  // One call per read. The helper's own definition has a type parameter, so it does not match.
  assert.equal(queries.split('withShowableLead(').length - 1, reads);
  assert.ok(queries.includes('async function withShowableLead<'));
});

test('the clip check asks for IDs in parts and logs a part that fails', () => {
  const body = queries.split('async function getShowableSegmentIds(')[1].split('\nasync function ')[0];
  assert.ok(body.includes('inBatches(ids, ID_BATCH)'));
  assert.ok(body.includes(".neq('usage_rights', WITHHELD)"));
  assert.ok(body.includes('console.error('));
  const size = Number(/const ID_BATCH = (\d+);/.exec(queries)?.[1]);
  // 36 characters and a separator per ID: 100 of them stay far below any address limit.
  assert.ok(size >= 1 && size <= 150, `ID_BATCH is ${size}`);
});

test('the share page reads one clip only under its own leader and never a withheld one', () => {
  const body = queries.split('export async function getSegmentById(')[1].split('\nexport ')[0];
  assert.ok(body.startsWith('segmentId: string, leaderId: string)'));
  assert.ok(body.includes(".eq('leader_id', leaderId)"));
  assert.ok(body.includes(".neq('usage_rights', WITHHELD)"));
});

