// The rules that decide who and what may go public: one named case per reason code, and a case for
// each warning that once blocked, showing it no longer does (decisions 34 and 35, 2026-12-05).
// Made-up people, clips and ids only. No files, network or database.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLIP_CODES,
  CLIP_REASONS,
  CLOCK_SKEW_ALLOWED_MS,
  HEADSHOT_CODES,
  HEADSHOT_REASONS,
  PERMISSION_BASIS,
  PERSON_CODES,
  PERSON_REASONS,
  PUBLISH_MAX_SNAPSHOT_AGE_MS,
  TAKEDOWN_REASON_PERSON_REQUEST,
  WARNINGS,
  WARNING_CODES,
  evaluate,
  feedbackFingerprint,
  isEvaluation,
  liveFindings,
  packetItems,
  publishItems,
  validateDecisions,
} from '../scripts/public-2026/lib/eligibility.mjs';
import { CLIP_FINGERPRINT_TAG, QUOTE_FINGERPRINT_TAG, clipFingerprint, clipFingerprintText, quoteFingerprint, quoteFingerprintText } from '../scripts/public-2026/lib/fingerprint.mjs';
import { validateInputs } from '../scripts/public-2026/lib/inputs.mjs';
import { sha256Hex, validateSnapshot } from '../scripts/public-2026/lib/snapshot.mjs';

// ---------------------------------------------------------------------------------------------
// A small made-up world in which everything qualifies. Each test changes one thing.
// ---------------------------------------------------------------------------------------------

const RETURNING = 'a0000000-0000-4000-8000-000000000001'; // has a public 2025 profile
const NEWCOMER = 'a0000000-0000-4000-8000-000000000002'; // new in 2026
const GUEST = 'a0000000-0000-4000-8000-000000000003'; // new in 2026, also on camera in the group clip
const OUTSIDER = 'a0000000-0000-4000-8000-000000000009'; // never in the snapshot
const ROW_RETURNING = 'b0000000-0000-4000-8000-000000000001'; // their private 2026 rows
const ROW_NEWCOMER = 'b0000000-0000-4000-8000-000000000002';
const ROW_GUEST = 'b0000000-0000-4000-8000-000000000003';
const ROW_2025 = 'b0000000-0000-4000-8000-000000000025'; // the returning leader's public profile
const ROW_OTHER_2025 = 'b0000000-0000-4000-8000-000000000026';
const TOPIC = 'c0000000-0000-4000-8000-000000000001';
const COHORT = 'd0000000-0000-4000-8000-000000000001';
const SHOT_NEWCOMER = 'e0000000-0000-4000-8000-000000000002';
const SHOT_GUEST = 'e0000000-0000-4000-8000-000000000003';
const SOURCE = 'f0000000-0000-4000-8000-000000000001';
const ROOT = 'f0000000-0000-4000-8000-0000000000aa';
const HASH = 'ab'.repeat(32);

const SOLO = 'returning-solo-16x9';
const NEW_SOLO = 'newcomer-solo-16x9';
const GROUP = 'returning-group-16x9';

const NOTICE = '2026-11-10T15:00:00Z';
const ACCESS = '2026-11-10T16:00:00Z';
const WINDOW = { start: '2026-11-10T16:00:00Z', end: '2026-11-18T05:00:00Z' };
const CAPTURED = '2026-12-01T12:00:00Z';
const NOW = '2026-12-01T12:05:00Z';
const DECIDED = '2026-12-01T11:00:00Z';
const CONFIRMED = '2026-11-30T15:00:00Z';

const uuid = (n) => `99000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function release(change = {}) {
  return {
    consent_id: uuid(1),
    subject_type: 'participant',
    document_key: 'participant_release',
    document_version: 'v1.5',
    grants: { content_license: true, name_likeness: true, recording: true },
    signed_name: 'Sample Signer',
    signed_at: '2026-09-01T12:00:00Z',
    ...change,
  };
}

function headshotFile(deliverableId, change = {}) {
  return {
    deliverable_id: deliverableId,
    url: `storage://sample-private/${deliverableId}/original.jpg`,
    retouched_url: `storage://sample-private/${deliverableId}/retouched.jpg`,
    retouched_reviewed_at: '2026-10-20T12:00:00Z',
    external_exposure: false,
    superseded_at: null,
    delivered_at: '2026-10-25T12:00:00Z',
    created_at: '2026-10-01T12:00:00Z',
    label: null,
    ...change,
  };
}

function person(id, leaderId, change = {}) {
  return {
    participant_id: id,
    name: 'Sample Person',
    status: 'consented',
    role_title: null,
    company: null,
    has_sign_in: true,
    leader_id: leaderId,
    portal: {
      access_granted_at: ACCESS,
      delivery_permission: true,
      restricted: false,
      review_notified_at: null,
      review_opened_at: '2026-11-11T10:00:00Z',
    },
    match_hint: { confirmed_at: null, confirmed_by: null, method: null, candidate_count: 0 },
    releases: [release()],
    granted: { content_license: true, name_likeness: true },
    revocations: [],
    headshots: [],
    // No delivery notice or review window is needed since 2026-12-05 (decision 35).
    notice_at: null,
    window: null,
    ...change,
  };
}

function clip(formatId, owner, leaderId, change = {}) {
  return {
    format_id: formatId,
    review_version: 'v1',
    manifest_sha256: `manifest-${formatId}`,
    created_at: '2026-10-20T12:00:00Z',
    owner_participant_id: owner,
    leader_id: leaderId,
    moment_id: 'S-SAMPLE-01',
    kind: 'solo',
    aspect: '16x9',
    duration_ms: 60000,
    title: 'Sample portal title',
    holds: [],
    holds_readable: true,
    labels: {
      editorial_acceptance: null,
      stage_state: null,
      finishing: null,
      attendee_delivery_approval: null,
      publication_approval: null,
      publication_approved: null,
      release_state: null,
      caption_delivery: null,
      question_status: null,
    },
    video: { asset_id: `asset-${formatId}`, playback_id: `signed-${formatId}`, policy: 'signed', status: 'ready', review_version: 'v1', sha256: 'aa' },
    captions: { key: `sample/${formatId}.srt`, bytes: 512, sha256: `captions-${formatId}`, mime_type: 'application/x-subrip' },
    source: { source_id: null, root_media_id: null, window: null },
    membership: null,
    parent_review_version: null,
    siblings: [{ format_id: formatId, review_version: 'v1', aspect: '16x9', active: true }],
    edit_jobs: [],
    feedback: [],
    version_window: null,
    ...change,
  };
}

function leader(id, change = {}) {
  return {
    id,
    name: 'Sample Person',
    slug: `sample-${id.slice(-4)}`,
    role: null,
    company: null,
    bio_summary: null,
    hero_quote: null,
    hero_segment_id: null,
    cohort: 'round_two',
    visibility: 'private',
    attached: { segments: 0, segments_public: 0, quotes: 0, thread_items: 0 },
    headshot_path: null,
    ...change,
  };
}

function baseSnapshot() {
  return {
    schema_version: 2,
    kind: 'cv-public-2026-snapshot',
    captured_at: CAPTURED,
    read_only: 'on',
    partial: false,
    database: { role: 'sample', server_version: '17.0' },
    scope: { participants: null },
    event: {
      year: 2026,
      cohort_id: COHORT,
      cohort_slug: 'cincy-voices-2026',
      event_date: '2026-09-30',
      cohort_review_window_days: 5,
      cohort_review_close_at: null,
      window_business_days: 5,
      holidays_through: '2027-07-05',
    },
    people: [
      person(RETURNING, ROW_RETURNING, { match_hint: { confirmed_at: null, confirmed_by: null, method: null, candidate_count: 1 } }),
      person(NEWCOMER, ROW_NEWCOMER, { headshots: [headshotFile(SHOT_NEWCOMER)], releases: [release({ consent_id: uuid(2) })] }),
      person(GUEST, ROW_GUEST, { headshots: [headshotFile(SHOT_GUEST)], releases: [release({ consent_id: uuid(3) })] }),
    ],
    clips: [
      clip(SOLO, RETURNING, ROW_RETURNING),
      clip(NEW_SOLO, NEWCOMER, ROW_NEWCOMER, { moment_id: 'S-NEW-01' }),
      clip(GROUP, RETURNING, ROW_RETURNING, { kind: 'group', moment_id: 'GS-1-RE-01' }),
    ],
    sensitive: { rights_holds: [], operator_boundaries: [], source_bindings: [] },
    site: {
      leaders: [
        leader(ROW_RETURNING),
        leader(ROW_NEWCOMER),
        leader(ROW_GUEST),
        leader(ROW_2025, { cohort: 'round_one', visibility: 'public', attached: { segments: 4, segments_public: 3, quotes: 2, thread_items: 1 } }),
        leader(ROW_OTHER_2025, { cohort: 'round_one', visibility: 'public', attached: { segments: 2, segments_public: 2, quotes: 1, thread_items: 1 } }),
      ],
      topics: [{ id: TOPIC, slug: 'sample-topic', name: 'Sample Topic', sort_order: 1 }],
    },
    public_state: { clips: [], quotes: [], ledger: [], staged: [], go_lives: [] },
  };
}

function baseInputs() {
  const profile = { role: 'Sample Role', company: 'Sample Company', confirmed_at: CONFIRMED };
  return {
    schema_version: 1,
    people: {
      [RETURNING]: { match: { public_leader_id: ROW_2025, confirmed_at: CONFIRMED } },
      [NEWCOMER]: {
        match: { public_leader_id: null, confirmed_at: CONFIRMED },
        profile: { ...profile },
        headshot: { deliverable_id: SHOT_NEWCOMER, use_retouched: true },
      },
      [GUEST]: {
        match: { public_leader_id: null, confirmed_at: CONFIRMED },
        profile: { ...profile },
        headshot: { deliverable_id: SHOT_GUEST, use_retouched: false },
      },
    },
    group_rosters: {
      'GS-1': { participants: [RETURNING, GUEST], others: [{ label: 'Sample Visitor', cleared: true }], confirmed_at: CONFIRMED },
    },
    on_camera_overrides: {},
    confidential_clips: [],
  };
}

// The feedback rows on a version that is active now, as the module picks them.
function currentFeedback(c) {
  const active = new Map(c.siblings.filter((s) => s.active).map((s) => [s.format_id, s.review_version]));
  active.set(c.format_id, c.review_version);
  return c.feedback.filter((row) => active.get(row.format_id) === row.review_version);
}

const seenClip = (c) => ({
  review_version: c.review_version,
  manifest_sha256: c.manifest_sha256,
  captions_sha256: c.captions?.sha256 ?? null,
  video_asset_id: c.video?.asset_id ?? null,
  kind: c.kind,
  duration_ms: c.duration_ms,
  feedback_sha256: feedbackFingerprint(currentFeedback(c)),
  title: 'Approved public title',
  topic_id: TOPIC,
  transcript_sha256: HASH,
  content_sha256: HASH,
});

// The owner approves everything exactly as the snapshot and inputs show it.
function approveAll(snapshot, inputs) {
  const decisions = { schema_version: 1, packet_id: 'sample-packet-1', approved_by: 'Sample Approver', people: {}, clips: {}, headshots: {} };
  for (const p of snapshot.people) {
    const entry = inputs.people[p.participant_id] ?? {};
    if (!entry.match) continue;
    const isNew = entry.match.public_leader_id === null;
    if (isNew && p.leader_id === null) continue;
    decisions.people[p.participant_id] = {
      decision: 'approve',
      decided_at: DECIDED,
      seen: {
        publish_under: isNew ? p.leader_id : entry.match.public_leader_id,
        new_to_site: isNew,
        role: entry.profile?.role ?? null,
        company: entry.profile?.company ?? null,
        content_sha256: HASH,
      },
    };
    const file = entry.headshot ? p.headshots.find((row) => row.deliverable_id === entry.headshot.deliverable_id) : null;
    if (file && (entry.headshot.use_retouched ? file.retouched_url : file.url)) {
      decisions.headshots[p.participant_id] = {
        decision: 'approve',
        decided_at: DECIDED,
        seen: {
          deliverable_id: entry.headshot.deliverable_id,
          use_retouched: entry.headshot.use_retouched,
          file: entry.headshot.use_retouched ? file.retouched_url : file.url,
        },
      };
    }
  }
  for (const c of snapshot.clips) {
    decisions.clips[c.format_id] = { decision: 'approve', decided_at: DECIDED, seen: seenClip(c) };
  }
  return decisions;
}

// `before` changes the facts the owner decides on. `after` changes them once they have decided.
function world({ before = () => {}, after = () => {} } = {}) {
  const snapshot = baseSnapshot();
  const inputs = baseInputs();
  before({ snapshot, inputs });
  const decisions = approveAll(snapshot, inputs);
  const w = { snapshot, inputs, decisions };
  after(w);
  return w;
}

const run = (w, extra = {}) => evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: w.decisions, now: NOW, ...extra });
const judged = (options, extra) => run(world(options), extra);
const personIn = (result, id) => result.people.find((item) => item.participant_id === id);
const clipIn = (result, formatId) => result.clips.find((item) => item.format_id === formatId);
const shotIn = (result, id) => result.headshots.find((item) => item.participant_id === id);
const snapPerson = (snapshot, id) => snapshot.people.find((p) => p.participant_id === id);
const snapClip = (snapshot, formatId) => snapshot.clips.find((c) => c.format_id === formatId);
const snapLeader = (snapshot, id) => snapshot.site.leaders.find((l) => l.id === id);

function ledgerRow(change = {}) {
  return {
    id: uuid(100),
    item_kind: 'clip',
    is_drill: false,
    leader_id: ROW_2025,
    participant_id: RETURNING,
    on_camera_participant_ids: [RETURNING],
    format_id: SOLO,
    review_version: 'v1',
    source_deliverable_id: null,
    mux_asset_id: `asset-${SOLO}`,
    mux_playback_id: 'public-sample',
    public_clip_id: uuid(200),
    public_quote_id: null,
    headshot_path: null,
    content_sha256: HASH,
    permission_basis: PERMISSION_BASIS,
    evidence: {},
    packet_id: 'sample-packet-0',
    approved_by: 'Sample Approver',
    approved_at: '2026-11-20T15:00:00Z',
    go_live_id: uuid(300),
    staged_item_id: uuid(400),
    published_at: '2026-11-20T16:00:00Z',
    published_by: 'Sample Publisher',
    takedown_at: null,
    takedown_reason: null,
    takedown_by: null,
    ...change,
  };
}

function publicClipRow(change = {}) {
  return {
    id: uuid(200),
    ledger_id: uuid(100),
    leader_id: ROW_2025,
    event_year: 2026,
    kind: 'solo',
    title: 'Approved public title',
    duration_ms: 60000,
    mux_playback_id: 'public-sample',
    topic_id: null,
    display_order: 0,
    published_at: '2026-11-20T16:00:00Z',
    transcript_sha256: HASH,
    transcript_chars: 100,
    fingerprint_ok: true,
    ...change,
  };
}

const feedbackRow = (formatId, version, change = {}) => ({
  format_id: formatId, review_version: version, revision: 1, note: 'A sample note.', in_ms: null, out_ms: null, saved_at: '2026-11-12T10:00:00Z', ...change,
});

const editJob = (formatId, state, change = {}) => ({
  job_id: uuid(300), format_id: formatId, parent: 'sample-parent', revision: 1, state, operation: 'remove', attempts: 0,
  created_at: '2026-11-12T12:00:00Z', result_version: null, has_error: false, ...change,
});

function throwsCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------
// The made-up world itself
// ---------------------------------------------------------------------------------------------

test('the made-up world passes the snapshot, inputs and decisions checks', () => {
  const w = world();
  assert.deepEqual(validateSnapshot(w.snapshot), { ok: true, errors: [] });
  assert.deepEqual(validateInputs(w.inputs), { ok: true, errors: [] });
  assert.deepEqual(validateDecisions(w.decisions), { ok: true, errors: [] });
});

test('with nothing wrong, every person, clip and headshot is eligible', () => {
  const result = judged();
  for (const item of [...result.people, ...result.clips, ...result.headshots]) {
    assert.deepEqual(item.reasons, [], JSON.stringify(item.details));
    assert.equal(item.eligible, true);
    assert.equal(item.ready_for_packet, true);
  }
  assert.equal(result.people.length, 3);
  assert.equal(result.clips.length, 3);
  assert.equal(result.headshots.length, 2);
  assert.deepEqual(result.summary.clips, { total: 3, eligible: 3, ready_for_packet: 3, live: 0 });
  assert.deepEqual(result.notes, []);
  // The one warning in this world: a visitor is on camera in the group clip.
  const warned = [...result.people, ...result.clips, ...result.headshots].filter((item) => item.warnings.length > 0);
  assert.deepEqual(warned.map((item) => [item.format_id, item.warnings]), [[GROUP, ['others_on_camera']]]);
});

test('an eligible item carries what the publisher writes to the ledger', () => {
  const result = judged();
  const returning = personIn(result, RETURNING);
  assert.equal(returning.new_to_site, false);
  assert.equal(returning.publish_under, ROW_2025);
  // The owner's own approval, as the owner of the footage, is the basis for everyone (decisions 33 and 34).
  assert.deepEqual(returning.basis, { permission_basis: PERMISSION_BASIS });
  assert.equal(PERMISSION_BASIS, 'owner_approval');
  const newcomer = personIn(result, NEWCOMER);
  assert.equal(newcomer.new_to_site, true);
  assert.equal(newcomer.publish_under, ROW_NEWCOMER);
  assert.deepEqual(newcomer.profile, { role: 'Sample Role', company: 'Sample Company' });
  assert.deepEqual(newcomer.basis, { permission_basis: PERMISSION_BASIS });

  const group = clipIn(result, GROUP);
  assert.equal(group.public_kind, 'group');
  assert.equal(group.family, 'GS-1');
  assert.deepEqual(group.on_camera, [RETURNING, GUEST]);
  assert.deepEqual(group.others, [{ label: 'Sample Visitor', cleared: true }]);
  assert.equal(group.publish_under, ROW_2025);
  assert.deepEqual(group.video, { asset_id: `asset-${GROUP}`, playback_id: `signed-${GROUP}`, policy: 'signed' });
  assert.deepEqual(group.approval, {
    source: 'packet',
    packet_id: 'sample-packet-1',
    approved_by: 'Sample Approver',
    decided_at: DECIDED,
    title: 'Approved public title',
    topic_id: TOPIC,
    transcript_sha256: HASH,
    content_sha256: HASH,
  });
  assert.deepEqual(clipIn(result, SOLO).on_camera, [RETURNING]);
  // Nothing about a review window, or about whether others on camera qualify, is carried any more.
  for (const key of ['window_closed_at', 'on_camera_blocked']) assert.equal(Object.hasOwn(group, key), false, key);

  const shot = shotIn(result, NEWCOMER);
  assert.equal(shot.required, true);
  assert.equal(shot.file, `storage://sample-private/${SHOT_NEWCOMER}/retouched.jpg`);
  assert.equal(shotIn(result, GUEST).file, `storage://sample-private/${SHOT_GUEST}/original.jpg`);
  assert.equal(Object.hasOwn(shot, 'window_closed_at'), false);
});

// ---------------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------------

test('a portal status of declined, withdrawn or one nobody has seen is shown, and holds nothing back', () => {
  for (const status of ['declined', 'withdrawn', 'something-new']) {
    const result = judged({ before: ({ snapshot }) => { snapPerson(snapshot, RETURNING).status = status; } });
    const item = personIn(result, RETURNING);
    assert.deepEqual(item.reasons, [], status);
    assert.equal(item.eligible, true, status);
    assert.deepEqual(item.warnings, ['portal_status'], status);
    assert.match(item.warning_details.portal_status, new RegExp(`"${status}"`), status);
    for (const formatId of [SOLO, GROUP]) assert.deepEqual(clipIn(result, formatId).reasons, [], `${status} ${formatId}`);
  }
  for (const status of ['paid', 'consented', 'onboarded', 'guest']) {
    const result = judged({ before: ({ snapshot }) => { snapPerson(snapshot, RETURNING).status = status; } });
    assert.deepEqual(personIn(result, RETURNING).warnings, [], status);
  }
});

// Decisions 33 and 34 (2026-12-05): the footage is the site owner's, every 2026 clip is cleared for release, and
// no one's approval is needed. A signed release is not required and does not change the basis.
test('no signed release is needed: whatever is or is not signed, the basis is the owner\'s approval', () => {
  const cases = {
    'nothing signed': (p) => { p.releases = []; },
    'only an older version': (p) => { p.releases = [release({ document_version: 'v1.3' })]; },
    'an older version signed after the current one': (p) => {
      p.releases = [release(), release({ consent_id: uuid(8), document_version: 'v1.3', signed_at: '2026-10-01T12:00:00Z' })];
    },
    'the current version, silent on name and likeness': (p) => { delete p.releases[0].grants.name_likeness; },
    'only a business release': (p) => { p.releases[0].subject_type = 'business'; },
    'nothing signed, and the portal\'s own grant check says no': (p) => {
      p.releases = [];
      p.granted = { content_license: false, name_likeness: false };
    },
    'the portal\'s own grant check gave no answer': (p) => { p.granted.content_license = null; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const result = judged({ before: ({ snapshot }) => change(snapPerson(snapshot, RETURNING)) });
    const item = personIn(result, RETURNING);
    assert.deepEqual(item.reasons, [], name);
    assert.equal(item.eligible, true, name);
    assert.deepEqual(item.basis, { permission_basis: PERMISSION_BASIS }, name);
    assert.deepEqual(item.warnings, [], name);
  }
});

test('a signed release that withholds a grant is shown, and holds nothing back', () => {
  const refusing = (grants) => ({ content_license: true, name_likeness: true, recording: true, ...grants });
  const cases = {
    'the content licence is not granted': (p) => { p.releases[0].grants.content_license = false; },
    'name and likeness is not granted': (p) => { p.releases[0].grants.name_likeness = false; },
    'a grant answered with something other than yes': (p) => { p.releases[0].grants.name_likeness = null; },
    'an older version that refuses': (p) => { p.releases = [release({ document_version: 'v1.3', grants: refusing({ name_likeness: false }) })]; },
    'a refusal signed after the current release': (p) => {
      p.releases = [release(), release({ consent_id: uuid(8), signed_at: '2026-10-01T12:00:00Z', grants: refusing({ content_license: false }) })];
    },
    'two signed at the same moment, the refusal listed first': (p) => {
      p.releases = [release({ consent_id: uuid(8), grants: refusing({ content_license: false }) }), release()];
    },
    'two signed at the same moment, the refusal listed last': (p) => {
      p.releases = [release(), release({ consent_id: uuid(8), grants: refusing({ content_license: false }) })];
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const result = judged({ before: ({ snapshot }) => change(snapPerson(snapshot, RETURNING)) });
    const item = personIn(result, RETURNING);
    assert.deepEqual(item.reasons, [], name);
    assert.equal(item.eligible, true, name);
    assert.deepEqual(item.basis, { permission_basis: PERMISSION_BASIS }, name);
    assert.deepEqual(item.warnings, ['release_says_no'], name);
    assert.match(item.warning_details.release_says_no, /does not grant (the content licence|name and likeness)/, name);
    assert.deepEqual(clipIn(result, SOLO).reasons, [], name);
  }
});

test('only the latest signed release is read for that warning, whatever order the rows come in', () => {
  const refusal = { content_license: false, name_likeness: false, recording: true };
  const olderNo = release({ consent_id: uuid(8), document_version: 'v1.3', signed_at: '2026-08-01T12:00:00Z', grants: refusal });
  const newerYes = release({ consent_id: uuid(9), signed_at: '2026-09-15T12:00:00Z' });
  const olderYes = release({ consent_id: uuid(8), signed_at: '2026-08-01T12:00:00Z' });
  const newerNo = release({ consent_id: uuid(9), signed_at: '2026-09-15T12:00:00Z', grants: refusal });
  const warningsFor = (rows) => personIn(judged({ before: ({ snapshot }) => {
    snapPerson(snapshot, RETURNING).releases = rows.map((row) => structuredClone(row));
  } }), RETURNING).warnings;
  for (const rows of [[olderNo, newerYes], [newerYes, olderNo]]) assert.deepEqual(warningsFor(rows), []);
  for (const rows of [[olderYes, newerNo], [newerNo, olderYes]]) assert.deepEqual(warningsFor(rows), ['release_says_no']);
});

test('a written exception or a delivery notice in the inputs file changes nothing', () => {
  const extra = judged({ before: ({ inputs }) => {
    inputs.people[RETURNING].exception = { reference: 'sample-exception-1', recorded_at: CONFIRMED };
    inputs.people[RETURNING].delivery = { notice_at: NOTICE, gmail_message_id: 'sample-message-1', confirmed_at: CONFIRMED };
  } });
  assert.deepEqual(extra, judged());
});

test('a withdrawal on record in the portal is shown, and holds nothing back', () => {
  for (const scope of ['all', 'clips', 'introductions']) {
    const result = judged({ before: ({ snapshot }) => {
      snapPerson(snapshot, RETURNING).revocations = [{ id: uuid(7), scope, received_at: CONFIRMED, honor_by: CONFIRMED, honored_at: null, received_via: null }];
    } });
    const item = personIn(result, RETURNING);
    assert.deepEqual(item.reasons, [], scope);
    assert.deepEqual(item.warnings, ['withdrawal_on_record'], scope);
    assert.match(item.warning_details.withdrawal_on_record, new RegExp(scope));
    for (const formatId of [SOLO, GROUP]) assert.deepEqual(clipIn(result, formatId).reasons, [], `${scope} ${formatId}`);
  }
});

// Since decision 39 a takedown at someone's request holds back what the owner named. A clip or a
// headshot taken down on its own (the bare reason) holds back that item alone until the owner
// records that it may come back (people.<id>.restage), and the person is only flagged. A request
// for everything of theirs (the reason names them) holds back everything of theirs and every clip
// they are in, and voids an approval made before it. DECIDED is 11:00, so a takedown at 11:30 came
// after the decision and one at 10:00 before.
const takenDown = (reason, at, change = {}, restage = null) => judged({ before: ({ snapshot, inputs }) => {
  snapshot.public_state.ledger.push(ledgerRow({ takedown_at: at, takedown_reason: reason, takedown_by: 'Sample Publisher', ...change }));
  if (restage) for (const [id, recordedAt] of Object.entries(restage)) inputs.people[id] = { ...inputs.people[id], restage: { reference: 'owner chat', recorded_at: recordedAt } };
} });

test('a clip taken down at its owner\'s request holds back that clip alone, until the owner says otherwise', () => {
  const after = takenDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T11:30:00Z');
  const solo = clipIn(after, SOLO);
  assert.deepEqual(solo.reasons, ['taken_down_on_request', 'approval_stale']);
  assert.equal(solo.ready_for_packet, false);
  assert.match(solo.details.taken_down_on_request, /2026-12-01\. It is not staged again until the owner says so/);
  // The rest of theirs carries on, and the request is shown.
  const owner = personIn(after, RETURNING);
  assert.deepEqual(owner.reasons, []);
  assert.equal(owner.eligible, true);
  assert.deepEqual(owner.warnings, ['asked_for_takedown', 'taken_down_before']);
  assert.match(owner.warning_details.asked_for_takedown, /2026-12-01/);
  assert.deepEqual(clipIn(after, GROUP).reasons, []);
  assert.deepEqual(clipIn(after, NEW_SOLO).reasons, []);

  const earlier = clipIn(takenDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T10:00:00Z'), SOLO);
  assert.deepEqual(earlier.reasons, ['taken_down_on_request']);
  assert.equal(earlier.ready_for_packet, false);

  // The owner's word, recorded after the request, lets it be staged again. The request stays on show.
  const lifted = takenDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T10:00:00Z', {}, { [RETURNING]: '2026-12-01T10:30:00Z' });
  assert.deepEqual(clipIn(lifted, SOLO).reasons, []);
  assert.deepEqual(personIn(lifted, RETURNING).warnings, ['asked_for_takedown', 'taken_down_before']);
  const liftedThenStale = clipIn(takenDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T11:30:00Z', {}, { [RETURNING]: '2026-12-01T11:45:00Z' }), SOLO);
  assert.deepEqual(liftedThenStale.reasons, ['approval_stale']);
  assert.equal(liftedThenStale.ready_for_packet, true);
  // Recorded before the request, dated in the future, or for someone else, it lifts nothing.
  for (const restage of [{ [RETURNING]: '2026-12-01T09:00:00Z' }, { [RETURNING]: '2026-12-02T09:00:00Z' }, { [GUEST]: '2026-12-01T10:30:00Z' }]) {
    const still = clipIn(takenDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T10:00:00Z', {}, restage), SOLO);
    assert.deepEqual(still.reasons, ['taken_down_on_request'], JSON.stringify(restage));
  }
  // A later request holds it back again.
  const twice = judged({ before: ({ snapshot, inputs }) => {
    snapshot.public_state.ledger.push(ledgerRow({ takedown_at: '2026-12-01T10:00:00Z', takedown_reason: TAKEDOWN_REASON_PERSON_REQUEST, takedown_by: 'Sample Publisher' }));
    snapshot.public_state.ledger.push(ledgerRow({ id: uuid(102), staged_item_id: uuid(402), published_at: '2026-12-01T10:40:00Z', takedown_at: '2026-12-01T10:50:00Z', takedown_reason: TAKEDOWN_REASON_PERSON_REQUEST, takedown_by: 'Sample Publisher' }));
    inputs.people[RETURNING].restage = { reference: 'owner chat', recorded_at: '2026-12-01T10:30:00Z' };
  } });
  assert.deepEqual(clipIn(twice, SOLO).reasons, ['taken_down_on_request']);

  // Any other reason holds back nothing and says nothing about the person.
  const replaced = takenDown('version_replaced', '2026-12-01T11:30:00Z');
  assert.deepEqual(personIn(replaced, RETURNING).reasons, []);
  assert.deepEqual(personIn(replaced, RETURNING).warnings, ['taken_down_before']);
  assert.deepEqual(clipIn(replaced, SOLO).reasons, ['approval_stale']);
  // A drill row never counts against anyone.
  const drill = takenDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T11:30:00Z', { is_drill: true, permission_basis: 'drill' });
  assert.deepEqual(personIn(drill, RETURNING).reasons, []);
  assert.deepEqual(personIn(drill, RETURNING).warnings, []);
  assert.deepEqual(clipIn(drill, SOLO).reasons, []);
});

test('a headshot taken down at their request holds back a headshot of theirs alone', () => {
  const shotDown = (reason, restage = null, change = () => {}) => judged({ before: ({ snapshot, inputs }) => {
    snapshot.public_state.ledger.push(ledgerRow({
      id: uuid(101), item_kind: 'headshot', leader_id: ROW_NEWCOMER, participant_id: NEWCOMER, on_camera_participant_ids: [], format_id: null,
      review_version: null, source_deliverable_id: SHOT_NEWCOMER, mux_asset_id: null, mux_playback_id: null, public_clip_id: null,
      headshot_path: 'sample/random-name.jpg', takedown_at: '2026-12-01T11:30:00Z', takedown_reason: reason, takedown_by: 'Sample Publisher',
    }));
    if (restage) inputs.people[NEWCOMER].restage = { reference: 'owner chat', recorded_at: restage };
    change({ snapshot, inputs });
  } });
  const after = shotDown(TAKEDOWN_REASON_PERSON_REQUEST);
  const shot = shotIn(after, NEWCOMER);
  assert.deepEqual(shot.reasons, ['taken_down_on_request', 'approval_stale']);
  assert.equal(shot.ready_for_packet, false);
  assert.match(shot.details.taken_down_on_request, /2026-12-01\. None is staged again until the owner says so/);
  // Someone new needs a headshot, so that waits too, and nothing else of theirs does.
  const person = personIn(after, NEWCOMER);
  assert.deepEqual(person.reasons, ['no_headshot']);
  assert.match(person.details.no_headshot, /taken down at their request/);
  assert.equal(person.ready_for_packet, true);
  assert.deepEqual(person.warnings, ['asked_for_takedown', 'taken_down_before']);
  assert.deepEqual(clipIn(after, NEW_SOLO).reasons, ['owner_not_eligible']);
  assert.equal(clipIn(after, NEW_SOLO).ready_for_packet, true);
  // Another file of theirs is held back the same way.
  const other = shotDown(TAKEDOWN_REASON_PERSON_REQUEST, null, ({ snapshot, inputs }) => {
    snapPerson(snapshot, NEWCOMER).headshots.push(headshotFile(uuid(78)));
    inputs.people[NEWCOMER].headshot.deliverable_id = uuid(78);
  });
  assert.ok(shotIn(other, NEWCOMER).reasons.includes('taken_down_on_request'));
  // Their word, recorded after the request, lifts it.
  assert.deepEqual(shotIn(shotDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T11:45:00Z'), NEWCOMER).reasons, ['approval_stale']);
  assert.ok(shotIn(shotDown(TAKEDOWN_REASON_PERSON_REQUEST, '2026-12-01T11:00:00Z'), NEWCOMER).reasons.includes('taken_down_on_request'));
  // Any other reason holds nothing back.
  assert.deepEqual(shotIn(shotDown('owner decision'), NEWCOMER).reasons, ['approval_stale']);
});

test('a request for everything of theirs holds back everything of theirs and every clip they are in', () => {
  const all = `${TAKEDOWN_REASON_PERSON_REQUEST}:${RETURNING}`;
  const after = personIn(takenDown(all, '2026-12-01T11:30:00Z'), RETURNING);
  assert.deepEqual(after.reasons, ['asked_for_takedown', 'approval_stale']);
  assert.equal(after.ready_for_packet, false);
  assert.match(after.details.asked_for_takedown, /They asked on 2026-12-01 for everything of theirs to be taken down\. Nothing of theirs is staged again until the owner says so/);
  assert.match(after.details.approval_stale, /asked for everything of theirs to be taken down after this decision/);
  assert.deepEqual(after.warnings, ['asked_for_takedown', 'taken_down_before']);
  const clips = takenDown(all, '2026-12-01T11:30:00Z');
  assert.deepEqual(clipIn(clips, SOLO).reasons, ['owner_not_eligible', 'taken_down_on_request', 'approval_stale']);
  assert.deepEqual(clipIn(clips, GROUP).reasons, ['owner_not_eligible']);
  assert.equal(clipIn(clips, GROUP).ready_for_packet, false);

  const earlier = personIn(takenDown(all, '2026-12-01T10:00:00Z'), RETURNING);
  assert.deepEqual(earlier.reasons, ['asked_for_takedown']);
  assert.equal(earlier.ready_for_packet, false);

  // The owner's word, recorded after the request, lets them be staged again. It stays on show.
  const lifted = personIn(takenDown(all, '2026-12-01T10:00:00Z', {}, { [RETURNING]: '2026-12-01T10:30:00Z' }), RETURNING);
  assert.deepEqual(lifted.reasons, []);
  assert.deepEqual(lifted.warnings, ['asked_for_takedown', 'taken_down_before']);
  const liftedThenStale = personIn(takenDown(all, '2026-12-01T11:30:00Z', {}, { [RETURNING]: '2026-12-01T11:45:00Z' }), RETURNING);
  assert.deepEqual(liftedThenStale.reasons, ['approval_stale']);
  assert.equal(liftedThenStale.ready_for_packet, true);
  // Recorded before the request, or dated in the future, it lifts nothing.
  for (const recordedAt of ['2026-12-01T09:00:00Z', '2026-12-02T09:00:00Z']) {
    const still = personIn(takenDown(all, '2026-12-01T10:00:00Z', {}, { [RETURNING]: recordedAt }), RETURNING);
    assert.deepEqual(still.reasons, ['asked_for_takedown'], recordedAt);
  }

  // The reason can name someone other than the clip's owner. Their request holds back the clip it
  // took down, their own items, and every clip they are on camera in, whoever owns it.
  const named = takenDown(`${TAKEDOWN_REASON_PERSON_REQUEST}:${GUEST}`, '2026-12-01T11:30:00Z');
  assert.deepEqual(personIn(named, GUEST).reasons, ['asked_for_takedown', 'approval_stale']);
  assert.deepEqual(personIn(named, GUEST).warnings, ['asked_for_takedown']);
  assert.deepEqual(personIn(named, RETURNING).reasons, []);
  assert.deepEqual(personIn(named, RETURNING).warnings, ['taken_down_before']);
  assert.deepEqual(clipIn(named, SOLO).reasons, ['taken_down_on_request', 'approval_stale']);
  assert.equal(clipIn(named, SOLO).ready_for_packet, false);
  assert.ok(clipIn(named, GROUP).reasons.includes('on_camera_asked_for_takedown'), clipIn(named, GROUP).reasons.join());
  assert.match(clipIn(named, GROUP).details.on_camera_asked_for_takedown, /Someone in it asked for everything of theirs to be taken down/);
  const namedLifted = takenDown(`${TAKEDOWN_REASON_PERSON_REQUEST}:${GUEST}`, '2026-12-01T11:30:00Z', {}, { [GUEST]: '2026-12-01T11:45:00Z' });
  assert.deepEqual(clipIn(namedLifted, SOLO).reasons, ['approval_stale']);
  assert.ok(!clipIn(namedLifted, GROUP).reasons.includes('on_camera_asked_for_takedown'));
  // The clip owner's word does not lift a request someone else made.
  const ownerSaid = takenDown(`${TAKEDOWN_REASON_PERSON_REQUEST}:${GUEST}`, '2026-12-01T11:30:00Z', {}, { [RETURNING]: '2026-12-01T11:45:00Z' });
  assert.ok(clipIn(ownerSaid, SOLO).reasons.includes('taken_down_on_request'));
  // A name that cannot be read counts against the clip's owner, as a request for everything.
  const unreadable = takenDown(`${TAKEDOWN_REASON_PERSON_REQUEST}:someone`, '2026-12-01T11:30:00Z');
  assert.deepEqual(personIn(unreadable, RETURNING).reasons, ['asked_for_takedown', 'approval_stale']);
});

test('person match_unconfirmed: the owner has not said whether they have a 2025 profile', () => {
  const result = judged({ before: ({ inputs }) => { delete inputs.people[RETURNING].match; } });
  const item = personIn(result, RETURNING);
  assert.ok(item.reasons.includes('match_unconfirmed'));
  assert.equal(item.new_to_site, null);
  assert.equal(item.publish_under, null);
  assert.equal(item.ready_for_packet, false);
  // Someone the inputs file does not mention at all.
  const absent = judged({ before: ({ inputs }) => { delete inputs.people[NEWCOMER]; } });
  assert.ok(personIn(absent, NEWCOMER).reasons.includes('match_unconfirmed'));
});

test('person leader_row_unusable: the row to publish under cannot be used', () => {
  const cases = {
    'a new person with no row': ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).leader_id = null; snapClip(snapshot, NEW_SOLO).owner_participant_id = RETURNING; snapClip(snapshot, NEW_SOLO).leader_id = ROW_RETURNING; },
    'a new person whose row is not in the snapshot': ({ snapshot }) => { snapshot.site.leaders = snapshot.site.leaders.filter((l) => l.id !== ROW_NEWCOMER); },
    'a new person whose row is in the test group': ({ snapshot }) => { snapLeader(snapshot, ROW_NEWCOMER).cohort = 'test'; },
    'a new person whose row is a 2025 one': ({ snapshot }) => { snapLeader(snapshot, ROW_NEWCOMER).cohort = 'round_one'; },
    'a new person whose row already has something attached': ({ snapshot }) => { snapLeader(snapshot, ROW_NEWCOMER).attached.quotes = 1; },
  };
  for (const [name, before] of Object.entries(cases)) {
    assert.ok(personIn(judged({ before }), NEWCOMER).reasons.includes('leader_row_unusable'), name);
  }
  const returning = {
    'the matched profile is not in the snapshot': ({ inputs }) => { inputs.people[RETURNING].match.public_leader_id = uuid(55); },
    'the matched profile is not a 2025 one': ({ snapshot }) => { snapLeader(snapshot, ROW_2025).cohort = 'round_two'; },
    'the matched profile is not public': ({ snapshot }) => { snapLeader(snapshot, ROW_2025).visibility = 'private'; },
    'matched to their own private 2026 row': ({ inputs }) => { inputs.people[RETURNING].match.public_leader_id = ROW_RETURNING; },
    'their separate 2026 row is public too': ({ snapshot }) => { snapLeader(snapshot, ROW_RETURNING).visibility = 'public'; },
  };
  for (const [name, before] of Object.entries(returning)) {
    assert.ok(personIn(judged({ before }), RETURNING).reasons.includes('leader_row_unusable'), name);
  }
});

test('person leader_row_unusable: two people cannot point at one profile', () => {
  const result = judged({ before: ({ inputs }) => { inputs.people[NEWCOMER].match.public_leader_id = ROW_2025; } });
  assert.ok(personIn(result, RETURNING).reasons.includes('leader_row_unusable'));
  assert.ok(personIn(result, NEWCOMER).reasons.includes('leader_row_unusable'));
  assert.deepEqual(personIn(result, GUEST).reasons, []);
});

// Decision 35 (2026-12-05): everything is staged privately and goes live only when the owner approves
// it, so nobody waits out a review window and no delivery notice or portal access is needed.
test('nothing waits on a delivery notice, portal access or a review window', () => {
  const openWindow = { start: '2026-11-28T16:00:00Z', end: '2026-12-05T05:00:00Z' };
  const cases = {
    'no sign-in': ({ snapshot }) => { snapPerson(snapshot, RETURNING).has_sign_in = false; },
    'access never switched on': ({ snapshot }) => { snapPerson(snapshot, RETURNING).portal.access_granted_at = null; },
    'a review window that is still open': ({ snapshot }) => {
      Object.assign(snapPerson(snapshot, RETURNING), { notice_at: '2026-11-28T15:00:00Z', window: { ...openWindow } });
      for (const formatId of [SOLO, GROUP]) snapClip(snapshot, formatId).version_window = { ...openWindow };
    },
    'a version re-cut after delivery, its own window still open': ({ snapshot }) => {
      Object.assign(snapPerson(snapshot, RETURNING), { notice_at: NOTICE, window: { ...WINDOW } });
      snapClip(snapshot, GROUP).version_window = { ...WINDOW };
      Object.assign(snapClip(snapshot, SOLO), { created_at: '2026-11-28T12:00:00Z', version_window: { start: '2026-11-28T12:00:00Z', end: '2026-12-05T05:00:00Z' } });
    },
    'the class review period still open': ({ snapshot }) => { snapshot.event.cohort_review_close_at = '2026-12-20T05:00:00Z'; },
    'the portal set to another number of review days': ({ snapshot }) => { snapshot.event.cohort_review_window_days = 7; },
  };
  for (const [name, before] of Object.entries(cases)) {
    const result = judged({ before });
    assert.deepEqual(personIn(result, RETURNING).reasons, [], name);
    assert.deepEqual(personIn(result, RETURNING).warnings, [], name);
    for (const formatId of [SOLO, GROUP]) assert.deepEqual(clipIn(result, formatId).reasons, [], `${name} ${formatId}`);
    assert.deepEqual(result.notes, [], name);
  }
});

test('a review marked restricted in the portal is shown, and holds nothing back', () => {
  const result = judged({ before: ({ snapshot }) => {
    snapPerson(snapshot, RETURNING).portal.restricted = true;
  } });
  assert.deepEqual(personIn(result, RETURNING).reasons, []);
  assert.deepEqual(personIn(result, RETURNING).warnings, ['review_restricted']);
  assert.deepEqual(clipIn(result, SOLO).reasons, []);
});

test('person profile_incomplete: new in 2026 with no confirmed role and company', () => {
  const result = judged({ before: ({ inputs }) => { delete inputs.people[NEWCOMER].profile; } });
  assert.deepEqual(personIn(result, NEWCOMER).reasons, ['profile_incomplete']);
  assert.equal(personIn(result, NEWCOMER).profile, null);
  // A returning leader keeps their public role and company, so none is needed here.
  assert.deepEqual(personIn(result, RETURNING).reasons, []);
  assert.equal(personIn(result, RETURNING).profile, null);
  // Role and company confirmed only after the owner decided: they have not seen them.
  const late = judged({
    before: ({ inputs }) => { delete inputs.people[NEWCOMER].profile; },
    after: ({ inputs }) => { inputs.people[NEWCOMER].profile = { role: 'Sample Role', company: 'Sample Company', confirmed_at: CONFIRMED }; },
  });
  assert.deepEqual(personIn(late, NEWCOMER).reasons, ['approval_stale']);
});

test('person no_headshot: new in 2026 with none chosen, an unusable one, or one not approved yet', () => {
  const noneChosen = judged({ before: ({ inputs }) => { delete inputs.people[NEWCOMER].headshot; } });
  assert.deepEqual(personIn(noneChosen, NEWCOMER).reasons, ['no_headshot']);
  assert.equal(personIn(noneChosen, NEWCOMER).ready_for_packet, false);
  assert.equal(shotIn(noneChosen, NEWCOMER), undefined);

  const unusable = judged({ before: ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].superseded_at = CONFIRMED; } });
  assert.deepEqual(personIn(unusable, NEWCOMER).reasons, ['no_headshot']);
  assert.equal(personIn(unusable, NEWCOMER).ready_for_packet, false);

  const held = judged({ after: ({ decisions }) => { decisions.headshots[NEWCOMER].decision = 'hold'; } });
  assert.deepEqual(personIn(held, NEWCOMER).reasons, ['no_headshot']);
  assert.equal(personIn(held, NEWCOMER).ready_for_packet, true);

  // A returning leader needs no 2026 headshot.
  assert.deepEqual(personIn(noneChosen, RETURNING).reasons, []);
});

test('person approval_stale: the match, role or company changed after the decision, or the packet did', () => {
  const cases = {
    'matched to another profile': ({ inputs }) => { inputs.people[RETURNING].match.public_leader_id = ROW_OTHER_2025; },
    'the packet reader marked it stale': ({ decisions }) => { decisions.people[RETURNING].stale = true; },
  };
  for (const [name, after] of Object.entries(cases)) {
    const item = personIn(judged({ after }), RETURNING);
    assert.deepEqual(item.reasons, ['approval_stale'], name);
    assert.equal(item.ready_for_packet, true, name);
  }
  const role = personIn(judged({ after: ({ inputs }) => { inputs.people[NEWCOMER].profile.role = 'Another Role'; } }), NEWCOMER);
  assert.deepEqual(role.reasons, ['approval_stale']);
  const company = personIn(judged({ after: ({ inputs }) => { inputs.people[NEWCOMER].profile.company = 'Another Company'; } }), NEWCOMER);
  assert.deepEqual(company.reasons, ['approval_stale']);
  // Was new, is now matched to a 2025 profile.
  const flipped = personIn(judged({ after: ({ inputs }) => { inputs.people[NEWCOMER].match.public_leader_id = ROW_OTHER_2025; } }), NEWCOMER);
  assert.deepEqual(flipped.reasons, ['approval_stale']);
});

test('person not_approved: no packet decision, a hold, or a decision dated in the future', () => {
  const w = world();
  const undecided = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  for (const id of [RETURNING, NEWCOMER, GUEST]) {
    const item = personIn(undecided, id);
    assert.ok(item.reasons.includes('not_approved'), id);
    assert.equal(item.eligible, false);
    assert.equal(item.ready_for_packet, true);
    assert.equal(item.approval, null);
  }
  assert.deepEqual(personIn(undecided, RETURNING).reasons, ['not_approved']);
  assert.deepEqual(personIn(undecided, NEWCOMER).reasons, ['no_headshot', 'not_approved']);

  const held = judged({ after: ({ decisions }) => { decisions.people[RETURNING].decision = 'hold'; } });
  assert.deepEqual(personIn(held, RETURNING).reasons, ['not_approved']);
  assert.match(personIn(held, RETURNING).details.not_approved, /Held/);

  const future = judged({ after: ({ decisions }) => { decisions.people[RETURNING].decided_at = '2026-12-01T13:00:00Z'; } });
  assert.deepEqual(personIn(future, RETURNING).reasons, ['not_approved']);
  const skew = new Date(Date.parse(NOW) + CLOCK_SKEW_ALLOWED_MS).toISOString().replace('.000Z', 'Z');
  const withinSkew = judged({ after: ({ decisions }) => { decisions.people[RETURNING].decided_at = skew; } });
  assert.deepEqual(personIn(withinSkew, RETURNING).reasons, []);
});

// ---------------------------------------------------------------------------------------------
// Clips
// ---------------------------------------------------------------------------------------------

test('clip owner_not_eligible: its owner fails a rule that is not a decision', () => {
  const result = judged({ before: ({ inputs }) => { delete inputs.people[RETURNING].match; } });
  for (const formatId of [SOLO, GROUP]) {
    assert.deepEqual(clipIn(result, formatId).reasons, ['owner_not_eligible'], formatId);
    assert.equal(clipIn(result, formatId).ready_for_packet, false);
    assert.match(clipIn(result, formatId).details.owner_not_eligible, /match_unconfirmed/);
  }
  assert.deepEqual(clipIn(result, NEW_SOLO).reasons, []);
});

test('clip owner_not_eligible: an owner who only waits on approval does not keep the clip out of a packet', () => {
  const result = judged({ after: ({ decisions }) => { decisions.people[RETURNING].decision = 'hold'; } });
  const item = clipIn(result, SOLO);
  assert.deepEqual(item.reasons, ['owner_not_eligible']);
  assert.equal(item.eligible, false);
  assert.equal(item.ready_for_packet, true);
});

test('clip leader_row_mismatch: the portal files it under another profile row', () => {
  const result = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).leader_id = ROW_GUEST; } });
  assert.deepEqual(clipIn(result, SOLO).reasons, ['leader_row_mismatch']);
  assert.equal(clipIn(result, SOLO).ready_for_packet, false);
});

test('clip version_changed: the portal made another version active after the approval', () => {
  const result = judged({ after: ({ snapshot }) => {
    const c = snapClip(snapshot, SOLO);
    c.review_version = 'v2';
    c.video.review_version = 'v2';
    c.siblings = [{ format_id: SOLO, review_version: 'v1', aspect: '16x9', active: false }, { format_id: SOLO, review_version: 'v2', aspect: '16x9', active: true }];
  } });
  const item = clipIn(result, SOLO);
  assert.deepEqual(item.reasons, ['version_changed']);
  assert.match(item.details.version_changed, /v1.*v2/);
  assert.equal(item.eligible, false);
  // It can come back in a new packet.
  assert.equal(item.ready_for_packet, true);
});

test('clip version_changed: an approved clip with no active landscape version left', () => {
  const result = judged({ after: ({ snapshot }) => { snapshot.clips = snapshot.clips.filter((c) => c.format_id !== SOLO); } });
  const item = clipIn(result, SOLO);
  assert.equal(item.in_snapshot, false);
  assert.deepEqual(item.reasons, ['version_changed']);
  assert.equal(item.eligible, false);
  assert.equal(item.ready_for_packet, false);
  assert.equal(result.clips.length, 3);
});

test('a hold note in the portal, or notes that cannot be read, are shown and hold nothing back', () => {
  const noted = clipIn(judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).holds = ['Check the ending', 'Check the caption']; } }), SOLO);
  assert.deepEqual(noted.reasons, []);
  assert.equal(noted.eligible, true);
  assert.deepEqual(noted.warnings, ['open_hold']);
  assert.match(noted.warning_details.open_hold, /2 hold notes/);
  // The words of a hold note stay in the snapshot. They are not copied into the result.
  assert.doesNotMatch(JSON.stringify(noted), /Check the ending/);
  const unreadable = clipIn(judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).holds_readable = false; } }), SOLO);
  assert.deepEqual(unreadable.reasons, []);
  assert.deepEqual(unreadable.warnings, ['open_hold']);
});

// An open edit request is shown and holds nothing back. Which requests count as open is still
// worked out with care, so the owner sees the right ones.
const editWarnings = (before) => {
  const item = clipIn(judged({ before }), SOLO);
  assert.deepEqual(item.reasons, []);
  return item.warnings;
};

test('open edit request: queued, rendering, needs detail, retrying or awaiting clarification', () => {
  for (const state of ['queued', 'rendering', 'needs_detail', 'retry', 'clarify']) {
    assert.deepEqual(editWarnings(({ snapshot }) => { snapClip(snapshot, SOLO).edit_jobs = [editJob(SOLO, state)]; }), ['open_edit_request'], `job ${state}`);
  }
});

test('open edit request: a state nobody has seen counts as open', () => {
  for (const state of ['paused', 'READY', '']) {
    assert.deepEqual(editWarnings(({ snapshot }) => { snapClip(snapshot, SOLO).edit_jobs = [editJob(SOLO, state || 'unheard-of')]; }), ['open_edit_request'], state);
  }
});

test('open edit request: ready is closed only when its result is the active version', () => {
  const ready = (result) => editWarnings(({ snapshot }) => { snapClip(snapshot, SOLO).edit_jobs = [editJob(SOLO, 'ready', { result_version: result })]; });
  assert.deepEqual(ready('v1'), []);
  assert.deepEqual(ready('v0'), ['open_edit_request']);
  assert.deepEqual(ready(null), ['open_edit_request']);
});

test('open edit request: acknowledged and superseded requests are closed', () => {
  for (const state of ['acknowledged', 'superseded']) {
    assert.deepEqual(editWarnings(({ snapshot }) => { snapClip(snapshot, SOLO).edit_jobs = [editJob(SOLO, state)]; }), [], state);
  }
});

test('open edit request: a request on the vertical version of the same moment counts too', () => {
  const vertical = 'returning-solo-9x16';
  const withSibling = (job) => editWarnings(({ snapshot }) => {
    const c = snapClip(snapshot, SOLO);
    c.siblings.push({ format_id: vertical, review_version: 'v3', aspect: '9x16', active: true });
    c.edit_jobs = [job];
  });
  assert.deepEqual(withSibling(editJob(vertical, 'clarify')), ['open_edit_request']);
  assert.deepEqual(withSibling(editJob(vertical, 'ready', { result_version: 'v3' })), []);
  assert.deepEqual(withSibling(editJob(vertical, 'ready', { result_version: 'v1' })), ['open_edit_request']);
});

test('feedback on the current version is shown and counted, and needs no tick from the owner', () => {
  const withNote = { before: ({ snapshot }) => { snapClip(snapshot, SOLO).feedback = [feedbackRow(SOLO, 'v1')]; } };
  const item = clipIn(judged(withNote), SOLO);
  assert.deepEqual(item.reasons, []);
  assert.equal(item.eligible, true);
  assert.deepEqual(item.warnings, ['feedback_on_clip']);
  assert.match(item.warning_details.feedback_on_clip, /^1 note on the current version/);
  assert.deepEqual(item.feedback, { current: 1, earlier: 0, sha256: feedbackFingerprint([feedbackRow(SOLO, 'v1')]) });
  // A note added, or changed, after the owner decided does not void their approval.
  const later = clipIn(judged({ ...withNote, after: ({ snapshot }) => {
    snapClip(snapshot, SOLO).feedback.push(feedbackRow(SOLO, 'v1', { revision: 2, note: 'Please do not use this one.', saved_at: '2026-12-01T11:30:00Z' }));
  } }), SOLO);
  assert.deepEqual(later.reasons, []);
  assert.match(later.warning_details.feedback_on_clip, /^2 notes/);
  // The words of a note are not copied into the result.
  assert.doesNotMatch(JSON.stringify(later), /Please do not use this one/);
  const edited = clipIn(judged({ ...withNote, after: ({ snapshot }) => { snapClip(snapshot, SOLO).feedback[0].note = 'A different note.'; } }), SOLO);
  assert.deepEqual(edited.reasons, []);
  // Before any packet, feedback does not stand in the way of one.
  const w = world(withNote);
  const undecided = clipIn(evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW }), SOLO);
  assert.deepEqual(undecided.reasons, ['owner_not_eligible', 'not_approved']);
  assert.equal(undecided.ready_for_packet, true);
});

test('feedback on the vertical version counts as current, feedback on an older version is counted apart', () => {
  const vertical = 'returning-solo-9x16';
  const sibling = clipIn(judged({ before: ({ snapshot }) => {
    const c = snapClip(snapshot, SOLO);
    c.siblings.push({ format_id: vertical, review_version: 'v3', aspect: '9x16', active: true });
    c.feedback = [feedbackRow(vertical, 'v3')];
  } }), SOLO);
  assert.deepEqual(sibling.warnings, ['feedback_on_clip']);
  assert.equal(sibling.feedback.current, 1);

  const older = clipIn(judged({ before: ({ snapshot }) => {
    const c = snapClip(snapshot, SOLO);
    c.siblings.unshift({ format_id: SOLO, review_version: 'v0', aspect: '16x9', active: false });
    c.feedback = [feedbackRow(SOLO, 'v0')];
  } }), SOLO);
  assert.deepEqual(older.reasons, []);
  assert.deepEqual(older.warnings, ['earlier_feedback']);
  assert.deepEqual([older.feedback.current, older.feedback.earlier], [0, 1]);
});

test('clip approval_stale: taken down after the owner approved it, it stays down until they approve it again', () => {
  const down = (at) => judged({ before: ({ snapshot }) => {
    snapshot.public_state.ledger.push(ledgerRow({ takedown_at: at, takedown_reason: 'sample_reason', takedown_by: 'Sample Publisher' }));
  } });
  const after = clipIn(down('2026-12-01T11:30:00Z'), SOLO);
  assert.deepEqual(after.reasons, ['approval_stale']);
  assert.match(after.details.approval_stale, /taken down after the decision/);
  assert.equal(after.ready_for_packet, true);
  assert.deepEqual(after.warnings, ['taken_down_before']);
  // Approved again after the takedown, it may go back up.
  const earlier = clipIn(down('2026-12-01T10:00:00Z'), SOLO);
  assert.deepEqual(earlier.reasons, []);
  assert.deepEqual(earlier.warnings, ['taken_down_before']);
  // Only that clip: its owner's other clips are not held back.
  assert.deepEqual(clipIn(down('2026-12-01T11:30:00Z'), GROUP).reasons, []);
});

const boundary = (change = {}) => ({
  alias_id: uuid(400), participant_id: OUTSIDER, leader_id: ROW_OTHER_2025, source_id: SOURCE, root_media_id: ROOT,
  sensitive_start_ms: 90000, sensitive_end_ms: 95000, prior_drop_start_ms: 20000, prior_drop_end_ms: 21000,
  basis: 'sample basis', recorded_at: '2026-11-02T10:00:00Z', revoked_at: null, ...change,
});
const rightsHold = (change = {}) => ({
  id: uuid(500), item_id: 'sample-item', leader_id: ROW_OTHER_2025, root_media_id: ROOT, start_ms: 90000, end_ms: 95000,
  reason: 'sample reason', sensitive: true, created_at: '2025-10-01T10:00:00Z', ...change,
});
const binding = (change = {}) => ({ source_id: SOURCE, root_media_id: ROOT, root_offset_ms: 0, verified_at: '2026-11-01T10:00:00Z', revoked_at: null, ...change });
const fromSource = (start, end) => ({ source_id: SOURCE, root_media_id: null, window: start === null ? null : { start_ms: start, end_ms: end, basis: 'sample' } });

// A recorded sensitive range is shown to the owner and never holds a clip back (decision 34). Where it
// applies is still worked out with care, so they see the right ones.
test('sensitive range: a clip that overlaps a recorded boundary on its own recording is flagged', () => {
  const at = (start, end, sensitive = { operator_boundaries: [boundary()] }) => clipIn(judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).source = fromSource(start, end);
    Object.assign(snapshot.sensitive, sensitive);
  } }), SOLO);
  const overlapping = at(94000, 120000);
  assert.deepEqual(overlapping.warnings, ['sensitive_range']);
  assert.deepEqual(overlapping.reasons, []);
  assert.equal(overlapping.eligible, true);
  assert.match(overlapping.warning_details.sensitive_range, /overlaps a recorded sensitive range/);
  // Touching the edge is not overlapping.
  assert.deepEqual(at(95000, 120000).warnings, []);
  assert.deepEqual(at(30000, 90000).warnings, []);
  // The earlier dropped range counts as well.
  assert.deepEqual(at(20500, 30000).warnings, ['sensitive_range']);
  // A boundary that was withdrawn does not.
  assert.deepEqual(at(94000, 120000, { operator_boundaries: [boundary({ revoked_at: CONFIRMED })] }).warnings, []);
});

test('sensitive range: a rights hold on the root recording reaches the clip through its source', () => {
  const at = (start, end, offset = 0, change = {}) => clipIn(judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).source = fromSource(start, end);
    snapshot.sensitive.rights_holds = [rightsHold()];
    snapshot.sensitive.source_bindings = [binding({ root_offset_ms: offset, ...change })];
  } }), SOLO).warnings;
  assert.deepEqual(at(94000, 120000), ['sensitive_range']);
  assert.deepEqual(at(96000, 120000), []);
  // The source starts 80 seconds into the root, so 12 to 20 seconds of it is 92 to 100 of the root.
  assert.deepEqual(at(12000, 20000, 80000), ['sensitive_range']);
  assert.deepEqual(at(16000, 20000, 80000), []);
  // A link that was withdrawn still says which recording it is, but not where.
  assert.deepEqual(at(96000, 120000, 0, { revoked_at: CONFIRMED }), ['sensitive_range']);
});

test('sensitive range: on a recording with a range, a clip with no known place is flagged', () => {
  const unplaced = clipIn(judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).source = fromSource(null);
    snapshot.sensitive.operator_boundaries = [boundary()];
  } }), SOLO);
  assert.deepEqual(unplaced.warnings, ['sensitive_range']);
  assert.deepEqual(unplaced.reasons, []);
  assert.match(unplaced.warning_details.sensitive_range, /place in that recording is not on record/);

  const garbled = clipIn(judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).source = { source_id: SOURCE, root_media_id: null, window: { start_ms: '94000', end_ms: null, basis: 'sample' } };
    snapshot.sensitive.operator_boundaries = [boundary()];
  } }), SOLO);
  assert.deepEqual(garbled.warnings, ['sensitive_range']);

  const namedRoot = clipIn(judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).source = { source_id: null, root_media_id: ROOT, window: { start_ms: 94000, end_ms: 99000, basis: 'sample' } };
    snapshot.sensitive.rights_holds = [rightsHold()];
  } }), SOLO);
  assert.deepEqual(namedRoot.warnings, ['sensitive_range']);
});

test('sensitive range: the verified place of a clip in its source is checked too', () => {
  const item = clipIn(judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).membership = { source_id: SOURCE, start_ms: 94000, end_ms: 99000, verified_at: CONFIRMED, revoked_at: null };
    snapshot.sensitive.operator_boundaries = [boundary()];
  } }), SOLO);
  assert.deepEqual(item.warnings, ['sensitive_range']);
  assert.deepEqual(item.reasons, []);
});

test('sensitive range: with no recording on record, only a range against someone in the clip is flagged', () => {
  const stranger = clipIn(judged({ before: ({ snapshot }) => { snapshot.sensitive.operator_boundaries = [boundary()]; } }), SOLO);
  assert.deepEqual(stranger.warnings, []);

  const samePerson = judged({ before: ({ snapshot }) => { snapshot.sensitive.operator_boundaries = [boundary({ participant_id: RETURNING })]; } });
  assert.deepEqual(clipIn(samePerson, SOLO).warnings, ['sensitive_range']);
  assert.deepEqual(clipIn(samePerson, SOLO).reasons, []);
  assert.match(clipIn(samePerson, SOLO).warning_details.sensitive_range, /recorded against someone in it/);
  assert.deepEqual(clipIn(samePerson, NEW_SOLO).warnings, []);

  const sameRow = judged({ before: ({ snapshot }) => { snapshot.sensitive.rights_holds = [rightsHold({ leader_id: ROW_RETURNING })]; } });
  assert.deepEqual(clipIn(sameRow, SOLO).warnings, ['sensitive_range']);
});

test('sensitive range: a range against the 2025 profile someone is matched to counts as theirs', () => {
  const hold = rightsHold({ leader_id: ROW_2025, root_media_id: uuid(601) });
  const held = judged({ before: ({ snapshot }) => { snapshot.sensitive.rights_holds = [hold]; } });
  assert.deepEqual(personIn(held, RETURNING).reasons, []);
  assert.deepEqual(personIn(held, RETURNING).warnings, ['rights_hold_on_profile']);
  assert.deepEqual(clipIn(held, SOLO).reasons, []);
  assert.deepEqual(clipIn(held, SOLO).warnings, ['sensitive_range']);
  assert.deepEqual(clipIn(held, GROUP).warnings, ['sensitive_range', 'others_on_camera']);
  // A clip that shows nobody the hold is about says nothing.
  assert.deepEqual(clipIn(held, NEW_SOLO).warnings, []);
  // Once the clip's recording is on record and clear of the hold, nothing is said.
  const placed = judged({ before: ({ snapshot }) => {
    snapshot.sensitive.rights_holds = [hold];
    snapClip(snapshot, SOLO).source = { source_id: uuid(600), root_media_id: null, window: null };
  } });
  assert.deepEqual(clipIn(placed, SOLO).warnings, []);
});

test('sensitive range: a range against anyone else on camera counts for a group clip', () => {
  const result = judged({ before: ({ snapshot }) => { snapshot.sensitive.operator_boundaries = [boundary({ participant_id: GUEST })]; } });
  assert.deepEqual(clipIn(result, GROUP).warnings, ['sensitive_range', 'others_on_camera']);
  assert.deepEqual(clipIn(result, GROUP).reasons, []);
  // The owner's solo clip does not show that person.
  assert.deepEqual(clipIn(result, SOLO).warnings, []);
  const byRow = judged({ before: ({ snapshot }) => { snapshot.sensitive.rights_holds = [rightsHold({ leader_id: ROW_GUEST })]; } });
  assert.deepEqual(clipIn(byRow, GROUP).warnings, ['sensitive_range', 'others_on_camera']);
  assert.deepEqual(clipIn(byRow, SOLO).warnings, []);
});

test('sensitive range: a clip from a recording with no recorded range carries no warning', () => {
  const result = judged({ before: ({ snapshot }) => {
    snapClip(snapshot, SOLO).source = { source_id: uuid(600), root_media_id: null, window: null };
    snapshot.sensitive.operator_boundaries = [boundary()];
  } });
  assert.deepEqual(clipIn(result, SOLO).reasons, []);
  assert.deepEqual(clipIn(result, SOLO).warnings, []);
});

test('clip client_confidential: listed in the inputs file, or marked in the packet', () => {
  const listed = judged({ before: ({ inputs }) => { inputs.confidential_clips = [SOLO]; } });
  assert.deepEqual(clipIn(listed, SOLO).reasons, ['client_confidential']);
  assert.equal(clipIn(listed, SOLO).ready_for_packet, false);
  const marked = judged({ after: ({ decisions }) => { decisions.clips[SOLO].decision = 'confidential'; } });
  assert.deepEqual(clipIn(marked, SOLO).reasons, ['client_confidential', 'not_approved']);
  assert.equal(clipIn(marked, SOLO).ready_for_packet, false);
  assert.equal(clipIn(marked, SOLO).approval, null);
});

test('clip no_captioned_landscape_video: none, not ready, no IDs, made from another version, or no length', () => {
  const cases = {
    'no video': (c) => { c.video = null; },
    'not ready': (c) => { c.video.status = 'preparing'; },
    'no status': (c) => { c.video.status = null; },
    'no asset id': (c) => { c.video.asset_id = null; },
    'no video id': (c) => { c.video.playback_id = ''; },
    'made from another version': (c) => { c.video.review_version = 'v0'; },
    'no length on record': (c) => { c.duration_ms = 0; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const result = judged({ before: ({ snapshot }) => change(snapClip(snapshot, SOLO)) });
    assert.deepEqual(clipIn(result, SOLO).reasons, ['no_captioned_landscape_video'], name);
    assert.equal(clipIn(result, SOLO).ready_for_packet, false, name);
  }
});

test('clip no_transcript: no caption file, or an empty one', () => {
  const cases = {
    'no caption file': (c) => { c.captions = null; },
    'no file key': (c) => { c.captions.key = null; },
    'zero bytes': (c) => { c.captions.bytes = 0; },
    'size not on record': (c) => { c.captions.bytes = null; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const result = judged({ before: ({ snapshot }) => change(snapClip(snapshot, SOLO)) });
    assert.deepEqual(clipIn(result, SOLO).reasons, ['no_transcript'], name);
  }
  const asText = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions.bytes = '512'; } });
  assert.deepEqual(clipIn(asText, SOLO).reasons, []);
});

test('a group clip with no on-camera list is shown, and holds nothing back', () => {
  const noRoster = judged({ before: ({ inputs }) => { inputs.group_rosters = {}; } });
  const group = clipIn(noRoster, GROUP);
  assert.deepEqual(group.reasons, []);
  assert.equal(group.eligible, true);
  assert.deepEqual(group.warnings, ['cast_unknown']);
  assert.equal(group.on_camera, null);
  assert.deepEqual(clipIn(noRoster, SOLO).warnings, []);

  for (const kind of [null, 'panel']) {
    const item = clipIn(judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).kind = kind; } }), SOLO);
    assert.deepEqual(item.reasons, [], String(kind));
    assert.deepEqual(item.warnings, ['cast_unknown'], String(kind));
    assert.equal(item.public_kind, 'group');
  }
});

test('an on-camera list for that one clip is enough, and wins over the session list', () => {
  const override = clipIn(judged({ before: ({ inputs }) => {
    inputs.group_rosters = {};
    inputs.on_camera_overrides[GROUP] = { participants: [NEWCOMER], confirmed_at: CONFIRMED };
  } }), GROUP);
  assert.deepEqual(override.warnings, []);
  assert.deepEqual(override.on_camera, [RETURNING, NEWCOMER]);

  const both = clipIn(judged({ before: ({ inputs }) => { inputs.on_camera_overrides[GROUP] = { participants: [RETURNING], confirmed_at: CONFIRMED }; } }), GROUP);
  assert.deepEqual(both.on_camera, [RETURNING]);
  // The session list still says who else, outside the class, is in the room.
  assert.deepEqual(both.others, [{ label: 'Sample Visitor', cleared: true }]);
  const three = clipIn(judged({ before: ({ inputs }) => { inputs.group_rosters['GS-1'].participants = [RETURNING, GUEST, NEWCOMER]; } }), GROUP);
  assert.deepEqual(three.on_camera, [RETURNING, NEWCOMER, GUEST]);
});

// Decision 34: no one's approval is needed, including that of the others on camera in a group clip.
test('a group clip is not held back by anyone else on camera', () => {
  const withdrawal = [{ id: uuid(7), scope: 'clips', received_at: CONFIRMED, honor_by: CONFIRMED, honored_at: null, received_via: null }];
  const cases = {
    'a withdrawal on record': { before: ({ snapshot }) => { snapPerson(snapshot, GUEST).revocations = withdrawal; } },
    'declined in the portal': { before: ({ snapshot }) => { snapPerson(snapshot, GUEST).status = 'declined'; } },
    'not matched yet': { before: ({ inputs }) => { delete inputs.people[GUEST].match; } },
    'held in the packet': { after: ({ decisions }) => { decisions.people[GUEST].decision = 'hold'; } },
    'not in the snapshot': { before: ({ inputs }) => { inputs.group_rosters['GS-1'].participants.push(OUTSIDER); } },
  };
  for (const [name, change] of Object.entries(cases)) {
    const result = judged(change);
    const item = clipIn(result, GROUP);
    assert.deepEqual(item.reasons, [], name);
    assert.equal(item.eligible, true, name);
    assert.deepEqual(item.warnings, ['others_on_camera'], name);
    assert.equal(Object.hasOwn(item, 'on_camera_blocked'), false, name);
    // Nor are its owner and the owner's solo clip.
    assert.deepEqual(personIn(result, RETURNING).reasons, [], name);
    assert.deepEqual(clipIn(result, SOLO).reasons, [], name);
  }
  assert.deepEqual(clipIn(judged(cases['not in the snapshot']), GROUP).on_camera, [RETURNING, GUEST, OUTSIDER]);
});

test('someone on camera from outside the class is shown, cleared or not', () => {
  const one = clipIn(judged(), GROUP);
  assert.deepEqual(one.warnings, ['others_on_camera']);
  assert.equal(one.warning_details.others_on_camera, '1 person on camera is not a participant.');
  const two = clipIn(judged({ before: ({ inputs }) => { inputs.group_rosters['GS-1'].others.push({ label: 'Second Visitor', cleared: false }); } }), GROUP);
  assert.deepEqual(two.reasons, []);
  assert.equal(two.eligible, true);
  assert.equal(two.warning_details.others_on_camera, '2 people on camera are not participants.');
  assert.deepEqual(two.others, [{ label: 'Sample Visitor', cleared: true }, { label: 'Second Visitor', cleared: false }]);
});

test('clip approval_stale: what the owner approved is no longer what the portal holds', () => {
  const cases = {
    'the file list of the version': (c) => { c.manifest_sha256 = 'manifest-changed'; },
    'the caption file': (c) => { c.captions.sha256 = 'captions-changed'; },
    'the video file': (c) => { c.video.asset_id = 'asset-changed'; },
    'the length': (c) => { c.duration_ms = 59000; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const item = clipIn(judged({ after: ({ snapshot }) => change(snapClip(snapshot, SOLO)) }), SOLO);
    assert.deepEqual(item.reasons, ['approval_stale'], name);
    assert.equal(item.eligible, false, name);
    assert.equal(item.ready_for_packet, true, name);
  }
  const kind = clipIn(judged({ after: ({ snapshot }) => { snapClip(snapshot, GROUP).kind = 'solo'; } }), GROUP);
  assert.deepEqual(kind.reasons, ['approval_stale']);
  const topicGone = clipIn(judged({ after: ({ snapshot }) => { snapshot.site.topics = []; } }), SOLO);
  assert.deepEqual(topicGone.reasons, ['approval_stale']);
  const flagged = clipIn(judged({ after: ({ decisions }) => { decisions.clips[SOLO].stale = true; } }), SOLO);
  assert.deepEqual(flagged.reasons, ['approval_stale']);
  const noTopic = clipIn(judged({ after: ({ snapshot, decisions }) => { snapshot.site.topics = []; decisions.clips[SOLO].seen.topic_id = null; } }), SOLO);
  assert.deepEqual(noTopic.reasons, []);
});

test('clip not_approved: no decision, a hold, or a decision dated in the future', () => {
  const w = world();
  const undecided = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  assert.deepEqual(clipIn(undecided, SOLO).reasons, ['owner_not_eligible', 'not_approved']);
  assert.equal(clipIn(undecided, SOLO).ready_for_packet, true);
  assert.equal(clipIn(undecided, SOLO).approval, null);
  const held = judged({ after: ({ decisions }) => { decisions.clips[SOLO].decision = 'hold'; } });
  assert.deepEqual(clipIn(held, SOLO).reasons, ['not_approved']);
  const missing = judged({ after: ({ decisions }) => { delete decisions.clips[SOLO]; } });
  assert.deepEqual(clipIn(missing, SOLO).reasons, ['not_approved']);
  // Two minutes of clock difference are allowed, and no more.
  const atLimit = judged({ after: ({ decisions }) => { decisions.clips[SOLO].decided_at = '2026-12-01T12:07:00Z'; } });
  assert.deepEqual(clipIn(atLimit, SOLO).reasons, []);
  const future = judged({ after: ({ decisions }) => { decisions.clips[SOLO].decided_at = '2026-12-01T12:07:01Z'; } });
  assert.deepEqual(clipIn(future, SOLO).reasons, ['not_approved']);
  assert.equal(clipIn(future, SOLO).approval, null);
});

// ---------------------------------------------------------------------------------------------
// Headshots
// ---------------------------------------------------------------------------------------------

test('headshot headshot_unusable: not on file, replaced, or no usable version', () => {
  const cases = {
    'not among their files': ({ inputs }) => { inputs.people[NEWCOMER].headshot.deliverable_id = uuid(77); },
    'replaced by a newer file': ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].superseded_at = CONFIRMED; },
    'no retouched version': ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].retouched_url = null; },
  };
  for (const [name, before] of Object.entries(cases)) {
    const result = judged({ before });
    assert.ok(shotIn(result, NEWCOMER).reasons.includes('headshot_unusable'), name);
    assert.equal(shotIn(result, NEWCOMER).ready_for_packet, false, name);
    assert.ok(personIn(result, NEWCOMER).reasons.includes('no_headshot'), name);
  }
  const noOriginal = judged({ before: ({ snapshot }) => { snapPerson(snapshot, GUEST).headshots[0].url = ''; } });
  assert.ok(shotIn(noOriginal, GUEST).reasons.includes('headshot_unusable'));
  // The original is fine without a retouched version when the original is the one chosen.
  const original = judged({ before: ({ snapshot }) => { Object.assign(snapPerson(snapshot, GUEST).headshots[0], { retouched_url: null, retouched_reviewed_at: null }); } });
  assert.deepEqual(shotIn(original, GUEST).reasons, []);
  assert.deepEqual(shotIn(original, GUEST).warnings, []);
});

test('a headshot never delivered in the portal, or a retouch not reviewed there, is shown and holds nothing back', () => {
  const undelivered = judged({ before: ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].delivered_at = null; } });
  assert.deepEqual(shotIn(undelivered, NEWCOMER).reasons, []);
  assert.deepEqual(shotIn(undelivered, NEWCOMER).warnings, ['headshot_not_delivered']);
  assert.deepEqual(personIn(undelivered, NEWCOMER).reasons, []);
  const unreviewed = judged({ before: ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].retouched_reviewed_at = null; } });
  assert.deepEqual(shotIn(unreviewed, NEWCOMER).reasons, []);
  assert.deepEqual(shotIn(unreviewed, NEWCOMER).warnings, ['retouch_not_reviewed']);
  // An unreviewed retouch says nothing when the original is the one chosen.
  const original = judged({ before: ({ snapshot }) => { snapPerson(snapshot, GUEST).headshots[0].retouched_reviewed_at = null; } });
  assert.deepEqual(shotIn(original, GUEST).warnings, []);
});

test('headshot owner_not_eligible: the person fails a rule of their own', () => {
  const result = judged({ before: ({ inputs }) => { delete inputs.people[NEWCOMER].profile; } });
  assert.deepEqual(shotIn(result, NEWCOMER).reasons, ['owner_not_eligible']);
  assert.equal(shotIn(result, NEWCOMER).ready_for_packet, false);
  assert.match(shotIn(result, NEWCOMER).details.owner_not_eligible, /profile_incomplete/);
  // Waiting on each other is not a reason: before any packet, both are ready for one.
  const w = world();
  const undecided = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  assert.deepEqual(shotIn(undecided, NEWCOMER).reasons, ['owner_not_eligible', 'not_approved']);
  assert.equal(shotIn(undecided, NEWCOMER).ready_for_packet, true);
  assert.equal(personIn(undecided, NEWCOMER).ready_for_packet, true);
});

test('headshot approval_stale: another file or version is chosen now, or the stored file changed', () => {
  const cases = {
    'another version of the same file': ({ inputs }) => { inputs.people[NEWCOMER].headshot.use_retouched = false; },
    'the stored file changed': ({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].retouched_url = 'storage://sample-private/replaced.jpg'; },
    'the packet reader marked it stale': ({ decisions }) => { decisions.headshots[NEWCOMER].stale = true; },
  };
  for (const [name, after] of Object.entries(cases)) {
    const result = judged({ after });
    assert.deepEqual(shotIn(result, NEWCOMER).reasons, ['approval_stale'], name);
    assert.deepEqual(personIn(result, NEWCOMER).reasons, ['no_headshot'], name);
    assert.equal(personIn(result, NEWCOMER).ready_for_packet, true, name);
  }
});

test('headshot not_approved: no decision, a hold, or a decision dated in the future', () => {
  const missing = judged({ after: ({ decisions }) => { delete decisions.headshots[GUEST]; } });
  assert.deepEqual(shotIn(missing, GUEST).reasons, ['not_approved']);
  const held = judged({ after: ({ decisions }) => { decisions.headshots[GUEST].decision = 'hold'; } });
  assert.deepEqual(shotIn(held, GUEST).reasons, ['not_approved']);
  // Two minutes of clock difference are allowed, and no more.
  const atLimit = judged({ after: ({ decisions }) => { decisions.headshots[GUEST].decided_at = '2026-12-01T12:07:00Z'; } });
  assert.deepEqual(shotIn(atLimit, GUEST).reasons, []);
  const future = judged({ after: ({ decisions }) => { decisions.headshots[GUEST].decided_at = '2026-12-01T12:07:01Z'; } });
  assert.deepEqual(shotIn(future, GUEST).reasons, ['not_approved']);
  assert.equal(shotIn(future, GUEST).approval, null);
});

test('a returning leader may get a 2026 headshot, and does not depend on it', () => {
  const result = judged({ before: ({ snapshot, inputs }) => {
    snapPerson(snapshot, RETURNING).headshots = [headshotFile(uuid(88))];
    inputs.people[RETURNING].headshot = { deliverable_id: uuid(88), use_retouched: true };
  }, after: ({ decisions }) => { decisions.headshots[RETURNING].decision = 'hold'; } });
  assert.equal(shotIn(result, RETURNING).required, false);
  assert.deepEqual(shotIn(result, RETURNING).reasons, ['not_approved']);
  assert.deepEqual(personIn(result, RETURNING).reasons, []);
});

// ---------------------------------------------------------------------------------------------
// Warnings and notes
// ---------------------------------------------------------------------------------------------

test('warnings are shown and never block', () => {
  const result = judged({ before: ({ snapshot }) => {
    const c = snapClip(snapshot, SOLO);
    c.labels.editorial_acceptance = 'Private draft for participant review';
    c.labels.finishing = 'separately held; not applied';
    c.video.policy = 'public';
    snapPerson(snapshot, RETURNING).portal.review_opened_at = null;
    snapPerson(snapshot, RETURNING).match_hint.candidate_count = 0;
    snapPerson(snapshot, NEWCOMER).match_hint.candidate_count = 2;
    snapPerson(snapshot, NEWCOMER).headshots[0].delivered_at = null;
  } });
  assert.deepEqual(clipIn(result, SOLO).reasons, []);
  assert.deepEqual(clipIn(result, SOLO).warnings, ['private_draft_label', 'finishing_held', 'playback_not_signed']);
  assert.deepEqual(personIn(result, RETURNING).reasons, []);
  assert.deepEqual(personIn(result, RETURNING).warnings, ['portal_never_opened', 'portal_has_no_match']);
  assert.deepEqual(personIn(result, NEWCOMER).warnings, ['portal_suggests_match']);
  assert.deepEqual(shotIn(result, NEWCOMER).warnings, ['headshot_not_delivered']);
  for (const item of [...result.people, ...result.clips, ...result.headshots]) {
    assert.equal(item.eligible, true);
    assert.deepEqual(Object.keys(item.warning_details), item.warnings);
  }
  const draftStage = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).labels.stage_state = 'PRIVATE_REVISED_DRAFT'; } });
  assert.ok(clipIn(draftStage, SOLO).warnings.includes('private_draft_label'));
});

// Decision 34 (2026-12-05), all at once: the owner cleared every 2026 clip for release, and no one's
// approval is needed. Everything the portal records about wishes and privacy is shown, and none of it blocks.
test('everything about wishes and privacy at once is shown, and holds nothing back', () => {
  const result = judged({ before: ({ snapshot, inputs }) => {
    const p = snapPerson(snapshot, RETURNING);
    p.status = 'withdrawn';
    p.releases = [release({ grants: { content_license: false, name_likeness: false, recording: true } })];
    p.revocations = [{ id: uuid(7), scope: 'all', received_at: CONFIRMED, honor_by: CONFIRMED, honored_at: null, received_via: null }];
    p.has_sign_in = false;
    p.portal.restricted = true;
    p.portal.review_opened_at = null;
    snapPerson(snapshot, GUEST).status = 'declined';
    const c = snapClip(snapshot, SOLO);
    c.holds = ['A note'];
    c.edit_jobs = [editJob(SOLO, 'clarify')];
    c.feedback = [feedbackRow(SOLO, 'v1')];
    snapshot.sensitive.operator_boundaries = [boundary({ participant_id: RETURNING })];
    inputs.group_rosters['GS-1'].others.push({ label: 'Second Visitor', cleared: false });
  } });
  for (const item of [personIn(result, RETURNING), personIn(result, GUEST), clipIn(result, SOLO), clipIn(result, GROUP)]) {
    assert.deepEqual(item.reasons, [], JSON.stringify(item.details));
    assert.equal(item.eligible, true);
  }
  assert.deepEqual(personIn(result, RETURNING).warnings, ['portal_status', 'release_says_no', 'withdrawal_on_record', 'review_restricted', 'portal_never_opened']);
  assert.deepEqual(personIn(result, GUEST).warnings, ['portal_status']);
  assert.deepEqual(clipIn(result, SOLO).warnings, ['open_hold', 'open_edit_request', 'feedback_on_clip', 'sensitive_range']);
  assert.deepEqual(clipIn(result, GROUP).warnings, ['sensitive_range', 'others_on_camera']);
  assert.deepEqual(publishItems(result).clips.map((item) => item.format_id), [SOLO, NEW_SOLO, GROUP]);
});

test('warnings from the video host: downloadable files, or a record that was not read', () => {
  const w = world();
  const result = run(w, { hostAssets: { [`asset-${SOLO}`]: { downloadable: true }, [`asset-${GROUP}`]: { downloadable: false } } });
  assert.ok(clipIn(result, SOLO).warnings.includes('downloads_enabled'));
  assert.ok(!clipIn(result, GROUP).warnings.includes('downloads_enabled'));
  assert.ok(clipIn(result, NEW_SOLO).warnings.includes('video_host_not_checked'));
  assert.deepEqual(clipIn(result, SOLO).reasons, []);
  // Without host records nothing is said about the host either way.
  assert.ok(!clipIn(run(w), SOLO).warnings.some((code) => code === 'downloads_enabled' || code === 'video_host_not_checked'));
});

// ---------------------------------------------------------------------------------------------
// What is already public
// ---------------------------------------------------------------------------------------------

const liveWorld = (change = () => {}) => {
  const w = world({ before: ({ snapshot }) => {
    snapshot.public_state.ledger.push(ledgerRow());
    snapshot.public_state.clips.push(publicClipRow());
    change(snapshot);
  } });
  return evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
};

test('someone already public keeps their approval, bound to the version that is live', () => {
  const result = liveWorld();
  assert.deepEqual(personIn(result, RETURNING).reasons, []);
  assert.equal(personIn(result, RETURNING).live, true);
  assert.deepEqual(personIn(result, RETURNING).approval, { source: 'ledger' });
  const item = clipIn(result, SOLO);
  assert.deepEqual(item.reasons, []);
  assert.equal(item.eligible, true);
  assert.deepEqual(item.live, { ledger_id: uuid(100), review_version: 'v1', published_at: '2026-11-20T16:00:00Z' });
  assert.equal(item.approval.source, 'ledger');
  assert.equal(item.approval.content_sha256, HASH);
  // Their other clips were never approved.
  assert.deepEqual(clipIn(result, GROUP).reasons, ['not_approved']);
  assert.equal(result.summary.clips.live, 1);
});

test('appearing on camera in someone else\'s live clip gives no standing approval of one\'s own', () => {
  const result = liveWorld((s) => { s.public_state.ledger[0].on_camera_participant_ids = [RETURNING, GUEST]; });
  assert.equal(personIn(result, GUEST).live, false);
  assert.equal(personIn(result, GUEST).approval, null);
  assert.deepEqual(personIn(result, GUEST).reasons, ['no_headshot', 'not_approved']);
  assert.deepEqual(clipIn(result, SOLO).reasons, []);
});

test('a live clip stops qualifying when a fact a public page needs stops holding', () => {
  const cases = {
    version_changed: (s) => { snapClip(s, SOLO).review_version = 'v2'; snapClip(s, SOLO).video.review_version = 'v2'; snapClip(s, SOLO).siblings[0].review_version = 'v2'; },
    owner_not_eligible: (s) => { snapLeader(s, ROW_2025).visibility = 'private'; },
    no_transcript: (s) => { snapClip(s, SOLO).captions.bytes = 0; },
    approval_stale: (s) => { s.public_state.clips[0].fingerprint_ok = false; },
  };
  for (const [code, change] of Object.entries(cases)) {
    const item = clipIn(liveWorld(change), SOLO);
    assert.ok(item.reasons.includes(code), `${code}: ${item.reasons}`);
    assert.equal(item.eligible, false);
    assert.ok(item.live);
  }
  const noPublicRow = clipIn(liveWorld((s) => { s.public_state.clips = []; }), SOLO);
  assert.deepEqual(noPublicRow.reasons, ['approval_stale']);
  const otherVideo = clipIn(liveWorld((s) => { snapClip(s, SOLO).video.asset_id = 'asset-changed'; }), SOLO);
  assert.deepEqual(otherVideo.reasons, ['approval_stale']);
  // When the ledger kept the caption hash the owner saw, a changed caption file is noticed.
  const sameCaptions = clipIn(liveWorld((s) => { s.public_state.ledger[0].evidence = { seen: { captions_sha256: `captions-${SOLO}` } }; }), SOLO);
  assert.deepEqual(sameCaptions.reasons, []);
  const otherCaptions = clipIn(liveWorld((s) => {
    s.public_state.ledger[0].evidence = { seen: { captions_sha256: `captions-${SOLO}` } };
    snapClip(s, SOLO).captions.sha256 = 'captions-changed';
  }), SOLO);
  assert.deepEqual(otherCaptions.reasons, ['approval_stale']);
  assert.match(otherCaptions.details.approval_stale, /caption file changed after it was published/);
});

test('a live clip stays up through a hold note, a withdrawal or later feedback, and shows them', () => {
  const withdrawal = (s) => { snapPerson(s, RETURNING).revocations = [{ id: uuid(7), scope: 'all', received_at: CONFIRMED, honor_by: CONFIRMED, honored_at: null, received_via: null }]; };
  const cases = {
    'a new hold note': [(s) => { snapClip(s, SOLO).holds = ['A new note']; }, ['open_hold']],
    'a withdrawal': [withdrawal, []],
    'feedback after it was published': [(s) => { snapClip(s, SOLO).feedback = [feedbackRow(SOLO, 'v1', { saved_at: '2026-11-28T10:00:00Z' })]; }, ['feedback_on_clip']],
  };
  for (const [name, [change, warnings]] of Object.entries(cases)) {
    const result = liveWorld(change);
    const item = clipIn(result, SOLO);
    assert.deepEqual(item.reasons, [], name);
    assert.equal(item.eligible, true, name);
    assert.deepEqual(item.warnings, warnings, name);
    assert.deepEqual(liveFindings(result).clips, [], name);
  }
  assert.deepEqual(personIn(liveWorld(withdrawal), RETURNING).warnings, ['withdrawal_on_record']);
});

test('a live clip with no active landscape version left is reported', () => {
  const result = liveWorld((s) => { s.clips = s.clips.filter((c) => c.format_id !== SOLO); });
  const item = clipIn(result, SOLO);
  assert.equal(item.in_snapshot, false);
  assert.deepEqual(item.reasons, ['version_changed']);
  assert.ok(item.live);
});

test('a live clip of someone outside a scoped snapshot is counted, not judged', () => {
  const w = world({ before: ({ snapshot }) => {
    snapshot.scope.participants = [RETURNING, NEWCOMER, GUEST];
    snapshot.public_state.ledger.push(ledgerRow({ participant_id: OUTSIDER, on_camera_participant_ids: [OUTSIDER], format_id: 'outsider-solo-16x9' }));
  } });
  const result = run(w);
  assert.equal(clipIn(result, 'outsider-solo-16x9'), undefined);
  assert.deepEqual(result.notes.map((note) => note.code), ['live_items_out_of_scope']);
});

test('a taken-down row and a drill row give no standing approval', () => {
  const taken = liveWorld((s) => { Object.assign(s.public_state.ledger[0], { takedown_at: '2026-11-25T12:00:00Z', takedown_reason: 'version_replaced', takedown_by: 'Sample Publisher' }); s.public_state.clips = []; });
  assert.deepEqual(personIn(taken, RETURNING).reasons, ['not_approved']);
  assert.deepEqual(clipIn(taken, SOLO).reasons, ['owner_not_eligible', 'not_approved']);
  assert.ok(clipIn(taken, SOLO).warnings.includes('taken_down_before'));
  assert.equal(clipIn(taken, SOLO).live, null);
  const drill = liveWorld((s) => { s.public_state.ledger[0].is_drill = true; s.public_state.ledger[0].permission_basis = 'drill'; });
  assert.deepEqual(personIn(drill, RETURNING).reasons, ['not_approved']);
  assert.equal(clipIn(drill, SOLO).live, null);
});

const headshotRow = (change = {}) => ledgerRow({
  id: uuid(101), item_kind: 'headshot', leader_id: ROW_NEWCOMER, participant_id: NEWCOMER, on_camera_participant_ids: [], format_id: null, review_version: null,
  source_deliverable_id: SHOT_NEWCOMER, mux_asset_id: null, mux_playback_id: null, public_clip_id: null, headshot_path: 'sample/random-name.jpg', ...change,
});
// A world with the newcomer's headshot live, and nothing decided since.
const withLiveHeadshot = (change = () => {}, row = {}) => {
  const w = world({ before: ({ snapshot, inputs }) => {
    snapshot.public_state.ledger.push(headshotRow(row));
    change({ snapshot, inputs });
  } });
  return evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
};
const RETOUCHED_NEWCOMER = `storage://sample-private/${SHOT_NEWCOMER}/retouched.jpg`;

test('a live headshot keeps its approval while the same file stays chosen', () => {
  const same = withLiveHeadshot();
  assert.deepEqual(shotIn(same, NEWCOMER).reasons, []);
  assert.deepEqual(personIn(same, NEWCOMER).reasons, []);
  assert.deepEqual(shotIn(same, NEWCOMER).live, { ledger_id: uuid(101), source_deliverable_id: SHOT_NEWCOMER, published_at: '2026-11-20T16:00:00Z', same_file: true });
  assert.equal(shotIn(same, NEWCOMER).approval.source, 'ledger');
  assert.equal(shotIn(same, NEWCOMER).chosen, true);
  // The ledger kept what the owner saw, and it is still what is chosen.
  const seen = { deliverable_id: SHOT_NEWCOMER, use_retouched: true, file: RETOUCHED_NEWCOMER };
  assert.deepEqual(shotIn(withLiveHeadshot(() => {}, { evidence: { seen } }), NEWCOMER).reasons, []);
});

test('a different file chosen for someone with a live headshot waits for its own approval', () => {
  const cases = {
    'another file': [{}, ({ snapshot, inputs }) => {
      snapPerson(snapshot, NEWCOMER).headshots.push(headshotFile(uuid(78)));
      inputs.people[NEWCOMER].headshot.deliverable_id = uuid(78);
    }],
    'the other version of the same file': [{ evidence: { seen: { deliverable_id: SHOT_NEWCOMER, use_retouched: true, file: RETOUCHED_NEWCOMER } } }, ({ inputs }) => {
      inputs.people[NEWCOMER].headshot.use_retouched = false;
    }],
    'the stored file was replaced': [{ evidence: { seen: { deliverable_id: SHOT_NEWCOMER, use_retouched: true, file: RETOUCHED_NEWCOMER } } }, ({ snapshot }) => {
      snapPerson(snapshot, NEWCOMER).headshots[0].retouched_url = 'storage://sample-private/replaced.jpg';
    }],
  };
  for (const [name, [row, change]] of Object.entries(cases)) {
    const result = withLiveHeadshot(change, row);
    const item = shotIn(result, NEWCOMER);
    assert.deepEqual(item.reasons, ['not_approved'], name);
    assert.match(item.details.not_approved, /different file is chosen now than the one that is live/, name);
    assert.equal(item.ready_for_packet, true, name);
    assert.equal(item.approval, null, name);
    assert.equal(item.live.same_file, false, name);
    // The live picture still fills their card, so they and their clips are not held back by it.
    assert.deepEqual(personIn(result, NEWCOMER).reasons, [], name);
    assert.deepEqual(liveFindings(result).headshots, [], name);
  }
  // Once the owner approves the replacement, it is something to publish.
  const w = world({ before: ({ snapshot, inputs }) => {
    snapshot.public_state.ledger.push(headshotRow());
    snapPerson(snapshot, NEWCOMER).headshots.push(headshotFile(uuid(78)));
    inputs.people[NEWCOMER].headshot.deliverable_id = uuid(78);
  } });
  const approved = run(w);
  assert.deepEqual(shotIn(approved, NEWCOMER).reasons, []);
  assert.deepEqual(publishItems(approved, { headshots: [NEWCOMER] }).headshots.map((item) => item.deliverable_id), [uuid(78)]);
  // The same file, already live, is not.
  const unchanged = run(world({ before: ({ snapshot }) => { snapshot.public_state.ledger.push(headshotRow()); } }));
  assert.throws(() => publishItems(unchanged, { headshots: [NEWCOMER] }), (error) => {
    assert.deepEqual(error.items, [{ kind: 'headshots', id: NEWCOMER, reasons: ['already_live'] }]);
    return true;
  });
});

test('a live headshot with no file chosen, or of someone outside the snapshot, is still judged', () => {
  const unchosen = withLiveHeadshot(({ inputs }) => { delete inputs.people[NEWCOMER].headshot; });
  const item = shotIn(unchosen, NEWCOMER);
  assert.equal(item.chosen, false);
  assert.equal(item.deliverable_id, SHOT_NEWCOMER);
  assert.deepEqual(item.reasons, []);
  assert.equal(item.live.same_file, true);
  assert.deepEqual(personIn(unchosen, NEWCOMER).reasons, []);
  assert.deepEqual(publishItems(unchosen).headshots, []);

  const lost = withLiveHeadshot(({ inputs }) => {
    delete inputs.people[NEWCOMER].headshot;
    delete inputs.people[NEWCOMER].profile;
  });
  assert.deepEqual(shotIn(lost, NEWCOMER).reasons, ['owner_not_eligible']);
  // Nothing here can be decided in a packet.
  assert.equal(shotIn(lost, NEWCOMER).ready_for_packet, false);
  throwsCode(() => packetItems(lost, { headshots: [NEWCOMER] }), 'CV_NOT_ELIGIBLE');

  const gone = withLiveHeadshot(() => {}, { participant_id: OUTSIDER, leader_id: ROW_OTHER_2025 });
  assert.deepEqual(shotIn(gone, OUTSIDER).reasons, ['owner_not_eligible']);
  assert.match(shotIn(gone, OUTSIDER).details.owner_not_eligible, /not in the snapshot/);
  assert.deepEqual(liveFindings(gone).headshots.map((found) => found.participant_id), [OUTSIDER]);

  const scoped = withLiveHeadshot(({ snapshot }) => { snapshot.scope.participants = [RETURNING, NEWCOMER, GUEST]; }, { participant_id: OUTSIDER, leader_id: ROW_OTHER_2025 });
  assert.equal(shotIn(scoped, OUTSIDER), undefined);
  assert.deepEqual(scoped.notes.map((note) => note.code), ['live_items_out_of_scope']);
  assert.equal(scoped.summary.live_not_checked, 1);
  assert.equal(liveFindings(scoped).not_checked, 1);
});

test('headshot approval_stale: taken down after the owner approved it, it stays down until they approve it again', () => {
  const down = (at) => judged({ before: ({ snapshot }) => {
    snapshot.public_state.ledger.push(headshotRow({ takedown_at: at, takedown_reason: 'sample_reason', takedown_by: 'Sample Publisher' }));
  } });
  const after = down('2026-12-01T11:30:00Z');
  assert.deepEqual(shotIn(after, NEWCOMER).reasons, ['approval_stale']);
  assert.match(shotIn(after, NEWCOMER).details.approval_stale, /taken down after this decision/);
  assert.deepEqual(shotIn(after, NEWCOMER).warnings, ['taken_down_before']);
  // Without an approved headshot they wait as well, on a decision only.
  assert.deepEqual(personIn(after, NEWCOMER).reasons, ['no_headshot']);
  assert.equal(personIn(after, NEWCOMER).ready_for_packet, true);
  const earlier = down('2026-12-01T10:00:00Z');
  assert.deepEqual(shotIn(earlier, NEWCOMER).reasons, []);
  assert.deepEqual(personIn(earlier, NEWCOMER).reasons, []);
});

test('a live clip is checked for sensitive ranges against the people the ledger recorded on camera', () => {
  // The solo clip went public with the guest recorded on camera. Nothing lists the guest now.
  const liveWith = (change = () => {}) => run(world({
    before: ({ snapshot }) => {
      snapshot.public_state.ledger.push(ledgerRow({ on_camera_participant_ids: [RETURNING, GUEST] }));
      snapshot.public_state.clips.push(publicClipRow());
      change(snapshot);
    },
    after: ({ decisions }) => { delete decisions.clips[SOLO]; },
  }));
  assert.deepEqual(clipIn(liveWith(), SOLO).warnings, []);
  const flagged = liveWith((s) => { s.sensitive.operator_boundaries = [boundary({ participant_id: GUEST })]; });
  assert.deepEqual(clipIn(flagged, SOLO).reasons, []);
  assert.deepEqual(clipIn(flagged, SOLO).warnings, ['sensitive_range']);
  assert.deepEqual(clipIn(flagged, SOLO).on_camera, [RETURNING]);
  // Someone recorded on camera who has since withdrawn does not take it down.
  const withdrawn = liveWith((s) => { snapPerson(s, GUEST).status = 'withdrawn'; });
  assert.deepEqual(clipIn(withdrawn, SOLO).reasons, []);
  assert.deepEqual(liveFindings(withdrawn).clips, []);
});

test('liveFindings lists every live item that no longer passes, with why', () => {
  const clean = liveWorld();
  assert.deepEqual(liveFindings(clean), { clips: [], headshots: [], not_checked: 0 });

  const emptied = liveWorld((s) => { snapClip(s, SOLO).captions.bytes = 0; });
  assert.deepEqual(liveFindings(emptied).clips, [{
    format_id: SOLO, ledger_id: uuid(100), reasons: ['no_transcript'], details: { no_transcript: 'The caption file is empty or its size is not on record.' },
  }]);
  // A warning is never a finding.
  const held = liveWorld((s) => { snapClip(s, SOLO).holds = ['A new note']; });
  assert.deepEqual(liveFindings(held).clips, []);

  // A clip that is live and has no active landscape version left.
  const missing = liveWorld((s) => { s.clips = s.clips.filter((c) => c.format_id !== SOLO); });
  assert.deepEqual(liveFindings(missing).clips.map((found) => [found.format_id, found.reasons]), [[SOLO, ['version_changed']]]);

  // A live picture whose file the portal has since replaced.
  const replaced = withLiveHeadshot(({ snapshot }) => { snapPerson(snapshot, NEWCOMER).headshots[0].superseded_at = CONFIRMED; });
  assert.deepEqual(liveFindings(replaced).headshots.map((found) => [found.participant_id, found.ledger_id, found.reasons]), [[NEWCOMER, uuid(101), ['headshot_unusable']]]);
  assert.deepEqual(personIn(replaced, NEWCOMER).reasons, []);

  // A replacement is chosen and the person no longer qualifies: only that is about the live picture.
  const both = withLiveHeadshot(({ snapshot, inputs }) => {
    snapPerson(snapshot, NEWCOMER).headshots.push(headshotFile(uuid(78)));
    inputs.people[NEWCOMER].headshot.deliverable_id = uuid(78);
    delete inputs.people[NEWCOMER].profile;
  });
  assert.deepEqual(shotIn(both, NEWCOMER).reasons, ['owner_not_eligible', 'not_approved']);
  assert.deepEqual(liveFindings(both).headshots.map((found) => found.reasons), [['owner_not_eligible']]);
  assert.deepEqual(Object.keys(liveFindings(both).headshots[0].details), ['owner_not_eligible']);

  // Things that are not live are not findings, whatever is wrong with them.
  const notLive = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions.bytes = 0; } });
  assert.deepEqual(liveFindings(notLive), { clips: [], headshots: [], not_checked: 0 });

  throwsCode(() => liveFindings({ ...clean }), 'CV_NOT_AN_EVALUATION');
  const partial = world({ before: ({ snapshot }) => {
    snapshot.partial = true;
    snapshot.public_state = null;
    for (const l of snapshot.site.leaders) delete l.headshot_path;
  } });
  throwsCode(() => liveFindings(run(partial)), 'CV_SNAPSHOT_PARTIAL');
  assert.throws(() => { liveFindings(emptied).clips.push({}); }, TypeError);
});

test('a person who is live under one profile and now matched to another is flagged', () => {
  const result = liveWorld((s) => { s.public_state.ledger[0].leader_id = ROW_OTHER_2025; });
  assert.deepEqual(personIn(result, RETURNING).reasons, ['approval_stale']);
});

// ---------------------------------------------------------------------------------------------
// The two doors
// ---------------------------------------------------------------------------------------------

test('packetItems returns what is ready for a decision and nothing else', () => {
  const w = world({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions = null; } });
  const undecided = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  const items = packetItems(undecided);
  assert.deepEqual(items.people.map((item) => item.participant_id), [RETURNING, NEWCOMER, GUEST]);
  assert.deepEqual(items.clips.map((item) => item.format_id), [NEW_SOLO, GROUP]);
  assert.deepEqual(items.headshots.map((item) => item.participant_id), [NEWCOMER, GUEST]);
  assert.equal(items.clips[0], clipIn(undecided, NEW_SOLO));
});

test('packetItems refuses any item that is not ready for a packet', () => {
  const w = world({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions = null; } });
  const undecided = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  assert.deepEqual(packetItems(undecided, { clips: [GROUP] }).clips.map((item) => item.format_id), [GROUP]);
  assert.throws(() => packetItems(undecided, { clips: [GROUP, SOLO] }), (error) => {
    assert.equal(error.code, 'CV_NOT_ELIGIBLE');
    assert.deepEqual(error.items, [{ kind: 'clips', id: SOLO, reasons: ['owner_not_eligible', 'no_transcript', 'not_approved'] }]);
    assert.match(error.message, /no_transcript/);
    return true;
  });
  throwsCode(() => packetItems(undecided, { clips: ['no-such-clip'] }), 'CV_NOT_ELIGIBLE');
  throwsCode(() => packetItems(undecided, { people: [OUTSIDER] }), 'CV_NOT_ELIGIBLE');
  throwsCode(() => packetItems(undecided, { clip: [GROUP] }), 'CV_ELIGIBILITY_INPUT');
  throwsCode(() => packetItems(undecided, { clips: GROUP }), 'CV_ELIGIBILITY_INPUT');
});

test('publishItems returns only what is eligible', () => {
  const result = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions = null; } });
  const items = publishItems(result);
  assert.deepEqual(items.people.map((item) => item.participant_id), [RETURNING, NEWCOMER, GUEST]);
  assert.deepEqual(items.clips.map((item) => item.format_id), [NEW_SOLO, GROUP]);
  assert.deepEqual(items.headshots.map((item) => item.participant_id), [NEWCOMER, GUEST]);
  for (const item of [...items.people, ...items.clips, ...items.headshots]) assert.equal(item.eligible, true);
});

test('publishItems refuses any item that is not marked eligible', () => {
  const result = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions = null; } });
  assert.deepEqual(publishItems(result, { people: [RETURNING], clips: [GROUP] }).clips.map((item) => item.format_id), [GROUP]);
  // An item named twice comes back once.
  assert.deepEqual(publishItems(result, { clips: [GROUP, GROUP] }).clips.map((item) => item.format_id), [GROUP]);
  assert.throws(() => publishItems(result, { people: [RETURNING], clips: [SOLO, GROUP] }), (error) => {
    assert.equal(error.code, 'CV_NOT_ELIGIBLE');
    assert.deepEqual(error.items, [{ kind: 'clips', id: SOLO, reasons: ['no_transcript'] }]);
    return true;
  });
  // Ready for a packet is not eligible.
  const w = world();
  const undecided = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  assert.deepEqual(publishItems(undecided), { people: [], clips: [], headshots: [] });
  throwsCode(() => publishItems(undecided, { clips: [NEW_SOLO] }), 'CV_NOT_ELIGIBLE');
  throwsCode(() => publishItems(undecided, { people: [NEWCOMER] }), 'CV_NOT_ELIGIBLE');
  throwsCode(() => publishItems(undecided, { headshots: [NEWCOMER] }), 'CV_NOT_ELIGIBLE');
});

test('both doors refuse anything that evaluate did not return in this run', () => {
  const result = judged();
  const copies = {
    'a copy': { ...result },
    'a saved and reloaded result': JSON.parse(JSON.stringify(result)),
    'a hand-made object': { kind: result.kind, schema_version: 1, snapshot: { partial: false, age_ms: 0 }, people: [], clips: [{ format_id: SOLO, eligible: true, ready_for_packet: true, reasons: [] }], headshots: [] },
    nothing: null,
    'a list': [],
  };
  for (const [name, value] of Object.entries(copies)) {
    assert.equal(isEvaluation(value), false, name);
    throwsCode(() => packetItems(value), 'CV_NOT_AN_EVALUATION');
    throwsCode(() => publishItems(value), 'CV_NOT_AN_EVALUATION');
  }
  assert.equal(isEvaluation(result), true);
});

test('a result cannot be edited into saying yes', () => {
  const result = judged({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).captions = null; } });
  const item = clipIn(result, SOLO);
  assert.throws(() => { item.eligible = true; }, TypeError);
  assert.throws(() => { item.reasons.length = 0; }, TypeError);
  assert.throws(() => { result.clips.push({ format_id: 'made-up', eligible: true }); }, TypeError);
  assert.throws(() => { result.snapshot.partial = false; }, TypeError);
  assert.equal(clipIn(result, SOLO).eligible, false);
});

test('publishItems refuses a partial snapshot, an old snapshot and a clock behind the database', () => {
  const partial = world({ before: ({ snapshot }) => {
    snapshot.partial = true;
    snapshot.public_state = null;
    for (const l of snapshot.site.leaders) delete l.headshot_path;
  } });
  const fromPartial = run(partial);
  assert.deepEqual(fromPartial.notes.map((note) => note.code), ['partial_snapshot']);
  assert.equal(packetItems(fromPartial).clips.length, 3);
  throwsCode(() => publishItems(fromPartial), 'CV_SNAPSHOT_PARTIAL');

  const w = world();
  const limit = Date.parse(CAPTURED) + PUBLISH_MAX_SNAPSHOT_AGE_MS;
  assert.equal(publishItems(run(w, { now: new Date(limit) })).clips.length, 3);
  throwsCode(() => publishItems(run(w, { now: new Date(limit + 1) })), 'CV_SNAPSHOT_STALE');

  const behind = Date.parse(CAPTURED) - CLOCK_SKEW_ALLOWED_MS;
  const early = { after: ({ decisions }) => { for (const kind of ['people', 'clips', 'headshots']) for (const d of Object.values(decisions[kind])) d.decided_at = '2026-12-01T10:00:00Z'; } };
  assert.equal(publishItems(run(world(early), { now: new Date(behind) })).clips.length, 3);
  throwsCode(() => publishItems(run(world(early), { now: new Date(behind - 1) })), 'CV_CLOCK_BEHIND');
});

test('publishItems leaves out what is already live, and says so when asked for it by name', () => {
  const w = world({ before: ({ snapshot }) => {
    snapshot.public_state.ledger.push(ledgerRow());
    snapshot.public_state.clips.push(publicClipRow());
  }, after: ({ decisions }) => { delete decisions.clips[SOLO]; } });
  const result = run(w);
  assert.equal(clipIn(result, SOLO).eligible, true);
  assert.deepEqual(publishItems(result).clips.map((item) => item.format_id), [NEW_SOLO, GROUP]);
  assert.throws(() => publishItems(result, { clips: [SOLO] }), (error) => {
    assert.deepEqual(error.items, [{ kind: 'clips', id: SOLO, reasons: ['already_live'] }]);
    return true;
  });
  // A newly approved version of a live clip is something to publish.
  const recut = world({ before: ({ snapshot }) => {
    snapshot.public_state.ledger.push(ledgerRow({ review_version: 'v0' }));
    snapshot.public_state.clips.push(publicClipRow());
  } });
  assert.deepEqual(publishItems(run(recut)).clips.map((item) => item.format_id), [SOLO, NEW_SOLO, GROUP]);
});

// ---------------------------------------------------------------------------------------------
// What evaluate accepts, and what it leaves alone
// ---------------------------------------------------------------------------------------------

test('evaluate refuses inputs that do not pass their own checks', () => {
  const w = world();
  const bad = {
    'a snapshot with a field missing': { snapshot: (() => { const s = structuredClone(w.snapshot); delete s.people[0].status; return s; })() },
    'a snapshot that was not read-only': { snapshot: { ...structuredClone(w.snapshot), read_only: 'off' } },
    'an inputs file with an unknown section': { inputs: { ...w.inputs, people: { ...w.inputs.people, [GUEST]: { nickname: {} } } } },
    'decisions with a bad choice': { decisions: { ...w.decisions, clips: { ...w.decisions.clips, [SOLO]: { ...w.decisions.clips[SOLO], decision: 'yes' } } } },
    'no time': { now: undefined },
    'a time with no zone': { now: '2026-12-01T12:05:00' },
    'a time that is not one': { now: new Date('nope') },
    'host records of the wrong shape': { hostAssets: { 'asset-1': { downloadable: 'yes' } } },
  };
  for (const [name, change] of Object.entries(bad)) {
    assert.throws(() => evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: w.decisions, now: NOW, ...change }), (error) => {
      assert.equal(error.code, 'CV_ELIGIBILITY_INPUT', `${name}: ${error.message}`);
      return true;
    }, name);
  }
  throwsCode(() => evaluate(), 'CV_ELIGIBILITY_INPUT');
});

test('evaluate changes nothing it is given, and gives the same answer twice', () => {
  const w = world({ before: ({ snapshot }) => { snapClip(snapshot, SOLO).feedback = [feedbackRow(SOLO, 'v1')]; } });
  const before = JSON.stringify(w);
  const first = run(w);
  const second = run(w);
  assert.equal(JSON.stringify(w), before);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  // The caller's own objects are not frozen along with the result.
  assert.equal(Object.isFrozen(w.snapshot), false);
  assert.equal(Object.isFrozen(w.inputs.group_rosters['GS-1'].others[0]), false);
  w.inputs.group_rosters['GS-1'].others[0].cleared = false;
  assert.equal(clipIn(first, GROUP).others[0].cleared, true);
});

test('evaluate accepts a Date and a timestamp for the same moment', () => {
  const w = world();
  assert.deepEqual(run(w, { now: new Date(NOW) }), run(w, { now: NOW }));
  assert.equal(run(w).now, '2026-12-01T12:05:00.000Z');
  assert.equal(run(w).snapshot.age_ms, 5 * 60 * 1000);
  // The facts are judged as of the earlier of the two times: here, the snapshot's.
  assert.equal(run(w).judged_at, '2026-12-01T12:00:00.000Z');
});

test('names in the data cannot reach built-in properties', () => {
  const result = judged({ before: ({ snapshot }) => {
    const c = snapClip(snapshot, SOLO);
    c.format_id = 'constructor';
    c.siblings[0].format_id = 'constructor';
    c.kind = 'group';
    c.moment_id = 'toString';
  } });
  const item = clipIn(result, 'constructor');
  assert.deepEqual(item.reasons, []);
  assert.deepEqual(item.warnings, ['cast_unknown']);
  assert.equal(item.on_camera, null);
});

test('validateDecisions names each problem by its field and never repeats a value', () => {
  const w = world();
  const check = (change) => { const d = structuredClone(w.decisions); change(d); return validateDecisions(d); };
  const refused = (change, ...expected) => assert.deepEqual(check(change), { ok: false, errors: expected });
  refused((d) => { d.schema_version = 2; }, 'decisions.schema_version: must be 1');
  refused((d) => { d.packet_id = ' '; }, 'decisions.packet_id: not filled-in text');
  refused((d) => { delete d.approved_by; }, 'decisions.approved_by: missing');
  refused((d) => { d.extra = 1; }, 'decisions.extra: unknown field');
  refused((d) => { delete d.headshots; }, 'decisions.headshots: missing');
  refused((d) => { d.clips = []; }, 'decisions.clips: not an object');
  refused((d) => { d.people['not-a-uuid'] = d.people[RETURNING]; }, 'decisions.people.not-a-uuid: participant id is not a uuid');
  refused((d) => { d.clips[SOLO].decision = 'maybe'; }, `decisions.clips.${SOLO}.decision: must be one of: approve, hold, confidential`);
  refused((d) => { d.people[RETURNING].decision = 'confidential'; }, `decisions.people.${RETURNING}.decision: must be one of: approve, hold`);
  refused((d) => { d.clips[SOLO].decided_at = '2026-12-01'; }, `decisions.clips.${SOLO}.decided_at: not a timestamp with a zone`);
  // The feedback tick is gone (decision 34), so an old decisions file that carries one is refused.
  refused((d) => { d.clips[SOLO].feedback_read = true; }, `decisions.clips.${SOLO}.feedback_read: unknown field`);
  refused((d) => { d.clips[SOLO].stale = 'no'; }, `decisions.clips.${SOLO}.stale: not true or false`);
  refused((d) => { delete d.clips[SOLO].seen; }, `decisions.clips.${SOLO}.seen: missing (an approval records what was shown)`);
  refused((d) => { d.clips[SOLO].seen.content_sha256 = 'ABC'; }, `decisions.clips.${SOLO}.seen.content_sha256: not a 64-character hex hash`);
  refused((d) => { d.clips[SOLO].seen.title = ''; }, `decisions.clips.${SOLO}.seen.title: not filled-in text`);
  refused((d) => { d.clips[SOLO].seen.topic_id = 'sample-topic'; }, `decisions.clips.${SOLO}.seen.topic_id: not a uuid or null`);
  refused((d) => { d.clips[SOLO].seen.duration_ms = 1.5; }, `decisions.clips.${SOLO}.seen.duration_ms: not a whole number`);
  refused((d) => { d.clips[SOLO].seen.secret = 'value-that-must-not-be-echoed'; }, `decisions.clips.${SOLO}.seen.secret: unknown field`);
  refused((d) => { d.headshots[NEWCOMER].seen.file = ''; }, `decisions.headshots.${NEWCOMER}.seen.file: not filled-in text`);
  refused((d) => { d.people[RETURNING].seen.new_to_site = 'no'; }, `decisions.people.${RETURNING}.seen.new_to_site: not true or false`);
  refused((d) => { d.people[RETURNING] = 'approve'; }, `decisions.people.${RETURNING}: not an object`);
  assert.deepEqual(validateDecisions(null), { ok: false, errors: ['decisions: not an object'] });
  // A hold needs no record of what was shown, and notes are free text.
  assert.equal(check((d) => { d.clips[SOLO] = { decision: 'hold', decided_at: DECIDED, notes: 'Ask about the ending.' }; }).ok, true);
  assert.equal(check((d) => { d.people = {}; d.clips = {}; d.headshots = {}; }).ok, true);
});

// ---------------------------------------------------------------------------------------------
// The code lists
// ---------------------------------------------------------------------------------------------

test('every code is here, in a fixed order, with a plain sentence', () => {
  assert.deepEqual(PERSON_CODES, ['match_unconfirmed', 'leader_row_unusable', 'profile_incomplete', 'no_headshot', 'asked_for_takedown', 'approval_stale', 'not_approved']);
  assert.deepEqual(CLIP_CODES, ['owner_not_eligible', 'leader_row_mismatch', 'version_changed', 'client_confidential', 'no_captioned_landscape_video', 'no_transcript', 'taken_down_on_request', 'on_camera_asked_for_takedown', 'approval_stale', 'not_approved']);
  assert.deepEqual(HEADSHOT_CODES, ['owner_not_eligible', 'headshot_unusable', 'taken_down_on_request', 'approval_stale', 'not_approved']);
  // Since 2026-12-05 (decisions 34 and 35) nothing about permission, privacy or a review window
  // blocks. What used to block is a warning now, or gone.
  const retired = ['not_participating', 'release_refused', 'takedown_requested', 'no_delivery_evidence', 'no_portal_access', 'review_restricted', 'window_open', 'version_window_open', 'open_hold', 'open_edit_request', 'unread_feedback', 'sensitive_range', 'group_roster_missing', 'group_member_not_eligible', 'others_not_cleared'];
  for (const code of retired) assert.ok(![...PERSON_CODES, ...CLIP_CODES, ...HEADSHOT_CODES].includes(code), code);
  for (const code of ['review_restricted', 'open_hold', 'open_edit_request', 'sensitive_range']) assert.ok(WARNING_CODES.includes(code), code);
  assert.deepEqual(PERSON_CODES, Object.keys(PERSON_REASONS));
  assert.deepEqual(CLIP_CODES, Object.keys(CLIP_REASONS));
  assert.deepEqual(HEADSHOT_CODES, Object.keys(HEADSHOT_REASONS));
  assert.deepEqual(WARNING_CODES, Object.keys(WARNINGS));
  const sentences = [...Object.values(PERSON_REASONS), ...Object.values(CLIP_REASONS), ...Object.values(HEADSHOT_REASONS), ...Object.values(WARNINGS)];
  for (const sentence of sentences) {
    assert.ok(sentence.length > 10, sentence);
    assert.doesNotMatch(sentence, /[–—]|utiliz|leverag|synerg/i, sentence);
  }
});

test('reasons and warnings come out in the listed order, each with its sentence', () => {
  const result = judged({ before: ({ snapshot, inputs }) => {
    const p = snapPerson(snapshot, NEWCOMER);
    p.status = 'declined';
    p.releases[0].grants.content_license = false;
    p.headshots[0].superseded_at = CONFIRMED;
    snapLeader(snapshot, ROW_NEWCOMER).attached.quotes = 1;
    delete inputs.people[NEWCOMER].profile;
    const c = snapClip(snapshot, NEW_SOLO);
    c.leader_id = ROW_GUEST;
    c.holds = ['A note'];
    c.captions = null;
    c.video = null;
  }, after: ({ decisions }) => {
    decisions.people[NEWCOMER].decision = 'hold';
    decisions.clips[NEW_SOLO].decision = 'hold';
  } });
  const who = personIn(result, NEWCOMER);
  assert.deepEqual(who.reasons, ['leader_row_unusable', 'profile_incomplete', 'no_headshot', 'not_approved']);
  assert.deepEqual(who.warnings, ['portal_status', 'release_says_no']);
  assert.deepEqual(Object.keys(who.details), who.reasons);
  const what = clipIn(result, NEW_SOLO);
  assert.deepEqual(what.reasons, ['owner_not_eligible', 'leader_row_mismatch', 'no_captioned_landscape_video', 'no_transcript', 'not_approved']);
  assert.deepEqual(what.warnings, ['open_hold']);
  assert.deepEqual(Object.keys(what.details), what.reasons);
  const texts = [who, what].flatMap((item) => [...Object.values(item.details), ...Object.values(item.warning_details)]);
  for (const text of texts) assert.ok(text.endsWith('.'), text);
});

// ---------------------------------------------------------------------------------------------
// The content fingerprint
// ---------------------------------------------------------------------------------------------

const PARTS = { format_id: 'fmt-a', review_version: 'v1', event_year: 2026, kind: 'solo', title: 'Title', transcript: 'Words with an accent: café.', duration_ms: 60000, topic_id: null };

test('the clip fingerprint is built the way the database builds it', () => {
  // The same text is asserted against the database function in tests/public-2026-access.sql.
  const expected = 'cv-public-clip-v1|5:fmt-a|2:v1|4:2026|4:solo|5:Title|28:Words with an accent: café.|5:60000|-|';
  assert.equal(clipFingerprintText(PARTS), expected);
  assert.equal(clipFingerprint(PARTS), sha256Hex(expected));
  assert.match(clipFingerprint(PARTS), /^[0-9a-f]{64}$/);
  assert.equal(CLIP_FINGERPRINT_TAG, 'cv-public-clip-v1');
  assert.equal(clipFingerprintText({ ...PARTS, topic_id: TOPIC }), `${expected.slice(0, -2)}36:${TOPIC}|`);
});

test('the clip fingerprint changes with every part, and tells empty from missing', () => {
  const base = clipFingerprint(PARTS);
  const changes = { format_id: 'fmt-b', review_version: 'v2', event_year: 2027, kind: 'group', title: 'Title.', transcript: 'Words with an accent: cafe.', duration_ms: 60001, topic_id: TOPIC };
  const seen = new Set([base]);
  for (const [field, value] of Object.entries(changes)) {
    const changed = clipFingerprint({ ...PARTS, [field]: value });
    assert.ok(!seen.has(changed), field);
    seen.add(changed);
  }
  assert.notEqual(clipFingerprint({ ...PARTS, title: '' }), clipFingerprint({ ...PARTS, title: null }));
  assert.equal(clipFingerprintText({ ...PARTS, title: '' }).split('|')[5], '0:');
  assert.equal(clipFingerprintText({ ...PARTS, title: null }).split('|')[5], '-');
  // Parts cannot run into each other: moving a character across a boundary changes the text.
  assert.notEqual(clipFingerprint({ ...PARTS, format_id: 'fmt-a|2:v1', review_version: 'x' }), clipFingerprint({ ...PARTS, format_id: 'fmt-a', review_version: 'v1|1:x' }));
});

test('the clip fingerprint refuses a missing or mistyped part', () => {
  const refused = (change) => throwsCode(() => clipFingerprint({ ...PARTS, ...change }), 'CV_FINGERPRINT_REFUSED');
  refused({ title: undefined });
  refused({ transcript: 42 });
  refused({ duration_ms: '60000' });
  refused({ duration_ms: 60000.5 });
  refused({ event_year: NaN });
  refused({ topic_id: 'sample-topic' });
  refused({ topic_id: TOPIC.toUpperCase() });
  refused({ transcript: 'a\u0000b' });
  throwsCode(() => clipFingerprint(null), 'CV_FINGERPRINT_REFUSED');
  const { kind, ...withoutKind } = PARTS;
  assert.equal(kind, 'solo');
  throwsCode(() => clipFingerprint(withoutKind), 'CV_FINGERPRINT_REFUSED');
});

const QUOTE_PARTS = { format_id: 'fmt-a', review_version: 'v1', event_year: 2026, quote_text: 'Words with an accent: café.' };

test('the quote fingerprint is built the way the database builds it', () => {
  // The same texts are asserted against the database function in tests/public-2026-access.sql.
  const expected = 'cv-public-quote-v1|5:fmt-a|2:v1|4:2026|28:Words with an accent: café.|';
  assert.equal(quoteFingerprintText(QUOTE_PARTS), expected);
  assert.equal(quoteFingerprint(QUOTE_PARTS), sha256Hex(expected));
  assert.equal(QUOTE_FINGERPRINT_TAG, 'cv-public-quote-v1');
  assert.equal(quoteFingerprintText({ format_id: 'fmt-a', review_version: 'v1', event_year: null, quote_text: 'x' }), 'cv-public-quote-v1|5:fmt-a|2:v1|-|1:x|');
  // A quote and a clip never share a fingerprint, whatever their parts.
  assert.notEqual(quoteFingerprintText(QUOTE_PARTS).split('|')[0], clipFingerprintText(PARTS).split('|')[0]);
});

test('the quote fingerprint changes with every part and refuses a missing or mistyped one', () => {
  const seen = new Set([quoteFingerprint(QUOTE_PARTS)]);
  for (const [field, value] of Object.entries({ format_id: 'fmt-b', review_version: 'v2', event_year: 2027, quote_text: 'Words with an accent: cafe.' })) {
    const changed = quoteFingerprint({ ...QUOTE_PARTS, [field]: value });
    assert.ok(!seen.has(changed), field);
    seen.add(changed);
  }
  const refused = (change) => throwsCode(() => quoteFingerprint({ ...QUOTE_PARTS, ...change }), 'CV_FINGERPRINT_REFUSED');
  refused({ quote_text: undefined });
  refused({ quote_text: 42 });
  refused({ event_year: '2026' });
  refused({ quote_text: 'a\u0000b' });
  throwsCode(() => quoteFingerprint(null), 'CV_FINGERPRINT_REFUSED');
  assert.throws(() => quoteFingerprint({ ...QUOTE_PARTS, quote_text: 7 }), /^TypeError: quote fingerprint: quote_text must be text or null$/);
});
