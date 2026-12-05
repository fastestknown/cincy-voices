-- 2026 class goes public: public clips, publication ledger, headshot path, headshot bucket.
--
-- Additive only. Site code deployed before this migration ignores every object created here.
-- Apply this BEFORE deploying code that reads cincy_voices_leaders.headshot_path or
-- cincy_voices_public_clips: the site turns a failed read into an empty list.
--
-- Nothing here references a portal (cv2_*) table. Portal IDs are stored as plain values so this
-- project can never block a change the portal workstream makes.
BEGIN;

-- Every page of the public site reads the leaders table, and this migration needs a brief
-- exclusive lock on it. If another session holds that table, give up after three seconds and
-- change nothing, instead of making every visitor's read queue behind this one.
SET LOCAL lock_timeout = '3s';

-- ── 1. Publication ledger ────────────────────────────────────────────────────
-- Private. One row per item ever published (a clip or a headshot). Never deleted.
-- The only change allowed after insert is the one-time takedown stamp.
CREATE TABLE public.cincy_voices_publication_ledger (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_kind                 text NOT NULL CHECK (item_kind IN ('clip', 'headshot')),
  is_drill                  boolean NOT NULL DEFAULT false,
  leader_id                 uuid NOT NULL REFERENCES public.cincy_voices_leaders(id),
  participant_id            uuid,           -- portal ID, no foreign key on purpose
  on_camera_participant_ids uuid[] NOT NULL DEFAULT '{}',
  format_id                 text,           -- clip: the exact private version published
  review_version            text,
  source_deliverable_id     uuid,           -- headshot: the portal file used, when there is one
  mux_asset_id              text,
  mux_playback_id           text,           -- clip: the public video ID
  public_clip_id            uuid,
  headshot_path             text,
  -- What was approved, as one fingerprint. Clip: cincy_voices_public_clip_fingerprint() of the
  -- public row. Headshot: SHA-256 of the published file.
  content_sha256            text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  permission_basis          text NOT NULL
    CHECK (permission_basis IN ('participant_release', 'signup_consent', 'written_exception', 'drill')),
  consent_id                uuid,
  exception_reference       text,
  delivery_notice_at        timestamptz,
  delivery_message_ref      text,
  window_closed_at          timestamptz,
  evidence                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  packet_id                 text NOT NULL CHECK (btrim(packet_id) <> ''),
  approved_by               text NOT NULL CHECK (btrim(approved_by) <> ''),
  approved_at               timestamptz NOT NULL,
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
      WHEN 'headshot' THEN
        headshot_path IS NOT NULL AND mux_playback_id IS NULL AND public_clip_id IS NULL
    END),
  CONSTRAINT cincy_voices_publication_ledger_drill_basis CHECK (
    is_drill = (permission_basis = 'drill')),
  CONSTRAINT cincy_voices_publication_ledger_release_basis CHECK (
    permission_basis <> 'participant_release' OR consent_id IS NOT NULL),
  CONSTRAINT cincy_voices_publication_ledger_exception_basis CHECK (
    permission_basis <> 'written_exception' OR btrim(coalesce(exception_reference, '')) <> ''),
  -- Consent given at sign-up (Ford, 2026-12-05) cites no signed release and no exception.
  CONSTRAINT cincy_voices_publication_ledger_signup_basis CHECK (
    permission_basis <> 'signup_consent' OR (consent_id IS NULL AND exception_reference IS NULL)),
  -- A real person's item needs who they are and the delivery evidence the window was counted from.
  CONSTRAINT cincy_voices_publication_ledger_person_fields CHECK (
    is_drill OR (
      participant_id IS NOT NULL AND delivery_notice_at IS NOT NULL
      AND btrim(coalesce(delivery_message_ref, '')) <> '' AND window_closed_at IS NOT NULL)),
  -- Backstop for the go-live rule: nothing is recorded as published before its window closed.
  -- published_at is the database clock (see the guard), so this is a check against real time.
  CONSTRAINT cincy_voices_publication_ledger_window_order CHECK (
    is_drill OR (delivery_notice_at < window_closed_at AND window_closed_at <= published_at)),
  CONSTRAINT cincy_voices_publication_ledger_approval_order CHECK (approved_at <= published_at),
  CONSTRAINT cincy_voices_publication_ledger_takedown_fields CHECK (
    (takedown_at IS NULL AND takedown_reason IS NULL AND takedown_by IS NULL)
    OR (takedown_at IS NOT NULL AND takedown_at >= published_at
        AND btrim(coalesce(takedown_reason, '')) <> '' AND btrim(coalesce(takedown_by, '')) <> ''))
);

COMMENT ON TABLE public.cincy_voices_publication_ledger IS
  'Private permission record for everything published to the public site from the 2026 pipeline. Append-only: the only allowed change is the one-time takedown stamp.';

-- At most one live publication per clip format, and one live headshot per leader.
CREATE UNIQUE INDEX cincy_voices_publication_ledger_live_clip
  ON public.cincy_voices_publication_ledger (format_id)
  WHERE item_kind = 'clip' AND takedown_at IS NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_live_headshot
  ON public.cincy_voices_publication_ledger (leader_id)
  WHERE item_kind = 'headshot' AND takedown_at IS NULL;
-- A public video ID, a public clip ID and a headshot file name each belong to one ledger row for
-- good. A republish after a takedown always gets new ones.
CREATE UNIQUE INDEX cincy_voices_publication_ledger_playback_once
  ON public.cincy_voices_publication_ledger (mux_playback_id)
  WHERE mux_playback_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_clip_id_once
  ON public.cincy_voices_publication_ledger (public_clip_id)
  WHERE public_clip_id IS NOT NULL;
CREATE UNIQUE INDEX cincy_voices_publication_ledger_headshot_path_once
  ON public.cincy_voices_publication_ledger (headshot_path)
  WHERE headshot_path IS NOT NULL;
CREATE INDEX cincy_voices_publication_ledger_leader_idx
  ON public.cincy_voices_publication_ledger (leader_id);
CREATE INDEX cincy_voices_publication_ledger_participant_idx
  ON public.cincy_voices_publication_ledger (participant_id);

-- ── 2. Public clips ──────────────────────────────────────────────────────────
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

-- ── 3. Guards ────────────────────────────────────────────────────────────────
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
    -- The publication time is the database clock, never a value the caller sends. The window
    -- and approval checks on the table compare against it.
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
  -- The public side goes first: the clip row, or the path on the leader row.
  IF EXISTS (SELECT 1 FROM public.cincy_voices_public_clips c WHERE c.ledger_id = OLD.id) THEN
    RAISE EXCEPTION 'remove the public clip row before stamping ledger row %', OLD.id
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

REVOKE ALL ON FUNCTION public.cincy_voices_publication_ledger_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_public_clips_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cincy_voices_public_clip_fingerprint(text, text, integer, text, text, text, integer, uuid)
  FROM PUBLIC, anon, authenticated;

-- ── 4. Row-level security and grants ─────────────────────────────────────────
ALTER TABLE public.cincy_voices_publication_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_public_clips ENABLE ROW LEVEL SECURITY;

-- The ledger has no policy: the public roles cannot read it at all.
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

-- authenticator is the API's login role. This database's default privileges hand it a read
-- right on every new table; neither table needs it.
REVOKE ALL ON public.cincy_voices_publication_ledger FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON public.cincy_voices_public_clips FROM PUBLIC, anon, authenticated, authenticator;
-- Every column except ledger_id. A wildcard read is refused on purpose.
GRANT SELECT (id, leader_id, event_year, kind, title, transcript, duration_ms,
              mux_playback_id, topic_id, display_order, published_at)
  ON public.cincy_voices_public_clips TO anon, authenticated;
GRANT ALL ON public.cincy_voices_publication_ledger TO service_role;
GRANT ALL ON public.cincy_voices_public_clips TO service_role;

-- ── 5. Headshot path on the leader row ───────────────────────────────────────
-- A random file name inside the public headshot bucket. Empty means the site uses
-- /headshots/<slug>.jpg as before.
ALTER TABLE public.cincy_voices_leaders
  ADD COLUMN headshot_path text
  CONSTRAINT cincy_voices_leaders_headshot_path_check CHECK (
    headshot_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$');
GRANT SELECT (headshot_path) ON public.cincy_voices_leaders TO anon, authenticated;

-- ── 6. Public headshot bucket ────────────────────────────────────────────────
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
