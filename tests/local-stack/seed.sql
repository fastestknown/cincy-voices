-- Local test stack only. Never run this against a real project.
--
-- Made-up data for the disposable local stack. Every name, sentence and ID below is invented and
-- every person is obviously fake ("Sample Returning"). The only real values are the seven topic
-- rows, which are already public on the live site.
--
-- Loaded by tests/local-stack/up.sh, after baseline.sql and the two site migrations:
--   psql -v seed_2026=1 -f seed.sql   the full seed: the 2026 class is public
--   psql -v seed_2026=0 -f seed.sql   the same data with no 2026 content at all: no ledger rows,
--                                     no public clips, no headshot paths, and the two new
--                                     leaders are still private rows
-- Loaded with no -v, it means the full seed.
--
-- Fixed IDs. The first eight digits say what the row is; the last group counts.
--   1ead0000-0000-4000-8000-00000000000N  leaders: 1 sample-2025-only, 2 sample-returning,
--                                         3 sample-new-one, 4 sample-new-two, 5 sample-private
--   70b10000-...-00000000000N  topics, N = sort order       50c00000-...  sources
--   5e900000-...  segments        9007e000-...  quotes      7d010000-...  thread items
--   5ea70000-...  source participants (a seat on the panel)
--   9a470000-...-00000000000N  portal-side person of leader N (made up; no portal tables here)
--   c05e0000-...-00000000000N  consent of that person (made up)
--   1edc0000-...  ledger rows     c11b0000-...  public clips
--   4ead0000-...-00000000000N.jpg  headshot file of leader N   de110000-...  headshot deliverables
--
-- Video IDs. Every 2025 segment uses the documentation sample ID that comes from the README of
-- the installed @mux/mux-player-react package, except the withheld segment, which uses a fake ID
-- so checks can search for it. The public clips table requires unique video IDs, so only the
-- FIRST clip of sample-new-one uses the real sample ID. Every other 2026 clip uses a distinct
-- fake ID starting with localtest2026.
--
-- Marker words for page checks: WITHHELDMARKER is in the withheld segment and in the quote taken
-- from it. PRIVATEMARKER is in the private leader's clip transcript.
\set ON_ERROR_STOP on

\if :{?seed_2026}
\else
  \set seed_2026 1
\endif
\if :seed_2026
  \set new_leader_visibility public
\else
  \set new_leader_visibility private
\endif

BEGIN;

-- Only ever load into the empty tables of the disposable stack.
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.cincy_voices_leaders)
     OR EXISTS (SELECT 1 FROM public.cincy_voices_topics)
     OR EXISTS (SELECT 1 FROM public.cincy_voices_sources) THEN
    RAISE EXCEPTION 'seed.sql only loads into the empty tables of the disposable local stack';
  END IF;
END
$guard$;

-- ── Topics: the seven real rows, already public on the live site ─────────────
INSERT INTO public.cincy_voices_topics (id, slug, name, color, sort_order, description) VALUES
  ('70b10000-0000-4000-8000-000000000001', 'trust-relationships', 'Trust & Relationships', '#9b9b7a', 1,
   'Building trust and navigating complex relationships'),
  ('70b10000-0000-4000-8000-000000000002', 'origin-stories', 'Origin Stories', '#c67c4e', 2,
   'How fractional leaders got started and what shaped them'),
  ('70b10000-0000-4000-8000-000000000003', 'client-impact', 'Client Impact', '#d4a843', 3,
   'Real transformations and measurable outcomes for clients'),
  ('70b10000-0000-4000-8000-000000000004', 'culture-people', 'Culture & People', '#a8c5da', 4,
   'Building teams, hiring decisions, and company culture'),
  ('70b10000-0000-4000-8000-000000000005', 'fractional-model', 'The Fractional Model', '#d4a3a3', 5,
   'Why fractional leadership works and when it doesn''t'),
  ('70b10000-0000-4000-8000-000000000006', 'growth-change', 'Growth & Change', '#9b8ba8', 6,
   'Scaling businesses, pivoting, and managing transformation'),
  ('70b10000-0000-4000-8000-000000000007', 'collaboration', 'Collaboration', '#c9a874', 7,
   'Cross-functional work, partnership, and collective problem-solving');

-- ── One public 2025 source ───────────────────────────────────────────────────
INSERT INTO public.cincy_voices_sources
  (id, title, source_type, episode_number, theme, duration_seconds, recorded_date,
   processing_status, review_status, speaker_status, visibility, cohort)
VALUES
  ('50c00000-0000-4000-8000-000000000001', 'Sample round one panel (made up)', 'panel', 1, 'Sample theme',
   3600, DATE '2025-09-18', 'complete', 'approved', 'confirmed', 'public', 'round_one');

-- ── Leaders ──────────────────────────────────────────────────────────────────
-- The two new leaders are public in the full seed and private rows without the 2026 content.
-- hero_segment_id and headshot_path are set further down, once the rows they point at exist.
INSERT INTO public.cincy_voices_leaders
  (id, name, role, company, slug, bio_summary, expertise_tags, hero_quote, website_url, linkedin_url,
   visibility, cohort)
VALUES
  ('1ead0000-0000-4000-8000-000000000001', 'Sample Only-2025', 'Fractional Sample Officer', 'Example Co One',
   'sample-2025-only',
   'Made-up leader for local testing. Appears only in the 2025 class. This person does not exist.',
   ARRAY['sample', 'testing'],
   'A made-up lead quote for the leader who appears only in 2025.',
   'https://example.com/sample-2025-only', 'https://example.com/in/sample-2025-only',
   'public', 'round_one'),
  ('1ead0000-0000-4000-8000-000000000002', 'Sample Returning', 'Fractional Returning Lead', 'Example Co Two',
   'sample-returning',
   'Made-up leader for local testing. Appears in the 2025 class and again in 2026. This person does not exist.',
   ARRAY['sample', 'testing'],
   'A made-up lead quote for the leader who returned in 2026.',
   'https://example.com/sample-returning', 'https://example.com/in/sample-returning',
   'public', 'round_one'),
  ('1ead0000-0000-4000-8000-000000000003', 'Sample New-One', 'Fractional New Officer', 'Example Co Three',
   'sample-new-one',
   'Made-up leader for local testing. New in 2026, with a headshot and three solo clips. This person does not exist.',
   ARRAY['sample', 'testing'],
   'A made-up lead quote for the first new leader of 2026.',
   'https://example.com/sample-new-one', 'https://example.com/in/sample-new-one',
   :'new_leader_visibility', 'round_two'),
  ('1ead0000-0000-4000-8000-000000000004', 'Sample New-Two', 'Fractional Group Advisor', 'Example Co Four',
   'sample-new-two',
   'Made-up leader for local testing. New in 2026, with a headshot and one group clip. This person does not exist.',
   ARRAY['sample', 'testing'],
   'A made-up lead quote for the second new leader of 2026.',
   'https://example.com/sample-new-two', 'https://example.com/in/sample-new-two',
   :'new_leader_visibility', 'round_two'),
  ('1ead0000-0000-4000-8000-000000000005', 'Sample Private', 'Fractional Private Partner', 'Example Co Five',
   'sample-private',
   'Made-up leader for local testing. Always private. Nothing about this leader may reach the public site.',
   ARRAY['sample', 'testing'],
   'A made-up lead quote that must never be public.',
   'https://example.com/sample-private', 'https://example.com/in/sample-private',
   'private', 'round_two');

-- The two 2025 leaders were on the same panel, so each is the other's "related leader".
INSERT INTO public.cincy_voices_source_participants (id, source_id, leader_id, role) VALUES
  ('5ea70000-0000-4000-8000-000000000001', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000001', 'panelist'),
  ('5ea70000-0000-4000-8000-000000000002', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000002', 'panelist');

-- ── 2025 segments ────────────────────────────────────────────────────────────
-- 001-003: ordinary public clips of sample-2025-only. 004: the withheld clip (highest score on
-- purpose, so code that forgets to hide it picks it first). 005-006: sample-returning.
-- All are approved, public, quality 5 or more, and have a topic. 001 and 005 carry trims.
INSERT INTO public.cincy_voices_segments
  (id, source_id, leader_id, speaker_label, start_time_ms, end_time_ms, text, topic, sentiment,
   quote_worthy, clip_candidate, clip_type, clip_quality_score, review_status, reviewed_by, reviewed_at,
   mux_playback_id, topic_thread_id, trim_start_ms, trim_end_ms, visibility, cohort,
   usage_rights, rights_set_by, rights_set_at, rights_basis, gemini_verdict)
VALUES
  ('5e900000-0000-4000-8000-000000000001', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000001',
   'Speaker A', 60000, 105000,
   'This is made-up text for a local test clip. A fictional leader explains how a fictional team learned to trust one another. Nobody real said this.',
   'Trust & Relationships', 'reflective', true, true, 'story', 8, 'approved', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00',
   'DS00Spx1CV902MCtPj5WknGlR102V5HFkDe', '70b10000-0000-4000-8000-000000000001', 1500, 42000, 'public', 'round_one',
   'external_ok', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00', 'made-up round one release', 'pass'),
  ('5e900000-0000-4000-8000-000000000002', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000001',
   'Speaker A', 120000, 170000,
   'More made-up text. A fictional leader describes how they got started as a fictional fractional executive. This is not a real story.',
   'Origin Stories', 'positive', false, true, 'origin', 7, 'approved', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00',
   'DS00Spx1CV902MCtPj5WknGlR102V5HFkDe', '70b10000-0000-4000-8000-000000000002', NULL, NULL, 'public', 'round_one',
   'external_ok', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00', 'made-up round one release', 'pass'),
  ('5e900000-0000-4000-8000-000000000003', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000001',
   'Speaker A', 200000, 235000,
   'Made-up text about a fictional client result. The numbers and the company are invented for local testing.',
   'Client Impact', 'passionate', false, true, 'client_impact', 6, 'approved', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00',
   'DS00Spx1CV902MCtPj5WknGlR102V5HFkDe', '70b10000-0000-4000-8000-000000000003', NULL, NULL, 'public', 'round_one',
   'external_ok', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00', 'made-up round one release', 'pass'),
  ('5e900000-0000-4000-8000-000000000004', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000001',
   'Speaker A', 300000, 340000,
   'WITHHELDMARKER. This made-up segment is withheld. The public site must not show it, its words or its video.',
   'Trust & Relationships', 'neutral', true, true, 'advice', 9, 'approved', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00',
   'localtestWITHHELD0000000000000001', '70b10000-0000-4000-8000-000000000001', NULL, NULL, 'public', 'round_one',
   'withheld', 'Sample Reviewer', TIMESTAMPTZ '2026-11-01 12:00:00+00', 'made-up withdrawal for local testing', 'pass'),
  ('5e900000-0000-4000-8000-000000000005', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000002',
   'Speaker B', 400000, 450000,
   'Made-up text from the returning sample leader. They describe a fictional lesson about learning in public. No real person said this.',
   'Trust & Relationships', 'positive', true, true, 'insight', 8, 'approved', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00',
   'DS00Spx1CV902MCtPj5WknGlR102V5HFkDe', '70b10000-0000-4000-8000-000000000001', 800, 46000, 'public', 'round_one',
   'external_ok', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00', 'made-up round one release', 'pass'),
  ('5e900000-0000-4000-8000-000000000006', '50c00000-0000-4000-8000-000000000001', '1ead0000-0000-4000-8000-000000000002',
   'Speaker B', 500000, 530000,
   'Made-up text about a fictional origin. The returning sample leader tells an invented story about a first client.',
   'Origin Stories', 'humorous', false, true, 'philosophy', 6, 'approved', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00',
   'DS00Spx1CV902MCtPj5WknGlR102V5HFkDe', '70b10000-0000-4000-8000-000000000002', NULL, NULL, 'public', 'round_one',
   'external_ok', 'Sample Reviewer', TIMESTAMPTZ '2025-10-01 12:00:00+00', 'made-up round one release', 'pass');

-- ── Quotes ───────────────────────────────────────────────────────────────────
-- 001 is taken from the withheld segment. 002 from an ordinary segment. 003 has no segment and
-- no source, so it is readable through the leader branch of the quotes policy. 004 belongs to
-- sample-returning.
INSERT INTO public.cincy_voices_quotes
  (id, segment_id, source_id, leader_id, quote_text, context, topic, suggested_uses, tone,
   review_status, reviewed_at, created_at)
VALUES
  ('9007e000-0000-4000-8000-000000000001', '5e900000-0000-4000-8000-000000000004', '50c00000-0000-4000-8000-000000000001',
   '1ead0000-0000-4000-8000-000000000001',
   'WITHHELDMARKER: a made-up line taken from the withheld segment. It must never reach a public page.',
   'Taken from the withheld segment', 'Trust & Relationships', ARRAY['linkedin'], 'neutral',
   'approved', TIMESTAMPTZ '2025-10-01 12:00:00+00', TIMESTAMPTZ '2025-10-02 10:00:01+00'),
  ('9007e000-0000-4000-8000-000000000002', '5e900000-0000-4000-8000-000000000001', '50c00000-0000-4000-8000-000000000001',
   '1ead0000-0000-4000-8000-000000000001',
   'A made-up line about trust, taken from an ordinary 2025 sample segment.',
   'Taken from an ordinary segment', 'Trust & Relationships', ARRAY['linkedin'], 'reflective',
   'approved', TIMESTAMPTZ '2025-10-01 12:00:00+00', TIMESTAMPTZ '2025-10-02 10:00:02+00'),
  ('9007e000-0000-4000-8000-000000000003', NULL, NULL,
   '1ead0000-0000-4000-8000-000000000001',
   'A made-up standalone line with no video behind it, used for the quote ticker.',
   'No segment', 'Origin Stories', ARRAY['newsletter'], 'positive',
   'approved', TIMESTAMPTZ '2025-10-01 12:00:00+00', TIMESTAMPTZ '2025-10-02 10:00:03+00'),
  ('9007e000-0000-4000-8000-000000000004', '5e900000-0000-4000-8000-000000000005', '50c00000-0000-4000-8000-000000000001',
   '1ead0000-0000-4000-8000-000000000002',
   'A made-up line from the returning sample leader about learning in public.',
   'Taken from an ordinary segment', 'Trust & Relationships', ARRAY['linkedin'], 'positive',
   'approved', TIMESTAMPTZ '2025-10-01 12:00:00+00', TIMESTAMPTZ '2025-10-02 10:00:04+00');

-- Hero clips (the segments exist now).
UPDATE public.cincy_voices_leaders SET hero_segment_id = '5e900000-0000-4000-8000-000000000001'
 WHERE id = '1ead0000-0000-4000-8000-000000000001';
UPDATE public.cincy_voices_leaders SET hero_segment_id = '5e900000-0000-4000-8000-000000000005'
 WHERE id = '1ead0000-0000-4000-8000-000000000002';

-- ── Thread items ─────────────────────────────────────────────────────────────
-- Three topics. 004 points at the withheld segment and 005 at the quote taken from it: they are
-- here so later code can prove it hides them.
INSERT INTO public.cincy_voices_thread_items (id, topic_id, segment_id, quote_id, content_type, sort_order, leader_id) VALUES
  ('7d010000-0000-4000-8000-000000000001', '70b10000-0000-4000-8000-000000000001', '5e900000-0000-4000-8000-000000000001', NULL,
   'video_clip', 1, '1ead0000-0000-4000-8000-000000000001'),
  ('7d010000-0000-4000-8000-000000000002', '70b10000-0000-4000-8000-000000000001', '5e900000-0000-4000-8000-000000000005', NULL,
   'video_clip', 2, '1ead0000-0000-4000-8000-000000000002'),
  ('7d010000-0000-4000-8000-000000000003', '70b10000-0000-4000-8000-000000000001', NULL, '9007e000-0000-4000-8000-000000000002',
   'quote', 3, '1ead0000-0000-4000-8000-000000000001'),
  ('7d010000-0000-4000-8000-000000000004', '70b10000-0000-4000-8000-000000000001', '5e900000-0000-4000-8000-000000000004', NULL,
   'video_clip', 4, '1ead0000-0000-4000-8000-000000000001'),
  ('7d010000-0000-4000-8000-000000000005', '70b10000-0000-4000-8000-000000000001', NULL, '9007e000-0000-4000-8000-000000000001',
   'quote', 5, '1ead0000-0000-4000-8000-000000000001'),
  ('7d010000-0000-4000-8000-000000000006', '70b10000-0000-4000-8000-000000000002', '5e900000-0000-4000-8000-000000000002', NULL,
   'video_clip', 1, '1ead0000-0000-4000-8000-000000000001'),
  ('7d010000-0000-4000-8000-000000000007', '70b10000-0000-4000-8000-000000000002', '5e900000-0000-4000-8000-000000000006', NULL,
   'video_clip', 2, '1ead0000-0000-4000-8000-000000000002'),
  ('7d010000-0000-4000-8000-000000000008', '70b10000-0000-4000-8000-000000000002', NULL, '9007e000-0000-4000-8000-000000000003',
   'quote', 3, '1ead0000-0000-4000-8000-000000000001'),
  ('7d010000-0000-4000-8000-000000000009', '70b10000-0000-4000-8000-000000000002', NULL, '9007e000-0000-4000-8000-000000000004',
   'quote', 4, '1ead0000-0000-4000-8000-000000000002'),
  ('7d010000-0000-4000-8000-000000000010', '70b10000-0000-4000-8000-000000000003', '5e900000-0000-4000-8000-000000000003', NULL,
   'video_clip', 1, '1ead0000-0000-4000-8000-000000000001');

-- ── 2026 content (full seed only) ────────────────────────────────────────────
-- The publish order the migration enforces: a ledger row first, then the public clip row with
-- the same clip ID, leader ID and video ID. Both inserts read the same seed_clips line, so the
-- two rows cannot drift apart. Each ledger row carries the fingerprint of the clip it covers,
-- worked out by the migration's own function, and the clip guard checks the public row against
-- it. Notice, window and approval dates are fixed and lie in the past. The publication time is
-- the database clock at load: the ledger guard sets it and takes no value from the caller.
\if :seed_2026

CREATE TEMP TABLE seed_clips (
  n             integer PRIMARY KEY,
  ledger_id     uuid    NOT NULL,
  clip_id       uuid    NOT NULL,
  leader_id     uuid    NOT NULL,
  participant   uuid    NOT NULL,
  consent_id    uuid    NOT NULL,
  on_camera     uuid[]  NOT NULL,
  kind          text    NOT NULL,
  playback_id   text    NOT NULL,
  title         text    NOT NULL,
  transcript    text    NOT NULL,
  duration_ms   integer NOT NULL,
  topic_slug    text    NOT NULL,
  display_order integer NOT NULL
) ON COMMIT DROP;

INSERT INTO seed_clips VALUES
  -- sample-returning: two solo clips
  (1, '1edc0000-0000-4000-8000-000000000001', 'c11b0000-0000-4000-8000-000000000001',
   '1ead0000-0000-4000-8000-000000000002', '9a470000-0000-4000-8000-000000000002', 'c05e0000-0000-4000-8000-000000000002',
   ARRAY['9a470000-0000-4000-8000-000000000002']::uuid[], 'solo', 'localtest2026RETURNING0000000001',
   'Sample clip: what changed since the first class',
   'This is a made-up transcript for a local test clip. The returning sample leader describes what changed since the first class. Nothing here was said by a real person.',
   41000, 'trust-relationships', 1),
  (2, '1edc0000-0000-4000-8000-000000000002', 'c11b0000-0000-4000-8000-000000000002',
   '1ead0000-0000-4000-8000-000000000002', '9a470000-0000-4000-8000-000000000002', 'c05e0000-0000-4000-8000-000000000002',
   ARRAY['9a470000-0000-4000-8000-000000000002']::uuid[], 'solo', 'localtest2026RETURNING0000000002',
   'Sample clip: a lesson from the second year',
   'Another made-up transcript. The returning sample leader shares a fictional lesson from a second year of the program. It exists only to give the page some words to show.',
   38500, 'growth-change', 2),
  -- sample-new-one: three solo clips. Only the first uses the real sample video ID.
  (3, '1edc0000-0000-4000-8000-000000000003', 'c11b0000-0000-4000-8000-000000000003',
   '1ead0000-0000-4000-8000-000000000003', '9a470000-0000-4000-8000-000000000003', 'c05e0000-0000-4000-8000-000000000003',
   ARRAY['9a470000-0000-4000-8000-000000000003']::uuid[], 'solo', 'DS00Spx1CV902MCtPj5WknGlR102V5HFkDe',
   'Sample clip: the first week on the job',
   'A made-up transcript for the first new sample leader. They describe a fictional first week at a fictional company. No real person is behind these words.',
   52000, 'origin-stories', 1),
  (4, '1edc0000-0000-4000-8000-000000000004', 'c11b0000-0000-4000-8000-000000000004',
   '1ead0000-0000-4000-8000-000000000003', '9a470000-0000-4000-8000-000000000003', 'c05e0000-0000-4000-8000-000000000003',
   ARRAY['9a470000-0000-4000-8000-000000000003']::uuid[], 'solo', 'localtest2026NEWONE00000000000002',
   'Sample clip: hiring a team of three',
   'Made-up words about hiring. The first new sample leader explains a fictional decision to hire three people at once. The company and the people are invented.',
   47000, 'culture-people', 2),
  (5, '1edc0000-0000-4000-8000-000000000005', 'c11b0000-0000-4000-8000-000000000005',
   '1ead0000-0000-4000-8000-000000000003', '9a470000-0000-4000-8000-000000000003', 'c05e0000-0000-4000-8000-000000000003',
   ARRAY['9a470000-0000-4000-8000-000000000003']::uuid[], 'solo', 'localtest2026NEWONE00000000000003',
   'Sample clip: saying no to a big client',
   'A made-up transcript about turning down work. The first new sample leader describes a fictional client and a fictional reason. Everything here is invented for local testing.',
   36000, 'client-impact', 3),
  -- sample-new-two: one group clip with two people on camera (its own person and sample-new-one's)
  (6, '1edc0000-0000-4000-8000-000000000006', 'c11b0000-0000-4000-8000-000000000006',
   '1ead0000-0000-4000-8000-000000000004', '9a470000-0000-4000-8000-000000000004', 'c05e0000-0000-4000-8000-000000000004',
   ARRAY['9a470000-0000-4000-8000-000000000004', '9a470000-0000-4000-8000-000000000003']::uuid[], 'group', 'localtest2026NEWTWO00000000000001',
   'Sample group clip: two leaders compare notes',
   'Made-up words for a group clip. Two sample leaders compare fictional notes on working together. Both people are invented for local testing.',
   64000, 'collaboration', 1),
  -- sample-private: a clip that exists but must never be readable with the public key
  (7, '1edc0000-0000-4000-8000-000000000007', 'c11b0000-0000-4000-8000-000000000007',
   '1ead0000-0000-4000-8000-000000000005', '9a470000-0000-4000-8000-000000000005', 'c05e0000-0000-4000-8000-000000000005',
   ARRAY['9a470000-0000-4000-8000-000000000005']::uuid[], 'solo', 'localtest2026PRIVATE00000000000001',
   'Sample private clip: not for the public site',
   'PRIVATEMARKER. This made-up transcript belongs to a private sample leader. The public key must never be able to read it.',
   30000, 'fractional-model', 1);

-- 1. Ledger rows for the clips.
INSERT INTO public.cincy_voices_publication_ledger
  (id, item_kind, leader_id, participant_id, on_camera_participant_ids, format_id, review_version,
   mux_asset_id, mux_playback_id, public_clip_id, content_sha256, permission_basis, consent_id,
   delivery_notice_at, delivery_message_ref, window_closed_at, evidence,
   packet_id, approved_by, approved_at, published_by)
SELECT c.ledger_id, 'clip', c.leader_id, c.participant, c.on_camera, 'localtest-format-' || c.n, 'v1',
       'localtest-asset-' || c.n, c.playback_id, c.clip_id,
       public.cincy_voices_public_clip_fingerprint(
         'localtest-format-' || c.n, 'v1', 2026, c.kind, c.title, c.transcript, c.duration_ms, t.id),
       'participant_release', c.consent_id,
       TIMESTAMPTZ '2026-10-19 14:00:00+00', 'localtest-message-' || c.n, TIMESTAMPTZ '2026-11-02 14:00:00+00',
       '{"synthetic": true, "seed": "tests/local-stack/seed.sql"}'::jsonb,
       'localtest-packet-2026-01', 'Sample Approver', TIMESTAMPTZ '2026-11-09 16:00:00+00',
       'local stack seed'
  FROM seed_clips c
  JOIN public.cincy_voices_topics t ON t.slug = c.topic_slug
 ORDER BY c.n;

-- 2. Ledger rows for the two headshots. Each leader gets the file named after its own number.
--    The fingerprint is the SHA-256 of the placeholder picture up.sh uploads under both names.
INSERT INTO public.cincy_voices_publication_ledger
  (id, item_kind, leader_id, participant_id, on_camera_participant_ids, headshot_path, source_deliverable_id,
   content_sha256, permission_basis, consent_id, delivery_notice_at, delivery_message_ref, window_closed_at,
   evidence, packet_id, approved_by, approved_at, published_by)
SELECT h.ledger_id, 'headshot', h.leader_id, h.participant, ARRAY[h.participant], h.headshot_path, h.deliverable_id,
       '7aa0ad4262faa7128fc618981f4c7cb7d9880cfe5bed2fdf27eb30e30e44ca55',
       'participant_release', h.consent_id,
       TIMESTAMPTZ '2026-10-19 14:00:00+00', 'localtest-message-headshot-' || h.leader_n, TIMESTAMPTZ '2026-11-02 14:00:00+00',
       '{"synthetic": true, "seed": "tests/local-stack/seed.sql"}'::jsonb,
       'localtest-packet-2026-01', 'Sample Approver', TIMESTAMPTZ '2026-11-09 16:00:00+00',
       'local stack seed'
  FROM (VALUES
    (3, '1edc0000-0000-4000-8000-000000000011'::uuid, '1ead0000-0000-4000-8000-000000000003'::uuid,
     '9a470000-0000-4000-8000-000000000003'::uuid, 'c05e0000-0000-4000-8000-000000000003'::uuid,
     '4ead0000-0000-4000-8000-000000000003.jpg', 'de110000-0000-4000-8000-000000000003'::uuid),
    (4, '1edc0000-0000-4000-8000-000000000012'::uuid, '1ead0000-0000-4000-8000-000000000004'::uuid,
     '9a470000-0000-4000-8000-000000000004'::uuid, 'c05e0000-0000-4000-8000-000000000004'::uuid,
     '4ead0000-0000-4000-8000-000000000004.jpg', 'de110000-0000-4000-8000-000000000004'::uuid)
  ) AS h(leader_n, ledger_id, leader_id, participant, consent_id, headshot_path, deliverable_id);

-- 3. The public clip rows. The guard trigger checks each one against its ledger row.
INSERT INTO public.cincy_voices_public_clips
  (id, ledger_id, leader_id, event_year, kind, title, transcript, duration_ms, mux_playback_id,
   topic_id, display_order, published_at)
SELECT c.clip_id, c.ledger_id, c.leader_id, 2026, c.kind, c.title, c.transcript, c.duration_ms, c.playback_id,
       t.id, c.display_order, TIMESTAMPTZ '2026-11-10 15:00:00+00'
  FROM seed_clips c
  JOIN public.cincy_voices_topics t ON t.slug = c.topic_slug
 ORDER BY c.n;

-- 4. The headshot paths, taken from the ledger rows that cover them.
UPDATE public.cincy_voices_leaders l
   SET headshot_path = g.headshot_path
  FROM public.cincy_voices_publication_ledger g
 WHERE g.item_kind = 'headshot' AND g.takedown_at IS NULL AND g.leader_id = l.id;

\endif

-- ── Self-check: refuse to commit a seed that is not the one described above ──
DO $check$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.cincy_voices_topics;              IF n <> 7  THEN RAISE EXCEPTION 'seed.sql expected 7 topics, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_sources;             IF n <> 1  THEN RAISE EXCEPTION 'seed.sql expected 1 source, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_leaders;             IF n <> 5  THEN RAISE EXCEPTION 'seed.sql expected 5 leaders, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_source_participants; IF n <> 2  THEN RAISE EXCEPTION 'seed.sql expected 2 source participants, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_segments;            IF n <> 6  THEN RAISE EXCEPTION 'seed.sql expected 6 segments, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_quotes;              IF n <> 4  THEN RAISE EXCEPTION 'seed.sql expected 4 quotes, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_thread_items;        IF n <> 10 THEN RAISE EXCEPTION 'seed.sql expected 10 thread items, got %', n; END IF;
END
$check$;

\if :seed_2026
DO $check$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.cincy_voices_leaders WHERE visibility = 'public';
  IF n <> 4 THEN RAISE EXCEPTION 'seed.sql expected 4 public leaders in the full seed, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_publication_ledger;
  IF n <> 9 THEN RAISE EXCEPTION 'seed.sql expected 9 ledger rows in the full seed, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_public_clips;
  IF n <> 7 THEN RAISE EXCEPTION 'seed.sql expected 7 public clips in the full seed, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_leaders WHERE headshot_path IS NOT NULL;
  IF n <> 2 THEN RAISE EXCEPTION 'seed.sql expected 2 headshot paths in the full seed, got %', n; END IF;
END
$check$;
\else
DO $check$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.cincy_voices_leaders WHERE visibility = 'public';
  IF n <> 2 THEN RAISE EXCEPTION 'seed.sql expected 2 public leaders without the 2026 content, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_publication_ledger;
  IF n <> 0 THEN RAISE EXCEPTION 'seed.sql expected an empty ledger without the 2026 content, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_public_clips;
  IF n <> 0 THEN RAISE EXCEPTION 'seed.sql expected no public clips without the 2026 content, got %', n; END IF;
  SELECT count(*) INTO n FROM public.cincy_voices_leaders WHERE headshot_path IS NOT NULL;
  IF n <> 0 THEN RAISE EXCEPTION 'seed.sql expected no headshot paths without the 2026 content, got %', n; END IF;
END
$check$;
\endif

COMMIT;
