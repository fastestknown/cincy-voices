#!/usr/bin/env node
// Command line for the public-2026 tools. No command here talks to the database or writes to
// any outside system. Queries are written to the batch folder and run through the Supabase
// connector in the session; results come back as files. `assets` only downloads private files
// (caption files and chosen headshots), with the service key read from a local env file, and
// `packet` signs 72-hour preview links with the video host's signing key, read the same way.
// Neither key is ever printed.
//
//   node scripts/public-2026/cli.mjs snapshot-sql    --batch <id> [--participants <id,id>] [--public-state skip]
//   node scripts/public-2026/cli.mjs snapshot-save   --batch <id> --from <saved result> [--allow-partial] [--remove-source]
//   node scripts/public-2026/cli.mjs assets          --batch <id> --env-file <portal env file>
//   node scripts/public-2026/cli.mjs proposals-check --batch <id>
//   node scripts/public-2026/cli.mjs packet          --batch <id> --env-file <portal env file> [--sequence <n>]
//   node scripts/public-2026/cli.mjs decisions       --batch <id> --packet <packet id> --choices <file> --approved-by <name> [--replace]
//
// Everything is written under docs/review-packets/public-2026/<batch>/, which git ignores:
//   snapshot-<time>.json      the newest one is what the steps below read
//   assets/                   transcripts.json, headshots.json and the headshot files
//   proposals.json            the proposed clips, titles, lead quotes and bios (lib/proposals.mjs)
//   <packet id>.json, .html   the packet, and the page the owner decides on
//   <packet id>-choices.json  the owner's choices as exported from the page
//   <packet id>-decisions.json
// The inputs file is docs/review-packets/public-2026/inputs.json (see lib/inputs.mjs).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, packetItems } from './lib/eligibility.mjs';
import { readEnvFile } from './lib/env-file.mjs';
import { emptyInputs, isUuid, noticeValues, parseInputs } from './lib/inputs.mjs';
import {
  buildPacket,
  currentContent,
  decisionsFromChoices,
  describeDecisions,
  isPacketId,
  makePacketId,
  packetProblems,
  renderPacketHtml,
} from './lib/packet.mjs';
import { REPO_ROOT, batchDir, outputRoot, readPrivateFile, resolveInBatch, writePrivateFile } from './lib/paths.mjs';
import { decodeSigningKey, previewLinks } from './lib/preview-links.mjs';
import { CAPTION_MAX_BYTES, captionObject, fetchPrivateObject, headshotObject, srtToText } from './lib/private-assets.mjs';
import { proposalsSha256 } from './lib/proposals.mjs';
import {
  buildSnapshotSql,
  captureLabel,
  checkNotices,
  makeStamp,
  readSnapshotResult,
  sha256Hex,
  validateSnapshot,
} from './lib/snapshot.mjs';

const INPUTS_FILE = 'inputs.json';
const SQL_FILE = 'snapshot.sql';
const REQUEST_FILE = 'snapshot.request.json';
const PROPOSALS_FILE = 'proposals.json';
const TRANSCRIPTS_FILE = 'assets/transcripts.json';
const HEADSHOTS_FILE = 'assets/headshots.json';
const HEADSHOT_MAX_BYTES = 25 * 1024 * 1024;
const PREVIEW_MAX_PIXELS = 640;
const SIPS = '/usr/bin/sips';
const HLS_FILE = path.join(REPO_ROOT, 'node_modules', 'hls.js', 'dist', 'hls.min.js');

// The settings read from the portal's env file. The names are the ones the portal itself uses.
const SUPABASE_URL = 'NEXT_PUBLIC_SUPABASE_URL';
const SERVICE_KEY = 'SUPABASE_SERVICE_ROLE_KEY';
const MUX_KEY_ID = 'MUX_SIGNING_KEY_ID';
const MUX_PRIVATE_KEY = 'MUX_SIGNING_PRIVATE_KEY';

const ET_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

class UsageError extends Error {}

function parseArgs(argv, { values = [], flags = [] }) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument ${arg}`);
    const name = arg.slice(2);
    if (flags.includes(name)) out[name] = true;
    else if (values.includes(name)) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new UsageError(`--${name} needs a value`);
      out[name] = argv[i + 1];
      i += 1;
    } else throw new UsageError(`unknown option --${name}`);
  }
  return out;
}

function need(args, name) {
  if (args[name] === undefined) throw new UsageError(`--${name} is required`);
  return args[name];
}

const sha256Bytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The time to work with. A test passes `now`; otherwise it is the clock.
const clockNow = (opts) => (opts.now === undefined ? new Date() : new Date(opts.now));
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const people = (count) => `${count} ${count === 1 ? 'person' : 'people'}`;

// The inputs file lives at the top of the output folder, beside the batches. It is read only
// when it is a plain file there: a link could point at anything.
function loadInputs(opts) {
  const file = path.join(outputRoot(opts), INPUTS_FILE);
  const found = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!found) return { inputs: emptyInputs(), found: false, sha256: null };
  if (!found.isFile()) throw new Error(`${file} is not a plain file (a link or a folder is not read)`);
  const text = fs.readFileSync(file, 'utf8');
  return { inputs: parseInputs(text), found: true, sha256: sha256Hex(text) };
}

// A JSON file in the batch folder. When it is not there, `fallback` if one is given.
function readBatchJson(batch, rel, opts, fallback) {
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

const existsInBatch = (batch, rel, opts) => fs.existsSync(resolveInBatch(batch, rel, opts));

// The newest snapshot saved in the batch folder, once it is clear that it is still the file that
// snapshot-save wrote: its hash must match the stamp saved beside it.
function loadSnapshot(batch, opts, { allowPartial = false } = {}) {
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
function loadPacketFiles(batch, opts, { allowPartial = false } = {}) {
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
const judge = (files, now) => evaluate({ snapshot: files.snapshot.doc, inputs: files.inputs.inputs, decisions: null, now: now.toISOString() });

// The format ids a proposals file names, proposed or to swap in. The file itself is checked when
// the packet is built.
function namedFormatIds(proposals) {
  const people = proposals !== null && typeof proposals === 'object' && proposals.people !== null && typeof proposals.people === 'object' ? Object.values(proposals.people) : [];
  const ids = [];
  for (const person of people) {
    for (const list of [person?.clips, person?.alternates]) {
      if (!Array.isArray(list)) continue;
      for (const clip of list) if (typeof clip?.format_id === 'string') ids.push(clip.format_id);
    }
  }
  return ids;
}

function imageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

// A copy of a headshot at most PREVIEW_MAX_PIXELS on its longer side, as JPEG bytes, so that the
// page stays small. Made with the image tool built into macOS, in a temporary folder that is
// removed afterwards. Null where there is no such tool, or when it fails: the page then shows
// the file itself.
function sipsPreview(source) {
  if (process.platform !== 'darwin' || !fs.existsSync(SIPS)) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-headshot-'));
  try {
    const out = path.join(dir, 'preview.jpg');
    execFileSync(SIPS, ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', String(PREVIEW_MAX_PIXELS), source, '--out', out], { stdio: 'ignore', timeout: 60000 });
    const bytes = fs.readFileSync(out);
    return imageMime(bytes) === 'image/jpeg' ? bytes : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// True when a headshot saved by an earlier run is still the file it says it is.
function savedHeadshotHolds(batch, saved, opts) {
  try {
    if (sha256Bytes(readPrivateFile(batch, saved.image, opts)) !== saved.sha256) return false;
    return saved.preview === null || imageMime(readPrivateFile(batch, saved.preview, opts)) === 'image/jpeg';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------------------------

function snapshotSql(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'participants', 'public-state'] });
  const batch = need(args, 'batch');
  const participants = args.participants === undefined ? null : args.participants.split(',').map((s) => s.trim());
  if (participants) for (const id of participants) if (!isUuid(id)) throw new UsageError(`not a participant id: ${id}`);
  const publicState = args['public-state'] ?? 'require';

  const { inputs, found } = loadInputs(opts);
  const notices = noticeValues(inputs, participants ? { participants } : {});
  const sql = buildSnapshotSql({ notices, participants, publicState });
  const request = {
    kind: 'cv-public-2026-snapshot-request',
    generated_at: new Date().toISOString(),
    sql_sha256: sha256Hex(sql),
    public_state: publicState,
    participants,
    notices,
  };
  const sqlPath = writePrivateFile(batch, SQL_FILE, sql, opts);
  writePrivateFile(batch, REQUEST_FILE, `${JSON.stringify(request, null, 2)}\n`, opts);

  console.log(`query written: ${sqlPath}`);
  console.log(`  sha256 ${request.sql_sha256}`);
  console.log(`  ${Buffer.byteLength(sql, 'utf8')} bytes, ${notices.length} notice times, scope ${participants ? `${participants.length} people` : 'everyone'}, public state ${publicState}`);
  if (!found) console.log('  no inputs file yet, so no notice times were passed and no review window can be worked out');
  console.log('Run exactly that text through the Supabase connector, then pass the saved result to snapshot-save.');
}

// Only a result file the session saved for an oversized answer is ever deleted.
function removableSource(file) {
  const resolved = fs.realpathSync(file);
  const home = fs.realpathSync(os.homedir());
  return (
    resolved.startsWith(path.join(home, '.claude', 'projects') + path.sep) &&
    path.basename(path.dirname(resolved)) === 'tool-results' &&
    /^mcp-.*execute_sql.*\.txt$/.test(path.basename(resolved))
  );
}

function snapshotSave(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'from'], flags: ['allow-partial', 'remove-source'] });
  const batch = need(args, 'batch');
  const from = need(args, 'from');

  const expectedSql = readPrivateFile(batch, SQL_FILE, opts).toString('utf8');
  const request = JSON.parse(readPrivateFile(batch, REQUEST_FILE, opts).toString('utf8'));
  if (request.sql_sha256 !== sha256Hex(expectedSql)) {
    throw new Error(`${SQL_FILE} in ${batchDir(batch, opts)} was changed after it was generated. Run snapshot-sql again.`);
  }

  const { doc, text, snapshotSha256, querySha256 } = readSnapshotResult(fs.readFileSync(from, 'utf8'), { expectedSql });
  if (doc.partial && !args['allow-partial']) {
    throw new Error('this snapshot has no public state (taken with --public-state skip). Pass --allow-partial to keep it for checking only.');
  }
  const wantScope = JSON.stringify(request.participants ? [...request.participants].sort() : null);
  if (JSON.stringify(doc.scope.participants) !== wantScope) {
    throw new Error('the snapshot covers different people from the ones the query was generated for');
  }
  const notices = checkNotices(doc, request.notices);
  if (!notices.ok) throw new Error(`notice times do not match the inputs file:\n  ${notices.errors.join('\n  ')}`);

  const label = captureLabel(doc);
  const stamp = makeStamp({
    doc,
    snapshotSha256,
    querySha256,
    savedAt: new Date().toISOString(),
    noticeCount: request.notices.length,
  });
  const saved = writePrivateFile(batch, `snapshot-${label}.json`, text, opts);
  writePrivateFile(batch, `snapshot-${label}.stamp.json`, `${JSON.stringify(stamp, null, 2)}\n`, opts);

  console.log(`snapshot ok${doc.partial ? ' (partial: no public state, for checking only)' : ''}`);
  console.log(`  ${doc.people.length} people, ${doc.clips.length} landscape clips, captured ${doc.captured_at}`);
  console.log(`  saved: ${saved}`);

  if (args['remove-source']) {
    if (removableSource(from)) {
      fs.rmSync(from);
      console.log('  source result file removed');
    } else {
      console.log('  source result file left in place (only a saved connector result under the session folder is removed)');
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Private files: transcripts and chosen headshots
// ---------------------------------------------------------------------------------------------

// Downloads the caption file of every clip that is ready for a packet and not yet public, and the
// chosen headshot of every person whose headshot waits on a decision. A file already downloaded
// from the same source is kept. Prints counts only.
function assets(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'env-file'] });
  const batch = need(args, 'batch');
  const env = readEnvFile(need(args, 'env-file'), [SUPABASE_URL, SERVICE_KEY]);
  return downloadAssets(batch, env, opts);
}

async function downloadAssets(batch, env, opts) {
  const snapshot = loadSnapshot(batch, opts, { allowPartial: true });
  const { inputs } = loadInputs(opts);
  const evaluation = evaluate({ snapshot: snapshot.doc, inputs, decisions: null, now: clockNow(opts).toISOString() });
  const ready = packetItems(evaluation);
  const cohortId = snapshot.doc.event.cohort_id;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const download = (object, limits) => fetchPrivateObject({
    fetchImpl, supabaseUrl: env[SUPABASE_URL], serviceKey: env[SERVICE_KEY], bucket: object.bucket, path: object.path, ...limits,
  });

  const captionsOf = new Map(snapshot.doc.clips.map((clip) => [clip.format_id, clip.captions ?? null]));
  const savedTranscripts = readBatchJson(batch, TRANSCRIPTS_FILE, opts, {}).value;
  const transcripts = {};
  const clips = { kept: 0, downloaded: 0, without: 0 };
  for (const item of ready.clips.filter((clip) => clip.eligible !== true)) {
    const captions = captionsOf.get(item.format_id);
    if (!captions) {
      clips.without += 1;
      continue;
    }
    const saved = Object.hasOwn(savedTranscripts, item.format_id) ? savedTranscripts[item.format_id] : null;
    if (saved?.captions_sha256 === captions.sha256 && typeof saved.text === 'string' && saved.text.trim() !== '') {
      transcripts[item.format_id] = { captions_sha256: saved.captions_sha256, text: saved.text };
      clips.kept += 1;
      continue;
    }
    const object = captionObject({ cohortId, participantId: item.owner_participant_id, captions });
    const body = await download(object, { maxBytes: CAPTION_MAX_BYTES, expectBytes: object.bytes, expectSha256: object.sha256 });
    transcripts[item.format_id] = { captions_sha256: object.sha256, text: srtToText(body.toString('utf8')) };
    clips.downloaded += 1;
  }
  writePrivateFile(batch, TRANSCRIPTS_FILE, `${JSON.stringify(transcripts, null, 2)}\n`, opts);

  const makePreview = opts.makePreview ?? sipsPreview;
  const savedShots = readBatchJson(batch, HEADSHOTS_FILE, opts, {}).value;
  const headshots = {};
  const shots = { kept: 0, downloaded: 0, previews: 0 };
  for (const item of ready.headshots.filter((shot) => shot.chosen === true && shot.eligible !== true)) {
    const id = item.participant_id;
    const saved = Object.hasOwn(savedShots, id) ? savedShots[id] : null;
    const same = saved && saved.deliverable_id === item.deliverable_id && saved.use_retouched === item.use_retouched && saved.file === item.file;
    if (same && savedHeadshotHolds(batch, saved, opts)) {
      headshots[id] = saved;
      shots.kept += 1;
      continue;
    }
    const body = await download(headshotObject({ cohortId, participantId: id, reference: item.file }), { maxBytes: HEADSHOT_MAX_BYTES });
    const mime = imageMime(body);
    if (!mime) throw new Error('a chosen headshot file is not a JPEG or a PNG. Nothing about it was saved.');
    const image = `assets/headshots/${id}.${mime === 'image/png' ? 'png' : 'jpg'}`;
    writePrivateFile(batch, image, body, opts);
    const small = makePreview(resolveInBatch(batch, image, opts));
    let preview = null;
    if (small) {
      preview = `assets/headshots/${id}.preview.jpg`;
      writePrivateFile(batch, preview, small, opts);
      shots.previews += 1;
    }
    headshots[id] = { deliverable_id: item.deliverable_id, use_retouched: item.use_retouched, file: item.file, mime, sha256: sha256Bytes(body), bytes: body.length, image, preview };
    shots.downloaded += 1;
  }
  writePrivateFile(batch, HEADSHOTS_FILE, `${JSON.stringify(headshots, null, 2)}\n`, opts);

  console.log(`assets saved under ${path.join(batchDir(batch, opts), 'assets')}`);
  console.log(`  transcripts: ${clips.downloaded} downloaded, ${clips.kept} kept from before${clips.without ? `, ${plural(clips.without, 'ready clip')} with no caption file` : ''}`);
  console.log(`  headshots: ${shots.downloaded} downloaded (${shots.previews} with a smaller copy for the page), ${shots.kept} kept from before`);
  console.log(`  read from the snapshot captured ${snapshot.doc.captured_at}`);
}

// ---------------------------------------------------------------------------------------------
// Proposals and the packet
// ---------------------------------------------------------------------------------------------

function proposalsCheck(argv, opts) {
  const args = parseArgs(argv, { values: ['batch'] });
  const batch = need(args, 'batch');
  const files = loadPacketFiles(batch, opts, { allowPartial: true });
  const problems = packetProblems({
    evaluation: judge(files, clockNow(opts)),
    snapshot: files.snapshot.doc,
    inputs: files.inputs.inputs,
    proposals: files.proposals.value,
    transcripts: files.transcripts.value,
    headshots: files.headshots.value,
    batchId: batch,
  });
  if (problems.length > 0) throw new Error(`the proposals are not ready for a packet:\n  ${problems.join('\n  ')}`);
  const named = Object.values(files.proposals.value.people);
  const proposed = named.reduce((sum, person) => sum + person.clips.length, 0);
  const swaps = named.reduce((sum, person) => sum + (person.alternates?.length ?? 0), 0);
  console.log(`proposals ok: ${people(named.length)}, ${plural(proposed, 'clip')} proposed, ${swaps} to swap in`);
}

// The next free packet number for this batch and day.
function nextSequence(batch, date, opts) {
  const pattern = new RegExp(`^cv-review-${date}-${batch}-(\\d{3})(?:\\.json|\\.html|-choices\\.json|-decisions\\.json)$`);
  let names = [];
  try {
    names = fs.readdirSync(batchDir(batch, opts));
  } catch {
    names = [];
  }
  const used = names.map((name) => pattern.exec(name)?.[1]).filter(Boolean).map(Number);
  return used.length === 0 ? 1 : Math.max(...used) + 1;
}

// The headshots to embed in the page: the smaller copy when there is one, else the file itself.
// The file on disk must still be the one whose hash the packet records.
function pageImages(batch, packet, headshots, opts) {
  const images = {};
  for (const person of packet.people) {
    if (!person.headshot) continue;
    const saved = headshots[person.participant_id];
    const original = readPrivateFile(batch, saved.image, opts);
    if (sha256Bytes(original) !== person.headshot.image.sha256) {
      throw new Error('a saved headshot file no longer matches the hash recorded for it. Run assets again.');
    }
    images[person.participant_id] = saved.preview
      ? { mime: 'image/jpeg', base64: readPrivateFile(batch, saved.preview, opts).toString('base64') }
      : { mime: saved.mime, base64: original.toString('base64') };
  }
  return images;
}

function packet(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'env-file', 'sequence'] });
  const batch = need(args, 'batch');
  const env = readEnvFile(need(args, 'env-file'), [MUX_KEY_ID, MUX_PRIVATE_KEY]);
  if (args.sequence !== undefined && !/^[1-9]\d{0,2}$/.test(args.sequence)) throw new UsageError('--sequence must be a whole number from 1 to 999');
  const files = loadPacketFiles(batch, opts);
  const now = clockNow(opts);
  const evaluation = judge(files, now);

  const privateKey = decodeSigningKey(env[MUX_PRIVATE_KEY]);
  const playbackOf = new Map(files.snapshot.doc.clips.map((clip) => [clip.format_id, clip.video?.playback_id ?? null]));
  const previews = {};
  for (const formatId of namedFormatIds(files.proposals.value)) {
    const playbackId = playbackOf.get(formatId);
    if (playbackId) previews[formatId] = previewLinks({ playbackId, keyId: env[MUX_KEY_ID], privateKey, now });
  }

  const date = ET_DATE.format(now);
  const sequence = args.sequence === undefined ? nextSequence(batch, date, opts) : Number(args.sequence);
  const packetId = makePacketId({ date, batchId: batch, sequence });
  for (const name of [`${packetId}.json`, `${packetId}.html`]) {
    if (existsInBatch(batch, name, opts)) throw new Error(`${name} already exists. A packet is never written over; build the next one.`);
  }
  const built = buildPacket({
    evaluation,
    snapshot: files.snapshot.doc,
    inputs: files.inputs.inputs,
    proposals: files.proposals.value,
    transcripts: files.transcripts.value,
    headshots: files.headshots.value,
    previews,
    packetId,
    batchId: batch,
    createdAt: now.toISOString(),
    sources: {
      snapshot_file: files.snapshot.file,
      snapshot_sha256: files.snapshot.sha256,
      inputs_sha256: files.inputs.sha256,
      proposals_sha256: proposalsSha256(files.proposals.value),
      transcripts_sha256: files.transcripts.sha256,
      headshots_sha256: files.headshots.sha256,
    },
  });
  const html = renderPacketHtml(built, { images: pageImages(batch, built, files.headshots.value, opts), hlsScript: fs.readFileSync(HLS_FILE, 'utf8') });
  writePrivateFile(batch, `${packetId}.json`, `${JSON.stringify(built, null, 2)}\n`, opts);
  const page = writePrivateFile(batch, `${packetId}.html`, html, opts);

  const clips = built.people.flatMap((person) => person.clips);
  const proposed = clips.filter((clip) => clip.proposed).length;
  const headshots = built.people.filter((person) => person.headshot).length;
  console.log(`packet ${packetId} written`);
  console.log(`  page: ${page}`);
  console.log(`  ${people(built.people.length)}, ${plural(proposed, 'clip')} proposed, ${clips.length - proposed} to swap in, ${plural(headshots, 'headshot')}, ${built.items.length} decisions to make`);
  console.log(`  preview links stop working at ${built.previews_expire_at}`);
}

// ---------------------------------------------------------------------------------------------
// The owner's choices
// ---------------------------------------------------------------------------------------------

function decisions(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'packet', 'choices', 'approved-by'], flags: ['replace'] });
  const batch = need(args, 'batch');
  const packetId = need(args, 'packet');
  if (!isPacketId(packetId)) throw new UsageError('--packet is not a packet id (cv-review-<date>-<batch>-<nnn>)');
  const approvedBy = need(args, 'approved-by');
  const choicesFile = need(args, 'choices');
  const saved = readBatchJson(batch, `${packetId}.json`, opts).value;
  let choices;
  try {
    choices = JSON.parse(fs.readFileSync(choicesFile, 'utf8'));
  } catch {
    throw new Error('the choices file could not be read as JSON');
  }
  const outName = `${packetId}-decisions.json`;
  if (existsInBatch(batch, outName, opts) && !args.replace) {
    throw new Error(`${outName} already exists. Pass --replace to write it again from these choices.`);
  }

  const files = loadPacketFiles(batch, opts);
  const now = clockNow(opts);
  const current = currentContent({
    evaluation: judge(files, now),
    snapshot: files.snapshot.doc,
    inputs: files.inputs.inputs,
    proposals: files.proposals.value,
    transcripts: files.transcripts.value,
    headshots: files.headshots.value,
  });
  const { decisions: result, report } = decisionsFromChoices({ packet: saved, choices, current, approvedBy, now: now.toISOString() });
  writePrivateFile(batch, `${packetId}-choices.json`, `${JSON.stringify(choices, null, 2)}\n`, opts);
  const written = writePrivateFile(batch, outName, `${JSON.stringify(result, null, 2)}\n`, opts);

  console.log(`decisions written: ${written}`);
  console.log(`  compared with the snapshot captured ${files.snapshot.doc.captured_at}`);
  console.log(`  ${report.decided.length} decided, ${report.stale.length} stale, ${report.undecided.length} not decided`);
  for (const line of describeDecisions(saved, report)) console.log(line);
}

const COMMANDS = {
  'snapshot-sql': snapshotSql,
  'snapshot-save': snapshotSave,
  assets,
  'proposals-check': proposalsCheck,
  packet,
  decisions,
};

// Runs one command. A command that downloads returns a promise; the others finish before this
// returns, and throw straight away when they refuse.
export function main(argv, opts = {}) {
  const [command, ...rest] = argv;
  const run = Object.hasOwn(COMMANDS, command ?? '') ? COMMANDS[command] : null;
  if (!run) throw new UsageError(command ? `unknown command ${command}` : 'no command given');
  return run(rest, opts);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  Promise.resolve()
    .then(() => main(process.argv.slice(2)))
    .catch((error) => {
      if (error instanceof UsageError) {
        console.error(`usage error: ${error.message}`);
        console.error(`commands: ${Object.keys(COMMANDS).join(', ')}. See the comment at the top of scripts/public-2026/cli.mjs.`);
        process.exit(2);
      }
      console.error(`refused: ${error.message}`);
      process.exit(1);
    });
}
