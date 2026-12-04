-- Disposable PostgreSQL only; never run fixture setup on a real project.
-- Run with:  bash tests/run-sql-test.sh tests/public-2026-access.sql
--
-- Builds stub roles and tables, loads the vault migration and the public-2026 migration
-- unchanged, then asserts what each role can and cannot do. Every name and ID is synthetic.
\set ON_ERROR_STOP on

-- ── Fixture: roles and the tables the migrations depend on ───────────────────
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;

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

CREATE SCHEMA storage;
CREATE TABLE storage.buckets (
  id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
  file_size_limit bigint, allowed_mime_types text[]
);

-- ── Candidate migrations, unchanged ──────────────────────────────────────────
\i /w/supabase/migrations/20261106180000_protect_vault_credentials.sql
\i /w/supabase/migrations/20261204190000_public_2026_clips.sql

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

-- A valid ledger row for a real person's clip. Tests override single fields.
CREATE FUNCTION t.ledger_defaults() RETURNS jsonb LANGUAGE sql VOLATILE AS $$
  SELECT jsonb_build_object(
    'id', gen_random_uuid(), 'item_kind', 'clip', 'is_drill', false,
    'leader_id', 'aaaaaaaa-0000-4000-8000-000000000001',
    'participant_id', gen_random_uuid(),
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

CREATE FUNCTION t.ledger_insert_sql(p jsonb) RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT format($f$
    INSERT INTO public.cincy_voices_publication_ledger
      (id, item_kind, is_drill, leader_id, participant_id, format_id, review_version, mux_asset_id,
       mux_playback_id, public_clip_id, headshot_path, permission_basis, consent_id,
       exception_reference, delivery_notice_at, delivery_message_ref, window_closed_at, packet_id,
       approved_by, approved_at, published_by)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
       id uuid, item_kind text, is_drill boolean, leader_id uuid, participant_id uuid,
       format_id text, review_version text, mux_asset_id text, mux_playback_id text,
       public_clip_id uuid, headshot_path text, permission_basis text, consent_id uuid,
       exception_reference text, delivery_notice_at timestamptz, delivery_message_ref text,
       window_closed_at timestamptz, packet_id text, approved_by text, approved_at timestamptz,
       published_by text)$f$, (t.ledger_defaults() || p)::text)
$$;

-- The public clip row that matches a ledger row.
CREATE FUNCTION t.clip_insert_sql(p_ledger uuid, p jsonb DEFAULT '{}'::jsonb) RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT format($f$
    INSERT INTO public.cincy_voices_public_clips
      (id, ledger_id, leader_id, event_year, kind, title, transcript, duration_ms, mux_playback_id, topic_id)
    SELECT * FROM jsonb_to_record(%L::jsonb) AS x(
       id uuid, ledger_id uuid, leader_id uuid, event_year smallint, kind text, title text,
       transcript text, duration_ms integer, mux_playback_id text, topic_id uuid)$f$,
    (jsonb_build_object(
       'id', l.public_clip_id, 'ledger_id', l.id, 'leader_id', l.leader_id, 'event_year', 2026,
       'kind', 'solo', 'title', 'Synthetic title', 'transcript', 'Synthetic transcript.',
       'duration_ms', 60000, 'mux_playback_id', l.mux_playback_id) || p)::text)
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
  -- c1: a returning leader's clip. c2: a new leader's clip. c3: under a private leader.
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000001","format_id":"fmt-c1"}');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000002","format_id":"fmt-c2","leader_id":"aaaaaaaa-0000-4000-8000-000000000002"}');
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000003","format_id":"fmt-c3","leader_id":"aaaaaaaa-0000-4000-8000-000000000003"}');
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
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_public_clips', '42501', 'anon cannot delete a clip');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_public_clips', '42501', 'anon cannot truncate clips');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_publication_ledger', '42501', 'anon cannot read the ledger');
  PERFORM t.expect_fail('SELECT count(*) FROM public.cincy_voices_publication_ledger', '42501', 'anon cannot count the ledger');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_reason = 'x'$q$, '42501', 'anon cannot write the ledger');
  PERFORM t.expect_count('SELECT count(headshot_path) FROM public.cincy_voices_leaders', 1, 'anon reads headshot_path of public leaders');
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_leaders', 2, 'anon still reads public leaders only');
  PERFORM t.expect_fail('SELECT vault_token FROM public.cincy_voices_leaders', '42501', 'anon still cannot read vault_token');
  PERFORM t.expect_fail('UPDATE public.cincy_voices_leaders SET headshot_path = NULL', '42501', 'anon cannot change headshot_path');
END $$;
RESET ROLE;

-- ── Signed-in role (authenticated) ───────────────────────────────────────────
SET ROLE authenticated;
DO $$
BEGIN
  PERFORM t.expect_count('SELECT count(id) FROM public.cincy_voices_public_clips', 2, 'authenticated reads live clips of public leaders only');
  PERFORM t.expect_fail('SELECT ledger_id FROM public.cincy_voices_public_clips', '42501', 'authenticated is refused ledger_id');
  PERFORM t.expect_fail('SELECT * FROM public.cincy_voices_public_clips', '42501', 'authenticated is refused a wildcard read');
  PERFORM t.expect_fail('DELETE FROM public.cincy_voices_public_clips', '42501', 'authenticated cannot delete a clip');
  PERFORM t.expect_fail('SELECT 1 FROM public.cincy_voices_publication_ledger', '42501', 'authenticated cannot read the ledger');
  PERFORM t.expect_count('SELECT count(headshot_path) FROM public.cincy_voices_leaders', 1, 'authenticated reads headshot_path');
  PERFORM t.expect_fail('SELECT vault_token FROM public.cincy_voices_leaders', '42501', 'authenticated still cannot read vault_token');
END $$;
RESET ROLE;

-- ── Server role ──────────────────────────────────────────────────────────────
SET ROLE service_role;
DO $$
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
  EXECUTE t.ledger_insert_sql('{"id":"cccccccc-0000-4000-8000-000000000012","format_id":"fmt-s2"}');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"leader_id":"aaaaaaaa-0000-4000-8000-000000000002"}'),
    '23001', 'a clip row under a different leader than its ledger row is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"mux_playback_id":"pb-other"}'),
    '23001', 'a clip row with a different video ID than its ledger row is refused');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"event_year":2025}'),
    '23514', 'a 2025 clip does not belong in this table');
  PERFORM t.expect_fail(t.clip_insert_sql('cccccccc-0000-4000-8000-000000000012', '{"transcript":"  "}'),
    '23514', 'a clip needs transcript text');

  -- A clip row is frozen apart from its display order.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET title = 'changed' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip title cannot change after publishing');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_public_clips SET transcript = 'changed' WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a clip transcript cannot change after publishing');
  UPDATE public.cincy_voices_public_clips SET display_order = 5 WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011';

  -- The ledger is append-only.
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a ledger row cannot be deleted');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_publication_ledger CASCADE', '23001', 'the ledger cannot be truncated');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET packet_id = 'changed' WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'a ledger field cannot be changed');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET evidence = '{"x":1}' WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'ledger evidence cannot be changed');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now() WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23514', 'a takedown stamp needs its reason and who');

  -- Takedown order: the clip row goes first, then the one-time stamp.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'test', takedown_by = 'test' WHERE id = 'cccccccc-0000-4000-8000-000000000011'$q$,
    '23001', 'a ledger row cannot be stamped while its clip row is still public');
  DELETE FROM public.cincy_voices_public_clips WHERE ledger_id = 'cccccccc-0000-4000-8000-000000000011';
  UPDATE public.cincy_voices_publication_ledger SET takedown_at = now(), takedown_reason = 'test', takedown_by = 'test'
   WHERE id = 'cccccccc-0000-4000-8000-000000000011';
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

  -- Row rules.
  PERFORM t.expect_fail(t.ledger_insert_sql('{"review_version":null}'), '23514', 'a clip row needs its version');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"mux_playback_id":null}'), '23514', 'a clip row needs its public video ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"public_clip_id":null}'), '23514', 'a clip row needs its public clip ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"item_kind":"headshot"}'), '23514', 'a headshot row needs its path and no video ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"participant_id":null}'), '23514', 'a real row needs its participant');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"delivery_notice_at":null}'), '23514', 'a real row needs its delivery notice time');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"delivery_message_ref":" "}'), '23514', 'a real row needs its delivery message reference');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"window_closed_at":null}'), '23514', 'a real row needs its window end');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('window_closed_at', now() + interval '1 hour')), '23514', 'nothing publishes before its window closes');
  PERFORM t.expect_fail(t.ledger_insert_sql(jsonb_build_object('approved_at', now() + interval '1 hour')), '23514', 'nothing publishes before it is approved');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"consent_id":null}'), '23514', 'a release basis needs the consent ID');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"written_exception","consent_id":null}'), '23514', 'an exception basis needs its reference');
  EXECUTE t.ledger_insert_sql('{"permission_basis":"written_exception","consent_id":null,"exception_reference":"synthetic written agreement"}');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"is_drill":true}'), '23514', 'a drill row must use the drill basis');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"drill"}'), '23514', 'the drill basis is for drill rows only');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"permission_basis":"verbal"}'), '23514', 'an unknown basis is refused');
  PERFORM t.expect_fail(t.ledger_insert_sql('{"packet_id":" "}'), '23514', 'a row needs its packet ID');

  -- Headshot path: a random file name only.
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_leaders SET headshot_path = '../secrets.jpg' WHERE slug = 'synthetic-new'$q$, '23514', 'a headshot path cannot be a relative path');
  PERFORM t.expect_fail($q$UPDATE public.cincy_voices_leaders SET headshot_path = 'https://example.com/x.jpg' WHERE slug = 'synthetic-new'$q$, '23514', 'a headshot path cannot be an address');
  UPDATE public.cincy_voices_leaders SET headshot_path = 'dddddddd-0000-4000-8000-000000000003.jpg' WHERE slug = 'synthetic-new';
  UPDATE public.cincy_voices_leaders SET headshot_path = NULL WHERE slug = 'synthetic-new';
END $$;
RESET ROLE;

-- ── Owner: the guards bind the owner too, and the bucket exists ──────────────
DO $$
BEGIN
  PERFORM t.expect_fail($q$DELETE FROM public.cincy_voices_publication_ledger WHERE id = 'cccccccc-0000-4000-8000-000000000012'$q$,
    '23001', 'the owner cannot delete a ledger row either');
  PERFORM t.expect_fail('TRUNCATE public.cincy_voices_publication_ledger CASCADE', '23001', 'the owner cannot truncate the ledger either');
  PERFORM t.expect_count($q$SELECT count(*) FROM storage.buckets WHERE id = 'cincy-voices-public-headshots' AND public AND file_size_limit = 1048576 AND allowed_mime_types = ARRAY['image/jpeg']$q$, 1,
    'the public headshot bucket exists with its limits');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cincy_voices_publication_ledger'$q$, 0,
    'the ledger has no policy');
  PERFORM t.expect_count($q$SELECT count(*) FROM pg_class WHERE oid IN ('public.cincy_voices_publication_ledger'::regclass, 'public.cincy_voices_public_clips'::regclass) AND relrowsecurity$q$, 2,
    'row-level security is on for both tables');
END $$;

\echo ASSERTIONS PASSED
