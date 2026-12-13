// The scale test: the site's directory, homepage and profiles with about a hundred made-up people,
// to judge how they hold up at three or four times today's size (the site owner's direction, 2026-12-13).
//
// Everyone here is obviously fake: "Sample Leader 041", placeholder text, gray boxes instead of
// pictures and clips. No real person's name, words, picture or clip, and never mixed into the
// real pages: the scale test has its own pages under /scale-test, which exist only on a
// developer's computer (scaleTestEnabled), never in a build that is deployed.
//
// The made-up people also have what the real data does not yet: what they help with, who they
// serve, and who vouches for whom. That shows what collecting those facts would add, before
// anyone is asked for them.
//
// Pure: imports types only, so tests load it directly.
import type { DirectoryLeader, DirectoryTopic } from './directory';

/** On only with CV_SCALE_TEST=1, under `next dev`, and never on Vercel. */
export function scaleTestEnabled(env: Record<string, string | undefined>): boolean {
  return env.CV_SCALE_TEST === '1' && env.NODE_ENV === 'development' && !env.VERCEL && !env.VERCEL_ENV;
}

export const SCALE_TEST_BASE = '/scale-test';
export const SCALE_TEST_PEOPLE = 100;

// The site's seven themes. They are not about anyone, so the test uses the real ones.
export const SCALE_TEST_TOPICS = [
  { slug: 'trust-relationships', name: 'Trust & Relationships', color: '#7a9e7e' },
  { slug: 'origin-stories', name: 'Origin Stories', color: '#c4724e' },
  { slug: 'client-impact', name: 'Client Impact', color: '#d4a843' },
  { slug: 'culture-people', name: 'Culture & People', color: '#5b8ba0' },
  { slug: 'fractional-model', name: 'The Fractional Model', color: '#c94c60' },
  { slug: 'growth-change', name: 'Growth & Change', color: '#6b4c6e' },
  { slug: 'collaboration', name: 'Collaboration', color: '#b0884c' },
];

// What people help with, and who they serve. Placeholder lists: the real ones would come from
// the leaders themselves.
export const SCALE_TEST_FOCUS = ['Finance', 'People & HR', 'Sales & Growth', 'Marketing', 'Operations', 'Technology', 'Legal', 'Strategy'];
export const SCALE_TEST_SERVES = ['Manufacturing', 'Professional services', 'Healthcare', 'Nonprofits', 'Software', 'Family businesses', 'Retail'];

export interface ScaleTestPerson extends DirectoryLeader {
  number: number;
  bio: string;
  serves: string[];
  quotes: { id: string; text: string }[];
  /** A made-up episode they recorded, shared with a few others. */
  episode: string;
  /** IDs of the people they vouch for. Made up. */
  vouchesFor: string[];
}

export interface ScaleTest {
  people: ScaleTestPerson[];
  topics: typeof SCALE_TEST_TOPICS;
  focusOptions: string[];
}

// A small, fixed random source, so the test looks the same every time it runs.
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(next: () => number, list: readonly T[], howMany: number): T[] {
  const pool = [...list];
  const out: T[] = [];
  while (out.length < howMany && pool.length) out.push(pool.splice(Math.floor(next() * pool.length), 1)[0]);
  return out;
}

export function makeScaleTest(count = SCALE_TEST_PEOPLE): ScaleTest {
  const next = random(20261213);
  const people: ScaleTestPerson[] = [];
  for (let n = 1; n <= count; n++) {
    const number = String(n).padStart(3, '0');
    const topics: DirectoryTopic[] = pick(next, SCALE_TEST_TOPICS, 1 + Math.floor(next() * 5))
      .map(topic => ({ ...topic, count: 1 + Math.floor(next() * 6) }))
      .sort((a, b) => b.count - a.count);
    people.push({
      number: n,
      id: `scale-${number}`,
      slug: `sample-leader-${number}`,
      name: `Sample Leader ${number}`,
      roleLine: `Sample role, Sample Firm ${number}`,
      photo: null,
      photoPosition: '50% 50%',
      microClipUrl: null,
      topics,
      focus: pick(next, SCALE_TEST_FOCUS, 1 + Math.floor(next() * 2)),
      href: `${SCALE_TEST_BASE}/leaders/sample-leader-${number}`,
      bio: `Placeholder bio for Sample Leader ${number}. A real leader's own summary of their work goes here.`,
      serves: pick(next, SCALE_TEST_SERVES, 1 + Math.floor(next() * 2)),
      quotes: [1, 2].map(k => ({ id: `scale-${number}-q${k}`, text: `Placeholder quote ${k} from Sample Leader ${number}. Their own words would go here.` })),
      episode: `Sample Episode ${Math.ceil(n / 5)}`,
      vouchesFor: [],
    });
  }
  // A few made-up "vouches for" links each, never to themselves.
  for (const person of people) {
    const others = people.filter(other => other.id !== person.id);
    person.vouchesFor = pick(next, others, Math.floor(next() * 4)).map(other => other.id);
  }
  return { people, topics: SCALE_TEST_TOPICS, focusOptions: SCALE_TEST_FOCUS };
}
