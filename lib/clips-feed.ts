// The clips feed: what one leader's public page already shows, in a shape another WWM app can read.
// Pure: no database, no environment. Imports types only, so tests can load it directly.
import { createHash } from 'node:crypto';
import type { Clip } from './clips';

export const CLIPS_FEED_VERSION = 1;

export type FeedLeader = { id: string; slug: string; name: string; role: string | null; company: string | null };

export type FeedClip = {
  id: string; // the same for as long as this clip is on the site
  version: string; // changes whenever the picture, the window, the title or the words change
  year: number;
  title: string | null; // 2026 clips have a title, 2025 clips do not
  transcript: string;
  durationSeconds: number;
  captionsInPicture: boolean; // false: show the transcript with the player
  posterUrl: string;
  embedUrl: string;
};

export type ClipsFeed = {
  feedVersion: typeof CLIPS_FEED_VERSION;
  leader: FeedLeader & { pageUrl: string };
  clips: FeedClip[];
};

const PLAYBACK_ID = /^[A-Za-z0-9]{10,}$/;
const seconds = (ms: number) => Math.round(ms) / 1000;

function feedClip(clip: Clip): FeedClip {
  const windowed = clip.trimStartMs != null && clip.trimEndMs != null && clip.trimEndMs > clip.trimStartMs;
  const start = windowed ? clip.trimStartMs! : 0;
  const posterAt = seconds(start + Math.min(2000, clip.durationMs / 2));
  const embedUrl =
    `https://player.mux.com/${clip.playbackId}` +
    (windowed ? `?asset-start-time=${seconds(start)}&asset-end-time=${seconds(clip.trimEndMs!)}` : '');
  const shown = { title: clip.title, transcript: clip.text, durationSeconds: seconds(clip.durationMs), embedUrl };
  return {
    id: clip.id,
    version: createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16),
    year: clip.eventYear,
    title: clip.title,
    transcript: clip.text,
    durationSeconds: shown.durationSeconds,
    captionsInPicture: clip.origin === 'public_clip',
    posterUrl: `https://image.mux.com/${clip.playbackId}/thumbnail.jpg?time=${posterAt}&width=640`,
    embedUrl,
  };
}

/**
 * Clips that play inside a full session video are left out: their video ID opens the whole session,
 * and what was cleared is the clip.
 */
export function clipsFeed(leader: FeedLeader, clips: Clip[], sessionVideoIds: Set<string>, siteUrl: string): ClipsFeed {
  return {
    feedVersion: CLIPS_FEED_VERSION,
    leader: {
      id: leader.id,
      slug: leader.slug,
      name: leader.name,
      role: leader.role,
      company: leader.company,
      pageUrl: `${siteUrl}/leaders/${leader.slug}`,
    },
    clips: clips
      .filter(clip => PLAYBACK_ID.test(clip.playbackId) && !sessionVideoIds.has(clip.playbackId))
      .map(feedClip),
  };
}
