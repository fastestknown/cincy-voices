// The one place that decides where private, person-level review material may be written.
//
// Snapshots, review packets and generated SQL for the 2026 class are about real people, and
// this repository is public. So all of it goes under one git-ignored folder, one sub-folder
// per batch, and every writer goes through this file:
//
//   docs/review-packets/public-2026/<batch id>/<file>
//
// What is checked:
//   - a batch id is short, lowercase and plain (see isBatchId)
//   - a file path stays inside its batch folder: no "..", no absolute path, no backslash, and
//     no link inside the folder that leads somewhere else
//   - before anything is written, git is asked whether the folder is ignored. If git says no,
//     or cannot be asked, the answer is no ("unknown means no")
//
// Tests can send everything to a temp folder by setting CV_PUBLIC_2026_OUTPUT_ROOT. That folder
// must be an absolute path outside the repository, so the override cannot be used to write into
// tracked files. A folder outside the repository cannot be committed, so git is not asked.
//
// These checks guard against mistakes. They do not defend against someone changing the folder
// between the check and the write on the same machine.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OUTPUT_ROOT_RELATIVE = 'docs/review-packets/public-2026';
export const ENV_OUTPUT_ROOT = 'CV_PUBLIC_2026_OUTPUT_ROOT';
// This file is scripts/public-2026/lib/paths.mjs, three folders below the repository root.
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const DEFAULT_ROOT = path.join(REPO_ROOT, OUTPUT_ROOT_RELATIVE);
const BATCH_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

// How a value appears in a message. Text is quoted and escaped so nothing odd reaches the screen.
const show = value => (typeof value === 'string' ? JSON.stringify(value) : `(not text: ${typeof value})`);

function refuse(what, reason) {
  const error = new Error(`Refused ${what}: ${reason}.`);
  error.code = 'CV_PATH_REFUSED';
  throw error;
}

// True when `child` is `parent` itself or lies below it.
function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// Where `target` really is once links are followed. Only the part that exists can be looked up,
// so any part that does not exist yet is added back unchanged. A link that leads nowhere is
// refused, because there is no telling where a write through it would end up. The native lookup
// is used because it also settles upper and lower case on a case-insensitive disk.
function realLocation(target) {
  let existing = target;
  const missing = [];
  try {
    while (fs.lstatSync(existing, { throwIfNoEntry: false }) === undefined) {
      missing.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    return path.join(fs.realpathSync.native(existing), ...missing);
  } catch (error) {
    refuse(
      `path ${show(target)}`,
      error.code === 'ENOENT'
        ? 'it goes through a link that leads nowhere'
        : `its real location cannot be worked out (${error.code ?? error.message}), and unknown counts as no`,
    );
  }
}

// The output folder in use, and whether it is the default one inside the repository.
function chooseRoot(env) {
  const raw = env[ENV_OUTPUT_ROOT];
  if (raw === undefined || raw === null || raw === '') return { root: DEFAULT_ROOT, isDefault: true };
  const what = `output folder ${show(raw)} (from ${ENV_OUTPUT_ROOT})`;
  if (typeof raw !== 'string' || !path.isAbsolute(raw)) refuse(what, 'it is not an absolute path');
  const root = path.resolve(raw);
  const realRoot = realLocation(root);
  const realRepo = realLocation(REPO_ROOT);
  if (isInside(realRoot, realRepo)) refuse(what, 'it is inside the repository, where private files must never be written');
  // A folder that contains the repository is refused too: a batch folder named like one of the
  // repository's own folders would then land inside the repository.
  if (isInside(realRepo, realRoot)) refuse(what, 'it contains the repository, so a batch folder could end up inside it');
  return { root, isDefault: false };
}

export const isBatchId = value => typeof value === 'string' && BATCH_ID.test(value);

function checkedBatchId(batchId) {
  if (!isBatchId(batchId)) {
    refuse(
      `batch id ${show(batchId)}`,
      'use lowercase letters, digits and hyphens only, start and end with a letter or digit, and keep it to 64 characters at most',
    );
  }
  return batchId;
}

export function outputRoot({ env = process.env } = {}) {
  return chooseRoot(env).root;
}

// Refuses unless git ignores the default output folder. A folder chosen through the override
// is outside the repository, so there is nothing for git to say about it.
export function assertIgnored({ env = process.env } = {}) {
  const { root, isDefault } = chooseRoot(env);
  if (!isDefault) return;
  // git runs from the repository root, so the probe file is named relative to it. The file
  // does not need to exist: git matches the name against the ignore rules.
  const probe = path.relative(REPO_ROOT, path.join(root, 'probe'));
  try {
    execFileSync('git', ['check-ignore', '-q', '--', probe], { cwd: REPO_ROOT, stdio: 'ignore' });
  } catch (error) {
    const what = `output folder ${show(root)}`;
    // git exits with 1 for "not ignored". Any other failure means it could not answer.
    if (error.status === 1) refuse(what, 'git does not ignore it, so private files could be committed');
    refuse(
      what,
      `git could not say whether it is ignored (${error.code ?? error.signal ?? `exit status ${error.status}`}), and unknown counts as no`,
    );
  }
}

export function batchDir(batchId, opts) {
  return path.join(outputRoot(opts), checkedBatchId(batchId));
}

// The absolute path of a file inside a batch folder, after every check. Nothing is created.
export function resolveInBatch(batchId, relPath, opts) {
  const root = outputRoot(opts);
  const base = path.join(root, checkedBatchId(batchId));
  const what = `path ${show(relPath)}`;
  if (typeof relPath !== 'string' || relPath === '') refuse(what, 'it must be a non-empty piece of text');
  if (relPath.includes('\0')) refuse(what, 'it contains a NUL character');
  if (relPath.includes('\\')) refuse(what, 'it contains a backslash; use forward slashes');
  if (path.isAbsolute(relPath)) refuse(what, 'it is an absolute path, but it must be relative to the batch folder');
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment === '') refuse(what, 'it has an empty part (a doubled or trailing slash)');
    if (segment === '.') refuse(what, 'it has a "." part');
    if (segment === '..') refuse(what, 'it has a ".." part, which could climb out of the batch folder');
  }
  const target = path.join(base, ...segments);
  if (!isInside(target, base)) refuse(what, `it resolves to ${show(target)}, outside the batch folder`);
  // Links: where the file really would be must still be inside where the output folder really
  // is. If the output folder does not exist yet, both come out under the same existing folder,
  // so this passes.
  const realTarget = realLocation(target);
  if (!isInside(realTarget, realLocation(root))) {
    refuse(what, `it goes through a link that leads to ${show(realTarget)}, outside the output folder`);
  }
  return target;
}

// Writes a private file: folders 0700, file 0600. The data goes to a temporary name in the same
// folder first and is then renamed over the target, so a reader never sees half a file.
export function writePrivateFile(batchId, relPath, data, opts) {
  if (typeof data !== 'string' && !Buffer.isBuffer(data)) {
    throw new TypeError('writePrivateFile: data must be a string or a Buffer');
  }
  assertIgnored(opts);
  const target = resolveInBatch(batchId, relPath, opts);
  const folder = path.dirname(target);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    // "wx" fails instead of following a link someone left at the temporary name.
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  return target;
}

// Reading creates nothing, so git is not asked; the path checks are the same as for writing.
export function readPrivateFile(batchId, relPath, opts) {
  return fs.readFileSync(resolveInBatch(batchId, relPath, opts));
}

// Names of the batch folders that exist, sorted. A link to a folder is not a batch folder.
export function listBatches(opts) {
  const root = outputRoot(opts);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter(entry => entry.isDirectory() && isBatchId(entry.name))
    .map(entry => entry.name)
    .sort();
}
