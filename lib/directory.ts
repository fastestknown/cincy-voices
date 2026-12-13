// The site as a directory of people, built to stay easy to use at a hundred people or more
// (the site owner's direction of 2026-12-13: a site about the leaders, not the yearly classes).
//
//   toDirectoryLeader(...)  one person as the directory, the homepage and profiles show them
//   dayKey, dailyOrder      a fair order: different every day, the same all day
//   byLastName              the "A to Z" order
//   filterLeaders(...)      search by name, role or company; filter by topic or by what they do
//   sameTopics(...)         the people who talk most about the same topics as someone
//   rotateQuotes(...)       quotes for the homepage, one person at a time, a different mix each day
//
// Only relationships on record are shown. "Talks about the same things" says no more than that
// both people have clips on the same topics. It never implies that anyone knows, trusts or has
// worked with anyone else.
//
// Pure: imports types only, so tests load it directly.
import type { LeaderWithTopics } from './types';

export interface DirectoryTopic {
  slug: string;
  name: string;
  color: string;
  /** How many of their clips and quotes are on this topic. */
  count: number;
}

export interface DirectoryLeader {
  id: string;
  slug: string;
  name: string;
  /** "Role, Company", or whichever of the two is set, or ''. */
  roleLine: string;
  /** The picture's address, or null for a plain gray box (the scale test's placeholder people). */
  photo: string | null;
  /** CSS object-position for the picture. */
  photoPosition: string;
  /** The short silent clip a card plays on hover, when there is one. */
  microClipUrl: string | null;
  /** The topics they talk about, most-talked-about first. */
  topics: DirectoryTopic[];
  /** What they help with. Empty for real people until it is on record. */
  focus: string[];
  /** Their profile page. */
  href: string;
}

// "Role, Company", or whichever is set, as on the leader cards.
export function roleLine(leader: { role: string | null; company: string | null }): string {
  return [leader.role, leader.company].filter(Boolean).join(', ');
}

// One person as the directory shows them. The picture is passed in, because where it lives is
// the page's business (lib/headshots.ts), and the scale test has none.
export function toDirectoryLeader(
  leader: LeaderWithTopics,
  picture: { photo: string | null; photoPosition: string },
  hrefBase = '/leaders'
): DirectoryLeader {
  const topics = leader.topic_tags
    .map((tag, place) => ({ tag, place }))
    .sort((a, b) => b.tag.count - a.tag.count || a.place - b.place)
    .map(({ tag }) => ({ slug: tag.slug, name: tag.name, color: tag.color, count: tag.count }));
  return {
    id: leader.id,
    slug: leader.slug,
    name: leader.name,
    roleLine: roleLine(leader),
    photo: picture.photo,
    photoPosition: picture.photoPosition,
    microClipUrl: leader.micro_clip_url ?? null,
    topics,
    focus: [],
    href: `${hrefBase}/${leader.slug}`,
  };
}

// ── A fair order ─────────────────────────────────────────

// The calendar day in Cincinnati, as YYYY-MM-DD. The order changes when this does.
export function dayKey(date: Date, timeZone = 'America/New_York'): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// A well-mixed 32-bit hash of a string (FNV-1a, then a final mix), so nearby seeds give
// unrelated orders.
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// Everyone, in an order set by the seed alone: the same seed always gives the same order,
// whatever order the list came in, and a new seed (a new day) gives a new one. So nobody is
// always first, and the alphabet decides nothing.
export function dailyOrder<T>(items: readonly T[], keyOf: (item: T) => string, seed: string): T[] {
  return items
    .map(item => ({ item, key: keyOf(item), rank: hash32(`${seed}|${keyOf(item)}`) }))
    .sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
}

// The last word of the name, for "A to Z". Ties fall back to the whole name.
function lastName(name: string): string {
  const words = name.trim().split(/\s+/);
  return words[words.length - 1] ?? '';
}

export function byLastName(a: { name: string }, b: { name: string }): number {
  return lastName(a.name).localeCompare(lastName(b.name), 'en', { sensitivity: 'base' })
    || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
}

// ── Search and filters ───────────────────────────────────

export interface DirectoryFilter {
  /** Words typed into the search box. */
  query: string;
  /** A topic slug, or null for all topics. */
  topic: string | null;
  /** One of the "what they help with" areas, or null for all. */
  focus: string | null;
}

export const NO_FILTER: DirectoryFilter = { query: '', topic: null, focus: null };

// Lower case, without accents, with single spaces: "Renée" finds "Renee".
export function normalize(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Every word typed must appear in the name or the role line.
export function matchesFilter(leader: DirectoryLeader, filter: DirectoryFilter): boolean {
  if (filter.topic && !leader.topics.some(topic => topic.slug === filter.topic)) return false;
  if (filter.focus && !leader.focus.includes(filter.focus)) return false;
  const words = normalize(filter.query).split(' ').filter(Boolean);
  if (!words.length) return true;
  const haystack = normalize(`${leader.name} ${leader.roleLine}`);
  return words.every(word => haystack.includes(word));
}

export function filterLeaders(leaders: readonly DirectoryLeader[], filter: DirectoryFilter): DirectoryLeader[] {
  return leaders.filter(leader => matchesFilter(leader, filter));
}

// ── Talks about the same things ──────────────────────────

export interface SameTopicsMatch {
  leader: DirectoryLeader;
  /** The topics both talk about, the ones both talk about most first. */
  shared: DirectoryTopic[];
}

function cosine(a: DirectoryTopic[], b: DirectoryTopic[]): number {
  const counts = new Map(b.map(topic => [topic.slug, topic.count]));
  let dot = 0;
  for (const topic of a) dot += topic.count * (counts.get(topic.slug) ?? 0);
  const norm = (list: DirectoryTopic[]) => Math.sqrt(list.reduce((sum, topic) => sum + topic.count * topic.count, 0));
  const scale = norm(a) * norm(b);
  return scale === 0 ? 0 : dot / scale;
}

// The people whose clips cover the same topics as this person's, in about the same measure.
// Nobody with no topic in common, and nobody in `exclude` (shown elsewhere on the profile).
// Equal matches are ordered by the day, so the same few are not always shown.
export function sameTopics(
  person: DirectoryLeader,
  everyone: readonly DirectoryLeader[],
  options: { seed: string; limit?: number; exclude?: ReadonlySet<string> }
): SameTopicsMatch[] {
  const { seed, limit = 6, exclude = new Set<string>() } = options;
  const mine = new Map(person.topics.map(topic => [topic.slug, topic]));
  const candidates = everyone
    .filter(other => other.id !== person.id && !exclude.has(other.id))
    .map(other => {
      const shared = other.topics
        .filter(topic => mine.has(topic.slug))
        .map(topic => ({ topic: mine.get(topic.slug)!, both: Math.min(topic.count, mine.get(topic.slug)!.count) }))
        .sort((a, b) => b.both - a.both || person.topics.indexOf(a.topic) - person.topics.indexOf(b.topic))
        .map(({ topic }) => topic);
      return { leader: other, shared, score: cosine(person.topics, other.topics) };
    })
    .filter(match => match.shared.length > 0);

  const dayRank = new Map(dailyOrder(candidates, match => match.leader.id, `same-topics|${person.id}|${seed}`)
    .map((match, place) => [match.leader.id, place]));
  return candidates
    .sort((a, b) => b.score - a.score || dayRank.get(a.leader.id)! - dayRank.get(b.leader.id)!)
    .slice(0, limit)
    .map(({ leader, shared }) => ({ leader, shared }));
}

// ── Homepage quotes ──────────────────────────────────────

// One quote from each person in turn, people in the day's order, so a long run of quotes from a
// few people never crowds out everyone else. Their own quotes rotate by day too.
export function rotateQuotes<T extends { id: string; leaderId: string }>(quotes: readonly T[], seed: string, limit: number): T[] {
  const byPerson = new Map<string, T[]>();
  for (const quote of dailyOrder(quotes, q => q.id, `quotes|${seed}`)) {
    const list = byPerson.get(quote.leaderId);
    if (list) list.push(quote);
    else byPerson.set(quote.leaderId, [quote]);
  }
  const people = dailyOrder(Array.from(byPerson.keys()), id => id, `quote-people|${seed}`);
  const out: T[] = [];
  for (let round = 0; out.length < limit; round++) {
    let added = false;
    for (const person of people) {
      const quote = byPerson.get(person)![round];
      if (!quote) continue;
      out.push(quote);
      added = true;
      if (out.length === limit) break;
    }
    if (!added) break;
  }
  return out;
}
