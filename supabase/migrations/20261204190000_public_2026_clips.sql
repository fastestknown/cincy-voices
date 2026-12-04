-- 2026 class goes public: public clips, publication ledger, headshot path, headshot bucket.
--
-- Additive only. Site code deployed before this migration ignores every object created here.
-- Apply this BEFORE deploying code that reads cincy_voices_leaders.headshot_path or
-- cincy_voices_public_clips: the site turns a failed read into an empty list.
--
-- Nothing here references a portal (cv2_*) table. Portal IDs are stored as plain values so this
-- project can never block a change the portal workstream makes.
BEGIN;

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
  permission_basis          text NOT NULL
    CHECK (permission_basis IN ('participant_release', 'written_exception', 'drill')),
  consent_id                uuid,
  exception_reference       text,
  delivery_notice_at        timestamptz,
  delivery_message_ref      text,
  window_closed_at          timestamptz,
  evidence                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  packet_id                 text NOT NULL CHECK (btrim(packet_id) <> ''),
  approved_by               text NOT NULL CHECK (btrim(approved_by) <> ''),
  approved_at               timestamptz NOT NULL,
  published_at              timestamptz NOT NULL DEFAULT now(),
  published_by              text NOT NULL CHECK (btrim(published_by) <> ''),
  takedown_at               timestamptz,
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
  -- A real person's item needs who they are and the delivery evidence the window was counted from.
  CONSTRAINT cincy_voices_publication_ledger_person_fields CHECK (
    is_drill OR (
      participant_id IS NOT NULL AND delivery_notice_at IS NOT NULL
      AND btrim(coalesce(delivery_message_ref, '')) <> '' AND window_closed_at IS NOT NULL)),
  -- Backstop for the go-live rule: nothing is recorded as published before its window closed.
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
  'Clips from the 2026 pipeline that are live on the public site. Each row needs a live ledger row. Readable by the public only while its leader row is public.';

CREATE INDEX cincy_voices_public_clips_leader_idx ON public.cincy_voices_public_clips (leader_id);
CREATE INDEX cincy_voices_public_clips_topic_idx ON public.cincy_voices_public_clips (topic_id)
  WHERE topic_id IS NOT NULL;

-- ── 3. Guards ────────────────────────────────────────────────────────────────
CREATE FUNCTION public.cincy_voices_publication_ledger_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $guard$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'the publication ledger is never truncated' USING ERRCODE = 'restrict_violation';
  ELSIF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'publication ledger rows are never deleted' USING ERRCODE = 'restrict_violation';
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
  IF EXISTS (SELECT 1 FROM public.cincy_voices_public_clips c WHERE c.ledger_id = OLD.id) THEN
    RAISE EXCEPTION 'remove the public clip row before stamping ledger row %', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE TRIGGER cincy_voices_publication_ledger_guard_row
  BEFORE UPDATE OR DELETE ON public.cincy_voices_publication_ledger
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
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.cincy_voices_publication_ledger l
      WHERE l.id = NEW.ledger_id
        AND l.item_kind = 'clip'
        AND l.takedown_at IS NULL
        AND l.public_clip_id = NEW.id
        AND l.leader_id = NEW.leader_id
        AND l.mux_playback_id = NEW.mux_playback_id
    ) THEN
      RAISE EXCEPTION 'public clip % has no matching live ledger row', NEW.id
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

-- ── 4. Row-level security and grants ─────────────────────────────────────────
ALTER TABLE public.cincy_voices_publication_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cincy_voices_public_clips ENABLE ROW LEVEL SECURITY;

-- The ledger has no policy: the public roles cannot read it at all.
CREATE POLICY "Public read under a public leader"
  ON public.cincy_voices_public_clips
  FOR SELECT
  TO anon, authenticated
  USING (EXISTS (
    SELECT 1 FROM public.cincy_voices_leaders l
    WHERE l.id = cincy_voices_public_clips.leader_id AND l.visibility = 'public'));

REVOKE ALL ON public.cincy_voices_publication_ledger FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.cincy_voices_public_clips FROM PUBLIC, anon, authenticated;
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
-- Public read by address only. No policy lets a public role list, upload or delete.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('cincy-voices-public-headshots', 'cincy-voices-public-headshots', true, 1048576,
        ARRAY['image/jpeg'])
ON CONFLICT (id) DO NOTHING;

COMMIT;
