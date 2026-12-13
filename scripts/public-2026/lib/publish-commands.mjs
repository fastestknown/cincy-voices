// The publishing commands (Task B4): staging, the go-live, withdrawals and takedowns.
//
// Like the other commands, none of these talks to the database. Each writes the SQL to run
// through the Supabase connector in the session, and checks what that returned. They do call the
// video host and the public headshot bucket, with the keys read from the portal's env file
// (MUX_TOKEN_ID, MUX_TOKEN_SECRET, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, never
// printed), and they write each call down in the operation's journal before and after it.
//
// Each operation has its own folder in the batch folder, publish/<operation>/:
//   plan.json      what it does
//   dry-run*.sql   the write, ending in an error that names a proof, so nothing persists
//                  (a staging run has one per person, dry-run-NN.sql)
//   write*.sql     the real write and its read-back, once the dry run has proved itself
//   journal.jsonl  every step as it happened, outside calls included
//
//   stage-plan     --batch <id> --staged-by <name> [--sequence <n>]
//   stage-prepare  --batch <id> --run <run id> --env-file <file> [--proof <dry run error text>]
//   stage-confirm  --batch <id> --run <run id> --person <participant id> --read-back <hex>
//   stage-undo     --batch <id> --run <run id> --person <participant id> --env-file <file> [--absent <hex>]
//   go-live-brief  --batch <id>
//   go-live-plan   --batch <id> --approved-by <name> --approved-at <time> --words-file <file> --run-by <name> [--hold <hold>]...
//   withdraw-plan  --batch <id> --item <staged item id>... --reason <text> --by <name>
//   takedown-plan  --batch <id> (--person <id> | --clip <format id> | --headshot <id> | --quote <public quote id>) --reason <text> --by <name>
//   prepare        --batch <id> --op <operation> --proof <dry run error text> [--env-file <file>]
//   confirm        --batch <id> --op <operation> --read-back <hex> [--env-file <file>]
//   verify         --batch <id> --op <operation> --site <site address> --env-file <file>
//   audit          --batch <id> --env-file <file>
//   preview-access --batch <id> (--env-file <file with STAGED_PREVIEW_SECRET> --set-by <name> | --off) [--read-back <hex>]
//   preview-link   --batch <id> --site <site address> --env-file <file with STAGED_PREVIEW_SECRET> [--person <participant id>] [--days <1-14>]
//
// Staging goes one person at a time (run their dry run, stage-prepare, run the write,
// stage-confirm). The go-live,
// a withdrawal and a takedown are one write each (prepare, run the write, confirm). After each
// confirm: redeploy the site, then verify, which asks the site as a visitor would (lib/verify.mjs).
// audit changes nothing; it reads a fresh snapshot, the video host and the public bucket.
// scripts/public-2026/README.md is the runbook.
//
// One of stage-prepare, stage-confirm, stage-undo, prepare and confirm runs at a time: each holds
// a lock file in the output folder while it works, so two can never make a public video ID for
// the same clip. The proof and the read-back catch mistakes (the wrong file run, a run that
// failed or stopped part way, a plan edited after its dry run); they rest on the session running
// the SQL and passing back what the connector returned. They are not a defence against someone
// who types a value in without running anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ET_DATE,
  MUX_KEY_ID,
  MUX_PRIVATE_KEY,
  MUX_TOKEN_ID,
  MUX_TOKEN_SECRET,
  SERVICE_KEY,
  SUPABASE_URL,
  UsageError,
  clockNow,
  existsInBatch,
  judge,
  loadInputs,
  loadPacketFiles,
  loadSnapshot,
  need,
  parseArgs,
  people,
  plural,
  readBatchJson,
  sha256Bytes,
} from './cli-support.mjs';
import { PUBLISH_MAX_SNAPSHOT_AGE_MS } from './eligibility.mjs';
import { readEnvFile } from './env-file.mjs';
import { GO_LIVE_PLAN_KIND, buildGoLive, checkGoLivePlan, goLiveBrief, goLiveSql, stagedNow } from './go-live-plan.mjs';
import { reencodeHeadshot, storageClient, storageOrigin } from './headshot-store.mjs';
import { isUuid } from './inputs.mjs';
import { appendJournal, lastEntry, newAttemptId, objectsOf, readJournal } from './journal.mjs';
import { assetProblems, muxClient } from './mux.mjs';
import { stagingContent } from './packet.mjs';
import { assertIgnored, batchDir, outputRoot, readPrivateFile, resolveInBatch, writePrivateFile } from './paths.mjs';
import { previewAccessSql } from './preview-access.mjs';
import { decodeSigningKey, previewLinks } from './preview-links.mjs';
import { signPreviewLink } from '../../../lib/preview-token.ts';
import { captureLabel, sha256Hex } from './snapshot.mjs';
import { isReadBack, readDryRunProof } from './sql.mjs';
import {
  STAGE_PLAN_KIND,
  WITHDRAWAL_KIND,
  buildStagePlan,
  buildWithdrawal,
  checkStagePlan,
  isRunId,
  makeRunId,
  planPerson,
  requireFreshSnapshot,
  stageAbsenceSql,
  stageDryRunSql,
  stageWriteSql,
  withdrawalSql,
} from './stage-plan.mjs';
import { TAKEDOWN_PLAN_KIND, buildTakedown, checkTakedownPlan, takedownObjects, takedownSql } from './takedown-plan.mjs';
import { auditAssetIds, auditFindings, auditReport, resultLine, runChecks, siteOrigin, verifyChecks } from './verify.mjs';

// A staging run goes one person at a time; after an hour its snapshot is too old to trust.
const STAGE_PLAN_MAX_AGE_MS = 60 * 60 * 1000;
// A go-live, withdrawal or takedown is written within the snapshot's own limit.
const OP_PLAN_MAX_AGE_MS = PUBLISH_MAX_SNAPSHOT_AGE_MS;
// verify signs its links to the private videos for this long.
const VERIFY_LINK_SECONDS = 10 * 60;
// The site's setting that signs the owner's preview links.
const PREVIEW_SECRET = 'STAGED_PREVIEW_SECRET';
// A call that never answered may still finish at the video host or the bucket a little later.
// Until this long after it was made, finding nothing of it is not proof that nothing was made.
const SETTLE_MS = 10 * 60 * 1000;
// The lock file, at the top of the output folder.
const LOCK_FILE = '.publish.lock';
const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OP_ID = new RegExp(`^(go-live|withdraw|takedown)-${UUID}$`);
const OP_KINDS = { 'go-live': GO_LIVE_PLAN_KIND, withdraw: WITHDRAWAL_KIND, takedown: TAKEDOWN_PLAN_KIND };

const folder = (op) => `publish/${op}`;
const planRel = (op) => `${folder(op)}/plan.json`;
const journalRel = (op) => `${folder(op)}/journal.jsonl`;
const newId = (opts) => (opts.newId ?? crypto.randomUUID)();
const newNonce = (opts) => (opts.newNonce ?? (() => crypto.randomBytes(16).toString('hex')))();
const fetchOf = (opts) => opts.fetchImpl ?? globalThis.fetch;
const writeJson = (batch, rel, value, opts) => writePrivateFile(batch, rel, `${JSON.stringify(value, null, 2)}\n`, opts);
const short = (id) => id.slice(0, 8);

function journal(batch, op, opts) {
  const rel = journalRel(op);
  return {
    entries: () => readJournal(batch, rel, opts),
    add: (entry) => appendJournal(batch, rel, entry, { ...opts, now: clockNow(opts) }),
  };
}

function clients(envFile, opts, { mux = true, storage = true } = {}) {
  const names = [...(mux ? [MUX_TOKEN_ID, MUX_TOKEN_SECRET] : []), ...(storage ? [SUPABASE_URL, SERVICE_KEY] : [])];
  const env = readEnvFile(envFile, names);
  const fetchImpl = fetchOf(opts);
  return {
    mux: mux ? muxClient({ tokenId: env[MUX_TOKEN_ID], tokenSecret: env[MUX_TOKEN_SECRET], fetchImpl }) : null,
    storage: storage ? storageClient({ supabaseUrl: env[SUPABASE_URL], serviceKey: env[SERVICE_KEY], fetchImpl }) : null,
  };
}

function refuseOld(createdAt, now, limit, what) {
  const age = now.getTime() - Date.parse(createdAt);
  if (!(age <= limit)) throw new Error(`this ${what} was planned ${Math.round(age / 60000)} minutes ago, past its ${limit / 60000}-minute limit. Take a new snapshot and plan again.`);
}

// One publishing command at a time. The lock is a file only one command can create ("wx"); it
// is removed when the command ends, however it ends. A command that is not async keeps
// throwing straight away when it refuses.
function takeLock(opts) {
  assertIgnored(opts);
  const root = outputRoot(opts);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, LOCK_FILE);
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let since = '';
    try {
      const held = JSON.parse(fs.readFileSync(file, 'utf8'));
      since = ` (process ${held.pid}, since ${held.at})`;
    } catch {
      since = '';
    }
    throw new Error(`another publishing command is running${since}. Wait for it to finish. If none is running, one stopped without cleaning up: remove ${file} and run this again.`);
  }
  try {
    fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: clockNow(opts).toISOString() })}\n`);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  return () => fs.rmSync(file, { force: true });
}

const locked = (command) => (argv, opts) => {
  const release = takeLock(opts);
  let result;
  try {
    result = command(argv, opts);
  } catch (error) {
    release();
    throw error;
  }
  if (result && typeof result.then === 'function') return result.finally(release);
  release();
  return result;
};

const changedPlan = (planFile) => new Error(`${planFile} changed after its dry run was proved. A plan is never edited: plan again.`);

// The dry run's proof, checked once and written down with the hashes of the plan and of the dry
// run it belongs to. The dry run on disk must be the one this plan writes. Later steps refuse a
// plan, or a dry run as the tools now write it, that differs from the one that was proved. A
// staging run proves each person's dry run on its own (person, name), and every proof in its
// journal must be of the plan as it is now.
function proveDryRun(batch, log, entries, proofText, { want, planSha256, planFile, drySql, sqlFile, person = null, name = null }, opts) {
  const drySha256 = sha256Hex(drySql);
  sameAsProved(entries, planSha256, planFile);
  const proved = lastEntry(entries, 'dry_run_ok', (entry) => person === null || entry.person === person);
  if (proved) {
    if (proved.dry_run_sha256 !== drySha256) throw new Error(`the tools now write a different ${sqlFile} from the one that was proved. Plan again.`);
    return;
  }
  const which = name === null ? 'the dry run' : `the dry run for ${name}`;
  if (proofText === undefined) throw new UsageError(`${which} is not proved yet: run ${sqlFile} through the connector and pass its error text with --proof`);
  let onDisk = null;
  try {
    onDisk = readPrivateFile(batch, sqlFile, opts).toString('utf8');
  } catch {
    onDisk = null;
  }
  if (onDisk !== drySql) throw new Error(`${sqlFile} is not the dry run this plan writes: it was changed or is missing. Plan again.`);
  if (readDryRunProof(proofText) !== want) {
    throw new Error(`that is not the proof ${name === null ? "this plan's dry run" : `the dry run for ${name}`} raises. Run ${sqlFile} again and pass the error text it ends with.`);
  }
  log.add({ event: 'dry_run_ok', ...(person === null ? {} : { person }), proof: want, plan_sha256: planSha256, dry_run_sha256: drySha256 });
}

// The plan must be the one whose dry runs were proved, when any was. Returns the last proof.
function sameAsProved(entries, planSha256, planFile) {
  if (entries.some((entry) => entry.event === 'dry_run_ok' && entry.plan_sha256 !== planSha256)) throw changedPlan(planFile);
  return lastEntry(entries, 'dry_run_ok');
}

function readBackArg(args) {
  const value = need(args, 'read-back');
  if (!isReadBack(value)) throw new UsageError('--read-back is the 64-character hex value in the read_back column');
  return value;
}

// An outside object is gone once the journal says it was deleted, or was already missing.
const gone = (entries, object) => entries.some((entry) => (entry.event === 'deleted' || entry.event === 'missing')
  && (object.playback_id ? entry.playback_id === object.playback_id : entry.name === object.name));

// Deletes video IDs and headshot files, writing each result down. Returns how many were deleted.
async function deleteObjects(objects, { log, api }) {
  let deleted = 0;
  const entries = log.entries();
  for (const object of objects) {
    if (gone(entries, object)) continue;
    const attempt = newAttemptId();
    const done = object.object === 'playback'
      ? await api.mux.deletePlaybackId(object.asset_id, object.playback_id)
      : await api.storage.remove(object.name);
    log.add({ event: done ? 'deleted' : 'missing', attempt, object: object.object, item_id: object.item_id, asset_id: object.asset_id ?? null, playback_id: object.playback_id ?? null, name: object.name ?? null });
    if (done) deleted += 1;
  }
  return deleted;
}

// What a withdrawn staged item leaves at the video host or in the bucket.
const outsideOf = (rows) => [
  ...rows.filter((row) => row.mux_playback_id).map((row) => ({ object: 'playback', item_id: row.id, asset_id: row.mux_asset_id, playback_id: row.mux_playback_id })),
  ...rows.filter((row) => row.headshot_path).map((row) => ({ object: 'headshot', item_id: row.id, name: row.headshot_path })),
];

// The snapshot a staging plan was made from, as it was then.
function planSnapshot(batch, plan, opts) {
  const text = readPrivateFile(batch, plan.snapshot.file, opts).toString('utf8');
  if (sha256Hex(text) !== plan.snapshot.sha256) throw new Error(`${plan.snapshot.file} changed after the plan was made`);
  return JSON.parse(text);
}

// The public video IDs that a staged or live row, or this run, already accounts for.
function knownPlaybackIds(snapshot, entries) {
  const ids = new Set();
  for (const row of snapshot.public_state.staged) if (row.status !== 'withdrawn' && row.mux_playback_id) ids.add(row.mux_playback_id);
  for (const row of snapshot.public_state.ledger) if (row.takedown_at === null && row.mux_playback_id) ids.add(row.mux_playback_id);
  for (const object of objectsOf(entries)) if (object.playback_id && object.state === 'created') ids.add(object.playback_id);
  return [...ids];
}

// ---------------------------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------------------------

function nextRunSequence(batch, date, opts) {
  const pattern = new RegExp(`^cv-stage-${date}-${batch}-(\\d{3})$`);
  let names = [];
  try {
    names = fs.readdirSync(resolveInBatch(batch, 'publish', opts));
  } catch {
    names = [];
  }
  const used = names.map((name) => pattern.exec(name)?.[1]).filter(Boolean).map(Number);
  return used.length === 0 ? 1 : Math.max(...used) + 1;
}

function readStagePlan(batch, run, opts) {
  if (!isRunId(run)) throw new UsageError('--run is not a staging run id (cv-stage-<date>-<batch>-<nnn>)');
  const { value, sha256 } = readBatchJson(batch, planRel(run), opts);
  return { plan: checkStagePlan(value), planSha256: sha256 };
}

// A person's files in a staging run are numbered by their place in the plan: dry-run-NN.sql,
// write-NN.sql and absence-NN.sql.
const personFile = (plan, participantId, kind) => `${folder(plan.run_id)}/${kind}-${String(plan.people.findIndex((person) => person.participant_id === participantId) + 1).padStart(2, '0')}.sql`;
const writeFileFor = (plan, participantId) => personFile(plan, participantId, 'write');
const dryRunFileFor = (plan, participantId) => personFile(plan, participantId, 'dry-run');

// The person stage-prepare takes next. Someone whose video IDs or headshot exist and whose write
// is not confirmed comes first: what is still missing of theirs is made, then their write is
// written again. Then the first in the plan who is neither staged nor undone. Null when none.
function nextPerson(plan, entries) {
  const settled = (participantId) => Boolean(lastEntry(entries, 'written', (entry) => entry.person === participantId)
    || lastEntry(entries, 'absent', (entry) => entry.person === participantId));
  const open = objectsOf(entries).filter((object) => object.person && !settled(object.person) && ['unanswered', 'created'].includes(object.state));
  return open.length > 0 ? planPerson(plan, open[0].person) : (plan.people.find((entry) => !settled(entry.participant_id)) ?? null);
}

// What to run for that person: their dry run first, unless it is proved already.
function nextPersonLines(batch, plan, person, entries, opts) {
  const prepare = `stage-prepare --batch ${batch} --run ${plan.run_id} --env-file <portal env file>`;
  if (lastEntry(entries, 'dry_run_ok', (entry) => entry.person === person.participant_id)) return [`  next: ${prepare}`];
  return [
    `  next: run ${resolveInBatch(batch, dryRunFileFor(plan, person.participant_id), opts)} through the connector, the dry run for ${person.name}. It must fail with an error that starts "cv-dry-run-ok".`,
    `  then: ${prepare} --proof "<that error text>"`,
  ];
}

function stagePlanCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'staged-by', 'sequence'] });
  const batch = need(args, 'batch');
  const stagedBy = need(args, 'staged-by');
  if (args.sequence !== undefined && !/^[1-9]\d{0,2}$/.test(args.sequence)) throw new UsageError('--sequence must be a whole number from 1 to 999');
  const files = loadPacketFiles(batch, opts);
  const now = clockNow(opts);
  requireFreshSnapshot(files.snapshot.doc, now);
  const evaluation = judge(files, now);
  const content = stagingContent({
    evaluation,
    snapshot: files.snapshot.doc,
    inputs: files.inputs.inputs,
    proposals: files.proposals.value,
    transcripts: files.transcripts.value,
    headshots: files.headshots.value,
    batchId: batch,
  });
  if (content.problems.length > 0) throw new Error(`the proposals are not ready to stage:\n  ${content.problems.join('\n  ')}`);

  const date = ET_DATE.format(now);
  const runId = makeRunId({ date, batchId: batch, sequence: args.sequence === undefined ? nextRunSequence(batch, date, opts) : Number(args.sequence) });
  if (existsInBatch(batch, folder(runId), opts)) throw new Error(`${folder(runId)} already exists. A plan is never written over.`);

  // The public copy of each headshot that waits on staging: re-encoded, with nothing but the
  // picture left in it, under a new random name.
  const reencode = opts.reencode ?? reencodeHeadshot;
  const made = {};
  const publicHeadshots = {};
  for (const person of content.people) {
    if (!person.shot) continue;
    const saved = files.headshots.value[person.participant_id];
    const original = readPrivateFile(batch, saved.image, opts);
    if (sha256Bytes(original) !== person.shot.asset.sha256) throw new Error('a saved headshot no longer matches its recorded hash. Run assets again.');
    const copy = reencode(resolveInBatch(batch, saved.image, opts));
    const name = `${newId(opts)}.jpg`;
    made[person.participant_id] = copy.bytes;
    publicHeadshots[person.participant_id] = {
      name,
      file: `${folder(runId)}/headshots/${name}`,
      sha256: copy.sha256,
      bytes: copy.bytes.length,
      width: copy.width,
      height: copy.height,
      quality: copy.quality,
      source_sha256: copy.source_sha256,
      source_had_location: copy.source_had_location,
    };
  }

  const plan = buildStagePlan({
    content,
    snapshot: files.snapshot.doc,
    snapshotFile: files.snapshot.file,
    snapshotSha256: files.snapshot.sha256,
    batchId: batch,
    runId,
    stagedBy,
    createdAt: now.toISOString(),
    newId: () => newId(opts),
    nonce: newNonce(opts),
    publicHeadshots,
  });
  for (const skipped of plan.skipped_people) {
    console.log(`left out: ${skipped.name}: ${skipped.why}${skipped.details.length > 0 ? ` (${skipped.details.join('; ')})` : ''}`);
  }
  if (plan.people.length === 0) throw new Error('nothing to stage, so no plan was written');

  for (const person of plan.people) {
    for (const item of person.items.filter((entry) => entry.item_kind === 'headshot')) {
      writePrivateFile(batch, item.file, made[person.participant_id], opts);
    }
  }
  const dryRuns = plan.people.map((person) => [dryRunFileFor(plan, person.participant_id), stageDryRunSql(plan, person.participant_id).sql]);
  writeJson(batch, planRel(runId), plan, opts);
  for (const [file, sql] of dryRuns) writePrivateFile(batch, file, sql, opts);

  const items = plan.people.flatMap((person) => person.items);
  const count = (kind) => items.filter((item) => item.item_kind === kind).length;
  console.log(`staging run ${runId} planned`);
  console.log(`  ${people(plan.people.length)}: ${plural(count('profile'), 'profile')}, ${plural(count('headshot'), 'headshot')}, ${plural(count('clip'), 'clip')}, ${plural(count('quote'), 'quote')}`);
  for (const person of plan.people) {
    for (const skipped of person.skipped) console.log(`  ${person.name}: ${skipped.what} left out (${skipped.why})`);
    for (const note of person.notes) console.log(`  ${person.name}: ${note}`);
  }
  for (const line of nextPersonLines(batch, plan, plan.people[0], [], opts)) console.log(line);
}

async function stagePrepareCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'run', 'env-file', 'proof'] });
  const batch = need(args, 'batch');
  const { plan, planSha256 } = readStagePlan(batch, need(args, 'run'), opts);
  const now = clockNow(opts);
  refuseOld(plan.created_at, now, STAGE_PLAN_MAX_AGE_MS, 'staging run');
  const log = journal(batch, plan.run_id, opts);
  const before = log.entries();
  sameAsProved(before, planSha256, planRel(plan.run_id));
  const person = nextPerson(plan, before);
  if (!person) {
    console.log(`everyone in ${plan.run_id} is staged or undone`);
    return;
  }
  // Their own dry run, proved before anything is made for them (decision 24).
  const dry = stageDryRunSql(plan, person.participant_id);
  proveDryRun(batch, log, before, args.proof, {
    want: dry.proof,
    planSha256,
    planFile: planRel(plan.run_id),
    drySql: dry.sql,
    sqlFile: dryRunFileFor(plan, person.participant_id),
    person: person.participant_id,
    name: person.name,
  }, opts);

  const entries = log.entries();
  const mine = objectsOf(entries).filter((object) => object.person === person.participant_id);
  if (mine.some((object) => object.state === 'unanswered')) {
    throw new Error(`a call made for ${person.name} never answered. Run stage-undo --run ${plan.run_id} --person ${person.participant_id} first.`);
  }
  const made = new Map(mine.filter((object) => object.state === 'created').map((object) => [object.item_id, object]));
  const earlier = made.size;
  const clips = person.items.filter((item) => item.item_kind === 'clip' && !made.has(item.id));
  const shots = person.items.filter((item) => item.item_kind === 'headshot' && !made.has(item.id));

  if (clips.length + shots.length > 0) {
    const api = clients(need(args, 'env-file'), opts);
    const snapshot = planSnapshot(batch, plan, opts);
    const known = knownPlaybackIds(snapshot, entries);
    const nothing = earlier > 0 ? 'Nothing more was made' : 'Nothing was made';
    // Everything still to make is checked before anything is made.
    for (const item of clips) {
      const problems = assetProblems(await api.mux.getAsset(item.mux_asset_id), { assetId: item.mux_asset_id, signedPlaybackId: item.signed_playback_id, known });
      if (problems.length > 0) throw new Error(`"${item.title}": ${problems.join('; ')}. ${nothing} for ${person.name}.`);
    }
    const bytes = {};
    for (const item of shots) {
      bytes[item.id] = readPrivateFile(batch, item.file, opts);
      if (sha256Bytes(bytes[item.id]) !== item.content_sha256) throw new Error(`the public headshot copy for ${person.name} changed after the plan was made. ${nothing}.`);
    }

    const undo = `stage-undo --batch ${batch} --run ${plan.run_id} --person ${person.participant_id} --env-file <portal env file>`;
    for (const item of clips) {
      const attempt = newAttemptId();
      log.add({ event: 'intent', attempt, object: 'playback', person: person.participant_id, item_id: item.id, asset_id: item.mux_asset_id });
      let playbackId;
      try {
        playbackId = await api.mux.createPublicPlaybackId(item.mux_asset_id);
      } catch (error) {
        throw new Error(`${error.message}. Whether a video ID was made is not known: run ${undo}`);
      }
      log.add({ event: 'created', attempt, playback_id: playbackId });
      made.set(item.id, { object: 'playback', item_id: item.id, playback_id: playbackId });
    }
    for (const item of shots) {
      const attempt = newAttemptId();
      log.add({ event: 'intent', attempt, object: 'headshot', person: person.participant_id, item_id: item.id, name: item.headshot_path });
      try {
        await api.storage.upload(item.headshot_path, bytes[item.id]);
      } catch (error) {
        throw new Error(`${error.message}. Whether the file was stored is not known: run ${undo}`);
      }
      log.add({ event: 'created', attempt, name: item.headshot_path });
      made.set(item.id, { object: 'headshot', item_id: item.id, name: item.headshot_path });
    }
  }
  const playbacks = Object.fromEntries([...made.values()].filter((object) => object.object === 'playback').map((object) => [object.item_id, object.playback_id]));
  const file = writePrivateFile(batch, writeFileFor(plan, person.participant_id), stageWriteSql(plan, person.participant_id, playbacks).sql, opts);
  const confirmLine = `stage-confirm --batch ${batch} --run ${plan.run_id} --person ${person.participant_id} --read-back <read_back>`;
  if (earlier > 0 && clips.length + shots.length === 0) {
    console.log(`${person.name}: made earlier and not confirmed yet. Run ${file}, then ${confirmLine}`);
    return;
  }
  console.log(`${person.name}: ${plural(clips.length, 'public video ID')} made, ${plural(shots.length, 'headshot')} stored${earlier > 0 ? `, the rest made earlier (${earlier})` : ''}`);
  console.log(`  next: run ${file} through the connector, then:`);
  console.log(`  ${confirmLine}`);
}

function stageConfirmCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'run', 'person', 'read-back'] });
  const batch = need(args, 'batch');
  const { plan, planSha256 } = readStagePlan(batch, need(args, 'run'), opts);
  const person = planPerson(plan, need(args, 'person'));
  const readBack = readBackArg(args);
  const log = journal(batch, plan.run_id, opts);
  const entries = log.entries();
  sameAsProved(entries, planSha256, planRel(plan.run_id));
  if (!lastEntry(entries, 'dry_run_ok', (entry) => entry.person === person.participant_id)) throw new Error(`${plan.run_id} was never prepared for ${person.name}`);
  if (lastEntry(entries, 'written', (entry) => entry.person === person.participant_id)) {
    console.log(`${person.name} was confirmed already`);
    return;
  }
  if (lastEntry(entries, 'absent', (entry) => entry.person === person.participant_id)) throw new Error(`${person.name} was undone in this run`);
  const made = objectsOf(entries).filter((object) => object.person === person.participant_id && object.state === 'created');
  const playbacks = Object.fromEntries(made.filter((object) => object.object === 'playback').map((object) => [object.item_id, object.playback_id]));
  const { expected } = stageWriteSql(plan, person.participant_id, playbacks);
  if (readBack !== expected) {
    throw new Error('the read-back is not what the plan says. Nothing is confirmed. If the write failed, run stage-undo: it checks first that nothing of theirs was written, then removes what was made.');
  }
  log.add({ event: 'written', person: person.participant_id, read_back: readBack });
  const after = log.entries();
  const left = plan.people.filter((entry) => !lastEntry(after, 'written', (e) => e.person === entry.participant_id)
    && !lastEntry(after, 'absent', (e) => e.person === entry.participant_id));
  console.log(`${person.name} is staged: ${person.items.map((item) => item.item_kind).join(', ')}`);
  if (left.length === 0) {
    console.log(`  everyone in ${plan.run_id} is staged; the private preview shows them`);
    return;
  }
  console.log(`  ${people(left.length)} to go`);
  for (const line of nextPersonLines(batch, plan, nextPerson(plan, after), after, opts)) console.log(line);
}

async function stageUndoCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'run', 'person', 'env-file', 'absent'] });
  const batch = need(args, 'batch');
  const { plan, planSha256 } = readStagePlan(batch, need(args, 'run'), opts);
  const person = planPerson(plan, need(args, 'person'));
  const log = journal(batch, plan.run_id, opts);
  const entries = log.entries();
  sameAsProved(entries, planSha256, planRel(plan.run_id));
  if (lastEntry(entries, 'written', (entry) => entry.person === person.participant_id)) {
    throw new Error(`${person.name}'s write was confirmed. To take it back, withdraw the staged items (withdraw-plan).`);
  }
  const { sql, expected } = stageAbsenceSql(plan, person.participant_id);
  if (args.absent === undefined) {
    const file = writePrivateFile(batch, personFile(plan, person.participant_id, 'absence'), sql, opts);
    console.log(`run ${file} through the connector, then pass its read_back value with --absent`);
    return;
  }
  if (!isReadBack(args.absent)) throw new UsageError('--absent is the 64-character hex value in the read_back column');
  if (args.absent !== expected) {
    throw new Error(`rows of ${person.name}'s from this run are in the table, so the write went through. Confirm it with stage-confirm instead.`);
  }
  if (!lastEntry(entries, 'absent', (entry) => entry.person === person.participant_id)) log.add({ event: 'absent', person: person.participant_id });

  const objects = objectsOf(entries).filter((object) => object.person === person.participant_id && ['created', 'unanswered'].includes(object.state));
  if (objects.length === 0) {
    console.log(`${person.name}: nothing was made, so nothing to remove`);
    return;
  }
  const api = clients(need(args, 'env-file'), opts);
  const known = knownPlaybackIds(planSnapshot(batch, plan, opts), entries);
  const nowMs = clockNow(opts).getTime();
  const madeAt = (attempt) => Date.parse(lastEntry(entries, 'intent', (entry) => entry.attempt === attempt)?.at ?? '');
  // A call that never answered and found nothing yet may still finish: it stays open until
  // SETTLE_MS after it was made, and the undo is run again then.
  const mayStillFinish = (object) => object.state === 'unanswered' && !(nowMs - madeAt(object.attempt) >= SETTLE_MS);
  const waiting = [];
  let removed = 0;
  for (const object of objects) {
    if (object.object === 'headshot') {
      const done = await api.storage.remove(object.name);
      if (!done && mayStillFinish(object)) {
        waiting.push(object);
        continue;
      }
      log.add({ event: done ? 'deleted' : 'missing', attempt: object.attempt, object: 'headshot', name: object.name });
      removed += done ? 1 : 0;
      continue;
    }
    // A video ID whose call never answered is found on the asset: a public one nothing accounts for.
    const ids = object.playback_id
      ? [object.playback_id]
      : ((await api.mux.getAsset(object.asset_id))?.playback_ids ?? [])
        .filter((entry) => entry.policy === 'public' && !known.includes(entry.id)).map((entry) => entry.id);
    if (ids.length === 0) {
      if (mayStillFinish(object)) {
        waiting.push(object);
        continue;
      }
      log.add({ event: 'missing', attempt: object.attempt, object: 'playback', asset_id: object.asset_id, playback_id: null });
    }
    for (const playbackId of ids) {
      const done = await api.mux.deletePlaybackId(object.asset_id, playbackId);
      log.add({ event: done ? 'deleted' : 'missing', attempt: object.attempt, object: 'playback', asset_id: object.asset_id, playback_id: playbackId });
      removed += done ? 1 : 0;
    }
  }
  if (waiting.length > 0) {
    const after = new Date(Math.max(...waiting.map((object) => madeAt(object.attempt))) + SETTLE_MS).toISOString();
    console.log(`${person.name}: ${plural(removed, 'outside object')} removed so far`);
    throw new Error(`${plural(waiting.length, 'call')} that never answered may still finish, and nothing of it is there yet. Run this undo again after ${after}.`);
  }
  console.log(`${person.name}: undone; ${plural(removed, 'outside object')} removed`);
}

// ---------------------------------------------------------------------------------------------
// The go-live, withdrawals and takedowns
// ---------------------------------------------------------------------------------------------

function readOp(batch, op, opts) {
  const found = OP_ID.exec(op ?? '');
  if (!found) throw new UsageError('--op is an operation id (go-live-<id>, withdraw-<id> or takedown-<id>)');
  const { value: plan, sha256: planSha256 } = readBatchJson(batch, planRel(op), opts);
  const kind = found[1];
  if (plan?.kind !== OP_KINDS[kind]) throw new Error(`${planRel(op)} is not a ${kind} plan`);
  if (kind === 'go-live') checkGoLivePlan(plan);
  if (kind === 'takedown') checkTakedownPlan(plan);
  if (kind === 'withdraw' && (!Array.isArray(plan.items) || plan.items.length === 0)) throw new Error('the withdrawal plan is incomplete');
  return { kind, plan, planSha256 };
}

function opSql(kind, plan, dryRun) {
  if (kind === 'go-live') return goLiveSql(plan, { dryRun });
  if (kind === 'withdraw') return withdrawalSql(plan, { dryRun });
  return takedownSql(plan, { dryRun });
}

function writeOpPlan(batch, op, kind, plan, opts) {
  if (existsInBatch(batch, folder(op), opts)) throw new Error(`${folder(op)} already exists`);
  const dry = opSql(kind, plan, true);
  writeJson(batch, planRel(op), plan, opts);
  const file = writePrivateFile(batch, `${folder(op)}/dry-run.sql`, dry.sql, opts);
  console.log(`  next: run ${file} through the connector. It must fail with an error that starts "cv-dry-run-ok".`);
  console.log(`  then: prepare --batch ${batch} --op ${op} --proof "<that error text>"${kind === 'takedown' ? ' --env-file <portal env file>' : ''}`);
}

function goLiveBriefCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch'] });
  const batch = need(args, 'batch');
  const snapshot = loadSnapshot(batch, opts);
  const brief = goLiveBrief({ snapshot: snapshot.doc, inputs: loadInputs(opts).inputs, now: clockNow(opts) });
  const file = writePrivateFile(batch, `go-live-brief-${captureLabel(snapshot.doc)}.md`, brief.text, opts);
  console.log(`brief written: ${file}`);
  console.log(`  ${plural(brief.goes, 'item')} would go live with a yes, ${brief.stays} would stay staged`);
  if (brief.reviewsOpen > 0) console.log(`  ${people(brief.reviewsOpen)} still in review (decision 40): everything of theirs stays staged`);
}

function goLivePlanCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'approved-by', 'approved-at', 'words-file', 'run-by'], lists: ['hold'] });
  const batch = need(args, 'batch');
  let words;
  try {
    words = fs.readFileSync(need(args, 'words-file'), 'utf8').trim();
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new Error('the words file could not be read');
  }
  const snapshot = loadSnapshot(batch, opts);
  const runBy = need(args, 'run-by');
  const goLiveId = newId(opts);
  const plan = buildGoLive({
    snapshot: snapshot.doc,
    snapshotSha256: snapshot.sha256,
    inputs: loadInputs(opts).inputs,
    now: clockNow(opts),
    approvedBy: need(args, 'approved-by'),
    approvedWords: words,
    approvedAt: need(args, 'approved-at'),
    recordedBy: runBy,
    publishedBy: runBy,
    holds: args.hold,
    goLiveId,
    nonce: newNonce(opts),
  });
  const op = `go-live-${goLiveId}`;
  const name = (id) => plan.names[id] ?? short(id);
  console.log(`go-live ${op} planned: ${plural(plan.expected.profiles, 'profile')}, ${plural(plan.expected.headshots, 'headshot')}, ${plural(plan.expected.clips, 'clip')}, ${plural(plan.expected.quotes, 'quote')}`);
  // A clip by its title, a quote by its words.
  const what = (item) => `${item.item_kind}${item.title ? ` "${item.title}"` : item.quote_text ? ` "${item.quote_text}"` : ''}`;
  for (const item of plan.held) console.log(`  held, to be withdrawn: ${name(item.participant_id)}, ${what(item)}`);
  for (const item of plan.stays) console.log(`  stays staged: ${name(item.participant_id)}, ${what(item)}: ${item.why.join('; ')}`);
  writeOpPlan(batch, op, 'go-live', plan, opts);
}

function withdrawPlanCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'reason', 'by'], lists: ['item'] });
  const batch = need(args, 'batch');
  if (args.item.length === 0) throw new UsageError('name at least one staged item with --item');
  for (const item of args.item) if (!isUuid(item)) throw new UsageError(`--item ${item} is not a staged item id`);
  const snapshot = loadSnapshot(batch, opts);
  const id = newId(opts);
  const plan = buildWithdrawal({
    snapshot: snapshot.doc,
    snapshotSha256: snapshot.sha256,
    itemIds: args.item,
    reason: need(args, 'reason'),
    by: need(args, 'by'),
    withdrawalId: id,
    nonce: newNonce(opts),
    createdAt: clockNow(opts).toISOString(),
  });
  console.log(`withdrawal withdraw-${id} planned: ${plural(plan.items.length, 'staged item')}`);
  for (const note of plan.notes) console.log(`  note: ${note}`);
  writeOpPlan(batch, `withdraw-${id}`, 'withdraw', plan, opts);
}

function takedownPlanCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'person', 'clip', 'headshot', 'quote', 'reason', 'by'] });
  const batch = need(args, 'batch');
  const named = ['person', 'clip', 'headshot', 'quote'].filter((key) => args[key] !== undefined);
  if (named.length !== 1) throw new UsageError('name exactly one of --person, --clip, --headshot or --quote');
  const files = { snapshot: loadSnapshot(batch, opts), inputs: loadInputs(opts) };
  const now = clockNow(opts);
  const names = Object.fromEntries(judge(files, now).people.map((item) => [item.participant_id, item.name]));
  const id = newId(opts);
  const plan = buildTakedown({
    snapshot: files.snapshot.doc,
    snapshotSha256: files.snapshot.sha256,
    target: { [named[0]]: args[named[0]] },
    reason: need(args, 'reason'),
    by: need(args, 'by'),
    takedownId: id,
    nonce: newNonce(opts),
    now,
    names,
  });
  const name = (participantId) => plan.names[participantId] ?? (participantId ? short(participantId) : 'nobody on record');
  const subject = plan.target.person ?? plan.target.headshot ?? null;
  console.log(`takedown takedown-${id} planned (reason: ${plan.reason})`);
  for (const clip of plan.clips) {
    const whose = subject && clip.participant_id !== subject ? `${name(clip.participant_id)}'s, with ${name(subject)} on camera` : name(clip.participant_id);
    console.log(`  clip "${clip.title ?? clip.format_id}" (${whose})`);
  }
  for (const shot of plan.headshots) console.log(`  headshot of ${name(shot.participant_id)}`);
  for (const quote of plan.quotes) console.log(`  quote of ${name(quote.participant_id)}${quote.quote_text ? `: "${quote.quote_text}"` : ''}${quote.public_row ? '' : ' (no public row left)'}`);
  for (const leader of plan.leaders) {
    const keys = Object.keys(leader.restore);
    if (keys.length > 0) console.log(`  profile row put back: ${keys.join(', ')}`);
  }
  if (plan.staged.length > 0) console.log(`  withdrawn with it: ${plural(plan.staged.length, 'staged item')}`);
  for (const note of plan.notes) console.log(`  note: ${note}`);
  writeOpPlan(batch, `takedown-${id}`, 'takedown', plan, opts);
}

async function prepareCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'op', 'proof', 'env-file'] });
  const batch = need(args, 'batch');
  const op = need(args, 'op');
  const { kind, plan, planSha256 } = readOp(batch, op, opts);
  const log = journal(batch, op, opts);
  if (lastEntry(log.entries(), 'written')) throw new Error(`${op} is written and confirmed already`);
  refuseOld(plan.created_at, clockNow(opts), OP_PLAN_MAX_AGE_MS, kind);
  const dry = opSql(kind, plan, true);
  proveDryRun(batch, log, log.entries(), args.proof, {
    want: dry.proof, planSha256, planFile: planRel(op), drySql: dry.sql, sqlFile: `${folder(op)}/dry-run.sql`,
  }, opts);

  if (kind === 'takedown') {
    // The live clips stop playing before anything else changes.
    const before = takedownObjects(plan).before;
    if (before.length > 0) {
      const removed = await deleteObjects(before, { log, api: clients(need(args, 'env-file'), opts, { storage: false }) });
      console.log(`  ${plural(removed, 'public video ID')} deleted at the video host`);
    }
  }
  const file = writePrivateFile(batch, `${folder(op)}/write.sql`, opSql(kind, plan, false).sql, opts);
  console.log(`next: run ${file} through the connector, then: confirm --batch ${batch} --op ${op} --read-back <read_back>`);
}

async function confirmCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'op', 'read-back', 'env-file'] });
  const batch = need(args, 'batch');
  const op = need(args, 'op');
  const { kind, plan, planSha256 } = readOp(batch, op, opts);
  const readBack = readBackArg(args);
  const log = journal(batch, op, opts);
  if (!sameAsProved(log.entries(), planSha256, planRel(op))) throw new Error(`${op} was never prepared`);
  if (!lastEntry(log.entries(), 'written')) {
    if (readBack !== opSql(kind, plan, false).expected) {
      throw new Error('the read-back is not what the plan says. Nothing is confirmed; look at the tables before doing anything else.');
    }
    log.add({ event: 'written', read_back: readBack });
  }

  const after = kind === 'go-live' ? outsideOf(plan.held) : kind === 'withdraw' ? outsideOf(plan.items) : takedownObjects(plan).after;
  const pending = after.filter((object) => !gone(log.entries(), object));
  if (pending.length > 0) {
    if (args['env-file'] === undefined) throw new UsageError(`--env-file is needed to remove ${plural(pending.length, 'outside object')}`);
    const removed = await deleteObjects(pending, { log, api: clients(args['env-file'], opts) });
    console.log(`  ${plural(removed, 'outside object')} removed`);
  }
  if (kind === 'go-live') {
    console.log(`go-live confirmed: ${plural(plan.expected.profiles, 'profile')}, ${plural(plan.expected.headshots, 'headshot')}, ${plural(plan.expected.clips, 'clip')}, ${plural(plan.expected.quotes, 'quote')} published${plan.held.length > 0 ? `; ${plan.held.length} held and withdrawn` : ''}`);
  } else if (kind === 'withdraw') {
    console.log(`withdrawal confirmed: ${plural(plan.items.length, 'staged item')} withdrawn`);
  } else {
    console.log(`takedown confirmed: ${plural(plan.clips.length, 'clip')}, ${plural(plan.headshots.length, 'headshot')}, ${plural(plan.quotes.length, 'quote')} taken down${plan.staged.length > 0 ? `, ${plural(plan.staged.length, 'staged item')} withdrawn` : ''}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Checking: verify and audit
// ---------------------------------------------------------------------------------------------

// The snapshot an operation was planned from, found by its hash among the batch's snapshots.
function opSnapshot(batch, plan, opts) {
  const dir = batchDir(batch, opts);
  const names = fs.readdirSync(dir).filter((name) => /^snapshot-\d{8}T\d{6}Z\.json$/.test(name)).sort().reverse();
  for (const name of names) {
    const text = readPrivateFile(batch, name, opts).toString('utf8');
    if (sha256Hex(text) === plan.snapshot?.sha256) return JSON.parse(text);
  }
  throw new Error(`the snapshot this operation was planned from is no longer in ${dir}`);
}

const timeLabel = (now) => now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

async function verifyCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'op', 'site', 'env-file'] });
  const batch = need(args, 'batch');
  const op = need(args, 'op');
  const site = siteOrigin(need(args, 'site'));
  const { kind, plan } = readOp(batch, op, opts);
  if (!lastEntry(journal(batch, op, opts).entries(), 'written')) throw new Error(`${op} is not confirmed yet. Run verify after confirm.`);
  const snapshot = opSnapshot(batch, plan, opts);
  const env = readEnvFile(need(args, 'env-file'), [SUPABASE_URL, MUX_KEY_ID, MUX_PRIVATE_KEY]);
  const privateKey = decodeSigningKey(env[MUX_PRIVATE_KEY]);
  const now = clockNow(opts);
  const { checks, notes } = verifyChecks({ kind, plan, snapshot, site, storageOrigin: storageOrigin(env[SUPABASE_URL]) });
  const results = await runChecks(checks, {
    fetchImpl: fetchOf(opts),
    sign: (playbackId) => previewLinks({ playbackId, keyId: env[MUX_KEY_ID], privateKey, now, ttlSeconds: VERIFY_LINK_SECONDS }).stream,
  });
  const lines = [...results.map(resultLine), ...notes.map((note) => `note      ${note}`)];
  const failed = results.filter((result) => result.outcome === 'fail').length;
  const open = results.filter((result) => result.outcome === 'unchecked').length;
  const summary = `verify ${op} on ${site}: ${results.length - failed - open} ok, ${failed} failed, ${open} not checked`;
  const file = writePrivateFile(batch, `${folder(op)}/verify-${timeLabel(now)}.txt`, `${summary}\n${lines.join('\n')}\n`, opts);
  for (const line of lines) console.log(line);
  console.log(summary);
  if (failed > 0) {
    throw new Error(`${plural(failed, 'check')} failed (saved in ${file}). Pages can be cached for up to an hour: redeploy, then run verify again. If it still fails, look at the page itself.`);
  }
  if (open > 0) throw new Error(`${plural(open, 'check')} got no clear answer (saved in ${file}). Run verify again.`);
}

async function auditCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'env-file'] });
  const batch = need(args, 'batch');
  const files = { snapshot: loadSnapshot(batch, opts), inputs: loadInputs(opts) };
  const snapshot = files.snapshot.doc;
  const now = clockNow(opts);
  requireFreshSnapshot(snapshot, now);
  const evaluation = judge(files, now);
  const api = clients(need(args, 'env-file'), opts);
  const assets = {};
  for (const assetId of auditAssetIds(snapshot)) assets[assetId] = await api.mux.getAsset(assetId);
  const result = auditFindings({ snapshot, evaluation, assets, files: await api.storage.list() });
  const report = auditReport(result, { capturedAt: snapshot.captured_at, auditedAt: now.toISOString() });
  const file = writePrivateFile(batch, `audit-${captureLabel(snapshot)}.md`, report, opts);
  for (const finding of result.findings) console.log(`${finding.what}: ${finding.detail}`);
  console.log(`audit: ${plural(result.findings.length, 'finding')}, saved in ${file}. Nothing was changed.`);
  if (result.findings.length > 0) {
    throw new Error(`the audit found ${plural(result.findings.length, 'problem')}. Each one is for the owner to decide: a takedown, a withdrawal, or a fix by hand (see the runbook).`);
  }
}

// The preview's key in the database (decision 37, G8): the SHA-256 of the site's
// STAGED_PREVIEW_SECRET, read from a local env file, or --off to remove it. Without --read-back it
// writes the SQL to run through the connector; with it, it checks what the connector returned.
// Neither the secret nor its hash is printed.
function previewAccessCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'env-file', 'set-by', 'read-back'], flags: ['off'] });
  const batch = need(args, 'batch');
  const off = args.off === true;
  if (off && (args['env-file'] !== undefined || args['set-by'] !== undefined)) throw new UsageError('--off takes neither --env-file nor --set-by');
  const secret = off ? null : readEnvFile(need(args, 'env-file'), [PREVIEW_SECRET])[PREVIEW_SECRET];
  const { sql, expected } = previewAccessSql({ secret, setBy: off ? null : need(args, 'set-by'), off });
  const again = `preview-access --batch ${batch} ${off ? '--off' : '--env-file <the same file> --set-by <the same name>'} --read-back <read_back>`;
  if (args['read-back'] === undefined) {
    const file = writePrivateFile(batch, `preview-access-${off ? 'off-' : ''}${timeLabel(clockNow(opts))}.sql`, sql, opts);
    console.log(`next: run ${file} through the connector, then: ${again}`);
    return;
  }
  if (readBackArg(args) !== expected) {
    throw new Error(off
      ? 'the read-back is not that of an empty table, so the preview is not off. Look at the table before doing anything else.'
      : `the read-back is not what this ${PREVIEW_SECRET} gives, so the key in the database is not this one. Write the SQL again and run it.`);
  }
  console.log(off
    ? 'the preview is off: no preview link opens the staged site until a key is set again'
    : `the preview key is set: links signed with this ${PREVIEW_SECRET} open the staged site, and links signed with an earlier one no longer do`);
}

// How long a leader's link lasts unless --days says otherwise: their three days to look, with
// room for an email read late (decision 40).
export const LEADER_LINK_DAYS = 7;
const PAGE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// The profile row someone's staged items sit under, from the batch's latest snapshot, for a link
// that shows them their own page. Refuses when nothing of theirs is staged, since their link would
// show only the live site, or when their items sit under more than one row.
export function stagedLeaderOf(snapshot, participantId, now) {
  if (!isUuid(participantId)) throw new UsageError('--person is their participant id, as the inputs file keys them');
  requireFreshSnapshot(snapshot, now);
  const staged = stagedNow(snapshot);
  const rows = staged.filter((row) => row.participant_id === participantId);
  if (rows.length === 0) {
    throw new Error('nothing of theirs is staged in the latest snapshot, so their link would show only the live site. Stage their items and save a snapshot first.');
  }
  const leaderIds = [...new Set(rows.map((row) => row.leader_id))];
  if (leaderIds.length !== 1) throw new Error('their staged items sit under more than one profile row. Look at the staging before sending them a link.');
  // The site keeps a leader's preview to their profile row, so anyone else's items under it would show.
  if (staged.some((row) => row.leader_id === leaderIds[0] && row.participant_id !== participantId)) {
    throw new Error('their profile row also holds someone else\'s staged items, which their link would show. Look at the staging before sending them a link.');
  }
  const leader = snapshot.site.leaders.find((row) => row.id === leaderIds[0]);
  if (!leader || typeof leader.slug !== 'string' || !PAGE_SLUG.test(leader.slug)) {
    throw new Error('their profile row has no usable web address (slug) in the snapshot, so their link could not open their page');
  }
  const pageStaged = rows.some((row) => row.item_kind === 'profile' && row.leader_values?.visibility === 'public');
  if (leader.visibility !== 'public' && !pageStaged) {
    throw new Error('their page is not public and no public profile of theirs is staged, so their link would open on a missing page. Stage their profile first.');
  }
  return { id: leader.id, slug: leader.slug };
}

// A private preview link (decisions 37 and 40): the site's /api/preview address with an expiry,
// who it is for, and a signature over both made with the site's STAGED_PREVIEW_SECRET, read from a
// local env file. Without --person it is for the owner and the second reviewer, shows everything
// staged, and lasts 3 days unless --days says otherwise. With --person it is for that one leader:
// it shows the live site with their own staged items and nothing else staged, opens on their page,
// and lasts 7 days. Whoever holds a link sees what it shows until it expires (at most 14 days) or
// the setting changes, so it is saved to a private file in the batch folder and never printed.
async function previewLinkCommand(argv, opts) {
  const args = parseArgs(argv, { values: ['batch', 'site', 'env-file', 'days', 'person'] });
  const batch = need(args, 'batch');
  const site = siteOrigin(need(args, 'site'));
  if (args.days !== undefined && !/^(?:[1-9]|1[0-4])$/.test(args.days)) throw new UsageError('--days is a whole number from 1 to 14');
  const now = clockNow(opts);
  const leader = args.person === undefined ? null : stagedLeaderOf(loadSnapshot(batch, opts).doc, args.person, now);
  const days = args.days !== undefined ? Number(args.days) : leader ? LEADER_LINK_DAYS : 3;
  const secret = readEnvFile(need(args, 'env-file'), [PREVIEW_SECRET])[PREVIEW_SECRET];
  const audience = leader ? { kind: 'leader', leaderId: leader.id } : { kind: 'all' };
  const signed = await signPreviewLink(secret, now.getTime() + days * DAY_MS, now.getTime(), audience);
  const query = new URLSearchParams(leader ? { ...signed, to: `/leaders/${leader.slug}` } : signed);
  const name = leader ? `preview-link-${timeLabel(now)}-${leader.slug}.txt` : `preview-link-${timeLabel(now)}.txt`;
  const file = writePrivateFile(batch, name, `${site}/api/preview?${query}\n`, opts);
  console.log(`preview link saved in ${file}; it works until ${new Date(Number(signed.exp)).toISOString()}`);
  if (leader) {
    console.log(`  for one leader: it opens on /leaders/${leader.slug} and shows their own staged items, and nothing else staged.`);
    console.log(`  it goes in the email the owner approves (decision 40). Changing ${PREVIEW_SECRET} on the site ends it, with every other link.`);
  } else {
    console.log(`  for the owner and the second reviewer: whoever holds it sees everything staged. Changing ${PREVIEW_SECRET} on the site ends it.`);
  }
  console.log('  after each deploy of the site, open it again.');
}

export const PUBLISH_COMMANDS = {
  'stage-plan': stagePlanCommand,
  'stage-prepare': locked(stagePrepareCommand),
  'stage-confirm': locked(stageConfirmCommand),
  'stage-undo': locked(stageUndoCommand),
  'go-live-brief': goLiveBriefCommand,
  'go-live-plan': goLivePlanCommand,
  'withdraw-plan': withdrawPlanCommand,
  'takedown-plan': takedownPlanCommand,
  prepare: locked(prepareCommand),
  confirm: locked(confirmCommand),
  verify: verifyCommand,
  audit: auditCommand,
  'preview-access': previewAccessCommand,
  'preview-link': previewLinkCommand,
};

// For the runbook and tests: where an operation's files are.
export const publishFolder = (batch, op, opts) => `${batchDir(batch, opts)}/${folder(op)}`;
