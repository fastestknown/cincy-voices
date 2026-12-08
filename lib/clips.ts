// One clip shape for both years, plus the small rules that decide what is shown.
// Pure: no database, no environment. Imports types only, so tests can load it directly.
import type { ProfileQuote, PublicClipRow, PublicQuoteRow, Segment, WordTimestamp } from './types';

// The columns the public key may read from cincy_voices_public_clips. The table has
// one more column it may not read, so a wildcard read is refused. Every read uses this.
export const PUBLIC_CLIP_COLUMNS =
  'id,leader_id,event_year,kind,title,transcript,duration_ms,mux_playback_id,topic_id,display_order,published_at';

// The same for cincy_voices_public_quotes: every column except the ledger link.
export const PUBLIC_QUOTE_COLUMNS = 'id,leader_id,event_year,quote_text,display_order,published_at';

// The most quotes one profile shows.
export const PROFILE_QUOTE_LIMIT = 8;

// The first event, and the cohort value its leaders carry.
export const FIRST_EVENT_YEAR = 2025;
export const FIRST_COHORT = 'round_one';

export type Clip = {
  id: string;
  origin: 'segment' | 'public_clip'; // 2025 pipeline, or the 2026 public table
  eventYear: number; // 2025 for segments
  kind: 'solo' | 'group' | null; // null for 2025
  leaderId: string;
  playbackId: string;
  title: string | null; // 2026 only
  text: string; // segment text, or the 2026 transcript
  durationMs: number;
  words: WordTimestamp[] | null; // null: captions are already in the picture
  trimStartMs: number | null;
  trimEndMs: number | null;
  topicId: string | null;
};

// A 2025 clip plays as a window inside a longer video when trims are set.
export function clipFromSegment(segment: Segment): Clip | null {
  if (!segment.mux_playback_id) return null;

  const trimStartMs = segment.trim_start_ms ?? null;
  const trimEndMs = segment.trim_end_ms ?? null;
  const durationMs =
    trimStartMs != null && trimEndMs != null
      ? trimEndMs - trimStartMs
      : segment.end_time_ms - segment.start_time_ms;

  return {
    id: segment.id,
    origin: 'segment',
    eventYear: FIRST_EVENT_YEAR,
    kind: null,
    leaderId: segment.leader_id,
    playbackId: segment.mux_playback_id,
    title: null,
    text: segment.text,
    durationMs,
    words: segment.words ?? null,
    trimStartMs,
    trimEndMs,
    topicId: segment.topic_thread_id ?? null,
  };
}

// A 2026 clip is a finished video: no trim window, captions already in the picture.
export function clipFromPublicRow(row: PublicClipRow): Clip {
  return {
    id: row.id,
    origin: 'public_clip',
    eventYear: row.event_year,
    kind: row.kind,
    leaderId: row.leader_id,
    playbackId: row.mux_playback_id,
    title: row.title,
    text: row.transcript,
    durationMs: row.duration_ms,
    words: null,
    trimStartMs: null,
    trimEndMs: null,
    topicId: row.topic_id,
  };
}

// One leader's clips from both sources. Later years come first, each in the order given.
export function clipsFromSources(segments: Segment[], rows: PublicClipRow[]): Clip[] {
  const fromSegments = segments
    .map(clipFromSegment)
    .filter((clip): clip is Clip => clip !== null);
  return [...rows.map(clipFromPublicRow), ...fromSegments];
}

// Newest year first. Order inside a year is kept. One group when only one year exists.
export function groupClipsByYear(clips: Clip[]): { year: number; clips: Clip[] }[] {
  const byYear = new Map<number, Clip[]>();
  for (const clip of clips) {
    const group = byYear.get(clip.eventYear);
    if (group) group.push(clip);
    else byYear.set(clip.eventYear, [clip]);
  }
  return Array.from(byYear.entries())
    .sort(([a], [b]) => b - a)
    .map(([year, group]) => ({ year, clips: group }));
}

// The years a leader took part, from data alone: the first cohort means 2025, and each
// live public clip adds its own event year. Oldest first.
export function leaderYears(cohort: string | null | undefined, clipYears: number[]): number[] {
  const years = new Set<number>(clipYears);
  if (cohort === FIRST_COHORT) years.add(FIRST_EVENT_YEAR);
  return Array.from(years).sort((a, b) => a - b);
}

// What a card or profile shows. Nothing at all until the site has a public leader
// from a later year, so the site reads exactly as it did while only 2025 is public.
export function yearMark(years: number[], siteHasLaterYear: boolean): number[] {
  return siteHasLaterYear ? years : [];
}

// Clip count and minutes across both sources.
export function mergeClipStats(
  segmentDurationsMs: (number | null | undefined)[],
  publicClipDurationsMs: number[]
): { clipCount: number; totalMinutes: number } {
  const totalMs =
    segmentDurationsMs.reduce<number>((sum, ms) => sum + (ms ?? 0), 0) +
    publicClipDurationsMs.reduce((sum, ms) => sum + ms, 0);
  return {
    clipCount: segmentDurationsMs.length + publicClipDurationsMs.length,
    totalMinutes: Math.round(totalMs / 60000),
  };
}

// How many items a leader has per topic: thread items plus 2026 clips filed under a topic.
export function mergeTopicCounts(
  threadTopicIds: string[],
  clipTopicIds: (string | null | undefined)[]
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of [...threadTopicIds, ...clipTopicIds]) {
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

// A quote taken from a clip is shown only while that clip can be read with the public
// key and is not withheld. A quote with no clip is always shown.
export function visibleQuotes<T extends { segment_id?: string | null }>(
  quotes: T[],
  showableSegmentIds: Set<string>
): T[] {
  return quotes.filter(quote => !quote.segment_id || showableSegmentIds.has(quote.segment_id));
}

// The quotes a profile shows: the 2026 quotes first, in the order given, then the 2025 ones,
// up to the limit. Each keeps its own ID, so a check of the page can find a 2026 quote by its
// public quote ID.
export function profileQuotes(
  newer: Pick<PublicQuoteRow, 'id' | 'quote_text'>[],
  older: Pick<ProfileQuote, 'id' | 'quote_text'>[],
  limit: number = PROFILE_QUOTE_LIMIT
): ProfileQuote[] {
  return [...newer, ...older].slice(0, limit).map(({ id, quote_text }) => ({ id, quote_text }));
}

// A leader's lead quote and hover clip are taken from their lead clip. When that clip is
// withheld, or can no longer be read with the public key, both go with it, like any other
// quote taken from it. A leader with no lead clip set keeps them: there is nothing to check.
export function hideWithheldLead<
  T extends { hero_segment_id?: string | null; hero_quote?: string | null; micro_clip_url?: string | null }
>(leaders: T[], showableSegmentIds: Set<string>): T[] {
  return leaders.map(leader =>
    !leader.hero_segment_id || showableSegmentIds.has(leader.hero_segment_id)
      ? leader
      : { ...leader, hero_quote: null, micro_clip_url: null }
  );
}

// Splits a list into parts of at most `size`. A request that names many IDs is sent in parts,
// so its address stays short however long the list grows.
export function inBatches<T>(items: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('inBatches: size must be a whole number above zero');
  const parts: T[][] = [];
  for (let start = 0; start < items.length; start += size) parts.push(items.slice(start, start + size));
  return parts;
}
