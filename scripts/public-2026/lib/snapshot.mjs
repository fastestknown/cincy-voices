// The snapshot: one read-only query that captures everything the eligibility rules need,
// and the checks a saved result must pass before any other tool will use it.
//
// How a snapshot is taken (the scripts hold no database connection):
//   1. `snapshot-sql` writes the query to the batch folder.
//   2. The query is run through the Supabase connector in the session. It is padded so the
//      result is always too large to show inline; the session saves it to a file instead, so
//      person-level rows never pass through the conversation.
//   3. `snapshot-save` reads that file and refuses it unless every check below holds.
//
// What makes the result trustworthy:
//   - The first statement switches the transaction to read-only, so the database itself
//     refuses any write, even one hidden inside a portal function.
//   - It calls no portal function that locks rows, since a read-only transaction refuses the
//     lock too. The portal's access check (`cv2_private_review_owner_access`) locks the rows it
//     reads, and its edit status (`cv2_attendee_edit_status`) runs that check, so both are left
//     out: the rules have not used portal access since decision 35, and every edit request is
//     read straight from the jobs table (`edit_jobs`), which holds all the rows the edit status
//     would have shown.
//   - The database hashes the document it returns. A copy that differs by one byte is refused.
//   - The database hashes the query text it actually ran. A query that differs from the
//     generated one by one byte is refused, so a mistyped ID or notice time cannot slip in.
//     The one thing left out of that hash is comment lines added after the final semicolon:
//     the Supabase connector appends its own (source, user and date) to every query it runs.
//     Anything else after the query, even an empty statement, still changes the hash.
//
// Pure: no file, network or environment access here. `cli.mjs` does the reading and writing.
import { createHash } from 'node:crypto';
import { isTimestamp, isUuid } from './inputs.mjs';
import { PUBLIC_LEADER_COLUMNS } from '../../../lib/public-leader-columns.ts';

// 2: the portal access answer and the portal's edit status are no longer captured.
export const SNAPSHOT_SCHEMA_VERSION = 2;
export const SNAPSHOT_KIND = 'cv-public-2026-snapshot';
export const EVENT_YEAR = 2026;
export const COHORT_SLUG = 'cincy-voices-2026';
export const WINDOW_BUSINESS_DAYS = 5;
export const LANDSCAPE = '16x9';

// 7,000 MD5 digests: 224,000 characters that no tokenizer can squeeze, so the result is
// always saved to a file by the session instead of being shown.
const PADDING_ROWS = 7000;

const HEADSHOT_PATH = 'headshot_path';
const LEADER_COLUMNS = PUBLIC_LEADER_COLUMNS.split(',');
const LEDGER_COLUMNS = [
  'id', 'item_kind', 'is_drill', 'leader_id', 'participant_id', 'on_camera_participant_ids',
  'format_id', 'review_version', 'source_deliverable_id', 'mux_asset_id', 'mux_playback_id',
  'public_clip_id', 'public_quote_id', 'headshot_path', 'content_sha256', 'permission_basis', 'evidence', 'packet_id',
  'approved_by', 'approved_at', 'go_live_id', 'staged_item_id', 'published_at', 'published_by', 'takedown_at', 'takedown_reason', 'takedown_by',
];
const PUBLIC_CLIP_TABLE_COLUMNS = [
  'id', 'ledger_id', 'leader_id', 'event_year', 'kind', 'title', 'transcript', 'duration_ms',
  'mux_playback_id', 'topic_id', 'display_order', 'published_at',
];
const PUBLIC_QUOTE_TABLE_COLUMNS = ['id', 'ledger_id', 'leader_id', 'event_year', 'quote_text', 'display_order', 'published_at'];
// A staged item as the snapshot carries it. The transcript itself stays in the database: the
// snapshot holds its hash and length, as for a public clip. A quote's words are carried whole:
// the tools compare them with what is proposed, live or taken down.
const STAGED_COLUMNS = [
  'id', 'item_kind', 'is_drill', 'leader_id', 'participant_id', 'on_camera_participant_ids',
  'staging_run_id', 'format_id', 'review_version', 'mux_asset_id', 'mux_playback_id',
  'public_clip_id', 'event_year', 'kind', 'title', 'duration_ms', 'topic_id', 'display_order',
  'quote_text', 'public_quote_id', 'headshot_path', 'source_deliverable_id', 'leader_values', 'content_sha256', 'evidence',
  'staged_by', 'staged_at', 'status', 'status_at', 'withdrawn_reason', 'withdrawn_by',
];
// The owner's words stay in the database too.
const GO_LIVE_COLUMNS = ['id', 'is_drill', 'approved_by', 'approved_at', 'items', 'recorded_by', 'recorded_at'];

// Everything the query reads. The preflight names whatever is missing, all at once.
const PORTAL_TABLES = {
  'public.cv2_cohorts': ['id', 'slug', 'event_date', 'review_window_days', 'review_close_at', 'is_test'],
  'public.cv2_participants': [
    'id', 'cohort_id', 'clerk_user_id', 'name', 'role_title', 'company', 'status',
    'cincy_voices_leader_id', 'portal_access_granted_at', 'review_notified_at', 'review_opened_at',
    'cv1_match_candidates', 'cv1_match_confirmed_by', 'cv1_match_confirmed_at', 'person_match_method',
  ],
  'public.cv2_consents': [
    'id', 'participant_id', 'subject_type', 'document_key', 'document_version', 'grants',
    'signed_name', 'signed_at',
  ],
  'public.cv2_consent_revocations': [
    'id', 'participant_id', 'scope', 'received_at', 'honor_by', 'honored_at', 'received_via',
  ],
  'public.cv2_deliverables': [
    'id', 'participant_id', 'kind', 'url', 'label', 'created_at', 'delivered_at', 'superseded_at',
    'external_exposure', 'retouched_url', 'retouched_reviewed_at',
  ],
  'public.cv2_private_review_formats': [
    'format_id', 'review_version', 'participant_id', 'cohort_id', 'leader_id', 'event_year',
    'moment_id', 'duration_ms', 'metadata', 'manifest_sha256', 'active', 'created_at',
  ],
  'public.cv2_private_review_feedback': [
    'format_id', 'review_version', 'revision', 'note', 'in_ms', 'out_ms', 'saved_at',
  ],
  'public.cv2_private_review_format_memberships': [
    'format_id', 'review_version', 'participant_id', 'source_id', 'start_ms', 'end_ms',
    'verified_at', 'revoked_at',
  ],
  'public.cv2_private_review_source_bindings': [
    'source_id', 'root_media_id', 'root_offset_ms', 'verified_at', 'revoked_at',
  ],
  'public.cv2_private_review_operator_boundaries': [
    'alias_id', 'participant_id', 'leader_id', 'source_id', 'root_media_id', 'sensitive_start_ms',
    'sensitive_end_ms', 'prior_drop_start_ms', 'prior_drop_end_ms', 'basis', 'recorded_at', 'revoked_at',
  ],
  'public.cincy_voices_rights_holds': [
    'id', 'item_id', 'leader_id', 'root_media_id', 'start_ms', 'end_ms', 'reason', 'sensitive', 'created_at',
  ],
  'public.cv2_business_holidays': ['holiday'],
  'cv2_trim_private.jobs': [
    'id', 'format_id', 'parent', 'participant', 'revision', 'state', 'attempts', 'created_at',
    'result_version', 'last_error', 'operation',
  ],
};
const SITE_TABLES = {
  'public.cincy_voices_leaders': [...LEADER_COLUMNS.filter((c) => c !== HEADSHOT_PATH), 'visibility'],
  'public.cincy_voices_segments': ['id', 'leader_id', 'visibility'],
  'public.cincy_voices_quotes': ['id', 'leader_id'],
  'public.cincy_voices_thread_items': ['id', 'leader_id'],
  'public.cincy_voices_topics': ['id', 'slug', 'name', 'sort_order'],
};
// These exist only once the public-2026 migration is applied.
const PUBLIC_2026_TABLES = {
  'public.cincy_voices_leaders': [HEADSHOT_PATH],
  'public.cincy_voices_public_clips': PUBLIC_CLIP_TABLE_COLUMNS,
  'public.cincy_voices_public_quotes': PUBLIC_QUOTE_TABLE_COLUMNS,
  'public.cincy_voices_publication_ledger': LEDGER_COLUMNS,
  'public.cincy_voices_staged_items': [...STAGED_COLUMNS, 'transcript'],
  'public.cincy_voices_go_lives': GO_LIVE_COLUMNS,
};
const PORTAL_FUNCTIONS = [
  'public.cv2_add_business_days(timestamp with time zone,integer)',
  'public.cv2_private_delivery_permission(uuid,uuid)',
  'public.cv2_private_review_restricted(uuid,uuid)',
  'public.cv2_participant_granted(uuid,text)',
];
const PUBLIC_2026_FUNCTIONS = [
  'public.cincy_voices_public_clip_fingerprint(text,text,integer,text,text,text,integer,uuid)',
  'public.cincy_voices_public_quote_fingerprint(text,text,integer,text)',
];

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function refuse(message) {
  const error = new Error(message);
  error.code = 'CV_SNAPSHOT_REFUSED';
  return error;
}

// The portal names clips after the moment they come from. A group session yields one moment
// per person, so the on-camera list is recorded once per session ("family"), not per clip.
//   GS-3-AB-01            -> GS-3
//   G-20260930-1415-AB-02 -> G-20260930-1415
//   anything else         -> the moment ID without a trailing clip number
export function clipFamily(momentId) {
  if (typeof momentId !== 'string' || momentId === '') return null;
  const session = /^(GS-\d+)(?:-|$)/.exec(momentId);
  if (session) return session[1];
  const dated = /^(G-\d{8}-\d{4})(?:-|$)/.exec(momentId);
  if (dated) return dated[1];
  return momentId.replace(/-\d{1,3}$/, '');
}

// ---------------------------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------------------------

function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

// One row per table with the columns it must have, and one per function. Kept short: the
// whole query is sent through the session each time a snapshot is taken.
function preflightSql(tables, functions) {
  const tableRows = Object.entries(tables)
    .map(([table, columns]) => `(${sqlText(table)}, array[${columns.map(sqlText).join(',')}])`)
    .join(',\n          ');
  const functionRows = functions.map((signature) => `(${sqlText(signature)})`).join(',\n          ');
  return `select pg_catalog.string_agg(m.what, ', ' order by m.what)
      from (
        select case when pg_catalog.to_regclass(x.tbl) is null then 'table ' || x.tbl
                    else 'column ' || x.tbl || '.' || col.name end as what
          from (values
          ${tableRows}
          ) as x (tbl, cols)
         cross join lateral pg_catalog.unnest(x.cols) as col (name)
         where pg_catalog.to_regclass(x.tbl) is null
            or not exists (select 1 from pg_catalog.pg_attribute a
                            where a.attrelid = pg_catalog.to_regclass(x.tbl) and a.attname = col.name
                              and a.attnum > 0 and not a.attisdropped)
        union
        select 'function ' || f.sig
          from (values
          ${functionRows}
          ) as f (sig)
         where pg_catalog.to_regprocedure(f.sig) is null
      ) as m`;
}

function mergeTables(...groups) {
  const merged = {};
  for (const group of groups) {
    for (const [table, columns] of Object.entries(group)) {
      merged[table] = [...(merged[table] ?? []), ...columns];
    }
  }
  return merged;
}

function leaderJson(alias, columns) {
  const pairs = [...columns, 'visibility'].map((c) => `${sqlText(c)}, ${alias}.${c}`).join(', ');
  return `jsonb_build_object(${pairs})`;
}

// notices: [{ participant_id, notice_at }] from the inputs file. participants: an optional
// list of participant IDs to limit the snapshot to (a batch). publicState: 'require' once the
// public-2026 migration is applied, 'skip' before that (the result is then marked partial and
// no publishing tool accepts it).
// What is public, staged and approved, as one jsonb expression: the part of the snapshot the
// publishing tools read. The publishing database test reads it the same way.
export function publicStateSql() {
  return `jsonb_build_object(
      'clips', (select coalesce(jsonb_agg(jsonb_build_object(
                  'id', pc.id, 'ledger_id', pc.ledger_id, 'leader_id', pc.leader_id, 'event_year', pc.event_year,
                  'kind', pc.kind, 'title', pc.title, 'duration_ms', pc.duration_ms,
                  'mux_playback_id', pc.mux_playback_id, 'topic_id', pc.topic_id,
                  'display_order', pc.display_order, 'published_at', pc.published_at,
                  'transcript_sha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pc.transcript, 'UTF8')), 'hex'),
                  'transcript_chars', pg_catalog.char_length(pc.transcript),
                  'fingerprint_ok', (select lg.content_sha256 = public.cincy_voices_public_clip_fingerprint(
                                        lg.format_id, lg.review_version, pc.event_year::integer, pc.kind, pc.title,
                                        pc.transcript, pc.duration_ms, pc.topic_id)
                                       from public.cincy_voices_publication_ledger lg where lg.id = pc.ledger_id)
                ) order by pc.leader_id, pc.display_order, pc.id), '[]'::jsonb)
                  from public.cincy_voices_public_clips pc),
      'quotes', (select coalesce(jsonb_agg(jsonb_build_object(
${PUBLIC_QUOTE_TABLE_COLUMNS.map((c) => `                  ${sqlText(c)}, pq.${c}`).join(',\n')},
                  'fingerprint_ok', (select lg.content_sha256 = public.cincy_voices_public_quote_fingerprint(
                                        lg.format_id, lg.review_version, pq.event_year::integer, pq.quote_text)
                                       from public.cincy_voices_publication_ledger lg where lg.id = pq.ledger_id)
                ) order by pq.leader_id, pq.display_order, pq.id), '[]'::jsonb)
                  from public.cincy_voices_public_quotes pq),
      'ledger', (select coalesce(jsonb_agg(jsonb_build_object(
${LEDGER_COLUMNS.map((c) => `                  ${sqlText(c)}, lg.${c}`).join(',\n')}
                ) order by lg.published_at, lg.id), '[]'::jsonb)
                  from public.cincy_voices_publication_ledger lg),
      'staged', (select coalesce(jsonb_agg(jsonb_build_object(
${STAGED_COLUMNS.map((c) => `                  ${sqlText(c)}, s.${c}`).join(',\n')}
                ) || jsonb_build_object(
                  'transcript_sha256', case when s.transcript is null then null
                    else pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(s.transcript, 'UTF8')), 'hex') end,
                  'transcript_chars', pg_catalog.char_length(s.transcript),
                  'fingerprint_ok', case s.item_kind
                                      when 'clip' then s.content_sha256 = public.cincy_voices_public_clip_fingerprint(
                                       s.format_id, s.review_version, s.event_year::integer, s.kind, s.title,
                                       s.transcript, s.duration_ms, s.topic_id)
                                      when 'quote' then s.content_sha256 = public.cincy_voices_public_quote_fingerprint(
                                       s.format_id, s.review_version, s.event_year::integer, s.quote_text) end
                ) order by s.staged_at, s.id), '[]'::jsonb)
                  from public.cincy_voices_staged_items s),
      'go_lives', (select coalesce(jsonb_agg(jsonb_build_object(
${GO_LIVE_COLUMNS.map((c) => `                  ${sqlText(c)}, g.${c}`).join(',\n')}
                ) order by g.recorded_at, g.id), '[]'::jsonb)
                  from public.cincy_voices_go_lives g))`;
}

// The site's leader rows as one jsonb expression, with what is attached to each.
export function siteLeadersSql(columns = LEADER_COLUMNS) {
  return `(select coalesce(jsonb_agg(${leaderJson('l', columns)} || jsonb_build_object(
                    'attached', jsonb_build_object(
                      'segments', (select count(*) from public.cincy_voices_segments sg where sg.leader_id = l.id),
                      'segments_public', (select count(*) from public.cincy_voices_segments sg
                                           where sg.leader_id = l.id and sg.visibility = 'public'),
                      'quotes', (select count(*) from public.cincy_voices_quotes q where q.leader_id = l.id),
                      'thread_items', (select count(*) from public.cincy_voices_thread_items ti where ti.leader_id = l.id))
                  ) order by l.id), '[]'::jsonb)
                    from public.cincy_voices_leaders l)`;
}

export function buildSnapshotSql({ notices = [], participants = null, publicState = 'require' } = {}) {
  if (publicState !== 'require' && publicState !== 'skip') {
    throw refuse(`publicState must be "require" or "skip", not ${JSON.stringify(publicState)}`);
  }
  const full = publicState === 'require';

  const seen = new Set();
  for (const notice of notices) {
    if (!isUuid(notice?.participant_id)) throw refuse(`notice participant_id is not a uuid: ${JSON.stringify(notice?.participant_id)}`);
    if (!isTimestamp(notice?.notice_at)) throw refuse(`notice_at for ${notice.participant_id} is not a timestamp with a zone`);
    if (seen.has(notice.participant_id)) throw refuse(`two notices for participant ${notice.participant_id}`);
    seen.add(notice.participant_id);
  }
  if (participants !== null) {
    if (!Array.isArray(participants) || participants.length === 0) throw refuse('participants must be a non-empty list of ids, or left out');
    for (const id of participants) if (!isUuid(id)) throw refuse(`participant id is not a uuid: ${JSON.stringify(id)}`);
    if (new Set(participants).size !== participants.length) throw refuse('participants lists an id twice');
  }

  const sortedNotices = [...notices].sort((a, b) => a.participant_id.localeCompare(b.participant_id));
  const noticeRows = sortedNotices.length
    ? `select v.participant_id::uuid, v.notice_at::timestamptz\n    from (values\n${sortedNotices
        .map((n) => `      (${sqlText(n.participant_id)}, ${sqlText(n.notice_at)})`)
        .join(',\n')}\n    ) as v (participant_id, notice_at)`
    : 'select null::uuid, null::timestamptz where false';
  const sortedScope = participants === null ? null : [...participants].sort();
  const scopeFilter = sortedScope === null ? '' : `\n   where p.id in (${sortedScope.map((id) => `${sqlText(id)}::uuid`).join(', ')})`;
  const scopeJson = sortedScope === null ? "'null'::jsonb" : `${sqlText(JSON.stringify(sortedScope))}::jsonb`;

  const leaderColumns = full ? LEADER_COLUMNS : LEADER_COLUMNS.filter((c) => c !== HEADSHOT_PATH);
  const preflight = preflightSql(
    full ? mergeTables(PORTAL_TABLES, SITE_TABLES, PUBLIC_2026_TABLES) : mergeTables(PORTAL_TABLES, SITE_TABLES),
    full ? [...PORTAL_FUNCTIONS, ...PUBLIC_2026_FUNCTIONS] : PORTAL_FUNCTIONS,
  );

  const publicStateJson = full ? publicStateSql() : "'null'::jsonb";

  return `-- Cincy Voices public-2026 snapshot. Read-only. Generated: do not edit by hand.
-- Statement 1 makes the transaction read-only, so the database refuses any write below.
select pg_catalog.set_config('transaction_read_only', 'on', true);

-- Statement 2 stops with one error that names everything this query needs and cannot find.
do $preflight$
declare
  v_missing text;
begin
  v_missing := (
    ${preflight});
  if v_missing is not null then
    raise exception 'snapshot preflight: missing %', v_missing;
  end if;
  if pg_catalog.current_setting('transaction_read_only') <> 'on' then
    raise exception 'snapshot preflight: the transaction is not read-only';
  end if;
end
$preflight$;

-- Statement 3 returns one row: the document as text, its hash, the hash of this whole query
-- as the database received it (less only the comment lines a connector adds after the last
-- semicolon), and padding that keeps the result out of the conversation.
with notice (participant_id, notice_at) as (
    ${noticeRows}
),
cohort as (
  select c.id, c.slug, c.event_date, c.review_window_days, c.review_close_at
    from public.cv2_cohorts c
   where c.slug = ${sqlText(COHORT_SLUG)} and not c.is_test
),
person as materialized (
  select p.id, p.cohort_id, p.name, p.status, p.role_title, p.company, p.clerk_user_id,
         p.cincy_voices_leader_id as leader_id,
         p.portal_access_granted_at, p.review_notified_at, p.review_opened_at,
         p.cv1_match_confirmed_at, p.cv1_match_confirmed_by, p.person_match_method,
         case when jsonb_typeof(p.cv1_match_candidates) = 'array'
              then jsonb_array_length(p.cv1_match_candidates) else 0 end as match_candidate_count,
         n.notice_at,
         case when n.notice_at is null then null
              else greatest(n.notice_at, p.portal_access_granted_at) end as window_start
    from public.cv2_participants p
    join cohort c on c.id = p.cohort_id
    left join notice n on n.participant_id = p.id${scopeFilter}
),
person_checked as materialized (
  select p.*,
         public.cv2_private_delivery_permission(p.id, p.cohort_id) as delivery_permission,
         case when p.leader_id is null then null
              else public.cv2_private_review_restricted(p.id, p.leader_id) end as restricted,
         public.cv2_participant_granted(p.id, 'content_license') as granted_content_license,
         public.cv2_participant_granted(p.id, 'name_likeness') as granted_name_likeness,
         case when p.window_start is null then null
              else public.cv2_add_business_days(p.window_start, ${WINDOW_BUSINESS_DAYS}) end as window_end
    from person p
),
clip as materialized (
  select f.format_id, f.review_version, f.participant_id, f.leader_id, f.moment_id, f.duration_ms,
         f.metadata, f.manifest_sha256, f.created_at,
         case when pc.window_start is null then null
              else greatest(pc.window_start, f.created_at) end as version_window_start
    from public.cv2_private_review_formats f
    join person_checked pc on pc.id = f.participant_id
    join cohort c on c.id = f.cohort_id
   where f.event_year = ${EVENT_YEAR}
     and f.active
     and f.metadata->>'aspect' = ${sqlText(LANDSCAPE)}
),
moment_format as materialized (
  select f.format_id, f.review_version, f.active, f.metadata->>'aspect' as aspect,
         f.moment_id, f.participant_id
    from public.cv2_private_review_formats f
   where f.event_year = ${EVENT_YEAR}
     and (f.participant_id, f.moment_id) in (select c.participant_id, c.moment_id from clip c)
),
doc as (
  select jsonb_build_object(
    'schema_version', ${SNAPSHOT_SCHEMA_VERSION},
    'kind', ${sqlText(SNAPSHOT_KIND)},
    'captured_at', pg_catalog.now(),
    'read_only', pg_catalog.current_setting('transaction_read_only'),
    'partial', ${full ? 'false' : 'true'},
    'database', jsonb_build_object(
      'role', current_user,
      'server_version', pg_catalog.current_setting('server_version')),
    'scope', jsonb_build_object('participants', ${scopeJson}),
    'event', (select jsonb_build_object(
                'year', ${EVENT_YEAR},
                'cohort_id', c.id,
                'cohort_slug', c.slug,
                'event_date', c.event_date,
                'cohort_review_window_days', c.review_window_days,
                'cohort_review_close_at', c.review_close_at,
                'window_business_days', ${WINDOW_BUSINESS_DAYS},
                'holidays_through', (select max(h.holiday) from public.cv2_business_holidays h))
                from cohort c),
    'people', (select coalesce(jsonb_agg(jsonb_build_object(
                'participant_id', p.id,
                'name', p.name,
                'status', p.status,
                'role_title', p.role_title,
                'company', p.company,
                'has_sign_in', p.clerk_user_id is not null,
                'leader_id', p.leader_id,
                'portal', jsonb_build_object(
                  'access_granted_at', p.portal_access_granted_at,
                  'delivery_permission', p.delivery_permission,
                  'restricted', p.restricted,
                  'review_notified_at', p.review_notified_at,
                  'review_opened_at', p.review_opened_at),
                'match_hint', jsonb_build_object(
                  'confirmed_at', p.cv1_match_confirmed_at,
                  'confirmed_by', p.cv1_match_confirmed_by,
                  'method', p.person_match_method,
                  'candidate_count', p.match_candidate_count),
                'releases', (select coalesce(jsonb_agg(jsonb_build_object(
                              'consent_id', s.id,
                              'subject_type', s.subject_type,
                              'document_key', s.document_key,
                              'document_version', s.document_version,
                              'grants', s.grants,
                              'signed_name', s.signed_name,
                              'signed_at', s.signed_at) order by s.signed_at desc, s.id), '[]'::jsonb)
                               from public.cv2_consents s where s.participant_id = p.id),
                'granted', jsonb_build_object(
                  'content_license', p.granted_content_license,
                  'name_likeness', p.granted_name_likeness),
                'revocations', (select coalesce(jsonb_agg(jsonb_build_object(
                              'id', r.id,
                              'scope', r.scope,
                              'received_at', r.received_at,
                              'honor_by', r.honor_by,
                              'honored_at', r.honored_at,
                              'received_via', r.received_via) order by r.received_at, r.id), '[]'::jsonb)
                               from public.cv2_consent_revocations r where r.participant_id = p.id),
                'headshots', (select coalesce(jsonb_agg(jsonb_build_object(
                              'deliverable_id', d.id,
                              'url', d.url,
                              'retouched_url', d.retouched_url,
                              'retouched_reviewed_at', d.retouched_reviewed_at,
                              'external_exposure', d.external_exposure,
                              'superseded_at', d.superseded_at,
                              'delivered_at', d.delivered_at,
                              'created_at', d.created_at,
                              'label', d.label) order by d.created_at, d.id), '[]'::jsonb)
                               from public.cv2_deliverables d
                              where d.participant_id = p.id and d.kind = 'headshot'),
                'notice_at', p.notice_at,
                'window', case when p.window_start is null then null
                               else jsonb_build_object('start', p.window_start, 'end', p.window_end) end
              ) order by p.id), '[]'::jsonb)
                 from person_checked p),
    'clips', (select coalesce(jsonb_agg(jsonb_build_object(
                'format_id', c.format_id,
                'review_version', c.review_version,
                'manifest_sha256', c.manifest_sha256,
                'created_at', c.created_at,
                'owner_participant_id', c.participant_id,
                'leader_id', c.leader_id,
                'moment_id', c.moment_id,
                'kind', c.metadata->>'kind',
                'aspect', c.metadata->>'aspect',
                'duration_ms', c.duration_ms,
                'title', c.metadata->>'title',
                'holds', case when jsonb_typeof(c.metadata->'holds') = 'array' then c.metadata->'holds' else '[]'::jsonb end,
                'holds_readable', c.metadata->'holds' is null or jsonb_typeof(c.metadata->'holds') in ('array', 'null'),
                'labels', jsonb_build_object(
                  'editorial_acceptance', c.metadata->>'editorial_acceptance',
                  'stage_state', c.metadata->>'stage_state',
                  'finishing', coalesce(c.metadata->>'andrew_finishing', c.metadata->>'audio_finishing'),
                  'attendee_delivery_approval', c.metadata->>'attendee_delivery_approval',
                  'publication_approval', c.metadata->>'publication_approval',
                  'publication_approved', c.metadata->'publication_approved',
                  'release_state', c.metadata->>'release_state',
                  'caption_delivery', c.metadata->>'caption_delivery',
                  'question_status', c.metadata->>'question_status'),
                'video', case when jsonb_typeof(c.metadata#>'{mux,captioned}') = 'object' then jsonb_build_object(
                  'asset_id', c.metadata#>>'{mux,captioned,asset_id}',
                  'playback_id', c.metadata#>>'{mux,captioned,playback_id}',
                  'policy', c.metadata#>>'{mux,captioned,policy}',
                  'status', c.metadata#>>'{mux,captioned,status}',
                  'review_version', c.metadata#>>'{mux,captioned,review_version}',
                  'sha256', c.metadata#>>'{mux,captioned,sha256}') else null end,
                'captions', case when jsonb_typeof(c.metadata#>'{assets,srt}') = 'object' then jsonb_build_object(
                  'key', c.metadata#>>'{assets,srt,key}',
                  'bytes', c.metadata#>'{assets,srt,bytes}',
                  'sha256', c.metadata#>>'{assets,srt,sha256}',
                  'mime_type', c.metadata#>>'{assets,srt,mime_type}') else null end,
                'source', jsonb_build_object(
                  'source_id', c.metadata->>'source_id',
                  'root_media_id', c.metadata->>'root_media_id',
                  'window', case
                    when jsonb_typeof(c.metadata->'source_window') = 'object' then jsonb_build_object(
                      'start_ms', c.metadata#>'{source_window,start_ms}',
                      'end_ms', c.metadata#>'{source_window,end_ms}',
                      'basis', 'metadata.source_window')
                    when jsonb_typeof(c.metadata->'source_window_ms') = 'array'
                     and jsonb_array_length(c.metadata->'source_window_ms') = 2 then jsonb_build_object(
                      'start_ms', c.metadata#>'{source_window_ms,0}',
                      'end_ms', c.metadata#>'{source_window_ms,1}',
                      'basis', 'metadata.source_window_ms')
                    else null end),
                'membership', (select jsonb_build_object(
                                'source_id', m.source_id,
                                'start_ms', m.start_ms,
                                'end_ms', m.end_ms,
                                'verified_at', m.verified_at,
                                'revoked_at', m.revoked_at)
                                 from public.cv2_private_review_format_memberships m
                                where m.format_id = c.format_id
                                  and m.review_version = c.review_version
                                  and m.participant_id = c.participant_id
                                order by m.verified_at desc
                                limit 1),
                'parent_review_version', c.metadata->>'parent_review_version',
                'siblings', (select coalesce(jsonb_agg(jsonb_build_object(
                              'format_id', mf.format_id,
                              'review_version', mf.review_version,
                              'aspect', mf.aspect,
                              'active', mf.active) order by mf.format_id, mf.review_version), '[]'::jsonb)
                               from moment_format mf
                              where mf.participant_id = c.participant_id and mf.moment_id = c.moment_id),
                'edit_jobs', (select coalesce(jsonb_agg(jsonb_build_object(
                              'job_id', j.id,
                              'format_id', j.format_id,
                              'parent', j.parent,
                              'revision', j.revision,
                              'state', j.state,
                              'operation', j.operation,
                              'attempts', j.attempts,
                              'created_at', j.created_at,
                              'result_version', j.result_version,
                              'has_error', j.last_error is not null) order by j.created_at, j.id), '[]'::jsonb)
                               from cv2_trim_private.jobs j
                              where j.participant = c.participant_id
                                and j.format_id in (select mf.format_id from moment_format mf
                                                     where mf.participant_id = c.participant_id and mf.moment_id = c.moment_id)),
                'feedback', (select coalesce(jsonb_agg(jsonb_build_object(
                              'format_id', fb.format_id,
                              'review_version', fb.review_version,
                              'revision', fb.revision,
                              'note', fb.note,
                              'in_ms', fb.in_ms,
                              'out_ms', fb.out_ms,
                              'saved_at', fb.saved_at) order by fb.saved_at, fb.format_id, fb.revision), '[]'::jsonb)
                               from public.cv2_private_review_feedback fb
                              where (fb.format_id, fb.review_version) in (
                                      select mf.format_id, mf.review_version from moment_format mf
                                       where mf.participant_id = c.participant_id and mf.moment_id = c.moment_id)),
                'version_window', case when c.version_window_start is null then null else jsonb_build_object(
                  'start', c.version_window_start,
                  'end', public.cv2_add_business_days(c.version_window_start, ${WINDOW_BUSINESS_DAYS})) end
              ) order by c.participant_id, c.format_id), '[]'::jsonb)
                from clip c),
    'sensitive', jsonb_build_object(
      'rights_holds', (select coalesce(jsonb_agg(jsonb_build_object(
                        'id', h.id,
                        'item_id', h.item_id,
                        'leader_id', h.leader_id,
                        'root_media_id', h.root_media_id,
                        'start_ms', h.start_ms,
                        'end_ms', h.end_ms,
                        'reason', h.reason,
                        'sensitive', h.sensitive,
                        'created_at', h.created_at) order by h.created_at, h.id), '[]'::jsonb)
                         from public.cincy_voices_rights_holds h),
      'operator_boundaries', (select coalesce(jsonb_agg(jsonb_build_object(
                        'alias_id', b.alias_id,
                        'participant_id', b.participant_id,
                        'leader_id', b.leader_id,
                        'source_id', b.source_id,
                        'root_media_id', b.root_media_id,
                        'sensitive_start_ms', b.sensitive_start_ms,
                        'sensitive_end_ms', b.sensitive_end_ms,
                        'prior_drop_start_ms', b.prior_drop_start_ms,
                        'prior_drop_end_ms', b.prior_drop_end_ms,
                        'basis', b.basis,
                        'recorded_at', b.recorded_at,
                        'revoked_at', b.revoked_at) order by b.recorded_at, b.alias_id), '[]'::jsonb)
                         from public.cv2_private_review_operator_boundaries b),
      'source_bindings', (select coalesce(jsonb_agg(jsonb_build_object(
                        'source_id', sb.source_id,
                        'root_media_id', sb.root_media_id,
                        'root_offset_ms', sb.root_offset_ms,
                        'verified_at', sb.verified_at,
                        'revoked_at', sb.revoked_at) order by sb.source_id, sb.verified_at), '[]'::jsonb)
                         from public.cv2_private_review_source_bindings sb)),
    'site', jsonb_build_object(
      'leaders', ${siteLeadersSql(leaderColumns)},
      'topics', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', t.id, 'slug', t.slug, 'name', t.name, 'sort_order', t.sort_order
                  ) order by t.sort_order, t.slug), '[]'::jsonb)
                    from public.cincy_voices_topics t)),
    'public_state', ${publicStateJson}
  ) as d
)
select doc.d::text as snapshot,
       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(doc.d::text, 'UTF8')), 'hex') as snapshot_sha256,
       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
         pg_catalog.regexp_replace(pg_catalog.current_query(), ';(\\s|-{2}[^\\n]*)*$', ';'), 'UTF8')), 'hex') as query_sha256,
       (select pg_catalog.string_agg(pg_catalog.md5(g::text), '') from pg_catalog.generate_series(1, ${PADDING_ROWS}) g) as padding
  from doc;`;
}

// ---------------------------------------------------------------------------------------------
// Reading a saved result
// ---------------------------------------------------------------------------------------------

// The connector answers with {"result": "... <untrusted-data-ID>\n[rows]\n</untrusted-data-ID> ..."}.
// The ID is random per answer, so text inside the rows cannot fake the closing tag.
export function extractConnectorRows(text) {
  if (typeof text !== 'string' || text.trim() === '') throw refuse('the saved result is empty');
  let body = text.trim();
  if (body.startsWith('{')) {
    let wrapper;
    try {
      wrapper = JSON.parse(body);
    } catch {
      throw refuse('the saved result is not valid JSON');
    }
    if (typeof wrapper?.result !== 'string') throw refuse('the saved result has no "result" text');
    body = wrapper.result;
  }
  const tag = /<untrusted-data-([0-9a-f-]{36})>\n/.exec(body);
  if (tag) {
    const close = `</untrusted-data-${tag[1]}>`;
    const end = body.lastIndexOf(close);
    if (end < 0) throw refuse('the saved result has an opening data tag and no closing one');
    body = body.slice(tag.index + tag[0].length, end).trim();
  }
  let rows;
  try {
    rows = JSON.parse(body);
  } catch {
    throw refuse('the rows in the saved result are not valid JSON');
  }
  if (!Array.isArray(rows)) throw refuse('the saved result does not hold a list of rows');
  return rows;
}

const HEX64 = /^[0-9a-f]{64}$/;

// Returns { doc, text, snapshotSha256, querySha256 } or throws naming what failed.
// expectedSql is the query text `snapshot-sql` generated: the database must have run exactly it.
export function readSnapshotResult(text, { expectedSql } = {}) {
  if (typeof expectedSql !== 'string' || expectedSql === '') {
    throw refuse('the generated query text is needed to check which query the database ran');
  }
  const rows = extractConnectorRows(text);
  if (rows.length !== 1) throw refuse(`expected one row in the saved result, found ${rows.length}`);
  const row = rows[0];
  if (typeof row?.snapshot !== 'string') throw refuse('the row has no snapshot text');
  if (!HEX64.test(row.snapshot_sha256 ?? '')) throw refuse('the row has no snapshot hash');
  if (!HEX64.test(row.query_sha256 ?? '')) throw refuse('the row has no query hash');

  const actual = sha256Hex(row.snapshot);
  if (actual !== row.snapshot_sha256) {
    throw refuse(`the snapshot text does not match the hash the database gave (${actual.slice(0, 12)} against ${row.snapshot_sha256.slice(0, 12)})`);
  }
  const expected = sha256Hex(expectedSql);
  if (expected !== row.query_sha256) {
    throw refuse(`the database ran a different query from the generated one (${row.query_sha256.slice(0, 12)} against ${expected.slice(0, 12)}). Generate the query again and run exactly that text.`);
  }

  let doc;
  try {
    doc = JSON.parse(row.snapshot);
  } catch {
    throw refuse('the snapshot text is not valid JSON');
  }
  const checked = validateSnapshot(doc);
  if (!checked.ok) {
    throw Object.assign(refuse(`the snapshot is not in the expected shape:\n  ${checked.errors.join('\n  ')}`), { errors: checked.errors });
  }
  return { doc, text: row.snapshot, snapshotSha256: row.snapshot_sha256, querySha256: row.query_sha256 };
}

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const CHECKS = {
  string: (v) => typeof v === 'string' && v !== '',
  text: (v) => typeof v === 'string',
  uuid: (v) => isUuid(v),
  timestamp: (v) => isTimestamp(v),
  date: (v) => typeof v === 'string' && DATE.test(v),
  boolean: (v) => typeof v === 'boolean',
  integer: (v) => Number.isInteger(v),
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  hex64: (v) => typeof v === 'string' && HEX64.test(v),
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  any: () => true,
};

// A spec is: a type name ("uuid"), a type name ending in "?" (null allowed), an object of
// field specs (every field required), a one-element array (a list of that spec), or
// { $nullable: spec } for an object or list that may be null.
function check(value, spec, path, errors) {
  if (typeof spec === 'string') {
    const nullable = spec.endsWith('?');
    const name = nullable ? spec.slice(0, -1) : spec;
    if (value === undefined) return errors.push(`${path}: missing`);
    if (value === null) return nullable ? undefined : errors.push(`${path}: is null`);
    if (!CHECKS[name](value)) errors.push(`${path}: not a ${name}`);
    return undefined;
  }
  if (Array.isArray(spec)) {
    if (value === undefined) return errors.push(`${path}: missing`);
    if (!Array.isArray(value)) return errors.push(`${path}: not a list`);
    value.forEach((item, i) => check(item, spec[0], `${path}[${i}]`, errors));
    return undefined;
  }
  if ('$nullable' in spec) {
    if (value === undefined) return errors.push(`${path}: missing`);
    if (value === null) return undefined;
    return check(value, spec.$nullable, path, errors);
  }
  if (value === undefined) return errors.push(`${path}: missing`);
  if (!CHECKS.object(value)) return errors.push(`${path}: not an object`);
  for (const [key, fieldSpec] of Object.entries(spec)) check(value[key], fieldSpec, `${path}.${key}`, errors);
  return undefined;
}

const WINDOW = { start: 'timestamp', end: 'timestamp' };

const PERSON = {
  participant_id: 'uuid',
  name: 'string',
  status: 'string',
  role_title: 'text?',
  company: 'text?',
  has_sign_in: 'boolean',
  leader_id: 'uuid?',
  portal: {
    access_granted_at: 'timestamp?',
    delivery_permission: 'boolean?',
    restricted: 'boolean?',
    review_notified_at: 'timestamp?',
    review_opened_at: 'timestamp?',
  },
  match_hint: { confirmed_at: 'timestamp?', confirmed_by: 'text?', method: 'text?', candidate_count: 'integer' },
  releases: [{
    consent_id: 'uuid',
    subject_type: 'string',
    document_key: 'string',
    document_version: 'string',
    grants: 'object',
    signed_name: 'text',
    signed_at: 'timestamp',
  }],
  granted: { content_license: 'boolean?', name_likeness: 'boolean?' },
  revocations: [{
    id: 'uuid',
    scope: 'string',
    received_at: 'timestamp',
    honor_by: 'timestamp',
    honored_at: 'timestamp?',
    received_via: 'text?',
  }],
  headshots: [{
    deliverable_id: 'uuid',
    url: 'text?',
    retouched_url: 'text?',
    retouched_reviewed_at: 'timestamp?',
    external_exposure: 'boolean',
    superseded_at: 'timestamp?',
    delivered_at: 'timestamp?',
    created_at: 'timestamp',
    label: 'text?',
  }],
  notice_at: 'timestamp?',
  window: { $nullable: WINDOW },
};

const CLIP = {
  format_id: 'string',
  review_version: 'string',
  manifest_sha256: 'string',
  created_at: 'timestamp',
  owner_participant_id: 'uuid',
  leader_id: 'uuid',
  moment_id: 'string',
  kind: 'text?',
  aspect: 'string',
  duration_ms: 'integer',
  title: 'text?',
  holds: ['any?'],
  holds_readable: 'boolean',
  labels: {
    editorial_acceptance: 'text?',
    stage_state: 'text?',
    finishing: 'text?',
    attendee_delivery_approval: 'text?',
    publication_approval: 'text?',
    publication_approved: 'any?',
    release_state: 'text?',
    caption_delivery: 'text?',
    question_status: 'text?',
  },
  video: { $nullable: {
    asset_id: 'text?', playback_id: 'text?', policy: 'text?', status: 'text?', review_version: 'text?', sha256: 'text?',
  } },
  captions: { $nullable: { key: 'text?', bytes: 'any?', sha256: 'text?', mime_type: 'text?' } },
  source: {
    source_id: 'text?',
    root_media_id: 'text?',
    window: { $nullable: { start_ms: 'any?', end_ms: 'any?', basis: 'string' } },
  },
  membership: { $nullable: {
    source_id: 'uuid', start_ms: 'integer', end_ms: 'integer', verified_at: 'timestamp', revoked_at: 'timestamp?',
  } },
  parent_review_version: 'text?',
  siblings: [{ format_id: 'string', review_version: 'string', aspect: 'text?', active: 'boolean' }],
  edit_jobs: [{
    job_id: 'uuid',
    format_id: 'string',
    parent: 'text?',
    revision: 'integer',
    state: 'string',
    operation: 'string',
    attempts: 'integer',
    created_at: 'timestamp',
    result_version: 'text?',
    has_error: 'boolean',
  }],
  feedback: [{
    format_id: 'string',
    review_version: 'string',
    revision: 'integer',
    note: 'text',
    in_ms: 'integer?',
    out_ms: 'integer?',
    saved_at: 'timestamp',
  }],
  version_window: { $nullable: WINDOW },
};

const LEADER = {
  id: 'uuid',
  name: 'string',
  slug: 'text?',
  role: 'text?',
  company: 'text?',
  bio_summary: 'text?',
  hero_quote: 'text?',
  hero_segment_id: 'uuid?',
  cohort: 'string',
  visibility: 'string',
  attached: { segments: 'integer', segments_public: 'integer', quotes: 'integer', thread_items: 'integer' },
};

const DOCUMENT = {
  schema_version: 'integer',
  kind: 'string',
  captured_at: 'timestamp',
  read_only: 'string',
  partial: 'boolean',
  database: { role: 'string', server_version: 'string' },
  scope: { participants: { $nullable: ['uuid'] } },
  event: {
    year: 'integer',
    cohort_id: 'uuid',
    cohort_slug: 'string',
    event_date: 'date?',
    cohort_review_window_days: 'integer',
    cohort_review_close_at: 'timestamp?',
    window_business_days: 'integer',
    holidays_through: 'date?',
  },
  people: [PERSON],
  clips: [CLIP],
  sensitive: {
    rights_holds: [{
      id: 'uuid', item_id: 'text', leader_id: 'uuid', root_media_id: 'uuid', start_ms: 'integer', end_ms: 'integer',
      reason: 'text', sensitive: 'boolean', created_at: 'timestamp',
    }],
    operator_boundaries: [{
      alias_id: 'uuid', participant_id: 'uuid', leader_id: 'uuid', source_id: 'uuid', root_media_id: 'uuid',
      sensitive_start_ms: 'integer', sensitive_end_ms: 'integer', prior_drop_start_ms: 'integer',
      prior_drop_end_ms: 'integer', basis: 'text', recorded_at: 'timestamp', revoked_at: 'timestamp?',
    }],
    source_bindings: [{
      source_id: 'uuid', root_media_id: 'uuid', root_offset_ms: 'integer', verified_at: 'timestamp', revoked_at: 'timestamp?',
    }],
  },
  site: {
    leaders: [LEADER],
    topics: [{ id: 'uuid', slug: 'string', name: 'string', sort_order: 'integer?' }],
  },
};

const PUBLIC_STATE = {
  clips: [{
    id: 'uuid', ledger_id: 'uuid', leader_id: 'uuid', event_year: 'integer', kind: 'string', title: 'string',
    duration_ms: 'integer', mux_playback_id: 'string', topic_id: 'uuid?', display_order: 'integer',
    published_at: 'timestamp', transcript_sha256: 'hex64', transcript_chars: 'integer', fingerprint_ok: 'boolean?',
  }],
  quotes: [{
    id: 'uuid', ledger_id: 'uuid', leader_id: 'uuid', event_year: 'integer', quote_text: 'string',
    display_order: 'integer', published_at: 'timestamp', fingerprint_ok: 'boolean?',
  }],
  ledger: [{
    id: 'uuid', item_kind: 'string', is_drill: 'boolean', leader_id: 'uuid', participant_id: 'uuid?',
    on_camera_participant_ids: ['uuid'], format_id: 'text?', review_version: 'text?',
    source_deliverable_id: 'uuid?', mux_asset_id: 'text?', mux_playback_id: 'text?', public_clip_id: 'uuid?',
    public_quote_id: 'uuid?', headshot_path: 'text?', content_sha256: 'hex64', permission_basis: 'string', evidence: 'object',
    packet_id: 'string', approved_by: 'string', go_live_id: 'uuid', staged_item_id: 'uuid',
    approved_at: 'timestamp', published_at: 'timestamp', published_by: 'string', takedown_at: 'timestamp?',
    takedown_reason: 'text?', takedown_by: 'text?',
  }],
  staged: [{
    id: 'uuid', item_kind: 'string', is_drill: 'boolean', leader_id: 'uuid', participant_id: 'uuid?',
    on_camera_participant_ids: ['uuid'], staging_run_id: 'string', format_id: 'text?', review_version: 'text?',
    mux_asset_id: 'text?', mux_playback_id: 'text?', public_clip_id: 'uuid?', event_year: 'integer?', kind: 'text?',
    title: 'text?', duration_ms: 'integer?', topic_id: 'uuid?', display_order: 'integer?', quote_text: 'text?',
    public_quote_id: 'uuid?', headshot_path: 'text?',
    source_deliverable_id: 'uuid?', leader_values: 'object?', content_sha256: 'hex64', evidence: 'object',
    staged_by: 'string', staged_at: 'timestamp', status: 'string', status_at: 'timestamp',
    withdrawn_reason: 'text?', withdrawn_by: 'text?', transcript_sha256: 'hex64?', transcript_chars: 'integer?',
    fingerprint_ok: 'boolean?',
  }],
  go_lives: [{
    id: 'uuid', is_drill: 'boolean', approved_by: 'string', approved_at: 'timestamp',
    items: [{ staged_item_id: 'uuid', content_sha256: 'hex64' }], recorded_by: 'string', recorded_at: 'timestamp',
  }],
};

function later(a, b) {
  return Date.parse(a) > Date.parse(b);
}

// Returns { ok, errors }. Every error starts with the path of the field at fault.
export function validateSnapshot(doc) {
  const errors = [];
  if (!CHECKS.object(doc)) return { ok: false, errors: ['snapshot: not an object'] };
  check(doc, DOCUMENT, 'snapshot', errors);
  if (errors.length) return { ok: false, errors };

  if (doc.schema_version !== SNAPSHOT_SCHEMA_VERSION) errors.push(`snapshot.schema_version: expected ${SNAPSHOT_SCHEMA_VERSION}`);
  if (doc.kind !== SNAPSHOT_KIND) errors.push(`snapshot.kind: expected ${SNAPSHOT_KIND}`);
  if (doc.read_only !== 'on') errors.push('snapshot.read_only: the query did not run in a read-only transaction');
  if (doc.event.year !== EVENT_YEAR) errors.push(`snapshot.event.year: expected ${EVENT_YEAR}`);
  if (doc.event.cohort_slug !== COHORT_SLUG) errors.push(`snapshot.event.cohort_slug: expected ${COHORT_SLUG}`);
  if (doc.event.window_business_days !== WINDOW_BUSINESS_DAYS) errors.push(`snapshot.event.window_business_days: expected ${WINDOW_BUSINESS_DAYS}`);

  if (doc.partial) {
    if (doc.public_state !== null) errors.push('snapshot.public_state: a partial snapshot carries no public state');
  } else {
    check(doc.public_state, PUBLIC_STATE, 'snapshot.public_state', errors);
    doc.site.leaders.forEach((leader, i) => {
      if (!(HEADSHOT_PATH in leader)) errors.push(`snapshot.site.leaders[${i}].${HEADSHOT_PATH}: missing`);
    });
  }

  const people = new Map();
  doc.people.forEach((person, i) => {
    const at = `snapshot.people[${i}]`;
    if (people.has(person.participant_id)) errors.push(`${at}.participant_id: listed twice`);
    people.set(person.participant_id, person);
    if (person.notice_at === null && person.window !== null) errors.push(`${at}.window: set without a notice time`);
    if (person.notice_at !== null && person.window === null) errors.push(`${at}.window: missing although a notice time was given`);
    if (person.window) {
      if (later(person.notice_at, person.window.start)) errors.push(`${at}.window.start: earlier than the notice`);
      if (!later(person.window.end, person.window.start)) errors.push(`${at}.window.end: not after its start`);
    }
  });
  if (doc.scope.participants) {
    for (const id of doc.people.map((p) => p.participant_id)) {
      if (!doc.scope.participants.includes(id)) errors.push(`snapshot.people: ${id} is outside the requested scope`);
    }
  }

  const formats = new Set();
  doc.clips.forEach((clip, i) => {
    const at = `snapshot.clips[${i}]`;
    if (formats.has(clip.format_id)) errors.push(`${at}.format_id: listed twice (one active version per clip is expected)`);
    formats.add(clip.format_id);
    if (clip.aspect !== LANDSCAPE) errors.push(`${at}.aspect: expected ${LANDSCAPE}`);
    const owner = people.get(clip.owner_participant_id);
    if (!owner) {
      errors.push(`${at}.owner_participant_id: not among the people in this snapshot`);
      return;
    }
    if ((owner.window === null) !== (clip.version_window === null)) {
      errors.push(`${at}.version_window: does not agree with its owner's window`);
    }
    if (clip.version_window && owner.window) {
      if (later(owner.window.start, clip.version_window.start)) errors.push(`${at}.version_window.start: earlier than its owner's window`);
      if (later(clip.created_at, clip.version_window.start)) errors.push(`${at}.version_window.start: earlier than the version itself`);
      if (!later(clip.version_window.end, clip.version_window.start)) errors.push(`${at}.version_window.end: not after its start`);
    }
  });

  return { ok: errors.length === 0, errors };
}

// The notice times the database echoed must be the ones in the inputs file, for the same people.
// expectedNotices: [{ participant_id, notice_at }] exactly as passed to buildSnapshotSql.
export function checkNotices(doc, expectedNotices) {
  const errors = [];
  const expected = new Map(expectedNotices.map((n) => [n.participant_id, n.notice_at]));
  for (const person of doc.people) {
    const want = expected.get(person.participant_id) ?? null;
    if (want === null && person.notice_at !== null) errors.push(`${person.participant_id}: the snapshot has a notice time the inputs file does not`);
    if (want !== null && person.notice_at === null) errors.push(`${person.participant_id}: the inputs file has a notice time the snapshot does not`);
    if (want !== null && person.notice_at !== null && Date.parse(want) !== Date.parse(person.notice_at)) {
      errors.push(`${person.participant_id}: notice time differs between the inputs file and the snapshot`);
    }
  }
  return { ok: errors.length === 0, errors };
}

// What the batch folder keeps beside the exact snapshot text.
export function makeStamp({ doc, snapshotSha256, querySha256, savedAt, noticeCount }) {
  return {
    kind: 'cv-public-2026-snapshot-stamp',
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    saved_at: savedAt,
    captured_at: doc.captured_at,
    partial: doc.partial,
    snapshot_sha256: snapshotSha256,
    query_sha256: querySha256,
    people: doc.people.length,
    clips: doc.clips.length,
    notices: noticeCount,
    scope: doc.scope.participants,
  };
}

// File-name-safe form of the capture time: 20261204T190211Z.
export function captureLabel(doc) {
  return new Date(doc.captured_at).toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(/[-:]/g, '');
}
