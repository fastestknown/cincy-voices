-- Disposable PostgreSQL only; never run fixture setup on a real project.
-- Run with:  bash tests/run-sql-test.sh tests/public-2026-access.sql
--
-- Builds stub roles and tables, loads the vault migration and the public-2026 migration
-- unchanged, then asserts what each role can and cannot do. Every name and ID is synthetic.
\set ON_ERROR_STOP on

-- ── Fixture: roles and the tables the migrations depend on ───────────────────
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE authenticator;
CREATE ROLE service_role BYPASSRLS;

-- Supabase's stock default privileges, plus the read right this project's database gives its
-- API login role: a new table in public starts wide open to these roles until a migration
-- closes it. Production's own defaults are narrower. The test uses the widest ones so that
-- every REVOKE in the migration has work to do.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO authenticator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TABLE public.cincy_voices_leaders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, role text, company text, leader_profile_id uuid,
  headshot_drive_folder_id text, expertise_tags text[] DEFAULT '{}'::text[], bio_summary text,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  slug text UNIQUE, hero_quote text, hero_segment_id uuid, micro_clip_url text,
  website_url text, linkedin_url text, vault_token uuid DEFAULT gen_random_uuid(),
  downloads_enabled boolean NOT NULL DEFAULT false,
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  cohort text NOT NULL DEFAULT 'round_two' CHECK (cohort IN ('round_one', 'round_two', 'test'))
);
ALTER TABLE public.cincy_voices_leaders ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Public read" ON public.cincy_voices_leaders FOR SELECT USING (visibility = 'public');
GRANT ALL ON public.cincy_voices_leaders TO anon, authenticated, service_role;

CREATE TABLE public.cincy_voices_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text, name text, color text,
  description text, sort_order integer, created_at timestamptz DEFAULT now()
);
ALTER TABLE public.cincy_voices_topics ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Public read" ON public.cincy_voices_topics FOR SELECT USING (true);
GRANT SELECT ON public.cincy_voices_topics TO anon, authenticated;
GRANT ALL ON public.cincy_voices_topics TO service_role;

-- File storage, reduced to what the migration touches. As in a Supabase database, the public
-- roles hold table rights on storage.objects and row policies are the only gate.
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (
  id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
  file_size_limit bigint, allowed_mime_types text[]
);
CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text REFERENCES storage.buckets(id),
  name text NOT NULL
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated, service_role;
-- The mistake the migration has to survive: someone else's policy that names no bucket.
CREATE POLICY "fixture: a careless policy that names no bucket" ON storage.objects
  FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
INSERT INTO storage.buckets (id, name) VALUES ('fixture-other-bucket', 'fixture-other-bucket');

-- ── Test helpers ─────────────────────────────────────────────────────────────
CREATE SCHEMA t;

-- The statement must be refused with exactly this SQLSTATE.
CREATE FUNCTION t.expect_fail(p_sql text, p_state text, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = p_state THEN RETURN; END IF;
    RAISE EXCEPTION 'FAIL %: expected SQLSTATE %, got % (%)', p_label, p_state, SQLSTATE, SQLERRM;
  END;
  RAISE EXCEPTION 'FAIL %: the statement succeeded but must be refused', p_label;
END $$;

CREATE FUNCTION t.expect_count(p_sql text, p_n bigint, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v bigint;
BEGIN
  EXECUTE p_sql INTO v;
  IF v IS DISTINCT FROM p_n THEN
    RAISE EXCEPTION 'FAIL %: expected %, got %', p_label, p_n, v;
  END IF;
END $$;

-- A second session, for the checks that need two at once.
CREATE EXTENSION dblink;
SELECT dblink_connect('second', 'host=127.0.0.1 dbname=' || current_database() || ' user=' || current_user);

-- ── Candidate migrations, unchanged ──────────────────────────────────────────
\i /w/supabase/migrations/20261106180000_protect_vault_credentials.sql

-- First attempt, while another session holds the leaders table the way a long read does. The
-- migration must give up within seconds and leave nothing behind, instead of waiting with
-- every visitor's read queued behind it. The ten-second limit only keeps this test from
-- hanging if the migration ever loses its own, shorter one.
\set migration `cat /w/supabase/migrations/20261204190000_public_2026_clips.sql`
SELECT dblink_exec('second', $$SET statement_timeout = '10s'$$);
BEGIN;
SELECT count(*) AS leaders_read_by_the_open_session FROM public.cincy_voices_leaders;
SELECT t.expect_fail(format('SELECT dblink_exec(%L, %L)', 'second', :'migration'),
  '55P03', 'the migration gives up on a busy leaders table instead of queueing');
COMMIT;
SELECT dblink_exec('second', 'ROLLBACK');
SELECT dblink_exec('second', 'RESET statement_timeout');
SELECT t.expect_count($q$SELECT count(*) FROM (VALUES
    (to_regclass('public.cincy_voices_staged_items')::text),
    (to_regclass('public.cincy_voices_go_lives')::text),
    (to_regclass('public.cincy_voices_publication_ledger')::text),
    (to_regclass('public.cincy_voices_public_clips')::text),
    (to_regclass('public.cincy_voices_preview_access')::text),
    (to_regproc('public.cincy_voices_public_clip_fingerprint')::text),
    (to_regproc('public.cincy_voices_go_live_publish')::text),
    (to_regproc('public.cincy_voices_staged_preview')::text),
    ((SELECT column_name::text FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'cincy_voices_leaders' AND column_name = 'headshot_path')),
    ((SELECT id FROM storage.buckets WHERE id = 'cincy-voices-public-headshots')),
    ((SELECT policyname::text FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'RESTRICTIVE'))
  ) AS left_behind(what) WHERE what IS NOT NULL$q$, 0,
  'the attempt that gave up left nothing behind');

-- Second attempt, with the table free.
\i /w/supabase/migrations/20261204190000_public_2026_clips.sql

-- ── Test helpers for rows of the new tables ──────────────────────────────────
-- A valid ledger row for a real person's clip. Tests override single fields.
CREATE FUNCTION t.ledger_defaults() RETURNS jsonb LANGUAGE sql VOLATILE AS $$
  SELECT jsonb_build_object(
    'id', gen_random_uuid(), 'item_kind', 'clip', 'is_drill', false,
    'leader_id', 'aaaaaaaa-0000-4000-8000-000000000001',
    'participant_id', gen_random_uuid(), 'on_camera_participant_ids', '[]'::jsonb,
    'format_id', 'fmt-' || gen_random_uuid(), 'review_version', 'v1',
    'mux_asset_id', 'asset-' || gen_random_uuid(), 'mux_playback_id', 'pb-' || gen_random_uuid(),
    'public_clip_id', gen_random_uuid(), 'headshot_path', NULL,
    'permission_basis', 'owner_approval',
    'packet_id', 'cv-public-2026-test-01', 'approved_by', 'Synthetic approver',
    'approved_at', now() - interval '1 day', 'published_by', 'synthetic test')
$$;

-- What the public sees of a clip. A ledger row is approved for exactly this; tests override
-- single fields, in the ledger row, in the clip row, or in both.
CREATE FUNCTION t.content_defaults() RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'event_year', 2026, 'kind', 'solo', 'title', 'Synthetic title',
    'transcript', 'Synthetic transcript.', 'duration_ms', 60000, 'topic_id', NULL)
$$;

-- Every ledger row needs a go-live record that lists its staged item (decision 36). The ledger
-- tests below are about the ledger's own rules, so each row they insert gets a backing made to
-- match it: a staged item and a go-live record written with every trigger off, which only a
-- superuser can do. The staging and go-live rules are tested on their own further down.
-- When even the backing cannot be written, the row is meant to fail for a reason of its own;
-- it then gets a valid backing that does not match it, and the ledger's own checks, which run
-- before the go-live check, still decide.
CREATE FUNCTION t.backing(r jsonb, c jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_staged  uuid := gen_random_uuid();
  v_go_live uuid := gen_random_uuid();
  s         jsonb;
BEGIN
  PERFORM set_config('session_replication_role', 'replica', true);
  s := jsonb_build_object(
    'id', v_staged, 'item_kind', r -> 'item_kind', 'is_drill', r -> 'is_drill',
    'leader_id', r -> 'leader_id', 'participant_id', r -> 'participant_id',
    'on_camera_participant_ids', r -> 'on_camera_participant_ids', 'staging_run_id', r -> 'packet_id',
    'format_id', r -> 'format_id', 'review_version', r -> 'review_version',
    'mux_asset_id', r -> 'mux_asset_id', 'mux_playback_id', r -> 'mux_playback_id',
    'public_clip_id', r -> 'public_clip_id', 'headshot_path', r -> 'headshot_path',
    'source_deliverable_id', r -> 'source_deliverable_id', 'content_sha256', r -> 'content_sha256');
  IF r ->> 'item_kind' = 'clip' THEN
    s := s || c || jsonb_build_object('display_order', 0);
  END IF;
  BEGIN
    INSERT INTO public.cincy_voices_staged_items
      (id, item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, staging_run_id,
       format_id, review_version, mux_asset_id, mux_playback_id, public_clip_id, event_year, kind,
       title, transcript, duration_ms, topic_id, display_order, headshot_path, source_deliverable_id,
       content_sha256, staged_by)
    SELECT id, item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, staging_run_id,
           format_id, review_version, mux_asset_id, mux_playback_id, public_clip_id, event_year, kind,
           title, transcript, duration_ms, topic_id, display_order, headshot_path, source_deliverable_id,
           content_sha256, 'synthetic test'
      FROM jsonb_to_record(s) AS x(
        id uuid, item_kind text, is_drill boolean, leader_id uuid, participant_id uuid,
        on_camera_participant_ids uuid[], staging_run_id text, format_id text, review_version text,
        mux_asset_id text, mux_playback_id text, public_clip_id uuid, event_year smallint, kind text,
        title text, transcript text, duration_ms integer, topic_id uuid, display_order integer,
        headshot_path text, source_deliverable_id uuid, content_sha256 text);
    INSERT INTO public.cincy_voices_go_lives (id, is_drill, approved_by, approved_words, approved_at, items, recorded_by)
    VALUES (v_go_live, coalesce((r ->> 'is_drill')::boolean, false), r ->> 'approved_by', 'Synthetic yes',
            (r ->> 'approved_at')::timestamptz,
            jsonb_build_array(jsonb_build_object('staged_item_id', v_staged, 'content_sha256', r ->> 'content_sha256')),
            'synthetic test');
  EXCEPTION WHEN OTHERS THEN
    v_staged := gen_random_uuid();
    v_go_live := gen_random_uuid();
    INSERT INTO public.cincy_voices_staged_items
      (id, item_kind, leader_id, participant_id, staging_run_id, format_id, review_version, mux_asset_id,
       mux_playback_id, public_clip_id, event_year, kind, title, transcript, duration_ms, display_order,
       content_sha256, staged_by)
    VALUES (v_staged, 'clip', 'aaaaaaaa-0000-4000-8000-000000000001', gen_random_uuid(), 'cv-stage-2026-test-00',
            'fmt-' || gen_random_uuid(), 'v1', 'asset-' || gen_random_uuid(), 'pb-' || gen_random_uuid(),
            gen_random_uuid(), 2026, 'solo', 'Unrelated', 'Unrelated.', 1000, 0, repeat('cd', 32), 'synthetic test');
    INSERT INTO public.cincy_voices_go_lives (id, approved_by, approved_words, approved_at, items, recorded_by)
    VALUES (v_go_live, 'Synthetic approver', 'Synthetic yes', now(),
            jsonb_build_array(jsonb_build_object('staged_item_id', v_staged, 'content_sha256', repeat('cd', 32))),
            'synthetic test');
  END;
  PERFORM set_config('session_replication_role', 'origin', true);
  RETURN r || jsonb_build_object('go_live_id', v_go_live, 'staged_item_id', v_staged);
END $$;

-- After a ledger row goes in, its staged item counts as published, so the same format can be
-- staged again later, as it would be for a republish.
CREATE FUNCTION t.mark_published(p_staged uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  UPDATE public.cincy_voices_staged_items SET status = 'published' WHERE id = p_staged
$$;

-- Content keys in p describe the clip the row is approved for and go into its fingerprint.
-- Every other key overrides a ledger field. A content_sha256 key overrides the fingerprint.
-- The insert runs as the calling role; only its backing is written by the superuser.
CREATE FUNCTION t.ledger_insert(p jsonb) RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  c jsonb := t.content_defaults();
  r jsonb := t.ledger_defaults();
  k text;
BEGIN
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF c ? k THEN c := c || jsonb_build_object(k, p -> k);
    ELSE r := r || jsonb_build_object(k, p -> k);
    END IF;
  END LOOP;
  IF NOT r ? 'content_sha256' THEN
    r := r || jsonb_build_object('content_sha256', CASE r ->> 'item_kind'
      WHEN 'headshot' THEN repeat('ab', 32)
      ELSE public.cincy_voices_public_clip_fingerprint(
        r ->> 'format_id', r ->> 'review_version', (c ->> 'event_year')::integer, c ->> 'kind',
        c ->> 'title', c ->> 'transcript', (c ->> 'duration_ms')::integer, (c ->> 'topic_id')::uuid)
      END);
  END IF;
  r := t.backing(r, c);
  EXECUTE format($f$
    INSERT INTO public.cincy_voices_publication_ledger
      (id, item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, format_id,
       review_version, mux_asset_id, mux_playback_id, public_clip_id, headshot_path, content_sha256,
       permission_basis, packet_id, approved_by, approved_at, go_live_id, staged_item_id, published_at,
       published_by, takedown_at, takedown_reason, takedown_by)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
       id uuid, item_kind text, is_drill boolean, leader_id uuid, participant_id uuid,
       on_camera_participant_ids uuid[], format_id text, review_version text, mux_asset_id text,
       mux_playback_id text, public_clip_id uuid, headshot_path text, content_sha256 text,
       permission_basis text, packet_id text, approved_by text, approved_at timestamptz,
       go_live_id uuid, staged_item_id uuid, published_at timestamptz,
       published_by text, takedown_at timestamptz, takedown_reason text, takedown_by text)$f$,
    r::text);
  PERFORM t.mark_published((r ->> 'staged_item_id')::uuid);
END $$;

CREATE FUNCTION t.ledger_insert_sql(p jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT format('SELECT t.ledger_insert(%L::jsonb)', p::text)
$$;

-- A staged item through the real path, as the calling role. A clip by default; p overrides
-- single fields. A clip's or quote's fingerprint is worked out from its content unless p gives one.
CREATE FUNCTION t.stage_sql(p jsonb) RETURNS text LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  r jsonb := jsonb_build_object(
    'id', gen_random_uuid(), 'item_kind', 'clip', 'is_drill', false,
    'leader_id', 'aaaaaaaa-0000-4000-8000-000000000001', 'participant_id', gen_random_uuid(),
    'on_camera_participant_ids', '[]'::jsonb, 'staging_run_id', 'cv-stage-2026-test-01',
    'staged_by', 'synthetic test');
BEGIN
  r := r || CASE coalesce(p ->> 'item_kind', 'clip')
    WHEN 'clip' THEN t.content_defaults() || jsonb_build_object(
      'format_id', 'fmt-' || gen_random_uuid(), 'review_version', 'v1',
      'mux_asset_id', 'asset-' || gen_random_uuid(), 'mux_playback_id', 'pb-' || gen_random_uuid(),
      'public_clip_id', gen_random_uuid(), 'display_order', 0)
    WHEN 'headshot' THEN jsonb_build_object(
      'headshot_path', gen_random_uuid() || '.jpg', 'content_sha256', repeat('ef', 32))
    WHEN 'quote' THEN jsonb_build_object(
      'format_id', 'fmt-' || gen_random_uuid(), 'review_version', 'v1', 'event_year', 2026,
      'quote_text', 'A synthetic quote, word for word.', 'public_quote_id', gen_random_uuid(),
      'display_order', 0)
    ELSE jsonb_build_object(
      'leader_values', '{"role": "Synthetic role"}'::jsonb, 'content_sha256', repeat('0', 64))
  END || p;
  IF r ->> 'item_kind' = 'clip' AND NOT p ? 'content_sha256' THEN
    r := r || jsonb_build_object('content_sha256', public.cincy_voices_public_clip_fingerprint(
      r ->> 'format_id', r ->> 'review_version', (r ->> 'event_year')::integer, r ->> 'kind',
      r ->> 'title', r ->> 'transcript', (r ->> 'duration_ms')::integer, (r ->> 'topic_id')::uuid));
  END IF;
  IF r ->> 'item_kind' = 'quote' AND NOT p ? 'content_sha256' THEN
    r := r || jsonb_build_object('content_sha256', public.cincy_voices_public_quote_fingerprint(
      r ->> 'format_id', r ->> 'review_version', (r ->> 'event_year')::integer, r ->> 'quote_text'));
  END IF;
  RETURN format($f$
    INSERT INTO public.cincy_voices_staged_items
      (id, item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, staging_run_id,
       format_id, review_version, mux_asset_id, mux_playback_id, public_clip_id, event_year, kind,
       title, transcript, duration_ms, topic_id, display_order, headshot_path, source_deliverable_id,
       leader_values, quote_text, public_quote_id, content_sha256, staged_by, staged_at, status,
       status_at, withdrawn_reason, withdrawn_by)
    SELECT id, item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, staging_run_id,
           format_id, review_version, mux_asset_id, mux_playback_id, public_clip_id, event_year, kind,
           title, transcript, duration_ms, topic_id, display_order, headshot_path, source_deliverable_id,
           leader_values, quote_text, public_quote_id, content_sha256, staged_by, coalesce(staged_at, now()),
           coalesce(status, 'staged'), coalesce(status_at, now()), withdrawn_reason, withdrawn_by
      FROM jsonb_to_record(%L::jsonb) AS x(
        id uuid, item_kind text, is_drill boolean, leader_id uuid, participant_id uuid,
        on_camera_participant_ids uuid[], staging_run_id text, format_id text, review_version text,
        mux_asset_id text, mux_playback_id text, public_clip_id uuid, event_year smallint, kind text,
        title text, transcript text, duration_ms integer, topic_id uuid, display_order integer,
        headshot_path text, source_deliverable_id uuid, leader_values jsonb, quote_text text,
        public_quote_id uuid, content_sha256 text, staged_by text, staged_at timestamptz, status text,
        status_at timestamptz, withdrawn_reason text, withdrawn_by text)$f$, r::text);
END $$;

-- A go-live record for the given staged items, each with the fingerprint it carries. p
-- overrides single fields, including the item list.
CREATE FUNCTION t.go_live_sql(p_items uuid[], p jsonb DEFAULT '{}'::jsonb) RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT format($f$
    INSERT INTO public.cincy_voices_go_lives
      (id, is_drill, approved_by, approved_words, approved_at, items, recorded_by, recorded_at)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
      id uuid, is_drill boolean, approved_by text, approved_words text, approved_at timestamptz,
      items jsonb, recorded_by text, recorded_at timestamptz)$f$,
    (jsonb_build_object(
       'id', gen_random_uuid(), 'is_drill', false, 'approved_by', 'Synthetic approver',
       'approved_words', 'Synthetic yes', 'approved_at', now(), 'recorded_by', 'synthetic test',
       'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('staged_item_id', s.id,
                                                                'content_sha256', s.content_sha256)
                                           ORDER BY u.n), '[]'::jsonb)
                   FROM unnest(p_items) WITH ORDINALITY AS u(id, n)
                   JOIN public.cincy_voices_staged_items s ON s.id = u.id))
     || p)::text)
$$;

-- The ledger row a go-live would write for one staged item, with single fields overridden.
CREATE FUNCTION t.ledger_from_staged_sql(p_staged uuid, p_go_live uuid, p jsonb DEFAULT '{}'::jsonb)
RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT format($f$
    INSERT INTO public.cincy_voices_publication_ledger
      (item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, format_id,
       review_version, mux_asset_id, mux_playback_id, public_clip_id, public_quote_id, headshot_path,
       source_deliverable_id, content_sha256, permission_basis, packet_id, approved_by, approved_at,
       go_live_id, staged_item_id, published_by)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
      item_kind text, is_drill boolean, leader_id uuid, participant_id uuid,
      on_camera_participant_ids uuid[], format_id text, review_version text, mux_asset_id text,
      mux_playback_id text, public_clip_id uuid, public_quote_id uuid, headshot_path text,
      source_deliverable_id uuid, content_sha256 text, permission_basis text, packet_id text,
      approved_by text, approved_at timestamptz, go_live_id uuid, staged_item_id uuid,
      published_by text)$f$,
    (jsonb_build_object(
       'item_kind', s.item_kind, 'is_drill', s.is_drill, 'leader_id', s.leader_id,
       'participant_id', s.participant_id, 'on_camera_participant_ids', to_jsonb(s.on_camera_participant_ids),
       'format_id', s.format_id, 'review_version', s.review_version, 'mux_asset_id', s.mux_asset_id,
       'mux_playback_id', s.mux_playback_id, 'public_clip_id', s.public_clip_id,
       'public_quote_id', s.public_quote_id,
       'headshot_path', s.headshot_path, 'source_deliverable_id', s.source_deliverable_id,
       'content_sha256', s.content_sha256,
       'permission_basis', CASE WHEN s.is_drill THEN 'drill' ELSE 'owner_approval' END,
       'packet_id', s.staging_run_id, 'approved_by', g.approved_by, 'approved_at', g.approved_at,
       'go_live_id', g.id, 'staged_item_id', s.id, 'published_by', 'synthetic test')
     || p)::text)
  FROM public.cincy_voices_staged_items s, public.cincy_voices_go_lives g
  WHERE s.id = p_staged AND g.id = p_go_live
$$;

-- The public clip row for a ledger row. Give it the same content overrides the ledger row got.
CREATE FUNCTION t.clip_insert_sql(p_ledger uuid, p jsonb DEFAULT '{}'::jsonb) RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT format($f$
    INSERT INTO public.cincy_voices_public_clips
      (id, ledger_id, leader_id, event_year, kind, title, transcript, duration_ms, mux_playback_id, topic_id)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
       id uuid, ledger_id uuid, leader_id uuid, event_year smallint, kind text, title text,
       transcript text, duration_ms integer, mux_playback_id text, topic_id uuid)$f$,
    (t.content_defaults()
       || jsonb_build_object('id', l.public_clip_id, 'ledger_id', l.id, 'leader_id', l.leader_id,
                             'mux_playback_id', l.mux_playback_id)
       || p)::text)
  FROM public.cincy_voices_publication_ledger l WHERE l.id = p_ledger
$$;

GRANT USAGE ON SCHEMA t TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- ── Seed (as the owner) ──────────────────────────────────────────────────────
INSERT INTO public.cincy_voices_leaders (id, name, slug, visibility, cohort) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 'Synthetic returning', 'synthetic-returning', 'public',  'round_one'),
  ('aaaaaaaa-0000-4000-8000-000000000002', 'Synthetic new',       'synthetic-new',       'public',  'round_two'),
  ('aaaaaaaa-0000-4000-8000-000000000003', 'Synthetic private',   'synthetic-private',   'private', 'round_two'),
  ('aaaaaaaa-0000-4000-8000-000000000004', 'Synthetic drill',     'synthetic-drill',     'private', 'test');
INSERT INTO public.cincy_voices_topics (id, slug, name) VALUES
  ('bbbbbbbb-0000-4000-8000-000000000001', 'synthetic-topic', 'Synthetic topic');

DO $$
BEGIN
  -- c1: a returning leader's clip. c3: under a private leader.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000001","format_id":"fmt-c1"}');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000003","format_id":"fmt-c3","leader_id":"aaaaaaaa-0000-4000-8000-000000000003"}');
  -- c2: a new leader's group clip in a topic, with the two people on camera listed.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000002","format_id":"fmt-c2","leader_id":"aaaaaaaa-0000-4000-8000-000000000002","kind":"group","topic_id":"bbbbbbbb-0000-4000-8000-000000000001","on_camera_participant_ids":["ffffffff-0000-4000-8000-000000000001","ffffffff-0000-4000-8000-000000000002"]}');
  -- c4: the drill, under a private leader in the test cohort, with no person fields at all.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000004","format_id":"fmt-drill","leader_id":"aaaaaaaa-0000-4000-8000-000000000004","is_drill":true,"permission_basis":"drill","participant_id":null}');
  -- h2: the new leader's headshot.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000005","item_kind":"headshot","leader_id":"aaaaaaaa-0000-4000-8000-000000000002","format_id":null,"review_version":null,"mux_asset_id":null,"mux_playback_id":null,"public_clip_id":null,"headshot_path":"dddddddd-0000-4000-8000-000000000002.jpg"}');

  EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000001');
  EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000002', '{"kind":"group","topic_id":"bbbbbbbb-0000-4000-8000-000000000001"}');
  EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000003');
  EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000004');
END $$;

UPDATE public.cincy_voices_leaders
   SET headshot_path = 'dddddddd-0000-4000-8000-000000000002.jpg'
 WHERE id = 'aaaaaaaa-0000-4000-8000-000000000002';

-- One stored file in the headshot bucket and one in somebody else's bucket.
INSERT INTO storage.objects (bucket_id, name) VALUES
  ('cincy-voices-public-headshots', 'dddddddd-0000-4000-8000-000000000002.jpg'),
  ('fixture-other-bucket', 'somebody-elses-file.txt');

-- ── Public key (anon) ────────────────────────────────────────────────────────
SET ROLE anon;
DO $$
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 2,
    'anon reads live clips of public leaders only');
  PERFORM t.expect_count($q$SELECT count(id) FROM public.cincy_voices_public_clips WHERE leader_id = 'aaaaaaaa-0000-4000-8000-000000000003'$q$, 0,
    'anon reads nothing under a private leader');
  PERFORM t.expect_count($q$SELECT count(id) FROM public.cincy_voices_public_clips WHERE leader_id = 'aaaaaaaa-0000-4000-8000-000000000004'$q$, 0,
    'anon reads nothing under the drill leader');
  PERFORM t.expect_count('SELECT count(transcript) FROM public.cincy_voices_public_clips WHERE title IS NOT NULL AND mux_playback_id IS NOT NULL AND topic_id IS NOT NULL', 1,
    'anon reads the public columns');
  PERFORM t.expect_fail('SELECT ledger_id FROM public.cincy_voices_public_clips', '42501', 'anon is refused ledger_id');
  PERFORM t.expect_fail('SELECT * FROM public.cincy_voices_public_clips', '42501', 'anon is refused a wildcard read');
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_public_clips (title) VALUES ('x')$q$, '42501', 'anon cannot insert a clip');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET title = 'x'$q$, '42501', 'anon cannot update a clip');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET display_order = 9$q$, '42501', 'anon cannot reorder clips');
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_public_clips', '42501', 'anon cannot delete a clip');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_public_clips', '42501', 'anon cannot truncate clips');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_publication_ledger', '42501', 'anon cannot read the ledger');
  PERFORM t.expect_fail('SELECT count(*) FROM public.cincy_voices_publication_ledger', '42501', 'anon cannot count the ledger');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('content_sha256', repeat('ab', 32))), '42501', 'anon cannot add to the ledger');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_reason = 'x'$q$, '42501', 'anon cannot write the ledger');
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_publication_ledger', '42501', 'anon cannot delete from the ledger');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_public_clip_fingerprint('f', 'v', 2026, 'solo', 't', 't', 1, NULL)$q$, '42501', 'anon cannot call the fingerprint function');
  -- Staging, go-live and the preview secret are closed to the public key.
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_staged_items', '42501', 'anon cannot read staged items');
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('content_sha256', repeat('ab', 32))), '42501', 'anon cannot stage an item');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET status = 'withdrawn'$q$, '42501', 'anon cannot withdraw a staged item');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_go_lives', '42501', 'anon cannot read go-live records');
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_go_lives (approved_by, approved_words, approved_at, items, recorded_by) VALUES ('x', 'x', now(), '[]', 'x')$q$, '42501', 'anon cannot record a go-live');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish(gen_random_uuid(), 'x')$q$, '42501', 'anon cannot run a go-live');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_preview_access', '42501', 'anon cannot read the preview secret record');
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_preview_access (secret_sha256, set_by) VALUES (repeat('0', 64), 'x')$q$, '42501', 'anon cannot set the preview secret');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_staged_preview(repeat('x', 40))$q$, '42501', 'anon gets no preview while none is set up');
  PERFORM t.expect_count('SELECT count(headshot_path) FROM public.cincy_voices_leaders', 1, 'anon reads headshot_path of public leaders');
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 2, 'anon still reads public leaders only');
  PERFORM t.expect_fail('SELECT vault_token FROM public.cincy_voices_leaders', '42501', 'anon still cannot read vault_token');
  PERFORM t.expect_fail('UPDATE public.cincy_voices_leaders SET headshot_path = NULL', '42501', 'anon cannot change headshot_path');

  -- The headshot bucket, with somebody else's bucket-less policy in place.
  PERFORM t.expect_count($q$SELECT count(*) FROM storage.objects WHERE bucket_id = 'cincy-voices-public-headshots'$q$, 0,
    'anon cannot list the headshot bucket');
  PERFORM t.expect_count($q$SELECT count(*) FROM storage.objects WHERE bucket_id = 'fixture-other-bucket'$q$, 1,
    'the bucket rule leaves another bucket alone for anon');
  PERFORM t.expect_fail($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('cincy-voices-public-headshots', 'planted.jpg')$q$, '42501',
    'anon cannot upload to the headshot bucket');
  UPDATE storage.objects SET name = 'renamed.jpg' WHERE bucket_id = 'cincy-voices-public-headshots';
  DELETE FROM storage.objects WHERE bucket_id = 'cincy-voices-public-headshots';
  PERFORM t.expect_fail($q$UPDATE storage.objects SET bucket_id = 'cincy-voices-public-headshots' WHERE bucket_id = 'fixture-other-bucket'$q$, '42501',
    'anon cannot move a file into the headshot bucket');
END $$;
RESET ROLE;

-- ── Signed-in role (authenticated) ───────────────────────────────────────────
SET ROLE authenticated;
DO $$
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 2, 'authenticated reads live clips of public leaders only');
  PERFORM t.expect_count($q$SELECT count(id) FROM public.cincy_voices_public_clips WHERE leader_id IN ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000004')$q$, 0,
    'authenticated reads nothing under a private leader or the drill leader');
  PERFORM t.expect_fail('SELECT ledger_id FROM public.cincy_voices_public_clips', '42501', 'authenticated is refused ledger_id');
  PERFORM t.expect_fail('SELECT * FROM public.cincy_voices_public_clips', '42501', 'authenticated is refused a wildcard read');
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_public_clips (title) VALUES ('x')$q$, '42501', 'authenticated cannot insert a clip');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET title = 'x'$q$, '42501', 'authenticated cannot update a clip');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET display_order = 9$q$, '42501', 'authenticated cannot reorder clips');
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_public_clips', '42501', 'authenticated cannot delete a clip');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_public_clips', '42501', 'authenticated cannot truncate clips');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_publication_ledger', '42501', 'authenticated cannot read the ledger');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('content_sha256', repeat('ab', 32))), '42501', 'authenticated cannot add to the ledger');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_reason = 'x'$q$, '42501', 'authenticated cannot write the ledger');
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_publication_ledger', '42501', 'authenticated cannot delete from the ledger');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_public_clip_fingerprint('f', 'v', 2026, 'solo', 't', 't', 1, NULL)$q$, '42501', 'authenticated cannot call the fingerprint function');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_staged_items', '42501', 'authenticated cannot read staged items');
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('content_sha256', repeat('ab', 32))), '42501', 'authenticated cannot stage an item');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_go_lives', '42501', 'authenticated cannot read go-live records');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish(gen_random_uuid(), 'x')$q$, '42501', 'authenticated cannot run a go-live');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_preview_access', '42501', 'authenticated cannot read the preview secret record');
  -- The site asks for the preview with its public key only. No signed-in role may ask.
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_staged_preview(repeat('x', 40))$q$, '42501', 'authenticated cannot call the preview');
  PERFORM t.expect_count('SELECT count(headshot_path) FROM public.cincy_voices_leaders', 1, 'authenticated reads headshot_path');
  PERFORM t.expect_fail('SELECT vault_token FROM public.cincy_voices_leaders', '42501', 'authenticated still cannot read vault_token');
  PERFORM t.expect_fail('UPDATE public.cincy_voices_leaders SET headshot_path = NULL', '42501', 'authenticated cannot change headshot_path');

  PERFORM t.expect_count($q$SELECT count(*) FROM storage.objects WHERE bucket_id = 'cincy-voices-public-headshots'$q$, 0,
    'authenticated cannot list the headshot bucket');
  PERFORM t.expect_count($q$SELECT count(*) FROM storage.objects WHERE bucket_id = 'fixture-other-bucket'$q$, 1,
    'the bucket rule leaves another bucket alone for authenticated');
  PERFORM t.expect_fail($q$INSERT INTO storage.objects (bucket_id, name) VALUES ('cincy-voices-public-headshots', 'planted.jpg')$q$, '42501',
    'authenticated cannot upload to the headshot bucket');
  UPDATE storage.objects SET name = 'renamed.jpg' WHERE bucket_id = 'cincy-voices-public-headshots';
  DELETE FROM storage.objects WHERE bucket_id = 'cincy-voices-public-headshots';
END $$;
RESET ROLE;

-- ── Server role ──────────────────────────────────────────────────────────────
SET ROLE service_role;
DO $$
DECLARE
  v_published timestamptz;
  v_taken     timestamptz;
BEGIN
  -- Reads everything, including what the public key cannot.
  PERFORM t.expect_count('SELECT count(*) FROM public.cincy_voices_publication_ledger', 5, 'server reads the ledger');
  PERFORM t.expect_count('SELECT count(ledger_id) FROM public.cincy_voices_public_clips', 4, 'server reads every clip row');

  -- Publish order: ledger row first, then its clip row.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000011","format_id":"fmt-s1"}');
  EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000011');

  -- A clip row needs a matching live clip row in the ledger.
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_public_clips (ledger_id, leader_id, event_year, kind, title, transcript, duration_ms, mux_playback_id)
    VALUES (gen_random_uuid(), 'aaaaaaaa-0000-4000-8000-000000000001', 2026, 'solo', 't', 't', 1000, 'pb-orphan')$q$,
    '23001', 'a clip row with no ledger row is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000005', '{"id":"eeeeeeee-0000-4000-8000-000000000005","mux_playback_id":"pb-headshot"}'),
    '23001', 'a clip row cannot hang off a headshot ledger row');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000012","format_id":"fmt-s2","on_camera_participant_ids":["ffffffff-0000-4000-8000-000000000001"]}');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"leader_id":"aaaaaaaa-0000-4000-8000-000000000002"}'),
    '23001', 'a clip row under a different leader than its ledger row is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"mux_playback_id":"pb-other"}'),
    '23001', 'a clip row with a different video ID than its ledger row is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"id":"eeeeeeee-0000-4000-8000-000000000012"}'),
    '23001', 'a clip row with a different ID than its ledger row names is refused');

  -- What goes public is exactly what the ledger row was approved for.
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"title":"A title nobody approved"}'),
    '23001', 'a clip with a different title than approved is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"transcript":"Words nobody approved."}'),
    '23001', 'a clip with a different transcript than approved is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"duration_ms":60001}'),
    '23001', 'a clip with a different length than approved is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"topic_id":"bbbbbbbb-0000-4000-8000-000000000001"}'),
    '23001', 'a clip in a different topic than approved is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"event_year":2027}'),
    '23001', 'a clip under a different year than approved is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"kind":"group"}'),
    '23001', 'a clip of a different kind than approved is refused');
  -- The table's own content checks are reached further down: staging refuses the same content
  -- first, so a normal publish never gets that far.
  PERFORM t.expect_fail(t.ledger_insert_sql('{"content_sha256":"not-a-fingerprint"}'), '23514', 'a ledger row needs a well-formed fingerprint');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"content_sha256":null}'), '23502', 'a ledger row needs its fingerprint');

  -- A group clip needs the people on camera in its ledger row.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000014","format_id":"fmt-s4","kind":"group"}');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000014', '{"kind":"group"}'),
    '23001', 'a group clip with nobody listed on camera is refused');

  -- A clip row is frozen apart from its display order.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET title = 'changed' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip title cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET transcript = 'changed' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip transcript cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET event_year = 2027 WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip year cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET kind = 'group' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip kind cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET duration_ms = 1 WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip length cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET topic_id = 'bbbbbbbb-0000-4000-8000-000000000001' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip topic cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET published_at = now() - interval '1 year' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip publication time cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET mux_playback_id = 'pb-swapped' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip video ID cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET leader_id = 'aaaaaaaa-0000-4000-8000-000000000002' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip cannot move to another leader after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET id = gen_random_uuid() WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip ID cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET ledger_id = 'cccccccc-0000-4000-8000-000000000012' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip cannot be moved onto another ledger row after publishing');
  UPDATE public.cincy_voices_public_clips SET display_order = 5 WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011';

  -- Removing a clip row and putting it back: the same content returns, other content does not.
  DELETE FROM public.cincy_voices_public_clips WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011';
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000011', '{"title":"Swapped in after approval","transcript":"Swapped words."}'),
    '23001', 'different content cannot return under the same approval');
  EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000011');

  -- The ledger is append-only.
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a ledger row cannot be deleted');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_publication_ledger CASCADE', '23001', 'the ledger cannot be truncated');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET packet_id = 'changed' WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a ledger field cannot be changed');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET evidence = '{"x":1}' WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'ledger evidence cannot be changed');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET content_sha256 = repeat('0', 64) WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a ledger fingerprint cannot be changed');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET content_sha256 = repeat('0', 64), takedown_at = now(), takedown_reason = 'test', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a stamp cannot carry another change with it');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now() WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23514', 'a takedown stamp needs its reason and who');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_reason = 'test', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a stamp is asked for by sending a takedown time');

  -- Takedown order: the clip row goes first, then the one-time stamp.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'test', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a ledger row cannot be stamped while its clip row is still public');
  DELETE FROM public.cincy_voices_public_clips WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011';
  -- The stamp time is the database clock, whatever the caller sends.
  UPDATE public.cincy_voices_publication_ledger SET takedown_at = TIMESTAMPTZ '2099-01-01', takedown_reason = 'test', takedown_by = 'test'
   WHERE id = 'cccccccc-0000-4000-8000-000000000011'
   RETURNING published_at, takedown_at INTO v_published, v_taken;
  IF v_taken < v_published OR v_taken < now() - interval '1 minute' OR v_taken > now() + interval '1 minute' THEN
    RAISE EXCEPTION 'FAIL a stamp time from the future is replaced by the database clock: published %, stamped %', v_published, v_taken;
  END IF;
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_reason = 'again' WHERE id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a stamp cannot be changed');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_at = NULL, takedown_reason = NULL, takedown_by = NULL WHERE id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a stamp cannot be removed');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000011'),
    '23001', 'a clip row cannot return under a stamped ledger row');

  -- One live publication per format. A republish after takedown is a new row.
  PERFORM t.expect_fail(t.ledger_insert_sql('{"format_id":"fmt-c2"}'), '23505', 'a format cannot be live twice');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000013","format_id":"fmt-s1"}');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"item_kind":"headshot","leader_id":"aaaaaaaa-0000-4000-8000-000000000002","format_id":null,"review_version":null,"mux_asset_id":null,"mux_playback_id":null,"public_clip_id":null,"headshot_path":"dddddddd-0000-4000-8000-000000000009.jpg"}'),
    '23505', 'a leader cannot have two live headshots');

  -- A public video ID, a public clip ID and a headshot file name are each used once, for good.
  PERFORM t.expect_fail(t.ledger_insert_sql((SELECT jsonb_build_object('mux_playback_id', mux_playback_id) FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000011')),
    '23505', 'a public video ID is never reused, even after a takedown');
  PERFORM t.expect_fail(t.ledger_insert_sql((SELECT jsonb_build_object('public_clip_id', public_clip_id) FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000001')),
    '23505', 'a public clip ID belongs to one ledger row');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"item_kind":"headshot","format_id":null,"review_version":null,"mux_asset_id":null,"mux_playback_id":null,"public_clip_id":null,"headshot_path":"dddddddd-0000-4000-8000-000000000002.jpg"}'),
    '23505', 'a headshot file name belongs to one ledger row');

  -- Row rules.
  PERFORM t.expect_fail(t.ledger_insert_sql('{"review_version":null}'), '23514', 'a clip row needs its version');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"mux_playback_id":null}'), '23514', 'a clip row needs its public video ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"public_clip_id":null}'), '23514', 'a clip row needs its public clip ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"headshot_path":"dddddddd-0000-4000-8000-00000000000a.jpg"}'), '23514', 'a clip row carries no headshot path');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"item_kind":"headshot"}'), '23514', 'a headshot row needs its path and no video ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"item_kind":"headshot","leader_id":"aaaaaaaa-0000-4000-8000-000000000001","public_clip_id":null,"headshot_path":"dddddddd-0000-4000-8000-00000000000b.jpg"}'), '23514', 'a headshot row carries no video ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"participant_id":null}'), '23514', 'a real row needs its participant');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('approved_at', now() + interval '1 hour')), '23514', 'nothing publishes before it is approved');
  -- The owner's approval is the only basis for a real row (decisions 33 and 34).
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"participant_release"}'), '23514', 'a signed release is not a basis');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"signup_consent"}'), '23514', 'consent at sign-up is not a basis');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"written_exception"}'), '23514', 'a written exception is not a basis');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"is_drill":true,"leader_id":"aaaaaaaa-0000-4000-8000-000000000004"}'), '23514', 'a drill row must use the drill basis');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"drill"}'), '23514', 'the drill basis is for drill rows only');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"verbal"}'), '23514', 'an unknown basis is refused');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"packet_id":" "}'), '23514', 'a row needs its packet ID');

  -- The publication time is the database clock: a caller cannot date a row past its approval.
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('approved_at', now() + interval '3 days', 'published_at', now() + interval '4 days')),
    '23514', 'a publication time sent by the caller does not stand in for approval');
  EXECUTE t.ledger_insert_sql(jsonb_build_object('id', 'cccccccc-0000-4000-8000-000000000015', 'published_at', TIMESTAMPTZ '2031-01-01'));
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000015' AND published_at BETWEEN now() - interval '1 minute' AND now() + interval '1 minute'$q$, 1,
    'the publication time is the database clock, whatever the caller sends');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('takedown_at', now(), 'takedown_reason', 'test', 'takedown_by', 'test')),
    '23001', 'a ledger row cannot arrive already stamped');

  -- A drill row lives under a leader in the test cohort, and nothing else does.
  PERFORM t.expect_fail(t.ledger_insert_sql('{"is_drill":true,"permission_basis":"drill","participant_id":null}'),
    '23001', 'a drill row under a real leader is refused');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"leader_id":"aaaaaaaa-0000-4000-8000-000000000004"}'),
    '23001', 'a real row under the test-cohort leader is refused');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"leader_id":"aaaaaaaa-0000-4000-8000-0000000000ff"}'),
    '23503', 'a row for a leader that does not exist is refused');

  -- Headshot takedown order: the path leaves the leader row first, then the stamp.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'test', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000005'$q$,
    '23001', 'a headshot row cannot be stamped while the leader row still serves the file');
  UPDATE public.cincy_voices_leaders SET headshot_path = NULL WHERE slug = 'synthetic-new';
  UPDATE public.cincy_voices_publication_ledger SET takedown_at = TIMESTAMPTZ '2000-01-01', takedown_reason = 'test', takedown_by = 'test'
   WHERE id = 'cccccccc-0000-4000-8000-000000000005'
   RETURNING published_at, takedown_at INTO v_published, v_taken;
  IF v_taken < v_published OR v_taken < now() - interval '1 minute' OR v_taken > now() + interval '1 minute' THEN
    RAISE EXCEPTION 'FAIL a stamp time from the past is replaced by the database clock: published %, stamped %', v_published, v_taken;
  END IF;

  -- Headshot path: a random file name only.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_leaders SET headshot_path = '../secrets.jpg' WHERE slug = 'synthetic-new'$q$, '23514', 'a headshot path cannot be a relative path');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_leaders SET headshot_path = 'https://example.com/x.jpg' WHERE slug = 'synthetic-new'$q$, '23514', 'a headshot path cannot be an address');
  UPDATE public.cincy_voices_leaders SET headshot_path = 'dddddddd-0000-4000-8000-000000000003.jpg' WHERE slug = 'synthetic-new';
  UPDATE public.cincy_voices_leaders SET headshot_path = NULL WHERE slug = 'synthetic-new';

  -- The server role manages files in the headshot bucket.
  PERFORM t.expect_count($q$SELECT count(*) FROM storage.objects WHERE bucket_id = 'cincy-voices-public-headshots' AND name = 'dddddddd-0000-4000-8000-000000000002.jpg'$q$, 1,
    'the stored headshot survived every attempt by the public roles, name unchanged');
  DELETE FROM storage.objects WHERE bucket_id = 'cincy-voices-public-headshots';
END $$;
RESET ROLE;

-- ── Owner: the guards bind the owner too; rights, bucket and policies as intended ──
DO $$
DECLARE
  r    text;
  tbl  text;
  priv text;
  fn   text;
  ledger regclass := 'public.cincy_voices_publication_ledger';
  clips  regclass := 'public.cincy_voices_public_clips';
  quotes regclass := 'public.cincy_voices_public_quotes';
  staged regclass := 'public.cincy_voices_staged_items';
  golive regclass := 'public.cincy_voices_go_lives';
  access regclass := 'public.cincy_voices_preview_access';
BEGIN
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'the owner cannot delete a ledger row either');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_publication_ledger CASCADE', '23001', 'the owner cannot truncate the ledger either');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_staged_items CASCADE', '23001', 'the owner cannot truncate staged items either');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_go_lives CASCADE', '23001', 'the owner cannot truncate go-live records either');

  -- No public-facing role holds any right beyond the named clip columns and the preview call.
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'authenticator'] LOOP
    FOREACH tbl IN ARRAY ARRAY[ledger::text, clips::text, quotes::text, staged::text, golive::text, access::text] LOOP
      FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] LOOP
        IF has_table_privilege(r, tbl, priv) THEN
          RAISE EXCEPTION 'FAIL % holds % on %', r, priv, tbl;
        END IF;
      END LOOP;
      IF has_any_column_privilege(r, tbl, 'INSERT') OR has_any_column_privilege(r, tbl, 'UPDATE')
         OR has_any_column_privilege(r, tbl, 'REFERENCES') THEN
        RAISE EXCEPTION 'FAIL % holds a column write right on %', r, tbl;
      END IF;
      IF has_table_privilege(r, tbl, 'SELECT') THEN
        RAISE EXCEPTION 'FAIL % holds a whole-table read on %', r, tbl;
      END IF;
    END LOOP;
    FOREACH tbl IN ARRAY ARRAY[ledger::text, staged::text, golive::text, access::text] LOOP
      IF has_any_column_privilege(r, tbl, 'SELECT') THEN
        RAISE EXCEPTION 'FAIL % can read a column of %', r, tbl;
      END IF;
    END LOOP;
    IF has_column_privilege(r, clips, 'ledger_id', 'SELECT') OR has_column_privilege(r, quotes, 'ledger_id', 'SELECT') THEN
      RAISE EXCEPTION 'FAIL % can read ledger_id', r;
    END IF;
    IF has_column_privilege(r, 'public.cincy_voices_leaders', 'headshot_path', 'UPDATE')
       OR has_column_privilege(r, 'public.cincy_voices_leaders', 'headshot_path', 'INSERT') THEN
      RAISE EXCEPTION 'FAIL % can write headshot_path', r;
    END IF;
    FOREACH fn IN ARRAY ARRAY[
      'public.cincy_voices_publication_ledger_guard()', 'public.cincy_voices_public_clips_guard()',
      'public.cincy_voices_public_quotes_guard()',
      'public.cincy_voices_staged_items_guard()', 'public.cincy_voices_go_lives_guard()',
      'public.cincy_voices_publication_ledger_go_live()',
      'public.cincy_voices_go_live_publish(uuid, text)',
      'public.cincy_voices_public_clip_fingerprint(text, text, integer, text, text, text, integer, uuid)',
      'public.cincy_voices_public_quote_fingerprint(text, text, integer, text)'] LOOP
      IF has_function_privilege(r, fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL % may call %', r, fn;
      END IF;
    END LOOP;
    IF has_function_privilege(r, 'public.cincy_voices_staged_preview(text)', 'EXECUTE') <> (r = 'anon') THEN
      RAISE EXCEPTION 'FAIL the preview call should be open to anon alone, and % differs', r;
    END IF;
  END LOOP;
  IF has_any_column_privilege('authenticator', clips, 'SELECT') OR has_any_column_privilege('authenticator', quotes, 'SELECT') THEN
    RAISE EXCEPTION 'FAIL the API login role can read a clip or quote column';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.cincy_voices_go_live_publish(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL the server role cannot run a go-live';
  END IF;
  PERFORM t.expect_count($q$SELECT count(*) FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'cincy_voices_public_clips'
       AND has_column_privilege('anon', 'public.cincy_voices_public_clips', c.column_name, 'SELECT')
       AND has_column_privilege('authenticated', 'public.cincy_voices_public_clips', c.column_name, 'SELECT')$q$, 11,
    'the public roles read exactly the eleven named clip columns');
  PERFORM t.expect_count($q$SELECT count(*) FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'cincy_voices_public_quotes'
       AND has_column_privilege('anon', 'public.cincy_voices_public_quotes', c.column_name, 'SELECT')
       AND has_column_privilege('authenticated', 'public.cincy_voices_public_quotes', c.column_name, 'SELECT')$q$, 6,
    'the public roles read exactly the six named quote columns');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid IN ('public.cincy_voices_publication_ledger'::regclass, 'public.cincy_voices_public_clips'::regclass,
                     'public.cincy_voices_public_quotes'::regclass,
                     'public.cincy_voices_staged_items'::regclass, 'public.cincy_voices_go_lives'::regclass,
                     'public.cincy_voices_preview_access'::regclass) AND a.grantee = 0$q$, 0,
    'nothing on any of the six tables is granted to everyone');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_proc WHERE oid IN (
       'public.cincy_voices_publication_ledger_guard()'::regprocedure, 'public.cincy_voices_public_clips_guard()'::regprocedure,
       'public.cincy_voices_public_quotes_guard()'::regprocedure,
       'public.cincy_voices_staged_items_guard()'::regprocedure, 'public.cincy_voices_go_lives_guard()'::regprocedure,
       'public.cincy_voices_publication_ledger_go_live()'::regprocedure,
       'public.cincy_voices_go_live_publish(uuid, text)'::regprocedure,
       'public.cincy_voices_staged_preview(text)'::regprocedure,
       'public.cincy_voices_public_clip_fingerprint(text, text, integer, text, text, text, integer, uuid)'::regprocedure,
       'public.cincy_voices_public_quote_fingerprint(text, text, integer, text)'::regprocedure)
       AND 'search_path=""' = ANY (proconfig)$q$, 10,
    'all ten functions pin an empty search path');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.proname LIKE 'cincy\_voices\_%' AND a.grantee = 0$q$, 0,
    'no function here may be called by everyone');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_proc WHERE proname LIKE 'cincy\_voices\_%' AND prosecdef$q$, 1,
    'only one function runs with its owner''s rights');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_proc WHERE oid = 'public.cincy_voices_staged_preview(text)'::regprocedure AND prosecdef AND provolatile = 's'$q$, 1,
    'that one is the preview, and it only reads');

  PERFORM t.expect_count($q$SELECT count(*) FROM storage.buckets WHERE id = 'cincy-voices-public-headshots' AND public AND file_size_limit = 1048576 AND allowed_mime_types = ARRAY['image/jpeg']$q$, 1,
    'the public headshot bucket exists with its limits');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'RESTRICTIVE' AND cmd = 'ALL' AND roles @> ARRAY['anon', 'authenticated']::name[] AND cardinality(roles) = 2$q$, 1,
    'the headshot bucket rule is restrictive and covers both public roles');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cincy_voices_publication_ledger'$q$, 0,
    'the ledger has no policy');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cincy_voices_public_clips' AND cmd = 'SELECT' AND roles @> ARRAY['anon', 'authenticated']::name[] AND cardinality(roles) = 2$q$, 1,
    'the clips table has its one read policy, for the two public roles');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cincy_voices_public_clips'$q$, 1,
    'the clips table has no other policy');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cincy_voices_public_quotes' AND cmd = 'SELECT' AND roles @> ARRAY['anon', 'authenticated']::name[] AND cardinality(roles) = 2$q$, 1,
    'the quotes table has its one read policy, for the two public roles');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cincy_voices_public_quotes'$q$, 1,
    'the quotes table has no other policy');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public'
     AND tablename IN ('cincy_voices_staged_items', 'cincy_voices_go_lives', 'cincy_voices_preview_access')$q$, 0,
    'staged items, go-live records and the preview secret record have no policy');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_class WHERE oid IN ('public.cincy_voices_publication_ledger'::regclass, 'public.cincy_voices_public_clips'::regclass,
       'public.cincy_voices_public_quotes'::regclass,
       'public.cincy_voices_staged_items'::regclass, 'public.cincy_voices_go_lives'::regclass,
       'public.cincy_voices_preview_access'::regclass) AND relrowsecurity$q$, 6,
    'row-level security is on for all six tables');

  -- The fingerprint is a fixed, documented form. This value is what the publisher's own
  -- implementation must produce for the same input (see scripts/public-2026).
  PERFORM t.expect_count($q$SELECT count(*) WHERE public.cincy_voices_public_clip_fingerprint(
       'fmt-a', 'v1', 2026, 'solo', 'Title', 'Words with an accent: café.', 60000, NULL)
     = encode(sha256(convert_to('cv-public-clip-v1|5:fmt-a|2:v1|4:2026|4:solo|5:Title|28:Words with an accent: café.|5:60000|-|', 'UTF8')), 'hex')$q$, 1,
    'the fingerprint follows its documented form, counting bytes and marking an empty part');
  PERFORM t.expect_count($q$SELECT count(*) WHERE public.cincy_voices_public_quote_fingerprint(
       'fmt-a', 'v1', 2026, 'Words with an accent: café.')
     = encode(sha256(convert_to('cv-public-quote-v1|5:fmt-a|2:v1|4:2026|28:Words with an accent: café.|', 'UTF8')), 'hex')
       AND public.cincy_voices_public_quote_fingerprint('fmt-a', 'v1', NULL, 'x')
     = encode(sha256(convert_to('cv-public-quote-v1|5:fmt-a|2:v1|-|1:x|', 'UTF8')), 'hex')$q$, 1,
    'the quote fingerprint follows the same form under its own tag');
END $$;

-- The public clip table's own content checks. Staging refuses the same content first, so the
-- normal path never reaches them. Here a ledger row approved for such content is written with
-- every trigger off (superuser only), and the transaction is rolled back afterwards.
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO public.cincy_voices_publication_ledger
  (id, item_kind, leader_id, participant_id, format_id, review_version, mux_asset_id, mux_playback_id,
   public_clip_id, content_sha256, permission_basis, packet_id, approved_by, approved_at, go_live_id,
   staged_item_id, published_by)
VALUES
  ('cccccccc-0000-4000-8000-000000000016', 'clip', 'aaaaaaaa-0000-4000-8000-000000000001', gen_random_uuid(),
   'fmt-s6', 'v1', 'asset-s6', 'pb-s6', gen_random_uuid(),
   public.cincy_voices_public_clip_fingerprint('fmt-s6', 'v1', 2025, 'solo', 'Synthetic title', 'Synthetic transcript.', 60000, NULL),
   'owner_approval', 'cv-stage-2026-test-01', 'Synthetic approver', now(), gen_random_uuid(), gen_random_uuid(), 'synthetic test'),
  ('cccccccc-0000-4000-8000-000000000017', 'clip', 'aaaaaaaa-0000-4000-8000-000000000001', gen_random_uuid(),
   'fmt-s7', 'v1', 'asset-s7', 'pb-s7', gen_random_uuid(),
   public.cincy_voices_public_clip_fingerprint('fmt-s7', 'v1', 2026, 'solo', 'Synthetic title', '  ', 60000, NULL),
   'owner_approval', 'cv-stage-2026-test-01', 'Synthetic approver', now(), gen_random_uuid(), gen_random_uuid(), 'synthetic test');
SET LOCAL session_replication_role = origin;
SELECT t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000016', '{"event_year":2025}'),
  '23514', 'a 2025 clip does not belong in the public clip table');
SELECT t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000017', '{"transcript":"  "}'),
  '23514', 'the public clip table needs transcript text');
ROLLBACK;

-- A drill clip stays unreadable even when its test-cohort leader row is switched to public.
UPDATE public.cincy_voices_leaders SET visibility = 'public' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000004';
SET ROLE anon;
DO $$
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 3, 'the drill leader row is public for this check');
  PERFORM t.expect_count($q$SELECT count(id) FROM public.cincy_voices_public_clips WHERE leader_id = 'aaaaaaaa-0000-4000-8000-000000000004'$q$, 0,
    'anon reads no drill clip even under a public test-cohort leader');
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 2, 'anon still reads the two real clips');
END $$;
RESET ROLE;
UPDATE public.cincy_voices_leaders SET visibility = 'private' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000004';

-- The clip rule does not lean on the leaders table's own row rules. If signed-in users were
-- ever allowed to read private leader rows, clips under those rows would still be closed.
CREATE POLICY "fixture: signed-in users also read private leader rows" ON public.cincy_voices_leaders
  FOR SELECT TO authenticated USING (true);
SET ROLE authenticated;
DO $$
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 4, 'signed-in users read every leader row for this check');
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 2,
    'clips under private leader rows stay closed to signed-in users who can read those rows');
END $$;
RESET ROLE;
DROP POLICY "fixture: signed-in users also read private leader rows" ON public.cincy_voices_leaders;

-- ── Two sessions: a publish and a takedown of the same item wait for each other ──
SELECT dblink_exec('second', $$SET lock_timeout = '400ms'$$);

DO $$
BEGIN
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000021","format_id":"fmt-race-1"}');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000022","format_id":"fmt-race-2"}');
END $$;

-- Order one: the publish is open in this session when the other session tries to stamp.
BEGIN;
DO $$ BEGIN EXECUTE t.clip_insert_sql('cccccccc-0000-4000-8000-000000000021'); END $$;
SELECT t.expect_fail(
  $q$SELECT dblink_exec('second', $u$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'race', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000021'$u$)$q$,
  '55P03', 'a takedown stamp waits for an open publish of the same item');
COMMIT;
SELECT t.expect_fail(
  $q$SELECT dblink_exec('second', $u$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'race', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000021'$u$)$q$,
  '23001', 'once the publish commits, the stamp is refused until the clip row is removed');

-- Order two: the stamp is open in the other session when this session tries to publish.
SELECT dblink_exec('second', 'BEGIN');
SELECT dblink_exec('second', $u$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'race', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000022'$u$);
BEGIN;
SET LOCAL lock_timeout = '400ms';
SELECT t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000022'),
  '55P03', 'a publish waits for an open takedown stamp of the same item');
COMMIT;
SELECT dblink_exec('second', 'COMMIT');
SELECT t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000022'),
  '23001', 'once the stamp commits, the publish is refused');
SELECT t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger l
   JOIN public.cincy_voices_public_clips c ON c.ledger_id = l.id WHERE l.takedown_at IS NOT NULL$q$, 0,
  'no clip row is live beside a stamped ledger row');
SELECT dblink_disconnect('second');

-- ── Staging, go-live and the preview (decisions 35 to 37) ────────────────────
-- Someone new: a private leader row that a go-live switches to public.
-- It carries two left-over values that its staged profile clears.
INSERT INTO public.cincy_voices_leaders (id, name, slug, visibility, cohort, website_url, micro_clip_url) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000005', 'Synthetic newcomer', 'synthetic-newcomer', 'private', 'round_two',
   'https://example.com/left-over', 'https://example.com/left-over.mp4');

-- What staging refuses.
SET ROLE service_role;
DO $$
BEGIN
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('content_sha256', repeat('ab', 32))), '23001', 'a staged clip carries its own fingerprint');
  PERFORM t.expect_fail(t.stage_sql('{"status":"published"}'), '23001', 'an item arrives as staged');
  PERFORM t.expect_fail(t.stage_sql('{"withdrawn_reason":"x","withdrawn_by":"x"}'), '23514', 'an item cannot arrive withdrawn');
  -- Drill and cohort, as on the ledger.
  PERFORM t.expect_fail(t.stage_sql('{"is_drill":true,"participant_id":null}'), '23001', 'a drill item under a real leader is refused');
  PERFORM t.expect_fail(t.stage_sql('{"leader_id":"aaaaaaaa-0000-4000-8000-000000000004"}'), '23001', 'a real item under the test-cohort leader is refused');
  PERFORM t.expect_fail(t.stage_sql('{"leader_id":"aaaaaaaa-0000-4000-8000-0000000000ff"}'), '23503', 'an item for a leader that does not exist is refused');
  PERFORM t.expect_fail(t.stage_sql('{"participant_id":null}'), '23514', 'a real item says whose it is');
  -- What the public clip table would refuse, staging refuses first.
  PERFORM t.expect_fail(t.stage_sql('{"event_year":2025}'), '23514', 'a 2025 clip cannot be staged');
  PERFORM t.expect_fail(t.stage_sql('{"transcript":"  "}'), '23514', 'a clip needs transcript text to be staged');
  PERFORM t.expect_fail(t.stage_sql('{"title":""}'), '23514', 'a clip needs a title to be staged');
  PERFORM t.expect_fail(t.stage_sql('{"duration_ms":0}'), '23514', 'a clip needs a length to be staged');
  PERFORM t.expect_fail(t.stage_sql('{"kind":"panel"}'), '23514', 'a clip is solo or group');
  PERFORM t.expect_fail(t.stage_sql('{"kind":"group"}'), '23001', 'a group clip needs the people on camera to be staged');
  PERFORM t.expect_fail(t.stage_sql('{"review_version":null}'), '23514', 'a staged clip needs its version');
  PERFORM t.expect_fail(t.stage_sql('{"mux_playback_id":null}'), '23514', 'a staged clip needs its public video ID');
  PERFORM t.expect_fail(t.stage_sql('{"display_order":null}'), '23514', 'a staged clip needs its place in the list');
  PERFORM t.expect_fail(t.stage_sql('{"headshot_path":"dddddddd-0000-4000-8000-0000000000aa.jpg"}'), '23514', 'a staged clip carries no headshot');
  PERFORM t.expect_fail(t.stage_sql('{"staging_run_id":" "}'), '23514', 'an item names its staging run');
  PERFORM t.expect_fail(t.stage_sql('{"staged_by":""}'), '23514', 'an item says who staged it');
  -- Headshots.
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"headshot","headshot_path":"../secrets.jpg"}'), '23514', 'a staged headshot is a random file name');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"headshot","headshot_path":null}'), '23514', 'a staged headshot needs its file');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"headshot","title":"x"}'), '23514', 'a staged headshot carries no clip field');
  -- Profiles.
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"slug":"elsewhere"}}'), '23001', 'a staged profile cannot move the profile''s address');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"vault_token":null}}'), '23001', 'a staged profile cannot touch the vault token');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"cohort":"round_one"}}'), '23001', 'a staged profile cannot change the cohort');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"headshot_path":null}}'), '23001', 'a staged profile leaves the headshot to a headshot item');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"visibility":"private"}}'), '23001', 'a staged profile never makes a row private');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","is_drill":true,"participant_id":null,"leader_id":"aaaaaaaa-0000-4000-8000-000000000004","leader_values":{"visibility":"public"}}'), '23001', 'a drill profile never makes a row public');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"visibility":"public","role":"x"}}'), '23001', 'switching a row to public sets or clears every public column');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{}}'), '23001', 'a staged profile changes something');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":["role"]}'), '23001', 'a staged profile is an object of values');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"name":null}}'), '23502', 'a staged profile cannot empty a column that must have a value');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"downloads_enabled":"often"}}'), '22P02', 'a staged profile value must fit its column');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_values":{"role":"x"},"title":"x"}'), '23514', 'a staged profile carries no clip field');
  -- Quotes.
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('item_kind', 'quote', 'content_sha256', repeat('ab', 32))), '23001', 'a staged quote carries its own fingerprint');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","quote_text":"  "}'), '23514', 'a staged quote has words');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","quote_text":" Padded words here. "}'), '23514', 'a staged quote is stored without padding');
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('item_kind', 'quote', 'quote_text', repeat('w', 281))), '23514', 'a staged quote is at most 280 characters');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","public_quote_id":null}'), '23514', 'a staged quote needs its public quote ID');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","format_id":null}'), '23514', 'a staged quote names the clip its words come from');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","review_version":null}'), '23514', 'a staged quote names that clip''s version');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","event_year":2025}'), '23514', 'a 2025 quote cannot be staged');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","display_order":null}'), '23514', 'a staged quote needs its place in the list');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","title":"x"}'), '23514', 'a staged quote carries no clip field');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","mux_playback_id":"pb-quote"}'), '23514', 'a staged quote carries no video');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","leader_values":{"role":"x"}}'), '23514', 'a staged quote carries no profile values');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","is_drill":true,"participant_id":null}'), '23001', 'a drill quote under a real leader is refused');
  PERFORM t.expect_fail(t.stage_sql('{"quote_text":"Words on a clip item."}'), '23514', 'a staged clip carries no quote');
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('public_quote_id', gen_random_uuid())), '23514', 'a staged clip carries no public quote ID');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"headshot","quote_text":"Words on a headshot."}'), '23514', 'a staged headshot carries no quote');
  PERFORM t.expect_fail(t.stage_sql(jsonb_build_object('item_kind', 'profile', 'leader_values', '{"role":"x"}'::jsonb, 'public_quote_id', gen_random_uuid())), '23514', 'a staged profile carries no quote');
END $$;
RESET ROLE;

-- The set used below, staged through the real path:
--   5a..01  the newcomer's profile: role, company, lead quote, and the switch to public
--   5a..02  the newcomer's headshot       5a..03  the newcomer's solo clip
--   5a..04  the newcomer's group clip, in a topic
--   5a..05  a new clip for the returning leader
--   5a..06  a clip under the private leader, with no profile staged
--   5a..07  a drill clip                   5a..08  a clip that is withdrawn again
--   5a..10  the withdrawn clip's format, staged again under the private leader
SET ROLE service_role;
DO $$
DECLARE
  v_at timestamptz;
BEGIN
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000001","item_kind":"profile","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","leader_values":{"visibility":"public","name":"Synthetic newcomer","role":"Synthetic role","company":"Synthetic company","hero_quote":"A synthetic quote.","bio_summary":null,"expertise_tags":[],"hero_segment_id":null,"micro_clip_url":null,"website_url":null,"linkedin_url":null,"downloads_enabled":false,"headshot_drive_folder_id":null}}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000002","item_kind":"headshot","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","headshot_path":"dddddddd-0000-4000-8000-000000000005.jpg"}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000003","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","format_id":"fmt-n1","public_clip_id":"c0000000-0000-4000-8000-000000000003","mux_playback_id":"pb-n1","title":"Newcomer solo","display_order":1}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000004","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","format_id":"fmt-n2","public_clip_id":"c0000000-0000-4000-8000-000000000004","mux_playback_id":"pb-n2","kind":"group","topic_id":"bbbbbbbb-0000-4000-8000-000000000001","on_camera_participant_ids":["ffffffff-0000-4000-8000-000000000001","ffffffff-0000-4000-8000-000000000005"],"display_order":2}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000005","format_id":"fmt-r1","public_clip_id":"c0000000-0000-4000-8000-000000000005","mux_playback_id":"pb-r1","display_order":9}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000006","leader_id":"aaaaaaaa-0000-4000-8000-000000000003","format_id":"fmt-p1","mux_playback_id":"pb-p1"}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000007","leader_id":"aaaaaaaa-0000-4000-8000-000000000004","is_drill":true,"participant_id":null,"format_id":"fmt-d1","mux_playback_id":"pb-d1"}');
  EXECUTE t.stage_sql(jsonb_build_object('id', '5a000000-0000-4000-8000-000000000008', 'format_id', 'fmt-w1', 'mux_playback_id', 'pb-w1',
                                         'staged_at', TIMESTAMPTZ '2001-01-01', 'status_at', TIMESTAMPTZ '2001-01-01'));
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_staged_items WHERE id = '5a000000-0000-4000-8000-000000000008' AND staged_at = now() AND status_at = now()$q$, 1,
    'the staging time is the database clock, whatever the caller sends');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_staged_items WHERE id = '5a000000-0000-4000-8000-000000000001'
       AND content_sha256 = encode(sha256(convert_to('cv-staged-profile-v1|' || leader_values::text, 'UTF8')), 'hex')$q$, 1,
    'a profile''s fingerprint is worked out by the database from its stored values');

  -- One of each at a time, and each public ID or file once.
  PERFORM t.expect_fail(t.stage_sql('{"format_id":"fmt-n1"}'), '23505', 'a clip format is staged once at a time');
  PERFORM t.expect_fail(t.stage_sql('{"mux_playback_id":"pb-n1"}'), '23505', 'a public video ID belongs to one staged item');
  PERFORM t.expect_fail(t.stage_sql('{"public_clip_id":"c0000000-0000-4000-8000-000000000003"}'), '23505', 'a public clip ID belongs to one staged item');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"headshot","leader_id":"aaaaaaaa-0000-4000-8000-000000000005"}'), '23505', 'a person has one staged headshot at a time');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"headshot","headshot_path":"dddddddd-0000-4000-8000-000000000005.jpg"}'), '23505', 'a headshot file belongs to one staged item');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"profile","leader_id":"aaaaaaaa-0000-4000-8000-000000000005"}'), '23505', 'a person has one staged profile at a time');

  -- A staged item never changes. It is published at a go-live or withdrawn.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET title = 'changed' WHERE id = '5a000000-0000-4000-8000-000000000003'$q$, '23001', 'a staged title never changes');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET content_sha256 = repeat('0', 64) WHERE id = '5a000000-0000-4000-8000-000000000003'$q$, '23001', 'a staged fingerprint never changes');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET leader_values = '{"role":"other"}' WHERE id = '5a000000-0000-4000-8000-000000000001'$q$, '23001', 'staged profile values never change');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET staged_at = now() - interval '1 day' WHERE id = '5a000000-0000-4000-8000-000000000003'$q$, '23001', 'the staging time never changes');
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_staged_items WHERE id = '5a000000-0000-4000-8000-000000000008'$q$, '23001', 'a staged item is never deleted');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_staged_items CASCADE', '23001', 'staged items are never truncated');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET status = 'published' WHERE id = '5a000000-0000-4000-8000-000000000003'$q$, '23001', 'a staged clip is published only together with its ledger row');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET status = 'published' WHERE id = '5a000000-0000-4000-8000-000000000001'$q$, '23001', 'a staged profile is published only through a go-live that lists it');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET status = 'withdrawn' WHERE id = '5a000000-0000-4000-8000-000000000008'$q$, '23514', 'a withdrawal needs its reason and who');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET status = 'withdrawn', withdrawn_reason = 'x' WHERE id = '5a000000-0000-4000-8000-000000000008'$q$, '23514', 'a withdrawal says who');
  UPDATE public.cincy_voices_staged_items
     SET status = 'withdrawn', withdrawn_reason = 'held by the approver', withdrawn_by = 'synthetic test', status_at = TIMESTAMPTZ '2001-01-01'
   WHERE id = '5a000000-0000-4000-8000-000000000008'
  RETURNING status_at INTO v_at;
  IF v_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'FAIL the withdrawal time is the database clock, whatever the caller sends: %', v_at;
  END IF;
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET status = 'staged', withdrawn_reason = NULL, withdrawn_by = NULL WHERE id = '5a000000-0000-4000-8000-000000000008'$q$, '23001', 'a withdrawn item stays withdrawn');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET withdrawn_reason = 'changed' WHERE id = '5a000000-0000-4000-8000-000000000008'$q$, '23001', 'a withdrawal is never edited');
  -- Once withdrawn, the same format can be staged again, with new public IDs.
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000010","leader_id":"aaaaaaaa-0000-4000-8000-000000000003","format_id":"fmt-w1"}');
END $$;
RESET ROLE;

-- Staging changes nothing the public key can read.
SET ROLE anon;
DO $$
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 2, 'staging makes no leader row public');
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 3, 'staging adds no clip the public key can read');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_clips WHERE mux_playback_id IN ('pb-n1', 'pb-n2', 'pb-r1', 'pb-p1', 'pb-d1', 'pb-w1')$q$, 0,
    'no staged video ID appears among the public clips');
END $$;
RESET ROLE;

-- The preview, opened with the secret held in the site's server settings.
SET ROLE service_role;
INSERT INTO public.cincy_voices_preview_access (secret_sha256, set_by)
VALUES (encode(sha256(convert_to('synthetic-preview-secret-0123456789abcdef', 'UTF8')), 'hex'), 'synthetic test');
RESET ROLE;

SET ROLE anon;
DO $$
DECLARE
  v     jsonb;
  v_new jsonb;
BEGIN
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_staged_preview('synthetic-preview-secret-0123456789abcdeX')$q$, '42501', 'a wrong secret gets no preview');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_staged_preview(NULL)$q$, '42501', 'no secret gets no preview');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_staged_preview('')$q$, '42501', 'an empty secret gets no preview');

  v := public.cincy_voices_staged_preview('synthetic-preview-secret-0123456789abcdef');
  -- Leaders: the newcomer as the go-live will leave the row, and the returning leader whose new
  -- clip is staged. Not the private leader with no profile staged, and not the drill leader.
  IF (SELECT array_agg(e ->> 'slug' ORDER BY (e ->> 'slug') COLLATE "C") FROM jsonb_array_elements(v -> 'leaders') e)
     IS DISTINCT FROM ARRAY['synthetic-newcomer', 'synthetic-returning'] THEN
    RAISE EXCEPTION 'FAIL the preview shows the leaders that staged items touch and that will be public: %', v -> 'leaders';
  END IF;
  SELECT e INTO v_new FROM jsonb_array_elements(v -> 'leaders') e WHERE e ->> 'slug' = 'synthetic-newcomer';
  IF v_new ->> 'role' IS DISTINCT FROM 'Synthetic role' OR v_new ->> 'company' IS DISTINCT FROM 'Synthetic company'
     OR v_new ->> 'hero_quote' IS DISTINCT FROM 'A synthetic quote.' OR v_new ->> 'name' IS DISTINCT FROM 'Synthetic newcomer'
     OR v_new ->> 'headshot_path' IS DISTINCT FROM 'dddddddd-0000-4000-8000-000000000005.jpg'
     OR v_new ->> 'website_url' IS NOT NULL OR v_new ->> 'micro_clip_url' IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL the preview shows the staged values and headshot over the current row: %', v_new;
  END IF;
  IF (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(v_new) k)
     IS DISTINCT FROM (SELECT array_agg(k ORDER BY k COLLATE "C") FROM unnest(ARRAY[
       'id', 'name', 'slug', 'role', 'company', 'headshot_drive_folder_id', 'bio_summary', 'expertise_tags',
       'hero_quote', 'hero_segment_id', 'micro_clip_url', 'website_url', 'linkedin_url', 'created_at',
       'downloads_enabled', 'cohort', 'headshot_path']) k) THEN
    RAISE EXCEPTION 'FAIL a preview leader carries exactly the columns the public key reads: %', v_new;
  END IF;
  -- Clips: the newcomer's two and the returning leader's one. Not the clip under the private
  -- leader, not the drill, not the withdrawn one.
  IF (SELECT array_agg(e ->> 'mux_playback_id' ORDER BY (e ->> 'mux_playback_id') COLLATE "C") FROM jsonb_array_elements(v -> 'clips') e)
     IS DISTINCT FROM ARRAY['pb-n1', 'pb-n2', 'pb-r1'] THEN
    RAISE EXCEPTION 'FAIL the preview shows exactly the staged clips that will be public: %', v -> 'clips';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(v -> 'clips') e
       WHERE (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(e) k)
           = (SELECT array_agg(k ORDER BY k COLLATE "C") FROM unnest(ARRAY[
               'id', 'leader_id', 'event_year', 'kind', 'title', 'transcript', 'duration_ms',
               'mux_playback_id', 'topic_id', 'display_order', 'published_at']) k)) <> 3 THEN
    RAISE EXCEPTION 'FAIL a preview clip carries exactly the columns the public key reads: %', v -> 'clips';
  END IF;
  IF NOT (v -> 'clips') @> '[{"id": "c0000000-0000-4000-8000-000000000003", "title": "Newcomer solo"}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL a preview clip carries the ID it will go live under: %', v -> 'clips';
  END IF;
  -- The preview reads through the function's own rights. The tables stay closed.
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_staged_items', '42501', 'the public key still cannot read staged items while a preview is set up');
END $$;
RESET ROLE;

-- Go-live records.
SET ROLE service_role;
DO $$
BEGIN
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000003']::uuid[], jsonb_build_object('approved_at', now() + interval '1 hour')), '23514', 'a go-live cannot be approved in the future');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[]), '23001', 'a go-live lists at least one item');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], '{"items":{"staged_item_id":"5a000000-0000-4000-8000-000000000003"}}'), '23001', 'a go-live list is a list');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], '{"items":["5a000000-0000-4000-8000-000000000003"]}'), '23001', 'a go-live item is an object');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], '{"items":[{"staged_item_id":"5a000000-0000-4000-8000-000000000003"}]}'), '23001', 'a go-live item carries its fingerprint');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], (SELECT jsonb_build_object('items', jsonb_build_array(jsonb_build_object('staged_item_id', s.id, 'content_sha256', s.content_sha256, 'note', 'x')))
                                                         FROM public.cincy_voices_staged_items s WHERE s.id = '5a000000-0000-4000-8000-000000000003')),
    '23001', 'a go-live item carries nothing else');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], jsonb_build_object('items', jsonb_build_array(jsonb_build_object('staged_item_id', 'not-an-id', 'content_sha256', repeat('0', 64))))),
    '22P02', 'a go-live item names its staged item by ID');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], jsonb_build_object('items', jsonb_build_array(jsonb_build_object('staged_item_id', gen_random_uuid(), 'content_sha256', repeat('0', 64))))),
    '23001', 'a go-live cannot list an item that was never staged');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY[]::uuid[], jsonb_build_object('items', jsonb_build_array(jsonb_build_object('staged_item_id', '5a000000-0000-4000-8000-000000000003', 'content_sha256', repeat('0', 64))))),
    '23001', 'a go-live lists each item with the fingerprint it carries');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000008']::uuid[]), '23001', 'a go-live cannot list a withdrawn item');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000007']::uuid[]), '23001', 'a real go-live cannot list a drill item');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000003']::uuid[], '{"is_drill":true}'), '23001', 'a drill go-live cannot list a real item');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000003']::uuid[], jsonb_build_object('approved_at', now() - interval '1 hour')),
    '23001', 'a yes covers only what had been staged when it was given');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000003', '5a000000-0000-4000-8000-000000000003']::uuid[]), '23001', 'a go-live lists an item once');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000003']::uuid[], '{"approved_words":" "}'), '23514', 'a go-live keeps the approver''s words');
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000003']::uuid[], '{"approved_by":""}'), '23514', 'a go-live says who approved');

  -- G1: the newcomer's profile, headshot and two clips, and the returning leader's clip.
  EXECUTE t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000001', '5a000000-0000-4000-8000-000000000002',
                              '5a000000-0000-4000-8000-000000000003', '5a000000-0000-4000-8000-000000000004',
                              '5a000000-0000-4000-8000-000000000005']::uuid[],
                        jsonb_build_object('id', '601e0000-0000-4000-8000-000000000001', 'approved_words', 'Looks right. Go live.',
                                           'recorded_at', TIMESTAMPTZ '2001-01-01'));
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_go_lives WHERE id = '601e0000-0000-4000-8000-000000000001'
       AND recorded_at = now() AND jsonb_array_length(items) = 5$q$, 1,
    'the record time is the database clock, and the record keeps its five items');
  -- G4: the drill clip, under a drill go-live.
  EXECUTE t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000007']::uuid[], '{"id":"601e0000-0000-4000-8000-000000000004","is_drill":true}');

  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_go_lives SET approved_words = 'changed' WHERE id = '601e0000-0000-4000-8000-000000000001'$q$, '23001', 'a go-live record never changes');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_go_lives SET items = '[]' WHERE id = '601e0000-0000-4000-8000-000000000001'$q$, '23001', 'a go-live list never changes');
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_go_lives WHERE id = '601e0000-0000-4000-8000-000000000001'$q$, '23001', 'a go-live record is never deleted');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_go_lives CASCADE', '23001', 'go-live records are never truncated');

  -- The ledger takes a row only when it is exactly what an approved go-live lists.
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', '{"mux_playback_id":"pb-swapped"}'),
    '23001', 'a ledger row with another video ID than staged is refused');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', jsonb_build_object('participant_id', gen_random_uuid())),
    '23001', 'a ledger row for another person than staged is refused');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', '{"on_camera_participant_ids":["ffffffff-0000-4000-8000-000000000009"]}'),
    '23001', 'a ledger row with other people on camera than staged is refused');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', jsonb_build_object('content_sha256', repeat('1', 64))),
    '23001', 'a ledger row with another fingerprint than its go-live lists is refused');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', '{"approved_by":"Somebody else"}'),
    '23001', 'a ledger row names the go-live''s approver');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', jsonb_build_object('approved_at', now() - interval '1 day')),
    '23001', 'a ledger row carries the go-live''s approval time');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', '{"packet_id":"another-run"}'),
    '23001', 'a ledger row names the staging run its item came from');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000006', '601e0000-0000-4000-8000-000000000001'),
    '23001', 'a ledger row needs a go-live that lists its item');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', '{"go_live_id":"601e0000-0000-4000-8000-0000000000ff"}'),
    '23503', 'a ledger row needs a go-live record that exists');

  -- G2: the clip under the private leader and one more, which is withdrawn after the yes. The
  -- IDs arrive in capitals and are stored in one form.
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000009","format_id":"fmt-h1","mux_playback_id":"pb-h1"}');
  EXECUTE t.go_live_sql(ARRAY[]::uuid[], (
    SELECT jsonb_build_object('id', '601e0000-0000-4000-8000-000000000002',
             'items', jsonb_agg(jsonb_build_object('content_sha256', s.content_sha256, 'staged_item_id', upper(s.id::text)) ORDER BY s.id))
      FROM public.cincy_voices_staged_items s
     WHERE s.id IN ('5a000000-0000-4000-8000-000000000006', '5a000000-0000-4000-8000-000000000009')));
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_go_lives WHERE id = '601e0000-0000-4000-8000-000000000002'
       AND items @> '[{"staged_item_id": "5a000000-0000-4000-8000-000000000006"}, {"staged_item_id": "5a000000-0000-4000-8000-000000000009"}]'$q$, 1,
    'a go-live list is stored in one form, whatever case its IDs came in');
  UPDATE public.cincy_voices_staged_items
     SET status = 'withdrawn', withdrawn_reason = 'held after the yes', withdrawn_by = 'synthetic test'
   WHERE id = '5a000000-0000-4000-8000-000000000009';
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000009', '601e0000-0000-4000-8000-000000000002'),
    '23001', 'a ledger row for an item withdrawn after the yes is refused');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000002', 'synthetic test')$q$,
    '23001', 'a go-live with an item that is no longer staged publishes nothing');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_staged_items WHERE id = '5a000000-0000-4000-8000-000000000006' AND status = 'staged'$q$, 1,
    'the other item of that go-live is still staged');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger WHERE go_live_id = '601e0000-0000-4000-8000-000000000002'$q$, 0,
    'and that go-live has no ledger row');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish(gen_random_uuid(), 'synthetic test')$q$, 'P0002', 'a go-live that was never recorded publishes nothing');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000001', ' ')$q$, '22023', 'a go-live says who runs it');
END $$;
RESET ROLE;

-- Going live: one call, one transaction.
SET ROLE service_role;
DO $$
DECLARE
  v jsonb;
BEGIN
  v := public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000001', 'synthetic test');
  IF v IS DISTINCT FROM '{"go_live_id": "601e0000-0000-4000-8000-000000000001", "profiles": 1, "headshots": 1, "clips": 3, "quotes": 0}'::jsonb THEN
    RAISE EXCEPTION 'FAIL the go-live reports what it published: %', v;
  END IF;
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_leaders WHERE id = 'aaaaaaaa-0000-4000-8000-000000000005'
       AND visibility = 'public' AND role = 'Synthetic role' AND company = 'Synthetic company' AND hero_quote = 'A synthetic quote.'
       AND bio_summary IS NULL AND expertise_tags = '{}' AND NOT downloads_enabled
       AND website_url IS NULL AND micro_clip_url IS NULL
       AND name = 'Synthetic newcomer' AND slug = 'synthetic-newcomer' AND cohort = 'round_two'
       AND headshot_path = 'dddddddd-0000-4000-8000-000000000005.jpg'$q$, 1,
    'the newcomer''s row takes the staged values and headshot, keeps everything else, and is public');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger
     WHERE go_live_id = '601e0000-0000-4000-8000-000000000001' AND permission_basis = 'owner_approval' AND NOT is_drill
       AND approved_by = 'Synthetic approver' AND packet_id = 'cv-stage-2026-test-01' AND published_by = 'synthetic test'
       AND published_at = now()$q$, 4,
    'the headshot and the three clips each have a ledger row naming the go-live');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_clips c JOIN public.cincy_voices_publication_ledger l ON l.id = c.ledger_id
     WHERE l.go_live_id = '601e0000-0000-4000-8000-000000000001'
       AND c.id IN ('c0000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000005')$q$, 3,
    'the three clips are live under the IDs they were staged with');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_staged_items
     WHERE id IN ('5a000000-0000-4000-8000-000000000001', '5a000000-0000-4000-8000-000000000002', '5a000000-0000-4000-8000-000000000003',
                  '5a000000-0000-4000-8000-000000000004', '5a000000-0000-4000-8000-000000000005')
       AND status = 'published' AND status_at = now()$q$, 5,
    'every item of the go-live is marked published');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000001', 'synthetic test')$q$, '23001', 'a go-live runs once');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000003', '601e0000-0000-4000-8000-000000000001', '{"mux_playback_id":"pb-n1-again"}'),
    '23505', 'a staged item goes live once');

  -- The drill go-live writes a drill row, under the drill leader.
  v := public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000004', 'synthetic test');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger
     WHERE go_live_id = '601e0000-0000-4000-8000-000000000004' AND is_drill AND permission_basis = 'drill'
       AND leader_id = 'aaaaaaaa-0000-4000-8000-000000000004'$q$, 1,
    'a drill go-live writes a drill ledger row');
END $$;
RESET ROLE;

-- After the go-live, the public key reads the whole set at once.
SET ROLE anon;
DO $$
DECLARE
  v jsonb;
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 3, 'after the go-live the newcomer is public');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_leaders WHERE slug = 'synthetic-newcomer' AND role = 'Synthetic role'
       AND headshot_path = 'dddddddd-0000-4000-8000-000000000005.jpg'$q$, 1,
    'the public key reads the newcomer''s new values and headshot');
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 6, 'the three new clips are readable at once');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_clips WHERE mux_playback_id IN ('pb-p1', 'pb-d1')$q$, 0,
    'neither the clip still staged nor the drill clip is readable');
  -- What went live leaves the preview. What is left there will not be public, so it is empty.
  v := public.cincy_voices_staged_preview('synthetic-preview-secret-0123456789abcdef');
  IF v IS DISTINCT FROM '{"leaders": [], "clips": [], "quotes": []}'::jsonb THEN
    RAISE EXCEPTION 'FAIL after the go-live the preview has nothing left to show: %', v;
  END IF;
END $$;
RESET ROLE;

-- The preview secret record: one row, a SHA-256, and a new value ends the old secret.
SET ROLE service_role;
DO $$
BEGIN
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_preview_access (secret_sha256, set_by) VALUES (repeat('1', 64), 'synthetic test')$q$, '23505', 'there is one preview secret at a time');
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_preview_access (id, secret_sha256, set_by) VALUES (false, repeat('1', 64), 'synthetic test')$q$, '23514', 'no second row can join it');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_preview_access SET secret_sha256 = 'not-a-hash'$q$, '23514', 'the record holds a SHA-256');
  -- A short secret is refused even when its hash matches.
  UPDATE public.cincy_voices_preview_access SET secret_sha256 = encode(sha256(convert_to('short', 'UTF8')), 'hex');
END $$;
RESET ROLE;
SET ROLE anon;
SELECT t.expect_fail($q$SELECT public.cincy_voices_staged_preview('short')$q$, '42501', 'a short secret gets no preview, even when it matches');
RESET ROLE;
SET ROLE service_role;
UPDATE public.cincy_voices_preview_access
   SET secret_sha256 = encode(sha256(convert_to('synthetic-preview-secret-rotated-0123456789', 'UTF8')), 'hex'), set_at = now();
RESET ROLE;
SET ROLE anon;
SELECT t.expect_fail($q$SELECT public.cincy_voices_staged_preview('synthetic-preview-secret-0123456789abcdef')$q$, '42501', 'a new secret ends the old one');
SELECT t.expect_count($q$SELECT count(*) FROM jsonb_each(public.cincy_voices_staged_preview('synthetic-preview-secret-rotated-0123456789'))$q$, 3, 'the new secret opens the preview');
RESET ROLE;
SET ROLE service_role;
DELETE FROM public.cincy_voices_preview_access;
RESET ROLE;
SET ROLE anon;
SELECT t.expect_fail($q$SELECT public.cincy_voices_staged_preview('synthetic-preview-secret-rotated-0123456789')$q$, '42501', 'with the record gone there is no preview at all');
RESET ROLE;

-- ── Quotes: each one is staged, goes live and comes down on its own (decision 39) ──
-- The quotes used below, staged through the real path:
--   5a..21  the newcomer's quote from their solo clip   5a..22  the newcomer's quote from their group clip
--   5a..23  a quote under the private leader            5a..24  a drill quote
SET ROLE service_role;
DO $$
BEGIN
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000021","item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","format_id":"fmt-n1","quote_text":"The first synthetic quote, word for word.","public_quote_id":"90000000-0000-4000-8000-000000000001","display_order":0}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000022","item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","format_id":"fmt-n2","quote_text":"A second synthetic quote.","public_quote_id":"90000000-0000-4000-8000-000000000002","display_order":1}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000023","item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000003","format_id":"fmt-p1","quote_text":"A quote under a private leader.","public_quote_id":"90000000-0000-4000-8000-000000000003"}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000024","item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000004","is_drill":true,"participant_id":null,"format_id":"fmt-d1","quote_text":"A drill quote for the test cohort.","public_quote_id":"90000000-0000-4000-8000-000000000004"}');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_staged_items WHERE item_kind = 'quote' AND status = 'staged'
       AND content_sha256 = public.cincy_voices_public_quote_fingerprint(format_id, review_version, event_year, quote_text)$q$, 4,
    'each staged quote carries the fingerprint of the words it will show');
  -- A person can have several quotes staged, but not the same words twice, and each public quote
  -- ID belongs to one staged item.
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","quote_text":"A second synthetic quote."}'),
    '23505', 'the same words are staged once per person at a time');
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","quote_text":"a  second Synthetic\tquote."}'),
    '23505', 'the same words in other capitals or spacing are the same words');
  -- Curly and straight quotation marks count as the same words too. Both rows go in one block, which
  -- is refused and leaves nothing behind.
  BEGIN
    EXECUTE t.stage_sql('{"item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000003","quote_text":"It''s a \"slow down\" moment."}');
    EXECUTE t.stage_sql('{"item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000003","quote_text":"It’s a “slow down” moment."}');
    RAISE EXCEPTION 'FAIL curly and straight quotation marks are the same words: both were staged';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  PERFORM t.expect_fail(t.stage_sql('{"item_kind":"quote","public_quote_id":"90000000-0000-4000-8000-000000000001"}'),
    '23505', 'a public quote ID belongs to one staged item');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_staged_items SET quote_text = 'Other words here.' WHERE id = '5a000000-0000-4000-8000-000000000021'$q$,
    '23001', 'staged quote words never change');
END $$;
RESET ROLE;

-- The preview shows the staged quotes of people who will be public, and nothing else.
SET ROLE service_role;
INSERT INTO public.cincy_voices_preview_access (secret_sha256, set_by)
VALUES (encode(sha256(convert_to('synthetic-preview-secret-quotes-0123456789', 'UTF8')), 'hex'), 'synthetic test');
RESET ROLE;
SET ROLE anon;
DO $$
DECLARE
  v jsonb;
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_quotes', 0, 'staging adds no quote the public key can read');
  v := public.cincy_voices_staged_preview('synthetic-preview-secret-quotes-0123456789');
  IF (SELECT array_agg(e ->> 'quote_text' ORDER BY (e ->> 'display_order')::integer) FROM jsonb_array_elements(v -> 'quotes') e)
     IS DISTINCT FROM ARRAY['The first synthetic quote, word for word.', 'A second synthetic quote.'] THEN
    RAISE EXCEPTION 'FAIL the preview shows exactly the staged quotes that will be public, in order: %', v -> 'quotes';
  END IF;
  IF NOT (v -> 'quotes') @> '[{"id": "90000000-0000-4000-8000-000000000001", "leader_id": "aaaaaaaa-0000-4000-8000-000000000005", "event_year": 2026}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL a preview quote carries the ID it will go live under: %', v -> 'quotes';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(v -> 'quotes') e
       WHERE (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(e) k)
           = (SELECT array_agg(k ORDER BY k COLLATE "C") FROM unnest(ARRAY[
               'id', 'leader_id', 'event_year', 'quote_text', 'display_order', 'published_at']) k)) <> 2 THEN
    RAISE EXCEPTION 'FAIL a preview quote carries exactly the columns the public key reads: %', v -> 'quotes';
  END IF;
  IF NOT (v -> 'leaders') @> '[{"slug": "synthetic-newcomer"}]'::jsonb THEN
    RAISE EXCEPTION 'FAIL the preview shows the leader of a staged quote: %', v -> 'leaders';
  END IF;
END $$;
RESET ROLE;

-- Going live: one ledger row and one public row per quote.
SET ROLE service_role;
DO $$
DECLARE
  v jsonb;
BEGIN
  PERFORM t.expect_fail(t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000024']::uuid[]), '23001', 'a real go-live cannot list a drill quote');
  EXECUTE t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000021', '5a000000-0000-4000-8000-000000000022',
                              '5a000000-0000-4000-8000-000000000023']::uuid[],
                        '{"id":"601e0000-0000-4000-8000-000000000005"}');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000021', '601e0000-0000-4000-8000-000000000005', '{"public_quote_id":"90000000-0000-4000-8000-0000000000ff"}'),
    '23001', 'a quote''s ledger row with another public quote ID than staged is refused');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000021', '601e0000-0000-4000-8000-000000000005', '{"format_id":"fmt-n2"}'),
    '23001', 'a quote''s ledger row naming another source clip than staged is refused');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000021', '601e0000-0000-4000-8000-000000000005', '{"mux_playback_id":"pb-quote"}'),
    '23514', 'a quote''s ledger row carries no video');
  PERFORM t.expect_fail(t.ledger_from_staged_sql('5a000000-0000-4000-8000-000000000021', '601e0000-0000-4000-8000-000000000005', '{"public_quote_id":null}'),
    '23514', 'a quote''s ledger row needs its public quote ID');

  v := public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000005', 'synthetic test');
  IF v IS DISTINCT FROM '{"go_live_id": "601e0000-0000-4000-8000-000000000005", "profiles": 0, "headshots": 0, "clips": 0, "quotes": 3}'::jsonb THEN
    RAISE EXCEPTION 'FAIL the go-live reports the quotes it published: %', v;
  END IF;
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger
     WHERE go_live_id = '601e0000-0000-4000-8000-000000000005' AND item_kind = 'quote' AND permission_basis = 'owner_approval'
       AND format_id IN ('fmt-n1', 'fmt-n2', 'fmt-p1') AND review_version = 'v1' AND public_quote_id IS NOT NULL
       AND mux_playback_id IS NULL AND public_clip_id IS NULL AND headshot_path IS NULL$q$, 3,
    'each quote has its own ledger row, naming its source clip and no video');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_quotes q JOIN public.cincy_voices_publication_ledger l ON l.id = q.ledger_id
     WHERE l.go_live_id = '601e0000-0000-4000-8000-000000000005' AND q.id = l.public_quote_id AND q.event_year = 2026
       AND ((q.id = '90000000-0000-4000-8000-000000000001' AND q.quote_text = 'The first synthetic quote, word for word.' AND q.display_order = 0)
         OR (q.id = '90000000-0000-4000-8000-000000000002' AND q.quote_text = 'A second synthetic quote.' AND q.display_order = 1)
         OR (q.id = '90000000-0000-4000-8000-000000000003' AND q.leader_id = 'aaaaaaaa-0000-4000-8000-000000000003'))$q$, 3,
    'the quotes are live under the IDs, words and order they were staged with');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_staged_items
     WHERE id IN ('5a000000-0000-4000-8000-000000000021', '5a000000-0000-4000-8000-000000000022', '5a000000-0000-4000-8000-000000000023')
       AND status = 'published'$q$, 3,
    'every quote of the go-live is marked published');

  -- The drill quote goes live under a drill go-live.
  EXECUTE t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000024']::uuid[], '{"id":"601e0000-0000-4000-8000-000000000006","is_drill":true}');
  v := public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000006', 'synthetic test');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_quotes q JOIN public.cincy_voices_publication_ledger l ON l.id = q.ledger_id
     WHERE q.id = '90000000-0000-4000-8000-000000000004' AND l.is_drill AND l.permission_basis = 'drill'$q$, 1,
    'a drill go-live writes a drill quote row');
END $$;
RESET ROLE;

-- The public key reads live quotes under public leaders, and only the named columns.
SET ROLE anon;
DO $$
DECLARE
  v jsonb;
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_quotes', 2, 'anon reads the live quotes of public leaders only');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_quotes
     WHERE leader_id IN ('aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000004')$q$, 0,
    'anon reads no quote under a private leader or the drill leader');
  PERFORM t.expect_count('SELECT count(quote_text) FROM public.cincy_voices_public_quotes WHERE event_year = 2026 AND display_order >= 0 AND published_at IS NOT NULL', 2,
    'anon reads the public quote columns');
  PERFORM t.expect_fail('SELECT ledger_id FROM public.cincy_voices_public_quotes', '42501', 'anon is refused a quote''s ledger_id');
  PERFORM t.expect_fail('SELECT * FROM public.cincy_voices_public_quotes', '42501', 'anon is refused a wildcard read of quotes');
  PERFORM t.expect_fail($q$INSERT INTO public.cincy_voices_public_quotes (quote_text) VALUES ('Some words here.')$q$, '42501', 'anon cannot insert a quote');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET quote_text = 'Some words here.'$q$, '42501', 'anon cannot change a quote');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET display_order = 9$q$, '42501', 'anon cannot reorder quotes');
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_public_quotes', '42501', 'anon cannot delete a quote');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_public_quotes', '42501', 'anon cannot truncate quotes');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_public_quote_fingerprint('f', 'v', 2026, 'Some words here.')$q$, '42501', 'anon cannot call the quote fingerprint function');
  -- What went live leaves the preview.
  v := public.cincy_voices_staged_preview('synthetic-preview-secret-quotes-0123456789');
  IF v -> 'quotes' IS DISTINCT FROM '[]'::jsonb THEN
    RAISE EXCEPTION 'FAIL a quote that went live leaves the preview: %', v -> 'quotes';
  END IF;
END $$;
RESET ROLE;
SET ROLE authenticated;
SELECT t.expect_count('SELECT count(id) FROM public.cincy_voices_public_quotes', 2, 'signed-in users read the same live quotes');
RESET ROLE;

-- A live quote row is frozen apart from its display order, needs its live ledger row, and comes
-- down before its ledger row is stamped. Taking one quote down leaves everything else live.
SET ROLE service_role;
DO $$
DECLARE
  v_ledger      uuid;
  v_clip_ledger uuid;
  v_row         jsonb;
  v_insert      text := $f$INSERT INTO public.cincy_voices_public_quotes (id, ledger_id, leader_id, event_year, quote_text, display_order)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(id uuid, ledger_id uuid, leader_id uuid, event_year smallint, quote_text text, display_order integer)$f$;
  v_stamp       text := $f$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'test', takedown_by = 'test' WHERE id = %L$f$;
BEGIN
  SELECT id INTO v_ledger FROM public.cincy_voices_publication_ledger WHERE public_quote_id = '90000000-0000-4000-8000-000000000001';
  SELECT id INTO v_clip_ledger FROM public.cincy_voices_publication_ledger WHERE public_clip_id = 'c0000000-0000-4000-8000-000000000003';
  v_row := jsonb_build_object('id', '90000000-0000-4000-8000-000000000001', 'ledger_id', v_ledger,
             'leader_id', 'aaaaaaaa-0000-4000-8000-000000000005', 'event_year', 2026,
             'quote_text', 'The first synthetic quote, word for word.', 'display_order', 0);

  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET quote_text = 'Other words here.' WHERE id = '90000000-0000-4000-8000-000000000001'$q$,
    '23001', 'a live quote''s words never change');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET event_year = 2027 WHERE id = '90000000-0000-4000-8000-000000000001'$q$,
    '23001', 'a live quote''s year never changes');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET leader_id = 'aaaaaaaa-0000-4000-8000-000000000001' WHERE id = '90000000-0000-4000-8000-000000000001'$q$,
    '23001', 'a live quote never moves to another person');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET published_at = now() - interval '1 year' WHERE id = '90000000-0000-4000-8000-000000000001'$q$,
    '23001', 'a live quote''s publication time never changes');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_quotes SET ledger_id = gen_random_uuid() WHERE id = '90000000-0000-4000-8000-000000000001'$q$,
    '23001', 'a live quote never moves onto another ledger row');
  UPDATE public.cincy_voices_public_quotes SET display_order = 3 WHERE id = '90000000-0000-4000-8000-000000000001';

  -- Removed and put back: the same words return under their approval, nothing else does.
  DELETE FROM public.cincy_voices_public_quotes WHERE id = '90000000-0000-4000-8000-000000000001';
  PERFORM t.expect_fail(format(v_insert, v_row || '{"quote_text":"Words nobody approved."}'), '23001', 'other words cannot go live under the same approval');
  PERFORM t.expect_fail(format(v_insert, v_row || '{"event_year":2027}'), '23001', 'a quote under another year than approved is refused');
  PERFORM t.expect_fail(format(v_insert, v_row || '{"leader_id":"aaaaaaaa-0000-4000-8000-000000000001"}'), '23001', 'a quote under another person than its ledger row is refused');
  PERFORM t.expect_fail(format(v_insert, v_row || jsonb_build_object('id', gen_random_uuid())), '23001', 'a quote under another ID than its ledger row names is refused');
  PERFORM t.expect_fail(format(v_insert, v_row || jsonb_build_object('ledger_id', v_clip_ledger)), '23001', 'a quote cannot hang off a clip''s ledger row');
  PERFORM t.expect_fail(format(v_insert, v_row || jsonb_build_object('ledger_id', gen_random_uuid())), '23001', 'a quote with no ledger row is refused');
  EXECUTE format(v_insert, v_row);

  -- Takedown order: the quote row goes first, then the one-time stamp.
  PERFORM t.expect_fail(format(v_stamp, v_ledger), '23001', 'a quote''s ledger row cannot be stamped while the quote is still public');
  DELETE FROM public.cincy_voices_public_quotes WHERE id = '90000000-0000-4000-8000-000000000001';
  EXECUTE format(v_stamp, v_ledger);
  PERFORM t.expect_fail(format(v_insert, v_row), '23001', 'a quote cannot return under a stamped ledger row');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_quotes WHERE id = '90000000-0000-4000-8000-000000000002'$q$, 1,
    'taking one quote down leaves the person''s other quote live');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_clips WHERE id = 'c0000000-0000-4000-8000-000000000003'$q$, 1,
    'and leaves live the clip its words came from');
END $$;
RESET ROLE;

-- Words taken down can go live again as a new publication. Words that are live already for that
-- person cannot go live a second time, in any capitals or spacing: that go-live publishes nothing.
SET ROLE service_role;
DO $$
DECLARE
  v jsonb;
BEGIN
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000025","item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","format_id":"fmt-n1","quote_text":"The first synthetic quote, word for word.","public_quote_id":"90000000-0000-4000-8000-000000000005"}');
  EXECUTE t.stage_sql('{"id":"5a000000-0000-4000-8000-000000000026","item_kind":"quote","leader_id":"aaaaaaaa-0000-4000-8000-000000000005","format_id":"fmt-n2","quote_text":"a second  SYNTHETIC quote.","public_quote_id":"90000000-0000-4000-8000-000000000006"}');
  EXECUTE t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000025', '5a000000-0000-4000-8000-000000000026']::uuid[], '{"id":"601e0000-0000-4000-8000-000000000007"}');
  PERFORM t.expect_fail($q$SELECT public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000007', 'synthetic test')$q$,
    '23505', 'a go-live that would show the same words twice on one profile, even in other capitals or spacing, publishes nothing');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_quotes WHERE id IN ('90000000-0000-4000-8000-000000000005', '90000000-0000-4000-8000-000000000006')$q$, 0,
    'neither quote of that go-live went live');
  UPDATE public.cincy_voices_staged_items SET status = 'withdrawn', withdrawn_reason = 'already live', withdrawn_by = 'synthetic test'
   WHERE id = '5a000000-0000-4000-8000-000000000026';
  EXECUTE t.go_live_sql(ARRAY['5a000000-0000-4000-8000-000000000025']::uuid[], '{"id":"601e0000-0000-4000-8000-000000000008"}');
  v := public.cincy_voices_go_live_publish('601e0000-0000-4000-8000-000000000008', 'synthetic test');
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_public_quotes
     WHERE id = '90000000-0000-4000-8000-000000000005' AND quote_text = 'The first synthetic quote, word for word.'$q$, 1,
    'words taken down go live again as a new publication with a new public ID');
END $$;
RESET ROLE;

-- A drill quote stays unreadable even under a public test-cohort leader row, and a quote under a
-- private leader stays closed to signed-in users who could read that leader row.
UPDATE public.cincy_voices_leaders SET visibility = 'public' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000004';
CREATE POLICY "fixture: signed-in users also read private leader rows" ON public.cincy_voices_leaders
  FOR SELECT TO authenticated USING (true);
SET ROLE anon;
SELECT t.expect_count($q$SELECT count(id) FROM public.cincy_voices_public_quotes WHERE leader_id = 'aaaaaaaa-0000-4000-8000-000000000004'$q$, 0,
  'anon reads no drill quote even under a public test-cohort leader');
RESET ROLE;
SET ROLE authenticated;
SELECT t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 5, 'signed-in users read every leader row for this check');
SELECT t.expect_count('SELECT count(id) FROM public.cincy_voices_public_quotes', 2,
  'quotes under private and drill leader rows stay closed to signed-in users who can read those rows');
RESET ROLE;
DROP POLICY "fixture: signed-in users also read private leader rows" ON public.cincy_voices_leaders;
UPDATE public.cincy_voices_leaders SET visibility = 'private' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000004';

\echo ASSERTIONS PASSED
