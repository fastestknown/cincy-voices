-- Local test stack only. Never run this against a real project.
--
-- Schema of the seven tables the public site reads, copied from production's table
-- shapes on 2026-12-04: columns, defaults, checks, keys, read policies and grants.
-- No data. No portal tables. The site's migrations are loaded on top of this file,
-- in order, by tests/local-stack/up.sh.
--
-- Left out on purpose:
--   * foreign keys to tables the public site never reads (gemini checks, transcripts,
--     media). The columns stay, as plain uuid.
--   * the pipeline's write-side triggers on segments and sources. The local stack only
--     tests the read side.
--   * headshot_path on leaders. The 2026 migration adds it.

BEGIN;

CREATE TABLE public.cincy_voices_topics (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  name text NOT NULL,
  color text NOT NULL,
  description text,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT cincy_voices_topics_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_topics_slug_key UNIQUE (slug)
);

CREATE TABLE public.cincy_voices_sources (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  title text NOT NULL,
  source_type text NOT NULL,
  episode_number integer,
  theme text,
  google_drive_file_id text,
  filename text,
  duration_seconds integer,
  recorded_date date,
  assemblyai_transcript_id text,
  transcript_full text,
  processing_status text DEFAULT 'pending',
  processed_at timestamptz,
  error_message text,
  source_checksum text,
  enrichment_version integer DEFAULT 1,
  reprocessed_from_id uuid,
  review_status text DEFAULT 'pending',
  reviewed_by text,
  reviewed_at timestamptz,
  review_notes text,
  created_at timestamptz DEFAULT now(),
  video_file_path text,
  mux_master_playback_id text,
  visibility text NOT NULL DEFAULT 'private',
  cohort text NOT NULL DEFAULT 'round_two',
  speaker_map jsonb,
  speaker_status text NOT NULL DEFAULT 'pending',
  speaker_confirmed_by text,
  speaker_confirmed_at timestamptz,
  social_layout text NOT NULL DEFAULT 'stacked',
  crop_rect jsonb,
  media_id uuid,
  current_transcript_id uuid,
  CONSTRAINT cincy_voices_sources_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_sources_reprocessed_from_id_fkey
    FOREIGN KEY (reprocessed_from_id) REFERENCES public.cincy_voices_sources (id),
  CONSTRAINT cincy_voices_sources_cohort_check
    CHECK (cohort = ANY (ARRAY['round_one', 'round_two', 'test'])),
  CONSTRAINT cincy_voices_sources_processing_status_check
    CHECK (processing_status = ANY (ARRAY['pending', 'transcribing', 'enriching', 'complete', 'error'])),
  CONSTRAINT cincy_voices_sources_review_status_check
    CHECK (review_status = ANY (ARRAY['pending', 'needs_review', 'reviewed', 'approved'])),
  CONSTRAINT cincy_voices_sources_social_layout_check
    CHECK (social_layout = ANY (ARRAY['stacked', 'crop_center'])),
  CONSTRAINT cincy_voices_sources_source_type_check
    CHECK (source_type = ANY (ARRAY['panel', 'solo', 'solo_clip', 'clip', 'livestream', 'pre_show'])),
  CONSTRAINT cincy_voices_sources_speaker_status_check
    CHECK (speaker_status = ANY (ARRAY['pending', 'needs_confirmation', 'confirmed'])),
  CONSTRAINT cincy_voices_sources_visibility_check
    CHECK (visibility = ANY (ARRAY['public', 'private']))
);

CREATE TABLE public.cincy_voices_leaders (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  role text,
  company text,
  leader_profile_id uuid,
  headshot_drive_folder_id text,
  expertise_tags text[] DEFAULT '{}',
  bio_summary text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  slug text,
  hero_quote text,
  hero_segment_id uuid,
  micro_clip_url text,
  website_url text,
  linkedin_url text,
  vault_token uuid DEFAULT gen_random_uuid(),
  downloads_enabled boolean NOT NULL DEFAULT false,
  visibility text NOT NULL DEFAULT 'private',
  cohort text NOT NULL DEFAULT 'round_two',
  CONSTRAINT cincy_voices_leaders_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_leaders_slug_key UNIQUE (slug),
  CONSTRAINT cincy_voices_leaders_cohort_check
    CHECK (cohort = ANY (ARRAY['round_one', 'round_two', 'test'])),
  CONSTRAINT cincy_voices_leaders_visibility_check
    CHECK (visibility = ANY (ARRAY['public', 'private']))
);

CREATE TABLE public.cincy_voices_segments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL,
  leader_id uuid,
  speaker_label text,
  speaker_match_confidence real,
  start_time_ms integer NOT NULL,
  end_time_ms integer NOT NULL,
  duration_ms integer GENERATED ALWAYS AS (end_time_ms - start_time_ms) STORED,
  text text NOT NULL,
  topic text,
  subtopics text[] DEFAULT '{}',
  expertise_tags text[] DEFAULT '{}',
  sentiment text,
  enrichment_version integer DEFAULT 1,
  quote_worthy boolean DEFAULT false,
  clip_candidate boolean DEFAULT false,
  clip_type text,
  clip_quality_score integer,
  review_status text DEFAULT 'pending',
  reviewed_at timestamptz,
  used_in text[] DEFAULT '{}',
  clip_file_path text,
  open_brain_memory_id uuid,
  created_at timestamptz DEFAULT now(),
  content_tags text[] DEFAULT '{}',
  mux_playback_id text,
  topic_thread_id uuid,
  trim_start_ms integer,
  trim_end_ms integer,
  carryforward_note text,
  reviewed_by text,
  visibility text NOT NULL DEFAULT 'private',
  cohort text NOT NULL DEFAULT 'round_two',
  legacy boolean NOT NULL DEFAULT false,
  usage_rights text NOT NULL DEFAULT 'unknown',
  rights_set_by text,
  rights_set_at timestamptz,
  rights_basis text,
  gemini_verdict text NOT NULL DEFAULT 'pending',
  gemini_waived_by text,
  gemini_waived_at timestamptz,
  gemini_waiver_note text,
  clip_bucket smallint,
  machine_start_ms integer,
  machine_end_ms integer,
  finalized_at timestamptz,
  finalized_by text,
  finalize_reason text,
  gemini_check_id uuid,
  CONSTRAINT cincy_voices_segments_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_segments_leader_id_fkey
    FOREIGN KEY (leader_id) REFERENCES public.cincy_voices_leaders (id),
  CONSTRAINT cincy_voices_segments_source_id_fkey
    FOREIGN KEY (source_id) REFERENCES public.cincy_voices_sources (id),
  CONSTRAINT cincy_voices_segments_topic_thread_id_fkey
    FOREIGN KEY (topic_thread_id) REFERENCES public.cincy_voices_topics (id) ON DELETE SET NULL,
  CONSTRAINT cincy_voices_segments_clip_bucket_check
    CHECK (clip_bucket = ANY (ARRAY[30, 60, 90, 220])),
  CONSTRAINT cincy_voices_segments_clip_quality_score_check
    CHECK (clip_quality_score >= 1 AND clip_quality_score <= 10),
  CONSTRAINT cincy_voices_segments_clip_type_check
    CHECK (clip_type = ANY (ARRAY['story', 'insight', 'advice', 'vulnerability', 'humor', 'origin', 'client_impact', 'philosophy'])),
  CONSTRAINT cincy_voices_segments_cohort_check
    CHECK (cohort = ANY (ARRAY['round_one', 'round_two', 'test'])),
  CONSTRAINT cincy_voices_segments_finalize_reason_check
    CHECK (finalize_reason = ANY (ARRAY['leader', 'wwm', 'machine_default', 'staff_first_clip', 'staff_close'])),
  CONSTRAINT cincy_voices_segments_gemini_verdict_check
    CHECK (gemini_verdict = ANY (ARRAY['pending', 'pass', 'hold', 'waived'])),
  CONSTRAINT cincy_voices_segments_review_status_check
    CHECK (review_status = ANY (ARRAY['pending', 'needs_review', 'reviewed', 'approved'])),
  CONSTRAINT cincy_voices_segments_sentiment_check
    CHECK (sentiment = ANY (ARRAY['positive', 'neutral', 'reflective', 'vulnerable', 'passionate', 'humorous'])),
  CONSTRAINT cincy_voices_segments_speaker_match_confidence_check
    CHECK (speaker_match_confidence >= 0 AND speaker_match_confidence <= 1),
  CONSTRAINT cincy_voices_segments_time_sane
    CHECK (start_time_ms < end_time_ms),
  CONSTRAINT cincy_voices_segments_usage_rights_check
    CHECK (usage_rights = ANY (ARRAY['unknown', 'internal_only', 'internal_test', 'external_ok', 'withheld'])),
  CONSTRAINT cincy_voices_segments_visibility_check
    CHECK (visibility = ANY (ARRAY['public', 'private'])),
  CONSTRAINT cv2_gemini_waiver_check
    CHECK (gemini_verdict <> 'waived'
      OR (NULLIF(btrim(gemini_waived_by), '') IS NOT NULL
        AND gemini_waived_at IS NOT NULL
        AND NULLIF(btrim(gemini_waiver_note), '') IS NOT NULL)),
  CONSTRAINT cv2_machine_window_check
    CHECK ((machine_start_ms IS NULL AND machine_end_ms IS NULL)
      OR (machine_start_ms IS NOT NULL AND machine_end_ms IS NOT NULL
        AND machine_start_ms >= start_time_ms
        AND machine_end_ms <= end_time_ms
        AND machine_start_ms < machine_end_ms))
);

ALTER TABLE public.cincy_voices_leaders
  ADD CONSTRAINT cincy_voices_leaders_hero_segment_id_fkey
  FOREIGN KEY (hero_segment_id) REFERENCES public.cincy_voices_segments (id) ON DELETE SET NULL;

CREATE TABLE public.cincy_voices_quotes (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  segment_id uuid,
  source_id uuid,
  leader_id uuid,
  quote_text text NOT NULL,
  context text,
  topic text,
  suggested_uses text[] DEFAULT '{}',
  tone text,
  enrichment_version integer DEFAULT 1,
  review_status text DEFAULT 'pending',
  reviewed_at timestamptz,
  used_in text[] DEFAULT '{}',
  created_at timestamptz DEFAULT now(),
  CONSTRAINT cincy_voices_quotes_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_quotes_leader_id_fkey
    FOREIGN KEY (leader_id) REFERENCES public.cincy_voices_leaders (id),
  CONSTRAINT cincy_voices_quotes_segment_id_fkey
    FOREIGN KEY (segment_id) REFERENCES public.cincy_voices_segments (id),
  CONSTRAINT cincy_voices_quotes_source_id_fkey
    FOREIGN KEY (source_id) REFERENCES public.cincy_voices_sources (id),
  CONSTRAINT cincy_voices_quotes_review_status_check
    CHECK (review_status = ANY (ARRAY['pending', 'needs_review', 'reviewed', 'approved']))
);

CREATE TABLE public.cincy_voices_source_participants (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL,
  leader_id uuid NOT NULL,
  role text DEFAULT 'panelist',
  CONSTRAINT cincy_voices_source_participants_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_source_participants_source_id_leader_id_key UNIQUE (source_id, leader_id),
  CONSTRAINT cincy_voices_source_participants_leader_id_fkey
    FOREIGN KEY (leader_id) REFERENCES public.cincy_voices_leaders (id),
  CONSTRAINT cincy_voices_source_participants_source_id_fkey
    FOREIGN KEY (source_id) REFERENCES public.cincy_voices_sources (id),
  CONSTRAINT cincy_voices_source_participants_role_check
    CHECK (role = ANY (ARRAY['host', 'panelist', 'solo']))
);

CREATE TABLE public.cincy_voices_thread_items (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL,
  segment_id uuid,
  quote_id uuid,
  content_type text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  leader_id uuid NOT NULL,
  created_at timestamptz DEFAULT now(),
  CONSTRAINT cincy_voices_thread_items_pkey PRIMARY KEY (id),
  CONSTRAINT cincy_voices_thread_items_leader_id_fkey
    FOREIGN KEY (leader_id) REFERENCES public.cincy_voices_leaders (id) ON DELETE CASCADE,
  CONSTRAINT cincy_voices_thread_items_quote_id_fkey
    FOREIGN KEY (quote_id) REFERENCES public.cincy_voices_quotes (id) ON DELETE SET NULL,
  CONSTRAINT cincy_voices_thread_items_segment_id_fkey
    FOREIGN KEY (segment_id) REFERENCES public.cincy_voices_segments (id) ON DELETE SET NULL,
  CONSTRAINT cincy_voices_thread_items_topic_id_fkey
    FOREIGN KEY (topic_id) REFERENCES public.cincy_voices_topics (id) ON DELETE CASCADE,
  CONSTRAINT cincy_voices_thread_items_content_type_check
    CHECK (content_type = ANY (ARRAY['video_clip', 'quote']))
);

-- Row level security and the read policies, as they stand in production.

ALTER TABLE public.cincy_voices_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_leaders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_source_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_thread_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Public read" ON public.cincy_voices_topics
  FOR SELECT USING (true);

CREATE POLICY "Public read" ON public.cincy_voices_sources
  FOR SELECT USING (visibility = 'public');

CREATE POLICY "Public read" ON public.cincy_voices_leaders
  FOR SELECT USING (visibility = 'public');

CREATE POLICY "Public read" ON public.cincy_voices_segments
  FOR SELECT USING (visibility = 'public');

CREATE POLICY "Public read" ON public.cincy_voices_quotes
  FOR SELECT USING (
    CASE
      WHEN source_id IS NULL THEN EXISTS (
        SELECT 1 FROM public.cincy_voices_leaders l
        WHERE l.id = cincy_voices_quotes.leader_id AND l.visibility = 'public')
      ELSE EXISTS (
        SELECT 1 FROM public.cincy_voices_sources s
        WHERE s.id = cincy_voices_quotes.source_id AND s.visibility = 'public')
    END
  );

CREATE POLICY "Public read" ON public.cincy_voices_source_participants
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.cincy_voices_sources s
      WHERE s.id = cincy_voices_source_participants.source_id AND s.visibility = 'public')
  );

CREATE POLICY "Public read" ON public.cincy_voices_thread_items
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.cincy_voices_leaders l
      WHERE l.id = cincy_voices_thread_items.leader_id AND l.visibility = 'public')
    AND (segment_id IS NULL OR EXISTS (
      SELECT 1 FROM public.cincy_voices_segments s
      WHERE s.id = cincy_voices_thread_items.segment_id AND s.visibility = 'public'))
    AND (quote_id IS NULL OR EXISTS (
      SELECT 1
      FROM public.cincy_voices_quotes q
        LEFT JOIN public.cincy_voices_sources s ON s.id = q.source_id
        LEFT JOIN public.cincy_voices_leaders ql ON ql.id = q.leader_id
      WHERE q.id = cincy_voices_thread_items.quote_id
        AND CASE
          WHEN q.source_id IS NULL THEN ql.visibility = 'public'
          ELSE s.visibility = 'public'
        END))
  );

-- Grants as production had them before the vault migration, which then narrows the
-- leaders table to named columns. Stated outright so the result does not depend on
-- the local image's default privileges.

GRANT ALL ON TABLE
  public.cincy_voices_topics,
  public.cincy_voices_sources,
  public.cincy_voices_leaders,
  public.cincy_voices_segments,
  public.cincy_voices_quotes,
  public.cincy_voices_source_participants,
  public.cincy_voices_thread_items
TO anon, authenticated, service_role;

COMMIT;
