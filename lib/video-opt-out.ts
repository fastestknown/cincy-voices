// People who asked that their videos not be shown on the public site. Their quotes, bio and
// topics stay. Pure: no database, no environment, so tests and the clips feed can load it.
//
// Amy Sheehy asked on 2026-12-19 to keep her quotes and drop her videos.
const NO_VIDEO_LEADER_IDS: ReadonlySet<string> = new Set([
  'd1c3bdea-adc5-438a-b5be-35e321a10523', // Amy Sheehy
]);

// The same list as a PostgREST "in" value, for counts read in the database.
export const NO_VIDEO_LEADER_IN = `(${Array.from(NO_VIDEO_LEADER_IDS).join(',')})`;

// False for someone whose videos are not shown anywhere public.
export function showsVideo(leaderId: string | null | undefined): boolean {
  return !leaderId || !NO_VIDEO_LEADER_IDS.has(leaderId);
}

// Keeps only the rows whose leader's videos may be shown.
export function withVideoShown<T extends { leader_id: string }>(rows: T[]): T[] {
  return rows.filter(row => showsVideo(row.leader_id));
}

// A leader's hover clip is a video, so it goes for someone whose videos are not shown.
// The lead quote is words, so it stays.
export function withoutHiddenHoverClip<T extends { id: string; micro_clip_url?: string | null }>(leaders: T[]): T[] {
  return leaders.map(leader => (showsVideo(leader.id) || !leader.micro_clip_url ? leader : { ...leader, micro_clip_url: null }));
}
