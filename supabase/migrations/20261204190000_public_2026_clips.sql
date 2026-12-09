-- 2026 class goes public: staging, go-live, public clips, public quotes, publication ledger,
-- headshot path, headshot bucket, and a preview of the staged site.
--
-- Additive only. Site code deployed before this migration ignores every object created here.
-- Apply this BEFORE deploying code that reads cincy_voices_leaders.headshot_path or
-- cincy_voices_public_clips, or that calls cincy_voices_staged_preview: the site turns a failed
-- read into an empty list and a failed preview call into no preview.
--
-- Publishing has three steps (plan decisions 35 to 37). Staging writes only to private tables,
-- so nothing a visitor can see changes. The site's owner previews the staged site through a
-- private link. The owner's go-live yes is recorded with the exact list of staged items it
-- covers, and one transaction then makes all of it public.
--
-- Nothing here references a portal (cv2_*) table. Portal IDs are stored as plain values so this
-- project can never block a change the portal workstream makes.
BEGIN;

-- Every page of the public site reads the leaders table, and this migration needs a brief
-- exclusive lock on it. If another session holds that table, give up after three seconds and
-- change nothing, instead of making every visitor's read queue behind this one.
SET LOCAL lock_timeout = '3s';

-- ── 1. Staged items ──────────────────────────────────────────────────────────
-- Private. What the next go-live will make public, exactly as it will look: a clip, a headshot,
-- a quote, or the values a leader row will take. Adding a row changes nothing a visitor can see.
-- Never deleted: a staged item is either published at a go-live or withdrawn, and its content
-- never changes. To change one, withdraw it and stage it again.
CREATE TABLE public.cincy_voices_staged_items (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_kind                 text NOT NULL CHECK (item_kind IN ('clip', 'headshot', 'profile', 'quote')),
  is_drill                  boolean NOT NULL DEFAULT false,
  leader_id                 uuid NOT NULL REFERENCES public.cincy_voices_leaders(id),
  participant_id            uuid,           -- portal ID, no foreign key on purpose
  on_camera_participant_ids uuid[] NOT NULL DEFAULT '{}',
  staging_run_id            text NOT NULL CHECK (btrim(staging_run_id) <> ''),
  -- Clip: the private version it was cut from, the public video ID made for it at staging, and
  -- the public clip row it becomes. Quote: the clip version the words come from.
  format_id                 text,
  review_version            text,
  mux_asset_id              text,
  mux_playback_id           text,
  public_clip_id            uuid,
  event_year                smallint CHECK (event_year >= 2026),
  kind                      text CHECK (kind IN ('solo', 'group')),
  title                     text CHECK (btrim(title) <> ''),
  transcript                text CHECK (btrim(transcript) <> ''),
  duration_ms               integer CHECK (duration_ms > 0),
  topic_id                  uuid REFERENCES public.cincy_voices_topics(id),
  display_order             integer,
  -- Quote: the words, exactly as they will show, and the public quote row they become.
  quote_text                text CHECK (
    btrim(quote_text) <> '' AND quote_text = btrim(quote_text) AND char_length(quote_text) <= 280),
  public_quote_id           uuid,
  -- Headshot: a random file name in the public headshot bucket, uploaded at staging.
  headshot_path             text CHECK (
    headshot_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$'),
  source_deliverable_id     uuid,
  -- Profile: the leader-row values that change at go-live, by column name.
  leader_values             jsonb,
  -- Clip: cincy_voices_public_clip_fingerprint() of the row it becomes. Quote:
  -- cincy_voices_public_quote_fingerprint() of the row it becomes. Headshot: SHA-256 of the
  -- file. Profile: worked out by the guard from the values.
  content_sha256            text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  evidence                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  staged_by                 text NOT NULL CHECK (btrim(staged_by) <> ''),
  staged_at                 timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  status                    text NOT NULL DEFAULT 'staged'
                              CHECK (status IN ('staged', 'published', 'withdrawn')),
  status_at                 timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  withdrawn_reason          text,
  withdrawn_by              text,

  CONSTRAINT cincy_voices_staged_items_item_fields CHECK (
    CASE item_kind
      WHEN 'clip' THEN
        format_id IS NOT NULL AND review_version IS NOT NULL AND mux_asset_id IS NOT NULL
        AND mux_playback_id IS NOT NULL AND public_clip_id IS NOT NULL AND event_year IS NOT NULL
        AND kind IS NOT NULL AND title IS NOT NULL AND transcript IS NOT NULL
        AND duration_ms IS NOT NULL AND display_order IS NOT NULL
        AND headshot_path IS NULL AND source_deliverable_id IS NULL AND leader_values IS NULL
        AND quote_text IS NULL AND public_quote_id IS NULL
      WHEN 'headshot' THEN
        headshot_path IS NOT NULL AND leader_values IS NULL
        AND num_nulls(format_id, review_version, mux_asset_id, mux_playback_id, public_clip_id,
                      event_year, kind, title, transcript, duration_ms, topic_id, display_order,
                      quote_text, public_quote_id) = 14
      WHEN 'profile' THEN
        leader_values IS NOT NULL AND headshot_path IS NULL AND source_deliverable_id IS NULL
        AND num_nulls(format_id, review_version, mux_asset_id, mux_playback_id, public_clip_id,
                      event_year, kind, title, transcript, duration_ms, topic_id, display_order,
                      quote_text, public_quote_id) = 14
      WHEN 'quote' THEN
        format_id IS NOT NULL AND review_version IS NOT NULL AND event_year IS NOT NULL
        AND quote_text IS NOT NULL AND public_quote_id IS NOT NULL AND display_order IS NOT NULL
        AND num_nulls(mux_asset_id, mux_playback_id, public_clip_id, kind, title, transcript,
                      duration_ms, topic_id, headshot_path, source_deliverable_id, leader_values) = 11
    END),
  -- A real person's item says whose it is.
  CONSTRAINT cincy_voices_staged_items_person_fields CHECK (is_drill OR participant_id IS NOT NULL),
  CONSTRAINT cincy_voices_staged_items_status_fields CHECK (
    CASE status
      WHEN 'withdrawn' THEN btrim(coalesce(withdrawn_reason, '')) <> ''
                            AND btrim(coalesce(withdrawn_by, '')) <> ''
      ELSE withdrawn_reason IS NULL AND withdrawn_by IS NULL
    END),
  CONSTRAINT cincy_voices_staged_items_status_order CHECK (status_at >= staged_at)
);

COMMENT ON TABLE public.cincy_voices_staged_items IS
  'Private. What the next go-live of the 2026 pipeline will make public, exactly as it will look. Content never changes; an item is either published at a go-live or withdrawn, and never deleted.';

-- One staged item of each kind per clip format or person at a time.
CREATE UNIQUE INDEX cincy_voices_staged_items_one_clip
  ON public.cincy_voices_staged_items (format_id)
  WHERE item_kind = 'clip' AND status = 'staged';
CREATE UNIQUE INDEX cincy_voices_staged_items_one_headshot
  ON public.cincy_voices_staged_items (leader_id)
  WHERE item_kind = 'headshot' AND status = 'staged';
CREATE UNIQUE INDEX cincy_voices_staged_items_one_profile
  ON public.cincy_voices_staged_items (leader_id)
  WHERE item_kind = 'profile' AND status = 'staged';
-- A person can have several quotes staged, but never the same words twice. Words are compared
-- the way the publishing tools compare them (quoteWordsSql in scripts/public-2026/lib/stage-plan.mjs):
-- curly quotes made straight, each run of whitespace one space, the ends trimmed, capitals small.
CREATE UNIQUE INDEX cincy_voices_staged_items_one_quote
  ON public.cincy_voices_staged_items (leader_id, pg_catalog.md5(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.translate(quote_text, '‘’“”', '''''""'), '\s+', ' ', 'g')))))
  WHERE item_kind = 'quote' AND status = 'staged';
-- A public video ID, a public clip ID, a public quote ID and a headshot file name each belong to
-- one staged item for good. Restaging always makes new ones.
CREATE UNIQUE INDEX cincy_voices_staged_items_playback_once
  ON public.cincy_voices_staged_items (mux_playback_id)
  WHERE mux_playback_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_staged_items_clip_id_once
  ON public.cincy_voices_staged_items (public_clip_id)
  WHERE public_clip_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_staged_items_quote_id_once
  ON public.cincy_voices_staged_items (public_quote_id)
  WHERE public_quote_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_staged_items_headshot_path_once
  ON public.cincy_voices_staged_items (headshot_path)
  WHERE headshot_path IS NOT NULL;
CREATE INDEX cincy_voices_staged_items_leader_idx
  ON public.cincy_voices_staged_items (leader_id);

-- ── 2. Go-live records ───────────────────────────────────────────────────────
-- Private. One row per go-live yes from the site's owner: the words, when they were said, and
-- exactly which staged items the yes covers, each with the fingerprint it had. Never changed,
-- never deleted.
CREATE TABLE public.cincy_voices_go_lives (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  is_drill       boolean NOT NULL DEFAULT false,
  approved_by    text NOT NULL CHECK (btrim(approved_by) <> ''),
  approved_words text NOT NULL CHECK (btrim(approved_words) <> ''),
  approved_at    timestamptz NOT NULL,
  -- [{"staged_item_id": "<uuid>", "content_sha256": "<hex>"}, ...], stored by the guard in one
  -- canonical form.
  items          jsonb NOT NULL,
  recorded_by    text NOT NULL CHECK (btrim(recorded_by) <> ''),
  recorded_at    timestamptz NOT NULL DEFAULT now(),   -- set by the guard
  CONSTRAINT cincy_voices_go_lives_approval_order CHECK (approved_at <= recorded_at)
);

COMMENT ON TABLE public.cincy_voices_go_lives IS
  'Private. Each go-live yes from the site''s owner, with the words and the exact staged items and fingerprints it covers. Append-only.';

-- ── 3. Publication ledger ────────────────────────────────────────────────────
-- Private. One row per item ever published (a clip, a headshot or a quote). Never deleted.
-- The only change allowed after insert is the one-time takedown stamp.
CREATE TABLE public.cincy_voices_publication_ledger (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_kind                 text NOT NULL CHECK (item_kind IN ('clip', 'headshot', 'quote')),
  is_drill                  boolean NOT NULL DEFAULT false,
  leader_id                 uuid NOT NULL REFERENCES public.cincy_voices_leaders(id),
  participant_id            uuid,           -- portal ID, no foreign key on purpose
  on_camera_participant_ids uuid[] NOT NULL DEFAULT '{}',
  format_id                 text,           -- clip: the exact private version published; quote: its source
  review_version            text,
  source_deliverable_id     uuid,           -- headshot: the portal file used, when there is one
  mux_asset_id              text,
  mux_playback_id           text,           -- clip: the public video ID
  public_clip_id            uuid,
  public_quote_id           uuid,
  headshot_path             text,
  -- What was approved, as one fingerprint. Clip: cincy_voices_public_clip_fingerprint() of the
  -- public row. Quote: cincy_voices_public_quote_fingerprint() of the public row. Headshot:
  -- SHA-256 of the published file.
  content_sha256            text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  -- Why it may be public: the owner's approval of the footage (decisions 33 and 34). No signed
  -- release, delivery notice or review window is needed. A drill row says it is one.
  permission_basis          text NOT NULL CHECK (permission_basis IN ('owner_approval', 'drill')),
  evidence                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  packet_id                 text NOT NULL CHECK (btrim(packet_id) <> ''),
  approved_by               text NOT NULL CHECK (btrim(approved_by) <> ''),
  approved_at               timestamptz NOT NULL,
  -- The go-live that made it public and the staged item it was until then. The go-live check
  -- below refuses a row that its go-live does not list exactly.
  go_live_id                uuid NOT NULL REFERENCES public.cincy_voices_go_lives(id),
  staged_item_id            uuid NOT NULL UNIQUE REFERENCES public.cincy_voices_staged_items(id),
  published_at              timestamptz NOT NULL DEFAULT now(),   -- set by the guard, never by the caller
  published_by              text NOT NULL CHECK (btrim(published_by) <> ''),
  takedown_at               timestamptz,                          -- set by the guard too
  takedown_reason           text,
  takedown_by               text,

  CONSTRAINT cincy_voices_publication_ledger_item_fields CHECK (
    CASE item_kind
      WHEN 'clip' THEN
        format_id IS NOT NULL AND review_version IS NOT NULL AND mux_asset_id IS NOT NULL
        AND mux_playback_id IS NOT NULL AND public_clip_id IS NOT NULL AND headshot_path IS NULL
        AND public_quote_id IS NULL
      WHEN 'headshot' THEN
        headshot_path IS NOT NULL AND mux_playback_id IS NULL AND public_clip_id IS NULL
        AND public_quote_id IS NULL
      WHEN 'quote' THEN
        format_id IS NOT NULL AND review_version IS NOT NULL AND public_quote_id IS NOT NULL
        AND mux_asset_id IS NULL AND mux_playback_id IS NULL AND public_clip_id IS NULL
        AND headshot_path IS NULL AND source_deliverable_id IS NULL
    END),
  CONSTRAINT cincy_voices_publication_ledger_drill_basis CHECK (
    is_drill = (permission_basis = 'drill')),
  -- A real person's item says whose it is.
  CONSTRAINT cincy_voices_publication_ledger_person_fields CHECK (is_drill OR participant_id IS NOT NULL),
  CONSTRAINT cincy_voices_publication_ledger_approval_order CHECK (approved_at <= published_at),
  CONSTRAINT cincy_voices_publication_ledger_takedown_fields CHECK (
    (takedown_at IS NULL AND takedown_reason IS NULL AND takedown_by IS NULL)
    OR (takedown_at IS NOT NULL AND takedown_at >= published_at
        AND btrim(coalesce(takedown_reason, '')) <> '' AND btrim(coalesce(takedown_by, '')) <> ''))
);

COMMENT ON TABLE public.cincy_voices_publication_ledger IS
  'Private permission record for everything published to the public site from the 2026 pipeline. Each row is covered by a go-live record. Append-only: the only allowed change is the one-time takedown stamp.';
COMMENT ON COLUMN public.cincy_voices_publication_ledger.packet_id IS
  'The staging run the item came from. Before plan decision 36 this was the review packet.';

-- At most one live publication per clip format, and one live headshot per leader.
CREATE UNIQUE INDEX cincy_voices_publication_ledger_live_clip
  ON public.cincy_voices_publication_ledger (format_id)
  WHERE item_kind = 'clip' AND takedown_at IS NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_live_headshot
  ON public.cincy_voices_publication_ledger (leader_id)
  WHERE item_kind = 'headshot' AND takedown_at IS NULL;
-- A public video ID, a public clip ID, a public quote ID and a headshot file name each belong to
-- one ledger row for good. A republish after a takedown always gets new ones.
CREATE UNIQUE INDEX cincy_voices_publication_ledger_playback_once
  ON public.cincy_voices_publication_ledger (mux_playback_id)
  WHERE mux_playback_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_clip_id_once
  ON public.cincy_voices_publication_ledger (public_clip_id)
  WHERE public_clip_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_quote_id_once
  ON public.cincy_voices_publication_ledger (public_quote_id)
  WHERE public_quote_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_headshot_path_once
  ON public.cincy_voices_publication_ledger (headshot_path)
  WHERE headshot_path IS NOT NULL;
CREATE INDEX cincy_voices_publication_ledger_leader_idx
  ON public.cincy_voices_publication_ledger (leader_id);
CREATE INDEX cincy_voices_publication_ledger_participant_idx
  ON public.cincy_voices_publication_ledger (participant_id);
CREATE INDEX cincy_voices_publication_ledger_go_live_idx
  ON public.cincy_voices_publication_ledger (go_live_id);

-- ── 4. Public clips ──────────────────────────────────────────────────────────
-- What the public site may show from the 2026 pipeline. A row exists only while the clip is live.
CREATE TABLE public.cincy_voices_public_clips (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_id       uuid NOT NULL UNIQUE REFERENCES public.cincy_voices_publication_ledger(id),
  leader_id       uuid NOT NULL REFERENCES public.cincy_voices_leaders(id),
  event_year      smallint NOT NULL CHECK (event_year >= 2026),
  kind            text NOT NULL CHECK (kind IN ('solo', 'group')),
  title           text NOT NULL CHECK (btrim(title) <> ''),
  transcript      text NOT NULL CHECK (btrim(transcript) <> ''),
  duration_ms     integer NOT NULL CHECK (duration_ms > 0),
  mux_playback_id text NOT NULL UNIQUE,
  topic_id        uuid REFERENCES public.cincy_voices_topics(id),
  display_order   integer NOT NULL DEFAULT 0,
  published_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.cincy_voices_public_clips IS
  'Clips from the 2026 pipeline that are live on the public site. Each row needs a live ledger row whose fingerprint it matches. Readable by the public only while its leader row is public.';

CREATE INDEX cincy_voices_public_clips_leader_idx ON public.cincy_voices_public_clips (leader_id);
CREATE INDEX cincy_voices_public_clips_topic_idx ON public.cincy_voices_public_clips (topic_id)
  WHERE topic_id IS NOT NULL;

-- ── 4b. Public quotes ────────────────────────────────────────────────────────
-- Quotes from the 2026 pipeline that the public site may show on a profile. A row exists only
-- while the quote is live. Which clip the words come from stays in the private ledger.
CREATE TABLE public.cincy_voices_public_quotes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_id     uuid NOT NULL UNIQUE REFERENCES public.cincy_voices_publication_ledger(id),
  leader_id     uuid NOT NULL REFERENCES public.cincy_voices_leaders(id),
  event_year    smallint NOT NULL CHECK (event_year >= 2026),
  quote_text    text NOT NULL CHECK (btrim(quote_text) <> ''),
  display_order integer NOT NULL DEFAULT 0,
  published_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.cincy_voices_public_quotes IS
  'Quotes from the 2026 pipeline that are live on the public site. Each row needs a live ledger row whose fingerprint it matches. Readable by the public only while its leader row is public.';

CREATE INDEX cincy_voices_public_quotes_leader_idx ON public.cincy_voices_public_quotes (leader_id);
-- The same words never show twice on one profile, compared as the staged items' index compares them.
CREATE UNIQUE INDEX cincy_voices_public_quotes_once
  ON public.cincy_voices_public_quotes (leader_id, pg_catalog.md5(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.translate(quote_text, '‘’“”', '''''""'), '\s+', ' ', 'g')))));

-- ── 5. Guards ────────────────────────────────────────────────────────────────
-- One fingerprint for everything the public can see of a clip, together with the private
-- version it was cut from. The publisher works the same value out from what was approved; the
-- clip guard below works it out again from the row being inserted, and the two must agree.
-- Form: a version tag, then each part as "<bytes>:<text>|" (or "-|" when empty), in this order.
CREATE FUNCTION public.cincy_voices_public_clip_fingerprint(
  p_format_id text, p_review_version text, p_event_year integer, p_kind text, p_title text,
  p_transcript text, p_duration_ms integer, p_topic_id uuid)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $fingerprint$
DECLARE
  v_part text;
  v_all  text := 'cv-public-clip-v1|';
BEGIN
  FOREACH v_part IN ARRAY ARRAY[
    p_format_id, p_review_version, p_event_year::text, p_kind, p_title, p_transcript,
    p_duration_ms::text, p_topic_id::text]
  LOOP
    v_all := v_all
      || CASE WHEN v_part IS NULL THEN '-'
              ELSE pg_catalog.octet_length(v_part)::text || ':' || v_part END
      || '|';
  END LOOP;
  RETURN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_all, 'UTF8')), 'hex');
END;
$fingerprint$;

-- The same for a quote: the words the public sees, the clip version they come from, and the
-- event year, in the same form under its own version tag.
CREATE FUNCTION public.cincy_voices_public_quote_fingerprint(
  p_format_id text, p_review_version text, p_event_year integer, p_quote_text text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $fingerprint$
DECLARE
  v_part text;
  v_all  text := 'cv-public-quote-v1|';
BEGIN
  FOREACH v_part IN ARRAY ARRAY[p_format_id, p_review_version, p_event_year::text, p_quote_text]
  LOOP
    v_all := v_all
      || CASE WHEN v_part IS NULL THEN '-'
              ELSE pg_catalog.octet_length(v_part)::text || ':' || v_part END
      || '|';
  END LOOP;
  RETURN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_all, 'UTF8')), 'hex');
END;
$fingerprint$;

-- A staged item is inserted once, checked like a ledger row, and afterwards only moves from
-- staged to published (at a go-live) or to withdrawn.
CREATE FUNCTION public.cincy_voices_staged_items_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
DECLARE
  -- The columns the public key can read, less the ones nobody changes here: the row's ID, its
  -- address, when it was made, its cohort, and the headshot path, which a headshot item sets.
  -- Plus visibility, the switch that makes a person public.
  c_profile_keys CONSTANT text[] := ARRAY[
    'name', 'role', 'company', 'bio_summary', 'hero_quote', 'expertise_tags', 'hero_segment_id',
    'micro_clip_url', 'website_url', 'linkedin_url', 'downloads_enabled', 'headshot_drive_folder_id',
    'visibility'];
  v_cohort  text;
  v_key     text;
  v_notnull boolean;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'staged items are never truncated' USING ERRCODE = 'restrict_violation';
  ELSIF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'staged items are never deleted; withdraw one instead'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- The staging time is the database clock, never a value the caller sends.
    NEW.staged_at := pg_catalog.now();
    NEW.status_at := NEW.staged_at;
    IF NEW.status IS DISTINCT FROM 'staged' THEN
      RAISE EXCEPTION 'a staged item is inserted as staged' USING ERRCODE = 'restrict_violation';
    END IF;
    -- As on the ledger: a drill item lives under a leader in the test cohort, and nothing else
    -- does. A leader that does not exist is left to the foreign key.
    SELECT l.cohort INTO v_cohort FROM public.cincy_voices_leaders l WHERE l.id = NEW.leader_id;
    IF FOUND AND NEW.is_drill AND v_cohort IS DISTINCT FROM 'test' THEN
      RAISE EXCEPTION 'a drill item needs a leader in the test cohort'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF FOUND AND NOT NEW.is_drill AND v_cohort IS NOT DISTINCT FROM 'test' THEN
      RAISE EXCEPTION 'a leader in the test cohort takes drill items only'
        USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW.item_kind = 'clip' THEN
      -- The fingerprint the go-live will bind to is the one the public row will have.
      IF NEW.content_sha256 IS DISTINCT FROM public.cincy_voices_public_clip_fingerprint(
           NEW.format_id, NEW.review_version, NEW.event_year, NEW.kind, NEW.title,
           NEW.transcript, NEW.duration_ms, NEW.topic_id) THEN
        RAISE EXCEPTION 'staged clip % does not carry its own fingerprint', NEW.id
          USING ERRCODE = 'restrict_violation';
      END IF;
      -- A takedown for one person finds a group clip through this list, so it cannot be empty.
      -- (Checked here, as on the public clips table, rather than as a table check.)
      IF NEW.kind = 'group' AND pg_catalog.cardinality(NEW.on_camera_participant_ids) = 0 THEN
        RAISE EXCEPTION 'staged group clip % needs the people on camera', NEW.id
          USING ERRCODE = 'restrict_violation';
      END IF;
    ELSIF NEW.item_kind = 'quote' THEN
      -- As for a clip: the fingerprint the go-live will bind to is the one the public row will have.
      IF NEW.content_sha256 IS DISTINCT FROM public.cincy_voices_public_quote_fingerprint(
           NEW.format_id, NEW.review_version, NEW.event_year, NEW.quote_text) THEN
        RAISE EXCEPTION 'staged quote % does not carry its own fingerprint', NEW.id
          USING ERRCODE = 'restrict_violation';
      END IF;
    ELSIF NEW.item_kind = 'profile' THEN
      IF pg_catalog.jsonb_typeof(NEW.leader_values) IS DISTINCT FROM 'object'
         OR NEW.leader_values = '{}'::jsonb THEN
        RAISE EXCEPTION 'a staged profile is an object of the leader-row values that change'
          USING ERRCODE = 'restrict_violation';
      END IF;
      FOR v_key IN SELECT k.key FROM pg_catalog.jsonb_object_keys(NEW.leader_values) AS k(key) LOOP
        IF NOT v_key = ANY (c_profile_keys) THEN
          RAISE EXCEPTION 'a staged profile cannot change %', v_key
            USING ERRCODE = 'restrict_violation';
        END IF;
        IF NEW.leader_values -> v_key = 'null'::jsonb THEN
          SELECT a.attnotnull INTO v_notnull
            FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = 'public.cincy_voices_leaders'::regclass AND a.attname = v_key
             AND NOT a.attisdropped;
          IF v_notnull THEN
            RAISE EXCEPTION 'a staged profile cannot empty %', v_key
              USING ERRCODE = 'not_null_violation';
          END IF;
        END IF;
      END LOOP;
      -- A go-live can switch a real person's row to public. Nothing here ever makes a row
      -- private, and a drill row stays private.
      IF NEW.leader_values ? 'visibility'
         AND (NEW.is_drill OR NEW.leader_values -> 'visibility' IS DISTINCT FROM '"public"'::jsonb) THEN
        RAISE EXCEPTION 'a staged profile can only switch a real leader row to public'
          USING ERRCODE = 'restrict_violation';
      END IF;
      -- Switching a row to public sets or clears every column the public key can read, so
      -- nothing left in the row from before shows up on the page unseen.
      IF NEW.leader_values ? 'visibility' AND NOT NEW.leader_values ?& c_profile_keys THEN
        RAISE EXCEPTION 'a staged profile that switches a row to public sets or clears every public column'
          USING ERRCODE = 'restrict_violation';
      END IF;
      -- Every value must fit its column. A value of the wrong type raises here.
      PERFORM pg_catalog.jsonb_populate_record(NULL::public.cincy_voices_leaders, NEW.leader_values);
      -- The fingerprint is worked out here, from the stored form of the values.
      NEW.content_sha256 := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        'cv-staged-profile-v1|' || NEW.leader_values::text, 'UTF8')), 'hex');
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the move from staged to published or to withdrawn.
  IF OLD.status <> 'staged' THEN
    RAISE EXCEPTION 'staged item % is already %', OLD.id, OLD.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - 'status' - 'status_at' - 'withdrawn_reason' - 'withdrawn_by')
     IS DISTINCT FROM
     (pg_catalog.to_jsonb(OLD) - 'status' - 'status_at' - 'withdrawn_reason' - 'withdrawn_by') THEN
    RAISE EXCEPTION 'a staged item never changes; withdraw it and stage it again'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'staged' THEN
    RAISE EXCEPTION 'a staged item moves only to published or withdrawn'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'published' THEN
    IF OLD.item_kind = 'profile' THEN
      IF NOT EXISTS (
           SELECT 1 FROM public.cincy_voices_go_lives g
            WHERE g.is_drill = OLD.is_drill
              AND g.items @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
                    'staged_item_id', OLD.id, 'content_sha256', OLD.content_sha256))) THEN
        RAISE EXCEPTION 'staged profile % is published only through a go-live that lists it', OLD.id
          USING ERRCODE = 'restrict_violation';
      END IF;
    ELSIF NOT EXISTS (
           SELECT 1 FROM public.cincy_voices_publication_ledger p WHERE p.staged_item_id = OLD.id) THEN
      RAISE EXCEPTION 'staged item % is published only together with its ledger row', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  -- A withdrawal needs its reason and who (the table's own check). The time is the database
  -- clock, never earlier than the staging time.
  NEW.status_at := greatest(pg_catalog.now(), OLD.staged_at);
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER cincy_voices_staged_items_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.cincy_voices_staged_items
  FOR EACH ROW EXECUTE FUNCTION public.cincy_voices_staged_items_guard();
CREATE TRIGGER cincy_voices_staged_items_guard_truncate
  BEFORE TRUNCATE ON public.cincy_voices_staged_items
  FOR EACH STATEMENT EXECUTE FUNCTION public.cincy_voices_staged_items_guard();

-- A go-live record is written once. Every item it lists must be staged now, carry the listed
-- fingerprint, have been staged before the approval, and match the record's drill flag. The
-- items are locked while the record is written, so none can be withdrawn halfway through.
CREATE FUNCTION public.cincy_voices_go_lives_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
DECLARE
  v_item   jsonb;
  v_id     uuid;
  v_ids    uuid[] := '{}';
  v_items  jsonb := '[]'::jsonb;
  v_staged record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'a go-live record is never changed or removed' USING ERRCODE = 'restrict_violation';
  END IF;

  -- The record time is the database clock, never a value the caller sends. The table's own
  -- check compares the approval time against it.
  NEW.recorded_at := pg_catalog.now();
  IF pg_catalog.jsonb_typeof(NEW.items) IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_array_length(NEW.items) = 0 THEN
    RAISE EXCEPTION 'a go-live lists at least one staged item' USING ERRCODE = 'restrict_violation';
  END IF;

  FOR v_item IN
    SELECT e.value FROM pg_catalog.jsonb_array_elements(NEW.items) WITH ORDINALITY AS e(value, n)
     ORDER BY e.n
  LOOP
    IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'go-live item % is not an object', v_item USING ERRCODE = 'restrict_violation';
    END IF;
    IF (SELECT pg_catalog.array_agg(k.key ORDER BY k.key)
          FROM pg_catalog.jsonb_object_keys(v_item) AS k(key))
         IS DISTINCT FROM ARRAY['content_sha256', 'staged_item_id']
       OR pg_catalog.jsonb_typeof(v_item -> 'staged_item_id') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(v_item -> 'content_sha256') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'go-live item % needs exactly a staged_item_id and a content_sha256', v_item
        USING ERRCODE = 'restrict_violation';
    END IF;
    v_id := (v_item ->> 'staged_item_id')::uuid;
    IF v_id = ANY (v_ids) THEN
      RAISE EXCEPTION 'staged item % is listed twice', v_id USING ERRCODE = 'restrict_violation';
    END IF;
    v_ids := v_ids || v_id;

    SELECT s.status, s.content_sha256, s.is_drill, s.staged_at INTO v_staged
      FROM public.cincy_voices_staged_items s
     WHERE s.id = v_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'staged item % does not exist', v_id USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_staged.status <> 'staged' THEN
      RAISE EXCEPTION 'staged item % is %, not staged', v_id, v_staged.status
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_staged.content_sha256 <> (v_item ->> 'content_sha256') THEN
      RAISE EXCEPTION 'staged item % does not carry the fingerprint this go-live lists', v_id
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_staged.is_drill <> NEW.is_drill THEN
      RAISE EXCEPTION 'a drill go-live lists drill items only, and a real one real items only'
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- A yes covers only what had been staged when it was given.
    IF v_staged.staged_at > NEW.approved_at THEN
      RAISE EXCEPTION 'staged item % was staged after the approval', v_id
        USING ERRCODE = 'restrict_violation';
    END IF;
    v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'staged_item_id', v_id, 'content_sha256', v_staged.content_sha256));
  END LOOP;
  NEW.items := v_items;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER cincy_voices_go_lives_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.cincy_voices_go_lives
  FOR EACH ROW EXECUTE FUNCTION public.cincy_voices_go_lives_guard();
CREATE TRIGGER cincy_voices_go_lives_guard_truncate
  BEFORE TRUNCATE ON public.cincy_voices_go_lives
  FOR EACH STATEMENT EXECUTE FUNCTION public.cincy_voices_go_lives_guard();

CREATE FUNCTION public.cincy_voices_publication_ledger_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
DECLARE
  v_cohort text;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'the publication ledger is never truncated' USING ERRCODE = 'restrict_violation';
  ELSIF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'publication ledger rows are never deleted' USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- The publication time is the database clock, never a value the caller sends. The approval
    -- check on the table compares against it.
    NEW.published_at := pg_catalog.now();
    IF NEW.takedown_at IS NOT NULL OR NEW.takedown_reason IS NOT NULL OR NEW.takedown_by IS NOT NULL THEN
      RAISE EXCEPTION 'a publication ledger row is inserted without a takedown stamp'
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- A drill row lives under a leader in the test cohort, and nothing else does. A leader that
    -- does not exist is left to the foreign key.
    SELECT l.cohort INTO v_cohort FROM public.cincy_voices_leaders l WHERE l.id = NEW.leader_id;
    IF FOUND AND NEW.is_drill AND v_cohort IS DISTINCT FROM 'test' THEN
      RAISE EXCEPTION 'a drill row needs a leader in the test cohort'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF FOUND AND NOT NEW.is_drill AND v_cohort IS NOT DISTINCT FROM 'test' THEN
      RAISE EXCEPTION 'a leader in the test cohort takes drill rows only'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only the one-time takedown stamp.
  IF OLD.takedown_at IS NOT NULL THEN
    RAISE EXCEPTION 'publication ledger row % already carries its takedown stamp', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.takedown_at IS NULL
     OR (to_jsonb(NEW) - 'takedown_at' - 'takedown_reason' - 'takedown_by')
        IS DISTINCT FROM (to_jsonb(OLD) - 'takedown_at' - 'takedown_reason' - 'takedown_by') THEN
    RAISE EXCEPTION 'the only change allowed to a publication ledger row is the takedown stamp'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- The public side goes first: the clip row, the quote row, or the path on the leader row.
  IF EXISTS (SELECT 1 FROM public.cincy_voices_public_clips c WHERE c.ledger_id = OLD.id) THEN
    RAISE EXCEPTION 'remove the public clip row before stamping ledger row %', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.cincy_voices_public_quotes q WHERE q.ledger_id = OLD.id) THEN
    RAISE EXCEPTION 'remove the public quote row before stamping ledger row %', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.item_kind = 'headshot' AND EXISTS (
       SELECT 1 FROM public.cincy_voices_leaders l
        WHERE l.id = OLD.leader_id AND l.headshot_path = OLD.headshot_path) THEN
    RAISE EXCEPTION 'clear the headshot path on the leader row before stamping ledger row %', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- The stamp time is the database clock as well. It never falls before the publication time,
  -- so a clock that stepped backwards cannot make a takedown fail.
  NEW.takedown_at := greatest(pg_catalog.now(), OLD.published_at);
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER cincy_voices_publication_ledger_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON public.cincy_voices_publication_ledger
  FOR EACH ROW EXECUTE FUNCTION public.cincy_voices_publication_ledger_guard();
CREATE TRIGGER cincy_voices_publication_ledger_guard_truncate
  BEFORE TRUNCATE ON public.cincy_voices_publication_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION public.cincy_voices_publication_ledger_guard();

-- Nothing is published unless the owner's go-live yes covers it (decision 36). A new ledger row must
-- be exactly the staged item its go-live lists: same fingerprint, same person, same video or
-- file, same people on camera, the go-live's approver and approval time, and the staging run as
-- its packet. The item must still be staged. This check runs after the row's own checks and
-- foreign keys, so a row that breaks one of those is refused for that reason first.
CREATE FUNCTION public.cincy_voices_publication_ledger_go_live()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $check$
BEGIN
  PERFORM 1
     FROM public.cincy_voices_go_lives g, public.cincy_voices_staged_items s
    WHERE g.id = NEW.go_live_id
      AND s.id = NEW.staged_item_id
      AND g.items @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'staged_item_id', NEW.staged_item_id, 'content_sha256', NEW.content_sha256))
      AND g.is_drill = NEW.is_drill
      AND g.approved_by = NEW.approved_by
      AND g.approved_at = NEW.approved_at
      AND s.status = 'staged'
      AND s.content_sha256 = NEW.content_sha256
      AND s.item_kind = NEW.item_kind
      AND s.is_drill = NEW.is_drill
      AND s.leader_id = NEW.leader_id
      AND s.participant_id IS NOT DISTINCT FROM NEW.participant_id
      AND s.on_camera_participant_ids = NEW.on_camera_participant_ids
      AND s.staging_run_id = NEW.packet_id
      AND s.format_id IS NOT DISTINCT FROM NEW.format_id
      AND s.review_version IS NOT DISTINCT FROM NEW.review_version
      AND s.mux_asset_id IS NOT DISTINCT FROM NEW.mux_asset_id
      AND s.mux_playback_id IS NOT DISTINCT FROM NEW.mux_playback_id
      AND s.public_clip_id IS NOT DISTINCT FROM NEW.public_clip_id
      AND s.public_quote_id IS NOT DISTINCT FROM NEW.public_quote_id
      AND s.headshot_path IS NOT DISTINCT FROM NEW.headshot_path
      AND s.source_deliverable_id IS NOT DISTINCT FROM NEW.source_deliverable_id
      FOR SHARE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger row % is not exactly what its go-live lists', NEW.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END;
$check$;

-- After-row triggers run in name order. The foreign-key checks are named RI_ConstraintTrigger_*
-- and so run before this one.
CREATE TRIGGER cincy_voices_publication_ledger_go_live_row
  AFTER INSERT ON public.cincy_voices_publication_ledger
  FOR EACH ROW EXECUTE FUNCTION public.cincy_voices_publication_ledger_go_live();

-- A public clip row must match a live clip row in the ledger, and never changes afterwards
-- apart from its display order. A content change is a new publication with its own ledger row.
CREATE FUNCTION public.cincy_voices_public_clips_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
DECLARE
  v_ledger record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The row lock makes a publish and a takedown of the same item wait for each other, so a
    -- clip row can never go live beside a ledger row that is being stamped.
    SELECT l.format_id, l.review_version, l.content_sha256, l.on_camera_participant_ids
      INTO v_ledger
      FROM public.cincy_voices_publication_ledger l
     WHERE l.id = NEW.ledger_id
       AND l.item_kind = 'clip'
       AND l.takedown_at IS NULL
       AND l.public_clip_id = NEW.id
       AND l.leader_id = NEW.leader_id
       AND l.mux_playback_id = NEW.mux_playback_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'public clip % has no matching live ledger row', NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- A takedown for one person finds a group clip through this list, so it cannot be empty.
    IF NEW.kind = 'group' AND pg_catalog.cardinality(v_ledger.on_camera_participant_ids) = 0 THEN
      RAISE EXCEPTION 'group clip % needs the people on camera listed in its ledger row', NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- What goes public is exactly what was approved, also when a row is removed and put back.
    IF v_ledger.content_sha256 IS DISTINCT FROM public.cincy_voices_public_clip_fingerprint(
         v_ledger.format_id, v_ledger.review_version, NEW.event_year, NEW.kind, NEW.title,
         NEW.transcript, NEW.duration_ms, NEW.topic_id) THEN
      RAISE EXCEPTION 'public clip % does not match the content its ledger row was approved for', NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - 'display_order') IS DISTINCT FROM (to_jsonb(OLD) - 'display_order') THEN
    RAISE EXCEPTION 'a public clip row changes only in display order; republish to change content'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER cincy_voices_public_clips_guard_row
  BEFORE INSERT OR UPDATE ON public.cincy_voices_public_clips
  FOR EACH ROW EXECUTE FUNCTION public.cincy_voices_public_clips_guard();

-- The same for a public quote row: it must match a live quote row in the ledger, and never
-- changes afterwards apart from its display order.
CREATE FUNCTION public.cincy_voices_public_quotes_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
DECLARE
  v_ledger record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The row lock makes a publish and a takedown of the same item wait for each other.
    SELECT l.format_id, l.review_version, l.content_sha256
      INTO v_ledger
      FROM public.cincy_voices_publication_ledger l
     WHERE l.id = NEW.ledger_id
       AND l.item_kind = 'quote'
       AND l.takedown_at IS NULL
       AND l.public_quote_id = NEW.id
       AND l.leader_id = NEW.leader_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'public quote % has no matching live ledger row', NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- What goes public is exactly what was approved, also when a row is removed and put back.
    IF v_ledger.content_sha256 IS DISTINCT FROM public.cincy_voices_public_quote_fingerprint(
         v_ledger.format_id, v_ledger.review_version, NEW.event_year, NEW.quote_text) THEN
      RAISE EXCEPTION 'public quote % does not match the words its ledger row was approved for', NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - 'display_order') IS DISTINCT FROM (to_jsonb(OLD) - 'display_order') THEN
    RAISE EXCEPTION 'a public quote row changes only in display order; republish to change the words'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER cincy_voices_public_quotes_guard_row
  BEFORE INSERT OR UPDATE ON public.cincy_voices_public_quotes
  FOR EACH ROW EXECUTE FUNCTION public.cincy_voices_public_quotes_guard();

REVOKE ALL ON FUNCTION public.cincy_voices_staged_items_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_go_lives_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_publication_ledger_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_publication_ledger_go_live() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_public_clips_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_public_quotes_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_public_clip_fingerprint(text, text, integer, text, text, text, integer, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_public_quote_fingerprint(text, text, integer, text)
  FROM PUBLIC, anon, authenticated;

-- ── 6. Row-level security and grants ─────────────────────────────────────────
ALTER TABLE public.cincy_voices_staged_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_go_lives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_publication_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_public_clips ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_public_quotes ENABLE ROW LEVEL SECURITY;

-- The staged items, the go-live records and the ledger have no policy: the public roles cannot
-- read them at all. The preview below reads staged items for the one person who holds its
-- secret.
-- A clip is readable only under a public leader, and never under a leader in the test cohort,
-- so a drill clip stays unreadable even if its leader row were switched to public by mistake.
CREATE POLICY "Public read under a public leader"
  ON public.cincy_voices_public_clips
  FOR SELECT
  TO anon, authenticated
  USING (EXISTS (
    SELECT 1 FROM public.cincy_voices_leaders l
    WHERE l.id = cincy_voices_public_clips.leader_id
      AND l.visibility = 'public'
      AND l.cohort IS DISTINCT FROM 'test'));
-- The same rule for a quote.
CREATE POLICY "Public read under a public leader"
  ON public.cincy_voices_public_quotes
  FOR SELECT
  TO anon, authenticated
  USING (EXISTS (
    SELECT 1 FROM public.cincy_voices_leaders l
    WHERE l.id = cincy_voices_public_quotes.leader_id
      AND l.visibility = 'public'
      AND l.cohort IS DISTINCT FROM 'test'));

-- authenticator is the API's login role. This database's default privileges hand it a read
-- right on every new table; none of these tables needs it.
REVOKE ALL ON public.cincy_voices_staged_items FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON public.cincy_voices_go_lives FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON public.cincy_voices_publication_ledger FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON public.cincy_voices_public_clips FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON public.cincy_voices_public_quotes FROM PUBLIC, anon, authenticated, authenticator;
-- Every column except ledger_id. A wildcard read is refused on purpose.
GRANT SELECT (id, leader_id, event_year, kind, title, transcript, duration_ms,
              mux_playback_id, topic_id, display_order, published_at)
  ON public.cincy_voices_public_clips TO anon, authenticated;
GRANT SELECT (id, leader_id, event_year, quote_text, display_order, published_at)
  ON public.cincy_voices_public_quotes TO anon, authenticated;
GRANT ALL ON public.cincy_voices_staged_items TO service_role;
GRANT ALL ON public.cincy_voices_go_lives TO service_role;
GRANT ALL ON public.cincy_voices_publication_ledger TO service_role;
GRANT ALL ON public.cincy_voices_public_clips TO service_role;
GRANT ALL ON public.cincy_voices_public_quotes TO service_role;

-- ── 7. Headshot path on the leader row ───────────────────────────────────────
-- A random file name inside the public headshot bucket. Empty means the site uses
-- /headshots/<slug>.jpg as before.
ALTER TABLE public.cincy_voices_leaders
  ADD COLUMN headshot_path text
  CONSTRAINT cincy_voices_leaders_headshot_path_check CHECK (
    headshot_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$');
GRANT SELECT (headshot_path) ON public.cincy_voices_leaders TO anon, authenticated;

-- ── 8. Going live ────────────────────────────────────────────────────────────
-- Publishes everything one go-live record lists, in one transaction: the leader-row values, the
-- headshots, the clips and the quotes with their ledger rows, and each staged item's move to
-- published. If any item is no longer staged, or any check refuses, nothing is published.
-- Run with the server key only. A live item is replaced only after its takedown (G9): the
-- ledger allows one live row per clip format and per leader's headshot.
CREATE FUNCTION public.cincy_voices_go_live_publish(p_go_live_id uuid, p_published_by text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $publish$
DECLARE
  v_go_live   record;
  v_item_id   uuid;
  v_staged    public.cincy_voices_staged_items%ROWTYPE;
  v_leader    public.cincy_voices_leaders%ROWTYPE;
  v_ledger_id uuid;
  v_profiles  integer := 0;
  v_headshots integer := 0;
  v_clips     integer := 0;
  v_quotes    integer := 0;
BEGIN
  IF p_published_by IS NULL OR pg_catalog.btrim(p_published_by) = '' THEN
    RAISE EXCEPTION 'say who runs the go-live' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT g.id, g.is_drill, g.approved_by, g.approved_at, g.items INTO v_go_live
    FROM public.cincy_voices_go_lives g
   WHERE g.id = p_go_live_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'there is no go-live record %', p_go_live_id USING ERRCODE = 'no_data_found';
  END IF;

  -- Leader rows first, then headshots, then clips, then quotes, each in the order the record
  -- lists them.
  FOR v_item_id IN
    SELECT x.id
      FROM pg_catalog.jsonb_array_elements(v_go_live.items) WITH ORDINALITY AS e(value, n)
      JOIN public.cincy_voices_staged_items x ON x.id = (e.value ->> 'staged_item_id')::uuid
     ORDER BY CASE x.item_kind WHEN 'profile' THEN 1 WHEN 'headshot' THEN 2 WHEN 'clip' THEN 3 ELSE 4 END, e.n
  LOOP
    SELECT * INTO v_staged FROM public.cincy_voices_staged_items x WHERE x.id = v_item_id FOR UPDATE;
    IF v_staged.status <> 'staged' THEN
      RAISE EXCEPTION 'staged item % is %; nothing in go-live % was published',
        v_staged.id, v_staged.status, v_go_live.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    IF v_staged.item_kind = 'profile' THEN
      -- Only the listed columns change; every other column keeps its value.
      SELECT * INTO v_leader FROM public.cincy_voices_leaders l WHERE l.id = v_staged.leader_id FOR UPDATE;
      v_leader := pg_catalog.jsonb_populate_record(v_leader, v_staged.leader_values);
      UPDATE public.cincy_voices_leaders l
         SET name = v_leader.name, role = v_leader.role, company = v_leader.company,
             bio_summary = v_leader.bio_summary, hero_quote = v_leader.hero_quote,
             expertise_tags = v_leader.expertise_tags, hero_segment_id = v_leader.hero_segment_id,
             micro_clip_url = v_leader.micro_clip_url, website_url = v_leader.website_url,
             linkedin_url = v_leader.linkedin_url, downloads_enabled = v_leader.downloads_enabled,
             headshot_drive_folder_id = v_leader.headshot_drive_folder_id,
             visibility = v_leader.visibility
       WHERE l.id = v_staged.leader_id;
      v_profiles := v_profiles + 1;

    ELSIF v_staged.item_kind = 'headshot' THEN
      INSERT INTO public.cincy_voices_publication_ledger
        (item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, headshot_path,
         source_deliverable_id, content_sha256, permission_basis, evidence, packet_id, approved_by,
         approved_at, go_live_id, staged_item_id, published_by)
      VALUES
        ('headshot', v_staged.is_drill, v_staged.leader_id, v_staged.participant_id,
         v_staged.on_camera_participant_ids, v_staged.headshot_path, v_staged.source_deliverable_id,
         v_staged.content_sha256, CASE WHEN v_staged.is_drill THEN 'drill' ELSE 'owner_approval' END,
         v_staged.evidence, v_staged.staging_run_id, v_go_live.approved_by, v_go_live.approved_at,
         v_go_live.id, v_staged.id, p_published_by);
      UPDATE public.cincy_voices_leaders l
         SET headshot_path = v_staged.headshot_path
       WHERE l.id = v_staged.leader_id;
      v_headshots := v_headshots + 1;

    ELSIF v_staged.item_kind = 'quote' THEN
      INSERT INTO public.cincy_voices_publication_ledger
        (item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, format_id,
         review_version, public_quote_id, content_sha256, permission_basis, evidence, packet_id,
         approved_by, approved_at, go_live_id, staged_item_id, published_by)
      VALUES
        ('quote', v_staged.is_drill, v_staged.leader_id, v_staged.participant_id,
         v_staged.on_camera_participant_ids, v_staged.format_id, v_staged.review_version,
         v_staged.public_quote_id, v_staged.content_sha256,
         CASE WHEN v_staged.is_drill THEN 'drill' ELSE 'owner_approval' END,
         v_staged.evidence, v_staged.staging_run_id, v_go_live.approved_by, v_go_live.approved_at,
         v_go_live.id, v_staged.id, p_published_by)
      RETURNING id INTO v_ledger_id;
      INSERT INTO public.cincy_voices_public_quotes
        (id, ledger_id, leader_id, event_year, quote_text, display_order)
      VALUES
        (v_staged.public_quote_id, v_ledger_id, v_staged.leader_id, v_staged.event_year,
         v_staged.quote_text, v_staged.display_order);
      v_quotes := v_quotes + 1;

    ELSE
      INSERT INTO public.cincy_voices_publication_ledger
        (item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, format_id,
         review_version, mux_asset_id, mux_playback_id, public_clip_id, content_sha256,
         permission_basis, evidence, packet_id, approved_by, approved_at, go_live_id,
         staged_item_id, published_by)
      VALUES
        ('clip', v_staged.is_drill, v_staged.leader_id, v_staged.participant_id,
         v_staged.on_camera_participant_ids, v_staged.format_id, v_staged.review_version,
         v_staged.mux_asset_id, v_staged.mux_playback_id, v_staged.public_clip_id,
         v_staged.content_sha256, CASE WHEN v_staged.is_drill THEN 'drill' ELSE 'owner_approval' END,
         v_staged.evidence, v_staged.staging_run_id, v_go_live.approved_by, v_go_live.approved_at,
         v_go_live.id, v_staged.id, p_published_by)
      RETURNING id INTO v_ledger_id;
      INSERT INTO public.cincy_voices_public_clips
        (id, ledger_id, leader_id, event_year, kind, title, transcript, duration_ms,
         mux_playback_id, topic_id, display_order)
      VALUES
        (v_staged.public_clip_id, v_ledger_id, v_staged.leader_id, v_staged.event_year,
         v_staged.kind, v_staged.title, v_staged.transcript, v_staged.duration_ms,
         v_staged.mux_playback_id, v_staged.topic_id, v_staged.display_order);
      v_clips := v_clips + 1;
    END IF;

    UPDATE public.cincy_voices_staged_items x SET status = 'published' WHERE x.id = v_staged.id;
  END LOOP;
  IF v_profiles + v_headshots + v_clips + v_quotes <> pg_catalog.jsonb_array_length(v_go_live.items) THEN
    RAISE EXCEPTION 'go-live % lists an item that is not in the staged items table', v_go_live.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN pg_catalog.jsonb_build_object('go_live_id', v_go_live.id, 'profiles', v_profiles,
                                       'headshots', v_headshots, 'clips', v_clips,
                                       'quotes', v_quotes);
END;
$publish$;

REVOKE ALL ON FUNCTION public.cincy_voices_go_live_publish(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cincy_voices_go_live_publish(uuid, text) TO service_role;

-- ── 9. Preview of the staged site (decision 37) ──────────────────────────────
-- One row at most: the SHA-256 of the preview secret, which itself lives only in the site's
-- server settings. Writing a new value ends every preview link; deleting the row turns the
-- preview off.
CREATE TABLE public.cincy_voices_preview_access (
  id            boolean PRIMARY KEY DEFAULT true CHECK (id),
  secret_sha256 text NOT NULL CHECK (secret_sha256 ~ '^[0-9a-f]{64}$'),
  set_by        text NOT NULL CHECK (btrim(set_by) <> ''),
  set_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.cincy_voices_preview_access IS
  'Private. The SHA-256 of the staged-site preview secret. A new value ends every preview; no row means no preview.';

ALTER TABLE public.cincy_voices_preview_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cincy_voices_preview_access FROM PUBLIC, anon, authenticated, authenticator;
GRANT ALL ON public.cincy_voices_preview_access TO service_role;

-- What the site will look like after the next real go-live: every staged clip and quote and every
-- leader row a staged item touches, as those rows will read then. Only leaders who will be public and
-- are not in the test cohort, the same rule the public clip policy applies. Drill and withdrawn
-- items never appear. The site calls this with its public key and the secret, only on a preview
-- request, and never caches the answer. The leader fields are named one by one, so nothing the
-- public key cannot read today, such as a vault token, can ever leave through here.
CREATE FUNCTION public.cincy_voices_staged_preview(p_secret text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $preview$
DECLARE
  v_expected text;
  v_leaders  pg_catalog.jsonb;
  v_clips    pg_catalog.jsonb;
  v_quotes   pg_catalog.jsonb;
BEGIN
  SELECT a.secret_sha256 INTO v_expected FROM public.cincy_voices_preview_access a;
  IF v_expected IS NULL OR p_secret IS NULL OR pg_catalog.length(p_secret) < 32
     OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_secret, 'UTF8')), 'hex')
        <> v_expected THEN
    RAISE EXCEPTION 'preview refused' USING ERRCODE = 'insufficient_privilege';
  END IF;

  WITH staged AS (
    SELECT s.* FROM public.cincy_voices_staged_items s
     WHERE s.status = 'staged' AND NOT s.is_drill
  ), leader AS (
    SELECT r.id, r.name, r.slug, r.role, r.company, r.headshot_drive_folder_id, r.bio_summary,
           r.expertise_tags, r.hero_quote, r.hero_segment_id, r.micro_clip_url, r.website_url,
           r.linkedin_url, r.created_at, r.downloads_enabled, r.cohort,
           coalesce(h.headshot_path, r.headshot_path) AS headshot_path
      FROM public.cincy_voices_leaders l
      LEFT JOIN staged p ON p.leader_id = l.id AND p.item_kind = 'profile'
      LEFT JOIN staged h ON h.leader_id = l.id AND h.item_kind = 'headshot'
      CROSS JOIN LATERAL pg_catalog.jsonb_populate_record(
        l, coalesce(p.leader_values, '{}'::pg_catalog.jsonb)) AS r
     WHERE l.id IN (SELECT x.leader_id FROM staged x)
       AND r.visibility = 'public'
       AND r.cohort IS DISTINCT FROM 'test'
  )
  SELECT
    coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', v.id, 'name', v.name, 'slug', v.slug, 'role', v.role, 'company', v.company,
                'headshot_drive_folder_id', v.headshot_drive_folder_id,
                'bio_summary', v.bio_summary, 'expertise_tags', v.expertise_tags,
                'hero_quote', v.hero_quote, 'hero_segment_id', v.hero_segment_id,
                'micro_clip_url', v.micro_clip_url, 'website_url', v.website_url,
                'linkedin_url', v.linkedin_url, 'created_at', v.created_at,
                'downloads_enabled', v.downloads_enabled, 'cohort', v.cohort,
                'headshot_path', v.headshot_path) ORDER BY v.id)
                FROM leader v), '[]'::pg_catalog.jsonb),
    coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', c.public_clip_id, 'leader_id', c.leader_id, 'event_year', c.event_year,
                'kind', c.kind, 'title', c.title, 'transcript', c.transcript,
                'duration_ms', c.duration_ms, 'mux_playback_id', c.mux_playback_id,
                'topic_id', c.topic_id, 'display_order', c.display_order,
                'published_at', c.staged_at)
                ORDER BY c.leader_id, c.display_order, c.staged_at, c.public_clip_id)
                FROM staged c JOIN leader v ON v.id = c.leader_id
               WHERE c.item_kind = 'clip'), '[]'::pg_catalog.jsonb),
    coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', q.public_quote_id, 'leader_id', q.leader_id, 'event_year', q.event_year,
                'quote_text', q.quote_text, 'display_order', q.display_order,
                'published_at', q.staged_at)
                ORDER BY q.leader_id, q.display_order, q.staged_at, q.public_quote_id)
                FROM staged q JOIN leader v ON v.id = q.leader_id
               WHERE q.item_kind = 'quote'), '[]'::pg_catalog.jsonb)
    INTO v_leaders, v_clips, v_quotes;

  RETURN pg_catalog.jsonb_build_object('leaders', v_leaders, 'clips', v_clips, 'quotes', v_quotes);
END;
$preview$;

REVOKE ALL ON FUNCTION public.cincy_voices_staged_preview(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cincy_voices_staged_preview(text) TO anon, service_role;

-- ── 10. Public headshot bucket ───────────────────────────────────────────────
-- Public read by address only. A bucket that already exists under this name stops the
-- migration, so its settings are never taken on trust.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('cincy-voices-public-headshots', 'cincy-voices-public-headshots', true, 1048576,
        ARRAY['image/jpeg']);

-- A bucket is only as closed as the policies on storage.objects, and a policy that names no
-- bucket covers every bucket. This one keeps the public roles from listing, uploading, changing
-- or deleting anything in this bucket whatever other policies exist now or later. It holds true
-- for every other bucket, so it changes nothing there. Reading a file by its address does not
-- go through these policies.
CREATE POLICY "cincy-voices-public-headshots: server only"
  ON storage.objects
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (bucket_id IS DISTINCT FROM 'cincy-voices-public-headshots')
  WITH CHECK (bucket_id IS DISTINCT FROM 'cincy-voices-public-headshots');

COMMIT;
