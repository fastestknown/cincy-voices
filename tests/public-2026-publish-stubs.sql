-- The site's tables as the public-2026 migration finds them, then the vault migration and the
-- public-2026 migration unchanged, for tests/public-2026-publish-db.mjs. Loaded into a throwaway
-- PostgreSQL container, never into a real project. The rows the test needs are written by the
-- test itself, from the made-up batch the other publishing tests use.
\set ON_ERROR_STOP on

CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE authenticator;
CREATE ROLE service_role BYPASSRLS;

-- Supabase's stock default privileges, as in tests/public-2026-access.sql.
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

-- What a snapshot counts beside each leader row, reduced to the columns it reads.
CREATE TABLE public.cincy_voices_segments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), leader_id uuid, visibility text);
CREATE TABLE public.cincy_voices_quotes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), leader_id uuid);
CREATE TABLE public.cincy_voices_thread_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), leader_id uuid);

-- File storage, reduced to what the migration touches.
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

\i /w/supabase/migrations/20261106180000_protect_vault_credentials.sql
\i /w/supabase/migrations/20261204190000_public_2026_clips.sql
