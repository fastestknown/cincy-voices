// What the private preview adds to a page: the staged items, laid over what is live, so the
// owner sees the site as it will look after the next go-live (plan decisions 36 and 37), and a
// leader sees their own page that way (decision 40).
//
// Pure: no database, no environment, no Next.js, and type-only imports, so the tests load it
// directly. The database's preview function decides what is staged and who will be public; this
// only checks the shape of its answer and merges it.
import type { PreviewAudience } from './preview-token';
import type { Leader, PublicClipRow, PublicQuoteRow } from './types';

export type StagedPreview = {
  // Leader rows as the go-live will leave them: only people who will be public.
  leaders: Leader[];
  // Public clip rows the go-live will add, under their future IDs.
  clips: PublicClipRow[];
  // Public quote rows the go-live will add, under their future IDs.
  quotes: PublicQuoteRow[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isWhole = (value: unknown): value is number => Number.isInteger(value);

function isLeader(value: unknown, keys: string[]): value is Leader {
  return isObject(value) && hasExactKeys(value, keys)
    && isText(value.id) && isText(value.slug) && isText(value.name) && isText(value.cohort);
}

function isClip(value: unknown, keys: string[]): value is PublicClipRow {
  return isObject(value) && hasExactKeys(value, keys)
    && isText(value.id) && isText(value.leader_id) && isText(value.mux_playback_id)
    && isText(value.title) && isText(value.transcript) && isText(value.published_at)
    && (value.kind === 'solo' || value.kind === 'group')
    && isWhole(value.event_year) && isWhole(value.duration_ms) && isWhole(value.display_order)
    && (value.topic_id === null || isText(value.topic_id));
}

function isQuote(value: unknown, keys: string[]): value is PublicQuoteRow {
  return isObject(value) && hasExactKeys(value, keys)
    && isText(value.id) && isText(value.leader_id) && isText(value.published_at)
    && isText(value.quote_text) && value.quote_text.trim() !== ''
    && isWhole(value.event_year) && isWhole(value.display_order);
}

// The preview function's answer, or null if it is not exactly the expected shape: each leader
// with exactly the public leader columns, each clip with exactly the public clip columns, each
// quote with exactly the public quote columns (all comma-separated, as the site reads them). A
// wrong shape shows the owner an error instead of half a preview.
export function parseStagedPreview(
  value: unknown,
  leaderColumns: string,
  clipColumns: string,
  quoteColumns: string
): StagedPreview | null {
  if (!isObject(value) || !hasExactKeys(value, ['clips', 'leaders', 'quotes'])) return null;
  const { leaders, clips, quotes } = value;
  if (!Array.isArray(leaders) || !Array.isArray(clips) || !Array.isArray(quotes)) return null;
  const leaderKeys = leaderColumns.split(',').sort();
  const clipKeys = clipColumns.split(',').sort();
  const quoteKeys = quoteColumns.split(',').sort();
  if (!leaders.every(row => isLeader(row, leaderKeys)) || !clips.every(row => isClip(row, clipKeys))
    || !quotes.every(row => isQuote(row, quoteKeys))) return null;
  // Every clip and quote belongs to someone in the list, and nobody is listed twice.
  const ids = new Set(leaders.map(leader => leader.id));
  if (ids.size !== leaders.length || !clips.every(clip => ids.has(clip.leader_id))
    || !quotes.every(quote => ids.has(quote.leader_id))) return null;
  return { leaders, clips, quotes };
}

// What one leader's personal preview shows (decision 40): their own staged items and nothing
// else that is staged. A leader with nothing staged sees the live site.
export function onlyLeader(preview: StagedPreview, leaderId: string): StagedPreview {
  return {
    leaders: preview.leaders.filter(leader => leader.id === leaderId),
    clips: preview.clips.filter(clip => clip.leader_id === leaderId),
    quotes: preview.quotes.filter(quote => quote.leader_id === leaderId),
  };
}

// What a preview shows the person it is for: every staged item for the owner and the second
// reviewer, and only their own for a leader. The server applies it to the database's answer
// before any page reads it. Anything but the everyone audience is treated as a leader's, so an
// audience this does not know shows nothing staged rather than everything.
export function previewFor(preview: StagedPreview, audience: PreviewAudience): StagedPreview {
  if (audience.kind === 'all') return preview;
  return onlyLeader(preview, audience.leaderId);
}

// Leader rows with the preview laid over them. A staged row replaces the live row with the same
// ID. A staged row the live read did not return is added when `include` accepts it: a person
// who becomes public at the go-live. With no preview the rows come back untouched.
export function overlayLeaders<T extends Leader>(
  live: T[],
  preview: StagedPreview | null,
  include: (leader: Leader) => boolean = () => false
): Leader[] {
  if (!preview) return live;
  const staged = new Map(preview.leaders.map(leader => [leader.id, leader]));
  const seen = new Set<string>();
  const rows: Leader[] = live.map(row => {
    seen.add(row.id);
    return staged.get(row.id) ?? row;
  });
  for (const leader of preview.leaders) {
    if (!seen.has(leader.id) && include(leader)) rows.push(leader);
  }
  return rows;
}

// The order the database reads leaders in, for a list the preview has added to.
export function sortLeadersByName<T extends Pick<Leader, 'name'>>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

// The order the database reads public rows in: by place in the list, then by publication time.
function byPlace(a: { display_order: number; published_at: string }, b: { display_order: number; published_at: string }): number {
  return a.display_order - b.display_order || Date.parse(a.published_at) - Date.parse(b.published_at);
}

// Live clip rows plus the staged ones, in the order the database reads them. With no preview
// the rows come back untouched.
export function mergeClipRows(live: PublicClipRow[], preview: StagedPreview | null): PublicClipRow[] {
  if (!preview || !preview.clips.length) return live;
  const liveIds = new Set(live.map(row => row.id));
  return [...live, ...preview.clips.filter(clip => !liveIds.has(clip.id))].sort(byPlace);
}

// The same for one person's quotes: their live quote rows plus their staged ones, in the order
// the database reads them. With no staged quote of theirs the rows come back untouched.
export function mergeQuoteRows(live: PublicQuoteRow[], preview: StagedPreview | null, leaderId: string): PublicQuoteRow[] {
  const staged = (preview?.quotes ?? []).filter(quote => quote.leader_id === leaderId);
  if (!staged.length) return live;
  const liveIds = new Set(live.map(row => row.id));
  return [...live, ...staged.filter(quote => !liveIds.has(quote.id))].sort(byPlace);
}
