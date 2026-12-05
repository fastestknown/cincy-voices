// The packet commands end to end: download the private files, check the proposals, build the
// packet and its page, and turn the owner's choices into a decisions file. Everything goes to a
// temporary output folder outside the repository. Storage is a fake that answers from memory,
// and the signing key is made up for the run. Made-up people, clips and ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main } from '../scripts/public-2026/cli.mjs';
import { validateDecisions } from '../scripts/public-2026/lib/eligibility.mjs';
import { packetSha256 } from '../scripts/public-2026/lib/packet.mjs';
import { CAPTION_BUCKET } from '../scripts/public-2026/lib/private-assets.mjs';
import { captureLabel, sha256Hex } from '../scripts/public-2026/lib/snapshot.mjs';
import {
  GUEST,
  IMAGE_BYTES,
  IMAGE_SHA256,
  N1,
  N4,
  NEWCOMER,
  NOW,
  RETURNING,
  RG,
  SIGNING_KEY,
  TRANSCRIPTS,
  approveEverything,
  baseInputs,
  baseProposals,
  baseSnapshot,
  srtFor,
} from './public-2026-packet-world.mjs';

const BATCH = 'pilot';
const PAGE_PREVIEW = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.from('a smaller made-up copy')]);

// A temporary output folder holding a saved snapshot, the inputs file, the proposals and an env
// file, laid out as the real commands leave them.
function setup({ proposals = baseProposals() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-packet-cli-'));
  const env = { CV_PUBLIC_2026_OUTPUT_ROOT: root };
  const dir = path.join(root, BATCH);
  fs.mkdirSync(dir, { mode: 0o700 });
  const snapshot = baseSnapshot();
  const text = JSON.stringify(snapshot);
  const label = captureLabel(snapshot);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.json`), text);
  fs.writeFileSync(path.join(dir, `snapshot-${label}.stamp.json`), JSON.stringify({ snapshot_sha256: sha256Hex(text) }));
  fs.writeFileSync(path.join(root, 'inputs.json'), JSON.stringify(baseInputs()));
  fs.writeFileSync(path.join(dir, 'proposals.json'), JSON.stringify(proposals));
  const envFile = path.join(root, 'sample.env');
  const pem = SIGNING_KEY.export({ type: 'pkcs8', format: 'pem' }).trim().replaceAll('\n', '\\n');
  fs.writeFileSync(envFile, [
    'NEXT_PUBLIC_SUPABASE_URL=https://sample.supabase.co',
    'SUPABASE_SERVICE_ROLE_KEY=sample-service-key',
    'MUX_SIGNING_KEY_ID=samplekey01',
    `MUX_SIGNING_PRIVATE_KEY=${pem}`,
    '',
  ].join('\n'));
  return { root, env, dir, envFile, snapshot, label };
}

// Storage that answers from memory: every caption file and headshot file in the snapshot.
function fakeStorage(snapshot) {
  const files = new Map();
  for (const clip of snapshot.clips) {
    files.set(`/storage/v1/object/authenticated/${CAPTION_BUCKET}/${clip.captions.key}`, Buffer.from(srtFor(clip.format_id), 'utf8'));
  }
  for (const person of snapshot.people) {
    for (const shot of person.headshots) {
      for (const reference of [shot.url, shot.retouched_url]) {
        files.set(`/storage/v1/object/authenticated/${reference.slice('storage://'.length)}`, IMAGE_BYTES);
      }
    }
  }
  const calls = [];
  const fetchImpl = async (address, init) => {
    const url = new URL(address);
    assert.equal(url.origin, 'https://sample.supabase.co');
    assert.equal(init.headers.Authorization, 'Bearer sample-service-key');
    calls.push(decodeURIComponent(url.pathname));
    const body = files.get(decodeURIComponent(url.pathname));
    return body ? new Response(body, { status: 200 }) : new Response(null, { status: 404 });
  };
  return { fetchImpl, calls };
}

// Runs a command with its printed lines collected instead of shown.
async function run(t, argv, opts) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  await main(argv, opts);
  t.mock.restoreAll();
  return lines;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function withAssets(t, change) {
  const s = setup(change);
  const storage = fakeStorage(s.snapshot);
  s.opts = { env: s.env, fetchImpl: storage.fetchImpl, now: NOW, makePreview: () => PAGE_PREVIEW };
  s.storage = storage;
  s.assetsOutput = await run(t, ['assets', '--batch', BATCH, '--env-file', s.envFile], s.opts);
  return s;
}

test('assets saves the transcripts and chosen headshots of what is ready, and prints no names', async (t) => {
  const s = await withAssets(t);
  const transcripts = readJson(path.join(s.dir, 'assets', 'transcripts.json'));
  assert.deepEqual(Object.keys(transcripts).sort(), Object.keys(TRANSCRIPTS).sort());
  for (const clip of s.snapshot.clips) {
    assert.deepEqual(transcripts[clip.format_id], { captions_sha256: clip.captions.sha256, text: TRANSCRIPTS[clip.format_id] });
  }
  const shots = readJson(path.join(s.dir, 'assets', 'headshots.json'));
  assert.deepEqual(Object.keys(shots).sort(), [GUEST, NEWCOMER].sort());
  const chosen = s.snapshot.people.find((p) => p.participant_id === NEWCOMER).headshots[0];
  assert.deepEqual(shots[NEWCOMER], {
    deliverable_id: chosen.deliverable_id,
    use_retouched: true,
    file: chosen.retouched_url,
    mime: 'image/jpeg',
    sha256: IMAGE_SHA256,
    bytes: IMAGE_BYTES.length,
    image: `assets/headshots/${NEWCOMER}.jpg`,
    preview: `assets/headshots/${NEWCOMER}.preview.jpg`,
  });
  assert.equal(shots[GUEST].file, s.snapshot.people.find((p) => p.participant_id === GUEST).headshots[0].url);
  assert.deepEqual(fs.readFileSync(path.join(s.dir, 'assets', 'headshots', `${NEWCOMER}.jpg`)), IMAGE_BYTES);
  assert.deepEqual(fs.readFileSync(path.join(s.dir, 'assets', 'headshots', `${NEWCOMER}.preview.jpg`)), PAGE_PREVIEW);
  assert.equal(fs.statSync(path.join(s.dir, 'assets', 'headshots', `${NEWCOMER}.jpg`)).mode & 0o777, 0o600);
  assert.equal(s.storage.calls.length, 6 + 2);
  const printed = s.assetsOutput.join('\n');
  assert.match(printed, /transcripts: 6 downloaded, 0 kept from before/);
  assert.match(printed, /headshots: 2 downloaded \(2 with a smaller copy for the page\), 0 kept from before/);
  for (const name of ['Robin', 'Nell', 'Gus']) assert.ok(!printed.includes(name), `a name was printed: ${name}`);
  assert.ok(!printed.includes('sample-service-key'));
});

test('assets keeps what it already has, and fetches again only what changed', async (t) => {
  const s = await withAssets(t);
  s.storage.calls.length = 0;
  const again = await run(t, ['assets', '--batch', BATCH, '--env-file', s.envFile], s.opts);
  assert.equal(s.storage.calls.length, 0);
  assert.match(again.join('\n'), /transcripts: 0 downloaded, 6 kept from before/);
  // A headshot file changed on disk is downloaded again.
  fs.writeFileSync(path.join(s.dir, 'assets', 'headshots', `${NEWCOMER}.jpg`), Buffer.from('tampered'));
  await run(t, ['assets', '--batch', BATCH, '--env-file', s.envFile], s.opts);
  assert.equal(s.storage.calls.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(s.dir, 'assets', 'headshots', `${NEWCOMER}.jpg`)), IMAGE_BYTES);
});

test('assets refuses a file that is not what the snapshot recorded, and saves nothing for it', async (t) => {
  const s = setup();
  const storage = fakeStorage(s.snapshot);
  const fetchImpl = async (address, init) => {
    if (address.includes(N1)) return new Response(Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nSomething else\n'), { status: 200 });
    return storage.fetchImpl(address, init);
  };
  await assert.rejects(
    run(t, ['assets', '--batch', BATCH, '--env-file', s.envFile], { env: s.env, fetchImpl, now: NOW, makePreview: () => null }),
    /not the length that was recorded|does not match the hash that was recorded/,
  );
  assert.equal(fs.existsSync(path.join(s.dir, 'assets', 'transcripts.json')), false);
});

test('proposals-check says the proposals are ready, or lists what is wrong', async (t) => {
  const s = await withAssets(t);
  const ok = await run(t, ['proposals-check', '--batch', BATCH], s.opts);
  assert.deepEqual(ok, ['proposals ok: 2 people, 5 clips proposed, 1 to swap in']);
  const proposals = baseProposals();
  delete proposals.people[NEWCOMER].alternates;
  fs.writeFileSync(path.join(s.dir, 'proposals.json'), JSON.stringify(proposals));
  assert.throws(() => main(['proposals-check', '--batch', BATCH], s.opts), /not ready for a packet:\n {2}Nell Newcomer: a ready clip \("Portal working title 6"\) has no title/);
});

test('packet writes the packet and its page, numbers them, and never writes over one', async (t) => {
  const s = await withAssets(t);
  const first = await run(t, ['packet', '--batch', BATCH, '--env-file', s.envFile], s.opts);
  const id = 'cv-review-2026-12-01-pilot-001';
  assert.equal(first[0], `packet ${id} written`);
  assert.match(first.join('\n'), /2 people, 5 clips proposed, 1 to swap in, 1 headshot, 9 decisions to make/);
  const saved = readJson(path.join(s.dir, `${id}.json`));
  assert.equal(saved.packet_id, id);
  assert.equal(saved.sources.snapshot_sha256, sha256Hex(fs.readFileSync(path.join(s.dir, `snapshot-${s.label}.json`), 'utf8')));
  assert.equal(saved.sources.snapshot_file, `snapshot-${s.label}.json`);
  for (const key of ['inputs_sha256', 'proposals_sha256', 'transcripts_sha256', 'headshots_sha256']) assert.match(saved.sources[key], /^[0-9a-f]{64}$/, key);
  assert.equal(saved.previews_expire_at, '2026-12-04T12:05:00.000Z');
  const html = fs.readFileSync(path.join(s.dir, `${id}.html`), 'utf8');
  assert.ok(html.includes(`"packet_sha256":"${packetSha256(saved)}"`));
  assert.ok(html.includes(`data:image/jpeg;base64,${PAGE_PREVIEW.toString('base64')}`), 'the smaller copy is embedded');
  assert.ok(!html.includes(IMAGE_BYTES.toString('base64')), 'the full file is not embedded when a smaller copy exists');
  assert.match(html, /https:\/\/stream\.mux\.com\/playback\d+\.m3u8\?token=/);
  assert.equal(fs.statSync(path.join(s.dir, `${id}.html`)).mode & 0o777, 0o600);

  const second = await run(t, ['packet', '--batch', BATCH, '--env-file', s.envFile], s.opts);
  assert.equal(second[0], 'packet cv-review-2026-12-01-pilot-002 written');
  assert.throws(() => main(['packet', '--batch', BATCH, '--env-file', s.envFile, '--sequence', '1'], s.opts), /already exists\. A packet is never written over/);
  assert.throws(() => main(['packet', '--batch', BATCH, '--env-file', s.envFile, '--sequence', '0'], s.opts), /--sequence must be a whole number/);
});

test('packet refuses when a headshot file changed after it was downloaded', async (t) => {
  const s = await withAssets(t);
  fs.writeFileSync(path.join(s.dir, 'assets', 'headshots', `${NEWCOMER}.jpg`), Buffer.from('tampered'));
  assert.throws(() => main(['packet', '--batch', BATCH, '--env-file', s.envFile], s.opts), /no longer matches the hash recorded for it/);
  assert.equal(fs.readdirSync(s.dir).some((name) => name.startsWith('cv-review-')), false);
});

test('a snapshot changed after it was saved is refused', async (t) => {
  const s = await withAssets(t);
  const file = path.join(s.dir, `snapshot-${s.label}.json`);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Robin Returning', 'Robin Changed'));
  assert.throws(() => main(['proposals-check', '--batch', BATCH], s.opts), /does not match its stamp/);
});

test('decisions turns the downloaded choices into a decisions file and reads them back', async (t) => {
  const s = await withAssets(t);
  await run(t, ['packet', '--batch', BATCH, '--env-file', s.envFile], s.opts);
  const id = 'cv-review-2026-12-01-pilot-001';
  const saved = readJson(path.join(s.dir, `${id}.json`));
  const choicesFile = path.join(s.root, 'downloaded-choices.json');
  fs.writeFileSync(choicesFile, JSON.stringify(approveEverything(saved, {
    [`clip:${N4}`]: { decision: 'hold', decided_at: '2026-12-01T12:30:00Z', notes: 'Not this one.', feedback_read: false },
  })));
  const later = { ...s.opts, now: '2026-12-01T13:30:00Z' };
  const lines = await run(t, ['decisions', '--batch', BATCH, '--packet', id, '--choices', choicesFile, '--approved-by', 'Sample Approver'], later);
  const decisions = readJson(path.join(s.dir, `${id}-decisions.json`));
  assert.deepEqual(validateDecisions(decisions), { ok: true, errors: [] });
  assert.equal(decisions.approved_by, 'Sample Approver');
  assert.equal(decisions.clips[N4].decision, 'hold');
  assert.equal(decisions.people[RETURNING].decision, 'approve');
  assert.deepEqual(readJson(path.join(s.dir, `${id}-choices.json`)), readJson(choicesFile));
  assert.match(lines[1], /compared with the snapshot captured 2026-12-01T12:00:00Z/);
  assert.equal(lines[2], '  9 decided, 0 stale, 0 not decided');
  assert.ok(lines.includes('  Held: "Write it down first".'));
  assert.ok(lines.includes('  Note on Nell Newcomer: "Write it down first": Not this one.'));

  const argv = ['decisions', '--batch', BATCH, '--packet', id, '--choices', choicesFile, '--approved-by', 'Sample Approver'];
  assert.throws(() => main(argv, later), /already exists\. Pass --replace/);
  await run(t, [...argv, '--replace'], later);
  assert.throws(() => main(['decisions', '--batch', BATCH, '--packet', 'not-a-packet', '--choices', choicesFile, '--approved-by', 'x'], later), /--packet is not a packet id/);
  // Choices made on another build of the packet are refused, and nothing is written.
  fs.rmSync(path.join(s.dir, `${id}-decisions.json`));
  fs.writeFileSync(choicesFile, JSON.stringify({ ...approveEverything(saved), packet_sha256: 'cd'.repeat(32) }));
  assert.throws(() => main(argv, later), /made on a different build of this packet/);
  assert.equal(fs.existsSync(path.join(s.dir, `${id}-decisions.json`)), false);
});

test('the commands need their options and refuse unknown ones', () => {
  assert.throws(() => main(['assets']), /--batch is required/);
  assert.throws(() => main(['packet', '--batch', BATCH]), /--env-file is required/);
  assert.throws(() => main(['proposals-check', '--batch', BATCH, '--surprise']), /unknown option --surprise/);
  assert.throws(() => main(['constructor']), /unknown command constructor/);
  assert.throws(() => main([]), /no command given/);
  // The group clip in the made-up batch is shared with someone not proposed, so it can only wait.
  assert.ok(RG);
});
