// Wording the site owner approves line by line: the year pages, the homepage strip, the
// class-size lines, and the new labels on profiles and topic pages.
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

// ── Year pages ────────────────────────────────────────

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
    metaTitle: 'The Class of 2025',
    metaDescription:
      'On September 18, 2025, seventeen fractional leaders gathered at Cincinnati Podcast Studio and talked on camera. Watch the clips.',
    eyebrow: 'THE CLASS OF 2025',
    heading: 'One day in September 2025.',
    intro:
      'On September 18, 2025, seventeen fractional leaders gathered at Cincinnati Podcast Studio and talked on camera. No scripts, no teleprompters, no pitches.',
    leadersHeading: 'Meet the 2025 Voices',
  },
  2026: {
    metaTitle: 'The Class of 2026',
    metaDescription:
      'On September 30, 2026, fractional leaders recorded solo clips and group conversations at Cincinnati Podcast Studio. Meet the class of 2026.',
    eyebrow: 'THE CLASS OF 2026',
    heading: 'One day in September 2026.',
    intro:
      'On September 30, 2026, fractional leaders recorded solo clips and group conversations at Cincinnati Podcast Studio. People appear here a few at a time, after they have seen their own clips.',
    leadersHeading: 'Meet the 2026 Voices',
  },
};

export const YEAR_PAGE_SHARED_COPY = {
  /** Link from one year page to the other. */
  otherYearLink: (year: number) => `Meet the class of ${year}`,
  /** Closing invitation. The heading is fixed wording from the approved spec. */
  futureHeading: 'Interested in a future round?',
  futureBody: "If you lead a fractional practice and might want to take part, we'd like to get to know you.",
  /** Goes to /connect. */
  futureLink: 'Tell us about your practice',
};

// ── Homepage ──────────────────────────────────────────

export const HOME_COPY = {
  /** Slim strip, shown only once a 2026 leader is public. The link goes to /2026. */
  yearStrip: {
    text: 'Conversations from September 30, 2026 have started to arrive.',
    link: 'Meet the class of 2026',
  },
  /** Last sentence of the paragraph under the origin heading. */
  classSize: {
    first: 'We spent one day with 17 of them and hit record.',
    multi: 'We spent one day with 17 of them in 2025, another with the 2026 class, and hit record both times.',
  },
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
  /** The row of other 2026 leaders on the profile of someone new in 2026. */
  classRow: {
    eyebrow: 'THE CLASS OF 2026',
    heading: 'Also There That Day',
  },
};

// ── Topic page ────────────────────────────────────────

export const TOPIC_COPY = {
  /** The group of 2026 clips shown after the 2025 conversation. */
  yearGroup: {
    eyebrow: 'THE CLASS OF 2026',
    heading: 'The Conversation Continues',
  },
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
