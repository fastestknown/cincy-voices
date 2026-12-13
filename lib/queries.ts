import { supabase } from './supabase';
import { PUBLIC_LEADER_COLUMNS } from './public-leader-columns';
import {
  PROFILE_QUOTE_LIMIT,
  PUBLIC_CLIP_COLUMNS,
  PUBLIC_QUOTE_COLUMNS,
  clipFromPublicRow,
  clipsFromSources,
  hideWithheldLead,
  inBatches,
  leaderYears,
  mergeClipStats,
  mergeTopicCounts,
  profileQuotes,
  visibleQuotes,
  yearMark,
} from './clips';
import type { Clip } from './clips';
import { dayKey, rotateQuotes } from './directory';
import { getStagedPreview } from './staged-preview';
import { mergeClipRows, mergeQuoteRows, overlayLeaders, sortLeadersByName } from './staged-preview-merge';
import type { StagedPreview } from './staged-preview-merge';
import type { Leader, Topic, Segment, Quote, LeaderWithTopics, ProfileQuote, PublicClipRow, PublicQuoteRow, ThreadItemWithContent, TopicWithStats, VaultSegment, VaultSource } from './types';

// Live stream footage doesn't always show people -- exclude from video display
const LIVE_STREAM_SOURCE_ID = '4a9daf4b-35ff-4529-b72d-7ced6245ffdb';

// A 2025 clip marked withheld is never shown. Every public read of the clip table
// carries this filter, and a quote taken from such a clip is dropped with it.
const WITHHELD = 'withheld';

// ── The private preview ───────────────────────────────

// When the owner's private preview is on, pages show the staged items laid over what is live
// (lib/staged-preview.ts says when that is). For every visitor `preview` is null and each read
// below returns exactly what it did before. The sitemap, share images and the vault pass
// { preview: false }: they never show staged items, even to the owner.
type ReadOptions = { preview?: boolean };

async function previewFor(options?: ReadOptions): Promise<StagedPreview | null> {
  return options?.preview === false ? null : getStagedPreview();
}

// ── 2026 public clips ─────────────────────────────────

// Every caller reads the table the same way, so identical requests are shared.
// A failed read is logged and treated as "no 2026 clips", so 2025 content still renders.
async function getPublicClipRows(preview: StagedPreview | null): Promise<PublicClipRow[]> {
  const { data, error } = await supabase
    .from('cincy_voices_public_clips')
    .select(PUBLIC_CLIP_COLUMNS)
    .order('display_order')
    .order('published_at');

  if (error) {
    console.error('Could not read 2026 public clips:', error.message);
    return mergeClipRows([], preview);
  }
  return mergeClipRows((data ?? []) as PublicClipRow[], preview);
}

// ── 2026 public quotes ────────────────────────────────

// One person's 2026 quotes, live plus staged in the preview, in the order the database reads
// them. A failed read is logged and treated as "no live 2026 quotes", so 2025 quotes still render.
async function getPublicQuoteRows(leaderId: string, preview: StagedPreview | null): Promise<PublicQuoteRow[]> {
  const { data, error } = await supabase
    .from('cincy_voices_public_quotes')
    .select(PUBLIC_QUOTE_COLUMNS)
    .eq('leader_id', leaderId)
    .order('display_order')
    .order('published_at');

  if (error) {
    console.error('Could not read 2026 public quotes:', error.message);
    return mergeQuoteRows([], preview, leaderId);
  }
  return mergeQuoteRows((data ?? []) as PublicQuoteRow[], preview, leaderId);
}

// True once any 2026 clip is live. Until then the site shows no year marks,
// no homepage strip and no /2026 page.
export async function hasPublic2026(options?: ReadOptions): Promise<boolean> {
  return (await getPublicClipRows(await previewFor(options))).length > 0;
}

// The IDs go in the request address, so they are asked for in parts of this size.
const ID_BATCH = 100;

// Of the given clips, the ones the public key can read and that are not withheld.
// A part of the read that fails is logged and adds nothing to the set, so quotes taken
// from those clips stay hidden.
async function getShowableSegmentIds(segmentIds: (string | null | undefined)[]): Promise<Set<string>> {
  const ids = Array.from(new Set(segmentIds.filter((id): id is string => Boolean(id))));
  if (!ids.length) return new Set();

  const answers = await Promise.all(
    inBatches(ids, ID_BATCH).map(batch =>
      supabase
        .from('cincy_voices_segments')
        .select('id')
        .in('id', batch)
        .neq('usage_rights', WITHHELD)
    )
  );

  const showable = new Set<string>();
  for (const { data, error } of answers) {
    if (error) {
      console.error('Could not check which clips may be shown:', error.message);
      continue;
    }
    for (const row of data ?? []) showable.add(row.id as string);
  }
  return showable;
}

// Leader rows as the site may show them: the lead quote and hover clip are dropped when
// the lead clip they came from is withheld or no longer readable.
async function withShowableLead<T extends Pick<Leader, 'hero_segment_id' | 'hero_quote' | 'micro_clip_url'>>(
  leaders: T[]
): Promise<T[]> {
  if (!leaders.length) return leaders;
  return hideWithheldLead(leaders, await getShowableSegmentIds(leaders.map(leader => leader.hero_segment_id)));
}

// ── Homepage ──────────────────────────────────────────

export async function getLeadersWithTopics(): Promise<LeaderWithTopics[]> {
  const preview = await getStagedPreview();
  const { data } = await supabase
    .from('cincy_voices_leaders')
    .select(PUBLIC_LEADER_COLUMNS)
    .order('name');

  // In the preview, everyone the go-live makes public joins the list.
  const rows = overlayLeaders((data ?? []) as Leader[], preview, () => true);
  if (!rows.length) return [];
  const leaders = await withShowableLead(preview ? sortLeadersByName(rows) : rows);

  // Get each leader's topic threads via thread_items
  const { data: threadItems } = await supabase
    .from('cincy_voices_thread_items')
    .select('leader_id, topic_id');

  const { data: topics } = await supabase
    .from('cincy_voices_topics')
    .select('id, slug, name, color')
    .order('sort_order');

  const publicClips = await getPublicClipRows(preview);
  const siteHas2026 = publicClips.length > 0;

  const topicMap = new Map(topics?.map(t => [t.id, t]) ?? []);

  return leaders.map(leader => {
    const leaderClips = publicClips.filter(clip => clip.leader_id === leader.id);
    // Topics from 2025 thread items, then any topic a 2026 clip is filed under, each with how
    // many of their items are on it
    const counts = new Map<string, number>();
    for (const topicId of [
      ...(threadItems?.filter(ti => ti.leader_id === leader.id).map(ti => ti.topic_id as string) ?? []),
      ...leaderClips.map(clip => clip.topic_id).filter((id): id is string => Boolean(id)),
    ]) {
      counts.set(topicId, (counts.get(topicId) ?? 0) + 1);
    }
    const topic_tags = Array.from(counts.keys())
      .map(id => ({ topic: topicMap.get(id), count: counts.get(id)! }))
      .filter(({ topic }) => Boolean(topic))
      .map(({ topic, count }) => ({ slug: topic!.slug, name: topic!.name, color: topic!.color, count }));

    const years = leaderYears(leader.cohort, leaderClips.map(clip => clip.event_year));
    return { ...leader, topic_tags, year_mark: yearMark(years, siteHas2026) };
  });
}

export async function getTopicsWithStats(): Promise<TopicWithStats[]> {
  const { data: topics } = await supabase
    .from('cincy_voices_topics')
    .select('*')
    .order('sort_order');

  if (!topics?.length) return [];

  const { data: threadItems } = await supabase
    .from('cincy_voices_thread_items')
    .select('topic_id, leader_id, quote_id');

  const { data: quotes } = await supabase
    .from('cincy_voices_quotes')
    .select('id, quote_text, segment_id');

  // A quote taken from a withheld clip is never the lead quote
  const allQuotes = quotes ?? [];
  const shownQuotes = visibleQuotes(allQuotes, await getShowableSegmentIds(allQuotes.map(q => q.segment_id)));
  const shownQuoteIds = new Set(shownQuotes.map(q => q.id));
  const hiddenQuoteIds = new Set(allQuotes.filter(q => !shownQuoteIds.has(q.id)).map(q => q.id));
  const quoteMap = new Map(shownQuotes.map(q => [q.id, q.quote_text]));

  const publicClips = await getPublicClipRows(await getStagedPreview());

  return topics.map(topic => {
    const items = threadItems?.filter(ti => ti.topic_id === topic.id) ?? [];
    const clipsOnTopic = publicClips.filter(clip => clip.topic_id === topic.id);
    const leaderIds = new Set([...items.map(ti => ti.leader_id), ...clipsOnTopic.map(clip => clip.leader_id)]);
    const firstQuoteId = items.find(ti => ti.quote_id && !hiddenQuoteIds.has(ti.quote_id))?.quote_id;

    return {
      ...topic,
      leader_count: leaderIds.size,
      item_count: items.length + clipsOnTopic.length,
      lead_quote: firstQuoteId ? quoteMap.get(firstQuoteId) ?? null : null,
    };
  });
}

// ── Leader Profile ────────────────────────────────────

export async function getLeaderBySlug(slug: string, options?: ReadOptions): Promise<Leader | null> {
  const preview = await previewFor(options);
  const { data } = await supabase
    .from('cincy_voices_leaders')
    .select(PUBLIC_LEADER_COLUMNS)
    .eq('slug', slug)
    .single();

  // In the preview, someone the go-live makes public has a profile already.
  const [leader] = overlayLeaders(data ? [data as Leader] : [], preview, staged => staged.slug === slug);
  if (!leader) return null;
  return (await withShowableLead([leader]))[0];
}

export async function getLeaderSegments(leaderId: string): Promise<Segment[]> {
  const { data } = await supabase
    .from('cincy_voices_segments')
    .select('*')
    .eq('leader_id', leaderId)
    .eq('clip_candidate', true)
    .not('mux_playback_id', 'is', null)
    .neq('source_id', LIVE_STREAM_SOURCE_ID)
    .neq('usage_rights', WITHHELD)
    .gte('clip_quality_score', 5)
    .order('clip_quality_score', { ascending: false })
    .limit(5);

  return data ?? [];
}

// Both years for one leader: 2026 clips in their set order, then the 2025 clips.
export async function getLeaderClips(leaderId: string): Promise<Clip[]> {
  const [segments, publicClips] = await Promise.all([
    getLeaderSegments(leaderId),
    getStagedPreview().then(getPublicClipRows),
  ]);
  return clipsFromSources(segments, publicClips.filter(clip => clip.leader_id === leaderId));
}

export async function getHeroSegment(segmentId: string): Promise<Segment | null> {
  const { data } = await supabase
    .from('cincy_voices_segments')
    .select('*')
    .eq('id', segmentId)
    .neq('source_id', LIVE_STREAM_SOURCE_ID)
    .neq('usage_rights', WITHHELD)
    .single();

  return data;
}

export async function getRelatedLeaders(leaderId: string): Promise<{ leader: Leader; shared_source: string }[]> {
  const { data: participations } = await supabase
    .from('cincy_voices_source_participants')
    .select('source_id')
    .eq('leader_id', leaderId);

  if (!participations?.length) return [];

  const sourceIds = participations.map(p => p.source_id);

  const { data: coParticipants } = await supabase
    .from('cincy_voices_source_participants')
    .select('leader_id, source_id')
    .in('source_id', sourceIds)
    .neq('leader_id', leaderId);

  if (!coParticipants?.length) return [];

  const uniqueLeaderIds = Array.from(new Set(coParticipants.map(cp => cp.leader_id)));

  const { data: leaderRows } = await supabase
    .from('cincy_voices_leaders')
    .select(PUBLIC_LEADER_COLUMNS)
    .in('id', uniqueLeaderIds);
  const leaders = await withShowableLead(overlayLeaders((leaderRows ?? []) as Leader[], await getStagedPreview()));

  const { data: sources } = await supabase
    .from('cincy_voices_sources')
    .select('id, title')
    .in('id', sourceIds);

  const sourceMap = new Map(sources?.map(s => [s.id, s.title]) ?? []);

  return leaders.map(leader => {
    const sharedSourceId = coParticipants.find(cp => cp.leader_id === leader.id)?.source_id;
    return {
      leader,
      shared_source: sourceMap.get(sharedSourceId!) ?? 'a conversation',
    };
  });
}

export async function getLeaderTopicCounts(leaderId: string): Promise<{ topic: Topic; count: number }[]> {
  const { data: items } = await supabase
    .from('cincy_voices_thread_items')
    .select('topic_id')
    .eq('leader_id', leaderId);

  const leaderClips = (await getPublicClipRows(await getStagedPreview())).filter(clip => clip.leader_id === leaderId);
  const counts = mergeTopicCounts(
    (items ?? []).map(i => i.topic_id),
    leaderClips.map(clip => clip.topic_id)
  );

  if (!counts.size) return [];

  const { data: topics } = await supabase
    .from('cincy_voices_topics')
    .select('*')
    .in('id', Array.from(counts.keys()))
    .order('sort_order');

  return (topics ?? []).map(topic => ({
    topic,
    count: counts.get(topic.id) ?? 0,
  }));
}

// A profile's quotes: the 2026 ones first (in the preview, with the staged ones), then the 2025
// ones the quote rule lets show, up to the limit.
export async function getLeaderQuotes(leaderId: string): Promise<ProfileQuote[]> {
  const [newer, { data }] = await Promise.all([
    getStagedPreview().then(preview => getPublicQuoteRows(leaderId, preview)),
    supabase
      .from('cincy_voices_quotes')
      .select('*')
      .eq('leader_id', leaderId)
      .limit(PROFILE_QUOTE_LIMIT),
  ]);

  const quotes = (data ?? []) as Quote[];
  return profileQuotes(newer, visibleQuotes(quotes, await getShowableSegmentIds(quotes.map(q => q.segment_id))));
}

export async function getLeaderStats(leaderId: string): Promise<{ clipCount: number; totalMinutes: number }> {
  const { data } = await supabase
    .from('cincy_voices_segments')
    .select('duration_ms')
    .eq('leader_id', leaderId)
    .not('mux_playback_id', 'is', null)
    .neq('source_id', LIVE_STREAM_SOURCE_ID)
    .neq('usage_rights', WITHHELD)
    .gte('clip_quality_score', 5);

  const leaderClips = (await getPublicClipRows(await getStagedPreview())).filter(clip => clip.leader_id === leaderId);
  return mergeClipStats(
    (data ?? []).map(s => s.duration_ms),
    leaderClips.map(clip => clip.duration_ms)
  );
}

// ── Topic Thread ──────────────────────────────────────

export async function getTopicBySlug(slug: string): Promise<Topic | null> {
  const { data } = await supabase
    .from('cincy_voices_topics')
    .select('*')
    .eq('slug', slug)
    .single();

  return data;
}

export async function getThreadItems(topicId: string): Promise<ThreadItemWithContent[]> {
  const { data: items } = await supabase
    .from('cincy_voices_thread_items')
    .select('*')
    .eq('topic_id', topicId)
    .order('sort_order');

  if (!items?.length) return [];

  const segmentIds = items.filter(i => i.segment_id).map(i => i.segment_id!);
  const quoteIds = items.filter(i => i.quote_id).map(i => i.quote_id!);
  const leaderIds = Array.from(new Set(items.map(i => i.leader_id)));

  const [segments, quotes, leaderRows] = await Promise.all([
    segmentIds.length ? supabase.from('cincy_voices_segments').select('*').in('id', segmentIds).neq('usage_rights', WITHHELD).gte('clip_quality_score', 5).then(r => r.data ?? []) : [],
    quoteIds.length ? supabase.from('cincy_voices_quotes').select('*').in('id', quoteIds).then(r => r.data ?? []) : [],
    supabase.from('cincy_voices_leaders').select(PUBLIC_LEADER_COLUMNS).in('id', leaderIds).then(r => r.data ?? []),
  ]);

  // A quote taken from a withheld clip is dropped, along with the thread item that shows it
  const allQuotes = quotes as Quote[];
  const shownQuotes = visibleQuotes(allQuotes, await getShowableSegmentIds(allQuotes.map(q => q.segment_id)));
  const shownQuoteIds = new Set(shownQuotes.map(q => q.id));
  const hiddenQuoteIds = new Set(allQuotes.filter(q => !shownQuoteIds.has(q.id)).map(q => q.id));

  const segMap = new Map((segments as Segment[]).map(s => [s.id, s]));
  const quoteMap = new Map(shownQuotes.map(q => [q.id, q]));
  const leaders = await withShowableLead(overlayLeaders(leaderRows as Leader[], await getStagedPreview()));
  const leaderMap = new Map(leaders.map(l => [l.id, l]));

  return items
    .filter(item => {
      if (item.quote_id && hiddenQuoteIds.has(item.quote_id)) return false;
      // Drop video_clip items whose segment was filtered out (hidden, low quality or withheld)
      if (item.content_type === 'video_clip' && item.segment_id) {
        return segMap.has(item.segment_id);
      }
      return true;
    })
    .map(item => ({
      ...item,
      segment: item.segment_id ? segMap.get(item.segment_id) ?? null : null,
      quote: item.quote_id ? quoteMap.get(item.quote_id) ?? null : null,
      leader: leaderMap.get(item.leader_id)!,
    }));
}

export async function getTopicLeaders(topicId: string): Promise<Leader[]> {
  const { data: items } = await supabase
    .from('cincy_voices_thread_items')
    .select('leader_id')
    .eq('topic_id', topicId);

  // Leaders in the 2025 conversation, plus anyone with a 2026 clip filed under the topic
  const preview = await getStagedPreview();
  const clipsOnTopic = (await getPublicClipRows(preview)).filter(clip => clip.topic_id === topicId);
  const uniqueIds = Array.from(new Set([
    ...(items ?? []).map(i => i.leader_id),
    ...clipsOnTopic.map(clip => clip.leader_id),
  ]));

  if (!uniqueIds.length) return [];

  const { data: leaders } = await supabase
    .from('cincy_voices_leaders')
    .select(PUBLIC_LEADER_COLUMNS)
    .in('id', uniqueIds)
    .order('name');

  const rows = overlayLeaders((leaders ?? []) as Leader[], preview, staged => uniqueIds.includes(staged.id));
  return withShowableLead(preview ? sortLeadersByName(rows) : rows);
}

// 2026 clips filed under a topic, each with its leader. Shown after the 2025 conversation.
export async function getTopicPublicClips(topicId: string): Promise<{ clip: Clip; leader: Leader }[]> {
  const preview = await getStagedPreview();
  const rows = (await getPublicClipRows(preview)).filter(row => row.topic_id === topicId);
  if (!rows.length) return [];

  const leaderIds = Array.from(new Set(rows.map(row => row.leader_id)));
  const { data: leaderRows } = await supabase
    .from('cincy_voices_leaders')
    .select(PUBLIC_LEADER_COLUMNS)
    .in('id', leaderIds);
  const leaders = await withShowableLead(
    overlayLeaders((leaderRows ?? []) as Leader[], preview, staged => leaderIds.includes(staged.id))
  );

  const leaderMap = new Map(leaders.map(l => [l.id, l]));

  return rows.flatMap(row => {
    const leader = leaderMap.get(row.leader_id);
    return leader ? [{ clip: clipFromPublicRow(row), leader }] : [];
  });
}

// ── Year pages ────────────────────────────────────────

// The public leaders who took part in a given year, as leader cards.
export async function getYearLeaders(year: number): Promise<LeaderWithTopics[]> {
  const [leaders, publicClips] = await Promise.all([
    getLeadersWithTopics(),
    getStagedPreview().then(getPublicClipRows),
  ]);

  return leaders.filter(leader => {
    const clipYears = publicClips.filter(clip => clip.leader_id === leader.id).map(clip => clip.event_year);
    return leaderYears(leader.cohort, clipYears).includes(year);
  });
}

// ── All topics (for nav, footer) ──────────────────────

export async function getAllTopics(): Promise<Topic[]> {
  const { data } = await supabase
    .from('cincy_voices_topics')
    .select('*')
    .order('sort_order');

  return data ?? [];
}

// ── Homepage B-roll videos ────────────────────────────

export async function getBrollPlaybackIds(): Promise<string[]> {
  const { data } = await supabase
    .from('cincy_voices_segments')
    .select('mux_playback_id, leader_id')
    .not('mux_playback_id', 'is', null)
    .neq('source_id', LIVE_STREAM_SOURCE_ID)
    .neq('usage_rights', WITHHELD)
    .gte('clip_quality_score', 5)
    .lt('clip_quality_score', 10)
    .gt('duration_ms', 15000)
    .order('clip_quality_score', { ascending: false })
    .limit(30);

  if (!data?.length) return [];

  // Dedupe by leader to get visual variety, pick top clip per leader
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const row of data) {
    if (!seen.has(row.leader_id) && row.mux_playback_id) {
      seen.add(row.leader_id);
      ids.push(row.mux_playback_id);
    }
  }
  return ids;
}

// ── Global stats ─────────────────────────────────────

export async function getGlobalStats(): Promise<{ leaders: number; clips: number; quotes: number; topics: number }> {
  const preview = await getStagedPreview();
  const [leaders, clips, quotes, topics, quotesFromClips, publicClips, publicQuotes] = await Promise.all([
    supabase.from('cincy_voices_leaders').select('id', { count: 'exact', head: true }),
    supabase.from('cincy_voices_segments').select('id', { count: 'exact', head: true }).not('mux_playback_id', 'is', null).neq('source_id', LIVE_STREAM_SOURCE_ID).neq('usage_rights', WITHHELD).gte('clip_quality_score', 5),
    supabase.from('cincy_voices_quotes').select('id', { count: 'exact', head: true }),
    supabase.from('cincy_voices_topics').select('id', { count: 'exact', head: true }),
    supabase.from('cincy_voices_quotes').select('id, segment_id').not('segment_id', 'is', null),
    getPublicClipRows(preview),
    supabase.from('cincy_voices_public_quotes').select('id', { count: 'exact', head: true }),
  ]);

  // In the preview, everyone the go-live makes public is counted too.
  let newLeaders = 0;
  if (preview?.leaders.length) {
    const { data: liveLeaders } = await supabase.from('cincy_voices_leaders').select('id');
    const live = new Set((liveLeaders ?? []).map(l => l.id as string));
    newLeaders = preview.leaders.filter(leader => !live.has(leader.id)).length;
  }

  // A quote taken from a withheld clip is not shown, so it is not counted
  const linked = quotesFromClips.data ?? [];
  const shownLinked = visibleQuotes(linked, await getShowableSegmentIds(linked.map(q => q.segment_id)));
  const hiddenQuotes = linked.length - shownLinked.length;

  // A staged quote is never live yet: its future ID is used once, and leaves the preview when
  // it goes live. So the staged ones simply add to the live count.
  const newerQuotes = (publicQuotes.count ?? 0) + (preview?.quotes.length ?? 0);

  return {
    leaders: (leaders.count ?? 0) + newLeaders,
    clips: (clips.count ?? 0) + publicClips.length,
    quotes: Math.max(0, (quotes.count ?? 0) - hiddenQuotes) + newerQuotes,
    topics: topics.count ?? 0,
  };
}

// ── Featured quotes (for homepage ticker) ─────────────

// How many quotes the ticker runs through.
const TICKER_QUOTES = 20;

// Quotes for the homepage ticker, from everyone on the site: from each person at most as many
// as a profile shows (the 2026 ones first, then the 2025 ones in the order they were entered),
// with the same rules (a withheld clip's quotes stay hidden), of a length that reads well in the
// ticker. One person at a time, a different mix each day, so the people whose quotes were
// entered first are not always the ones shown.
export async function getFeaturedQuotes(): Promise<{ quote_text: string; leader_name: string; leader_slug: string }[]> {
  const preview = await getStagedPreview();
  const [{ data: older }, { data: newerLive, error: newerError }] = await Promise.all([
    supabase
      .from('cincy_voices_quotes')
      .select('id, quote_text, leader_id, segment_id, created_at')
      .order('created_at'),
    supabase
      .from('cincy_voices_public_quotes')
      .select(PUBLIC_QUOTE_COLUMNS)
      .order('display_order')
      .order('published_at'),
  ]);

  // Each person's 2025 quotes as their profile reads them: the first rows, up to the limit
  const olderByLeader = new Map<string, Quote[]>();
  for (const quote of (older ?? []) as Quote[]) {
    const list = olderByLeader.get(quote.leader_id) ?? [];
    if (list.length < PROFILE_QUOTE_LIMIT) list.push(quote);
    olderByLeader.set(quote.leader_id, list);
  }
  const firstOlder = Array.from(olderByLeader.values()).flat();
  const showable = await getShowableSegmentIds(firstOlder.map(q => q.segment_id));

  if (newerError) console.error('Could not read 2026 public quotes:', newerError.message);
  const live = (newerLive ?? []) as PublicQuoteRow[];
  const leaderIds = Array.from(new Set([
    ...Array.from(olderByLeader.keys()),
    ...live.map(q => q.leader_id),
    ...(preview?.quotes ?? []).map(q => q.leader_id),
  ]));
  if (!leaderIds.length) return [];

  const { data: leaders } = await supabase
    .from('cincy_voices_leaders')
    .select('id, name, slug')
    .in('id', leaderIds);

  // In the preview, a staged name or address replaces the live one.
  const staged = preview?.leaders ?? [];
  const leaderMap = new Map<string, { name: string; slug: string }>([
    ...(leaders ?? []).map(l => [l.id, l] as [string, { name: string; slug: string }]),
    ...staged.filter(l => leaderIds.includes(l.id)).map(l => [l.id, l] as [string, { name: string; slug: string }]),
  ]);

  // Only people on the site, and only what their profile shows
  const candidates = leaderIds.filter(id => leaderMap.has(id)).flatMap(leaderId => {
    const newer = mergeQuoteRows(live.filter(q => q.leader_id === leaderId), preview, leaderId);
    const olderShown = visibleQuotes(olderByLeader.get(leaderId) ?? [], showable);
    return profileQuotes(newer, olderShown).map(q => ({ id: q.id, leaderId, text: q.quote_text }));
  }).filter(q => q.text.length >= 40 && q.text.length <= 160);

  return rotateQuotes(candidates, dayKey(new Date()), TICKER_QUOTES).map(q => {
    const leader = leaderMap.get(q.leaderId)!;
    return { quote_text: q.text, leader_name: leader.name, leader_slug: leader.slug };
  });
}

// ── All slugs (for static params) ─────────────────────

export async function getAllLeaderSlugs(): Promise<string[]> {
  const { data } = await supabase
    .from('cincy_voices_leaders')
    .select('slug')
    .not('slug', 'is', null);

  return data?.map(l => l.slug).filter(Boolean) ?? [];
}

export async function getAllTopicSlugs(): Promise<string[]> {
  const { data } = await supabase
    .from('cincy_voices_topics')
    .select('slug');

  return data?.map(t => t.slug) ?? [];
}

// ── Vault ─────────────────────────────────────────────

export async function getLeaderVaultClips(leaderId: string): Promise<VaultSegment[]> {
  const { data: segments } = await supabase
    .from('cincy_voices_segments')
    .select('*')
    .eq('leader_id', leaderId)
    .not('mux_playback_id', 'is', null)
    .neq('source_id', LIVE_STREAM_SOURCE_ID)
    .gte('clip_quality_score', 5)
    .order('clip_quality_score', { ascending: false });

  if (!segments?.length) return [];

  const segmentIds = segments.map(s => s.id);
  const { data: threadItems } = await supabase
    .from('cincy_voices_thread_items')
    .select('segment_id, topic_id')
    .in('segment_id', segmentIds);

  const topicIds = Array.from(new Set((threadItems ?? []).map(ti => ti.topic_id)));
  const { data: topics } = await supabase
    .from('cincy_voices_topics')
    .select('id, slug, name, color')
    .in('id', topicIds);

  const topicMap = new Map((topics ?? []).map(t => [t.id, t]));
  const segmentTopicMap = new Map<string, { slug: string; name: string; color: string }>();
  (threadItems ?? []).forEach(ti => {
    if (!segmentTopicMap.has(ti.segment_id)) {
      const topic = topicMap.get(ti.topic_id);
      if (topic) segmentTopicMap.set(ti.segment_id, topic);
    }
  });

  // A segment either has its own Mux asset or points at the full session master.
  // We need the master ids to tell them apart, because offering a download of a
  // master hands the leader the whole session instead of their clip.
  const sourceIds = Array.from(new Set(segments.map(s => s.source_id)));
  const { data: sources } = await supabase
    .from('cincy_voices_sources')
    .select('id, mux_master_playback_id')
    .in('id', sourceIds);
  const masterIdBySource = new Map(
    (sources ?? []).map(src => [src.id, src.mux_master_playback_id])
  );

  return segments.map(s => {
    const topic = segmentTopicMap.get(s.id);
    const duration_ms = s.end_time_ms && s.start_time_ms
      ? s.end_time_ms - s.start_time_ms
      : null;
    const masterId = masterIdBySource.get(s.source_id) ?? null;
    return {
      ...s,
      topic_name: topic?.name ?? null,
      topic_slug: topic?.slug ?? null,
      topic_color: topic?.color ?? null,
      duration_ms,
      is_own_asset: Boolean(s.mux_playback_id) && s.mux_playback_id !== masterId,
    };
  });
}

export async function getLeaderSources(leaderId: string): Promise<VaultSource[]> {
  const { data: participations } = await supabase
    .from('cincy_voices_source_participants')
    .select('source_id')
    .eq('leader_id', leaderId);

  if (!participations?.length) return [];

  const sourceIds = participations.map(p => p.source_id);

  const { data: sources } = await supabase
    .from('cincy_voices_sources')
    .select('id, title, source_type, mux_master_playback_id, duration_seconds')
    .in('id', sourceIds)
    .not('mux_master_playback_id', 'is', null)
    .neq('source_type', 'livestream')
    .order('source_type');

  return (sources ?? []) as VaultSource[];
}

// One 2025 clip for its share page. That page is open to anyone with the address, so it
// follows the rule every public read follows: never a withheld clip. The clip must also
// belong to the leader the address names, so nobody's clip shows under another name.
export async function getSegmentById(segmentId: string, leaderId: string): Promise<VaultSegment | null> {
  const { data: segment } = await supabase
    .from('cincy_voices_segments')
    .select('*')
    .eq('id', segmentId)
    .eq('leader_id', leaderId)
    .not('mux_playback_id', 'is', null)
    .neq('source_id', LIVE_STREAM_SOURCE_ID)
    .neq('usage_rights', WITHHELD)
    .gte('clip_quality_score', 5)
    .single();

  if (!segment) return null;
  if (
    segment.trim_start_ms != null &&
    segment.trim_end_ms != null &&
    segment.trim_start_ms > segment.trim_end_ms
  ) {
    return null;
  }

  const { data: threadItem } = await supabase
    .from('cincy_voices_thread_items')
    .select('topic_id')
    .eq('segment_id', segmentId)
    .limit(1)
    .maybeSingle();

  let topic = null;
  if (threadItem?.topic_id) {
    const { data } = await supabase
      .from('cincy_voices_topics')
      .select('id, slug, name, color')
      .eq('id', threadItem.topic_id)
      .single();
    topic = data;
  }

  const duration_ms = segment.end_time_ms && segment.start_time_ms
    ? segment.end_time_ms - segment.start_time_ms
    : null;

  return {
    ...segment,
    topic_name: topic?.name ?? null,
    topic_slug: topic?.slug ?? null,
    topic_color: topic?.color ?? null,
    duration_ms,
  };
}
