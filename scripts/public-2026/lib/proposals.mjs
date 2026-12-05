// The clips proposed for each person in a batch, kept in one local JSON file that is never
// committed, and the check that the file is sound before a review packet is built from it. The
// owner then approves or rejects each proposal in the packet.
//
//   {
//     "schema_version": 1,
//     "batch_id": "<text>",
//     "people": {
//       "<participant id>": {
//         "clips": [ { "format_id": "<text>", "title": "<text>", "topic_id": "<uuid, or null>" } ],
//         "alternates": [ { "format_id": "<text>", "title": "<text>", "topic_id": "<uuid, or null>" } ],
//         "lead_quote": { "format_id": "<text>", "text": "<text>" } or null,
//         "bio": "<text>" or null
//       }
//     }
//   }
//
// What the check asks, beyond the shape (unknown keys are errors at every level):
//   - clips: between min(3, n) and 6 for each person, where n is how many clips that person has.
//     Each format id appears once in the whole file, belongs to that person, and has a transcript.
//   - alternates: optional. The person's other clips, each with a title and topic ready, so that
//     the owner can swap one in from the packet. The same checks as clips, and no count limit.
//     An alternate is not a source for the lead quote or the bio.
//   - title: 1 to 90 characters, nothing around it, no line break, no em or en dash.
//   - topic_id: null, or a topic that exists.
//   - lead_quote: null (nothing new is proposed: a returning leader keeps the one they have; the
//     packet refuses null for someone new to the site), or from one of that person's proposed
//     clips, 4 or more words, at most 280 characters,
//     and word for word in that clip's transcript. Only curly quotes, runs of spaces and the ends
//     are ignored when comparing. Case and punctuation must match, and the quote must start and end
//     on a whole word. An apostrophe inside a word (don't) does not end the word.
//   - bio: null, or 1 to 400 characters with no em or en dash. It may draw only on that person's
//     proposed transcripts and their role and company: every number, and every capitalized word
//     that is not the first word of a sentence, must appear there (the word "I" always may).
//
// validateProposals reports every problem it finds, each starting with the path to the problem, for
// example "people.<id>.clips[2].title: too long". An error says where and why. It never repeats a
// title, a quote, a bio or any transcript text. A path holds only the names of fields and the id of
// a person when that is a well-formed uuid. Any other key in the file, which could be a name, is
// shown by its position instead.
//
// proposalsSha256 gives a packet something to record, so that it is clear which proposals it was
// built from.
//
// Pure functions: no files, network, environment or clock.
import { createHash } from 'node:crypto';

export const PROPOSALS_SCHEMA_VERSION = 1;

const CLIPS_MIN = 3;
const CLIPS_MAX = 6;
const TITLE_MAX = 90;
const QUOTE_MIN_WORDS = 4;
const QUOTE_MAX = 280;
const BIO_MAX = 400;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DASH = /[\u{2013}\u{2014}]/u;
const LINE_BREAK = /[\n\r\u{85}\u{2028}\u{2029}]/u;
// A letter, a mark that sits on a letter, or a digit, in any script.
const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}]';
const WORD_CHAR_ONLY = new RegExp(`^${WORD_CHAR}$`, 'u');
// Titles that end in a full stop without ending a sentence ("Dr. Lee").
const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const child = (path, key) => (path === '' ? key : `${path}.${key}`);
const has = (value, key) => Object.hasOwn(value, key);
const isUuid = value => typeof value === 'string' && UUID.test(value);
// A lookup by a key that comes from data. Never reaches the prototype.
const own = (map, key) => (isObject(map) && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : undefined);
const hasText = value => typeof value === 'string' && value.trim() !== '';
// Characters as a person counts them: an emoji is one, not two.
const countChars = text => Array.from(text).length;
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
// How a key from the file is named in an error. A person is named by participant id only when that
// is a well-formed uuid, and by position otherwise. An unknown field is named only when it looks
// like an ordinary field name, so that a typo can be found.
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const personLabel = (id, index) => (isUuid(id) ? id : `(person ${index + 1})`);
const fieldLabel = key => (FIELD_NAME.test(key) ? key : '(unusual key)');

// ---------------------------------------------------------------------------------------------
// What the checks look things up in
// ---------------------------------------------------------------------------------------------

// A part of the context that is missing or the wrong kind is reported once and then treated as
// empty, so the rest of the file is still checked.
function readContext(context, errors) {
  if (!isObject(context)) {
    errors.push('(context): not an object');
    return { transcripts: {}, clipOwners: {}, profiles: {}, topics: new Set() };
  }
  const table = name => {
    if (isObject(context[name])) return context[name];
    errors.push(`(context).${name}: not an object`);
    return {};
  };
  const topics = Array.isArray(context.topics) ? context.topics : null;
  if (topics === null) errors.push('(context).topics: not a list');
  return {
    transcripts: table('transcripts'),
    clipOwners: table('clipOwners'),
    profiles: table('profiles'),
    topics: new Set(topics ?? []),
  };
}

// ---------------------------------------------------------------------------------------------
// The checks. Each one looks at a value and its path, and adds to `errors` whatever is wrong.
// ---------------------------------------------------------------------------------------------

// `value` must be an object with exactly the keys in `names`, plus any of `optional`. Returns
// false when it is not an object at all.
function checkKeys(value, names, path, errors, optional = []) {
  if (!isObject(value)) {
    errors.push(`${path === '' ? '(top level)' : path}: not an object`);
    return false;
  }
  for (const key of Object.keys(value)) {
    if (!names.includes(key) && !optional.includes(key)) errors.push(`${child(path, fieldLabel(key))}: unknown key`);
  }
  for (const name of names) {
    if (!has(value, name)) errors.push(`${child(path, name)}: missing`);
  }
  return true;
}

function titleProblem(value) {
  if (typeof value !== 'string') return 'not text';
  if (value.trim() === '') return 'empty';
  if (value !== value.trim()) return 'has leading or trailing whitespace';
  if (countChars(value) > TITLE_MAX) return 'too long';
  if (LINE_BREAK.test(value)) return 'has a line break';
  if (DASH.test(value)) return 'has an em or en dash';
  return null;
}

// Checks one entry of a person's clips. Returns its format id, or null when it has none to use.
function checkClip(clip, path, personId, state, errors) {
  if (!checkKeys(clip, ['format_id', 'title', 'topic_id'], path, errors)) return null;
  if (has(clip, 'title')) {
    const problem = titleProblem(clip.title);
    if (problem) errors.push(`${child(path, 'title')}: ${problem}`);
  }
  if (has(clip, 'topic_id') && clip.topic_id !== null && !state.context.topics.has(clip.topic_id)) {
    errors.push(`${child(path, 'topic_id')}: not null or a known topic`);
  }
  if (!has(clip, 'format_id')) return null;

  const where = child(path, 'format_id');
  const formatId = clip.format_id;
  if (!hasText(formatId)) {
    errors.push(`${where}: ${typeof formatId === 'string' ? 'empty' : 'not text'}`);
    return null;
  }
  if (state.seen.has(formatId)) errors.push(`${where}: already used at ${state.seen.get(formatId)}`);
  else state.seen.set(formatId, where);
  if (own(state.context.clipOwners, formatId) !== personId) errors.push(`${where}: not one of this person's clips`);
  if (!hasText(own(state.context.transcripts, formatId))) errors.push(`${where}: the clip has no transcript`);
  return formatId;
}

// Checks a person's list of clips. Returns the format ids that were proposed.
function checkClips(clips, path, personId, state, errors) {
  if (!Array.isArray(clips)) {
    errors.push(`${path}: not a list`);
    return [];
  }
  const available = Object.values(state.context.clipOwners).filter(owner => owner === personId).length;
  const least = Math.min(CLIPS_MIN, available);
  if (clips.length < least || clips.length > CLIPS_MAX) errors.push(`${path}: must have between ${least} and ${CLIPS_MAX} clips`);
  const proposed = [];
  clips.forEach((clip, index) => {
    const formatId = checkClip(clip, `${path}[${index}]`, personId, state, errors);
    if (formatId !== null) proposed.push(formatId);
  });
  return proposed;
}

// Checks a person's alternates: the same checks as a proposed clip, and any number of them.
function checkAlternates(alternates, path, personId, state, errors) {
  if (!Array.isArray(alternates)) {
    errors.push(`${path}: not a list`);
    return;
  }
  alternates.forEach((clip, index) => checkClip(clip, `${path}[${index}]`, personId, state, errors));
}

// ---- the lead quote -------------------------------------------------------------------------

// Curly quotes become straight ones, runs of whitespace become one space, and the ends are
// trimmed. This is the only change made to either side before a quote is looked for.
const comparable = text => text
  .replace(/[\u{2018}\u{2019}]/gu, "'")
  .replace(/[\u{201C}\u{201D}]/gu, '"')
  .replace(/\s+/g, ' ')
  .trim();

const escapeForPattern = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// True when `needle` is in `haystack` and starts and ends on a whole word. A match that begins
// or ends inside a word does not count, and an apostrophe between letters is part of the word, so
// "t know" does not count as the end of "don't know". When the needle itself begins or ends with
// something that is not part of a word, such as a quote mark, that side needs no check.
function appearsOnWordBoundaries(needle, haystack) {
  const chars = Array.from(needle);
  const notAfterWord = WORD_CHAR_ONLY.test(chars[0]) ? `(?<!${WORD_CHAR}'?)` : '';
  const notBeforeWord = WORD_CHAR_ONLY.test(chars[chars.length - 1]) ? `(?!'?${WORD_CHAR})` : '';
  return new RegExp(`${notAfterWord}${escapeForPattern(needle)}${notBeforeWord}`, 'u').test(haystack);
}

const countWords = text => text.split(/\s+/).filter(token => /[\p{L}\p{N}]/u.test(token)).length;

function checkQuoteText(text, transcript, path, errors) {
  if (typeof text !== 'string') {
    errors.push(`${path}: not text`);
    return;
  }
  if (text.trim() === '') {
    errors.push(`${path}: empty`);
    return;
  }
  if (countWords(text) < QUOTE_MIN_WORDS) errors.push(`${path}: fewer than ${QUOTE_MIN_WORDS} words`);
  if (countChars(text) > QUOTE_MAX) errors.push(`${path}: too long`);
  if (hasText(transcript) && !appearsOnWordBoundaries(comparable(text), comparable(transcript))) {
    errors.push(`${path}: not word for word in the transcript of its clip`);
  }
}

function checkLeadQuote(quote, path, proposed, state, errors) {
  if (!checkKeys(quote, ['format_id', 'text'], path, errors)) return;
  let transcript = null;
  if (has(quote, 'format_id')) {
    if (typeof quote.format_id !== 'string') errors.push(`${child(path, 'format_id')}: not text`);
    else if (!proposed.includes(quote.format_id)) errors.push(`${child(path, 'format_id')}: not one of this person's proposed clips`);
    else transcript = own(state.context.transcripts, quote.format_id);
  }
  if (has(quote, 'text')) checkQuoteText(quote.text, transcript, child(path, 'text'), errors);
}

// ---- the bio --------------------------------------------------------------------------------

// Everything a person's bio may draw on: the transcripts of the clips proposed for them, and
// their role and company.
function bioSource(personId, proposed, context) {
  const parts = [];
  for (const formatId of new Set(proposed)) {
    const transcript = own(context.transcripts, formatId);
    if (own(context.clipOwners, formatId) === personId && hasText(transcript)) parts.push(transcript);
  }
  const profile = own(context.profiles, personId);
  for (const field of ['role', 'company']) {
    if (isObject(profile) && hasText(profile[field])) parts.push(profile[field]);
  }
  return parts.join('\n');
}

const OPENING_MARKS = /[\s"'()[\]\u{2018}\u{2019}\u{201C}\u{201D}]+$/u;

// True when the word at `index` is the first of a sentence: the first in the text, or after a
// full stop, question mark, exclamation mark or ellipsis. The full stop after a title such as
// "Dr" does not end a sentence.
function startsSentence(text, index) {
  const before = text.slice(0, index).replace(OPENING_MARKS, '');
  if (before === '') return true;
  const mark = before.at(-1);
  if (mark !== '.' && mark !== '!' && mark !== '?' && mark !== '\u{2026}') return false;
  const word = /(\p{L}+)\.$/u.exec(before)?.[1];
  return !(word && HONORIFICS.has(word.toLowerCase()));
}

// The distinct numbers in the bio (runs of digits) that the source does not have.
function unsourcedNumbers(bio, source) {
  const known = new Set(source.match(/\d+/g) ?? []);
  return new Set((bio.match(/\d+/g) ?? []).filter(number => !known.has(number)));
}

// The distinct capitalized words in the bio, apart from the first word of a sentence and the
// word "I", that the source does not have, ignoring case. A word is a run of letters, so an
// apostrophe or a hyphen ends it ("Cincinnati's" is the word "Cincinnati").
function unsourcedCapitalizedWords(bio, source) {
  const known = new Set((source.match(/[\p{L}\p{M}]+/gu) ?? []).map(word => word.toLowerCase()));
  const missing = new Set();
  for (const match of bio.matchAll(/[\p{L}\p{M}]+/gu)) {
    const word = match[0];
    if (word === 'I' || !/^\p{Lu}/u.test(word) || startsSentence(bio, match.index)) continue;
    if (!known.has(word.toLowerCase())) missing.add(word.toLowerCase());
  }
  return missing;
}

function checkBio(bio, path, source, errors) {
  if (bio === null) return;
  if (typeof bio !== 'string') {
    errors.push(`${path}: not text or null`);
    return;
  }
  if (bio.trim() === '') {
    errors.push(`${path}: empty`);
    return;
  }
  if (countChars(bio) > BIO_MAX) errors.push(`${path}: too long`);
  if (DASH.test(bio)) errors.push(`${path}: has an em or en dash`);
  const numbers = unsourcedNumbers(bio, source);
  if (numbers.size > 0) errors.push(`${path}: ${plural(numbers.size, 'number')} not found in this person's proposed transcripts, role or company`);
  const words = unsourcedCapitalizedWords(bio, source);
  if (words.size > 0) errors.push(`${path}: ${plural(words.size, 'capitalized word')} not found in this person's proposed transcripts, role or company`);
}

// ---- a person and the whole file ------------------------------------------------------------

function checkPerson(person, id, path, state, errors) {
  if (!isUuid(id)) errors.push(`${path}: participant id is not a uuid`);
  if (!checkKeys(person, ['clips', 'lead_quote', 'bio'], path, errors, ['alternates'])) return;
  const proposed = has(person, 'clips') ? checkClips(person.clips, child(path, 'clips'), id, state, errors) : [];
  if (has(person, 'alternates')) checkAlternates(person.alternates, child(path, 'alternates'), id, state, errors);
  if (has(person, 'lead_quote') && person.lead_quote !== null) {
    checkLeadQuote(person.lead_quote, child(path, 'lead_quote'), proposed, state, errors);
  }
  if (has(person, 'bio')) checkBio(person.bio, child(path, 'bio'), bioSource(id, proposed, state.context), errors);
}

function checkFile(value, context, errors) {
  if (!checkKeys(value, ['schema_version', 'batch_id', 'people'], '', errors)) return;
  if (has(value, 'schema_version') && value.schema_version !== PROPOSALS_SCHEMA_VERSION) {
    errors.push(`schema_version: must be ${PROPOSALS_SCHEMA_VERSION}`);
  }
  if (has(value, 'batch_id') && !hasText(value.batch_id)) {
    errors.push(`batch_id: ${typeof value.batch_id === 'string' ? 'empty' : 'not text'}`);
  }
  if (!has(value, 'people')) return;
  if (!isObject(value.people)) {
    errors.push('people: not an object');
    return;
  }
  const state = { context, seen: new Map() };
  Object.entries(value.people).forEach(([id, person], index) => {
    checkPerson(person, id, child('people', personLabel(id, index)), state, errors);
  });
}

// Never throws. `errors` is empty exactly when `ok` is true. `context` is
//   { transcripts: { [format id]: plain text },
//     clipOwners: { [format id]: participant id },
//     topics: [topic id],
//     profiles: { [participant id]: { role, company } or null } }
export function validateProposals(value, context) {
  const errors = [];
  try {
    checkFile(value, readContext(context, errors), errors);
  } catch {
    // Anything unexpected counts as a failure, so a file that could not be checked is not approved.
    errors.push('(top level): could not be checked');
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------------------------
// The fingerprint of a proposals file
// ---------------------------------------------------------------------------------------------

function refuseToHash() {
  const error = new TypeError('proposals fingerprint: the value must be plain JSON data');
  error.code = 'CV_PROPOSALS_REFUSED';
  return error;
}

const isPlainObject = value => isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// JSON text in which every object's keys are in sorted order, so the same data always gives the
// same text. The order of a list is kept, because it means something.
function stableText(value) {
  if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableText(value[key])}`).join(',')}}`;
  }
  const plain = value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
  if (!plain) throw refuseToHash();
  return JSON.stringify(value);
}

// SHA-256, as 64 lower-case hex characters, of the proposals as data. Spacing and the order of
// keys in the file do not change it. Any other change does.
export function proposalsSha256(value) {
  return createHash('sha256').update(stableText(value), 'utf8').digest('hex');
}
