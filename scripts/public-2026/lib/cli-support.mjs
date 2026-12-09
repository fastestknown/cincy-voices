// Pieces the command line's commands share: reading arguments, the clock, and the files of a
// batch folder (the inputs file, the newest snapshot, the proposals and the saved assets).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluate } from './eligibility.mjs';
import { emptyInputs, parseInputs } from './inputs.mjs';
import { batchDir, outputRoot, readPrivateFile, resolveInBatch } from './paths.mjs';
import { sha256Hex, validateSnapshot } from './snapshot.mjs';

export const INPUTS_FILE = 'inputs.json';
export const PROPOSALS_FILE = 'proposals.json';
export const TRANSCRIPTS_FILE = 'assets/transcripts.json';
export const HEADSHOTS_FILE = 'assets/headshots.json';

// The settings read from the portal's env file. The names are the ones the portal itself uses.
export const SUPABASE_URL = 'NEXT_PUBLIC_SUPABASE_URL';
export const SERVICE_KEY = 'SUPABASE_SERVICE_ROLE_KEY';
export const MUX_KEY_ID = 'MUX_SIGNING_KEY_ID';
export const MUX_PRIVATE_KEY = 'MUX_SIGNING_PRIVATE_KEY';
export const MUX_TOKEN_ID = 'MUX_TOKEN_ID';
export const MUX_TOKEN_SECRET = 'MUX_TOKEN_SECRET';

export const ET_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

export class UsageError extends Error {}

// `values` take one value each and may be given once; `lists` may be given again and again, and
// come back as a list; `flags` take no value.
export function parseArgs(argv, { values = [], flags = [], lists = [] }) {
  const out = {};
  for (const name of lists) out[name] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument ${arg}`);
    const name = arg.slice(2);
    if (flags.includes(name)) out[name] = true;
    else if (values.includes(name) || lists.includes(name)) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new UsageError(`--${name} needs a value`);
      if (lists.includes(name)) out[name].push(argv[i + 1]);
      else if (out[name] !== undefined) throw new UsageError(`--${name} is given twice`);
      else out[name] = argv[i + 1];
      i += 1;
    } else throw new UsageError(`unknown option --${name}`);
  }
  return out;
}

export function need(args, name) {
  if (args[name] === undefined) throw new UsageError(`--${name} is required`);
  return args[name];
}

export const sha256Bytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The time to work with. A test passes `now`; otherwise it is the clock.
export const clockNow = (opts) => (opts.now === undefined ? new Date() : new Date(opts.now));
export const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
export const people = (count) => `${count} ${count === 1 ? 'person' : 'people'}`;

// The inputs file lives at the top of the output folder, beside the batches. It is read only
// when it is a plain file there: a link could point at anything.
export function loadInputs(opts) {
  const file = path.join(outputRoot(opts), INPUTS_FILE);
  const found = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!found) return { inputs: emptyInputs(), found: false, sha256: null };
  if (!found.isFile()) throw new Error(`${file} is not a plain file (a link or a folder is not read)`);
  const text = fs.readFileSync(file, 'utf8');
  return { inputs: parseInputs(text), found: true, sha256: sha256Hex(text) };
}

// A JSON file in the batch folder. When it is not there, `fallback` if one is given.
export function readBatchJson(batch, rel, opts, fallback) {
  let raw;
  try {
    raw = readPrivateFile(batch, rel, opts);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    if (fallback !== undefined) return { value: fallback, sha256: null };
    throw new Error(`${rel} is not in ${batchDir(batch, opts)}`);
  }
  try {
    return { value: JSON.parse(raw.toString('utf8')), sha256: sha256Bytes(raw) };
  } catch {
    throw new Error(`${rel} in ${batchDir(batch, opts)} is not valid JSON`);
  }
}

export const existsInBatch = (batch, rel, opts) => fs.existsSync(resolveInBatch(batch, rel, opts));

// The newest snapshot saved in the batch folder, once it is clear that it is still the file that
// snapshot-save wrote: its hash must match the stamp saved beside it.
export function loadSnapshot(batch, opts, { allowPartial = false } = {}) {
  const dir = batchDir(batch, opts);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    throw new Error(`there is no batch folder ${dir}. Run snapshot-sql and snapshot-save first.`);
  }
  const labels = names.map((name) => /^snapshot-(\d{8}T\d{6}Z)\.json$/.exec(name)?.[1]).filter(Boolean).sort();
  if (labels.length === 0) throw new Error(`there is no saved snapshot in ${dir}. Run snapshot-sql and snapshot-save first.`);
  const file = `snapshot-${labels.at(-1)}.json`;
  const text = readPrivateFile(batch, file, opts).toString('utf8');
  const stamp = readBatchJson(batch, file.replace(/\.json$/, '.stamp.json'), opts).value;
  const sha = sha256Hex(text);
  if (stamp?.snapshot_sha256 !== sha) throw new Error(`${file} does not match its stamp: it was changed after it was saved`);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const checked = validateSnapshot(doc);
  if (!checked.ok) throw new Error(`${file} is not in the expected shape:\n  ${checked.errors.join('\n  ')}`);
  if (doc.partial && !allowPartial) throw new Error(`${file} is partial (it has no record of what is public). Take a full snapshot first.`);
  return { doc, sha256: sha, file };
}

// Everything a packet is built from, as saved in the batch folder.
export function loadPacketFiles(batch, opts, { allowPartial = false } = {}) {
  const snapshot = loadSnapshot(batch, opts, { allowPartial });
  const inputs = loadInputs(opts);
  return {
    snapshot,
    inputs,
    proposals: readBatchJson(batch, PROPOSALS_FILE, opts),
    transcripts: readBatchJson(batch, TRANSCRIPTS_FILE, opts, {}),
    headshots: readBatchJson(batch, HEADSHOTS_FILE, opts, {}),
  };
}

// What evaluate() says about the snapshot now, from the ledger alone: no decisions file counts.
export const judge = (files, now) => evaluate({ snapshot: files.snapshot.doc, inputs: files.inputs.inputs, decisions: null, now: now.toISOString() });
