// The journal of one staging run, withdrawal, go-live or takedown: everything done outside the
// database, written down the moment it happens, so an undo always knows what to remove.
//
// One JSON object per line, in the batch folder. Lines are only ever added. Each addition writes
// the whole file again through writePrivateFile, which renames a finished temporary file into
// place, so a crash leaves the old journal or the new one, never half a line.
//
// What an entry says (`event`):
//   dry_run_ok   the dry run of the plan raised its proof
//   intent       a call that creates something outside is about to be made; written first, so
//                a call that never answers still leaves a trace
//   created      it was created: a public video ID or a public headshot file
//   failed       the call was refused, and nothing was created
//   deleted      it was removed
//   missing      it was already gone when removal was asked for
//   written      a database write went through, proved by its read-back
//   absent       a read-back proved a write did not go through, so its objects may be removed
//
// Every entry that is about one object names it by `attempt`, a random id the intent carries.
import crypto from 'node:crypto';
import { readPrivateFile, writePrivateFile } from './paths.mjs';

export const JOURNAL_EVENTS = Object.freeze(['dry_run_ok', 'intent', 'created', 'failed', 'deleted', 'missing', 'written', 'absent']);
const OBJECT_KINDS = ['playback', 'headshot'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function refuse(message) {
  const error = new Error(`journal: ${message}`);
  error.code = 'CV_JOURNAL';
  return error;
}

export const newAttemptId = () => crypto.randomUUID();

function readText(batch, rel, opts) {
  try {
    return readPrivateFile(batch, rel, opts).toString('utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

function checkEntry(entry, where) {
  if (!isObject(entry) || !JOURNAL_EVENTS.includes(entry.event) || typeof entry.at !== 'string' || Number.isNaN(Date.parse(entry.at))) {
    throw refuse(`${where} is not a journal entry`);
  }
  if (['intent', 'created', 'failed', 'deleted', 'missing'].includes(entry.event)) {
    if (typeof entry.attempt !== 'string' || entry.attempt === '') throw refuse(`${where} names no attempt`);
  }
  if (entry.event === 'intent' && !OBJECT_KINDS.includes(entry.object)) throw refuse(`${where} names no kind of object`);
}

// Every entry, oldest first. A journal that does not exist yet is empty.
export function readJournal(batch, rel, opts) {
  const entries = [];
  for (const [index, line] of readText(batch, rel, opts).split('\n').entries()) {
    if (line === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw refuse(`line ${index + 1} is not JSON`);
    }
    checkEntry(entry, `line ${index + 1}`);
    entries.push(entry);
  }
  return entries;
}

// Adds one entry, stamped with `now` (a Date). Returns the entry as written.
export function appendJournal(batch, rel, entry, { now, ...opts } = {}) {
  const stamped = { at: (now instanceof Date ? now : new Date()).toISOString(), ...entry };
  checkEntry(stamped, 'the new entry');
  const before = readText(batch, rel, opts);
  if (before !== '' && !before.endsWith('\n')) throw refuse('the journal does not end with a full line');
  writePrivateFile(batch, rel, `${before}${JSON.stringify(stamped)}\n`, opts);
  return stamped;
}

// What happened to each object an intent was written for, in the order the intents were written:
//   { attempt, object, person, item_id, asset_id, playback_id, name, state }
// state is "unanswered" (intent only), "created", "failed", "deleted" or "missing". A playback ID
// is known only once it was created. A headshot's file name is chosen before the upload, so it
// is known from the intent on.
export function objectsOf(entries) {
  const byAttempt = new Map();
  for (const entry of entries) {
    if (entry.event === 'intent') {
      byAttempt.set(entry.attempt, {
        attempt: entry.attempt,
        object: entry.object,
        person: entry.person ?? null,
        item_id: entry.item_id ?? null,
        asset_id: entry.asset_id ?? null,
        playback_id: entry.playback_id ?? null,
        name: entry.name ?? null,
        state: 'unanswered',
      });
      continue;
    }
    const known = byAttempt.get(entry.attempt);
    if (!known) continue;
    if (entry.event === 'created') {
      known.state = 'created';
      if (typeof entry.playback_id === 'string') known.playback_id = entry.playback_id;
    } else if (['failed', 'deleted', 'missing'].includes(entry.event)) known.state = entry.event;
  }
  return [...byAttempt.values()];
}

// The latest entry of one kind that matches `match`, or null.
export function lastEntry(entries, event, match = () => true) {
  for (let i = entries.length - 1; i >= 0; i -= 1) if (entries[i].event === event && match(entries[i])) return entries[i];
  return null;
}
