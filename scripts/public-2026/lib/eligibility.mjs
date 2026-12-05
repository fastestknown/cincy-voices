// Who and what may go public, decided in one place.
//
//   evaluate({ snapshot, inputs, decisions, now, hostAssets })
//
//   snapshot    a saved snapshot that passes validateSnapshot (snapshot.mjs)
//   inputs      the inputs file, passing validateInputs (inputs.mjs)
//   decisions   Ford's decisions from one review packet, passing validateDecisions below, or
//               null when a packet is being built and nothing has been decided yet
//   now         the current time: a Date, or a timestamp with a zone
//   hostAssets  optional. What the video host says about each asset, keyed by asset ID:
//               { "<asset id>": { "downloadable": true } }. Only used for warnings.
//
// It returns, for every person, clip and headshot choice:
//   eligible          may be public now
//   ready_for_packet  nothing stands in the way except a decision Ford makes in a packet
//   reasons           why not, as codes in a fixed order, with one plain sentence per code in `details`
//   warnings          shown to Ford, never blocking, with a sentence per code in `warning_details`
//
// The packet builder and the publisher take their items from packetItems() and publishItems(),
// and the audit takes its findings from liveFindings(). All three accept only an object this
// module returned in this process. A saved evaluation is a record, never an input: load the
// snapshot, inputs and decisions again and call evaluate.
//
// An item that is already eligible needs no decision. When that comes from the ledger (it is
// live and unchanged), a packet shows it as already public and asks nothing about it.
//
// Rules of thumb used throughout:
//   - Unknown means no. A state the code does not recognize counts as the blocking one.
//   - Time is read conservatively. A window has closed only when it had closed by the time the
//     snapshot was taken, and by `now`. A fast local clock cannot close a window early.
//   - Approval binds to what Ford saw. A decision carries the facts of the item as shown in the
//     packet, and any difference from the snapshot voids it.
//   - Someone already public keeps their standing approval from the ledger, bound to the exact
//     version that is live, so the same rules can be re-run on live items (the audit).
//
// Pure: no files, network, environment or clock. Nothing passed in is changed.
import { isTimestamp, isUuid, validateInputs } from './inputs.mjs';
import { clipFamily, sha256Hex, validateSnapshot } from './snapshot.mjs';

export const EVALUATION_KIND = 'cv-public-2026-evaluation';
export const EVALUATION_SCHEMA_VERSION = 1;
export const DECISIONS_SCHEMA_VERSION = 1;

// The current participant release, as the portal writes its version. A signed copy is recorded
// as the permission basis when there is one. Since 2026-12-05 it is not required: Ford decided
// that consent given at sign-up is enough (see releaseStanding).
export const CURRENT_RELEASE_VERSION = 'v1.5';
// The publisher refuses a snapshot older than this, and a local clock this far behind the database's.
export const PUBLISH_MAX_SNAPSHOT_AGE_MS = 15 * 60 * 1000;
export const CLOCK_SKEW_ALLOWED_MS = 2 * 60 * 1000;
// The takedown tool stamps the ledger with this reason when the person asked for the takedown,
// followed by ":<participant id>" when the person who asked is not the item's owner.
export const TAKEDOWN_REASON_PERSON_REQUEST = 'participant_request';

// ---------------------------------------------------------------------------------------------
// Reason and warning codes. The order here is the order they are reported in.
// ---------------------------------------------------------------------------------------------

export const PERSON_REASONS = Object.freeze({
  not_participating: 'Declined, withdrew, or has a status the tools do not know',
  release_refused: 'Their latest signed release withholds the content licence or name and likeness, and no written exception is on record',
  takedown_requested: 'A takedown request is on record',
  match_unconfirmed: 'Ford has not confirmed their 2025 profile, or that they are new',
  leader_row_unusable: 'The profile row they would be published under cannot be used as it stands',
  no_delivery_evidence: 'No confirmed delivery notice with its time and message ID',
  no_portal_access: 'Portal access is not switched on for them',
  review_restricted: 'The portal marks their review as restricted',
  window_open: 'Their review window has not closed',
  profile_incomplete: 'New in 2026, and role or company is not confirmed',
  no_headshot: 'New in 2026 with no approved headshot',
  approval_stale: 'What Ford approved for them has changed since',
  not_approved: 'Ford has not approved their packet',
});

export const CLIP_REASONS = Object.freeze({
  owner_not_eligible: 'Its owner does not qualify',
  leader_row_mismatch: 'The portal files it under a different profile row than its owner\'s',
  version_changed: 'The approved version is not the portal\'s active version',
  version_window_open: 'This version was made after delivery and its own review window has not closed',
  open_hold: 'The portal shows a hold on it',
  open_edit_request: 'An edit request on it is still open',
  unread_feedback: 'Feedback on the current version has not been marked read by Ford',
  sensitive_range: 'It overlaps a recorded sensitive range, or cannot be placed against one',
  client_confidential: 'Marked confidential to a client',
  no_captioned_landscape_video: 'No ready captioned landscape video at this version',
  no_transcript: 'The caption file is missing or empty',
  group_roster_missing: 'A group clip with no confirmed list of who is on camera',
  group_member_not_eligible: 'Someone on camera does not qualify',
  others_not_cleared: 'Someone on camera who is not a participant has not been cleared by Ford',
  approval_stale: 'What Ford approved has changed since',
  not_approved: 'Ford has not approved it',
});

export const HEADSHOT_REASONS = Object.freeze({
  owner_not_eligible: 'The person does not qualify',
  headshot_unusable: 'The chosen file cannot be used',
  approval_stale: 'What Ford approved has changed since',
  not_approved: 'Ford has not approved it',
});

export const WARNINGS = Object.freeze({
  written_exception: 'Qualifies through a written exception, not a signed release',
  portal_never_opened: 'The portal has no record that they opened their review',
  portal_suggests_match: 'The portal lists a possible 2025 match, and the inputs file says they are new',
  portal_has_no_match: 'The portal lists no 2025 match, and the inputs file names one',
  rights_hold_on_profile: 'A rights hold is recorded against their public 2025 profile',
  taken_down_before: 'Something of theirs was taken down before',
  cohort_review_open: 'The portal\'s own review period for the class is still open',
  private_draft_label: 'The portal labels the clip a private draft',
  finishing_held: 'Finishing (sound or color) is held or not applied',
  sensitive_check_not_run: 'Its recording is not on record, so the sensitive-range check could not run',
  earlier_feedback: 'Feedback exists on an earlier version',
  playback_not_signed: 'The portal\'s video ID is not a signed one',
  downloads_enabled: 'The video has downloadable files switched on at the video host',
  video_host_not_checked: 'The video host record for this clip was not read',
  headshot_delivered_late: 'The headshot reached their portal after their review window started',
});

export const PERSON_CODES = Object.freeze(Object.keys(PERSON_REASONS));
export const CLIP_CODES = Object.freeze(Object.keys(CLIP_REASONS));
export const HEADSHOT_CODES = Object.freeze(Object.keys(HEADSHOT_REASONS));
export const WARNING_CODES = Object.freeze(Object.keys(WARNINGS));

const PARTICIPATING = new Set(['paid', 'consented', 'onboarded', 'guest']);
const REQUIRED_GRANTS = ['content_license', 'name_likeness'];
const FIRST_COHORT = 'round_one';
const TEST_COHORT = 'test';
const CLOSED_EDIT_STATES = new Set(['acknowledged', 'superseded']);
// What to do with a clip whose recording is not on record, so the sensitive-range check cannot run:
//   'never'        warn only
//   'same_person'  block when a sensitive range is recorded against someone in the clip (their
//                  participant record, their own profile row, or the 2025 profile they are
//                  matched to), and warn otherwise
//   'always'       block every such clip
// Ford's call. 'same_person' is what is built.
const WHEN_RECORDING_UNKNOWN = 'same_person';

const HEX64 = /^[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFilled = (value) => typeof value === 'string' && value.trim() !== '';
// A lookup by a key that comes from data. Never reaches the prototype.
const own = (map, key) => (map !== null && map !== undefined && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null);
const ms = (timestamp) => Date.parse(timestamp);
const iso = (millis) => new Date(millis).toISOString();

function refuse(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

// ---------------------------------------------------------------------------------------------
// The decisions file, as evaluate reads it
// ---------------------------------------------------------------------------------------------
//
//   {
//     "schema_version": 1,
//     "packet_id": "...", "approved_by": "...",
//     "people":    { "<participant id>": { "decision": "approve" | "hold", "decided_at": "...",
//                    "seen": { "publish_under": "<leader id>", "new_to_site": false,
//                              "role": "...", "company": "...", "content_sha256": "<64 hex>" } } },
//     "clips":     { "<format id>": { "decision": "approve" | "hold" | "confidential", "decided_at": "...",
//                    "feedback_read": true,
//                    "seen": { "review_version": "...", "manifest_sha256": "...", "captions_sha256": "...",
//                              "video_asset_id": "...", "kind": "solo", "duration_ms": 61000,
//                              "feedback_sha256": "<64 hex>", "title": "...", "topic_id": "<uuid or null>",
//                              "transcript_sha256": "<64 hex>", "content_sha256": "<64 hex>" } } },
//     "headshots": { "<participant id>": { "decision": "approve" | "hold", "decided_at": "...",
//                    "seen": { "deliverable_id": "<uuid>", "use_retouched": true, "file": "..." } } }
//   }
//
// "seen" is what the packet showed for that item. It is required with "approve". Each decision
// may also carry "stale": true (the packet reader sets it when the item's content hash no longer
// matches the packet) and free-text "notes". Unknown fields are errors.

const rule = (test, optional = false) => ({ test, optional });
const oneOf = (...allowed) => (v) => (allowed.includes(v) ? null : `must be one of: ${allowed.join(', ')}`);
const aTimestamp = (v) => (isTimestamp(v) ? null : 'not a timestamp with a zone');
const aFlag = (v) => (typeof v === 'boolean' ? null : 'not true or false');
const aText = (v) => (typeof v === 'string' ? null : 'not text');
const filledText = (v) => (isFilled(v) ? null : 'not filled-in text');
const textOrNull = (v) => (v === null || typeof v === 'string' ? null : 'not text or null');
const aUuid = (v) => (isUuid(v) ? null : 'not a uuid');
const uuidOrNull = (v) => (v === null || isUuid(v) ? null : 'not a uuid or null');
const aHash = (v) => (typeof v === 'string' && HEX64.test(v) ? null : 'not a 64-character hex hash');
const wholeNumber = (v) => (Number.isInteger(v) && v >= 0 ? null : 'not a whole number');

const PERSON_SEEN = {
  publish_under: rule(aUuid),
  new_to_site: rule(aFlag),
  role: rule(textOrNull),
  company: rule(textOrNull),
  content_sha256: rule(aHash),
};
const CLIP_SEEN = {
  review_version: rule(filledText),
  manifest_sha256: rule(filledText),
  captions_sha256: rule(textOrNull),
  video_asset_id: rule(textOrNull),
  kind: rule(textOrNull),
  duration_ms: rule(wholeNumber),
  feedback_sha256: rule(aHash),
  title: rule(filledText),
  topic_id: rule(uuidOrNull),
  transcript_sha256: rule(aHash),
  content_sha256: rule(aHash),
};
const HEADSHOT_SEEN = {
  deliverable_id: rule(aUuid),
  use_retouched: rule(aFlag),
  file: rule(filledText),
};

function checkFields(value, spec, path, errors) {
  if (!isObject(value)) {
    errors.push(`${path}: not an object`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(spec, key)) errors.push(`${path}.${key}: unknown field`);
  }
  for (const [key, { test, optional }] of Object.entries(spec)) {
    if (!Object.hasOwn(value, key)) {
      if (!optional) errors.push(`${path}.${key}: missing`);
      continue;
    }
    const problem = test(value[key]);
    if (problem) errors.push(`${path}.${key}: ${problem}`);
  }
}

function checkDecision(value, { choices, seenSpec, extra = {} }, path, errors) {
  const spec = {
    decision: rule(oneOf(...choices)),
    decided_at: rule(aTimestamp),
    stale: rule(aFlag, true),
    notes: rule(aText, true),
    seen: rule(() => null, true),
    ...extra,
  };
  checkFields(value, spec, path, errors);
  if (!isObject(value)) return;
  if (Object.hasOwn(value, 'seen')) checkFields(value.seen, seenSpec, `${path}.seen`, errors);
  else if (value.decision === 'approve') errors.push(`${path}.seen: missing (an approval records what was shown)`);
}

function checkDecisionMap(value, kind, keyProblem, path, errors) {
  if (!isObject(value)) {
    errors.push(`${path}: not an object`);
    return;
  }
  for (const [key, decision] of Object.entries(value)) {
    const problem = keyProblem(key);
    if (problem) errors.push(`${path}.${key}: ${problem}`);
    checkDecision(decision, kind, `${path}.${key}`, errors);
  }
}

const DECISION_KINDS = {
  people: { choices: ['approve', 'hold'], seenSpec: PERSON_SEEN },
  clips: { choices: ['approve', 'hold', 'confidential'], seenSpec: CLIP_SEEN, extra: { feedback_read: rule(aFlag) } },
  headshots: { choices: ['approve', 'hold'], seenSpec: HEADSHOT_SEEN },
};

// Never throws. `errors` is empty exactly when `ok` is true. Errors name the field, never its value.
export function validateDecisions(value) {
  const errors = [];
  if (!isObject(value)) return { ok: false, errors: ['decisions: not an object'] };
  const idKey = (key) => (isUuid(key) ? null : 'participant id is not a uuid');
  const formatKey = (key) => (isFilled(key) && key === key.trim() ? null : 'format id is empty or padded');
  checkFields(value, {
    schema_version: rule((v) => (v === DECISIONS_SCHEMA_VERSION ? null : `must be ${DECISIONS_SCHEMA_VERSION}`)),
    packet_id: rule(filledText),
    approved_by: rule(filledText),
    people: rule(() => null),
    clips: rule(() => null),
    headshots: rule(() => null),
  }, 'decisions', errors);
  if (Object.hasOwn(value, 'people')) checkDecisionMap(value.people, DECISION_KINDS.people, idKey, 'decisions.people', errors);
  if (Object.hasOwn(value, 'clips')) checkDecisionMap(value.clips, DECISION_KINDS.clips, formatKey, 'decisions.clips', errors);
  if (Object.hasOwn(value, 'headshots')) checkDecisionMap(value.headshots, DECISION_KINDS.headshots, idKey, 'decisions.headshots', errors);
  return { ok: errors.length === 0, errors };
}

function validateHostAssets(value) {
  const errors = [];
  if (!isObject(value)) return { ok: false, errors: ['hostAssets: not an object'] };
  for (const [assetId, record] of Object.entries(value)) {
    checkFields(record, { downloadable: rule(aFlag) }, `hostAssets.${assetId}`, errors);
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------------------------

// Collects reasons for one item. A reason marked `approval` is one that only a decision in a
// packet can clear. A code is approval-only when every sentence filed under it is.
function reasonList(order) {
  const found = new Map();
  return {
    add(code, text, { approval = false } = {}) {
      if (!order.includes(code)) throw new Error(`eligibility: "${code}" is not a known code here`);
      const entry = found.get(code) ?? { texts: [], approval: true };
      if (!entry.texts.includes(text)) entry.texts.push(text);
      entry.approval = entry.approval && approval;
      found.set(code, entry);
    },
    has: (code) => found.has(code),
    any: () => found.size > 0,
    onlyApproval: () => [...found.values()].every((entry) => entry.approval),
    // The same question, leaving some codes out of it.
    anyBut: (...skip) => [...found.keys()].some((code) => !skip.includes(code)),
    onlyApprovalBut: (...skip) => [...found].every(([code, entry]) => skip.includes(code) || entry.approval),
    codes: () => order.filter((code) => found.has(code)),
    details: () => Object.fromEntries(order.filter((code) => found.has(code)).map((code) => [code, found.get(code).texts.join(' ')])),
  };
}

const warningList = () => reasonList(WARNING_CODES);

function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function readNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.getTime();
  if (isTimestamp(now)) return ms(now);
  throw refuse('CV_ELIGIBILITY_INPUT', 'evaluate: `now` must be a Date or a timestamp with a zone');
}

function mustPass(what, result) {
  if (result.ok) return;
  const shown = result.errors.slice(0, 20).join('\n');
  const more = result.errors.length > 20 ? `\n... and ${result.errors.length - 20} more` : '';
  throw refuse('CV_ELIGIBILITY_INPUT', `evaluate: the ${what} did not pass its check:\n${shown}${more}`, { errors: result.errors });
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// The feedback Ford is asked to mark read, as one hash. The packet records it with his tick, so
// a note added after the packet was built is not covered by an earlier tick.
export function feedbackFingerprint(rows) {
  const lines = rows
    .map((row) => JSON.stringify([row.format_id, row.review_version, row.revision, row.note, row.in_ms ?? null, row.out_ms ?? null, ms(row.saved_at)]))
    .sort();
  return sha256Hex(`[${lines.join(',')}]`);
}

// ---------------------------------------------------------------------------------------------
// What is already public, from the ledger
// ---------------------------------------------------------------------------------------------

function readLedger(snapshot) {
  const out = {
    known: snapshot.public_state !== null,
    liveClip: new Map(), // format id -> live ledger row
    liveHeadshot: new Map(), // participant id -> live ledger row
    liveAppearances: new Map(), // participant id -> live rows they own or appear in
    downByParticipant: new Map(),
    downByFormat: new Map(),
    askedForTakedown: new Map(), // participant id -> latest takedown time (ms) at their own request
    publicClip: new Map(), // ledger id -> public clip row
  };
  if (!out.known) return out;
  for (const row of snapshot.public_state.clips) out.publicClip.set(row.ledger_id, row);
  for (const row of snapshot.public_state.ledger) {
    if (row.is_drill) continue;
    if (row.takedown_at === null) {
      if (row.item_kind === 'clip' && row.format_id) out.liveClip.set(row.format_id, row);
      if (row.item_kind === 'headshot' && row.participant_id) out.liveHeadshot.set(row.participant_id, row);
      const involved = new Set([row.participant_id, ...row.on_camera_participant_ids].filter(Boolean));
      for (const id of involved) pushTo(out.liveAppearances, id, row);
      continue;
    }
    if (row.participant_id) pushTo(out.downByParticipant, row.participant_id, row);
    if (row.item_kind === 'clip' && row.format_id) pushTo(out.downByFormat, row.format_id, row);
    const reason = row.takedown_reason ?? '';
    if (reason === TAKEDOWN_REASON_PERSON_REQUEST || reason.startsWith(`${TAKEDOWN_REASON_PERSON_REQUEST}:`)) {
      const named = reason.slice(TAKEDOWN_REASON_PERSON_REQUEST.length + 1).trim();
      // A reason that names nobody readable counts against the item's owner.
      const who = isUuid(named) ? named : row.participant_id;
      if (who) out.askedForTakedown.set(who, Math.max(out.askedForTakedown.get(who) ?? 0, ms(row.takedown_at)));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------------

const GRANT_NAMES = { content_license: 'the content licence', name_likeness: 'name and likeness' };

// What their signed participant releases say. Ford decided on 2026-12-05 that consent given at
// sign-up is enough, so a signed release is not required. A signed release that says no still
// counts:
//   'current'  the latest is the current version and grants both: it is the permission basis
//   'refused'  the latest withholds a needed grant (any value but true). Rows signed at the same
//              moment are read together, and a refusal in any of them counts.
//   'none'     nothing signed, or an older version that refuses nothing. A grant the document
//              does not mention is not a refusal.
// Withdrawals are handled apart (takedown_requested). The portal's own grant check (granted) is
// not used: it says no whenever nothing is signed, and everything else it counts is read here
// or there.
function releaseStanding(person) {
  const rows = person.releases.filter((row) => row.subject_type === 'participant' && row.document_key === 'participant_release');
  if (rows.length === 0) return { state: 'none' };
  const newest = Math.max(...rows.map((row) => ms(row.signed_at)));
  const latest = rows.filter((row) => ms(row.signed_at) === newest);
  const withheld = REQUIRED_GRANTS.filter((grant) => latest.some((row) => Object.hasOwn(row.grants, grant) && row.grants[grant] !== true));
  if (withheld.length > 0) {
    const versions = [...new Set(latest.map((row) => row.document_version))].sort().join(', ');
    const names = withheld.map((grant) => GRANT_NAMES[grant]).join(' or ');
    return { state: 'refused', problem: `Their latest signed release (${versions}) does not grant ${names}.` };
  }
  const current = latest.find((row) => row.document_version === CURRENT_RELEASE_VERSION
    && REQUIRED_GRANTS.every((grant) => row.grants[grant] === true));
  return current ? { state: 'current', consent_id: current.consent_id } : { state: 'none' };
}

// The profile row their 2026 material goes under: their own row when they are new to the site,
// the confirmed public 2025 row when they are returning.
function publishTarget(person, match, leaders) {
  if (!match) return { new_to_site: null, leader_id: null, problems: [] };
  const problems = [];
  const own = person.leader_id === null ? null : leaders.get(person.leader_id) ?? null;
  if (match.public_leader_id === null) {
    if (person.leader_id === null) problems.push('They have no profile row to publish under.');
    else if (!own) problems.push('Their profile row is not in the snapshot.');
    else {
      if (own.cohort === TEST_COHORT) problems.push('Their profile row is in the test group.');
      if (own.cohort === FIRST_COHORT) problems.push('Their profile row is a 2025 one, so they are not new. Confirm the match instead.');
      if (own.attached.segments + own.attached.quotes + own.attached.thread_items > 0) {
        problems.push('Their profile row already has clips, quotes or topic entries attached.');
      }
    }
    return { new_to_site: true, leader_id: person.leader_id, problems };
  }
  const target = leaders.get(match.public_leader_id) ?? null;
  if (!target) problems.push('The matched 2025 profile is not in the snapshot.');
  else {
    if (target.cohort !== FIRST_COHORT) problems.push('The matched profile is not a 2025 profile.');
    if (target.visibility !== 'public') problems.push('The matched 2025 profile is not public.');
  }
  if (own && own.id !== match.public_leader_id && own.visibility === 'public') {
    problems.push('Their separate 2026 profile row is public, so they would appear twice.');
  }
  return { new_to_site: false, leader_id: match.public_leader_id, problems };
}

function personBase(ctx, person) {
  const id = person.participant_id;
  const entry = own(ctx.inputs.people, id) ?? {};
  const reasons = reasonList(PERSON_CODES);
  const warnings = warningList();

  if (!PARTICIPATING.has(person.status)) reasons.add('not_participating', `Their status in the portal is "${person.status}".`);

  // Permission: consent given at sign-up (Ford, 2026-12-05). The ledger records the strongest
  // basis on file: a signed current release, else a written exception, else sign-up consent.
  // A signed release that withholds a needed grant keeps them out unless an exception is on file.
  const release = releaseStanding(person);
  let basis = { permission_basis: null, consent_id: null, exception_reference: null };
  if (release.state === 'current') basis = { permission_basis: 'participant_release', consent_id: release.consent_id, exception_reference: null };
  else if (entry.exception) {
    basis = { permission_basis: 'written_exception', consent_id: null, exception_reference: entry.exception.reference };
    warnings.add('written_exception', release.state === 'refused'
      ? `They qualify through the written exception in the inputs file. ${release.problem}`
      : 'They qualify through the written exception in the inputs file, not a signed release.');
  } else if (release.state === 'refused') reasons.add('release_refused', release.problem);
  else basis = { permission_basis: 'signup_consent', consent_id: null, exception_reference: null };

  if (person.revocations.length > 0) {
    const scopes = [...new Set(person.revocations.map((row) => row.scope))].sort().join(', ');
    reasons.add('takedown_requested', `The portal records ${person.revocations.length} withdrawal${person.revocations.length === 1 ? '' : 's'} (scope: ${scopes}).`);
  }
  const asked = ctx.ledger.askedForTakedown.get(id);
  if (asked !== undefined) {
    reasons.add('takedown_requested', `Something of theirs was taken down at their own request on ${iso(asked).slice(0, 10)}.`);
  }

  // Which profile.
  const match = entry.match ?? null;
  const target = publishTarget(person, match, ctx.leaders);
  if (!match) reasons.add('match_unconfirmed', 'Ford has not confirmed whether they have a 2025 profile.');
  for (const problem of target.problems) reasons.add('leader_row_unusable', problem);
  if (match && match.public_leader_id === null && person.match_hint.candidate_count > 0) {
    warnings.add('portal_suggests_match', 'The portal lists a possible 2025 match for them. Publishing them as new would give them a second profile.');
  }
  if (match && match.public_leader_id !== null && person.match_hint.candidate_count === 0) {
    warnings.add('portal_has_no_match', 'The portal lists no 2025 match for them.');
  }
  if (target.new_to_site === false && ctx.snapshot.sensitive.rights_holds.some((hold) => hold.leader_id === target.leader_id)) {
    warnings.add('rights_hold_on_profile', 'A rights hold is recorded against footage on their 2025 profile.');
  }

  // Delivery, access and the review window.
  const delivery = entry.delivery ?? null;
  let evidence = false;
  if (!delivery) reasons.add('no_delivery_evidence', 'No delivery notice is recorded for them in the inputs file.');
  else if (person.notice_at === null) reasons.add('no_delivery_evidence', 'The snapshot was taken without their notice time. Take a new snapshot.');
  else if (ms(delivery.notice_at) !== ms(person.notice_at)) {
    reasons.add('no_delivery_evidence', 'The notice time in the inputs file is not the one this snapshot was taken with. Take a new snapshot.');
  } else evidence = true;

  if (!person.has_sign_in) reasons.add('no_portal_access', 'They have no sign-in on record.');
  if (person.portal.owner_access === false) reasons.add('no_portal_access', 'The portal\'s own access check says no.');
  else if (person.portal.owner_access !== true) reasons.add('no_portal_access', 'The portal\'s own access check gave no answer.');
  if (person.portal.restricted === true) {
    reasons.add('review_restricted', 'A rights hold, a withheld 2025 clip or a no-use request is on their profile row.');
  }

  if (person.window === null) reasons.add('window_open', 'No review window could be worked out, because no notice time was given.');
  else {
    const granted = person.portal.access_granted_at;
    if (granted !== null && ms(person.window.start) < ms(granted)) {
      reasons.add('window_open', 'The window in the snapshot starts before portal access was switched on.');
    }
    if (ctx.atMs < ms(person.window.end)) reasons.add('window_open', `Their review window closes at ${iso(ms(person.window.end))}.`);
  }

  if (target.new_to_site === true && !entry.profile) reasons.add('profile_incomplete', 'Their role and company are not confirmed in the inputs file.');

  if (person.portal.review_opened_at === null) warnings.add('portal_never_opened', 'The portal has no record that they opened their review.');
  const cohortClose = ctx.snapshot.event.cohort_review_close_at;
  if (cohortClose !== null && ctx.atMs < ms(cohortClose)) {
    warnings.add('cohort_review_open', `The portal's own review period for the class runs until ${iso(ms(cohortClose))}.`);
  }
  if ((ctx.ledger.downByParticipant.get(id) ?? []).length > 0) {
    warnings.add('taken_down_before', 'Something of theirs was published and then taken down. See the ledger for the reason.');
  }

  return { person, entry, reasons, warnings, target, basis, evidence, headshot: null };
}

// The headshot choice in the inputs file, checked on its own (not yet against its owner).
function headshotOwn(ctx, state) {
  const { person, entry } = state;
  const choice = entry.headshot ?? null;
  if (!choice) return null;
  const id = person.participant_id;
  const reasons = reasonList(HEADSHOT_CODES);
  const warnings = warningList();
  const file = person.headshots.find((row) => row.deliverable_id === choice.deliverable_id) ?? null;
  let location = null;
  if (!file) reasons.add('headshot_unusable', 'The chosen file is not among their headshots in the portal.');
  else {
    location = (choice.use_retouched ? file.retouched_url : file.url) || null;
    if (file.superseded_at !== null) reasons.add('headshot_unusable', 'The chosen file was replaced by a newer one.');
    if (file.delivered_at === null) reasons.add('headshot_unusable', 'The chosen file was never delivered to them in the portal.');
    if (location === null) {
      reasons.add('headshot_unusable', choice.use_retouched ? 'No retouched version is on file.' : 'The file has no stored location.');
    }
    if (choice.use_retouched && file.retouched_reviewed_at === null) reasons.add('headshot_unusable', 'The retouched version has not been reviewed.');
    if (file.delivered_at !== null && person.window !== null && ms(file.delivered_at) > ms(person.window.start)) {
      warnings.add('headshot_delivered_late', `It reached their portal on ${iso(ms(file.delivered_at)).slice(0, 10)}, after their review window started.`);
    }
  }

  const decision = own(ctx.decisions?.headshots, id);
  const live = ctx.ledger.liveHeadshot.get(id) ?? null;
  // Is the live picture the one chosen here? The ledger names the file it was made from, and
  // keeps the version and stored location Ford saw when the publisher recorded them.
  const shown = live !== null && isObject(live.evidence?.seen) ? live.evidence.seen : null;
  const liveIsChoice = live !== null
    && live.source_deliverable_id === choice.deliverable_id
    && (shown === null || typeof shown.use_retouched !== 'boolean' || shown.use_retouched === choice.use_retouched)
    && (shown === null || typeof shown.file !== 'string' || shown.file === location);
  let approval = null;
  if (decision) {
    if (decision.decision !== 'approve') reasons.add('not_approved', 'Held in the packet.', { approval: true });
    else if (ms(decision.decided_at) > ctx.nowMs + CLOCK_SKEW_ALLOWED_MS) reasons.add('not_approved', 'The decision is dated in the future.', { approval: true });
    else {
      approval = packetApproval(ctx, decision);
      const { seen } = decision;
      if (decision.stale === true) reasons.add('approval_stale', 'The packet content changed after the decision.', { approval: true });
      if (seen.deliverable_id !== choice.deliverable_id || seen.use_retouched !== choice.use_retouched) {
        reasons.add('approval_stale', 'A different file or version is chosen now than the one approved.', { approval: true });
      } else if (seen.file !== location) reasons.add('approval_stale', 'The stored file changed after the decision.', { approval: true });
    }
  } else if (liveIsChoice) approval = ledgerApproval(live);
  else if (live) reasons.add('not_approved', 'A different file is chosen now than the one that is live, and Ford has not approved it.', { approval: true });
  else reasons.add('not_approved', 'Ford has not approved it.', { approval: true });

  if ((ctx.ledger.downByParticipant.get(id) ?? []).some((row) => row.item_kind === 'headshot')) {
    warnings.add('taken_down_before', 'A headshot of theirs was published and then taken down.');
  }
  return { choice, file, location, reasons, warnings, approval, live, liveIsChoice };
}

const liveHeadshot = (row, sameFile) => ({
  ledger_id: row.id,
  source_deliverable_id: row.source_deliverable_id,
  published_at: row.published_at,
  // True when the live picture was made from the file this item describes. When it is false the
  // item describes a replacement, and its reasons are about the replacement.
  same_file: sameFile,
});

const packetApproval = (ctx, decision) => ({
  source: 'packet',
  packet_id: ctx.decisions.packet_id,
  approved_by: ctx.decisions.approved_by,
  decided_at: decision.decided_at,
});

const ledgerApproval = (row) => ({
  source: 'ledger',
  ledger_id: row.id,
  packet_id: row.packet_id,
  approved_by: row.approved_by,
  decided_at: row.approved_at,
  content_sha256: row.content_sha256,
});

function personApproval(ctx, state) {
  const { person, entry, reasons, target } = state;
  const id = person.participant_id;
  const decision = own(ctx.decisions?.people, id);
  const liveRows = ctx.ledger.liveAppearances.get(id) ?? [];
  state.approval = null;
  if (decision) {
    if (decision.decision !== 'approve') reasons.add('not_approved', 'Held in the packet.', { approval: true });
    else if (ms(decision.decided_at) > ctx.nowMs + CLOCK_SKEW_ALLOWED_MS) reasons.add('not_approved', 'The decision is dated in the future.', { approval: true });
    else {
      const { seen } = decision;
      state.approval = { ...packetApproval(ctx, decision), content_sha256: seen.content_sha256 };
      if (decision.stale === true) reasons.add('approval_stale', 'The packet content for them changed after the decision.', { approval: true });
      if (seen.publish_under !== target.leader_id || seen.new_to_site !== target.new_to_site) {
        reasons.add('approval_stale', 'The confirmed profile match changed after the decision.', { approval: true });
      }
      // With no confirmed profile at all, profile_incomplete already says so.
      if (target.new_to_site === true && entry.profile && (entry.profile.role !== seen.role || entry.profile.company !== seen.company)) {
        reasons.add('approval_stale', 'The confirmed role or company changed after the decision.', { approval: true });
      }
    }
  } else if (liveRows.length > 0) {
    // Already public: the approval that put them there stands.
    state.approval = { source: 'ledger' };
    const own = liveRows.filter((row) => row.participant_id === id);
    if (target.leader_id !== null && own.some((row) => row.leader_id !== target.leader_id)) {
      reasons.add('approval_stale', 'Their live items sit under a different profile than the confirmed match.', { approval: true });
    }
  } else reasons.add('not_approved', 'Ford has not approved their packet.', { approval: true });

  // Someone new to the site needs a usable, approved headshot, or their card would show a gap.
  // A headshot of theirs that is already live fills it, whatever is chosen to replace it.
  if (target.new_to_site === true && !ctx.ledger.liveHeadshot.has(id)) {
    const shot = state.headshot;
    if (!shot) reasons.add('no_headshot', 'No headshot is chosen for them in the inputs file.');
    else if (shot.reasons.has('headshot_unusable')) reasons.add('no_headshot', 'The chosen headshot cannot be used.');
    else if (shot.reasons.any()) reasons.add('no_headshot', 'Their headshot is not approved yet.', { approval: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Clips
// ---------------------------------------------------------------------------------------------

// The active version of every format of the same moment (this clip and its other shapes).
function activeVersions(clip) {
  const active = new Map();
  for (const sibling of clip.siblings) if (sibling.active) active.set(sibling.format_id, sibling.review_version);
  active.set(clip.format_id, clip.review_version);
  return active;
}

// The feedback that counts now: the notes left on a version that is active for its format, this
// clip's or one of its other shapes'. Notes on earlier versions are only counted in a warning. The
// review packet shows exactly these rows, and Ford's "feedback read" tick covers exactly them.
export function feedbackOnActiveVersions(clip) {
  const active = activeVersions(clip);
  return clip.feedback.filter((row) => active.get(row.format_id) === row.review_version);
}

// An edit request is closed when it was acknowledged or superseded, or when its result is the
// version that is active now. Every other state is open, including ones this code has never seen.
function openEditRequests(clip, active) {
  const open = new Map();
  for (const row of [...clip.edit_status, ...clip.edit_jobs]) {
    if (CLOSED_EDIT_STATES.has(row.state)) continue;
    const result = row.result_version ?? null;
    if (row.state === 'ready' && result !== null && active.get(row.format_id) === result) continue;
    open.set(`${row.format_id}|${row.state ?? 'unknown'}`, { format_id: row.format_id, state: row.state ?? 'unknown' });
  }
  return [...open.values()];
}

function numericWindow(window) {
  if (!window) return null;
  const start = typeof window.start_ms === 'number' ? window.start_ms : NaN;
  const end = typeof window.end_ms === 'number' ? window.end_ms : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null;
}

// Every recorded range a clip must stay clear of: rights holds (in the time of the root
// recording) and boundaries that have not been withdrawn. A boundary names both a source and
// its root, so its two ranges are checked against either.
function sensitiveRanges(snapshot) {
  const ranges = [];
  for (const hold of snapshot.sensitive.rights_holds) {
    ranges.push({ base: 'root', id: hold.root_media_id, start: hold.start_ms, end: hold.end_ms, leader_id: hold.leader_id, participant_id: null });
  }
  for (const boundary of snapshot.sensitive.operator_boundaries) {
    if (boundary.revoked_at !== null) continue;
    const spans = [
      [boundary.sensitive_start_ms, boundary.sensitive_end_ms],
      [boundary.prior_drop_start_ms, boundary.prior_drop_end_ms],
    ];
    for (const [start, end] of spans) {
      const about = { start, end, leader_id: boundary.leader_id, participant_id: boundary.participant_id };
      ranges.push({ base: 'root', id: boundary.root_media_id, ...about });
      ranges.push({ base: 'source', id: boundary.source_id, ...about });
    }
  }
  return ranges;
}

// Every way the clip is tied to a recording, each with the windows it is known to cover there.
// A tie with no window means the clip comes from that recording at a place that is not on record.
function recordingTies(clip, snapshot) {
  const ties = new Map();
  const tie = (base, id, window) => {
    const key = `${base}|${id}`;
    const entry = ties.get(key) ?? { base, id, windows: [] };
    if (window) entry.windows.push(window);
    ties.set(key, entry);
  };
  const metaWindow = numericWindow(clip.source.window);
  const sources = new Map(); // source id -> windows in that source's time
  if (clip.source.source_id) sources.set(clip.source.source_id, metaWindow ? [metaWindow] : []);
  if (clip.membership) {
    const member = clip.membership;
    const window = member.revoked_at === null ? numericWindow({ start_ms: member.start_ms, end_ms: member.end_ms }) : null;
    const known = sources.get(member.source_id) ?? [];
    if (window) known.push(window);
    sources.set(member.source_id, known);
  }
  for (const [sourceId, windows] of sources) {
    tie('source', sourceId, null);
    for (const window of windows) tie('source', sourceId, window);
    for (const binding of snapshot.sensitive.source_bindings) {
      if (binding.source_id !== sourceId) continue;
      tie('root', binding.root_media_id, null);
      // A withdrawn binding still says the source belongs to that root, but not where.
      if (binding.revoked_at !== null) continue;
      for (const window of windows) {
        tie('root', binding.root_media_id, { start: window.start + binding.root_offset_ms, end: window.end + binding.root_offset_ms });
      }
    }
  }
  if (clip.source.root_media_id) {
    // With no source named, the recorded window is already in the root's own time.
    tie('root', clip.source.root_media_id, clip.source.source_id ? null : metaWindow);
  }
  return [...ties.values()];
}

// `shown` is everyone the clip shows: its owner and the other participants on camera.
function checkSensitive(ctx, clip, shown, reasons, warnings) {
  const ties = recordingTies(clip, ctx.snapshot);
  if (ties.length === 0) {
    // The rows that stand for those people: the row the clip is filed under, each person's own
    // row, and the profile each is published under.
    const rows = new Set([clip.leader_id]);
    for (const id of shown) {
      const state = ctx.states.get(id);
      if (state) rows.add(state.person.leader_id).add(state.target.leader_id);
    }
    rows.delete(null);
    const aboutThem = ctx.ranges.some((range) => rows.has(range.leader_id) || shown.includes(range.participant_id));
    if (WHEN_RECORDING_UNKNOWN === 'always') {
      reasons.add('sensitive_range', 'Its recording is not on record, so it cannot be placed against the recorded sensitive ranges.');
    } else if (WHEN_RECORDING_UNKNOWN === 'same_person' && aboutThem) {
      reasons.add('sensitive_range', 'Its recording is not on record, and a sensitive range is recorded against someone in it.');
    } else warnings.add('sensitive_check_not_run', 'Its recording is not on record, so the sensitive-range check could not run.');
    return;
  }
  for (const tie of ties) {
    const ranges = ctx.ranges.filter((range) => range.base === tie.base && range.id === tie.id);
    if (ranges.length === 0) continue;
    if (tie.windows.length === 0) {
      reasons.add('sensitive_range', 'It comes from a recording with a recorded sensitive range, and its place in that recording is not on record.');
      continue;
    }
    const overlaps = tie.windows.some((window) => ranges.some((range) => range.start < window.end && range.end > window.start));
    if (overlaps) reasons.add('sensitive_range', 'It overlaps a recorded sensitive range.');
  }
}

// Who is on camera. The per-clip list wins over the per-session list. A solo clip with neither
// shows its owner only. Any other kind with neither is unknown.
function onCamera(ctx, clip) {
  const family = clipFamily(clip.moment_id);
  const override = own(ctx.inputs.on_camera_overrides, clip.format_id);
  const roster = own(ctx.inputs.group_rosters, family);
  const listed = override?.participants ?? roster?.participants ?? null;
  const known = listed !== null || clip.kind === 'solo';
  const participants = [...new Set([clip.owner_participant_id, ...(listed ?? [])])].sort();
  const others = (roster?.others ?? []).map((other) => ({ label: other.label, cleared: other.cleared === true }));
  return { family, known, participants, others };
}

function clipItem(ctx, clip) {
  const reasons = reasonList(CLIP_CODES);
  const warnings = warningList();
  const ownerState = ctx.states.get(clip.owner_participant_id);
  const owner = ownerState.person;
  const live = ctx.ledger.liveClip.get(clip.format_id) ?? null;
  const cast = onCamera(ctx, clip);
  // A live clip is also judged against the people the ledger recorded on camera when it was
  // published, so a later change to the list cannot hide someone.
  const shown = [...new Set([...cast.participants, ...(live ? live.on_camera_participant_ids : [])])].sort();

  if (ownerState.reasons.any()) {
    reasons.add('owner_not_eligible', `Its owner does not qualify yet (${ownerState.reasons.codes().join(', ')}).`, { approval: ownerState.reasons.onlyApproval() });
  }
  if (clip.leader_id !== owner.leader_id) {
    reasons.add('leader_row_mismatch', 'The portal files this clip under a different profile row than its owner\'s.');
  }

  // The review window of this exact version, when it was made after delivery.
  let windowClosedAt = null;
  if (clip.version_window !== null && owner.window !== null) {
    windowClosedAt = clip.version_window.end;
    if (ms(clip.version_window.start) > ms(owner.window.start) && ctx.atMs < ms(clip.version_window.end)) {
      reasons.add('version_window_open', `This version was made after delivery. Its own review window closes at ${iso(ms(clip.version_window.end))}.`);
    }
  }

  if (!clip.holds_readable) reasons.add('open_hold', 'The portal\'s hold notes on this clip could not be read.');
  else if (clip.holds.length > 0) reasons.add('open_hold', `The portal shows ${clip.holds.length} hold note${clip.holds.length === 1 ? '' : 's'} on this clip.`);

  const active = activeVersions(clip);
  const openEdits = openEditRequests(clip, active);
  if (openEdits.length > 0) {
    const list = openEdits.map((edit) => `${edit.state} on ${edit.format_id}`).sort().join('; ');
    reasons.add('open_edit_request', `Still open: ${list}.`);
  }

  const activeFeedback = feedbackOnActiveVersions(clip);
  const feedbackSha = feedbackFingerprint(activeFeedback);
  if (clip.feedback.length > activeFeedback.length) {
    warnings.add('earlier_feedback', `${clip.feedback.length - activeFeedback.length} note${clip.feedback.length - activeFeedback.length === 1 ? '' : 's'} on an earlier version.`);
  }

  checkSensitive(ctx, clip, shown, reasons, warnings);

  if (ctx.inputs.confidential_clips.includes(clip.format_id)) reasons.add('client_confidential', 'Listed as confidential in the inputs file.');

  const video = clip.video;
  // The public table refuses a clip with no length.
  if (!(clip.duration_ms > 0)) reasons.add('no_captioned_landscape_video', 'The clip\'s length is not on record.');
  if (video === null) reasons.add('no_captioned_landscape_video', 'No captioned landscape video is on record.');
  else {
    if (video.status !== 'ready') reasons.add('no_captioned_landscape_video', 'The captioned video is not ready.');
    if (!video.asset_id || !video.playback_id) reasons.add('no_captioned_landscape_video', 'The captioned video has no asset or video ID on record.');
    if (video.review_version !== clip.review_version) reasons.add('no_captioned_landscape_video', 'The captioned video was made from a different version than the active one.');
    if (video.policy !== 'signed') warnings.add('playback_not_signed', 'The portal\'s video ID for this clip is not a signed one.');
    if (ctx.hostAssets !== null && video.asset_id) {
      const record = own(ctx.hostAssets, video.asset_id);
      if (record === null) warnings.add('video_host_not_checked', 'The video host record for this clip was not read.');
      else if (record.downloadable) warnings.add('downloads_enabled', 'The video host has downloadable files switched on for this video.');
    }
  }

  const captions = clip.captions;
  const captionBytes = captions === null ? NaN : Number(captions.bytes);
  if (captions === null || !captions.key) reasons.add('no_transcript', 'No caption file is on record.');
  else if (!(captionBytes > 0)) reasons.add('no_transcript', 'The caption file is empty or its size is not on record.');

  if (!cast.known) reasons.add('group_roster_missing', 'No confirmed list of who is on camera, for this clip or its session.');
  const blockedMembers = [];
  let membersOnlyApproval = true;
  for (const id of shown) {
    if (id === clip.owner_participant_id) continue;
    const member = ctx.states.get(id);
    if (!member) {
      blockedMembers.push(id);
      membersOnlyApproval = false;
    } else if (member.reasons.any()) {
      blockedMembers.push(id);
      membersOnlyApproval = membersOnlyApproval && member.reasons.onlyApproval();
    }
  }
  if (blockedMembers.length > 0) {
    const others = shown.length - 1;
    reasons.add('group_member_not_eligible', `${blockedMembers.length} of the ${others} other ${others === 1 ? 'person' : 'people'} on camera ${blockedMembers.length === 1 ? 'does' : 'do'} not qualify yet.`, { approval: membersOnlyApproval });
  }
  const uncleared = cast.others.filter((other) => !other.cleared).length;
  if (uncleared > 0) reasons.add('others_not_cleared', `${uncleared} ${uncleared === 1 ? 'person' : 'people'} on camera who ${uncleared === 1 ? 'is' : 'are'} not a participant ${uncleared === 1 ? 'has' : 'have'} not been cleared.`);

  // Ford's decision, or the standing one in the ledger when the clip is already public.
  const decision = own(ctx.decisions?.clips, clip.format_id);
  let approval = null;
  let feedbackRead = false;
  if (decision) {
    if (decision.decision === 'confidential') {
      reasons.add('client_confidential', 'Marked confidential in the packet.');
      reasons.add('not_approved', 'Not approved.', { approval: true });
    } else if (decision.decision !== 'approve') reasons.add('not_approved', 'Held in the packet.', { approval: true });
    else if (ms(decision.decided_at) > ctx.nowMs + CLOCK_SKEW_ALLOWED_MS) reasons.add('not_approved', 'The decision is dated in the future.', { approval: true });
    else {
      const { seen } = decision;
      approval = {
        ...packetApproval(ctx, decision),
        title: seen.title,
        topic_id: seen.topic_id,
        transcript_sha256: seen.transcript_sha256,
        content_sha256: seen.content_sha256,
      };
      feedbackRead = decision.feedback_read === true && seen.feedback_sha256 === feedbackSha;
      if (decision.stale === true) reasons.add('approval_stale', 'The packet content changed after the decision.', { approval: true });
      if (seen.review_version !== clip.review_version) {
        reasons.add('version_changed', `Ford approved version ${seen.review_version}. The portal's active version is ${clip.review_version}.`, { approval: true });
      } else {
        const changed = [];
        if (seen.manifest_sha256 !== clip.manifest_sha256) changed.push('the version\'s file list');
        if (seen.captions_sha256 !== (captions?.sha256 ?? null)) changed.push('the caption file');
        if (seen.video_asset_id !== (video?.asset_id ?? null)) changed.push('the video file');
        if (seen.kind !== clip.kind) changed.push('solo or group');
        if (seen.duration_ms !== clip.duration_ms) changed.push('the length');
        if (seen.topic_id !== null && !ctx.topics.has(seen.topic_id)) changed.push('the topic (it no longer exists)');
        if (changed.length > 0) reasons.add('approval_stale', `Changed since the decision: ${changed.join(', ')}.`, { approval: true });
      }
    }
  } else if (live) {
    approval = ledgerApproval(live);
    const evidence = isObject(live.evidence?.seen) ? live.evidence.seen : null;
    feedbackRead = evidence !== null && typeof evidence.feedback_sha256 === 'string'
      ? evidence.feedback_sha256 === feedbackSha
      : activeFeedback.every((row) => ms(row.saved_at) <= ms(live.published_at));
    if (live.review_version !== clip.review_version) {
      reasons.add('version_changed', `The live clip is version ${live.review_version}. The portal's active version is ${clip.review_version}.`, { approval: true });
    } else {
      const publicRow = ctx.ledger.publicClip.get(live.id) ?? null;
      if (!publicRow) reasons.add('approval_stale', 'The ledger says this clip is live, and no public row exists for it.', { approval: true });
      else if (publicRow.fingerprint_ok !== true) reasons.add('approval_stale', 'The public row no longer matches what was approved.', { approval: true });
      if (live.mux_asset_id !== (video?.asset_id ?? null)) reasons.add('approval_stale', 'The video file on record is not the one that was published.', { approval: true });
      if (evidence !== null && typeof evidence.captions_sha256 === 'string' && evidence.captions_sha256 !== (captions?.sha256 ?? null)) {
        reasons.add('approval_stale', 'The caption file changed after it was published.', { approval: true });
      }
    }
  } else reasons.add('not_approved', 'Ford has not approved it.', { approval: true });

  if (activeFeedback.length > 0 && !feedbackRead) {
    const text = decision?.decision === 'approve' && decision.feedback_read === true
      ? 'Feedback on the current version changed after Ford marked it read.'
      : `${activeFeedback.length} note${activeFeedback.length === 1 ? '' : 's'} on the current version ${activeFeedback.length === 1 ? 'has' : 'have'} not been marked read.`;
    reasons.add('unread_feedback', text, { approval: true });
  }

  const labels = clip.labels;
  if (/private draft/i.test(labels.editorial_acceptance ?? '') || /draft/i.test(labels.stage_state ?? '')) {
    warnings.add('private_draft_label', 'The portal labels this clip a private draft.');
  }
  if (/held|not applied/i.test(labels.finishing ?? '')) warnings.add('finishing_held', 'The portal says finishing is held or not applied.');
  if ((ctx.ledger.downByFormat.get(clip.format_id) ?? []).length > 0) {
    warnings.add('taken_down_before', 'This clip was published and then taken down. See the ledger for the reason.');
  }

  return {
    format_id: clip.format_id,
    in_snapshot: true,
    review_version: clip.review_version,
    moment_id: clip.moment_id,
    family: cast.family,
    kind: clip.kind,
    public_kind: clip.kind === 'solo' ? 'solo' : 'group',
    duration_ms: clip.duration_ms,
    portal_title: clip.title,
    owner_participant_id: clip.owner_participant_id,
    publish_under: ownerState.target.leader_id,
    on_camera: cast.known ? cast.participants : null,
    on_camera_blocked: blockedMembers,
    others: cast.others,
    eligible: !reasons.any(),
    ready_for_packet: reasons.onlyApproval(),
    reasons: reasons.codes(),
    details: reasons.details(),
    warnings: warnings.codes(),
    warning_details: warnings.details(),
    manifest_sha256: clip.manifest_sha256,
    video: video === null ? null : { asset_id: video.asset_id ?? null, playback_id: video.playback_id ?? null, policy: video.policy ?? null },
    captions: captions === null ? null : { key: captions.key ?? null, sha256: captions.sha256 ?? null },
    feedback: { current: activeFeedback.length, earlier: clip.feedback.length - activeFeedback.length, sha256: feedbackSha },
    window_closed_at: windowClosedAt,
    approval,
    live: live === null ? null : { ledger_id: live.id, review_version: live.review_version, published_at: live.published_at },
  };
}

// A clip Ford approved, or one that is live, with no active landscape version in the snapshot.
function missingClipItem(formatId, approval, live) {
  const reasons = reasonList(CLIP_CODES);
  reasons.add('version_changed', 'No active landscape version of this clip is in the snapshot.', { approval: true });
  return {
    format_id: formatId,
    in_snapshot: false,
    eligible: false,
    ready_for_packet: false,
    reasons: reasons.codes(),
    details: reasons.details(),
    warnings: [],
    warning_details: {},
    approval,
    live: live === null ? null : { ledger_id: live.id, review_version: live.review_version, published_at: live.published_at },
  };
}

// ---------------------------------------------------------------------------------------------
// evaluate
// ---------------------------------------------------------------------------------------------

const EVALUATIONS = new WeakSet();

const tally = (items) => ({
  total: items.length,
  eligible: items.filter((item) => item.eligible).length,
  ready_for_packet: items.filter((item) => item.ready_for_packet).length,
  live: items.filter((item) => Boolean(item.live)).length,
});

export function evaluate({ snapshot, inputs, decisions = null, now, hostAssets = null } = {}) {
  const nowMs = readNow(now);
  mustPass('snapshot', validateSnapshot(snapshot));
  mustPass('inputs file', validateInputs(inputs));
  if (decisions !== null) mustPass('decisions', validateDecisions(decisions));
  if (hostAssets !== null) mustPass('video host records', validateHostAssets(hostAssets));

  const capturedMs = ms(snapshot.captured_at);
  const ctx = {
    snapshot,
    inputs,
    decisions,
    hostAssets,
    nowMs,
    atMs: Math.min(nowMs, capturedMs),
    leaders: new Map(snapshot.site.leaders.map((leader) => [leader.id, leader])),
    topics: new Set(snapshot.site.topics.map((topic) => topic.id)),
    ledger: readLedger(snapshot),
    ranges: sensitiveRanges(snapshot),
    states: new Map(),
  };

  // People, in three passes: their own facts, then facts that compare people, then approvals.
  for (const person of snapshot.people) ctx.states.set(person.participant_id, personBase(ctx, person));
  const byTarget = new Map();
  for (const state of ctx.states.values()) if (state.target.leader_id !== null) pushTo(byTarget, state.target.leader_id, state);
  for (const sharing of byTarget.values()) {
    if (sharing.length < 2) continue;
    for (const state of sharing) state.reasons.add('leader_row_unusable', `${sharing.length} people point at the same profile row.`);
  }
  for (const state of ctx.states.values()) {
    state.headshot = headshotOwn(ctx, state);
    personApproval(ctx, state);
  }

  const people = [];
  const headshots = [];
  for (const state of ctx.states.values()) {
    const { person, entry, reasons, warnings, target, basis, evidence } = state;
    const id = person.participant_id;
    const live = (ctx.ledger.liveAppearances.get(id) ?? []).some((row) => row.participant_id === id);
    people.push({
      participant_id: id,
      name: person.name,
      eligible: !reasons.any(),
      ready_for_packet: reasons.onlyApproval(),
      reasons: reasons.codes(),
      details: reasons.details(),
      warnings: warnings.codes(),
      warning_details: warnings.details(),
      new_to_site: target.new_to_site,
      publish_under: target.leader_id,
      own_leader_id: person.leader_id,
      basis: {
        ...basis,
        delivery_notice_at: evidence ? person.notice_at : null,
        delivery_message_ref: evidence ? entry.delivery.gmail_message_id : null,
        window_start: person.window?.start ?? null,
        window_closed_at: person.window?.end ?? null,
      },
      profile: entry.profile ? { role: entry.profile.role, company: entry.profile.company } : null,
      approval: state.approval,
      live,
    });

    const shot = state.headshot;
    if (!shot) continue;
    // The headshot waits on its owner, apart from the one person rule that waits on the headshot.
    if (reasons.anyBut('no_headshot')) {
      const codes = reasons.codes().filter((code) => code !== 'no_headshot');
      shot.reasons.add('owner_not_eligible', `The person does not qualify yet (${codes.join(', ')}).`, { approval: reasons.onlyApprovalBut('no_headshot') });
    }
    headshots.push({
      participant_id: id,
      chosen: true,
      deliverable_id: shot.choice.deliverable_id,
      use_retouched: shot.choice.use_retouched,
      file: shot.location,
      required: target.new_to_site === true,
      publish_under: target.leader_id,
      eligible: !shot.reasons.any(),
      ready_for_packet: shot.reasons.onlyApproval(),
      reasons: shot.reasons.codes(),
      details: shot.reasons.details(),
      warnings: shot.warnings.codes(),
      warning_details: shot.warnings.details(),
      window_closed_at: person.window?.end ?? null,
      approval: shot.approval,
      live: shot.live === null ? null : liveHeadshot(shot.live, shot.liveIsChoice),
    });
  }

  const scope = snapshot.scope.participants;
  let outOfScope = 0;

  // A live headshot nobody chose in the inputs file, or of someone who is not in the snapshot,
  // still gets an item, so everything that is live is judged.
  const chosenFor = new Set(headshots.map((item) => item.participant_id));
  for (const [participantId, row] of [...ctx.ledger.liveHeadshot].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (chosenFor.has(participantId)) continue;
    if (scope !== null && !scope.includes(participantId)) {
      outOfScope += 1;
      continue;
    }
    const state = ctx.states.get(participantId) ?? null;
    const reasons = reasonList(HEADSHOT_CODES);
    if (!state) reasons.add('owner_not_eligible', 'The person is not in the snapshot.');
    else if (state.reasons.any()) reasons.add('owner_not_eligible', `The person does not qualify (${state.reasons.codes().join(', ')}).`);
    headshots.push({
      participant_id: participantId,
      chosen: false,
      deliverable_id: row.source_deliverable_id,
      use_retouched: null,
      file: null,
      required: state?.target.new_to_site === true,
      publish_under: state?.target.leader_id ?? null,
      eligible: !reasons.any(),
      // With no file chosen there is nothing here to decide in a packet. It waits on the person.
      ready_for_packet: !reasons.any(),
      reasons: reasons.codes(),
      details: reasons.details(),
      warnings: [],
      warning_details: {},
      window_closed_at: state?.person.window?.end ?? null,
      approval: ledgerApproval(row),
      live: liveHeadshot(row, true),
    });
  }

  const clips = snapshot.clips.map((clip) => clipItem(ctx, clip));
  const seenFormats = new Set(snapshot.clips.map((clip) => clip.format_id));
  const missing = new Map();
  for (const [formatId, decision] of Object.entries(decisions?.clips ?? {})) {
    if (seenFormats.has(formatId) || decision.decision !== 'approve') continue;
    missing.set(formatId, { approval: packetApproval(ctx, decision), live: null });
  }
  for (const [formatId, row] of ctx.ledger.liveClip) {
    if (seenFormats.has(formatId)) continue;
    if (scope !== null && !scope.includes(row.participant_id)) {
      outOfScope += 1;
      continue;
    }
    missing.set(formatId, { approval: missing.get(formatId)?.approval ?? ledgerApproval(row), live: row });
  }
  for (const [formatId, { approval, live }] of [...missing].sort(([a], [b]) => (a < b ? -1 : 1))) {
    clips.push(missingClipItem(formatId, approval, live));
  }

  const notes = [];
  if (snapshot.partial) notes.push({ code: 'partial_snapshot', text: 'This snapshot carries no record of what is already public. Nothing can be published from it.' });
  if (snapshot.event.cohort_review_window_days !== snapshot.event.window_business_days) {
    notes.push({ code: 'review_window_setting', text: `The portal's own review setting for the class is ${snapshot.event.cohort_review_window_days} days. These rules use ${snapshot.event.window_business_days} business days.` });
  }
  if (outOfScope > 0) notes.push({ code: 'live_items_out_of_scope', text: `${outOfScope} live item${outOfScope === 1 ? '' : 's'} belong${outOfScope === 1 ? 's' : ''} to people outside this snapshot and ${outOfScope === 1 ? 'was' : 'were'} not checked.` });

  const evaluation = deepFreeze({
    kind: EVALUATION_KIND,
    schema_version: EVALUATION_SCHEMA_VERSION,
    now: iso(nowMs),
    judged_at: iso(ctx.atMs),
    snapshot: {
      captured_at: snapshot.captured_at,
      partial: snapshot.partial,
      age_ms: nowMs - capturedMs,
      scope: scope === null ? null : [...scope],
    },
    decisions: decisions === null ? null : { packet_id: decisions.packet_id, approved_by: decisions.approved_by },
    people,
    clips,
    headshots,
    summary: { people: tally(people), clips: tally(clips), headshots: tally(headshots), live_not_checked: outOfScope },
    notes,
  });
  EVALUATIONS.add(evaluation);
  return evaluation;
}

// True only for an object evaluate returned in this process.
export const isEvaluation = (value) => isObject(value) && EVALUATIONS.has(value);

// ---------------------------------------------------------------------------------------------
// The doors: what may go into a packet, what may be published, and what the audit reports
// ---------------------------------------------------------------------------------------------

const ITEM_KEYS = { people: 'participant_id', clips: 'format_id', headshots: 'participant_id' };

function requireEvaluation(evaluation, door) {
  if (!isEvaluation(evaluation)) {
    throw refuse('CV_NOT_AN_EVALUATION', `${door}: this is not a result of evaluate() from this run. Load the snapshot, inputs and decisions and evaluate again.`);
  }
}

// With no selection: every item that passes `allowed`. With one ({ people: [ids], clips: [format
// ids], headshots: [ids] }): exactly those items, or an error naming each one that does not pass.
function pick(evaluation, selection, allowed, door, flag, whyNot = (item) => [...item.reasons]) {
  if (selection === null) {
    return Object.fromEntries(Object.keys(ITEM_KEYS).map((kind) => [kind, evaluation[kind].filter(allowed)]));
  }
  if (!isObject(selection) || Object.keys(selection).some((kind) => !Object.hasOwn(ITEM_KEYS, kind) || !Array.isArray(selection[kind]))) {
    throw refuse('CV_ELIGIBILITY_INPUT', `${door}: a selection lists ids under people, clips and headshots`);
  }
  const out = {};
  const refused = [];
  for (const [kind, key] of Object.entries(ITEM_KEYS)) {
    out[kind] = [];
    for (const id of new Set(selection[kind] ?? [])) {
      const item = evaluation[kind].find((candidate) => candidate[key] === id) ?? null;
      if (item && allowed(item)) out[kind].push(item);
      else refused.push({ kind, id, reasons: item ? whyNot(item) : ['not_evaluated'] });
    }
  }
  if (refused.length > 0) {
    const lines = refused.map((item) => `${item.kind} ${item.id}: ${item.reasons.join(', ')}`);
    throw refuse('CV_NOT_ELIGIBLE', `${door}: refused, because ${refused.length === 1 ? 'this item is' : 'these items are'} not ${flag}:\n${lines.join('\n')}`, { items: refused });
  }
  return out;
}

// Items a review packet may show for a decision: nothing stands in their way except a decision.
export function packetItems(evaluation, selection = null) {
  requireEvaluation(evaluation, 'packetItems');
  return pick(evaluation, selection, (item) => item.ready_for_packet === true, 'packetItems', 'ready for a packet');
}

// Items that may be published now. Leaves out what is already live at the same version or from
// the same file, since there is nothing to publish there.
export function publishItems(evaluation, selection = null) {
  requireEvaluation(evaluation, 'publishItems');
  if (evaluation.snapshot.partial) {
    throw refuse('CV_SNAPSHOT_PARTIAL', 'publishItems: this snapshot carries no record of what is already public. Take a full one.');
  }
  if (evaluation.snapshot.age_ms > PUBLISH_MAX_SNAPSHOT_AGE_MS) {
    throw refuse('CV_SNAPSHOT_STALE', `publishItems: the snapshot is ${Math.round(evaluation.snapshot.age_ms / 60000)} minutes old. Take a new one (the limit is ${PUBLISH_MAX_SNAPSHOT_AGE_MS / 60000}).`);
  }
  if (evaluation.snapshot.age_ms < -CLOCK_SKEW_ALLOWED_MS) {
    throw refuse('CV_CLOCK_BEHIND', 'publishItems: this computer\'s clock is behind the database\'s. Fix the clock and evaluate again.');
  }
  const fresh = (item) => {
    if (item.eligible !== true) return false;
    if (!item.live) return true;
    if ('format_id' in item) return item.live.review_version !== item.review_version;
    if ('deliverable_id' in item) return item.live.same_file !== true;
    return true;
  };
  const whyNot = (item) => (item.eligible === true ? ['already_live'] : [...item.reasons]);
  return pick(evaluation, selection, fresh, 'publishItems', 'publishable', whyNot);
}

// The audit's reading: every live clip and headshot that no longer passes the rules, with why.
// Run it on an evaluation made with no decisions, so only what the ledger approved counts.
// `not_checked` counts live items of people outside a scoped snapshot.
export function liveFindings(evaluation) {
  requireEvaluation(evaluation, 'liveFindings');
  if (evaluation.snapshot.partial) {
    throw refuse('CV_SNAPSHOT_PARTIAL', 'liveFindings: this snapshot carries no record of what is already public. Take a full one.');
  }
  const finding = (item, id, reasons) => ({
    ...id,
    ledger_id: item.live.ledger_id,
    reasons,
    details: Object.fromEntries(reasons.map((code) => [code, item.details[code]])),
  });
  const clips = evaluation.clips
    .filter((item) => item.live && item.eligible !== true)
    .map((item) => finding(item, { format_id: item.format_id }, [...item.reasons]));
  const headshots = [];
  for (const item of evaluation.headshots) {
    if (!item.live) continue;
    // When a replacement is chosen, only the person's own standing says anything about the live picture.
    const reasons = item.live.same_file ? [...item.reasons] : item.reasons.filter((code) => code === 'owner_not_eligible');
    if (reasons.length > 0) headshots.push(finding(item, { participant_id: item.participant_id }, reasons));
  }
  return deepFreeze({ clips, headshots, not_checked: evaluation.summary.live_not_checked });
}
