// Going live (decision 36, gate G12). The owner reviews the staged site; their go-live yes
// publishes everything staged, apart from what they name to hold. One database block withdraws
// the holds, records the yes with the exact items and fingerprints it covers, and publishes
// them. Its read-back proves each one.
//
//   sortStaged(...)   what would go live now and what would stay staged, and why
//   goLiveBrief(...)  the text the go-live question is asked with
//   buildGoLive(...)  the plan, once the owner has said yes
//   goLiveSql(plan)   its block, or the dry run of it, and the read-back
//
// Someone with nothing live yet from this work also waits for their review (decision 40): the
// owner and a second reviewer clear their page, they are asked to look, and they answer or three
// days pass. reviewProblems says what is still missing.
//
// The approval of each item is rebuilt from what was staged: the facts a staged item records are
// the facts the preview showed. The rules then judge everything again on a fresh snapshot, so
// anything that changed after staging stays behind, with the reason.
//
// Pure: no files, network, environment or clock.
import { isDeepStrictEqual } from 'node:util';
import { CLOCK_SKEW_ALLOWED_MS, DECISIONS_SCHEMA_VERSION, WARNINGS, evaluate, validateDecisions } from './eligibility.mjs';
import { isUuid } from './inputs.mjs';
import { QUOTES_MAX, quoteWordsSha256 } from './proposals.mjs';
import {
  doBlock,
  dryRunProof,
  dryRunRaise,
  readBackOf,
  readBackSql,
  runByStatement,
  sqlJsonb,
  sqlText,
  sqlTimestamp,
  sqlUuid,
  sqlUuidArray,
} from './sql.mjs';
import { LEADER_VALUE_SQL, PLAN_SCHEMA_VERSION, leaderValue, leftOutside, requireFreshSnapshot, withdrawStatements } from './stage-plan.mjs';

export const GO_LIVE_PLAN_KIND = 'cv-public-2026-go-live-plan';
export const HOLD_REASON = 'held at the go-live';
const KIND_ORDER = { profile: 1, headshot: 2, clip: 3, quote: 4 };
const NONCE = /^[0-9a-f]{32}$/;
// Stands in for a go-live that does not exist yet, in the brief.
const BRIEF_GO_LIVE_ID = '00000000-0000-4000-8000-000000000000';
const PROFILE_WORDS = {
  name: 'name', role: 'role', company: 'company', bio_summary: 'bio', hero_quote: 'lead quote',
  expertise_tags: 'expertise tags', hero_segment_id: 'link to the 2025 lead clip', micro_clip_url: '2025 card video',
  website_url: 'website', linkedin_url: 'LinkedIn', downloads_enabled: 'downloads',
  headshot_drive_folder_id: '2025 headshot folder', visibility: 'listed publicly',
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value) => typeof value === 'string' && value.trim() !== '' && value === value.trim();
const isTimestamp = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));
const toIso = (now) => (now instanceof Date ? now.toISOString() : now);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function refuse(message, extra = {}) {
  const error = new Error(message);
  error.code = 'CV_GO_LIVE_REFUSED';
  Object.assign(error, extra);
  return error;
}

// The staged items a go-live can cover: staged now, and not a drill's.
export const stagedNow = (snapshot) => snapshot.public_state.staged.filter((row) => row.status === 'staged' && !row.is_drill);

// ---------------------------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------------------------

// A hold as the owner names it, put into one of these forms by the session:
//   person:<participant id>    everything of theirs
//   profile:<participant id>   their profile only
//   headshot:<participant id>  their headshot only
//   clip:<format id>           one clip
//   <staged item id>           one staged item, such as one quote
export function parseHold(text) {
  if (typeof text !== 'string' || text.trim() === '') throw refuse('a hold names something');
  const value = text.trim();
  if (isUuid(value)) return { kind: 'item', id: value, text: value };
  const colon = value.indexOf(':');
  const kind = colon < 0 ? '' : value.slice(0, colon);
  const id = colon < 0 ? '' : value.slice(colon + 1);
  if (['person', 'profile', 'headshot'].includes(kind) && isUuid(id)) return { kind, id, text: value };
  if (kind === 'clip' && id !== '' && id === id.trim()) return { kind, id, text: value };
  throw refuse(`"${value}" is not a hold. Use person:<participant id>, profile:<participant id>, headshot:<participant id>, clip:<format id> or a staged item id.`);
}

function holdMatches(hold, row) {
  if (hold.kind === 'item') return row.id === hold.id;
  if (hold.kind === 'person') return row.participant_id === hold.id;
  if (hold.kind === 'clip') return row.item_kind === 'clip' && row.format_id === hold.id;
  return row.item_kind === hold.kind && row.participant_id === hold.id;
}

// ---------------------------------------------------------------------------------------------
// The approvals a go-live yes stands for
// ---------------------------------------------------------------------------------------------

// One approval per staged item, from the facts it records. A person's approval comes from their
// newest staged item, so it describes them as they were last staged.
export function decisionsFromStaged(rows, { approvedBy, approvedAt, goLiveId }) {
  const people = {};
  const clips = {};
  const headshots = {};
  const approve = (seen) => ({ decision: 'approve', decided_at: approvedAt, seen: { ...seen } });
  const ordered = [...rows].sort((a, b) => compare(a.staged_at, b.staged_at) || compare(a.id, b.id));
  for (const row of ordered) {
    const evidence = isObject(row.evidence) ? row.evidence : {};
    const person = isObject(evidence.person) ? evidence.person : null;
    if (person && person.participant_id === row.participant_id && isObject(person.seen)) people[row.participant_id] = approve(person.seen);
    if (row.item_kind === 'clip' && isObject(evidence.seen)) clips[row.format_id] = approve(evidence.seen);
    if (row.item_kind === 'headshot' && isObject(evidence.seen)) headshots[row.participant_id] = approve(evidence.seen);
  }
  const decisions = {
    schema_version: DECISIONS_SCHEMA_VERSION,
    packet_id: `go-live-${goLiveId}`,
    approved_by: approvedBy,
    people,
    clips,
    headshots,
  };
  const checked = validateDecisions(decisions);
  if (!checked.ok) {
    throw refuse(`the staged items do not record their facts in the form these tools write:\n  ${checked.errors.slice(0, 10).join('\n  ')}`);
  }
  return decisions;
}

// ---------------------------------------------------------------------------------------------
// What goes and what stays
// ---------------------------------------------------------------------------------------------

function clipProblems(row, item) {
  if (!item) return ['the clip is not in this snapshot'];
  const why = [];
  if (!item.eligible) why.push(`it does not qualify now (${item.reasons.join(', ')})`);
  if (item.live) why.push('a version of it is live; take that down first (G9)');
  if (item.review_version !== row.review_version) why.push('a newer version replaced the one staged');
  if ((item.video?.asset_id ?? null) !== row.mux_asset_id) why.push('its video is not the one staged');
  if (row.fingerprint_ok !== true) why.push('its staged record does not match its own fingerprint');
  return why;
}

function headshotProblems(row, item) {
  if (!item) return ['no headshot is chosen for them now'];
  const seen = isObject(row.evidence?.seen) ? row.evidence.seen : {};
  const why = [];
  if (!item.eligible) why.push(`it does not qualify now (${item.reasons.join(', ')})`);
  if (item.deliverable_id !== row.source_deliverable_id) why.push('another headshot is chosen now');
  else if (item.use_retouched !== seen.use_retouched || item.file !== seen.file) why.push('the chosen file changed after staging');
  if (item.live) why.push('a headshot of theirs is live; take it down first (G9)');
  return why;
}

// A quote goes live on its own (decision 39), whether or not the clip it comes from does: it may
// come from a clip that was never staged. It stays staged when that clip has a newer version now,
// is listed as confidential, or its words were taken down at someone's request since.
function quoteProblems(row, source, person, liveWords) {
  const why = [];
  if (!source) why.push('the clip it comes from is not in this snapshot');
  else {
    if (source.review_version !== row.review_version) why.push('the clip it comes from has a newer version now; stage the quote again');
    if (source.reasons.includes('client_confidential')) why.push('the clip it comes from is listed as confidential');
  }
  if (typeof row.quote_text !== 'string') why.push('its words are not in this snapshot');
  else {
    const words = quoteWordsSha256(row.quote_text);
    if ((person?.quotes_held_back ?? []).includes(words)) why.push('these words were taken down at someone\'s request, and the owner has not said they may come back');
    if (liveWords.has(`${row.leader_id}|${words}`)) why.push('the same words are live on their page; take that quote down first (G9)');
  }
  if (row.fingerprint_ok !== true) why.push('its staged record does not match its own fingerprint');
  return why;
}

// The facts about a person that their profile row rests on. The rest of what the owner was shown
// about them (their quotes, a lead quote's clip, a stand-in equal to what their row holds) changes
// nothing the profile writes: the profile writes exactly the values it was staged with, and each
// quote and clip is judged on its own. So a quote added to someone already staged does not keep
// their profile back.
const PROFILE_FACTS = Object.freeze(['publish_under', 'new_to_site', 'role', 'company']);

function profileProblems(row, personDecision, leader) {
  const why = [];
  const seen = isObject(row.evidence?.seen) ? row.evidence.seen : null;
  const latest = isObject(personDecision?.seen) ? personDecision.seen : null;
  if (!seen || !latest || PROFILE_FACTS.some((key) => !isDeepStrictEqual(seen[key], latest[key]))) {
    why.push('their confirmed details changed after the profile was staged; withdraw the profile and stage it again');
  }
  if (!leader) why.push('their profile row is not in the snapshot');
  else {
    const before = isObject(row.evidence?.before) ? row.evidence.before : {};
    const moved = Object.keys(isObject(row.leader_values) ? row.leader_values : {})
      .filter((key) => !isDeepStrictEqual(leaderValue(leader, key), before[key] ?? null));
    if (moved.length > 0) why.push(`their profile row changed after staging (${moved.join(', ')}); stage it again`);
  }
  return why;
}

// ---------------------------------------------------------------------------------------------
// The review before someone's first go-live (decision 40)
// ---------------------------------------------------------------------------------------------

export const REVIEW_DAYS = 3;
const REVIEW_MS = REVIEW_DAYS * 24 * 60 * 60 * 1000;
const when = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// What is still missing from someone's review as of the go-live yes, as plain phrases; none when
// it is finished. `review` is people.<id>.review from the inputs file, or absent. The review is
// finished when the owner and the second reviewer both cleared the page after it was last staged,
// the email asking them to look went out, and they replied or three days passed since it went;
// or when the owner waived it after the page was last staged. Something dated after the yes did
// not happen yet as far as the yes knows. A request for changes holds them whenever it came, until
// the owner clears the page (or waives the review) after it and by the yes: a request after the
// yes always needs a new yes. A time that is not a time holds them; it never lets them through.
export function reviewProblems(review, { lastStagedMs, approvedMs }) {
  if (!Number.isFinite(approvedMs)) throw new Error('a review is judged as of the go-live yes, and no time was given for it');
  const r = isObject(review) ? review : {};
  const ms = (value) => (isTimestamp(value) ? Date.parse(value) : NaN);
  const ownerMs = ms(r.owner?.confirmed_at);
  const waivedMs = ms(r.waived?.confirmed_at);
  const replyMs = ms(r.reply?.at);
  const problems = [];
  if (!Number.isFinite(lastStagedMs)) return ['when their page was last staged is not known'];
  if (r.reply?.asks_for_changes === true) {
    const asked = Number.isNaN(replyMs) ? 'they asked for a change' : `they asked for a change on ${when(replyMs)}`;
    // The owner's answers to it: a clearing or a waiver after the request. NaN never counts.
    const answers = [ownerMs, waivedMs].filter((value) => value >= replyMs);
    if (replyMs > approvedMs) problems.push(`${asked}, after the go-live yes`);
    else if (answers.length === 0) problems.push(`${asked}, and the owner has not cleared their page since`);
    else if (!answers.some((value) => value <= approvedMs)) problems.push(`${asked}, and the owner cleared their page again only after the go-live yes`);
  }
  if (waivedMs >= lastStagedMs && waivedMs <= approvedMs) return problems;

  const cleared = (value, who) => {
    if (Number.isNaN(value)) return `${who} has not cleared their page`;
    if (value < lastStagedMs) return `${who} cleared their page before it was last staged`;
    if (value > approvedMs) return `${who} cleared their page after the go-live yes`;
    return null;
  };
  for (const problem of [cleared(ownerMs, 'the owner'), cleared(ms(r.second?.cleared_at), 'the second reviewer')]) {
    if (problem) problems.push(problem);
  }
  const sentMs = ms(r.sent?.at);
  if (Number.isNaN(sentMs) || sentMs > approvedMs) problems.push('the email asking them to look has not gone out');
  else if (!(replyMs >= sentMs && replyMs <= approvedMs) && approvedMs < sentMs + REVIEW_MS) {
    problems.push(`they have not answered, and their ${REVIEW_DAYS} days end ${when(sentMs + REVIEW_MS)}`);
  }
  return problems;
}

// Every staged item judged again, with holds taken out first. Returns
//   { evaluation, decisions, held: [rows], goes: [rows], stays: [{ row, why }], reviews }
// `reviews` lists each person whose review applies, as { participant_id, review, problems }.
export function sortStaged({ snapshot, inputs, now, approvedAt, approvedBy, goLiveId, holds = [] } = {}) {
  requireFreshSnapshot(snapshot, now);
  const staged = stagedNow(snapshot);
  const parsed = holds.map(parseHold);
  const heldIds = new Set();
  const unmatched = [];
  for (const hold of parsed) {
    const hits = staged.filter((row) => holdMatches(hold, row));
    if (hits.length === 0) unmatched.push(`"${hold.text}"`);
    for (const row of hits) heldIds.add(row.id);
  }
  if (unmatched.length > 0) throw refuse(`nothing staged matches ${unmatched.join(', ')}. Check the brief and name it again.`);

  const candidates = staged.filter((row) => !heldIds.has(row.id));
  const decisions = decisionsFromStaged(candidates, { approvedBy, approvedAt, goLiveId });
  const evaluation = evaluate({ snapshot, inputs, decisions, now });
  const people = new Map(evaluation.people.map((item) => [item.participant_id, item]));
  const clips = new Map(evaluation.clips.map((item) => [item.format_id, item]));
  const shots = new Map(evaluation.headshots.filter((item) => item.chosen).map((item) => [item.participant_id, item]));
  const leaders = new Map(snapshot.site.leaders.map((leader) => [leader.id, leader]));
  const approvedMs = Date.parse(approvedAt);
  const stagedWords = new Map(snapshot.public_state.staged
    .filter((row) => row.item_kind === 'quote' && typeof row.quote_text === 'string')
    .map((row) => [row.id, quoteWordsSha256(row.quote_text)]));
  const liveWords = new Set(snapshot.public_state.ledger
    .filter((row) => row.item_kind === 'quote' && row.takedown_at === null && !row.is_drill && stagedWords.has(row.staged_item_id))
    .map((row) => `${row.leader_id}|${stagedWords.get(row.staged_item_id)}`));

  const verdicts = candidates.map((row) => {
    const why = [];
    if (Date.parse(row.staged_at) > approvedMs) why.push('it was staged after the go-live yes');
    const person = people.get(row.participant_id) ?? null;
    if (!person) why.push('they are not in this snapshot');
    else {
      if (!person.eligible) why.push(`they do not qualify now (${person.reasons.join(', ')})`);
      if (person.publish_under !== row.leader_id) why.push('it was staged under a different profile row than theirs now');
    }
    if (row.item_kind === 'clip') why.push(...clipProblems(row, clips.get(row.format_id)));
    else if (row.item_kind === 'headshot') why.push(...headshotProblems(row, shots.get(row.participant_id)));
    else if (row.item_kind === 'quote') why.push(...quoteProblems(row, clips.get(row.format_id), person, liveWords));
    else if (row.item_kind === 'profile') why.push(...profileProblems(row, decisions.people[row.participant_id], leaders.get(row.leader_id)));
    else why.push(`a ${row.item_kind} is not something these tools publish`);
    return { row, why };
  });

  // A lead quote comes from one of their clips. It goes live only with that clip, or while that
  // clip is live already: holding the clip, or the clip failing its check, keeps the profile
  // staged too, until the profile is staged again with another quote.
  const live = snapshot.public_state.ledger.filter((row) => row.takedown_at === null && !row.is_drill);
  const liveFormats = new Set(live.filter((row) => row.item_kind === 'clip').map((row) => row.format_id));
  const goingFormats = new Set(verdicts.filter((verdict) => verdict.row.item_kind === 'clip' && verdict.why.length === 0).map((verdict) => verdict.row.format_id));
  for (const verdict of verdicts) {
    const { row } = verdict;
    if (row.item_kind !== 'profile' || !isObject(row.leader_values) || !Object.hasOwn(row.leader_values, 'hero_quote')) continue;
    const source = row.evidence?.lead_quote?.format_id ?? null;
    if (source === null || goingFormats.has(source) || liveFormats.has(source)) continue;
    const title = staged.find((other) => other.item_kind === 'clip' && other.format_id === source)?.title ?? source;
    verdict.why.push(`its lead quote comes from the clip "${title}", which is not going live with it; let that clip go live too, or stage the profile again with another quote`);
  }

  // Someone whose profile is not public yet goes public all at once: their profile, a headshot
  // (this one, or one already live) and at least one clip (going now, or live already) together,
  // or nothing of theirs, as at staging. A held headshot holds them all.
  const liveShots = new Set(live.filter((row) => row.item_kind === 'headshot').map((row) => row.leader_id));
  const liveClipLeaders = new Set(live.filter((row) => row.item_kind === 'clip').map((row) => row.leader_id));
  const byPerson = new Map();
  for (const verdict of verdicts) {
    if (!byPerson.has(verdict.row.participant_id)) byPerson.set(verdict.row.participant_id, []);
    byPerson.get(verdict.row.participant_id).push(verdict);
  }
  for (const group of byPerson.values()) {
    const leaderId = group[0].row.leader_id;
    const leader = leaders.get(leaderId);
    if (!leader || leaderValue(leader, 'visibility') === 'public') continue;
    const going = (kind) => group.some((verdict) => verdict.row.item_kind === kind && verdict.why.length === 0);
    const missing = !group.some((verdict) => verdict.row.item_kind === 'profile')
      ? 'their profile is not public and is not going live with them, so nothing of theirs would show'
      : !going('profile') || !(going('headshot') || liveShots.has(leaderId))
        ? 'they are new to the site, and their profile or headshot is not going live with them'
        : !(going('clip') || liveClipLeaders.has(leaderId))
          ? 'they are new to the site, and no clip of theirs is going live with them'
          : null;
    if (missing) for (const verdict of group) if (!verdict.why.includes(missing)) verdict.why.push(missing);
  }

  // The review before a first go-live (decision 40): someone with nothing of theirs live keeps
  // everything back until their review is finished, so their page goes public as they and both
  // reviewers saw it last.
  const liveParticipants = new Set(live.map((row) => row.participant_id));
  const reviews = [];
  for (const [participantId, group] of byPerson) {
    if (liveParticipants.has(participantId)) continue;
    const review = Object.hasOwn(inputs.people, participantId) ? inputs.people[participantId].review ?? null : null;
    const lastStagedMs = Math.max(...group.map((verdict) => Date.parse(verdict.row.staged_at)));
    const problems = reviewProblems(review, { lastStagedMs, approvedMs });
    reviews.push({ participant_id: participantId, review, problems });
    if (problems.length === 0) continue;
    const why = `their review before going live is not finished: ${problems.join('; ')}`;
    for (const verdict of group) verdict.why.push(why);
  }

  // Of the quotes still going, in each person's page order: the same words never go live twice for
  // one person (two staging runs planned from one snapshot could each have staged them, in other
  // capitals or spacing), and a page shows at most QUOTES_MAX quotes, the live ones counted first.
  const shown = new Map();
  for (const row of live.filter((entry) => entry.item_kind === 'quote')) shown.set(row.leader_id, (shown.get(row.leader_id) ?? 0) + 1);
  const goingWords = new Set();
  const goingQuotes = verdicts
    .filter((verdict) => verdict.row.item_kind === 'quote' && verdict.why.length === 0)
    .sort((a, b) => compare(a.row.leader_id, b.row.leader_id) || a.row.display_order - b.row.display_order
      || compare(a.row.staged_at, b.row.staged_at) || compare(a.row.id, b.row.id));
  for (const verdict of goingQuotes) {
    const { row } = verdict;
    const words = `${row.leader_id}|${quoteWordsSha256(row.quote_text)}`;
    if (goingWords.has(words)) {
      verdict.why.push('the same words are going live in another quote of theirs; withdraw one of the two');
      continue;
    }
    goingWords.add(words);
    const count = shown.get(row.leader_id) ?? 0;
    if (count >= QUOTES_MAX) {
      verdict.why.push(`their page shows at most ${QUOTES_MAX} quotes, and ${QUOTES_MAX} of theirs are live or going; take one down first (G9)`);
      continue;
    }
    shown.set(row.leader_id, count + 1);
  }

  return {
    evaluation,
    decisions,
    held: staged.filter((row) => heldIds.has(row.id)),
    goes: verdicts.filter((verdict) => verdict.why.length === 0).map((verdict) => verdict.row),
    stays: verdicts.filter((verdict) => verdict.why.length > 0),
    reviews,
  };
}

// ---------------------------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------------------------

const duration = (ms) => {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

function worthKnowing(item) {
  if (!item) return [];
  return item.warnings.map((code) => `${WARNINGS[code] ?? code}${item.warning_details?.[code] ? `: ${item.warning_details[code]}` : ''}`);
}

function itemLine(row, leader) {
  if (row.item_kind === 'profile') {
    const values = isObject(row.leader_values) ? row.leader_values : {};
    const changed = Object.keys(values).filter((key) => !isDeepStrictEqual(leaderValue(leader, key), values[key]));
    return `Profile: ${changed.length > 0 ? changed.map((key) => PROFILE_WORDS[key] ?? key).join(', ') : 'no change from the site'}`;
  }
  if (row.item_kind === 'headshot') return 'Headshot';
  if (row.item_kind === 'quote') {
    const source = typeof row.evidence?.source_title === 'string' ? ` (from "${row.evidence.source_title}")` : '';
    return `Quote ${row.display_order + 1}: "${row.quote_text}"${source}`;
  }
  return `Clip "${row.title}" (${row.kind}, ${duration(row.duration_ms)})`;
}

// What someone's review records so far, for the brief.
function reviewFacts(review) {
  const r = isObject(review) ? review : {};
  const at = (value) => (isTimestamp(value) ? when(Date.parse(value)) : null);
  const parts = [];
  if (at(r.waived?.confirmed_at)) parts.push(`waived by the owner ${at(r.waived.confirmed_at)}`);
  if (at(r.owner?.confirmed_at)) parts.push(`cleared by the owner ${at(r.owner.confirmed_at)}`);
  if (at(r.second?.cleared_at)) parts.push(`cleared by ${r.second.by} ${at(r.second.cleared_at)}`);
  if (at(r.sent?.at)) parts.push(`asked to look ${at(r.sent.at)}`);
  if (at(r.reply?.at)) parts.push(`answered ${at(r.reply.at)}${r.reply.asks_for_changes === true ? ', asking for a change' : ', asking for no change'}`);
  return parts.length > 0 ? parts.join('; ') : 'nothing recorded yet';
}

// How the brief names an item for a hold.
const holdTag = (row) => {
  if (row.item_kind === 'clip') return `clip:${row.format_id}`;
  if (row.item_kind === 'quote') return row.id;
  return `${row.item_kind}:${row.participant_id}`;
};

// The text the go-live question is asked with: everything staged, grouped by person, with what
// is worth knowing, what would stay staged and why, and where each first-time review stands. It names people, so it is written to the
// batch folder only.
export function goLiveBrief({ snapshot, inputs, now } = {}) {
  const at = toIso(now);
  const { evaluation, goes, stays, reviews } = sortStaged({ snapshot, inputs, now, approvedAt: at, approvedBy: 'the owner', goLiveId: BRIEF_GO_LIVE_ID });
  const people = new Map(evaluation.people.map((item) => [item.participant_id, item]));
  const clips = new Map(evaluation.clips.map((item) => [item.format_id, item]));
  const shots = new Map(evaluation.headshots.filter((item) => item.chosen).map((item) => [item.participant_id, item]));
  const leaders = new Map(snapshot.site.leaders.map((leader) => [leader.id, leader]));
  const nameOf = (participantId) => people.get(participantId)?.name ?? 'Someone not in the snapshot';
  const order = (a, b) => KIND_ORDER[a.item_kind] - KIND_ORDER[b.item_kind] || compare(a.staged_at, b.staged_at) || compare(a.id, b.id);

  const lines = ['# Going live: what is staged', ''];
  lines.push(`Snapshot taken ${snapshot.captured_at}. ${goes.length + stays.length} item${goes.length + stays.length === 1 ? '' : 's'} staged.`, '');
  lines.push(`## Would go live with a yes (${goes.length})`, '');
  const groups = new Map();
  for (const row of [...goes].sort(order)) {
    if (!groups.has(row.participant_id)) groups.set(row.participant_id, []);
    groups.get(row.participant_id).push(row);
  }
  const sortedGroups = [...groups].sort(([a], [b]) => compare(nameOf(a), nameOf(b)) || compare(a, b));
  for (const [participantId, rows] of sortedGroups) {
    const person = people.get(participantId);
    const leader = leaders.get(rows[0].leader_id);
    const newcomer = leader && leaderValue(leader, 'visibility') !== 'public';
    lines.push(`### ${nameOf(participantId)} (${newcomer ? 'new to the site' : 'already on the site'}) [person:${participantId}]`);
    const notes = [...worthKnowing(person)];
    for (const row of rows) {
      lines.push(`- ${itemLine(row, leader)} [${holdTag(row)}]`);
      if (row.item_kind === 'clip') notes.push(...worthKnowing(clips.get(row.format_id)).map((note) => `"${row.title}": ${note}`));
      if (row.item_kind === 'headshot') notes.push(...worthKnowing(shots.get(participantId)).map((note) => `Headshot: ${note}`));
    }
    for (const note of notes) lines.push(`- Worth knowing: ${note}`);
    lines.push('');
  }
  if (goes.length === 0) lines.push('Nothing.', '');
  lines.push(`## Would stay staged (${stays.length})`, '');
  for (const { row, why } of [...stays].sort((a, b) => compare(nameOf(a.row.participant_id), nameOf(b.row.participant_id)) || order(a.row, b.row))) {
    lines.push(`- ${nameOf(row.participant_id)}, ${itemLine(row, leaders.get(row.leader_id))}: ${why.join('; ')} [${row.id}]`);
  }
  if (stays.length === 0) lines.push('Nothing.');
  lines.push('', `## Review before going live (${reviews.length})`, '');
  lines.push(`For someone with nothing live yet: both reviewers clear the page, then they are asked to look and answer or ${REVIEW_DAYS} days pass (decision 40).`, '');
  for (const entry of [...reviews].sort((a, b) => compare(nameOf(a.participant_id), nameOf(b.participant_id)) || compare(a.participant_id, b.participant_id))) {
    const facts = reviewFacts(entry.review);
    lines.push(entry.problems.length === 0
      ? `- ${nameOf(entry.participant_id)}: finished (${facts})`
      : `- ${nameOf(entry.participant_id)}: not finished: ${entry.problems.join('; ')}. So far: ${facts}.`);
  }
  if (reviews.length === 0) lines.push('Nobody: everyone staged has something live already.');
  lines.push('', '## Holding something back', '');
  lines.push('A hold is passed as person:<participant id>, profile:<participant id>, headshot:<participant id>,');
  lines.push('clip:<format id>, or a staged item id (each quote is held by its own). A held item is withdrawn');
  lines.push('in the same step as the go-live. Holding a clip does not hold the quotes taken from it.');
  return { text: `${lines.join('\n')}\n`, goes: goes.length, stays: stays.length, reviewsOpen: reviews.filter((entry) => entry.problems.length > 0).length };
}

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------

// approvedWords   the owner's go-live yes, word for word; the database keeps it with the record
// approvedAt      when they gave it
// holds           what they named to hold, in the forms parseHold reads
export function buildGoLive({
  snapshot, snapshotSha256 = null, inputs, now, approvedBy, approvedWords, approvedAt, recordedBy, publishedBy, holds = [], goLiveId, nonce,
} = {}) {
  for (const [name, value] of Object.entries({ approvedBy, approvedWords, recordedBy, publishedBy })) {
    if (!filled(value)) throw refuse(`buildGoLive: ${name} must be filled-in text`);
  }
  if (!isTimestamp(approvedAt)) throw refuse('buildGoLive: approvedAt must be a timestamp with a zone');
  const nowIso = toIso(now);
  if (Date.parse(approvedAt) > Date.parse(nowIso) + CLOCK_SKEW_ALLOWED_MS) throw refuse('the go-live yes cannot come after now');
  if (!isUuid(goLiveId)) throw refuse('buildGoLive: the go-live needs an id');
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw refuse('buildGoLive: the nonce must be 32 hex characters');

  const { evaluation, held, goes, stays } = sortStaged({ snapshot, inputs, now, approvedAt, approvedBy, goLiveId, holds });
  if (goes.length === 0) {
    throw refuse(`nothing would go live:\n  ${stays.map(({ row, why }) => `${row.item_kind} ${row.id}: ${why.join('; ')}`).join('\n  ') || 'nothing is staged'}`);
  }
  const names = Object.fromEntries(evaluation.people.map((item) => [item.participant_id, item.name]));
  const order = (a, b) => KIND_ORDER[a.item_kind] - KIND_ORDER[b.item_kind] || compare(a.staged_at, b.staged_at) || compare(a.id, b.id);
  const items = [...goes].sort(order).map((row) => ({
    id: row.id,
    item_kind: row.item_kind,
    participant_id: row.participant_id,
    leader_id: row.leader_id,
    format_id: row.format_id ?? null,
    title: row.title ?? null,
    content_sha256: row.content_sha256,
  }));
  const count = (kind) => items.filter((item) => item.item_kind === kind).length;
  const involved = new Set([...items, ...held, ...stays.map((stay) => stay.row)].map((row) => row.participant_id));
  return {
    kind: GO_LIVE_PLAN_KIND,
    schema_version: PLAN_SCHEMA_VERSION,
    go_live_id: goLiveId,
    nonce,
    created_at: nowIso,
    approved_by: approvedBy,
    approved_words: approvedWords,
    approved_at: approvedAt,
    recorded_by: recordedBy,
    published_by: publishedBy,
    snapshot: { sha256: snapshotSha256, captured_at: snapshot.captured_at },
    items,
    held: [...held].sort(order).map((row) => ({ ...leftOutside(row), title: row.title ?? null, quote_text: row.quote_text ?? null })),
    stays: stays.map(({ row, why }) => ({
      id: row.id, item_kind: row.item_kind, participant_id: row.participant_id, title: row.title ?? null, quote_text: row.quote_text ?? null, why,
    })),
    names: Object.fromEntries([...involved].sort().map((id) => [id, names[id] ?? null])),
    expected: { profiles: count('profile'), headshots: count('headshot'), clips: count('clip'), quotes: count('quote') },
  };
}

export function checkGoLivePlan(plan) {
  if (!isObject(plan) || plan.kind !== GO_LIVE_PLAN_KIND || plan.schema_version !== PLAN_SCHEMA_VERSION) throw refuse('not a go-live plan');
  if (!isUuid(plan.go_live_id) || !NONCE.test(plan.nonce ?? '') || !Array.isArray(plan.items) || plan.items.length === 0 || !Array.isArray(plan.held)) {
    throw refuse('the go-live plan is incomplete');
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------
// The SQL
// ---------------------------------------------------------------------------------------------

// The block: refuse once its run-by time has passed, refuse if a profile row it changes moved
// after the plan, withdraw the holds, record the yes, publish, and check that the database
// published exactly what the plan lists. With dryRun it ends by raising its proof, so nothing
// persists.
export function goLiveSql(plan, { dryRun = false } = {}) {
  checkGoLivePlan(plan);
  const heldIds = plan.held.map((item) => item.id);
  const listed = plan.items.map((item) => ({ staged_item_id: item.id, content_sha256: item.content_sha256 }));
  const expected = { go_live_id: plan.go_live_id, ...plan.expected };
  const profileIds = plan.items.filter((item) => item.item_kind === 'profile').map((item) => item.id);
  const body = [runByStatement(plan.created_at)];
  // A profile writes its values over the row. Each value the row held when it was staged is in
  // the staged item's evidence; a row that holds anything else now was changed since, and the
  // go-live would overwrite that change.
  if (profileIds.length > 0) {
    body.push(`  SELECT pg_catalog.string_agg(s.id::text, ', ' ORDER BY s.id) INTO v_moved
    FROM public.cincy_voices_staged_items s
    LEFT JOIN public.cincy_voices_leaders l ON l.id = s.leader_id
   WHERE s.id = ANY (${sqlUuidArray(profileIds)})
     AND (l.id IS NULL OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_object_keys(s.leader_values) AS k(key)
        WHERE ${LEADER_VALUE_SQL}
              IS DISTINCT FROM coalesce(s.evidence -> 'before' -> k.key, 'null'::pg_catalog.jsonb)));
  IF v_moved IS NOT NULL THEN
    RAISE EXCEPTION 'cv-go-live: the profile row of staged item % changed after it was staged. Nothing was changed. Take a new snapshot and plan again.', v_moved;
  END IF;`);
  }
  if (heldIds.length > 0) body.push(withdrawStatements(heldIds, HOLD_REASON, plan.approved_by), '  v_total := v_total + v_rows;');
  body.push(`  INSERT INTO public.cincy_voices_go_lives
    (id, is_drill, approved_by, approved_words, approved_at, items, recorded_by)
  VALUES
    (${sqlUuid(plan.go_live_id)}, false, ${sqlText(plan.approved_by)}, ${sqlText(plan.approved_words)},
     ${sqlTimestamp(plan.approved_at)}, ${sqlJsonb(listed)}, ${sqlText(plan.recorded_by)});
  v_result := public.cincy_voices_go_live_publish(${sqlUuid(plan.go_live_id)}, ${sqlText(plan.published_by)});
  IF v_result IS DISTINCT FROM ${sqlJsonb(expected)} THEN
    RAISE EXCEPTION 'cv-go-live: the database published %, the plan lists %', v_result, ${sqlJsonb(expected)};
  END IF;
  v_total := v_total + (v_result ->> 'profiles')::integer + (v_result ->> 'headshots')::integer
                     + (v_result ->> 'clips')::integer + (v_result ->> 'quotes')::integer;`);
  if (dryRun) body.push(dryRunRaise(plan.nonce, 'v_total'));
  const block = doBlock({ declare: ['v_rows integer;', 'v_total integer := 0;', 'v_result jsonb;', 'v_moved text;'], body: body.join('\n') });
  if (dryRun) return { sql: `${block}\n`, proof: dryRunProof(plan.nonce, plan.items.length + heldIds.length) };

  const ids = [...plan.items.map((item) => item.id), ...heldIds];
  const readBack = readBackSql({
    lineExpression: 'x.line',
    from: `(SELECT s.id::text || '|' || s.item_kind || '|' || s.status || '|' || CASE
                 WHEN s.status = 'withdrawn' THEN 'held'
                 WHEN s.item_kind = 'profile' THEN CASE WHEN NOT EXISTS (
                        SELECT 1 FROM pg_catalog.jsonb_each(s.leader_values) AS v(key, value)
                         WHERE (pg_catalog.to_jsonb(l) -> v.key) IS DISTINCT FROM v.value)
                      THEN 'applied' ELSE 'differs' END
                 WHEN s.item_kind = 'headshot' THEN CASE WHEN l.headshot_path IS NOT DISTINCT FROM s.headshot_path
                        AND EXISTS (SELECT 1 FROM public.cincy_voices_publication_ledger p
                                     WHERE p.staged_item_id = s.id AND p.takedown_at IS NULL)
                      THEN 'live' ELSE 'missing' END
                 WHEN s.item_kind = 'quote' THEN CASE WHEN EXISTS (
                        SELECT 1 FROM public.cincy_voices_public_quotes q WHERE q.id = s.public_quote_id)
                        AND EXISTS (SELECT 1 FROM public.cincy_voices_publication_ledger p
                                     WHERE p.staged_item_id = s.id AND p.takedown_at IS NULL)
                      THEN 'live' ELSE 'missing' END
                 ELSE CASE WHEN EXISTS (SELECT 1 FROM public.cincy_voices_public_clips c WHERE c.id = s.public_clip_id)
                        AND EXISTS (SELECT 1 FROM public.cincy_voices_publication_ledger p
                                     WHERE p.staged_item_id = s.id AND p.takedown_at IS NULL)
                      THEN 'live' ELSE 'missing' END
               END AS line
          FROM public.cincy_voices_staged_items s
          LEFT JOIN public.cincy_voices_leaders l ON l.id = s.leader_id
         WHERE s.id = ANY (${sqlUuidArray(ids)})
        UNION ALL
        SELECT 'go-live|' || g.id::text || '|' || pg_catalog.jsonb_array_length(g.items)::text
          FROM public.cincy_voices_go_lives g
         WHERE g.id = ${sqlUuid(plan.go_live_id)}) AS x`,
  });
  const lines = [
    ...plan.items.map((item) => `${item.id}|${item.item_kind}|published|${item.item_kind === 'profile' ? 'applied' : 'live'}`),
    ...plan.held.map((item) => `${item.id}|${item.item_kind}|withdrawn|held`),
    `go-live|${plan.go_live_id}|${plan.items.length}`,
  ];
  return { sql: `${block}\n${readBack}\n`, expected: readBackOf(lines) };
}
