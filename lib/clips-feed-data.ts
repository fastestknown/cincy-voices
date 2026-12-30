// Reads one leader's feed with the site's public key, so it can only ever return what the public
// site may show. It never imports the private preview (lib/staged-preview.ts), and a read that
// fails is an error here, never an empty list.
import { supabase } from './supabase';
import { PUBLIC_CLIP_COLUMNS, clipsFromSources } from './clips';
import { clipsFeed } from './clips-feed';
import type { ClipsFeed, FeedLeader } from './clips-feed';
import { SITE } from './constants';
import { showsVideo } from './video-opt-out';
import type { PublicClipRow, Segment } from './types';

// The page's own rule for which 2025 clips show: getLeaderSegments in lib/queries.ts, line for line.
// tests/clips-feed.test.mjs fails if the two ever differ. It is repeated here, not shared, so that
// file and the test that guards its withheld filter stay as they are.
const LIVE_STREAM_SOURCE_ID = '4a9daf4b-35ff-4529-b72d-7ced6245ffdb';
const WITHHELD = 'withheld';

function leaderSegmentsQuery(leaderId: string) {
  return supabase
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
}

export type FeedResult = { status: 'ok'; feed: ClipsFeed } | { status: 'not_found' } | { status: 'unavailable' };

export async function readClipsFeed(slug: string): Promise<FeedResult> {
  const leader = await supabase.from('cincy_voices_leaders').select('id,slug,name,role,company').eq('slug', slug).maybeSingle();
  if (leader.error) return unavailable('leader', leader.error.message);
  if (!leader.data) return { status: 'not_found' };
  const row = leader.data as FeedLeader;
  // Someone who asked that their videos not be shown gets an empty feed, as the page shows none.
  if (!showsVideo(row.id)) return { status: 'ok', feed: clipsFeed(row, [], new Set(), SITE.url) };

  const [segments, publicClips, sessions] = await Promise.all([
    leaderSegmentsQuery(row.id),
    supabase.from('cincy_voices_public_clips').select(PUBLIC_CLIP_COLUMNS).eq('leader_id', row.id).order('display_order').order('published_at'),
    supabase.from('cincy_voices_sources').select('mux_master_playback_id').not('mux_master_playback_id', 'is', null),
  ]);
  if (segments.error) return unavailable('2025 clips', segments.error.message);
  if (publicClips.error) return unavailable('2026 clips', publicClips.error.message);
  if (sessions.error) return unavailable('sessions', sessions.error.message);

  const clips = clipsFromSources((segments.data ?? []) as Segment[], (publicClips.data ?? []) as PublicClipRow[]);
  const sessionVideoIds = new Set((sessions.data ?? []).map(source => source.mux_master_playback_id as string));
  return { status: 'ok', feed: clipsFeed(row, clips, sessionVideoIds, SITE.url) };
}

function unavailable(what: string, message: string): FeedResult {
  console.error(`Clips feed: could not read ${what}:`, message);
  return { status: 'unavailable' };
}
