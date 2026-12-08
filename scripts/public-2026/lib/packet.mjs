// The review packet: one self-contained page per batch on which the owner approves, holds or
// marks confidential each person, clip and headshot, and the reader that turns those choices into
// the decisions file evaluate() reads.
//
//   buildPacket(...)           what the page shows, as data, with a content hash for every item
//   packetSha256(packet)       the hash of a packet, which the page and its choices carry
//   renderPacketHtml(...)      the page itself
//   currentContent(...)        every item's content hash as the data stands now
//   parseChoices(...)          checks a choices file exported from the page or written from chat
//   decisionsFromChoices(...)  the decisions file, with stale items marked, and a report
//   describeDecisions(...)     that report in plain sentences, to read back to the owner
//
// The files follow the July review packets: <packet id>.json and <packet id>.html are the packet,
// <packet id>-decisions.json is what was decided, and the same field names are used where they
// exist (packet_id, packet_type, created_at, purpose, production_boundary, items with item_id,
// leader_slug, leader_name, title, ford_decision and ford_notes).
//
// How an approval binds to what was shown:
//   - Each item carries content_sha256 and `seen`, the facts it was shown with. A clip's
//     content_sha256 is the clip fingerprint (fingerprint.mjs): the value the publisher writes to
//     the ledger and the database checks again. A person's covers the profile exactly as it would
//     be written. A headshot's covers the chosen file and the bytes of it that were shown.
//   - The page exports choices only: per item a decision, its time and notes. The reader takes
//     `seen` from the saved packet, never from the page.
//   - The reader works out each decided item's content hash again from the data as it stands
//     now. Any difference marks that decision stale, and evaluate() treats a stale decision as no
//     approval. So a title, topic, version or transcript changed after the packet was built voids
//     the approval, and the item comes back in a new packet.
//
// What the page loads: only the video previews and their poster frames, from the video host.
// The player script (hls.js) is copied in when the page is built, headshots are embedded, and a
// Content-Security-Policy in the page refuses anything else.
//
// Pure: no files, network, environment or clock. cli.mjs reads and writes the files.
import { createHash } from 'node:crypto';
import {
  CLOCK_SKEW_ALLOWED_MS,
  DECISIONS_SCHEMA_VERSION,
  WARNINGS,
  feedbackOnActiveVersions,
  isEvaluation,
  packetItems,
  validateDecisions,
} from './eligibility.mjs';
import { clipFingerprint, quoteFingerprint } from './fingerprint.mjs';
import { isTimestamp, isUuid } from './inputs.mjs';
import { quoteWordsSha256, validateProposals } from './proposals.mjs';
import { EVENT_YEAR, sha256Hex } from './snapshot.mjs';

export const PACKET_KIND = 'cv-public-2026-packet';
export const PACKET_SCHEMA_VERSION = 1;
export const PACKET_TYPE = 'public-2026-review';
export const CHOICES_KIND = 'cv-public-2026-packet-choices';
export const CHOICES_SCHEMA_VERSION = 1;
// The only hosts the page may load from: the video stream and its poster frame.
export const VIDEO_HOSTS = Object.freeze(['stream.mux.com', 'image.mux.com']);
export const ALLOWED_DECISIONS = Object.freeze({
  person: Object.freeze(['approve', 'hold']),
  clip: Object.freeze(['approve', 'hold', 'confidential']),
  headshot: Object.freeze(['approve', 'hold']),
});
// The stream's own segment hosts are other names under mux.com, so the video rules name the domain.
export const PACKET_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: https://image.mux.com',
  'media-src blob: https://*.mux.com',
  'connect-src https://*.mux.com',
  'worker-src blob:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
export const NOTES_MAX = 2000;

const PERSON_CONTENT_TAG = 'cv-public-person-v1';
const HEADSHOT_CONTENT_TAG = 'cv-public-headshot-v1';
const BATCH_PART = '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?';
const BATCH_ID = new RegExp(`^${BATCH_PART}$`);
const PACKET_ID = new RegExp(`^cv-review-\\d{4}-\\d{2}-\\d{2}-${BATCH_PART}-\\d{3}$`);
const HEX64 = /^[0-9a-f]{64}$/;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png']);
const TIME_ZONE = 'America/New_York';
const PROPOSED_MAX = 6;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (map, key) => (isObject(map) && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : undefined);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function refuse(message, extra = {}) {
  const error = new Error(message);
  error.code = 'CV_PACKET_REFUSED';
  Object.assign(error, extra);
  return error;
}

// ---------------------------------------------------------------------------------------------
// Names, ids and hashes
// ---------------------------------------------------------------------------------------------

export const isPacketId = (value) => typeof value === 'string' && PACKET_ID.test(value);

// cv-review-<date>-<batch id>-<three digits>, in the July packets' form.
export function makePacketId({ date, batchId, sequence } = {}) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw refuse('makePacketId: the date must read YYYY-MM-DD');
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) throw refuse('makePacketId: not a batch id');
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 999) throw refuse('makePacketId: the sequence must be a whole number from 1 to 999');
  return `cv-review-${date}-${batchId}-${String(sequence).padStart(3, '0')}`;
}

export const itemIdOf = Object.freeze({
  person: (participantId) => `person:${participantId}`,
  clip: (formatId) => `clip:${formatId}`,
  headshot: (participantId) => `headshot:${participantId}`,
});

function splitItemId(value) {
  if (typeof value !== 'string') return null;
  const colon = value.indexOf(':');
  if (colon < 1) return null;
  const kind = value.slice(0, colon);
  const key = value.slice(colon + 1);
  if (!Object.hasOwn(ALLOWED_DECISIONS, kind) || key === '') return null;
  return { kind, key };
}

// JSON text in which every object's keys are sorted, so the same data always gives the same text.
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  const plain = value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
  if (!plain) throw refuse('a packet holds plain JSON data only');
  return JSON.stringify(value);
}

// The hash of a whole packet. The page shows it and a choices file must carry it, so choices
// made on one build of a packet cannot be applied to another.
export const packetSha256 = (packet) => sha256(stableJson(packet));

const PERSON_FIELDS = [
  'participant_id', 'publish_under', 'new_to_site', 'name', 'role', 'company', 'lead_quote', 'bio', 'linkedin_url', 'quotes',
];
const HEADSHOT_FIELDS = ['participant_id', 'deliverable_id', 'use_retouched', 'file', 'image_sha256'];

function requireExactly(fields, value, what) {
  if (!isObject(value)) throw refuse(`${what}: must be an object`);
  const keys = Object.keys(value).sort().join(',');
  if (keys !== [...fields].sort().join(',')) throw refuse(`${what}: must have exactly ${fields.join(', ')}`);
}

// A person's profile as it would be written, with the quotes shown on their page. For someone
// returning, a null role, company, lead quote, bio or LinkedIn address means "keep what the site
// has", so only what was shown as a change is changed.
export function personContentSha256(content) {
  requireExactly(PERSON_FIELDS, content, 'person content');
  return sha256(`${PERSON_CONTENT_TAG}|${stableJson(content)}`);
}

export function headshotContentSha256(content) {
  requireExactly(HEADSHOT_FIELDS, content, 'headshot content');
  return sha256(`${HEADSHOT_CONTENT_TAG}|${stableJson(content)}`);
}

// A clip's content hash is its fingerprint: the same value the ledger and the database use.
export function clipContent({ format_id, review_version, kind, duration_ms, title, topic_id, transcript }) {
  const publicKind = kind === 'solo' ? 'solo' : 'group';
  return {
    public_kind: publicKind,
    transcript_sha256: sha256Hex(transcript),
    content_sha256: clipFingerprint({ format_id, review_version, event_year: EVENT_YEAR, kind: publicKind, title, transcript, duration_ms, topic_id }),
  };
}

// ---------------------------------------------------------------------------------------------
// Reading what the items are made of
// ---------------------------------------------------------------------------------------------

// The proposals as plain lists, without judging them (validateProposals does that). A role or
// company the file gives is kept as { value }, so that a null given on purpose differs from none.
function readPlan(proposals) {
  const people = isObject(proposals) && isObject(proposals.people) ? proposals.people : {};
  return Object.entries(people).map(([participantId, entry]) => {
    const list = (value, proposed) => (Array.isArray(value) ? value : [])
      .filter(isObject)
      .map((clip) => ({ format_id: clip.format_id, title: clip.title, topic_id: clip.topic_id, proposed }));
    const quote = isObject(entry) ? entry.lead_quote : undefined;
    const given = (key) => (isObject(entry) && Object.hasOwn(entry, key) ? { value: entry[key] } : null);
    return {
      participant_id: participantId,
      clips: [...list(entry?.clips, true), ...list(entry?.alternates, false)],
      lead_quote: isObject(quote) ? { format_id: quote.format_id, text: quote.text } : null,
      quotes: (Array.isArray(entry?.quotes) ? entry.quotes : []).map((item) => (isObject(item) ? { format_id: item.format_id, text: item.text } : null)),
      bio: typeof entry?.bio === 'string' ? entry.bio : null,
      role: given('role'),
      company: given('company'),
      linkedin_url: given('linkedin_url'),
    };
  });
}

function indexOf({ evaluation, snapshot, inputs, transcripts, headshots }) {
  if (!isEvaluation(evaluation)) throw refuse('the evaluation is not a result of evaluate() from this run');
  if (!isObject(snapshot) || !Array.isArray(snapshot.people) || !Array.isArray(snapshot.clips) || !isObject(snapshot.site)) {
    throw refuse('the snapshot is not the one the evaluation was made from');
  }
  return {
    evaluation,
    snapshot,
    inputs: isObject(inputs) ? inputs : { people: {} },
    transcripts: isObject(transcripts) ? transcripts : {},
    headshots: isObject(headshots) ? headshots : {},
    people: new Map(evaluation.people.map((item) => [item.participant_id, item])),
    clips: new Map(evaluation.clips.map((item) => [item.format_id, item])),
    shots: new Map(evaluation.headshots.filter((item) => item.chosen).map((item) => [item.participant_id, item])),
    snapPeople: new Map(snapshot.people.map((person) => [person.participant_id, person])),
    snapClips: new Map(snapshot.clips.map((clip) => [clip.format_id, clip])),
    leaders: new Map(snapshot.site.leaders.map((leader) => [leader.id, leader])),
    topics: new Map(snapshot.site.topics.map((topic) => [topic.id, topic])),
  };
}

// The transcript of a clip, only when it was read from the caption file the snapshot names now.
function transcriptOf(ix, item) {
  const saved = own(ix.transcripts, item.format_id);
  if (!isObject(saved) || typeof saved.text !== 'string' || saved.text.trim() === '') return { problem: 'no transcript has been downloaded for it' };
  if (!item.captions || saved.captions_sha256 !== item.captions.sha256) return { problem: 'its downloaded transcript came from a different caption file' };
  return { text: saved.text };
}

function describeClip(ix, entry) {
  const item = ix.clips.get(entry.format_id);
  if (!item || item.in_snapshot !== true) return { problem: 'it is not in the snapshot' };
  if (typeof entry.title !== 'string' || !(entry.topic_id === null || isUuid(entry.topic_id))) return { problem: 'its proposal has no usable title or topic' };
  const transcript = transcriptOf(ix, item);
  if (transcript.problem) return transcript;
  const content = clipContent({
    format_id: item.format_id,
    review_version: item.review_version,
    kind: item.kind,
    duration_ms: item.duration_ms,
    title: entry.title,
    topic_id: entry.topic_id,
    transcript: transcript.text,
  });
  return {
    item,
    transcript: transcript.text,
    content_sha256: content.content_sha256,
    public_kind: content.public_kind,
    facts: {
      title: entry.title,
      topic_id: entry.topic_id,
      review_version: item.review_version,
      transcript_sha256: content.transcript_sha256,
      kind: item.kind,
      duration_ms: item.duration_ms,
    },
    seen: {
      review_version: item.review_version,
      manifest_sha256: item.manifest_sha256,
      captions_sha256: item.captions?.sha256 ?? null,
      video_asset_id: item.video?.asset_id ?? null,
      kind: item.kind,
      duration_ms: item.duration_ms,
      feedback_sha256: item.feedback.sha256,
      title: entry.title,
      topic_id: entry.topic_id,
      transcript_sha256: content.transcript_sha256,
      content_sha256: content.content_sha256,
    },
  };
}

function describePerson(ix, plan) {
  const id = plan.participant_id;
  const item = ix.people.get(id);
  const snap = ix.snapPeople.get(id);
  if (!item || !snap) return { problem: 'they are not in the snapshot' };
  if (!isUuid(item.publish_under) || typeof item.new_to_site !== 'boolean') return { problem: 'there is no confirmed profile to publish them under' };
  const leader = ix.leaders.get(item.publish_under) ?? null;
  const quote = plan.lead_quote;
  if (quote !== null && (typeof quote.format_id !== 'string' || typeof quote.text !== 'string')) return { problem: 'their proposed lead quote is not usable' };
  const usableQuote = (entry) => isObject(entry) && typeof entry.format_id === 'string' && typeof entry.text === 'string';
  if (!plan.quotes.every(usableQuote)) return { problem: 'a proposed quote of theirs is not usable' };
  const textOrNull = (given) => given === null || given.value === null || typeof given.value === 'string';
  if (!textOrNull(plan.role) || !textOrNull(plan.company)) return { problem: 'their proposed role or company is not usable' };
  if (plan.linkedin_url !== null && typeof plan.linkedin_url.value !== 'string') return { problem: 'their proposed LinkedIn address is not usable' };
  // The confirmed role and company come from the inputs file. A role or company in the proposals
  // stands in for them.
  const confirmedRole = item.profile?.role ?? null;
  const confirmedCompany = item.profile?.company ?? null;
  const content = {
    participant_id: id,
    publish_under: item.publish_under,
    new_to_site: item.new_to_site,
    name: item.new_to_site ? snap.name : (leader?.name ?? snap.name),
    role: plan.role === null ? confirmedRole : plan.role.value,
    company: plan.company === null ? confirmedCompany : plan.company.value,
    lead_quote: quote === null ? null : { format_id: quote.format_id, text: quote.text },
    bio: plan.bio,
    linkedin_url: plan.linkedin_url === null ? null : plan.linkedin_url.value,
    quotes: plan.quotes.map((entry) => ({ format_id: entry.format_id, text: entry.text })),
  };
  const contentSha = personContentSha256(content);
  return {
    item,
    snap,
    leader,
    content,
    content_sha256: contentSha,
    facts: { ...content },
    // The role and company here are the confirmed ones, which the rules compare with the inputs
    // file. What is shown, a stand-in from the proposals included, is in content_sha256.
    seen: { publish_under: content.publish_under, new_to_site: content.new_to_site, role: confirmedRole, company: confirmedCompany, content_sha256: contentSha },
  };
}

function describeHeadshot(ix, participantId) {
  const item = ix.shots.get(participantId);
  if (!item) return null;
  const asset = own(ix.headshots, participantId);
  if (!isObject(asset) || asset.deliverable_id !== item.deliverable_id || asset.use_retouched !== item.use_retouched || asset.file !== item.file) {
    return { item, problem: 'the chosen headshot has not been downloaded, or a different file was' };
  }
  if (!IMAGE_TYPES.has(asset.mime) || typeof asset.sha256 !== 'string' || !HEX64.test(asset.sha256)) {
    return { item, problem: 'the downloaded headshot is not a JPEG or PNG with a recorded hash' };
  }
  const content = {
    participant_id: participantId,
    deliverable_id: item.deliverable_id,
    use_retouched: item.use_retouched,
    file: item.file,
    image_sha256: asset.sha256,
  };
  const contentSha = headshotContentSha256(content);
  return {
    item,
    asset,
    content_sha256: contentSha,
    facts: { ...content },
    seen: { deliverable_id: item.deliverable_id, use_retouched: item.use_retouched, file: item.file },
  };
}

// The content hash of every item the proposals name, as the data stands now: a Map from item id
// to { content_sha256, facts }, or { problem } when the item cannot be described any more.
export function currentContent({ evaluation, snapshot, inputs, proposals, transcripts, headshots } = {}) {
  const ix = indexOf({ evaluation, snapshot, inputs, transcripts, headshots });
  const out = new Map();
  for (const plan of readPlan(proposals)) {
    const person = describePerson(ix, plan);
    out.set(itemIdOf.person(plan.participant_id), person.problem ? { problem: person.problem } : { content_sha256: person.content_sha256, facts: person.facts });
    for (const entry of plan.clips) {
      if (typeof entry.format_id !== 'string') continue;
      const clip = describeClip(ix, entry);
      out.set(itemIdOf.clip(entry.format_id), clip.problem ? { problem: clip.problem } : { content_sha256: clip.content_sha256, facts: clip.facts });
    }
    const shot = describeHeadshot(ix, plan.participant_id);
    if (shot) out.set(itemIdOf.headshot(plan.participant_id), shot.problem ? { problem: shot.problem } : { content_sha256: shot.content_sha256, facts: shot.facts });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Building the packet
// ---------------------------------------------------------------------------------------------

const ET_WHEN = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const ET_DAY = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, month: 'short', day: 'numeric', year: 'numeric' });
const when = (timestamp) => (timestamp ? `${ET_WHEN.format(new Date(timestamp))} ET` : 'not on record');
const day = (timestamp) => (timestamp ? ET_DAY.format(new Date(timestamp)) : 'not on record');
function clock(ms) {
  const seconds = Math.round((Number(ms) || 0) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const warningsOf = (item) => item.warnings.map((code) => ({ code, text: item.warning_details[code] ?? WARNINGS[code] ?? code }));
const reasonsOf = (item, skip = []) => item.reasons.filter((code) => !skip.includes(code)).map((code) => ({ code, text: item.details[code] ?? code }));

function previewOf(previews, formatId) {
  const preview = own(previews, formatId);
  if (!isObject(preview) || !isTimestamp(preview.expires_at)) return null;
  const onHost = (address, host) => {
    try {
      const url = new URL(address);
      return url.protocol === 'https:' && url.hostname === host && url.username === '' && url.password === '' && url.port === '';
    } catch {
      return false;
    }
  };
  if (!onHost(preview.stream, VIDEO_HOSTS[0]) || !onHost(preview.thumbnail, VIDEO_HOSTS[1])) return null;
  return { stream: preview.stream, thumbnail: preview.thumbnail, expires_at: preview.expires_at };
}

function proposalContext(ix, readyClips) {
  const transcripts = {};
  const clipOwners = {};
  for (const item of readyClips) {
    clipOwners[item.format_id] = item.owner_participant_id;
    const transcript = transcriptOf(ix, item);
    if (!transcript.problem) transcripts[item.format_id] = transcript.text;
  }
  const profiles = {};
  for (const [id, entry] of Object.entries(isObject(ix.inputs.people) ? ix.inputs.people : {})) {
    profiles[id] = isObject(entry?.profile) ? { role: entry.profile.role, company: entry.profile.company } : null;
  }
  return { transcripts, clipOwners, topics: [...ix.topics.keys()], profiles };
}

// Reads and checks everything a packet is built from. Returns { problems } and, when nothing
// stood in the way of reading the rest, what the packet is made of. Preview links are checked
// only when `checkPreviews` is true.
function gather({ evaluation, snapshot, inputs, proposals, transcripts, headshots, previews, batchId, checkPreviews }) {
  const ix = indexOf({ evaluation, snapshot, inputs, transcripts, headshots });
  const plan = readPlan(proposals);
  if (plan.length === 0) return { problems: ['the proposals name nobody'] };

  // Everything proposed must be ready for a decision. packetItems names whatever is not.
  const formatIds = plan.flatMap((person) => person.clips.map((clip) => clip.format_id)).filter((id) => typeof id === 'string');
  // A headshot that is already public and unchanged is eligible: it is shown, and nothing is asked.
  const needsDecision = (item) => item?.ready_for_packet === true && item.eligible !== true;
  const shotIds = plan.map((person) => person.participant_id).filter((id) => needsDecision(ix.shots.get(id)));
  try {
    packetItems(evaluation, { people: plan.map((person) => person.participant_id), clips: formatIds, headshots: shotIds });
  } catch (error) {
    if (error?.code !== 'CV_NOT_ELIGIBLE') throw error;
    return { problems: [error.message] };
  }

  const problems = [];
  const nameOf = (id) => ix.snapPeople.get(id)?.name ?? 'someone not in the snapshot';
  if (!isObject(proposals) || proposals.batch_id !== batchId) problems.push('the proposals file is for a different batch');
  const open = packetItems(evaluation).clips.filter((item) => item.eligible !== true);
  const checked = validateProposals(proposals, proposalContext(ix, open));
  for (const error of checked.errors) problems.push(`proposals ${error}`);

  const listed = new Set(formatIds);
  const proposedPeople = new Set(plan.map((person) => person.participant_id));
  for (const id of formatIds) {
    if (ix.clips.get(id)?.eligible === true) problems.push(`${nameOf(ix.clips.get(id).owner_participant_id)}: a proposed clip is already public and unchanged; leave it out of the proposals`);
  }
  for (const item of open) {
    if (proposedPeople.has(item.owner_participant_id) && !listed.has(item.format_id)) {
      problems.push(`${nameOf(item.owner_participant_id)}: a ready clip ("${item.portal_title ?? 'untitled'}") has no title; add it to clips or alternates`);
    }
  }

  const people = [];
  for (const entry of plan) {
    const person = describePerson(ix, entry);
    const name = nameOf(entry.participant_id);
    if (person.problem) {
      problems.push(`${name}: ${person.problem}`);
      continue;
    }
    if (person.content.new_to_site && person.content.lead_quote === null) problems.push(`${name}: someone new to the site needs a lead quote`);
    const shotItem = ix.shots.get(entry.participant_id) ?? null;
    let shot = null;
    let shotNote = null;
    if (needsDecision(shotItem)) {
      shot = describeHeadshot(ix, entry.participant_id);
      if (shot.problem) problems.push(`${name}: ${shot.problem}`);
    } else if (shotItem?.eligible === true) shotNote = 'Already public and unchanged. Nothing to decide.';
    else if (shotItem) shotNote = `Not in this packet: ${reasonsOf(shotItem, ['not_approved']).map((reason) => reason.text).join(' ') || 'it is not ready.'}`;
    const clips = [];
    for (const clipEntry of entry.clips) {
      const clip = describeClip(ix, clipEntry);
      if (clip.problem) {
        problems.push(`${name}: a proposed clip ("${typeof clipEntry.title === 'string' ? clipEntry.title : 'untitled'}") cannot be shown, because ${clip.problem}`);
        continue;
      }
      const preview = checkPreviews ? previewOf(previews, clip.item.format_id) : null;
      if (checkPreviews && !preview) problems.push(`${name}: "${clipEntry.title}" has no preview link on the video host`);
      clips.push({ entry: clipEntry, clip, preview });
    }
    // Words taken down at someone's request stay off until the owner says they may come back
    // (decision 39). Only those words: the rest of the person's quotes are not held back.
    const heldWords = new Set(Array.isArray(person.item.quotes_held_back) ? person.item.quotes_held_back : []);
    person.content.quotes.forEach((quote, index) => {
      if (heldWords.has(quoteWordsSha256(quote.text))) {
        problems.push(`${name}: quotes[${index}] was taken down at someone's request and stays off until the owner says it may come back (people.<id>.restage in the inputs file); leave it out of the proposals`);
      }
    });
    people.push({ entry, person, shot, shotNote, clips });
  }
  return { ix, people, proposedPeople, problems };
}

// What a staging run is made from (decision 36): the proposals read exactly the way the review
// packet reads them, with no preview links. Returns { problems } when anything stands in the
// way, else { problems: [], people } with, for each proposed person in the proposals' order:
//   participant_id, name   their portal name
//   person    { item, snap, leader, content, content_sha256, facts, seen } as described for a packet
//   shot      the chosen headshot when it waits on the owner's approval, else null
//   shotNote  why no headshot is staged with them, or null
//   clips     the proposed clips in the proposals' order (the ones to swap in are left out), each
//             { order, title, topic_id, clip } with clip as described for a packet
//   quotes    the quotes in the proposals' order, each { order, format_id, review_version, text,
//             source_title, content_sha256 }: the version of the clip the words come from (a
//             proposed clip or one to swap in) and the quote fingerprint the database checks
export function stagingContent({ evaluation, snapshot, inputs, proposals, transcripts, headshots, batchId } = {}) {
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) throw refuse('stagingContent: not a batch id');
  const gathered = gather({ evaluation, snapshot, inputs, proposals, transcripts, headshots, previews: null, batchId, checkPreviews: false });
  if (gathered.problems.length > 0) return { problems: gathered.problems };
  return {
    problems: [],
    people: gathered.people.map(({ entry, person, shot, shotNote, clips }) => ({
      participant_id: entry.participant_id,
      name: person.snap.name,
      person,
      shot,
      shotNote,
      clips: clips
        .filter(({ entry: proposal }) => proposal.proposed)
        .map(({ entry: proposal, clip }, order) => ({ order, title: proposal.title, topic_id: proposal.topic_id, clip })),
      quotes: person.content.quotes.map((quote, order) => {
        // The proposals check has placed every quote in one of their clips, and every clip of
        // theirs was described above, or there would be problems.
        const source = clips.find(({ clip }) => clip.item.format_id === quote.format_id);
        if (!source) throw refuse('stagingContent: a proposed quote has no clip it comes from');
        const reviewVersion = source.clip.item.review_version;
        return {
          order,
          format_id: quote.format_id,
          review_version: reviewVersion,
          text: quote.text,
          source_title: source.entry.title,
          content_sha256: quoteFingerprint({ format_id: quote.format_id, review_version: reviewVersion, event_year: EVENT_YEAR, quote_text: quote.text }),
        };
      }),
    })),
  };
}

// Every problem that would stop a packet being built from these files, apart from preview links,
// which are signed only when the packet is built. An empty list means the proposals are ready.
export function packetProblems({ evaluation, snapshot, inputs, proposals, transcripts, headshots, batchId } = {}) {
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) throw refuse('packetProblems: not a batch id');
  return gather({ evaluation, snapshot, inputs, proposals, transcripts, headshots, previews: null, batchId, checkPreviews: false }).problems;
}

// Builds the packet. Refuses, listing every problem, when a proposed item is not ready for a
// decision, the proposals fail their check, a ready clip of a proposed person has no title, a
// transcript or headshot is missing or out of date, or a clip has no preview on the video host.
//
//   transcripts  { [format id]: { captions_sha256, text } }               from the assets step
//   headshots    { [participant id]: { deliverable_id, use_retouched, file, mime, sha256, bytes } }
//   previews     { [format id]: { stream, thumbnail, expires_at } }       signed preview links
//   sources      hashes of the files it was built from, recorded as given
export function buildPacket({
  evaluation, snapshot, inputs, proposals, transcripts, headshots, previews, packetId, batchId, createdAt, sources = {},
} = {}) {
  if (!isPacketId(packetId)) throw refuse('buildPacket: not a packet id');
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) throw refuse('buildPacket: not a batch id');
  if (!isTimestamp(createdAt)) throw refuse('buildPacket: createdAt must be a timestamp with a zone');
  const gathered = gather({ evaluation, snapshot, inputs, proposals, transcripts, headshots, previews, batchId, checkPreviews: true });
  if (gathered.problems.length > 0) {
    throw refuse(`buildPacket: the packet cannot be built yet:\n  ${gathered.problems.join('\n  ')}`, { problems: gathered.problems });
  }
  const { ix, people, proposedPeople } = gathered;

  const modelPeople = people.map(({ entry, person, shot, shotNote, clips }) => personModel(ix, entry, person, shot, shotNote, clips));
  modelPeople.sort((a, b) => a.leader_name.localeCompare(b.leader_name) || a.participant_id.localeCompare(b.participant_id));

  const waiting = evaluation.people
    .filter((item) => !proposedPeople.has(item.participant_id))
    .map((item) => {
      let status = 'Waiting.';
      if (item.eligible) status = item.live ? 'Already public. Nothing waits on a decision.' : 'Qualifies. Nothing waits on a decision.';
      else if (item.ready_for_packet) status = 'Ready for a packet, but not proposed in this one.';
      return { participant_id: item.participant_id, name: item.name, status, reasons: item.ready_for_packet ? [] : reasonsOf(item) };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.participant_id.localeCompare(b.participant_id));

  const expiries = modelPeople.flatMap((person) => person.clips.map((clip) => clip.preview.expires_at)).sort();
  const items = [];
  for (const person of modelPeople) {
    const base = { participant_id: person.participant_id, leader_slug: person.leader_slug, leader_name: person.leader_name };
    items.push({ item_id: person.item_id, item_kind: 'person', ...base, title: 'Profile', content_sha256: person.content_sha256, ford_decision: null, ford_notes: '' });
    if (person.headshot) {
      items.push({ item_id: person.headshot.item_id, item_kind: 'headshot', ...base, title: 'Headshot', content_sha256: person.headshot.content_sha256, ford_decision: null, ford_notes: '' });
    }
    for (const clip of person.clips) {
      items.push({ item_id: clip.item_id, item_kind: 'clip', ...base, title: clip.title, content_sha256: clip.content_sha256, ford_decision: null, ford_notes: '' });
    }
  }

  return {
    kind: PACKET_KIND,
    schema_version: PACKET_SCHEMA_VERSION,
    packet_id: packetId,
    packet_type: PACKET_TYPE,
    batch_id: batchId,
    created_at: createdAt,
    purpose: 'Decide which 2026 people, clips and headshots may go public on voices.workwithmean.ing. Nothing is published from this packet.',
    production_boundary: {
      mux_action: false,
      supabase_write: false,
      deploy: false,
      publish: false,
      outbound_send: false,
      vault_magic_link: false,
      cleared_beyond_local_review: false,
    },
    allowed_decisions: { person: [...ALLOWED_DECISIONS.person], clip: [...ALLOWED_DECISIONS.clip], headshot: [...ALLOWED_DECISIONS.headshot] },
    sources: { ...sources, snapshot_captured_at: snapshot.captured_at, judged_at: evaluation.judged_at },
    previews_expire_at: expiries[0] ?? null,
    notes: evaluation.notes.map((note) => ({ code: note.code, text: note.text })),
    people: modelPeople,
    waiting,
    items,
  };
}

function personModel(ix, entry, person, shot, shotNote, clips) {
  const { item, snap, leader, content } = person;
  const topicOf = (id) => (id === null ? null : { id, name: ix.topics.get(id)?.name ?? 'unknown topic' });
  const titleOf = (formatId) => clips.find(({ clip }) => clip.item.format_id === formatId)?.entry.title ?? null;
  const current = item.new_to_site || !leader
    ? null
    : {
      name: leader.name,
      role: leader.role,
      company: leader.company,
      lead_quote: leader.hero_quote,
      bio: leader.bio_summary,
      linkedin_url: leader.linkedin_url ?? null,
      slug: leader.slug,
    };
  return {
    item_id: itemIdOf.person(item.participant_id),
    item_kind: 'person',
    participant_id: item.participant_id,
    leader_name: content.name,
    leader_slug: leader?.slug ?? null,
    portal_name: snap.name,
    new_to_site: item.new_to_site,
    publish_under: item.publish_under,
    profile: {
      current,
      proposed: {
        name: content.name,
        role: content.role,
        company: content.company,
        lead_quote: content.lead_quote === null ? null : { ...content.lead_quote, clip_title: titleOf(content.lead_quote.format_id) },
        bio: content.bio,
        linkedin_url: content.linkedin_url,
        quotes: content.quotes.map((quote) => ({ ...quote, clip_title: titleOf(quote.format_id) })),
      },
    },
    warnings: warningsOf(item),
    content_sha256: person.content_sha256,
    seen: person.seen,
    headshot: shot ? headshotModel(shot) : null,
    headshot_note: shotNote,
    clips: clips.map(({ entry: clipEntry, clip, preview }) => clipModel(ix, clipEntry, clip, preview, topicOf, content)),
  };
}

function headshotModel(shot) {
  return {
    item_id: itemIdOf.headshot(shot.item.participant_id),
    item_kind: 'headshot',
    participant_id: shot.item.participant_id,
    deliverable_id: shot.item.deliverable_id,
    use_retouched: shot.item.use_retouched,
    file: shot.item.file,
    image: { mime: shot.asset.mime, sha256: shot.asset.sha256, bytes: shot.asset.bytes ?? null },
    warnings: warningsOf(shot.item),
    content_sha256: shot.content_sha256,
    seen: shot.seen,
  };
}

function clipModel(ix, entry, clip, preview, topicOf, personContent) {
  const { item } = clip;
  const snapClip = ix.snapClips.get(item.format_id);
  const feedback = feedbackOnActiveVersions(snapClip)
    .slice()
    .sort((a, b) => Date.parse(a.saved_at) - Date.parse(b.saved_at))
    .map((row) => ({
      note: row.note,
      in_ms: row.in_ms ?? null,
      out_ms: row.out_ms ?? null,
      saved_at: row.saved_at,
      other_shape: row.format_id !== item.format_id,
    }));
  const nameOf = (id) => ix.snapPeople.get(id)?.name ?? 'someone not in the snapshot';
  return {
    item_id: itemIdOf.clip(item.format_id),
    item_kind: 'clip',
    format_id: item.format_id,
    proposed: entry.proposed,
    title: entry.title,
    topic: topicOf(entry.topic_id),
    review_version: item.review_version,
    duration_ms: item.duration_ms,
    kind: item.kind,
    public_kind: clip.public_kind,
    portal_title: item.portal_title ?? null,
    labels: {
      editorial_acceptance: snapClip.labels.editorial_acceptance,
      stage_state: snapClip.labels.stage_state,
      finishing: snapClip.labels.finishing,
    },
    on_camera: item.public_kind === 'group' && Array.isArray(item.on_camera) ? item.on_camera.map((id) => ({ participant_id: id, name: nameOf(id) })) : null,
    others: Array.isArray(item.others) ? item.others.map((other) => ({ label: other.label })) : [],
    transcript: clip.transcript,
    feedback: { current: feedback, earlier: item.feedback.earlier, sha256: item.feedback.sha256 },
    warnings: warningsOf(item),
    lead_quote_source: personContent.lead_quote !== null && personContent.lead_quote.format_id === item.format_id,
    preview,
    content_sha256: clip.content_sha256,
    seen: clip.seen,
  };
}

// ---------------------------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------------------------

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
// JSON that is safe inside a <script> element: nothing in it can end the element or open a comment.
const jsonForScript = (value) => JSON.stringify(value)
  .replace(/</g, '\\u003c')
  .replace(/>/g, '\\u003e')
  .replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

const STYLE = `
:root { color-scheme: light; --ink: #1d1d1f; --muted: #5f6368; --line: #dcdce0; --soft: #f5f5f7; --ok: #e8f4ea; --hold: #fff4e0; --stop: #fdecea; --note: #fff8e6; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: var(--ink); background: #fff; }
header, main, footer { max-width: 1120px; margin: 0 auto; padding: 16px 24px; }
header { border-bottom: 1px solid var(--line); }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 21px; margin: 0; display: inline; }
h3 { font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: 24px 0 4px; }
h4 { font-size: 17px; margin: 0 0 4px; }
.meta, .small { color: var(--muted); font-size: 13px; }
.badge { display: inline-block; font-size: 12px; padding: 1px 8px; border-radius: 999px; background: var(--soft); border: 1px solid var(--line); margin-left: 6px; vertical-align: 2px; }
.badge.attention { background: var(--note); border-color: #e9c46a; }
ul.index { columns: 2; font-size: 14px; margin: 8px 0 0; padding: 0; list-style: none; }
ul.index li { margin: 2px 0; }
.status { color: var(--muted); font-size: 12px; margin-left: 6px; }
.person { border-top: 2px solid var(--ink); padding-top: 16px; margin-top: 36px; }
dl.facts { display: grid; grid-template-columns: 190px 1fr; gap: 2px 16px; margin: 12px 0; font-size: 14px; }
dl.facts dt { color: var(--muted); }
dl.facts dd { margin: 0; }
.attention { background: var(--note); border: 1px solid #ecd48c; border-radius: 8px; padding: 8px 12px; margin: 8px 0; font-size: 14px; }
.attention ul { margin: 4px 0 0 18px; padding: 0; }
table.profile { border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 14px; }
table.profile th, table.profile td { text-align: left; vertical-align: top; padding: 6px 8px; border-bottom: 1px solid var(--line); }
table.profile th { width: 120px; color: var(--muted); font-weight: normal; }
table.profile td.changed { background: #eef4ff; }
ol.quotes { margin: 4px 0 12px; padding-left: 22px; font-size: 14px; }
ol.quotes li { margin: 4px 0; }
.headshot { display: flex; gap: 16px; align-items: flex-start; margin: 8px 0; }
.headshot img { width: 160px; height: auto; border-radius: 6px; border: 1px solid var(--line); }
.clip { display: grid; grid-template-columns: 380px 1fr; gap: 18px; padding: 16px 0; border-bottom: 1px solid var(--line); }
.player { position: relative; }
.player video { width: 100%; aspect-ratio: 16 / 9; background: #000; border-radius: 6px; display: block; }
.player button.play { position: absolute; left: 50%; top: 40%; transform: translate(-50%, -50%); font-size: 15px; padding: 10px 18px; border-radius: 999px; border: 0; background: rgba(255,255,255,.92); cursor: pointer; }
.tag { font-size: 12px; font-weight: normal; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); background: var(--soft); vertical-align: 2px; margin-left: 6px; }
details.transcript summary { cursor: pointer; font-size: 14px; }
details.transcript p { white-space: pre-wrap; font-size: 14px; background: var(--soft); padding: 8px 12px; border-radius: 6px; max-height: 320px; overflow: auto; margin: 6px 0; }
.feedback { border-left: 3px solid #6b8afd; padding: 2px 12px; margin: 8px 0; font-size: 14px; }
.feedback p { margin: 4px 0; }
fieldset.decide { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; margin: 10px 0 4px; background: var(--soft); }
fieldset.decide legend { font-size: 13px; color: var(--muted); padding: 0 4px; }
fieldset.decide label { margin-right: 16px; cursor: pointer; white-space: nowrap; }
fieldset.decide .hint { color: var(--muted); font-size: 12px; white-space: normal; }
fieldset.decide textarea { display: block; width: 100%; min-height: 36px; margin-top: 6px; font: inherit; font-size: 14px; }
fieldset.decide button { font-size: 12px; }
fieldset.decide[data-state="approve"] { background: var(--ok); }
fieldset.decide[data-state="hold"] { background: var(--hold); }
fieldset.decide[data-state="confidential"] { background: var(--stop); }
table.waiting { border-collapse: collapse; width: 100%; font-size: 14px; }
table.waiting td { padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
footer.export { position: sticky; bottom: 0; background: #fff; border-top: 1px solid var(--line); }
footer.export textarea { width: 100%; height: 120px; font: 12px/1.4 ui-monospace, Menlo, monospace; }
footer.export p { margin: 0; }
footer.export details summary { cursor: pointer; font-size: 13px; color: var(--muted); }
.hidden { display: none; }
@media (max-width: 860px) { .clip { grid-template-columns: 1fr; } dl.facts { grid-template-columns: 1fr; } ul.index { columns: 1; } }
`;

const PAGE_SCRIPT = `
(function () {
  'use strict';
  var data = JSON.parse(document.getElementById('packet-data').textContent);
  var storeKey = 'cv-public-2026:' + data.packet_id + ':' + data.packet_sha256;
  var state = {};
  try { state = JSON.parse(window.localStorage.getItem(storeKey) || '{}') || {}; } catch (e) { state = {}; }
  var items = {};
  data.items.forEach(function (item) { items[item.item_id] = item; });
  var boxes = {};

  function entry(id) { if (!state[id]) state[id] = {}; return state[id]; }
  function save() { try { window.localStorage.setItem(storeKey, JSON.stringify(state)); } catch (e) {} refresh(); }

  document.querySelectorAll('fieldset.decide').forEach(function (box) {
    var id = box.getAttribute('data-item');
    if (!items[id]) return;
    boxes[id] = box;
    var saved = state[id] || {};
    box.querySelectorAll('input[type=radio]').forEach(function (radio) {
      radio.checked = saved.decision === radio.value;
      radio.addEventListener('change', function () {
        if (!radio.checked) return;
        var e = entry(id); e.decision = radio.value; e.decided_at = new Date().toISOString(); save();
      });
    });
    var notes = box.querySelector('textarea.notes');
    if (notes) {
      notes.value = saved.notes || '';
      notes.addEventListener('input', function () { entry(id).notes = notes.value.slice(0, data.notes_max); save(); });
    }
    var clear = box.querySelector('button.clear');
    if (clear) clear.addEventListener('click', function () {
      var e = entry(id); delete e.decision; delete e.decided_at;
      box.querySelectorAll('input[type=radio]').forEach(function (radio) { radio.checked = false; });
      save();
    });
  });

  function choicesFile() {
    var choices = {};
    Object.keys(state).sort().forEach(function (id) {
      var item = items[id]; if (!item) return;
      var saved = state[id] || {};
      var decision = saved.decision || null;
      var out = { decision: decision, decided_at: decision ? saved.decided_at : null, notes: String(saved.notes || '').trim() };
      if (decision === null && out.notes === '') return;
      choices[id] = out;
    });
    return {
      kind: data.choices_kind, schema_version: data.choices_schema_version,
      packet_id: data.packet_id, packet_sha256: data.packet_sha256,
      exported_at: new Date().toISOString(), choices: choices
    };
  }

  var exportBox = document.getElementById('export-text');
  function refresh() {
    var decided = 0;
    var perPerson = {};
    data.items.forEach(function (item) {
      var saved = state[item.item_id] || {};
      var box = boxes[item.item_id];
      if (saved.decision) decided += 1;
      var tally = perPerson[item.participant_id] || (perPerson[item.participant_id] = { decided: 0, total: 0 });
      tally.total += 1; if (saved.decision) tally.decided += 1;
      if (!box) return;
      box.setAttribute('data-state', saved.decision || 'none');
    });
    document.getElementById('decided-count').textContent = decided + ' of ' + data.items.length + ' decided';
    document.querySelectorAll('[data-person-status]').forEach(function (span) {
      var tally = perPerson[span.getAttribute('data-person-status')] || { decided: 0, total: 0 };
      span.textContent = tally.decided + ' of ' + tally.total + ' decided';
    });
    exportBox.value = JSON.stringify(choicesFile(), null, 2);
  }

  document.getElementById('download').addEventListener('click', function () {
    var blob = new Blob([JSON.stringify(choicesFile(), null, 2) + '\\n'], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url; link.download = data.packet_id + '-choices.json';
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  });
  document.getElementById('copy').addEventListener('click', function () {
    var text = JSON.stringify(choicesFile(), null, 2);
    function fallback() { exportBox.closest('details').open = true; exportBox.value = text; exportBox.select(); try { document.execCommand('copy'); } catch (e) {} }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(fallback); else fallback();
  });

  document.querySelectorAll('.player').forEach(function (box) {
    var video = box.querySelector('video');
    var button = box.querySelector('button.play');
    var note = box.querySelector('.player-note');
    var started = false;
    function fail(text) { note.textContent = text; }
    button.addEventListener('click', function () {
      if (started) return;
      started = true; button.classList.add('hidden'); video.controls = true;
      var url = video.getAttribute('data-stream');
      if (window.Hls && window.Hls.isSupported()) {
        var hls = new window.Hls({ enableWorker: true });
        hls.on(window.Hls.Events.ERROR, function (event, info) {
          if (info && info.fatal) fail('The preview did not load (' + info.details + '). Its link may have expired. Ask for the packet to be built again.');
        });
        hls.on(window.Hls.Events.MANIFEST_PARSED, function () { var p = video.play(); if (p && p.catch) p.catch(function () {}); });
        hls.loadSource(url);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url; var p = video.play(); if (p && p.catch) p.catch(function () {});
      } else {
        fail('This browser cannot play the preview.');
      }
    });
  });
  // One preview at a time: starting one pauses the others.
  document.addEventListener('play', function (event) {
    document.querySelectorAll('video').forEach(function (other) { if (other !== event.target) other.pause(); });
  }, true);

  refresh();
})();
`;

function decideBox(itemId, kind, label, counter) {
  const name = `d${counter}`;
  const option = (value, text, hint = '') => `<label><input type="radio" name="${name}" value="${value}"> ${escapeHtml(text)}${hint ? ` <span class="hint">${escapeHtml(hint)}</span>` : ''}</label>`;
  const options = ALLOWED_DECISIONS[kind].map((value) => {
    if (value === 'approve') return option('approve', 'Approve', kind === 'clip' ? '(nothing in it is confidential to a client)' : '');
    if (value === 'hold') return option('hold', 'Hold');
    return option('confidential', 'Confidential to a client');
  });
  return `<fieldset class="decide" data-item="${escapeHtml(itemId)}" data-state="none">
<legend>${escapeHtml(label)}</legend>
${options.join('\n')}
<button type="button" class="clear">Clear</button>
<textarea class="notes" maxlength="${NOTES_MAX}" placeholder="Notes (optional)"></textarea>
</fieldset>`;
}

function listBox(title, entries) {
  if (entries.length === 0) return '';
  return `<div class="attention"><strong>${escapeHtml(title)}</strong><ul>${entries.map((text) => `<li>${escapeHtml(text)}</li>`).join('')}</ul></div>`;
}

function profileTable(person) {
  const { current, proposed } = person.profile;
  const quoteText = (quote) => (quote ? `"${quote.text}"${quote.clip_title ? ` (from "${quote.clip_title}")` : ''}` : null);
  const rows = [
    ['Name', current?.name, proposed.name],
    ['Role', current?.role, proposed.role],
    ['Company', current?.company, proposed.company],
    ['LinkedIn', current?.linkedin_url, proposed.linkedin_url],
    ['Lead quote', current?.lead_quote ? `"${current.lead_quote}"` : current?.lead_quote, quoteText(proposed.lead_quote)],
    ['Bio', current?.bio, proposed.bio],
  ];
  const quotes = proposed.quotes.length === 0
    ? '<p class="small">No quotes proposed for their page.</p>'
    : `<p><strong>Quotes for their page (${proposed.quotes.length})</strong>${current ? ' <span class="small">(shown before the ones on their page now)</span>' : ''}</p><ol class="quotes">${proposed.quotes.map((quote) => `<li>${escapeHtml(quoteText(quote))}</li>`).join('')}</ol>`;
  if (!current) {
    return `<table class="profile"><tbody>${rows.map(([field, , next]) => `<tr><th>${field}</th><td>${next === null || next === undefined ? '<span class="small">None</span>' : escapeHtml(next)}</td></tr>`).join('')}</tbody></table>${quotes}`;
  }
  const cell = (now, next) => {
    if (next === null || next === undefined) return `<td><span class="small">No change</span></td>`;
    const changed = String(next) !== String(now ?? '');
    return `<td class="${changed ? 'changed' : ''}">${escapeHtml(next)}${changed ? '' : ' <span class="small">(same)</span>'}</td>`;
  };
  return `<table class="profile"><thead><tr><th></th><th>On the site now</th><th>Proposed</th></tr></thead><tbody>${rows
    .map(([field, now, next]) => `<tr><th>${field}</th><td>${now === null || now === undefined ? '<span class="small">None</span>' : escapeHtml(now)}</td>${cell(now, next)}</tr>`)
    .join('')}</tbody></table>${quotes}`;
}

function clipCard(clip, counter) {
  const facts = [
    clip.topic ? `Topic: ${clip.topic.name}` : 'No topic',
    clock(clip.duration_ms),
    `version ${clip.review_version}`,
    clip.public_kind === 'solo' ? 'solo' : 'group',
  ];
  if (clip.portal_title) facts.push(`portal title: ${clip.portal_title}`);
  const labels = Object.entries(clip.labels).filter(([, value]) => value).map(([key, value]) => `${key.replace(/_/g, ' ')}: ${value}`);
  const camera = clip.on_camera
    ? `<p class="small">On camera: ${escapeHtml(clip.on_camera.map((person) => person.name).join(', '))}${clip.others.length ? `; also ${escapeHtml(clip.others.map((other) => other.label).join(', '))}` : ''}</p>`
    : '';
  const notes = clip.feedback.current.map((row) => {
    const range = row.in_ms !== null || row.out_ms !== null ? ` at ${clock(row.in_ms ?? 0)}${row.out_ms !== null ? ` to ${clock(row.out_ms)}` : ''}` : '';
    return `<p>${escapeHtml(row.note)} <span class="small">(${escapeHtml(day(row.saved_at))}${escapeHtml(range)}${row.other_shape ? ', left on another shape of this clip' : ''})</span></p>`;
  });
  const feedback = notes.length
    ? `<div class="feedback"><strong>Their feedback on this version</strong>${notes.join('')}</div>`
    : '<p class="small">No feedback on this version.</p>';
  const earlier = clip.feedback.earlier > 0 ? `<p class="small">${clip.feedback.earlier} note${clip.feedback.earlier === 1 ? '' : 's'} on an earlier version, not shown.</p>` : '';
  return `<article class="clip" id="${escapeHtml(clip.item_id)}">
<div class="player">
<video preload="none" playsinline poster="${escapeHtml(clip.preview.thumbnail)}" data-stream="${escapeHtml(clip.preview.stream)}"></video>
<button type="button" class="play">Play preview</button>
<p class="small player-note">Preview works until ${escapeHtml(when(clip.preview.expires_at))}.</p>
</div>
<div>
<h4>${escapeHtml(clip.title)}<span class="tag">${clip.proposed ? 'Proposed' : 'Swap in'}</span>${clip.lead_quote_source ? '<span class="tag">Lead quote is from this clip</span>' : ''}</h4>
<p class="meta">${escapeHtml(facts.join(' · '))}</p>
${labels.length ? `<p class="small">Portal labels: ${escapeHtml(labels.join('; '))}</p>` : ''}
${camera}
${listBox('Worth knowing', clip.warnings.map((warning) => warning.text))}
<details class="transcript"><summary>Transcript</summary><p>${escapeHtml(clip.transcript)}</p></details>
${feedback}${earlier}
${decideBox(clip.item_id, 'clip', `Decision on "${clip.title}"`, counter)}
</div>
</article>`;
}

function personSection(person, counter, images) {
  const proposed = person.clips.filter((clip) => clip.proposed);
  const swaps = person.clips.filter((clip) => !clip.proposed);
  const where = person.new_to_site ? 'New profile' : `Their 2025 profile${person.leader_slug ? ` (/leaders/${person.leader_slug})` : ''}`;
  const image = person.headshot ? own(images, person.participant_id) : undefined;
  const headshot = person.headshot
    ? `<h3>Headshot</h3><div class="headshot">${isObject(image) ? `<img alt="Headshot of ${escapeHtml(person.leader_name)}" src="data:${escapeHtml(image.mime)};base64,${escapeHtml(image.base64)}">` : '<p class="small">The image is not embedded.</p>'}<div><p class="small">${person.headshot.use_retouched ? 'Retouched version' : 'Original version'}${person.new_to_site ? '. Someone new to the site needs an approved headshot.' : ''}</p>${listBox('Worth knowing', person.headshot.warnings.map((warning) => warning.text))}${decideBox(person.headshot.item_id, 'headshot', `Decision on the headshot of ${person.leader_name}`, counter.next())}</div></div>`
    : `<h3>Headshot</h3><p class="small">${escapeHtml(person.headshot_note ?? 'None chosen. Their current picture on the site stays.')}</p>`;
  return `<section class="person" id="${escapeHtml(person.item_id)}">
<h2>${escapeHtml(person.leader_name)}</h2><span class="badge">${escapeHtml(where)}</span>
${person.portal_name !== person.leader_name ? `<dl class="facts"><dt>Name in the portal</dt><dd>${escapeHtml(person.portal_name)}</dd></dl>` : ''}
${listBox('Worth knowing', person.warnings.map((warning) => warning.text))}
<h3>Profile</h3>
${profileTable(person)}
${decideBox(person.item_id, 'person', `Decision on ${person.leader_name}'s profile`, counter.next())}
${headshot}
<h3>Proposed clips (${proposed.length})</h3>
${proposed.map((clip) => clipCard(clip, counter.next())).join('\n')}
${swaps.length ? `<h3>Other clips you can swap in (${swaps.length})</h3>\n${swaps.map((clip) => clipCard(clip, counter.next())).join('\n')}` : ''}
</section>`;
}

// The page. `images` holds each embedded headshot, keyed by participant id, as { mime, base64 }:
// the chosen file, or a smaller copy of it for the page. Its hash in the packet is always the
// chosen file's. `hlsScript` is the text of the installed hls.js build, copied in as it is.
export function renderPacketHtml(packet, { images = {}, hlsScript } = {}) {
  if (!isObject(packet) || packet.kind !== PACKET_KIND || !isPacketId(packet.packet_id)) throw refuse('renderPacketHtml: not a packet');
  if (typeof hlsScript !== 'string' || hlsScript.length === 0) throw refuse('renderPacketHtml: the player script is missing');
  if (/<\/script/i.test(hlsScript) || /<!--/.test(hlsScript)) throw refuse('renderPacketHtml: the player script could end its own element');
  for (const [id, image] of Object.entries(images)) {
    const usable = isObject(image) && IMAGE_TYPES.has(image.mime) && typeof image.base64 === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(image.base64);
    if (!usable) throw refuse(`renderPacketHtml: the image for ${isUuid(id) ? id : 'one person'} is not a JPEG or PNG in base64`);
  }
  const sha = packetSha256(packet);
  let count = 0;
  const counter = { next: () => { count += 1; return count; } };
  const pageData = {
    packet_id: packet.packet_id,
    packet_sha256: sha,
    choices_kind: CHOICES_KIND,
    choices_schema_version: CHOICES_SCHEMA_VERSION,
    notes_max: NOTES_MAX,
    items: packet.items.map((item) => ({
      item_id: item.item_id,
      item_kind: item.item_kind,
      participant_id: item.participant_id,
    })),
  };
  const nav = packet.people
    .map((person) => `<li><a href="#${escapeHtml(person.item_id)}">${escapeHtml(person.leader_name)}</a><span class="status" data-person-status="${escapeHtml(person.participant_id)}"></span></li>`)
    .join('');
  const notes = packet.notes.map((note) => note.text);
  const waiting = packet.waiting.length
    ? `<section class="person" id="waiting"><h2>Not in this packet</h2><table class="waiting"><tbody>${packet.waiting
      .map((person) => `<tr><td>${escapeHtml(person.name)}</td><td>${escapeHtml(person.status)}${person.reasons.length ? ` ${escapeHtml(person.reasons.map((reason) => reason.text).join(' '))}` : ''}</td></tr>`)
      .join('')}</tbody></table></section>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(PACKET_CSP)}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review packet ${escapeHtml(packet.packet_id)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>Cincy Voices 2026: review packet</h1>
<p class="meta">${escapeHtml(packet.packet_id)} · batch ${escapeHtml(packet.batch_id)} · built ${escapeHtml(when(packet.created_at))} · previews work until ${escapeHtml(when(packet.previews_expire_at))}</p>
<p>Nothing on this page is public, and nothing is published from it. You cleared all of this content for release on Dec 5, 2026, so neither a signed release nor anyone else's approval is needed. What is listed under <strong>Worth knowing</strong> is for your information and holds nothing back. For each person, read the profile and watch the proposed clips, then approve, hold, or mark a clip confidential to a client. Approving a clip says nothing in it is confidential to a client. Clips you can swap in are listed under each person's proposed ones. Your choices are kept in this browser as you go. When you are done, use <strong>Download choices</strong> at the bottom and tell Claude, or copy the text there into the chat.</p>
${listBox('About this batch', notes)}
<nav aria-label="People in this packet"><ul class="index">${nav}</ul></nav>
</header>
<main>
${packet.people.map((person) => personSection(person, counter, images)).join('\n')}
${waiting}
</main>
<footer class="export">
<p><strong id="decided-count"></strong> · <button type="button" id="download">Download choices</button> <button type="button" id="copy">Copy choices</button> <span class="small">Packet hash ${escapeHtml(sha.slice(0, 12))}</span></p>
<details class="export-text"><summary>Show the choices as text</summary><textarea id="export-text" readonly aria-label="Your choices as text"></textarea></details>
</footer>
<script type="application/json" id="packet-data">${jsonForScript(pageData)}</script>
<script id="hls-lib">${hlsScript}</script>
<script>${PAGE_SCRIPT}</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------------------------
// Reading the choices
// ---------------------------------------------------------------------------------------------

// A choices file, from the page's export or written by hand from what the owner said in chat:
//
//   { "kind": "cv-public-2026-packet-choices", "schema_version": 1,
//     "packet_id": "...", "packet_sha256": "<64 hex>", "exported_at": "...",
//     "choices": { "<item id>": { "decision": "approve" | "hold" | "confidential" | null,
//                                 "decided_at": "<timestamp>" | null, "notes": "..." } } }
//
// Never throws. Errors name the item and the field, never the notes.
export function parseChoices(value, packet) {
  const errors = [];
  if (!isObject(value)) return { ok: false, errors: ['choices file: not an object'] };
  const fields = ['kind', 'schema_version', 'packet_id', 'packet_sha256', 'exported_at', 'choices'];
  for (const key of Object.keys(value)) if (!fields.includes(key)) errors.push(`choices file: unknown field ${/^[a-z_]{1,40}$/.test(key) ? key : '(unusual key)'}`);
  for (const key of fields) if (!Object.hasOwn(value, key)) errors.push(`choices file: ${key} is missing`);
  if (value.kind !== CHOICES_KIND) errors.push(`choices file: kind must be ${CHOICES_KIND}`);
  if (value.schema_version !== CHOICES_SCHEMA_VERSION) errors.push(`choices file: schema_version must be ${CHOICES_SCHEMA_VERSION}`);
  if (!isPacketId(value.packet_id)) errors.push('choices file: packet_id is not a packet id');
  if (typeof value.packet_sha256 !== 'string' || !HEX64.test(value.packet_sha256)) errors.push('choices file: packet_sha256 is not a 64-character hex hash');
  if (!isTimestamp(value.exported_at)) errors.push('choices file: exported_at is not a timestamp with a zone');
  if (!isObject(value.choices)) {
    errors.push('choices file: choices is not an object');
    return { ok: false, errors };
  }
  const known = new Map((isObject(packet) && Array.isArray(packet.items) ? packet.items : []).map((item) => [item.item_id, item]));
  let index = 0;
  for (const [id, choice] of Object.entries(value.choices)) {
    index += 1;
    const split = splitItemId(id);
    const item = known.get(id);
    const where = item ? id : `choice ${index}`;
    if (!split || !item) {
      errors.push(`${where}: not an item in this packet`);
      continue;
    }
    if (!isObject(choice)) {
      errors.push(`${where}: not an object`);
      continue;
    }
    const allowedFields = ['decision', 'decided_at', 'notes'];
    for (const key of Object.keys(choice)) if (!allowedFields.includes(key)) errors.push(`${where}: unknown field ${/^[a-z_]{1,40}$/.test(key) ? key : '(unusual key)'}`);
    for (const key of allowedFields) if (!Object.hasOwn(choice, key)) errors.push(`${where}: ${key} is missing`);
    if (!(choice.decision === null || ALLOWED_DECISIONS[split.kind].includes(choice.decision))) {
      errors.push(`${where}: decision must be ${ALLOWED_DECISIONS[split.kind].join(', ')} or null`);
    }
    if (choice.decision === null ? choice.decided_at !== null : !isTimestamp(choice.decided_at)) {
      errors.push(`${where}: decided_at must be a timestamp with a zone when there is a decision, and null when there is none`);
    }
    if (typeof choice.notes !== 'string' || choice.notes.length > NOTES_MAX) errors.push(`${where}: notes must be text of at most ${NOTES_MAX} characters`);
  }
  return { ok: errors.length === 0, errors };
}

// What differs between the item as the packet showed it and as it stands now, in words.
function changesBetween(kind, was, now) {
  const fields = {
    clip: [['title', 'the title'], ['topic_id', 'the topic'], ['review_version', 'the version'], ['transcript_sha256', 'the transcript'], ['kind', 'solo or group'], ['duration_ms', 'the length']],
    person: [
      ['name', 'the name'], ['role', 'the role'], ['company', 'the company'], ['lead_quote', 'the lead quote'], ['bio', 'the bio'],
      ['linkedin_url', 'the LinkedIn address'], ['quotes', 'the quotes'], ['publish_under', 'the profile they publish under'],
      ['new_to_site', 'whether they are new to the site'],
    ],
    headshot: [['deliverable_id', 'the chosen file'], ['use_retouched', 'original or retouched'], ['file', 'the stored file'], ['image_sha256', 'the image itself']],
  }[kind];
  const changed = fields.filter(([key]) => stableJson(was?.[key] ?? null) !== stableJson(now?.[key] ?? null)).map(([, words]) => words);
  return changed.length > 0 ? `Changed since the packet: ${changed.join(', ')}.` : 'Changed since the packet.';
}

function factsOf(packet, itemId) {
  for (const person of packet.people) {
    if (person.item_id === itemId) {
      const p = person.profile.proposed;
      return {
        kind: 'person',
        label: `${person.leader_name}'s profile`,
        person,
        facts: {
          participant_id: person.participant_id,
          publish_under: person.publish_under,
          new_to_site: person.new_to_site,
          name: p.name,
          role: p.role,
          company: p.company,
          lead_quote: p.lead_quote === null ? null : { format_id: p.lead_quote.format_id, text: p.lead_quote.text },
          bio: p.bio,
          linkedin_url: p.linkedin_url,
          quotes: p.quotes.map((quote) => ({ format_id: quote.format_id, text: quote.text })),
        },
      };
    }
    if (person.headshot && person.headshot.item_id === itemId) {
      const h = person.headshot;
      return {
        kind: 'headshot',
        label: `${person.leader_name}'s headshot`,
        person,
        facts: { participant_id: h.participant_id, deliverable_id: h.deliverable_id, use_retouched: h.use_retouched, file: h.file, image_sha256: h.image.sha256 },
      };
    }
    const clip = person.clips.find((candidate) => candidate.item_id === itemId);
    if (clip) {
      return {
        kind: 'clip',
        label: `${person.leader_name}: "${clip.title}"`,
        person,
        clip,
        facts: {
          title: clip.title,
          topic_id: clip.topic?.id ?? null,
          review_version: clip.review_version,
          transcript_sha256: clip.seen.transcript_sha256,
          kind: clip.kind,
          duration_ms: clip.duration_ms,
        },
      };
    }
  }
  return null;
}

// Turns checked choices into the decisions file evaluate() reads. Refuses choices made on another
// build of the packet, and a decision dated in the future. Marks stale any decided item whose
// content hash differs now, or that can no longer be described.
//
//   packet       the saved packet the choices were made on
//   choices      a choices file that passed parseChoices
//   current      currentContent() for the data as it stands now
//   approvedBy   who decided, as recorded in the ledger
//   now          the current time, as a Date or a timestamp
//
// Returns { decisions, report }. decisions passes validateDecisions.
export function decisionsFromChoices({ packet, choices, current, approvedBy, now } = {}) {
  if (!isObject(packet) || packet.kind !== PACKET_KIND) throw refuse('decisionsFromChoices: not a packet');
  const parsed = parseChoices(choices, packet);
  if (!parsed.ok) throw refuse(`decisionsFromChoices: the choices file did not pass its check:\n  ${parsed.errors.join('\n  ')}`, { errors: parsed.errors });
  if (choices.packet_id !== packet.packet_id) throw refuse('decisionsFromChoices: these choices are for a different packet');
  if (choices.packet_sha256 !== packetSha256(packet)) throw refuse('decisionsFromChoices: these choices were made on a different build of this packet');
  if (!(current instanceof Map)) throw refuse('decisionsFromChoices: current must be the result of currentContent()');
  if (typeof approvedBy !== 'string' || approvedBy.trim() === '' || approvedBy !== approvedBy.trim()) throw refuse('decisionsFromChoices: approvedBy must be a name');
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw refuse('decisionsFromChoices: now must be a Date or a timestamp');

  const decisions = { schema_version: DECISIONS_SCHEMA_VERSION, packet_id: packet.packet_id, approved_by: approvedBy, people: {}, clips: {}, headshots: {} };
  const report = { decided: [], stale: [], notes_only: [], undecided: [], warnings: [] };
  const byItem = new Map(packet.items.map((item) => [item.item_id, item]));
  const decisionOf = (id) => own(choices.choices, id)?.decision ?? null;

  for (const item of packet.items) {
    const choice = own(choices.choices, item.item_id);
    const described = factsOf(packet, item.item_id);
    if (!choice || choice.decision === null) {
      report.undecided.push({ item_id: item.item_id, label: described.label });
      if (choice && choice.notes.trim() !== '') report.notes_only.push({ item_id: item.item_id, label: described.label, notes: choice.notes.trim() });
      continue;
    }
    if (Date.parse(choice.decided_at) > nowMs + CLOCK_SKEW_ALLOWED_MS) throw refuse(`decisionsFromChoices: the decision on ${described.label} is dated in the future`);
    const nowContent = current.get(item.item_id);
    let staleWhy = null;
    if (!nowContent) staleWhy = 'It is no longer in the proposals.';
    else if (nowContent.problem) staleWhy = `It cannot be checked now: ${nowContent.problem}.`;
    else if (nowContent.content_sha256 !== item.content_sha256) staleWhy = changesBetween(described.kind, described.facts, nowContent.facts);

    const seen = described.kind === 'clip' ? described.clip.seen : described.kind === 'headshot' ? described.person.headshot.seen : described.person.seen;
    const entry = { decision: choice.decision, decided_at: choice.decided_at, seen: { ...seen } };
    if (choice.notes.trim() !== '') entry.notes = choice.notes.trim();
    if (staleWhy) {
      entry.stale = true;
      report.stale.push({ item_id: item.item_id, label: described.label, why: staleWhy });
    }
    const key = splitItemId(item.item_id).key;
    const bucket = { person: 'people', clip: 'clips', headshot: 'headshots' }[described.kind];
    decisions[bucket][key] = entry;
    report.decided.push({ item_id: item.item_id, kind: described.kind, label: described.label, decision: choice.decision, stale: Boolean(staleWhy), notes: entry.notes ?? '' });
  }

  // Combinations worth saying out loud. None of them blocks anything here; evaluate() decides.
  for (const person of packet.people) {
    const personDecision = decisionOf(person.item_id);
    const approvedClips = person.clips.filter((clip) => decisionOf(clip.item_id) === 'approve');
    if (personDecision === 'approve') {
      if (approvedClips.length === 0) report.warnings.push(`${person.leader_name}: the profile is approved and no clip is.`);
      if (approvedClips.length > PROPOSED_MAX) report.warnings.push(`${person.leader_name}: ${approvedClips.length} clips are approved, more than the ${PROPOSED_MAX} proposed at most.`);
      const quote = person.profile.proposed.lead_quote;
      if (quote && decisionOf(itemIdOf.clip(quote.format_id)) !== 'approve') report.warnings.push(`${person.leader_name}: the lead quote comes from a clip that is not approved.`);
      const secret = person.profile.proposed.quotes.filter((entry) => decisionOf(itemIdOf.clip(entry.format_id)) === 'confidential').length;
      if (secret > 0) report.warnings.push(`${person.leader_name}: ${secret === 1 ? 'a quote comes' : `${secret} quotes come`} from a clip marked confidential.`);
      if (person.new_to_site && person.headshot && decisionOf(person.headshot.item_id) !== 'approve') report.warnings.push(`${person.leader_name}: someone new to the site needs an approved headshot, and theirs is not approved.`);
    } else if (approvedClips.length > 0) {
      report.warnings.push(`${person.leader_name}: ${approvedClips.length === 1 ? 'a clip is' : `${approvedClips.length} clips are`} approved, and the profile is not. Nothing of theirs publishes until it is.`);
    }
  }
  for (const id of Object.keys(choices.choices)) if (!byItem.has(id)) throw refuse('decisionsFromChoices: a choice names an item that is not in this packet');

  const checked = validateDecisions(decisions);
  if (!checked.ok) throw refuse(`decisionsFromChoices: the decisions file did not pass its own check:\n  ${checked.errors.join('\n  ')}`);
  return { decisions, report };
}

// The decisions, read back in plain sentences, one person at a time.
export function describeDecisions(packet, report) {
  const lines = [];
  const decided = new Map(report.decided.map((row) => [row.item_id, row]));
  const word = { approve: 'approved', hold: 'held', confidential: 'marked confidential' };
  for (const person of packet.people) {
    const profile = decided.get(person.item_id);
    lines.push(`${person.leader_name}: profile ${profile ? word[profile.decision] : 'not decided'}${profile?.stale ? ' (stale)' : ''}.`);
    if (person.headshot) {
      const shot = decided.get(person.headshot.item_id);
      lines.push(`  Headshot ${shot ? word[shot.decision] : 'not decided'}${shot?.stale ? ' (stale)' : ''}.`);
    }
    const groups = { approve: [], hold: [], confidential: [], none: [] };
    for (const clip of person.clips) {
      const row = decided.get(clip.item_id);
      groups[row ? row.decision : 'none'].push(`"${clip.title}"${row?.stale ? ' (stale)' : ''}`);
    }
    if (groups.approve.length) lines.push(`  Clips approved: ${groups.approve.join(', ')}.`);
    if (groups.hold.length) lines.push(`  Held: ${groups.hold.join(', ')}.`);
    if (groups.confidential.length) lines.push(`  Confidential: ${groups.confidential.join(', ')}.`);
    if (groups.none.length) lines.push(`  Not decided: ${groups.none.join(', ')}.`);
    for (const row of report.decided) {
      if (row.notes && (row.item_id === person.item_id || person.clips.some((clip) => clip.item_id === row.item_id) || person.headshot?.item_id === row.item_id)) {
        lines.push(`  Note on ${row.label}: ${row.notes}`);
      }
    }
  }
  for (const row of report.notes_only) lines.push(`Note with no decision, on ${row.label}: ${row.notes || '(feedback ticked as read)'}`);
  for (const row of report.stale) lines.push(`Stale, needs a new look: ${row.label}. ${row.why}`);
  for (const warning of report.warnings) lines.push(`Check: ${warning}`);
  return lines;
}
