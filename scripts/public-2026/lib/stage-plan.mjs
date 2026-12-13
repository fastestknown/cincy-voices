// Staging (decision 36, gate G7): what one staging run puts in the private staged-items table,
// and the SQL that does it. Nothing a visitor can see changes when it runs.
//
//   buildStagePlan(...)   per person: the items to stage, what is left out and why
//   stageDryRunSql(...)   one person's write in a block that always ends by raising its proof
//   stageWriteSql(...)    one person's write, once their public video IDs exist, and its read-back
//   stageAbsenceSql(...)  what an undo checks first: nothing of theirs from this run was written
//   buildWithdrawal(...), withdrawalSql(...)   taking staged items back before go-live
//
// Per person, in the order decision 24 set: the plan rechecks on a fresh snapshot, then for each
// person their dry run tries their write, the headshot is uploaded, the public video IDs are
// added, one database write stages everything of theirs, and its read-back proves it.
//
// Pure: no files, network, environment or clock. IDs, the nonce and the made public headshot
// files are passed in.
import { isDeepStrictEqual } from 'node:util';
import { CLOCK_SKEW_ALLOWED_MS, PUBLISH_MAX_SNAPSHOT_AGE_MS, TAKEDOWN_REASON_PERSON_REQUEST } from './eligibility.mjs';
import { isUuid } from './inputs.mjs';
import { QUOTES_MAX, quoteWordsSha256 } from './proposals.mjs';
import { EVENT_YEAR } from './snapshot.mjs';
import {
  EMPTY_READ_BACK,
  doBlock,
  dryRunProof,
  dryRunRaise,
  pgJsonbText,
  readBackOf,
  readBackSql,
  runByStatement,
  sha256Hex,
  sqlHex64,
  sqlInt,
  sqlJsonb,
  sqlText,
  sqlUuid,
  sqlUuidArray,
  sqlUuidOrNull,
} from './sql.mjs';

export const STAGE_PLAN_KIND = 'cv-public-2026-stage-plan';
export const WITHDRAWAL_KIND = 'cv-public-2026-withdrawal';
export const PLAN_SCHEMA_VERSION = 1;
// The leader-row columns a staged profile may set: every column the public key can read, less
// the row's ID, address, creation time, cohort and headshot path, plus the visibility switch.
// The database guard holds the same list.
export const PROFILE_KEYS = Object.freeze([
  'name', 'role', 'company', 'bio_summary', 'hero_quote', 'expertise_tags', 'hero_segment_id',
  'micro_clip_url', 'website_url', 'linkedin_url', 'downloads_enabled', 'headshot_drive_folder_id',
  'visibility',
]);

// The lead quote, the 2025 lead clip the site checks it against, and the card video cut from that
// clip. A takedown that takes a lead quote back puts all three back together.
export const LEAD_KEYS = Object.freeze(['hero_quote', 'hero_segment_id', 'micro_clip_url']);
const PROFILE_TAG = 'cv-staged-profile-v1';
const BATCH_PART = '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?';
const RUN_ID = new RegExp(`^cv-stage-\\d{4}-\\d{2}-\\d{2}-${BATCH_PART}-\\d{3}$`);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NONCE = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEADSHOT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/;
const STAGED_COLUMNS = [
  'id', 'item_kind', 'is_drill', 'leader_id', 'participant_id', 'on_camera_participant_ids',
  'staging_run_id', 'format_id', 'review_version', 'mux_asset_id', 'mux_playback_id',
  'public_clip_id', 'event_year', 'kind', 'title', 'transcript', 'duration_ms', 'topic_id',
  'display_order', 'quote_text', 'public_quote_id', 'headshot_path', 'source_deliverable_id', 'leader_values',
  'content_sha256', 'evidence', 'staged_by',
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value) => typeof value === 'string' && value.trim() !== '' && value === value.trim();
const isTimestamp = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));

function refuse(message, extra = {}) {
  const error = new Error(message);
  error.code = 'CV_STAGE_REFUSED';
  Object.assign(error, extra);
  return error;
}

export const isRunId = (value) => typeof value === 'string' && RUN_ID.test(value);

// cv-stage-<date>-<batch id>-<three digits>. The ledger keeps it as the packet a row came from.
export function makeRunId({ date, batchId, sequence } = {}) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw refuse('makeRunId: the date must read YYYY-MM-DD');
  if (typeof batchId !== 'string' || !new RegExp(`^${BATCH_PART}$`).test(batchId)) throw refuse('makeRunId: not a batch id');
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 999) throw refuse('makeRunId: the sequence must be a whole number from 1 to 999');
  return `cv-stage-${date}-${batchId}-${String(sequence).padStart(3, '0')}`;
}

// Refuses a snapshot that cannot be published from: one with no record of what is public, one
// older than 15 minutes, or one taken by a database whose clock is ahead of this computer's.
export function requireFreshSnapshot(snapshot, now) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw refuse('the current time is not a time');
  if (!isObject(snapshot) || snapshot.partial !== false || !isObject(snapshot.public_state)) {
    throw refuse('this snapshot carries no record of what is public. Take a full one.');
  }
  const age = nowMs - Date.parse(snapshot.captured_at);
  if (!Number.isFinite(age)) throw refuse('the snapshot has no capture time');
  if (age > PUBLISH_MAX_SNAPSHOT_AGE_MS) {
    throw refuse(`the snapshot is ${Math.round(age / 60000)} minutes old. Take a new one (the limit is ${PUBLISH_MAX_SNAPSHOT_AGE_MS / 60000}).`);
  }
  if (age < -CLOCK_SKEW_ALLOWED_MS) throw refuse('this computer\'s clock is behind the database\'s. Fix the clock and take the snapshot again.');
}

// ---------------------------------------------------------------------------------------------
// The profile values
// ---------------------------------------------------------------------------------------------

// The fingerprint the database gives a staged profile: the hash of its values as jsonb text.
export const profileContentSha256 = (values) => sha256Hex(`${PROFILE_TAG}|${pgJsonbText(values)}`);

// What a leader row holds for one public column, read from the snapshot, in the form the column
// takes. A column the snapshot does not carry reads as empty.
export function leaderValue(leader, key) {
  const value = isObject(leader) && leader[key] !== undefined ? leader[key] : null;
  if (key === 'downloads_enabled') return value === true;
  if (key === 'visibility') return value === 'public' ? 'public' : 'private';
  if (key === 'expertise_tags') return Array.isArray(value) ? value.filter((tag) => typeof tag === 'string') : null;
  return typeof value === 'string' ? value : null;
}

// leaderValue in SQL, for use inside a block: what the leader row `l` holds for the key `k.key`,
// as jsonb, in the form leaderValue gives. The two change together.
export const LEADER_VALUE_SQL = `CASE k.key
          WHEN 'downloads_enabled' THEN CASE WHEN (pg_catalog.to_jsonb(l) -> k.key) = 'true'::pg_catalog.jsonb
                                             THEN 'true'::pg_catalog.jsonb ELSE 'false'::pg_catalog.jsonb END
          WHEN 'visibility' THEN CASE WHEN (pg_catalog.to_jsonb(l) ->> k.key) = 'public'
                                      THEN '"public"'::pg_catalog.jsonb ELSE '"private"'::pg_catalog.jsonb END
          WHEN 'expertise_tags' THEN CASE WHEN pg_catalog.jsonb_typeof(pg_catalog.to_jsonb(l) -> k.key) = 'array'
            THEN (SELECT coalesce(pg_catalog.jsonb_agg(e.value ORDER BY e.ordinality), '[]'::pg_catalog.jsonb)
                    FROM pg_catalog.jsonb_array_elements(pg_catalog.to_jsonb(l) -> k.key) WITH ORDINALITY AS e(value, ordinality)
                   WHERE pg_catalog.jsonb_typeof(e.value) = 'string')
            ELSE 'null'::pg_catalog.jsonb END
          ELSE CASE WHEN pg_catalog.jsonb_typeof(pg_catalog.to_jsonb(l) -> k.key) = 'string'
                    THEN pg_catalog.to_jsonb(l) -> k.key ELSE 'null'::pg_catalog.jsonb END
        END`;

// The leader-row values a person's staged profile sets. Someone new whose row is still private
// gets every public column set or cleared, together with the switch to public (Task B4): their
// name, role, company, bio and lead quote as proposed; the LinkedIn address proposed, else the one
// their row holds; the expertise tags and website their row holds, so the preview shows them; and
// nothing that points at 2025 media. Anyone else gets only what changes, and nothing when nothing
// does. A null in the content means "keep what the site has".
// A new lead quote for someone already on the site comes from one of their 2026 clips, so it is
// unlinked from their 2025 lead clip and the card video cut from it: the site hides the lead
// quote whenever the lead clip is withheld or unreadable, and a 2026 quote must not go with a
// 2025 clip. That clip stays on their profile as one of their clips.
export function profileValues(content, leader) {
  const quote = content.lead_quote === null ? null : content.lead_quote.text;
  if (content.new_to_site && leaderValue(leader, 'visibility') !== 'public') {
    return {
      name: content.name,
      role: content.role,
      company: content.company,
      bio_summary: content.bio,
      hero_quote: quote,
      expertise_tags: leaderValue(leader, 'expertise_tags') ?? [],
      hero_segment_id: null,
      micro_clip_url: null,
      website_url: leaderValue(leader, 'website_url'),
      linkedin_url: content.linkedin_url ?? leaderValue(leader, 'linkedin_url'),
      downloads_enabled: false,
      headshot_drive_folder_id: null,
      visibility: 'public',
    };
  }
  const changes = {};
  const change = (key, value) => {
    if (value !== null && value !== leaderValue(leader, key)) changes[key] = value;
  };
  if (content.new_to_site) change('name', content.name);
  change('role', content.role);
  change('company', content.company);
  change('hero_quote', quote);
  if (Object.hasOwn(changes, 'hero_quote') && leaderValue(leader, 'hero_segment_id') !== null) {
    changes.hero_segment_id = null;
    // The snapshot does not carry the card video, so its old value reads as empty: a row that
    // held one would make the go-live refuse rather than clear it unseen.
    changes.micro_clip_url = null;
  }
  change('bio_summary', content.bio);
  change('linkedin_url', content.linkedin_url ?? null);
  return Object.keys(changes).length > 0 ? changes : null;
}

// What the row held before, for each column the profile sets: a takedown puts these back.
const valuesBefore = (values, leader) => Object.fromEntries(Object.keys(values).map((key) => [key, leaderValue(leader, key)]));

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------

const sameSeen = (a, b) => isObject(a) && isObject(b) && isDeepStrictEqual(a, b);

// content         stagingContent() from packet.mjs, with no problems
// snapshot        the snapshot it was read from, no older than 15 minutes at `createdAt`
// publicHeadshots { [participant id]: { name, file, sha256, bytes, width, height, quality,
//                   source_sha256, source_had_location } }: the public copy made for each
//                 headshot that waits on approval, saved in the batch folder as `file`
// newId           gives a new random uuid each call
// nonce           32 hex characters, for the dry run's proof
export function buildStagePlan({
  content, snapshot, snapshotFile, snapshotSha256, batchId, runId, stagedBy, createdAt, newId, nonce, publicHeadshots = {},
} = {}) {
  if (!isObject(content) || !Array.isArray(content.problems) || !Array.isArray(content.people)) throw refuse('buildStagePlan: content must be what stagingContent returned');
  if (content.problems.length > 0) throw refuse(`the proposals are not ready to stage:\n  ${content.problems.join('\n  ')}`, { problems: content.problems });
  if (!isRunId(runId)) throw refuse('buildStagePlan: not a staging run id');
  if (!filled(stagedBy)) throw refuse('buildStagePlan: say who stages');
  if (!isTimestamp(createdAt)) throw refuse('buildStagePlan: createdAt must be a timestamp');
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw refuse('buildStagePlan: the nonce must be 32 hex characters');
  if (typeof newId !== 'function') throw refuse('buildStagePlan: newId must be a function');
  if (typeof snapshotSha256 !== 'string' || !HEX64.test(snapshotSha256)) throw refuse('buildStagePlan: the snapshot hash is missing');
  requireFreshSnapshot(snapshot, createdAt);

  const used = new Set();
  const id = () => {
    const value = newId();
    if (!isUuid(value) || used.has(value)) throw refuse('newId must give a new lower-case uuid each time');
    used.add(value);
    return value;
  };
  const leaders = new Map(snapshot.site.leaders.map((leader) => [leader.id, leader]));
  const staged = snapshot.public_state.staged.filter((row) => row.status === 'staged' && !row.is_drill);
  const live = snapshot.public_state.ledger.filter((row) => row.takedown_at === null && !row.is_drill);
  // The words of every quote, by staged item: a live quote's are on the item it was published from.
  const wordsOf = new Map(snapshot.public_state.staged
    .filter((row) => row.item_kind === 'quote' && typeof row.quote_text === 'string')
    .map((row) => [row.id, quoteWordsSha256(row.quote_text)]));

  const people = [];
  const skippedPeople = [];
  for (const entry of content.people) {
    const { person, shot, shotNote } = entry;
    const participantId = entry.participant_id;
    const leaderId = person.item.publish_under;
    const leader = leaders.get(leaderId) ?? null;
    const newToSite = person.content.new_to_site === true;
    const skip = (why, details = []) => skippedPeople.push({ participant_id: participantId, name: entry.name, why, details });
    if (!leader) {
      skip('their profile row is not in the snapshot');
      continue;
    }
    if (newToSite && !(typeof leader.slug === 'string' && SLUG.test(leader.slug))) {
      skip('their profile row has no usable web address (slug), so their page could not be reached');
      continue;
    }

    const base = { batch_id: batchId, snapshot_sha256: snapshotSha256, person: { participant_id: participantId, seen: person.seen } };
    const items = [];
    const skipped = [];
    const notes = [];
    const conflicts = [];

    // The profile.
    const values = profileValues(person.content, leader);
    if (values) {
      const stagedProfile = staged.find((row) => row.item_kind === 'profile' && row.leader_id === leaderId) ?? null;
      if (stagedProfile && isDeepStrictEqual(stagedProfile.leader_values, values)) skipped.push({ what: 'profile', why: 'already staged, unchanged' });
      else if (stagedProfile) conflicts.push('a different version of their profile is staged; withdraw it first');
      else {
        items.push({
          id: id(),
          item_kind: 'profile',
          leader_values: values,
          content_sha256: profileContentSha256(values),
          evidence: {
            ...base,
            seen: person.seen,
            before: valuesBefore(values, leader),
            lead_quote: person.content.lead_quote === null ? null : { format_id: person.content.lead_quote.format_id },
            warnings: [...person.item.warnings],
          },
        });
        if (values.visibility === 'public') {
          const kept = [];
          if (values.website_url) kept.push('website');
          if (values.linkedin_url) kept.push('LinkedIn');
          if (values.expertise_tags.length > 0) kept.push(`${values.expertise_tags.length} expertise tag${values.expertise_tags.length === 1 ? '' : 's'}`);
          if (kept.length > 0) notes.push(`their new profile keeps the ${kept.join(', ')} already on their row`);
        }
      }
    }

    // The headshot.
    let headshotReady = false;
    const liveShot = live.find((row) => row.item_kind === 'headshot' && row.leader_id === leaderId) ?? null;
    if (shot) {
      const stagedShot = staged.find((row) => row.item_kind === 'headshot' && row.leader_id === leaderId) ?? null;
      const made = isObject(publicHeadshots) && Object.hasOwn(publicHeadshots, participantId) ? publicHeadshots[participantId] : null;
      if (liveShot) skipped.push({ what: 'headshot', why: 'a different headshot of theirs is live; take it down first (G9)' });
      else if (stagedShot && sameSeen(stagedShot.evidence?.seen, shot.seen) && stagedShot.evidence?.source_sha256 === shot.asset.sha256) {
        skipped.push({ what: 'headshot', why: 'already staged, unchanged' });
        headshotReady = true;
      } else if (stagedShot) conflicts.push('a different headshot is staged for them; withdraw it first');
      else if (!isObject(made) || !HEADSHOT_NAME.test(made.name ?? '') || !HEX64.test(made.sha256 ?? '')) {
        skipped.push({ what: 'headshot', why: 'its public copy has not been made' });
      } else if (made.source_sha256 !== shot.asset.sha256) skipped.push({ what: 'headshot', why: 'its public copy was made from a different file' });
      else {
        items.push({
          id: id(),
          item_kind: 'headshot',
          headshot_path: made.name,
          source_deliverable_id: shot.item.deliverable_id,
          content_sha256: made.sha256,
          file: made.file,
          evidence: {
            ...base,
            seen: { ...shot.seen },
            source_sha256: made.source_sha256,
            source_had_location: made.source_had_location === true,
            width: made.width,
            height: made.height,
            warnings: [...shot.item.warnings],
          },
        });
        headshotReady = true;
        if (made.source_had_location === true) notes.push('the chosen headshot file carried location data; the public copy has none');
      }
    } else if (shotNote) notes.push(`headshot: ${shotNote}`);
    if (liveShot) headshotReady = true;

    // The clips.
    for (const { order, title, topic_id: topicId, clip } of entry.clips) {
      const item = clip.item;
      const liveClip = live.find((row) => row.item_kind === 'clip' && row.format_id === item.format_id) ?? null;
      const stagedClip = staged.find((row) => row.item_kind === 'clip' && row.format_id === item.format_id) ?? null;
      if (liveClip) {
        skipped.push({ what: `clip "${title}"`, why: 'an earlier version is live; take it down first (G9)' });
        continue;
      }
      if (stagedClip && stagedClip.content_sha256 === clip.content_sha256) {
        skipped.push({ what: `clip "${title}"`, why: 'already staged, unchanged' });
        continue;
      }
      if (stagedClip) {
        conflicts.push(`another version or wording of "${title}" is staged; withdraw it first`);
        continue;
      }
      if (item.on_camera === null) notes.push(`"${title}": nobody else on camera is on record, so it is filed under them alone`);
      items.push({
        id: id(),
        item_kind: 'clip',
        format_id: item.format_id,
        review_version: item.review_version,
        mux_asset_id: item.video.asset_id,
        signed_playback_id: item.video.playback_id,
        public_clip_id: id(),
        event_year: EVENT_YEAR,
        kind: clip.public_kind,
        title,
        transcript: clip.transcript,
        duration_ms: item.duration_ms,
        topic_id: topicId,
        display_order: order,
        on_camera_participant_ids: item.on_camera ?? [participantId],
        content_sha256: clip.content_sha256,
        evidence: { ...base, seen: { ...clip.seen }, warnings: [...item.warnings], cast_known: item.on_camera !== null },
      });
    }

    // The quotes. Each one is its own item, and the same words are never live or staged twice for
    // one person, however they are capitalized.
    for (const quote of entry.quotes ?? []) {
      const words = quoteWordsSha256(quote.text);
      const what = `quote ${quote.order + 1}`;
      const sameWords = (row) => row.item_kind === 'quote' && row.leader_id === leaderId && wordsOf.get(row.staged_item_id ?? row.id) === words;
      const liveQuote = live.find(sameWords) ?? null;
      const stagedQuote = staged.find(sameWords) ?? null;
      if (liveQuote && liveQuote.content_sha256 === quote.content_sha256) {
        skipped.push({ what, why: 'already live, unchanged' });
        continue;
      }
      if (liveQuote) {
        skipped.push({ what, why: 'the same words are live in another form (another version of the clip, or other capitals or spacing); take that quote down first (G9)' });
        continue;
      }
      if (stagedQuote && stagedQuote.content_sha256 === quote.content_sha256) {
        skipped.push({ what, why: 'already staged, unchanged' });
        continue;
      }
      if (stagedQuote) {
        conflicts.push(`the same words are staged as ${what} in another form; withdraw that quote first`);
        continue;
      }
      items.push({
        id: id(),
        item_kind: 'quote',
        format_id: quote.format_id,
        review_version: quote.review_version,
        public_quote_id: id(),
        event_year: EVENT_YEAR,
        quote_text: quote.text,
        display_order: quote.order,
        content_sha256: quote.content_sha256,
        evidence: { ...base, source_title: quote.source_title },
      });
    }

    if (conflicts.length > 0) {
      skip('something of theirs is staged in another form', conflicts);
      continue;
    }
    // A page shows at most QUOTES_MAX quotes, the 2026 ones first, so more would leave a live
    // quote unseen.
    const ownQuote = (row) => row.item_kind === 'quote' && row.leader_id === leaderId;
    const quoteCount = live.filter(ownQuote).length + staged.filter(ownQuote).length
      + items.filter((item) => item.item_kind === 'quote').length;
    if (quoteCount > QUOTES_MAX) {
      skip(`more than ${QUOTES_MAX} quotes of theirs would be live or staged`, [`${quoteCount} in all; take some down or withdraw some first`]);
      continue;
    }
    // Someone new goes public with their headshot or not at all.
    if (newToSite && !headshotReady) {
      skip('someone new needs their headshot staged with them', skipped.filter((row) => row.what === 'headshot').map((row) => row.why));
      continue;
    }
    if (items.length === 0) {
      skip('nothing new to stage', skipped.map((row) => `${row.what}: ${row.why}`));
      continue;
    }
    people.push({ participant_id: participantId, name: entry.name, leader_id: leaderId, new_to_site: newToSite, items, skipped, notes });
  }

  return {
    kind: STAGE_PLAN_KIND,
    schema_version: PLAN_SCHEMA_VERSION,
    run_id: runId,
    batch_id: batchId,
    created_at: createdAt,
    staged_by: stagedBy,
    nonce,
    snapshot: { file: snapshotFile ?? null, sha256: snapshotSha256, captured_at: snapshot.captured_at },
    people,
    skipped_people: skippedPeople,
  };
}

export function checkStagePlan(plan) {
  if (!isObject(plan) || plan.kind !== STAGE_PLAN_KIND || plan.schema_version !== PLAN_SCHEMA_VERSION) throw refuse('not a staging plan');
  if (!isRunId(plan.run_id) || !NONCE.test(plan.nonce ?? '') || !filled(plan.staged_by) || !Array.isArray(plan.people)) throw refuse('the staging plan is incomplete');
  return plan;
}

export function planPerson(plan, participantId) {
  const person = plan.people.find((entry) => entry.participant_id === participantId);
  if (!person) throw refuse('that person is not in this staging plan');
  return person;
}

// ---------------------------------------------------------------------------------------------
// The SQL
// ---------------------------------------------------------------------------------------------

// Stand-ins for the dry run, made from the nonce: a video ID that cannot be a real one is never
// needed, because the dry run never commits.
const dryRunPlayback = (plan, item) => `dryrun${sha256Hex(`${plan.nonce}|${item.id}`).slice(0, 26)}`;

function rowSql(plan, person, item, playbackId) {
  const clip = item.item_kind === 'clip';
  const shot = item.item_kind === 'headshot';
  const profile = item.item_kind === 'profile';
  const quote = item.item_kind === 'quote';
  const text = (value) => sqlText(value);
  return [
    sqlUuid(item.id),
    sqlText(item.item_kind),
    'false',
    sqlUuid(person.leader_id),
    sqlUuid(person.participant_id),
    sqlUuidArray(clip ? item.on_camera_participant_ids : []),
    sqlText(plan.run_id),
    clip || quote ? text(item.format_id) : 'NULL',
    clip || quote ? text(item.review_version) : 'NULL',
    clip ? text(item.mux_asset_id) : 'NULL',
    clip ? text(playbackId) : 'NULL',
    clip ? sqlUuid(item.public_clip_id) : 'NULL::uuid',
    clip || quote ? sqlInt(item.event_year) : 'NULL',
    clip ? text(item.kind) : 'NULL',
    clip ? text(item.title) : 'NULL',
    clip ? text(item.transcript) : 'NULL',
    clip ? sqlInt(item.duration_ms) : 'NULL',
    clip ? sqlUuidOrNull(item.topic_id) : 'NULL::uuid',
    clip || quote ? sqlInt(item.display_order) : 'NULL',
    quote ? text(item.quote_text) : 'NULL',
    quote ? sqlUuid(item.public_quote_id) : 'NULL::uuid',
    shot ? text(item.headshot_path) : 'NULL',
    shot ? sqlUuid(item.source_deliverable_id) : 'NULL::uuid',
    profile ? sqlJsonb(item.leader_values) : 'NULL::jsonb',
    sqlHex64(item.content_sha256),
    sqlJsonb(item.evidence),
    sqlText(plan.staged_by),
  ];
}

// The words of a quote as SQL compares them, the same way quoteWordsSha256 does (comparableQuote in
// proposals.mjs): curly quotes made straight, each run of whitespace one space, the ends trimmed,
// capitals made small. The migration's indexes on a person's quote words use this expression, and
// a test holds the two together. The database may count a rare character as whitespace where
// JavaScript does not, or the reverse; the go-live plan compares the words again in JavaScript.
export const quoteWordsSql = (expr) => `pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.translate(${expr}, '\u2018\u2019\u201C\u201D', '\'\'\'\'""'), '\\s+', ' ', 'g')))`;

// One person's statements: a check that nothing of theirs is live where only one may be (a
// quote's words included, and words staged already), the insert, a count, and a check that the
// database gave each profile the planned fingerprint.
function personStatements(plan, person, playbackOf) {
  const clips = person.items.filter((item) => item.item_kind === 'clip');
  const quotes = person.items.filter((item) => item.item_kind === 'quote');
  const live = [];
  if (clips.length > 0) live.push(`(p.item_kind = 'clip' AND p.format_id = ANY (ARRAY[${clips.map((item) => sqlText(item.format_id)).join(', ')}]::text[]))`);
  if (person.items.some((item) => item.item_kind === 'headshot')) live.push(`(p.item_kind = 'headshot' AND p.leader_id = ${sqlUuid(person.leader_id)})`);
  const lines = [];
  if (live.length > 0) {
    lines.push(`  IF EXISTS (SELECT 1 FROM public.cincy_voices_publication_ledger p
              WHERE NOT p.is_drill AND p.takedown_at IS NULL AND (${live.join(' OR ')})) THEN
    RAISE EXCEPTION 'cv-stage: something of participant % is live already; take it down first', ${sqlText(person.participant_id)};
  END IF;`);
  }
  if (quotes.length > 0) {
    const words = `ARRAY[${quotes.map((item) => quoteWordsSql(sqlText(item.quote_text))).join(', ')}]::text[]`;
    lines.push(`  IF EXISTS (SELECT 1 FROM public.cincy_voices_public_quotes q
              WHERE q.leader_id = ${sqlUuid(person.leader_id)}
                AND ${quoteWordsSql('q.quote_text')} = ANY (${words})) THEN
    RAISE EXCEPTION 'cv-stage: a quote of participant % is live already; take it down first', ${sqlText(person.participant_id)};
  END IF;
  IF EXISTS (SELECT 1 FROM public.cincy_voices_staged_items s
              WHERE s.item_kind = 'quote' AND s.status = 'staged' AND s.leader_id = ${sqlUuid(person.leader_id)}
                AND ${quoteWordsSql('s.quote_text')} = ANY (${words})) THEN
    RAISE EXCEPTION 'cv-stage: the same words of participant % are staged already; withdraw that quote first', ${sqlText(person.participant_id)};
  END IF;`);
  }
  const rows = person.items.map((item) => `    (${rowSql(plan, person, item, item.item_kind === 'clip' ? playbackOf(item) : null).join(', ')})`);
  lines.push(`  INSERT INTO public.cincy_voices_staged_items
    (${STAGED_COLUMNS.join(', ')})
  VALUES
${rows.join(',\n')};
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> ${sqlInt(person.items.length)} THEN
    RAISE EXCEPTION 'cv-stage: % rows written for participant %, ${person.items.length} planned', v_rows, ${sqlText(person.participant_id)};
  END IF;
  v_total := v_total + v_rows;`);
  for (const item of person.items.filter((entry) => entry.item_kind === 'profile')) {
    lines.push(`  IF (SELECT s.content_sha256 FROM public.cincy_voices_staged_items s WHERE s.id = ${sqlUuid(item.id)})
     IS DISTINCT FROM ${sqlHex64(item.content_sha256)} THEN
    RAISE EXCEPTION 'cv-stage: the database gave the profile of participant % another fingerprint than the plan', ${sqlText(person.participant_id)};
  END IF;`);
  }
  return lines.join('\n');
}

const DECLARE = ['v_rows integer;', 'v_total integer := 0;'];

// The nonce of one person's dry run, made from the plan's, so a proof raised for one person never
// passes for another.
const personNonce = (plan, participantId) => sha256Hex(`${plan.nonce}|${participantId}`).slice(0, 32);

// One person's dry run: their write with stand-in video IDs, in a block that always ends by
// raising its proof, so nothing can persist. Running it makes no outside call. Each person has
// their own, run just before their headshot and video IDs are made (decision 24); the write of a
// whole class in one block is too long to pass through the connector.
export function stageDryRunSql(plan, participantId) {
  checkStagePlan(plan);
  const person = planPerson(plan, participantId);
  const nonce = personNonce(plan, participantId);
  const body = [
    personStatements(plan, person, (item) => dryRunPlayback(plan, item)),
    dryRunRaise(nonce, 'v_total'),
  ].join('\n');
  return { sql: `${doBlock({ declare: DECLARE, body })}\n`, proof: dryRunProof(nonce, person.items.length) };
}

function readBackFor(plan, person) {
  return readBackSql({
    lineExpression: `s.id::text || '|' || s.item_kind || '|' || s.status || '|' || s.content_sha256 || '|'
                   || coalesce(s.mux_playback_id, '-') || '|' || coalesce(s.headshot_path, '-')`,
    from: `public.cincy_voices_staged_items s
         WHERE s.staging_run_id = ${sqlText(plan.run_id)} AND s.participant_id = ${sqlUuid(person.participant_id)}`,
  });
}

// One person's write, with the public video ID made for each clip (playbacks: { item id: ID }).
// Returns { sql, expected }: the block and its read-back as one text, and the read-back it must
// give.
export function stageWriteSql(plan, participantId, playbacks) {
  checkStagePlan(plan);
  const person = planPerson(plan, participantId);
  const playbackOf = (item) => {
    const value = isObject(playbacks) && Object.hasOwn(playbacks, item.id) ? playbacks[item.id] : null;
    if (typeof value !== 'string' || !/^[A-Za-z0-9]{1,128}$/.test(value)) throw refuse(`no public video ID was made for "${item.title}"`);
    return value;
  };
  const lines = person.items.map((item) => [
    item.id, item.item_kind, 'staged', item.content_sha256,
    item.item_kind === 'clip' ? playbackOf(item) : '-',
    item.item_kind === 'headshot' ? item.headshot_path : '-',
  ].join('|'));
  const block = doBlock({ declare: DECLARE, body: personStatements(plan, person, playbackOf) });
  return { sql: `${block}\n${readBackFor(plan, person)}\n`, expected: readBackOf(lines) };
}

// The read-back an undo runs first. It must come back empty: nothing of this person's from this
// run is in the table, so the IDs and file made for them are not in use.
export function stageAbsenceSql(plan, participantId) {
  checkStagePlan(plan);
  return { sql: `${readBackFor(plan, planPerson(plan, participantId))}\n`, expected: EMPTY_READ_BACK };
}

// ---------------------------------------------------------------------------------------------
// Withdrawing staged items (a hold before go-live)
// ---------------------------------------------------------------------------------------------

// The statements that move staged items to withdrawn, with a count. Shared with the go-live.
export function withdrawStatements(ids, reason, by) {
  return `  UPDATE public.cincy_voices_staged_items s
     SET status = 'withdrawn', withdrawn_reason = ${sqlText(reason)}, withdrawn_by = ${sqlText(by)}
   WHERE s.id = ANY (${sqlUuidArray(ids)}) AND s.status = 'staged';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> ${sqlInt(ids.length)} THEN
    RAISE EXCEPTION 'cv-withdraw: % staged items withdrawn, ${ids.length} planned', v_rows;
  END IF;`;
}

// What a withdrawn item leaves outside the database, to be removed once the withdrawal is proved.
export const leftOutside = (row) => ({
  id: row.id,
  item_kind: row.item_kind,
  participant_id: row.participant_id,
  mux_asset_id: row.item_kind === 'clip' ? row.mux_asset_id : null,
  mux_playback_id: row.item_kind === 'clip' ? row.mux_playback_id : null,
  headshot_path: row.item_kind === 'headshot' ? row.headshot_path : null,
});

// itemIds: staged item IDs that are staged now, in the snapshot.
export function buildWithdrawal({ snapshot, itemIds, reason, by, withdrawalId, nonce, createdAt, snapshotSha256 } = {}) {
  requireFreshSnapshot(snapshot, createdAt);
  if (!isUuid(withdrawalId)) throw refuse('buildWithdrawal: the withdrawal needs an id');
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw refuse('buildWithdrawal: the nonce must be 32 hex characters');
  if (!filled(reason) || !filled(by)) throw refuse('a withdrawal needs a reason and who asked for it');
  if (!Array.isArray(itemIds) || itemIds.length === 0) throw refuse('name the staged items to withdraw');
  const rows = new Map(snapshot.public_state.staged.map((row) => [row.id, row]));
  const items = [];
  for (const itemId of new Set(itemIds)) {
    const row = rows.get(itemId);
    if (!row) throw refuse(`${itemId} is not a staged item in this snapshot`);
    if (row.status !== 'staged') throw refuse(`${itemId} is ${row.status}, not staged`);
    items.push(row);
  }
  // At someone's request a clip, a headshot or a quote's words then stay off staging until the
  // owner says they may come back (decision 39). The rules hold no profile back on its own, so a
  // profile comes down at someone's request only with everything of theirs, through a person's
  // takedown. The named form means everything of theirs, and only the takedown tool writes it.
  if (reason.startsWith(`${TAKEDOWN_REASON_PERSON_REQUEST}:`)) {
    throw refuse(`give the reason as plain "${TAKEDOWN_REASON_PERSON_REQUEST}"; to take everything of someone's down, use takedown-plan --person`);
  }
  if (reason === TAKEDOWN_REASON_PERSON_REQUEST && items.some((row) => row.item_kind === 'profile')) {
    throw refuse(`a profile does not come down on its own at someone's request; use takedown-plan --person, which holds everything of theirs back`);
  }
  const notes = [];
  const leaving = new Set(items.map((row) => row.id));
  for (const row of items.filter((entry) => entry.item_kind === 'clip')) {
    const quoting = snapshot.public_state.staged.find((profile) => profile.item_kind === 'profile' && profile.status === 'staged'
      && !leaving.has(profile.id) && profile.evidence?.lead_quote?.format_id === row.format_id);
    if (quoting) notes.push(`"${row.title}" is where a staged profile's lead quote comes from; that profile stays staged with it`);
    const quotes = snapshot.public_state.staged.filter((quote) => quote.item_kind === 'quote' && quote.status === 'staged'
      && !leaving.has(quote.id) && quote.format_id === row.format_id).length;
    if (quotes > 0) notes.push(`"${row.title}" is where ${quotes === 1 ? 'a staged quote comes' : `${quotes} staged quotes come`} from; ${quotes === 1 ? 'it stays' : 'they stay'} staged on ${quotes === 1 ? 'its' : 'their'} own`);
  }
  return {
    kind: WITHDRAWAL_KIND,
    schema_version: PLAN_SCHEMA_VERSION,
    withdrawal_id: withdrawalId,
    created_at: createdAt,
    reason,
    by,
    nonce,
    snapshot: { sha256: snapshotSha256 ?? null, captured_at: snapshot.captured_at },
    items: items.map((row) => ({ ...leftOutside(row), title: row.title ?? null, leader_id: row.leader_id })),
    notes,
  };
}

// The withdrawal as one block, and its read-back. With dryRun the block ends by raising its proof.
export function withdrawalSql(plan, { dryRun = false } = {}) {
  if (!isObject(plan) || plan.kind !== WITHDRAWAL_KIND) throw refuse('not a withdrawal plan');
  const ids = plan.items.map((item) => item.id);
  const body = [runByStatement(plan.created_at), withdrawStatements(ids, plan.reason, plan.by), ...(dryRun ? [dryRunRaise(plan.nonce, 'v_rows')] : [])].join('\n');
  const block = doBlock({ declare: ['v_rows integer;'], body });
  if (dryRun) return { sql: `${block}\n`, proof: dryRunProof(plan.nonce, ids.length) };
  const readBack = readBackSql({
    lineExpression: "s.id::text || '|' || s.status",
    from: `public.cincy_voices_staged_items s WHERE s.id = ANY (${sqlUuidArray(ids)})`,
  });
  return { sql: `${block}\n${readBack}\n`, expected: readBackOf(ids.map((itemId) => `${itemId}|withdrawn`)) };
}
