// The facts a database cannot supply, kept in one hand-maintained JSON file, and the check that
// the file is well formed before anything uses it.
//
//   {
//     "schema_version": 1,
//     "people": {
//       "<participant id>": {
//         "match":     { "public_leader_id": "<uuid, or null for someone new in 2026>", "confirmed_at": "..." },
//         "profile":   { "role": "...", "company": "<text, or null for none>", "confirmed_at": "..." },
//         "delivery":  { "notice_at": "...", "gmail_message_id": "...", "confirmed_at": "..." },
//         "exception": { "reference": "...", "recorded_at": "..." },
//         "headshot":  { "deliverable_id": "<uuid>", "use_retouched": true },
//         "restage":   { "reference": "...", "recorded_at": "..." },
//         "review":    { "owner": {...}, "second": {...}, "sent": {...}, "reply": {...}, "waived": {...} }
//       }
//     },
//     "group_rosters": {
//       "<clip family>": { "participants": ["<participant id>"], "others": [{ "label": "...", "cleared": true }], "confirmed_at": "..." }
//     },
//     "on_camera_overrides": { "<format id>": { "participants": ["<participant id>"], "confirmed_at": "..." } },
//     "confidential_clips": ["<format id>"],
//     "confirmations": [{ "at": "...", "words": "...", "about": "..." }]
//   }
//
// A company of null says the owner confirmed that the person has none.
//
// `confirmations` keeps the owner's words: `at` is when they said them, `words` is what they said,
// word for word, and `about` is what they were answering. It is the one optional key at the top.
// When it is there, every confirmed_at in the file must be the `at` of one of its entries, written
// the same way, so each confirmation carries the owner's words and the date. A file without it is still read;
// confirmationsWithoutWords lists what it leaves unsupported, and inputs-check prints that.
//
// `restage` is the owner's word that what was taken down at someone's request may be staged
// again: the clip or headshot taken down, or everything of theirs after a person's takedown. It
// covers their requests made before recorded_at, never a later one. `reference` says where the
// owner's words are kept.
//
// `review` is the review before someone's first go-live (decision 40). Each part is written once
// it has happened, and the review may have any of them:
//   "owner":  { "confirmed_at": "..." }   the owner cleared their page on the staged site
//   "second": { "by": "...", "cleared_at": "...", "reference": "..." }   the second reviewer cleared it;
//             `reference` says where their words are kept
//   "sent":   { "at": "...", "gmail_message_id": "..." }   the email that asked the leader to look
//   "reply":  { "at": "...", "reference": "...", "asks_for_changes": false }   their answer, and whether it
//             asks for a change; a reply needs the email it answers, and comes after it
//   "waived": { "confirmed_at": "..." }   the owner's word that the rest of the review is not needed
// The owner's two times are confirmations like the others. The go-live rules (go-live-plan.mjs)
// read the review; nothing here decides whether it is finished.
//
// A person may have any of the seven sections, or none, but a section that is there must be
// complete. Unknown keys at any level are errors, so a misspelled name is caught instead of
// being ignored. Timestamps carry a zone, for example 2026-12-04T15:30:00-05:00.
//
// validateInputs reports every problem it finds, each starting with the path to the problem, for
// example "people.<id>.delivery.notice_at: not a timestamp with a zone". An error says where and
// why. It does not repeat values from the file (roles, companies, labels), only keys, which are
// needed to find the spot.
//
// Pure functions: no files, network, environment or clock.

export const INPUTS_SCHEMA_VERSION = 1;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Year, month, day, hour, minute, second, an optional fraction, then Z or an offset (hours, minutes).
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-](\d{2}):(\d{2}))$/;
const KEY_MAX_LENGTH = 200;

export const isUuid = value => typeof value === 'string' && UUID.test(value);

// A real moment, not only the right shape. The fields are checked one by one because Date.parse
// rolls some impossible dates over (31 February becomes March) instead of refusing them.
export function isTimestamp(value) {
  const match = typeof value === 'string' ? TIMESTAMP.exec(value) : null;
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const zoneHour = Number(match[7] ?? 0);
  const zoneMinute = Number(match[8] ?? 0);
  const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth &&
    hour <= 23 && minute <= 59 && second <= 59 &&
    zoneHour <= 23 && zoneMinute <= 59
  );
}

export const emptyInputs = () => ({
  schema_version: INPUTS_SCHEMA_VERSION,
  people: {},
  group_rosters: {},
  on_camera_overrides: {},
  confidential_clips: [],
});

// ---------------------------------------------------------------------------
// The checks. Each one looks at a value and its path, and adds to `errors` whatever is wrong.

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const child = (path, key) => (path === '' ? key : `${path}.${key}`);

// What is wrong with text that must not be empty and must have no space at either end.
function textProblem(value) {
  if (typeof value !== 'string') return 'not text';
  if (value.trim() === '') return 'empty';
  if (value !== value.trim()) return 'has leading or trailing whitespace';
  return null;
}

// Builds a check from a function that returns the problem with a value, or null when it is fine.
const scalar = problemOf => (value, path, errors) => {
  const problem = problemOf(value);
  if (problem) errors.push(`${path}: ${problem}`);
};

const timestamp = scalar(value => (isTimestamp(value) ? null : 'not a timestamp with a zone'));
const uuid = scalar(value => (isUuid(value) ? null : 'not a uuid'));
const uuidOrNull = scalar(value => (value === null || isUuid(value) ? null : 'not a uuid or null'));
const trimmedText = scalar(textProblem);
const trimmedTextOrNull = scalar(value => {
  if (value === null) return null;
  return typeof value === 'string' ? textProblem(value) : 'not text or null';
});
const flag = scalar(value => (typeof value === 'boolean' ? null : 'not true or false'));

// `value` must be an object with exactly the fields in `fields` (name -> check), and may also have
// those in `optional`. Returns false when it is not an object at all.
function checkFields(value, fields, path, errors, optional = {}) {
  if (!isObject(value)) {
    errors.push(`${path}: not an object`);
    return false;
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key) && !Object.hasOwn(optional, key)) errors.push(`${child(path, key)}: unknown key`);
  }
  for (const [name, check] of Object.entries(fields)) {
    if (Object.hasOwn(value, name)) check(value[name], child(path, name), errors);
    else errors.push(`${child(path, name)}: missing`);
  }
  for (const [name, check] of Object.entries(optional)) {
    if (Object.hasOwn(value, name)) check(value[name], child(path, name), errors);
  }
  return true;
}

// A list whose entries each pass `problemOf` and are all different. Returns the list when it is
// one, so a caller can add a rule about its length.
function checkUniqueList(value, path, errors, problemOf) {
  if (!Array.isArray(value)) {
    errors.push(`${path}: not a list`);
    return null;
  }
  const firstSeenAt = new Map();
  value.forEach((item, index) => {
    const problem = problemOf(item);
    if (problem) errors.push(`${path}[${index}]: ${problem}`);
    else if (firstSeenAt.has(item)) errors.push(`${path}[${index}]: duplicate of [${firstSeenAt.get(item)}]`);
    else firstSeenAt.set(item, index);
  });
  return value;
}

const uuidProblem = item => (isUuid(item) ? null : 'not a uuid');

function uuidList(value, path, errors) {
  checkUniqueList(value, path, errors, uuidProblem);
}

function nonEmptyUuidList(value, path, errors) {
  const list = checkUniqueList(value, path, errors, uuidProblem);
  if (list && list.length === 0) errors.push(`${path}: must not be empty`);
}

const OTHER_FIELDS = { label: trimmedText, cleared: flag };

function otherPeople(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${path}: not a list`);
    return;
  }
  value.forEach((item, index) => checkFields(item, OTHER_FIELDS, `${path}[${index}]`, errors));
}

// A roster with no participants and no others says nothing about who is in the clip.
function rosterNamesSomeone(roster, path, errors) {
  if (Array.isArray(roster.participants) && Array.isArray(roster.others) && roster.participants.length === 0 && roster.others.length === 0) {
    errors.push(`${path}: participants and others are both empty`);
  }
}

function checkKey(key, path, errors) {
  if (key === '') errors.push(`${path}: key is empty`);
  else if (key.length > KEY_MAX_LENGTH) errors.push(`${path}: key is longer than ${KEY_MAX_LENGTH} characters`);
  else if (key !== key.trim()) errors.push(`${path}: key has leading or trailing whitespace (${JSON.stringify(key)})`);
}

// An object keyed by name (a clip family, a format id) whose values each have exactly `fields`.
function checkNamed(value, fields, path, errors, extraRule) {
  if (!isObject(value)) {
    errors.push(`${path}: not an object`);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = child(path, key);
    checkKey(key, entryPath, errors);
    if (checkFields(entry, fields, entryPath, errors) && extraRule) extraRule(entry, entryPath, errors);
  }
}

const PERSON_SECTIONS = {
  match: { public_leader_id: uuidOrNull, confirmed_at: timestamp },
  profile: { role: trimmedText, company: trimmedTextOrNull, confirmed_at: timestamp },
  delivery: { notice_at: timestamp, gmail_message_id: trimmedText, confirmed_at: timestamp },
  exception: { reference: trimmedText, recorded_at: timestamp },
  headshot: { deliverable_id: uuid, use_retouched: flag },
  restage: { reference: trimmedText, recorded_at: timestamp },
};

// The parts of a review, each complete when it is there (decision 40).
const REVIEW_PART_FIELDS = {
  owner: { confirmed_at: timestamp },
  second: { by: trimmedText, cleared_at: timestamp, reference: trimmedText },
  sent: { at: timestamp, gmail_message_id: trimmedText },
  reply: { at: timestamp, reference: trimmedText, asks_for_changes: flag },
  waived: { confirmed_at: timestamp },
};
const REVIEW_PARTS = Object.fromEntries(Object.entries(REVIEW_PART_FIELDS)
  .map(([part, fields]) => [part, (value, path, errors) => checkFields(value, fields, path, errors)]));

function checkReview(review, path, errors) {
  if (!checkFields(review, {}, path, errors, REVIEW_PARTS)) return;
  const { sent, reply } = review;
  if (!isObject(reply)) return;
  if (!Object.hasOwn(review, 'sent')) errors.push(`${child(path, 'reply')}: a reply needs the email it answers (review.sent)`);
  else if (isObject(sent) && isTimestamp(reply.at) && isTimestamp(sent.at) && Date.parse(reply.at) < Date.parse(sent.at)) {
    errors.push(`${child(child(path, 'reply'), 'at')}: before the email it answers (review.sent.at)`);
  }
}

function checkPeople(people, path, errors) {
  if (!isObject(people)) {
    errors.push(`${path}: not an object`);
    return;
  }
  for (const [id, person] of Object.entries(people)) {
    const personPath = child(path, id);
    if (!isUuid(id)) errors.push(`${personPath}: participant id is not a uuid`);
    if (!isObject(person)) {
      errors.push(`${personPath}: not an object`);
      continue;
    }
    for (const [section, body] of Object.entries(person)) {
      const sectionPath = child(personPath, section);
      if (Object.hasOwn(PERSON_SECTIONS, section)) checkFields(body, PERSON_SECTIONS[section], sectionPath, errors);
      else if (section === 'review') checkReview(body, sectionPath, errors);
      else errors.push(`${sectionPath}: unknown section`);
    }
  }
}

const ROSTER_FIELDS = { participants: uuidList, others: otherPeople, confirmed_at: timestamp };
const OVERRIDE_FIELDS = { participants: nonEmptyUuidList, confirmed_at: timestamp };

const TOP_LEVEL = {
  schema_version: scalar(value => (value === INPUTS_SCHEMA_VERSION ? null : `must be ${INPUTS_SCHEMA_VERSION}`)),
  people: checkPeople,
  group_rosters: (value, path, errors) => checkNamed(value, ROSTER_FIELDS, path, errors, rosterNamesSomeone),
  on_camera_overrides: (value, path, errors) => checkNamed(value, OVERRIDE_FIELDS, path, errors),
  confidential_clips: (value, path, errors) => checkUniqueList(value, path, errors, textProblem),
};

const CONFIRMATION_FIELDS = { at: timestamp, words: trimmedText, about: trimmedText };

// The owner's words: a list of entries, no two at the same time as written.
function checkConfirmations(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${path}: not a list`);
    return;
  }
  const firstAt = new Map();
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!checkFields(entry, CONFIRMATION_FIELDS, entryPath, errors) || !isTimestamp(entry.at)) return;
    if (firstAt.has(entry.at)) errors.push(`${entryPath}.at: the same time as [${firstAt.get(entry.at)}]`);
    else firstAt.set(entry.at, index);
  });
}

const OPTIONAL_TOP_LEVEL = { confirmations: checkConfirmations };

// Every confirmed_at in the file, as { path, participant_id, at }, in file order. participant_id
// is null for a roster or an override. Reads only what has the expected shape, so any value is safe.
function confirmedAtFields(value) {
  const found = [];
  const add = (path, participantId, holder) => {
    if (isObject(holder) && Object.hasOwn(holder, 'confirmed_at')) found.push({ path: `${path}.confirmed_at`, participant_id: participantId, at: holder.confirmed_at });
  };
  if (isObject(value) && isObject(value.people)) {
    for (const [id, person] of Object.entries(value.people)) {
      if (!isObject(person)) continue;
      for (const section of ['match', 'profile', 'delivery']) add(child(child('people', id), section), id, person[section]);
      if (isObject(person.review)) {
        for (const part of ['owner', 'waived']) add(child(child(child('people', id), 'review'), part), id, person.review[part]);
      }
    }
  }
  for (const key of ['group_rosters', 'on_camera_overrides']) {
    if (!isObject(value) || !isObject(value[key])) continue;
    for (const [name, entry] of Object.entries(value[key])) add(child(key, name), null, entry);
  }
  return found;
}

// The times the confirmations list carries, as written, or null when the file has no list.
function confirmationTimes(value) {
  if (!isObject(value) || !Array.isArray(value.confirmations)) return null;
  return new Set(value.confirmations.filter(entry => isObject(entry) && isTimestamp(entry.at)).map(entry => entry.at));
}

// Never throws. `errors` is empty exactly when `ok` is true.
export function validateInputs(value) {
  const errors = [];
  if (isObject(value)) {
    checkFields(value, TOP_LEVEL, '', errors, OPTIONAL_TOP_LEVEL);
    const times = confirmationTimes(value);
    if (times !== null) {
      for (const field of confirmedAtFields(value)) {
        if (isTimestamp(field.at) && !times.has(field.at)) errors.push(`${field.path}: no entry in confirmations at this time`);
      }
    }
  } else errors.push('(top level): not an object');
  return { ok: errors.length === 0, errors };
}

// The confirmations in a file that passed validateInputs that carry none of the owner's words:
// every one of them when the file has no confirmations list. Each is { path, participant_id, at }.
export function confirmationsWithoutWords(inputs) {
  const times = confirmationTimes(inputs);
  return confirmedAtFields(inputs).filter(field => times === null || !times.has(field.at));
}

function invalidInputs(errors) {
  const count = `${errors.length} problem${errors.length === 1 ? '' : 's'}`;
  const error = new Error(`The inputs file has ${count}:\n${errors.join('\n')}`);
  error.code = 'CV_INPUTS_INVALID';
  error.errors = errors;
  return error;
}

// Parses the text of an inputs file and returns the inputs, or throws with every problem listed.
export function parseInputs(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalidInputs([`(top level): not valid JSON (${error.message})`]);
  }
  const result = validateInputs(value);
  if (!result.ok) throw invalidInputs(result.errors);
  return value;
}

// The delivery notice time of each person who has one, sorted by participant id. The time is
// returned exactly as written in the file. With `participants`, only those ids are returned.
// Expects inputs that passed validateInputs.
export function noticeValues(inputs, { participants } = {}) {
  const wanted = participants == null ? null : new Set(participants);
  return Object.keys(inputs.people)
    .sort()
    .filter(id => Object.hasOwn(inputs.people[id], 'delivery') && (wanted === null || wanted.has(id)))
    .map(id => ({ participant_id: id, notice_at: inputs.people[id].delivery.notice_at }));
}
