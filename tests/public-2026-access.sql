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
    (to_regclass('public.cincy_voices_publication_ledger')::text),
    (to_regclass('public.cincy_voices_public_clips')::text),
    (to_regproc('public.cincy_voices_public_clip_fingerprint')::text),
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
    'permission_basis', 'participant_release', 'consent_id', gen_random_uuid(),
    'exception_reference', NULL,
    'delivery_notice_at', now() - interval '20 days', 'delivery_message_ref', 'synthetic-message-id',
    'window_closed_at', now() - interval '10 days',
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

-- Content keys in p describe the clip the row is approved for and go into its fingerprint.
-- Every other key overrides a ledger field. A content_sha256 key overrides the fingerprint.
CREATE FUNCTION t.ledger_insert_sql(p jsonb) RETURNS text LANGUAGE plpgsql VOLATILE AS $$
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
  RETURN format($f$
    INSERT INTO public.cincy_voices_publication_ledger
      (id, item_kind, is_drill, leader_id, participant_id, on_camera_participant_ids, format_id,
       review_version, mux_asset_id, mux_playback_id, public_clip_id, headshot_path, content_sha256,
       permission_basis, consent_id, exception_reference, delivery_notice_at, delivery_message_ref,
       window_closed_at, packet_id, approved_by, approved_at, published_at, published_by,
       takedown_at, takedown_reason, takedown_by)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
       id uuid, item_kind text, is_drill boolean, leader_id uuid, participant_id uuid,
       on_camera_participant_ids uuid[], format_id text, review_version text, mux_asset_id text,
       mux_playback_id text, public_clip_id uuid, headshot_path text, content_sha256 text,
       permission_basis text, consent_id uuid, exception_reference text,
       delivery_notice_at timestamptz, delivery_message_ref text, window_closed_at timestamptz,
       packet_id text, approved_by text, approved_at timestamptz, published_at timestamptz,
       published_by text, takedown_at timestamptz, takedown_reason text, takedown_by text)$f$,
    r::text);
END $$;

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
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000004","format_id":"fmt-drill","leader_id":"aaaaaaaa-0000-4000-8000-000000000004","is_drill":true,"permission_basis":"drill","participant_id":null,"consent_id":null,"delivery_notice_at":null,"delivery_message_ref":null,"window_closed_at":null}');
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
  -- The table's own checks, reached with rows that match what their ledger rows were approved for.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000016","format_id":"fmt-s6","event_year":2025}');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000016', '{"event_year":2025}'),
    '23514', 'a 2025 clip does not belong in this table');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000017","format_id":"fmt-s7","transcript":"  "}');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000017', '{"transcript":"  "}'),
    '23514', 'a clip needs transcript text');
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
  PERFORM t.expect_fail(t.ledger_insert_sql('{"delivery_notice_at":null}'), '23514', 'a real row needs its delivery notice time');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"delivery_message_ref":" "}'), '23514', 'a real row needs its delivery message reference');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"window_closed_at":null}'), '23514', 'a real row needs its window end');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('delivery_notice_at', now() - interval '5 days')), '23514', 'the window ends after the delivery notice, not before');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('window_closed_at', now() + interval '1 hour')), '23514', 'nothing publishes before its window closes');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('approved_at', now() + interval '1 hour')), '23514', 'nothing publishes before it is approved');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"consent_id":null}'), '23514', 'a release basis needs the consent ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"written_exception","consent_id":null}'), '23514', 'an exception basis needs its reference');
  EXECUTE t.ledger_insert_sql('{"permission_basis":"written_exception","consent_id":null,"exception_reference":"synthetic written agreement"}');
  EXECUTE t.ledger_insert_sql('{"permission_basis":"signup_consent","consent_id":null}');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"signup_consent"}'), '23514', 'a sign-up consent row cites no release');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"signup_consent","consent_id":null,"exception_reference":"synthetic written agreement"}'), '23514', 'a sign-up consent row cites no exception');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"is_drill":true,"leader_id":"aaaaaaaa-0000-4000-8000-000000000004"}'), '23514', 'a drill row must use the drill basis');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"drill"}'), '23514', 'the drill basis is for drill rows only');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"verbal"}'), '23514', 'an unknown basis is refused');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"packet_id":" "}'), '23514', 'a row needs its packet ID');

  -- The publication time is the database clock: a caller cannot date a row past its window.
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('window_closed_at', now() + interval '3 days', 'published_at', now() + interval '4 days')),
    '23514', 'a publication time sent by the caller does not open the window early');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('approved_at', now() + interval '3 days', 'published_at', now() + interval '4 days')),
    '23514', 'a publication time sent by the caller does not stand in for approval');
  EXECUTE t.ledger_insert_sql(jsonb_build_object('id', 'cccccccc-0000-4000-8000-000000000015', 'published_at', TIMESTAMPTZ '2031-01-01'));
  PERFORM t.expect_count($q$SELECT count(*) FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000015' AND published_at BETWEEN now() - interval '1 minute' AND now() + interval '1 minute'$q$, 1,
    'the publication time is the database clock, whatever the caller sends');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('takedown_at', now(), 'takedown_reason', 'test', 'takedown_by', 'test')),
    '23001', 'a ledger row cannot arrive already stamped');

  -- A drill row lives under a leader in the test cohort, and nothing else does.
  PERFORM t.expect_fail(t.ledger_insert_sql('{"is_drill":true,"permission_basis":"drill","participant_id":null,"consent_id":null,"delivery_notice_at":null,"delivery_message_ref":null,"window_closed_at":null}'),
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
BEGIN
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'the owner cannot delete a ledger row either');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_publication_ledger CASCADE', '23001', 'the owner cannot truncate the ledger either');

  -- No public-facing role holds any right beyond the named clip columns.
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'authenticator'] LOOP
    FOREACH tbl IN ARRAY ARRAY[ledger::text, clips::text] LOOP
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
    IF has_any_column_privilege(r, ledger, 'SELECT') THEN
      RAISE EXCEPTION 'FAIL % can read a ledger column', r;
    END IF;
    IF has_column_privilege(r, clips, 'ledger_id', 'SELECT') THEN
      RAISE EXCEPTION 'FAIL % can read ledger_id', r;
    END IF;
    IF has_column_privilege(r, 'public.cincy_voices_leaders', 'headshot_path', 'UPDATE')
       OR has_column_privilege(r, 'public.cincy_voices_leaders', 'headshot_path', 'INSERT') THEN
      RAISE EXCEPTION 'FAIL % can write headshot_path', r;
    END IF;
    FOREACH fn IN ARRAY ARRAY[
      'public.cincy_voices_publication_ledger_guard()', 'public.cincy_voices_public_clips_guard()',
      'public.cincy_voices_public_clip_fingerprint(text, text, integer, text, text, text, integer, uuid)'] LOOP
      IF has_function_privilege(r, fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL % may call %', r, fn;
      END IF;
    END LOOP;
  END LOOP;
  IF has_any_column_privilege('authenticator', clips, 'SELECT') THEN
    RAISE EXCEPTION 'FAIL the API login role can read a clip column';
  END IF;
  PERFORM t.expect_count($q$SELECT count(*) FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'cincy_voices_public_clips'
       AND has_column_privilege('anon', 'public.cincy_voices_public_clips', c.column_name, 'SELECT')
       AND has_column_privilege('authenticated', 'public.cincy_voices_public_clips', c.column_name, 'SELECT')$q$, 11,
    'the public roles read exactly the eleven named clip columns');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid IN ('public.cincy_voices_publication_ledger'::regclass, 'public.cincy_voices_public_clips'::regclass) AND a.grantee = 0$q$, 0,
    'nothing on either table is granted to everyone');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_proc WHERE oid IN (
       'public.cincy_voices_publication_ledger_guard()'::regprocedure, 'public.cincy_voices_public_clips_guard()'::regprocedure,
       'public.cincy_voices_public_clip_fingerprint(text, text, integer, text, text, text, integer, uuid)'::regprocedure)
       AND 'search_path=""' = ANY (proconfig)$q$, 3,
    'all three functions pin an empty search path');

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
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_class WHERE oid IN ('public.cincy_voices_publication_ledger'::regclass, 'public.cincy_voices_public_clips'::regclass) AND relrowsecurity$q$, 2,
    'row-level security is on for both tables');

  -- The fingerprint is a fixed, documented form. This value is what the publisher's own
  -- implementation must produce for the same input (see scripts/public-2026).
  PERFORM t.expect_count($q$SELECT count(*) WHERE public.cincy_voices_public_clip_fingerprint(
       'fmt-a', 'v1', 2026, 'solo', 'Title', 'Words with an accent: café.', 60000, NULL)
     = encode(sha256(convert_to('cv-public-clip-v1|5:fmt-a|2:v1|4:2026|4:solo|5:Title|28:Words with an accent: café.|5:60000|-|', 'UTF8')), 'hex')$q$, 1,
    'the fingerprint follows its documented form, counting bytes and marking an empty part');
END $$;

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

\echo ASSERTIONS PASSED
