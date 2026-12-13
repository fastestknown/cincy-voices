// Wording the site owner approves line by line: the gathering pages, the homepage, the
// directory, the class-size lines, and the labels on profiles and topic pages.
//
// Since the site owner's direction of 2026-12-13 the site is about the leaders, not the yearly classes:
// a year is a detail of when something was recorded, never a heading over people. Lines marked
// "draft, 2026-12-13" are new with that rework and wait for the owner's read.
//
// Each entry matches one row of the project's copy sheet. Until the owner approves that sheet
// these lines are drafts, and nothing that uses them is deployed.
//
// "first" is the wording the site has today, copied character for character. "multi" is what
// the same place says once a leader from a later year is public.
//
// Pure: no imports, so tests and scripts can load it directly.

export const EVENT_YEARS = [2025, 2026] as const;
export type EventYear = (typeof EVENT_YEARS)[number];

export const VENUE = 'Cincinnati Podcast Studio';

// ── The gatherings ────────────────────────────────────

/** The day of each gathering, for the archive pages and as a detail on clips (draft, 2026-12-13). */
export const GATHERINGS: Record<EventYear, { date: string; month: string }> = {
  2025: { date: 'September 18, 2025', month: 'September 2025' },
  2026: { date: 'September 30, 2026', month: 'September 2026' },
};

/** "Recorded September 2026", or the bare year for a year with no gathering listed. */
export function recordedIn(year: number): string {
  const gathering = (GATHERINGS as Record<number, { month: string } | undefined>)[year];
  return `Recorded ${gathering ? gathering.month : year}`;
}

// ── Gathering pages (/2025, /2026) ────────────────────

// Each page is the archive of one day: what happened and who recorded. Not a class.
export interface YearPageCopy {
  /** Browser tab and search result title. The layout adds the site name. */
  metaTitle: string;
  metaDescription: string;
  /** Small label above the heading. */
  eyebrow: string;
  heading: string;
  /** Paragraph under the heading. */
  intro: string;
  /** Heading above that year's public leaders. */
  leadersHeading: string;
}

export const YEAR_PAGE_COPY: Record<EventYear, YearPageCopy> = {
  2025: {
    metaTitle: 'The Gathering of September 18, 2025',
    metaDescription:
      'On September 18, 2025, seventeen fractional leaders gathered at Cincinnati Podcast Studio and talked on camera. Watch the clips.',
    eyebrow: 'THE GATHERINGS',
    heading: 'September 18, 2025',
    intro:
      'On September 18, 2025, seventeen fractional leaders gathered at Cincinnati Podcast Studio and talked on camera. No scripts, no teleprompters, no pitches.',
    leadersHeading: 'Who Recorded That Day',
  },
  2026: {
    metaTitle: 'The Gathering of September 30, 2026',
    metaDescription:
      'On September 30, 2026, fractional leaders recorded solo clips and group conversations at Cincinnati Podcast Studio. Watch the clips.',
    eyebrow: 'THE GATHERINGS',
    heading: 'September 30, 2026',
    intro:
      'On September 30, 2026, fractional leaders recorded solo clips and group conversations at Cincinnati Podcast Studio. People appear here a few at a time, after they have seen their own clips.',
    leadersHeading: 'Who Recorded That Day',
  },
};

export const YEAR_PAGE_SHARED_COPY = {
  /** Link from one gathering page to the other. */
  otherYearLink: (year: EventYear) => `See the ${GATHERINGS[year].date} gathering`,
  /** Closing invitation. The heading is fixed wording from the approved spec. */
  futureHeading: 'Interested in a future round?',
  futureBody: "If you lead a fractional practice and might want to take part, we'd like to get to know you.",
  /** Goes to /connect. */
  futureLink: 'Tell us about your practice',
};

// ── Homepage ──────────────────────────────────────────

export const HOME_COPY = {
  /** Last sentence of the paragraph under the origin heading. */
  classSize: {
    first: 'We spent one day with 17 of them and hit record.',
    /** Draft, 2026-12-13. */
    multi: 'Each year we spend a day with some of them and hit record.',
  },
  /** The few leaders the homepage shows, a different few each day (draft, 2026-12-13). */
  leaders: {
    eyebrow: 'THE LEADERS',
    heading: 'Meet a Few of Them',
    note: 'A different few each day.',
    searchLabel: 'Search the leaders',
    searchPlaceholder: 'Name, role or company',
    searchButton: 'Search',
    /** Shown only when what people help with is on record. */
    needHeading: 'What do you need help with?',
    seeAll: (count: number) => `See all ${count} leaders`,
  },
};

// ── Directory (/leaders) ──────────────────────────────

/** Draft, 2026-12-13. */
export const DIRECTORY_COPY = {
  searchLabel: 'Search the leaders',
  searchPlaceholder: 'Name, role or company',
  topicLabel: 'What they talk about',
  allTopics: 'All topics',
  /** Shown only when what people help with is on record. */
  focusLabel: 'What they help with',
  allFocus: 'Anything',
  orderLabel: 'Order',
  orderDaily: "Today's mix",
  orderAZ: 'A to Z',
  orderNote: 'The mix changes every day, so no one is always first.',
  count: (shown: number, total: number) => (shown === total ? `${total} leaders` : `${shown} of ${total} leaders`),
  empty: 'No one matches that yet. Try another word, or clear the filters.',
  clear: 'Clear filters',
};

// ── About page ────────────────────────────────────────

export const ABOUT_COPY = {
  /** `count` is the number of public leaders across both years, as shown under "Leaders Captured". */
  metaDescription: {
    first: 'One day. Seventeen leaders. Real conversations about fractional leadership in Cincinnati.',
    multi: (count: number) => `Two days. ${count} leaders. Real conversations about fractional leadership in Cincinnati.`,
  },
  /** Main heading: a plain lead, then the rest in the highlight colour. */
  heading: {
    first: { lead: 'One day.', rest: 'Seventeen leaders. Real conversations.' },
    multi: (count: number) => ({ lead: 'Two days.', rest: `${count} leaders. Real conversations.` }),
  },
  /**
   * First sentence of "The Day". The venue sits in bold between the two parts, and the rest of
   * the paragraph ("About their clients, ...") follows unchanged.
   */
  gathering: {
    first: {
      before: 'On one day at',
      venue: VENUE,
      after: ', seventeen fractional leaders gathered and did something simple: they talked.',
    },
    multi: {
      before: 'On one day at',
      venue: VENUE,
      after: ' in 2025, and again in 2026, fractional leaders gathered and did something simple: they talked.',
    },
  },
};

// ── Leader profile ────────────────────────────────────

export const PROFILE_COPY = {
  copyLink: {
    label: 'Copy profile link',
    /** Shown in place of the label after a successful copy. */
    done: 'Link copied',
    /** Shown if the browser refuses to copy. */
    failed: "Couldn't copy. The link is in your address bar.",
  },
  /** Label of the fold-out under each 2026 clip that holds its words as text. */
  transcriptLabel: 'Transcript',
  /** Heading over each gathering's clips, for someone with clips from more than one (draft, 2026-12-13). */
  clipYearHeading: recordedIn,
  /** People who recorded the same 2025 episode. The wording the site has today. */
  recordedTogether: {
    eyebrow: 'CONNECTIONS',
    heading: 'Also in the Conversation',
    line: (source: string) => `Appeared together in ${source}`,
  },
  /**
   * People whose clips are on the same topics (draft, 2026-12-13). It says no more than that:
   * nothing here may suggest they know or vouch for each other.
   */
  sameTopics: {
    eyebrow: 'KEEP EXPLORING',
    heading: 'Talks About the Same Things',
    line: (topics: string[]) =>
      `Also talks about ${topics.length > 1 ? `${topics.slice(0, -1).join(', ')} and ${topics[topics.length - 1]}` : topics[0] ?? ''}`,
  },
};

// ── Topic page ────────────────────────────────────────

export const TOPIC_COPY = {
  /** The group of 2026 clips shown after the 2025 conversation. Each clip carries its own year. */
  yearGroup: {
    /** Draft, 2026-12-13. */
    eyebrow: 'MORE VOICES',
    heading: 'The Conversation Continues',
  },
  /** Under the few voices a topic page shows, when there are more (draft, 2026-12-13). */
  voicesAll: (count: number) => `See all ${count} in the directory`,
};

// ── Footer ────────────────────────────────────────────

/** Draft, 2026-12-13. The links read as each gathering's date. */
export const FOOTER_COPY = {
  gatheringsLead: 'The gatherings:',
};

// ── Private preview ───────────────────────────────────

/** The line at the foot of every page of the private preview (plan decisions 37 and 40). */
export const PREVIEW_COPY = {
  /** The owner's and the colleague's preview, which shows everything staged. */
  everyone: 'Preview: the site as it will look after the next go-live. Visitors still see the live site.',
  everyoneError: 'Preview is on, but the staged items could not be loaded. Visitors still see the live site.',
  /** A leader's own preview, which shows only their staged items. Leaders read these two lines. */
  leader: "This is your private preview: your page as it will look once it's live. Nothing new here is public yet.",
  leaderError: "Your preview couldn't load just now. Please try your link again in a little while.",
  leave: 'Leave preview',
};
