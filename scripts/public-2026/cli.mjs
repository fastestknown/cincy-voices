#!/usr/bin/env node
// Command line for the public-2026 tools. File in, file out: no command here talks to the
// database. Queries are written to the batch folder and run through the Supabase connector
// in the session; results come back as files.
//
//   node scripts/public-2026/cli.mjs snapshot-sql  --batch <id> [--participants <id,id>] [--public-state skip]
//   node scripts/public-2026/cli.mjs snapshot-save --batch <id> --from <saved result> [--allow-partial] [--remove-source]
//
// Everything is written under docs/review-packets/public-2026/<batch>/, which git ignores.
// The inputs file is docs/review-packets/public-2026/inputs.json (see lib/inputs.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyInputs, isUuid, noticeValues, parseInputs } from './lib/inputs.mjs';
import { batchDir, outputRoot, readPrivateFile, writePrivateFile } from './lib/paths.mjs';
import {
  buildSnapshotSql,
  captureLabel,
  checkNotices,
  makeStamp,
  readSnapshotResult,
  sha256Hex,
} from './lib/snapshot.mjs';

const INPUTS_FILE = 'inputs.json';
const SQL_FILE = 'snapshot.sql';
const REQUEST_FILE = 'snapshot.request.json';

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

// The inputs file lives at the top of the output folder, beside the batches. It is read only
// when it is a plain file there: a link could point at anything.
function loadInputs(opts) {
  const file = path.join(outputRoot(opts), INPUTS_FILE);
  const found = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!found) return { inputs: emptyInputs(), found: false };
  if (!found.isFile()) throw new Error(`${file} is not a plain file (a link or a folder is not read)`);
  return { inputs: parseInputs(fs.readFileSync(file, 'utf8')), found: true };
}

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

const COMMANDS = {
  'snapshot-sql': snapshotSql,
  'snapshot-save': snapshotSave,
};

export function main(argv, opts = {}) {
  const [command, ...rest] = argv;
  const run = COMMANDS[command];
  if (!run) throw new UsageError(command ? `unknown command ${command}` : 'no command given');
  run(rest, opts);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`usage error: ${error.message}`);
      console.error(`commands: ${Object.keys(COMMANDS).join(', ')}. See the comment at the top of scripts/public-2026/cli.mjs.`);
      process.exit(2);
    }
    console.error(`refused: ${error.message}`);
    process.exit(1);
  }
}
