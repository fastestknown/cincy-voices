// Who and what may go public, decided in one place.
//
//   evaluate({ snapshot, inputs, decisions, now, hostAssets })
//
//   snapshot    a saved snapshot that passes validateSnapshot (snapshot.mjs)
//   inputs      the inputs file, passing validateInputs (inputs.mjs)
//   decisions   the owner's decisions from one review packet, passing validateDecisions below, or
//               null when a packet is being built and nothing has been decided yet
//   now         the current time: a Date, or a timestamp with a zone
//   hostAssets  optional. What the video host says about each asset, keyed by asset ID:
//               { "<asset id>": { "downloadable": true } }. Only used for warnings.
//
// It returns, for every person, clip and headshot choice:
//   eligible          may be public now
//   ready_for_packet  nothing stands in the way except a decision the owner makes in a packet
//   reasons           why not, as codes in a fixed order, with one plain sentence per code in `details`
//   warnings          shown to the owner, never blocking, with a sentence per code in `warning_details`
// and for each person `quotes_held_back`: the words of their quotes taken down at someone's
// request that stay off until the owner says otherwise, as hashes (proposals.quoteWordsSha256).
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
//   - Permission and privacy never hold anything back. The owner cleared every 2026 clip for release
//     on 2026-12-05 and said no one's approval is needed (decision 34). What the portal records
//     about a person's wishes (their status, a signed release, a withdrawal, feedback, a hold, an
//     open edit) and any recorded sensitive range is shown to the owner as a warning.
//   - Nothing waits on a review window. Everything is staged privately and goes live only when
//     the owner approves it (decision 35). That approval is the only gate besides the facts a public
//     page needs: a finished video, a transcript, a usable profile.
//   - Unknown means no, for those facts. A state the code does not recognize counts as the
//     blocking one.
//   - Approval binds to what the owner saw. A decision carries the facts of the item as shown in the
//     packet, and any difference from the snapshot voids it. So does a takedown after it.
//   - Someone already public keeps their standing approval from the ledger, bound to the exact
//     version that is live, so the same rules can be re-run on live items (the audit).
//
// Pure: no files, network, environment or clock. Nothing passed in is changed.
import { isTimestamp, isUuid, validateInputs } from './inputs.mjs';
import { quoteWordsSha256 } from './proposals.mjs';
import { clipFamily, sha256Hex, validateSnapshot } from './snapshot.mjs';

export const EVALUATION_KIND = 'cv-public-2026-evaluation';
export const EVALUATION_SCHEMA_VERSION = 1;
export const DECISIONS_SCHEMA_VERSION = 1;

// What the ledger records as the reason an item may be public: the site owner's own approval, as the
// owner of the footage (decisions 33 and 34). A signed release is not required and does not change it.
export const PERMISSION_BASIS = 'owner_approval';
// The publisher refuses a snapshot older than this, and a local clock this far behind the database's.
export const PUBLISH_MAX_SNAPSHOT_AGE_MS = 15 * 60 * 1000;
export const CLOCK_SKEW_ALLOWED_MS = 2 * 60 * 1000;
// The takedown tool stamps the ledger with this reason when a participant asked for the takedown.
// A takedown of everything of someone's adds ":<their participant id>". A clip or a headshot taken
// down on its own keeps the reason bare. The rules read the two differently (decision 39).
export const TAKEDOWN_REASON_PERSON_REQUEST = 'participant_request';
// A staged item that a takedown withdrew carries its reason after this, as withdrawn_reason.
export const STAGED_TAKEDOWN_PREFIX = 'taken down: ';

// ---------------------------------------------------------------------------------------------
// Reason and warning codes. The order here is the order they are reported in.
// ---------------------------------------------------------------------------------------------

export const PERSON_REASONS = Object.freeze({
  match_unconfirmed: 'The owner has not confirmed their 2025 profile, or that they are new',
  leader_row_unusable: 'The profile row they would be published under cannot be used as it stands',
  profile_incomplete: 'New in 2026, and role or company is not confirmed',
  no_headshot: 'New in 2026 with no approved headshot',
  asked_for_takedown: 'They asked for everything of theirs to be taken down, and the owner has not said they may be staged again',
  approval_stale: 'What the owner approved for them has changed since',
  not_approved: 'The owner has not approved their packet',
});

export const CLIP_REASONS = Object.freeze({
  owner_not_eligible: 'Its owner does not qualify',
  leader_row_mismatch: 'The portal files it under a different profile row than its owner\'s',
  version_changed: 'The approved version is not the portal\'s active version',
  client_confidential: 'Marked confidential to a client',
  no_captioned_landscape_video: 'No ready captioned landscape video at this version',
  no_transcript: 'The caption file is missing or empty',
  taken_down_on_request: 'It was taken down at someone\'s request, and the owner has not said it may be staged again',
  on_camera_asked_for_takedown: 'Someone in it asked for everything of theirs to be taken down, and the owner has not said they may be staged again',
  approval_stale: 'What the owner approved has changed since',
  not_approved: 'The owner has not approved it',
});

export const HEADSHOT_REASONS = Object.freeze({
  owner_not_eligible: 'The person does not qualify',
  headshot_unusable: 'The chosen file cannot be used',
  taken_down_on_request: 'A headshot of theirs was taken down at their request, and the owner has not said one may be staged again',
  approval_stale: 'What the owner approved has changed since',
  not_approved: 'The owner has not approved it',
});

// Shown to the owner, never blocking. Since 2026-12-05 (decision 34) this is where everything about a
// person's wishes and privacy goes: the owner sees it, and nothing waits on it.
export const WARNINGS = Object.freeze({
  portal_status: 'The portal lists them as declined, withdrawn, or a status the tools do not know',
  release_says_no: 'Their latest signed release withholds the content licence or name and likeness',
  withdrawal_on_record: 'The portal records a withdrawal from them',
  asked_for_takedown: 'Something of theirs was taken down at a participant\'s request',
  review_restricted: 'The portal marks their review as restricted',
  portal_never_opened: 'The portal has no record that they opened their review',
  portal_suggests_match: 'The portal lists a possible 2025 match, and the inputs file says they are new',
  portal_has_no_match: 'The portal lists no 2025 match, and the inputs file names one',
  rights_hold_on_profile: 'A rights hold is recorded against their public 2025 profile',
  taken_down_before: 'Something of theirs was taken down before',
  open_hold: 'The portal shows a hold note on the clip',
  open_edit_request: 'An edit request on the clip is still open',
  feedback_on_clip: 'They left feedback on the current version',
  earlier_feedback: 'Feedback exists on an earlier version',
  sensitive_range: 'It overlaps a recorded sensitive range, or comes from a recording that has one',
  cast_unknown: 'A group clip with no confirmed list of who is on camera',
  others_on_camera: 'Someone on camera is not a participant',
  private_draft_label: 'The portal labels the clip a private draft',
  finishing_held: 'Finishing (sound or color) is held or not applied',
  playback_not_signed: 'The portal\'s video ID is not a signed one',
  downloads_enabled: 'The video has downloadable files switched on at the video host',
  video_host_not_checked: 'The video host record for this clip was not read',
  headshot_not_delivered: 'The chosen headshot was never delivered to them in the portal',
  retouch_not_reviewed: 'The retouched version has not been reviewed in the portal',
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
  clips: { choices: ['approve', 'hold', 'confidential'], seenSpec: CLIP_SEEN },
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

// The feedback on the current version, as one hash. The packet records it as part of what the owner
// saw. Since 2026-12-05 feedback never blocks, so a later note does not void an approval.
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
    askedForTakedown: new Map(), // participant id -> latest takedown time (ms) at a request counted as theirs
    askedForEverything: new Map(), // participant id -> latest time (ms) they asked for everything of theirs to come down
    requestsByFormat: new Map(), // format id -> { who, at } for each request that took that clip down
    requestsByHeadshot: new Map(), // participant id -> { who, at } for each request that took their headshot down
    requestsByQuote: new Map(), // participant id -> { words, who, at } for each request that took a quote of theirs down
    publicClip: new Map(), // ledger id -> public clip row
  };
  if (!out.known) return out;
  // A quote's words are kept on the staged item it was published from, which is never deleted.
  const stagedById = new Map(snapshot.public_state.staged.map((row) => [row.id, row]));
  const asked = (reason, row, at) => {
    const request = readRequest(reason, row.participant_id);
    if (!request) return;
    const when = ms(at);
    const latest = (map, id) => map.set(id, Math.max(map.get(id) ?? 0, when));
    if (request.who !== null) latest(out.askedForTakedown, request.who);
    if (request.who !== null && request.everything) latest(out.askedForEverything, request.who);
    if (row.item_kind === 'clip' && row.format_id) pushTo(out.requestsByFormat, row.format_id, { who: request.who, at: when });
    if (row.item_kind === 'headshot' && row.participant_id) pushTo(out.requestsByHeadshot, row.participant_id, { who: request.who, at: when });
    if (row.item_kind === 'quote' && row.participant_id) {
      const text = typeof row.quote_text === 'string' ? row.quote_text : stagedById.get(row.staged_item_id)?.quote_text;
      if (typeof text === 'string') pushTo(out.requestsByQuote, row.participant_id, { words: quoteWordsSha256(text), who: request.who, at: when });
    }
  };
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
    asked(row.takedown_reason, row, row.takedown_at);
  }
  // A request made while their items were only staged withdraws them instead, and counts the same:
  // a person's takedown withdraws what of theirs is staged, and a clip or a headshot can be
  // withdrawn on its own at someone's request.
  for (const row of snapshot.public_state.staged) {
    if (row.is_drill || row.status !== 'withdrawn' || typeof row.withdrawn_reason !== 'string') continue;
    const reason = row.withdrawn_reason.startsWith(STAGED_TAKEDOWN_PREFIX)
      ? row.withdrawn_reason.slice(STAGED_TAKEDOWN_PREFIX.length)
      : row.withdrawn_reason;
    asked(reason, row, row.status_at);
  }
  return out;
}

// What a takedown's reason says, as { who asked, whether they asked for everything of theirs },
// or null when no participant asked. A bare reason is the item's owner asking for that item
// alone. With ":<id>" the person it names asked for everything of theirs; a reason that names
// nobody readable counts against the owner.
function readRequest(reason, owner) {
  if (typeof reason !== 'string') return null;
  if (reason === TAKEDOWN_REASON_PERSON_REQUEST) return { who: owner ?? null, everything: false };
  if (!reason.startsWith(`${TAKEDOWN_REASON_PERSON_REQUEST}:`)) return null;
  const named = reason.slice(TAKEDOWN_REASON_PERSON_REQUEST.length + 1).trim();
  return { who: isUuid(named) ? named : owner ?? null, everything: true };
}

// Whether the owner has said that a request `who` made at `at` holds nothing back any more.
// Nothing lifts a request on its own: only the owner's word, recorded in the inputs file after
// the request (people.<who>.restage). It covers every request of theirs made before it.
function lifted(ctx, who, at) {
  const restage = who === null ? null : own(ctx.inputs.people, who)?.restage ?? null;
  return restage !== null && ms(restage.recorded_at) > at && ms(restage.recorded_at) <= ctx.nowMs + CLOCK_SKEW_ALLOWED_MS;
}

// The words of each quote of theirs taken down at someone's request that still holds it back, as
// quoteWordsSha256 hashes (decision 39: those words alone; the packet and the stage plan refuse them).
function quotesHeldBack(ctx, id) {
  const requests = (ctx.ledger.requestsByQuote.get(id) ?? []).filter((request) => !lifted(ctx, request.who, request.at));
  return [...new Set(requests.map((request) => request.words))].sort();
}

// When they asked for everything of theirs to be taken down, while that still holds them back,
// else null.
function standingRequest(ctx, id) {
  const asked = ctx.ledger.askedForEverything.get(id);
  return asked === undefined || lifted(ctx, id, asked) ? null : asked;
}

// The latest request that took this item down and still holds it back (ms), or null.
function standingItemRequest(ctx, requests) {
  const standing = (requests ?? []).filter((request) => !lifted(ctx, request.who, request.at)).map((request) => request.at);
  return standing.length === 0 ? null : Math.max(...standing);
}

// ---------------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------------

const GRANT_NAMES = { content_license: 'the content licence', name_likeness: 'name and likeness' };

// Whether their latest signed participant release says no to a grant, as a sentence for the owner, or
// null. Since 2026-12-05 a release is neither required nor able to stop anything (decision 34):
// a refusal is only shown to the owner. Rows signed at the same moment are read together, and a
// refusal in any of them counts. A grant the document does not mention is not a refusal.
function releaseRefusal(person) {
  const rows = person.releases.filter((row) => row.subject_type === 'participant' && row.document_key === 'participant_release');
  if (rows.length === 0) return null;
  const newest = Math.max(...rows.map((row) => ms(row.signed_at)));
  const latest = rows.filter((row) => ms(row.signed_at) === newest);
  const withheld = REQUIRED_GRANTS.filter((grant) => latest.some((row) => Object.hasOwn(row.grants, grant) && row.grants[grant] !== true));
  if (withheld.length === 0) return null;
  const versions = [...new Set(latest.map((row) => row.document_version))].sort().join(', ');
  const names = withheld.map((grant) => GRANT_NAMES[grant]).join(' or ');
  return `Their latest signed release (${versions}) does not grant ${names}.`;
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

  // What the portal records about their wishes. Since 2026-12-05 none of it holds anything back
  // (decision 34). The owner sees it. A takedown carried out at their own request is different.
  // A clip or a headshot taken down at their request holds back that item alone (decision 39; see
  // clipItem and headshotOwn), and here it is only shown. A request for everything of theirs to
  // come down keeps everything of theirs from being staged again until the owner records that it
  // may be (people.<id>.restage in the inputs file), and voids any approval dated before it.
  if (!PARTICIPATING.has(person.status)) warnings.add('portal_status', `Their status in the portal is "${person.status}".`);
  const refusal = releaseRefusal(person);
  if (refusal) warnings.add('release_says_no', refusal);
  if (person.revocations.length > 0) {
    const scopes = [...new Set(person.revocations.map((row) => row.scope))].sort().join(', ');
    warnings.add('withdrawal_on_record', `The portal records ${person.revocations.length} withdrawal${person.revocations.length === 1 ? '' : 's'} (scope: ${scopes}).`);
  }
  const asked = ctx.ledger.askedForTakedown.get(id);
  if (asked !== undefined) warnings.add('asked_for_takedown', `Something of theirs was taken down at a participant's request on ${iso(asked).slice(0, 10)}.`);
  const everything = standingRequest(ctx, id);
  if (everything !== null) {
    reasons.add('asked_for_takedown', `They asked on ${iso(everything).slice(0, 10)} for everything of theirs to be taken down. Nothing of theirs is staged again until the owner says so (people.<id>.restage in the inputs file).`);
  }
  if (person.portal.restricted === true) {
    warnings.add('review_restricted', 'A rights hold, a withheld 2025 clip or a no-use request is on their profile row.');
  }

  // Which profile.
  const match = entry.match ?? null;
  const target = publishTarget(person, match, ctx.leaders);
  if (!match) reasons.add('match_unconfirmed', 'The owner has not confirmed whether they have a 2025 profile.');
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

  // No delivery notice, portal access or review window is needed since 2026-12-05: everything is
  // staged privately and goes live only when the owner approves it (decision 35).
  if (target.new_to_site === true && !entry.profile) reasons.add('profile_incomplete', 'Their role and company are not confirmed in the inputs file.');

  if (person.portal.review_opened_at === null) warnings.add('portal_never_opened', 'The portal has no record that they opened their review.');
  if ((ctx.ledger.downByParticipant.get(id) ?? []).length > 0) {
    warnings.add('taken_down_before', 'Something of theirs was published and then taken down. See the ledger for the reason.');
  }

  return { person, entry, reasons, warnings, target, headshot: null };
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
    if (location === null) {
      reasons.add('headshot_unusable', choice.use_retouched ? 'No retouched version is on file.' : 'The file has no stored location.');
    }
    // Shown, never blocking, since 2026-12-05 (decision 34).
    if (file.delivered_at === null) warnings.add('headshot_not_delivered', 'The chosen file was never delivered to them in the portal.');
    if (choice.use_retouched && file.retouched_reviewed_at === null) warnings.add('retouch_not_reviewed', 'The retouched version has not been reviewed.');
  }
  // A headshot taken down at their request stays down, whichever file is chosen now, until the
  // owner says one may be staged again (decision 39).
  const request = standingItemRequest(ctx, ctx.ledger.requestsByHeadshot.get(id));
  if (request !== null) {
    reasons.add('taken_down_on_request', `A headshot of theirs was taken down at their request on ${iso(request).slice(0, 10)}. None is staged again until the owner says so (people.<id>.restage in the inputs file).`);
  }

  const decision = own(ctx.decisions?.headshots, id);
  const live = ctx.ledger.liveHeadshot.get(id) ?? null;
  // Is the live picture the one chosen here? The ledger names the file it was made from, and
  // keeps the version and stored location the owner saw when the publisher recorded them.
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
      if (takenDownSince((ctx.ledger.downByParticipant.get(id) ?? []).filter((row) => row.item_kind === 'headshot'), decision)) {
        reasons.add('approval_stale', 'A headshot of theirs was taken down after this decision.', { approval: true });
      }
      if (seen.deliverable_id !== choice.deliverable_id || seen.use_retouched !== choice.use_retouched) {
        reasons.add('approval_stale', 'A different file or version is chosen now than the one approved.', { approval: true });
      } else if (seen.file !== location) reasons.add('approval_stale', 'The stored file changed after the decision.', { approval: true });
    }
  } else if (liveIsChoice) approval = ledgerApproval(live);
  else if (live) reasons.add('not_approved', 'A different file is chosen now than the one that is live, and the owner has not approved it.', { approval: true });
  else reasons.add('not_approved', 'The owner has not approved it.', { approval: true });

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

// A takedown recorded after a decision voids it, so what the owner took down stays down until they
// approve it again in a newer packet.
const takenDownSince = (rows, decision) => rows.some((row) => ms(row.takedown_at) > ms(decision.decided_at));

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
  // Only what they own counts as their standing approval. Appearing on camera in someone else's
  // clip needs nothing from them since 2026-12-05, so it says nothing about their own profile.
  const ownLive = (ctx.ledger.liveAppearances.get(id) ?? []).filter((row) => row.participant_id === id);
  state.approval = null;
  if (decision) {
    if (decision.decision !== 'approve') reasons.add('not_approved', 'Held in the packet.', { approval: true });
    else if (ms(decision.decided_at) > ctx.nowMs + CLOCK_SKEW_ALLOWED_MS) reasons.add('not_approved', 'The decision is dated in the future.', { approval: true });
    else {
      const { seen } = decision;
      state.approval = { ...packetApproval(ctx, decision), content_sha256: seen.content_sha256 };
      if (decision.stale === true) reasons.add('approval_stale', 'The packet content for them changed after the decision.', { approval: true });
      const everything = ctx.ledger.askedForEverything.get(id);
      if (everything !== undefined && everything > ms(decision.decided_at)) {
        reasons.add('approval_stale', 'They asked for everything of theirs to be taken down after this decision.', { approval: true });
      }
      if (seen.publish_under !== target.leader_id || seen.new_to_site !== target.new_to_site) {
        reasons.add('approval_stale', 'The confirmed profile match changed after the decision.', { approval: true });
      }
      // With no confirmed profile at all, profile_incomplete already says so.
      if (target.new_to_site === true && entry.profile && (entry.profile.role !== seen.role || entry.profile.company !== seen.company)) {
        reasons.add('approval_stale', 'The confirmed role or company changed after the decision.', { approval: true });
      }
    }
  } else if (ownLive.length > 0) {
    // Already public: the approval that put them there stands.
    state.approval = { source: 'ledger' };
    if (target.leader_id !== null && ownLive.some((row) => row.leader_id !== target.leader_id)) {
      reasons.add('approval_stale', 'Their live items sit under a different profile than the confirmed match.', { approval: true });
    }
  } else reasons.add('not_approved', 'The owner has not approved their packet.', { approval: true });

  // Someone new to the site needs a usable, approved headshot, or their card would show a gap.
  // A headshot of theirs that is already live fills it, whatever is chosen to replace it.
  if (target.new_to_site === true && !ctx.ledger.liveHeadshot.has(id)) {
    const shot = state.headshot;
    if (!shot) reasons.add('no_headshot', 'No headshot is chosen for them in the inputs file.');
    else if (shot.reasons.has('headshot_unusable')) reasons.add('no_headshot', 'The chosen headshot cannot be used.');
    // Only the headshot waits (decision 39). Someone whose profile is not public yet still goes
    // live with nothing of theirs until a headshot goes with them (go-live-plan.mjs).
    else if (shot.reasons.has('taken_down_on_request')) {
      reasons.add('no_headshot', 'A headshot of theirs was taken down at their request, and the owner has not said one may be staged again.', { approval: true });
    } else if (shot.reasons.any()) reasons.add('no_headshot', 'Their headshot is not approved yet.', { approval: true });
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
// clip's or one of its other shapes'. Notes on earlier versions are counted in their own warning.
// The review packet shows exactly these rows.
export function feedbackOnActiveVersions(clip) {
  const active = activeVersions(clip);
  return clip.feedback.filter((row) => active.get(row.format_id) === row.review_version);
}

// An edit request is closed when it was acknowledged or superseded, or when its result is the
// version that is active now. Every other state is open, including ones this code has never seen.
// The rows come straight from the portal's jobs table, every request on the clip's formats.
function openEditRequests(clip, active) {
  const open = new Map();
  for (const row of clip.edit_jobs) {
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

// `shown` is everyone the clip shows: its owner and the other participants on camera. A recorded
// sensitive range is shown to the owner as a warning and never blocks (decision 34).
function checkSensitive(ctx, clip, shown, warnings) {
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
    if (aboutThem) warnings.add('sensitive_range', 'Its recording is not on record, and a sensitive range is recorded against someone in it.');
    return;
  }
  for (const tie of ties) {
    const ranges = ctx.ranges.filter((range) => range.base === tie.base && range.id === tie.id);
    if (ranges.length === 0) continue;
    if (tie.windows.length === 0) {
      warnings.add('sensitive_range', 'It comes from a recording with a recorded sensitive range, and its place in that recording is not on record.');
      continue;
    }
    const overlaps = tie.windows.some((window) => ranges.some((range) => range.start < window.end && range.end > window.start));
    if (overlaps) warnings.add('sensitive_range', 'It overlaps a recorded sensitive range.');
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
  // A clip taken down at someone's request stays down until the owner says it may be staged again
  // (decision 39). Someone who asked for everything of theirs to come down also holds back every
  // clip they are in, whoever owns it (the owner's own request is in owner_not_eligible).
  const request = standingItemRequest(ctx, ctx.ledger.requestsByFormat.get(clip.format_id));
  if (request !== null) {
    reasons.add('taken_down_on_request', `It was taken down at someone's request on ${iso(request).slice(0, 10)}. It is not staged again until the owner says so (people.<id>.restage in the inputs file, for whoever asked).`);
  }
  const askers = shown.filter((id) => id !== clip.owner_participant_id && standingRequest(ctx, id) !== null);
  if (askers.length > 0) {
    const count = askers.length === 1 ? 'Someone in it' : `${askers.length} people in it`;
    reasons.add('on_camera_asked_for_takedown', `${count} asked for everything of theirs to be taken down, and the owner has not said they may be staged again.`);
  }

  // What the portal records about this clip's review is shown to the owner and never blocks, and no
  // review window applies (decisions 34 and 35).
  if (!clip.holds_readable) warnings.add('open_hold', 'The portal\'s hold notes on this clip could not be read.');
  else if (clip.holds.length > 0) warnings.add('open_hold', `The portal shows ${clip.holds.length} hold note${clip.holds.length === 1 ? '' : 's'} on this clip.`);

  const active = activeVersions(clip);
  const openEdits = openEditRequests(clip, active);
  if (openEdits.length > 0) {
    const list = openEdits.map((edit) => `${edit.state} on ${edit.format_id}`).sort().join('; ');
    warnings.add('open_edit_request', `Still open: ${list}.`);
  }

  const activeFeedback = feedbackOnActiveVersions(clip);
  const feedbackSha = feedbackFingerprint(activeFeedback);
  if (activeFeedback.length > 0) {
    warnings.add('feedback_on_clip', `${activeFeedback.length} note${activeFeedback.length === 1 ? '' : 's'} on the current version, shown in the packet.`);
  }
  if (clip.feedback.length > activeFeedback.length) {
    warnings.add('earlier_feedback', `${clip.feedback.length - activeFeedback.length} note${clip.feedback.length - activeFeedback.length === 1 ? '' : 's'} on an earlier version.`);
  }

  checkSensitive(ctx, clip, shown, warnings);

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

  // The others on camera need nothing either (decision 34). The owner sees what is not on record.
  if (!cast.known) warnings.add('cast_unknown', 'No confirmed list of who is on camera, for this clip or its session.');
  if (cast.others.length > 0) {
    const count = cast.others.length;
    warnings.add('others_on_camera', count === 1 ? '1 person on camera is not a participant.' : `${count} people on camera are not participants.`);
  }

  // The owner's decision, or the standing one in the ledger when the clip is already public.
  const decision = own(ctx.decisions?.clips, clip.format_id);
  let approval = null;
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
      if (decision.stale === true) reasons.add('approval_stale', 'The packet content changed after the decision.', { approval: true });
      if (takenDownSince(ctx.ledger.downByFormat.get(clip.format_id) ?? [], decision)) {
        reasons.add('approval_stale', 'This clip was taken down after the decision.', { approval: true });
      }
      if (seen.review_version !== clip.review_version) {
        reasons.add('version_changed', `The owner approved version ${seen.review_version}. The portal's active version is ${clip.review_version}.`, { approval: true });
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
      // The same comparisons as for a new approval, for what the publisher recorded.
      const changed = [];
      if (evidence !== null && typeof evidence.manifest_sha256 === 'string' && evidence.manifest_sha256 !== clip.manifest_sha256) changed.push('the version\'s file list');
      if (evidence !== null && typeof evidence.kind === 'string' && evidence.kind !== clip.kind) changed.push('solo or group');
      if (evidence !== null && Number.isInteger(evidence.duration_ms) && evidence.duration_ms !== clip.duration_ms) changed.push('the length');
      if (changed.length > 0) reasons.add('approval_stale', `Changed since it was published: ${changed.join(', ')}.`, { approval: true });
    }
  } else reasons.add('not_approved', 'The owner has not approved it.', { approval: true });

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
    approval,
    live: live === null ? null : { ledger_id: live.id, review_version: live.review_version, published_at: live.published_at },
  };
}

// A clip the owner approved, or one that is live, with no active landscape version in the snapshot.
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
    const { person, entry, reasons, warnings, target } = state;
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
      basis: { permission_basis: PERMISSION_BASIS },
      profile: entry.profile ? { role: entry.profile.role, company: entry.profile.company } : null,
      approval: state.approval,
      live,
      quotes_held_back: quotesHeldBack(ctx, id),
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
