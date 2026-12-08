-- Stub portal and site tables with made-up rows, for tests/public-2026-snapshot-db.mjs.
-- Only the columns the snapshot query reads. Loaded into a throwaway PostgreSQL container,
-- never into a real project. Every name, ID and time below is invented.

CREATE SCHEMA cv2_trim_private;

-- ---------------------------------------------------------------- portal tables (stubs)
CREATE TABLE public.cv2_cohorts (
  id uuid PRIMARY KEY, slug text NOT NULL, event_date date, review_window_days integer NOT NULL,
  review_close_at timestamptz, is_test boolean NOT NULL
);
CREATE TABLE public.cv2_participants (
  id uuid PRIMARY KEY, cohort_id uuid NOT NULL, clerk_user_id text, name text NOT NULL, role_title text,
  company text, status text NOT NULL, cincy_voices_leader_id uuid, portal_access_granted_at timestamptz,
  review_notified_at timestamptz, review_opened_at timestamptz, cv1_match_candidates jsonb NOT NULL DEFAULT '[]',
  cv1_match_confirmed_by text, cv1_match_confirmed_at timestamptz, person_match_method text
);
CREATE TABLE public.cv2_consents (
  id uuid PRIMARY KEY, participant_id uuid, subject_type text NOT NULL, document_key text NOT NULL,
  document_version text NOT NULL, grants jsonb NOT NULL, signed_name text NOT NULL, signed_at timestamptz NOT NULL
);
CREATE TABLE public.cv2_consent_revocations (
  id uuid PRIMARY KEY, participant_id uuid NOT NULL, scope text NOT NULL, received_at timestamptz NOT NULL,
  honor_by timestamptz NOT NULL, honored_at timestamptz, received_via text
);
CREATE TABLE public.cv2_deliverables (
  id uuid PRIMARY KEY, participant_id uuid NOT NULL, kind text NOT NULL, url text, label text,
  created_at timestamptz NOT NULL, delivered_at timestamptz, superseded_at timestamptz,
  external_exposure boolean NOT NULL DEFAULT false, retouched_url text, retouched_reviewed_at timestamptz
);
CREATE TABLE public.cv2_private_review_formats (
  format_id text NOT NULL, review_version text NOT NULL, participant_id uuid NOT NULL, cohort_id uuid NOT NULL,
  leader_id uuid NOT NULL, event_year integer NOT NULL, moment_id text NOT NULL, duration_ms integer NOT NULL,
  metadata jsonb NOT NULL, manifest_sha256 text NOT NULL, active boolean NOT NULL, created_at timestamptz NOT NULL,
  PRIMARY KEY (format_id, review_version)
);
CREATE TABLE public.cv2_private_review_feedback (
  format_id text NOT NULL, review_version text NOT NULL, revision integer NOT NULL, note text NOT NULL,
  in_ms integer, out_ms integer, saved_at timestamptz NOT NULL
);
CREATE TABLE public.cv2_private_review_format_memberships (
  format_id text NOT NULL, review_version text NOT NULL, participant_id uuid NOT NULL, source_id uuid NOT NULL,
  start_ms bigint NOT NULL, end_ms bigint NOT NULL, verified_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE TABLE public.cv2_private_review_source_bindings (
  source_id uuid NOT NULL, root_media_id uuid NOT NULL, root_offset_ms bigint NOT NULL,
  verified_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE TABLE public.cv2_private_review_operator_boundaries (
  alias_id uuid PRIMARY KEY, participant_id uuid NOT NULL, leader_id uuid NOT NULL, source_id uuid NOT NULL,
  root_media_id uuid NOT NULL, sensitive_start_ms bigint NOT NULL, sensitive_end_ms bigint NOT NULL,
  prior_drop_start_ms bigint NOT NULL, prior_drop_end_ms bigint NOT NULL, basis text NOT NULL,
  recorded_at timestamptz NOT NULL, revoked_at timestamptz
);
CREATE TABLE public.cincy_voices_rights_holds (
  id uuid PRIMARY KEY, item_id text NOT NULL, leader_id uuid NOT NULL, root_media_id uuid NOT NULL,
  start_ms integer NOT NULL, end_ms integer NOT NULL, reason text NOT NULL, sensitive boolean NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE TABLE public.cv2_business_holidays (holiday date PRIMARY KEY);
CREATE TABLE cv2_trim_private.jobs (
  id uuid PRIMARY KEY, format_id text NOT NULL, parent text NOT NULL, participant uuid NOT NULL,
  revision integer NOT NULL, state text NOT NULL, attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL, result_version text, last_error text, operation text NOT NULL
);

-- ---------------------------------------------------------------- site tables (stubs)
CREATE TABLE public.cincy_voices_leaders (
  id uuid PRIMARY KEY, name text NOT NULL, slug text, role text, company text, headshot_drive_folder_id text,
  bio_summary text, expertise_tags text[] DEFAULT '{}', hero_quote text, hero_segment_id uuid,
  micro_clip_url text, website_url text, linkedin_url text, created_at timestamptz DEFAULT now(),
  downloads_enabled boolean NOT NULL DEFAULT false, cohort text NOT NULL, visibility text NOT NULL,
  vault_token uuid DEFAULT gen_random_uuid()
);
CREATE TABLE public.cincy_voices_segments (id uuid PRIMARY KEY, leader_id uuid, visibility text);
CREATE TABLE public.cincy_voices_quotes (id uuid PRIMARY KEY, leader_id uuid);
CREATE TABLE public.cincy_voices_thread_items (id uuid PRIMARY KEY, leader_id uuid);
CREATE TABLE public.cincy_voices_topics (id uuid PRIMARY KEY, slug text, name text, sort_order integer);

-- ---------------------------------------------------------------- portal functions (stubs)
-- Not the portal's logic: just enough to show the query passes the right values in and
-- carries the answers out.
CREATE FUNCTION public.cv2_add_business_days(p_from timestamptz, p_days integer) RETURNS timestamptz
  LANGUAGE sql STABLE AS $$ SELECT p_from + make_interval(days => p_days + 2) $$;
-- The portal's access check locks the rows it reads (SELECT ... FOR SHARE), and its edit
-- status runs that check. A read-only transaction refuses the lock, so these two stubs lock
-- the same way: the snapshot must never call either of them.
CREATE FUNCTION public.cv2_private_review_owner_access(p_participant uuid, p_actor text) RETURNS boolean
  LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM 1 FROM public.cv2_participants p WHERE p.id = p_participant FOR SHARE;
    RETURN EXISTS (SELECT 1 FROM public.cv2_participants p
                    WHERE p.id = p_participant AND p.clerk_user_id = p_actor
                      AND p.portal_access_granted_at IS NOT NULL);
  END $$;
CREATE FUNCTION public.cv2_attendee_edit_status(p_participant uuid, p_actor text)
  RETURNS TABLE (format_id text, parent text, revision integer, state text, result_version text)
  LANGUAGE sql AS $$
    SELECT j.format_id, j.parent, j.revision, j.state, j.result_version
      FROM cv2_trim_private.jobs j
      JOIN public.cv2_participants p ON p.id = j.participant
     WHERE j.participant = p_participant AND p.clerk_user_id = p_actor
       AND public.cv2_private_review_owner_access(p_participant, p_actor)
  $$;
CREATE FUNCTION public.cv2_private_delivery_permission(p_participant uuid, p_cohort uuid) RETURNS boolean
  LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.cv2_private_review_restricted(p_participant_id uuid, p_leader_id uuid) RETURNS boolean
  LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.cv2_participant_granted(p_participant_id uuid, p_grant text) RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT (s.grants ->> p_grant)::boolean FROM public.cv2_consents s
                      WHERE s.participant_id = p_participant_id ORDER BY s.signed_at DESC LIMIT 1), false)
  $$;

-- ---------------------------------------------------------------- rows
INSERT INTO public.cv2_cohorts VALUES
  ('c0000000-0000-4000-8000-000000000001', 'cincy-voices-2026', '2026-09-30', 7, '2026-12-20T05:00:00Z', false),
  ('c0000000-0000-4000-8000-000000000002', 'cincy-voices-round-one', '2025-09-18', 7, NULL, false),
  ('c0000000-0000-4000-8000-000000000003', 'video-pipeline-internal-test', NULL, 7, NULL, true);
INSERT INTO public.cv2_business_holidays VALUES ('2026-12-25'), ('2027-01-01');

INSERT INTO public.cincy_voices_leaders (id, name, slug, role, company, hero_quote, cohort, visibility) VALUES
  ('aa000000-0000-4000-8000-000000000001', 'Sample Person One', 'sample-person-one', NULL, 'Sample Co', NULL, 'round_two', 'private'),
  ('aa000000-0000-4000-8000-000000000002', 'Sample Person Two', 'sample-person-two', NULL, NULL, NULL, 'round_two', 'private'),
  ('aa000000-0000-4000-8000-000000000009', 'Sample Returning Leader', 'sample-returning', 'Founder', 'Old Co', 'A line from 2025.', 'round_one', 'public');
INSERT INTO public.cincy_voices_segments VALUES
  ('5e000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000009', 'public'),
  ('5e000000-0000-4000-8000-000000000002', 'aa000000-0000-4000-8000-000000000009', 'private');
INSERT INTO public.cincy_voices_quotes VALUES ('9a000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000009');
INSERT INTO public.cincy_voices_thread_items VALUES ('7b000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000009');
INSERT INTO public.cincy_voices_topics VALUES
  ('70000000-0000-4000-8000-000000000001', 'sample-topic-a', 'Sample Topic A', 1),
  ('70000000-0000-4000-8000-000000000002', 'sample-topic-b', 'Sample Topic B', 2);

-- Person one: signed in, access on, release v1.5 after an older v1.3. Person two: no sign-in,
-- a takedown request. Person three: declined, no leader row. Person X: another cohort.
INSERT INTO public.cv2_participants
  (id, cohort_id, clerk_user_id, name, role_title, company, status, cincy_voices_leader_id,
   portal_access_granted_at, review_notified_at, review_opened_at, cv1_match_candidates) VALUES
  ('b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 'user_sample_one', 'Sample Person One',
   'Owner', 'Sample Co', 'consented', 'aa000000-0000-4000-8000-000000000001',
   '2026-11-20T15:00:00Z', '2026-11-18T15:00:00Z', '2026-11-21T09:30:00Z', '[{"id": "x"}]'),
  ('b0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', NULL, 'Sample Person Two',
   NULL, NULL, 'paid', 'aa000000-0000-4000-8000-000000000002', NULL, NULL, NULL, '[]'),
  ('b0000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000001', NULL, 'Sample Person Three',
   NULL, NULL, 'declined', NULL, NULL, NULL, NULL, '[]'),
  ('b0000000-0000-4000-8000-00000000000f', 'c0000000-0000-4000-8000-000000000002', 'user_sample_x', 'Sample Person X',
   NULL, NULL, 'consented', NULL, NULL, NULL, NULL, '[]');

INSERT INTO public.cv2_consents VALUES
  ('d0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'participant', 'participant_release', 'v1.3',
   '{"content_license": false, "name_likeness": true, "recording": true}', 'Sample Person One', '2026-09-01T12:00:00Z'),
  ('d0000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'participant', 'participant_release', 'v1.5',
   '{"content_license": true, "name_likeness": true, "recording": true}', 'Sample Person One', '2026-09-20T12:00:00Z');
INSERT INTO public.cv2_consent_revocations VALUES
  ('e0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002', 'all', '2026-11-25T12:00:00Z',
   '2026-12-05T12:00:00Z', NULL, 'email');

INSERT INTO public.cv2_deliverables (id, participant_id, kind, url, label, created_at, superseded_at, retouched_url, retouched_reviewed_at) VALUES
  ('f0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'headshot',
   'storage://cincy-voices-private/sample/one/headshot.jpg', 'Headshot', '2026-10-05T12:00:00Z', NULL,
   'storage://cincy-voices-private/sample/one/headshot-retouched.png', '2026-10-09T12:00:00Z'),
  ('f0000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'headshot',
   'storage://cincy-voices-private/sample/one/old.jpg', 'Old headshot', '2026-10-01T12:00:00Z', '2026-10-05T12:00:00Z', NULL, NULL),
  ('f0000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000001', 'clip', NULL, 'A clip', '2026-10-05T12:00:00Z', NULL, NULL, NULL);

-- Formats. Only the active 2026 landscape versions in the 2026 cohort are clips. The rest are
-- there to be left out, or to appear as siblings of the same moment.
INSERT INTO public.cv2_private_review_formats VALUES
  ('sample-solo-01-16x9', 'v2', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001',
   'aa000000-0000-4000-8000-000000000001', 2026, 'S-ONE-01', 61000,
   '{"aspect": "16x9", "kind": "solo", "title": "Sample solo title",
     "editorial_acceptance": "Private draft for participant review", "andrew_finishing": "separately held; not applied",
     "publication_approved": false, "parent_review_version": "v1",
     "mux": {"captioned": {"asset_id": "asset-sample-1", "playback_id": "signed-sample-1", "policy": "signed", "status": "ready", "review_version": "v2", "sha256": "aa"},
             "clean": {"asset_id": "asset-sample-1c"}},
     "assets": {"srt": {"key": "sample/one/review/solo-01.srt", "bytes": 512, "sha256": "bb", "mime_type": "application/x-subrip"}},
     "source_id": "50000000-0000-4000-8000-000000000001",
     "source_window": {"start_ms": 1000, "end_ms": 62000, "basis": "source export receipt", "source_label": "cam a", "evidence_sha256": "cc"}}',
   'manifest-solo-v2', true, '2026-11-22T10:00:00Z'),
  ('sample-solo-01-16x9', 'v1', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001',
   'aa000000-0000-4000-8000-000000000001', 2026, 'S-ONE-01', 64000,
   '{"aspect": "16x9", "kind": "solo", "title": "Sample solo title, first cut"}', 'manifest-solo-v1', false, '2026-11-10T10:00:00Z'),
  ('sample-solo-01-9x16', 'v1', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001',
   'aa000000-0000-4000-8000-000000000001', 2026, 'S-ONE-01', 61000,
   '{"aspect": "9x16", "kind": "solo", "title": "Sample solo title, tall"}', 'manifest-solo-tall', true, '2026-11-10T10:00:00Z'),
  ('sample-group-01-16x9', 'v1', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001',
   'aa000000-0000-4000-8000-000000000001', 2026, 'GS-3-SO-01', 45000,
   '{"aspect": "16x9", "kind": "group", "title": "Sample group title",
     "holds": ["Please check the caption wording", "Check the ending"], "source_window_ms": [5000, 50000]}',
   'manifest-group-v1', true, '2026-11-10T10:00:00Z'),
  ('sample-solo-02-16x9', 'v1', 'b0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001',
   'aa000000-0000-4000-8000-000000000002', 2026, 'S-TWO-01', 30000,
   '{"aspect": "16x9", "kind": "solo", "title": "Second person solo", "holds": "not a list"}',
   'manifest-two-v1', true, '2026-11-10T10:00:00Z'),
  ('sample-old-01-16x9', 'v1', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001',
   'aa000000-0000-4000-8000-000000000001', 2025, 'S-OLD-01', 30000,
   '{"aspect": "16x9", "kind": "solo", "title": "An earlier year"}', 'manifest-old', true, '2025-10-10T10:00:00Z'),
  ('sample-other-01-16x9', 'v1', 'b0000000-0000-4000-8000-00000000000f', 'c0000000-0000-4000-8000-000000000002',
   'aa000000-0000-4000-8000-000000000009', 2026, 'S-X-01', 30000,
   '{"aspect": "16x9", "kind": "solo", "title": "Another cohort"}', 'manifest-other', true, '2026-10-10T10:00:00Z');

INSERT INTO public.cv2_private_review_format_memberships VALUES
  ('sample-solo-01-16x9', 'v2', 'b0000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001',
   1000, 62000, '2026-11-22T11:00:00Z', NULL);
INSERT INTO public.cv2_private_review_feedback VALUES
  ('sample-solo-01-16x9', 'v2', 1, 'Looks good to me.', NULL, NULL, '2026-11-23T10:00:00Z'),
  ('sample-solo-01-9x16', 'v1', 1, 'Please trim the start | a note with a bar and "quotes".', 0, 1500, '2026-11-12T10:00:00Z'),
  ('sample-solo-01-16x9', 'v1', 1, 'A note on the old cut.', NULL, NULL, '2026-11-11T10:00:00Z');
INSERT INTO cv2_trim_private.jobs (id, format_id, parent, participant, revision, state, created_at, result_version, last_error, operation) VALUES
  ('1b000000-0000-4000-8000-000000000001', 'sample-solo-01-16x9', 'sample-solo-01', 'b0000000-0000-4000-8000-000000000001',
   1, 'ready', '2026-11-12T12:00:00Z', 'v2', NULL, 'remove'),
  ('1b000000-0000-4000-8000-000000000002', 'sample-solo-01-9x16', 'sample-solo-01', 'b0000000-0000-4000-8000-000000000001',
   1, 'clarify', '2026-11-24T12:00:00Z', NULL, 'needs detail', 'caption'),
  ('1b000000-0000-4000-8000-000000000003', 'sample-solo-02-16x9', 'sample-solo-02', 'b0000000-0000-4000-8000-000000000002',
   1, 'superseded', '2026-11-12T12:00:00Z', NULL, NULL, 'keep');

INSERT INTO public.cv2_private_review_source_bindings VALUES
  ('50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', 0, '2026-11-01T10:00:00Z', NULL);
INSERT INTO public.cv2_private_review_operator_boundaries VALUES
  ('0b000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'aa000000-0000-4000-8000-000000000001',
   '50000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', 90000, 95000, 88000, 96000,
   'operator_adopted_conservative_exclusion', '2026-11-02T10:00:00Z', NULL);
INSERT INTO public.cincy_voices_rights_holds VALUES
  ('4d000000-0000-4000-8000-000000000001', 'sample-item', 'aa000000-0000-4000-8000-000000000009',
   '60000000-0000-4000-8000-0000000000aa', 0, 4000, 'sample reason', true, '2025-10-01T10:00:00Z');
