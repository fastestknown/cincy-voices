export interface Leader {
  id: string;
  name: string;
  slug: string;
  role: string | null;
  company: string | null;
  headshot_drive_folder_id: string | null;
  bio_summary: string | null;
  expertise_tags: string[] | null;
  hero_quote: string | null;
  hero_segment_id: string | null;
  micro_clip_url: string | null;
  website_url: string | null;
  linkedin_url: string | null;
  created_at: string;
  cohort: string;
  headshot_path: string | null;
}

export interface Topic {
  id: string;
  slug: string;
  name: string;
  color: string;
  description: string | null;
  sort_order: number;
}

export interface Segment {
  id: string;
  source_id: string;
  leader_id: string;
  text: string;
  start_time_ms: number;
  end_time_ms: number;
  mux_playback_id: string | null;
  topic_thread_id: string | null;
  clip_quality_score: number | null;
  words: WordTimestamp[] | null;
  trim_start_ms: number | null;
  trim_end_ms: number | null;
  created_at: string;
}

// A 2026 clip as the public key reads it from cincy_voices_public_clips.
export interface PublicClipRow {
  id: string;
  leader_id: string;
  event_year: number;
  kind: 'solo' | 'group';
  title: string;
  transcript: string;
  duration_ms: number;
  mux_playback_id: string;
  topic_id: string | null;
  display_order: number;
  published_at: string;
}

// A 2026 quote as the public key reads it from cincy_voices_public_quotes.
export interface PublicQuoteRow {
  id: string;
  leader_id: string;
  event_year: number;
  quote_text: string;
  display_order: number;
  published_at: string;
}

// A quote as a profile shows it, from either year.
export interface ProfileQuote {
  id: string;
  quote_text: string;
}

export interface WordTimestamp {
  text: string;
  start: number;
  end: number;
  confidence: number;
}

export interface Quote {
  id: string;
  leader_id: string;
  quote_text: string;
  segment_id: string | null;
  suggested_uses: string[] | null;
  created_at: string;
}

export interface ThreadItem {
  id: string;
  topic_id: string;
  segment_id: string | null;
  quote_id: string | null;
  content_type: 'video_clip' | 'quote';
  sort_order: number;
  leader_id: string;
  created_at: string;
}

// Joined types for page queries
export interface LeaderWithTopics extends Leader {
  // Each topic they have clips or quotes on, with how many.
  topic_tags: { slug: string; name: string; color: string; count: number }[];
  // Years to show on a card. Empty until the site has a public leader from a later year.
  year_mark: number[];
}

export interface ThreadItemWithContent extends ThreadItem {
  segment: Segment | null;
  quote: Quote | null;
  leader: Leader;
}

export interface VaultSource {
  id: string;
  title: string;
  source_type: string;
  mux_master_playback_id: string;
  duration_seconds: number | null;
}

export interface VaultSegment extends Segment {
  topic_name: string | null;
  topic_slug: string | null;
  topic_color: string | null;
  duration_ms: number | null;
  /**
   * True when mux_playback_id refers to this clip's own Mux asset rather than
   * the full session master. Most segments have their own asset; a minority
   * play as a trim window against the master. Downloads are only safe for the
   * former, because downloading a master hands over the entire session.
   */
  is_own_asset: boolean;
}

export interface TopicWithStats extends Topic {
  leader_count: number;
  item_count: number;
  lead_quote: string | null;
}
