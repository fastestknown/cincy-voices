// The pieces the publishing commands are built from: SQL literals and blocks, the journal, the
// video host client and the public headshot store. Made-up keys, ids and files only; the network
// is a fake that answers from memory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  HEADSHOT_CACHE_SECONDS,
  PUBLIC_HEADSHOT_BUCKET,
  hasLocationData,
  jpegSegments,
  publicJpegProblems,
  reencodeHeadshot,
  storageClient,
  stripJpegMetadata,
} from '../scripts/public-2026/lib/headshot-store.mjs';
import { appendJournal, lastEntry, objectsOf, readJournal } from '../scripts/public-2026/lib/journal.mjs';
import { MUX_API_ORIGIN, assetProblems, muxClient } from '../scripts/public-2026/lib/mux.mjs';
import {
  EMPTY_READ_BACK,
  doBlock,
  dryRunProof,
  dryRunRaise,
  pgJsonbText,
  readBackOf,
  readDryRunProof,
  sha256Hex,
  sqlJsonb,
  sqlText,
  sqlTimestamp,
  sqlUuid,
  sqlUuidArray,
} from '../scripts/public-2026/lib/sql.mjs';
import { CLEAN_JPEG, STORAGE_ORIGIN, exifSegment, fakeHosts, jpeg, segment, sha256 } from './public-2026-publish-world.mjs';

// ---------------------------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------------------------

test('text is written as an escape string, quotes and backslashes doubled, and NUL refused', () => {
  assert.equal(sqlText("it's"), "E'it''s'");
  assert.equal(sqlText('a\\b'), "E'a\\\\b'");
  assert.equal(sqlText('line\nbreak'), "E'line\nbreak'");
  assert.throws(() => sqlText('a\u0000b'), /NUL/);
  assert.throws(() => sqlText(5), /must be text/);
});

test('ids, lists, times and JSON are written one way only', () => {
  assert.equal(sqlUuid('a0000000-0000-4000-8000-000000000001'), "'a0000000-0000-4000-8000-000000000001'::uuid");
  assert.throws(() => sqlUuid('A0000000-0000-4000-8000-000000000001'), /lower-case uuid/);
  assert.equal(sqlUuidArray([]), "'{}'::uuid[]");
  assert.equal(sqlUuidArray(['a0000000-0000-4000-8000-000000000001']), "ARRAY['a0000000-0000-4000-8000-000000000001']::uuid[]");
  assert.equal(sqlTimestamp('2026-12-01T12:00:00Z'), "'2026-12-01T12:00:00Z'::timestamptz");
  assert.equal(sqlTimestamp('2026-12-01T12:00:00.123456+00:00'), "'2026-12-01T12:00:00.123456+00:00'::timestamptz");
  assert.throws(() => sqlTimestamp('2026-12-01'), /timestamp with a zone/);
  assert.equal(sqlJsonb({ a: "it's" }), `E'{"a":"it''s"}'::jsonb`);
  assert.throws(() => sqlJsonb({ when: new Date() }), /plain JSON/);
  assert.throws(() => sqlJsonb({ n: Number.NaN }), /finite/);
});

test('a block is quoted by a tag made from its own text, and its dry run ends by raising the proof', () => {
  const block = doBlock({ declare: ['v_rows integer;'], body: '  v_rows := 1;\n  RAISE NOTICE \'$$ inside\';' });
  const tag = /^DO (\$cv_[0-9a-f]{16}\$)\n/.exec(block)[1];
  assert.ok(block.endsWith(`\n${tag};`));
  assert.equal(block.split(tag).length, 3, 'the tag appears only where it opens and closes the block');
  assert.throws(() => doBlock({ body: '  ' }), /needs a body/);

  const nonce = 'ab'.repeat(16);
  assert.equal(dryRunRaise(nonce, 'v_total'), `  RAISE EXCEPTION 'cv-dry-run-ok %', E'${nonce}:' || (v_total)::text;`);
  assert.equal(dryRunProof(nonce, 7), `${nonce}:7`);
  assert.equal(readDryRunProof(`ERROR:  cv-dry-run-ok ${nonce}:7\nCONTEXT:  PL/pgSQL function inline_code_block line 40 at RAISE`), `${nonce}:7`);
  assert.equal(readDryRunProof(`${nonce}:7`), `${nonce}:7`);
  assert.equal(readDryRunProof('ERROR:  duplicate key value violates unique constraint'), null);
  assert.throws(() => dryRunRaise('not hex', 'v_total'), /hex nonce/);
});

test('a read-back is the hash of its lines sorted byte by byte, and lines are plain ASCII', () => {
  assert.equal(readBackOf(['b|2', 'a|1', 'B|3']), sha256Hex('B|3\na|1\nb|2'));
  assert.equal(readBackOf(['a|1', 'b|2']), readBackOf(['b|2', 'a|1']));
  assert.equal(readBackOf([]), EMPTY_READ_BACK);
  assert.equal(EMPTY_READ_BACK, sha256Hex(''));
  assert.throws(() => readBackOf(['café']), /ASCII/);
});

test('jsonb text matches the database: keys by length then bytes, its spacing and escapes', () => {
  assert.equal(pgJsonbText({ role: 'a', name: 'b', company: null, bio_summary: 'x' }), '{"name": "b", "role": "a", "company": null, "bio_summary": "x"}');
  assert.equal(pgJsonbText({ tags: ['x', 'y'], flag: false }), '{"flag": false, "tags": ["x", "y"]}');
  assert.equal(pgJsonbText({ quote: 'say "hi"\n\ttab\u0001' }), '{"quote": "say \\"hi\\"\\n\\ttab\\u0001"}');
  assert.equal(pgJsonbText({ b: 1 === 1, a: [] }), '{"a": [], "b": true}');
  assert.throws(() => pgJsonbText({ n: 5 }), /only objects/);
  assert.throws(() => pgJsonbText({ q: 'a\u0000' }), /NUL/);
});

// ---------------------------------------------------------------------------------------------
// The journal
// ---------------------------------------------------------------------------------------------

test('the journal adds whole lines, and tells what became of each outside object', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-journal-'));
  const opts = { env: { CV_PUBLIC_2026_OUTPUT_ROOT: root } };
  const rel = 'publish/sample/journal.jsonl';
  const at = (minute) => ({ ...opts, now: new Date(`2026-12-01T12:0${minute}:00Z`) });
  const person = 'a0000000-0000-4000-8000-000000000001';
  appendJournal('pilot', rel, { event: 'dry_run_ok', proof: 'x' }, at(0));
  appendJournal('pilot', rel, { event: 'intent', attempt: 'one', object: 'playback', person, item_id: 'i1', asset_id: 'asset1' }, at(1));
  appendJournal('pilot', rel, { event: 'created', attempt: 'one', playback_id: 'public1' }, at(2));
  appendJournal('pilot', rel, { event: 'intent', attempt: 'two', object: 'headshot', person, item_id: 'i2', name: 'x.jpg' }, at(3));
  appendJournal('pilot', rel, { event: 'intent', attempt: 'three', object: 'playback', person, item_id: 'i3', asset_id: 'asset3' }, at(4));
  appendJournal('pilot', rel, { event: 'failed', attempt: 'three' }, at(5));
  appendJournal('pilot', rel, { event: 'deleted', attempt: 'one', playback_id: 'public1' }, at(6));

  const entries = readJournal('pilot', rel, opts);
  assert.equal(entries.length, 7);
  assert.equal(entries[2].at, '2026-12-01T12:02:00.000Z');
  assert.deepEqual(objectsOf(entries).map((o) => [o.attempt, o.object, o.state, o.playback_id, o.name]), [
    ['one', 'playback', 'deleted', 'public1', null],
    ['two', 'headshot', 'unanswered', null, 'x.jpg'],
    ['three', 'playback', 'failed', null, null],
  ]);
  assert.equal(lastEntry(entries, 'intent').attempt, 'three');
  assert.equal(lastEntry(entries, 'intent', (e) => e.object === 'headshot').attempt, 'two');
  assert.equal(lastEntry(entries, 'written'), null);
  assert.equal(fs.statSync(path.join(root, 'pilot', rel)).mode & 0o777, 0o600);

  assert.throws(() => appendJournal('pilot', rel, { event: 'nope' }, at(7)), /not a journal entry/);
  assert.throws(() => appendJournal('pilot', rel, { event: 'intent', attempt: 'four' }, at(7)), /no kind of object/);
  assert.throws(() => appendJournal('pilot', rel, { event: 'created' }, at(7)), /names no attempt/);
  assert.equal(readJournal('pilot', rel, opts).length, 7, 'a refused entry leaves the journal as it was');
  assert.deepEqual(readJournal('pilot', 'publish/none/journal.jsonl', opts), []);

  fs.appendFileSync(path.join(root, 'pilot', rel), 'not json\n');
  assert.throws(() => readJournal('pilot', rel, opts), /line 8 is not JSON/);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The video host
// ---------------------------------------------------------------------------------------------

const MUX_KEYS = { tokenId: 'sampletokenid', tokenSecret: 'sampletokensecret' };

test('the video host client reads an asset, adds a public ID and removes one, with its keys in one header', async () => {
  const hosts = fakeHosts({ asset1: { status: 'ready', playback_ids: [{ id: 'signed1', policy: 'signed' }] } });
  const seen = [];
  const mux = muxClient({ ...MUX_KEYS, fetchImpl: async (address, init) => {
    seen.push({ address, init });
    return hosts.fetchImpl(address, init);
  } });
  assert.deepEqual(await mux.getAsset('asset1'), { id: 'asset1', status: 'ready', playback_ids: [{ id: 'signed1', policy: 'signed' }], downloadable: false });
  assert.equal(seen[0].address, `${MUX_API_ORIGIN}/video/v1/assets/asset1`);
  assert.equal(seen[0].init.headers.Authorization, `Basic ${Buffer.from('sampletokenid:sampletokensecret').toString('base64')}`);
  assert.equal(seen[0].init.redirect, 'error');
  assert.equal(await mux.getAsset('nothere'), null);

  const id = await mux.createPublicPlaybackId('asset1');
  assert.equal(id, 'madepublic1');
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), { policy: 'public' });
  assert.equal(await mux.deletePlaybackId('asset1', id), true);
  assert.equal(await mux.deletePlaybackId('asset1', id), false, 'one that is gone already is fine');
  assert.deepEqual(hosts.assets.asset1.playback_ids, [{ id: 'signed1', policy: 'signed' }], 'the private ID is never touched');

  await assert.rejects(() => mux.getAsset('../asset1'), /not a video host id/);
  assert.equal(seen.length, 5, 'a bad id is refused before any call');
});

test('the video host client never repeats an answer or a key in its errors', async () => {
  const leaky = async () => new Response('{"secret":"sampletokensecret"}', { status: 500 });
  const mux = muxClient({ ...MUX_KEYS, fetchImpl: leaky });
  for (const call of [() => mux.getAsset('asset1'), () => mux.createPublicPlaybackId('asset1'), () => mux.deletePlaybackId('asset1', 'pub1')]) {
    await assert.rejects(call, (error) => /status 500/.test(error.message) && !error.message.includes('sampletokensecret'));
  }
  const signedBack = muxClient({ ...MUX_KEYS, fetchImpl: async () => new Response('{"data":{"id":"x1","policy":"signed"}}', { status: 201 }) });
  await assert.rejects(() => signedBack.createPublicPlaybackId('asset1'), /not a public one/);
  const down = muxClient({ ...MUX_KEYS, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(() => down.getAsset('asset1'), /could not be completed/);
  assert.throws(() => muxClient({ tokenId: 'has space', tokenSecret: 'x', fetchImpl: leaky }), /no spaces/);
});

test('an asset takes a public ID only when ready, still private, and with no public ID nothing accounts for', () => {
  const asset = (ids, status = 'ready') => ({ id: 'asset1', status, playback_ids: ids, downloadable: false });
  const signed = { id: 'signed1', policy: 'signed' };
  const want = { assetId: 'asset1', signedPlaybackId: 'signed1' };
  assert.deepEqual(assetProblems(asset([signed]), want), []);
  assert.deepEqual(assetProblems(null, want), ['the video host has no such asset']);
  assert.match(assetProblems(asset([signed], 'preparing'), want).join(), /not ready \(preparing\)/);
  assert.match(assetProblems(asset([]), want).join(), /no longer has the private video id/);
  assert.match(assetProblems(asset([signed, { id: 'pub9', policy: 'public' }]), want).join(), /1 public video id that no staged or live row/);
  assert.deepEqual(assetProblems(asset([signed, { id: 'pub9', policy: 'public' }]), { ...want, known: ['pub9'] }), []);
});

// ---------------------------------------------------------------------------------------------
// The public headshot
// ---------------------------------------------------------------------------------------------

test('metadata segments come out of a JPEG, and only a clean one passes', () => {
  const dirty = jpeg(exifSegment(), segment(0xfe, Buffer.from('a comment')));
  assert.deepEqual(jpegSegments(dirty).segments.map((s) => s.marker), [0xe0, 0xe1, 0xfe, 0xdb, 0xc0, 0xda]);
  assert.match(publicJpegProblems(dirty).join(), /metadata segment/);
  const clean = stripJpegMetadata(dirty);
  assert.deepEqual(clean, CLEAN_JPEG);
  assert.deepEqual(publicJpegProblems(clean), []);
  assert.match(publicJpegProblems(Buffer.from('not a jpeg')).join(), /not a JPEG/);
  const noFrame = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0xd9])]);
  assert.match(publicJpegProblems(noFrame).join(), /no frame header/);
  assert.match(publicJpegProblems(CLEAN_JPEG.subarray(0, -2)).join(), /does not end/);
});

test('location data is found in Exif with a position or in XMP, and an empty GPS directory says nothing', () => {
  assert.equal(hasLocationData(jpeg(exifSegment({ latitude: true }))), true);
  assert.equal(hasLocationData(jpeg(exifSegment({ latitude: false }))), false);
  assert.equal(hasLocationData(jpeg(segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<exif:GPSLatitude>39,6N</exif:GPSLatitude>')))), true);
  assert.equal(hasLocationData(CLEAN_JPEG), false);
});

// sips, faked: it reports a size and orientation, and writes a JPEG full of metadata.
function fakeSips({ width = 1280, height = 1600, orientation = '1' } = {}) {
  const calls = [];
  const run = (command, args) => {
    calls.push(args);
    if (args[0] === '-g') return `/tmp/x.jpg\n  pixelWidth: ${width}\n  pixelHeight: ${height}\n  orientation: ${orientation}\n`;
    const out = args[args.indexOf('--out') + 1];
    fs.writeFileSync(out, args.includes('bmp') ? Buffer.from('BM made-up bitmap') : jpeg(exifSegment(), segment(0xfe, Buffer.from('made by a tool'))));
    return '';
  };
  return { run, calls };
}

test('the public copy is made by way of a bitmap, scaled to fit, and keeps nothing but the picture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-reencode-'));
  const source = path.join(dir, 'original.jpg');
  const original = jpeg(exifSegment());
  fs.writeFileSync(source, original);
  const sips = fakeSips({ width: 3200, height: 4000 });
  const made = reencodeHeadshot(source, { run: sips.run, tempRoot: dir });
  assert.deepEqual(made.bytes, CLEAN_JPEG);
  assert.equal(made.sha256, sha256(CLEAN_JPEG));
  assert.deepEqual([made.width, made.height, made.quality], [1280, 1600, 82]);
  assert.equal(made.source_sha256, sha256(original));
  assert.equal(made.source_had_location, true);
  assert.deepEqual(sips.calls[1].slice(0, 3), ['-s', 'format', 'bmp']);
  assert.ok(sips.calls[2].includes('-Z') && sips.calls[2].includes('1600'), 'a large picture is scaled down');
  assert.deepEqual(fs.readdirSync(dir), ['original.jpg'], 'the working files are removed');

  assert.throws(() => reencodeHeadshot(source, { run: fakeSips({ orientation: '6' }).run, tempRoot: dir }), /rotation flag/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the public bucket takes clean files under random names, never overwrites, and removes by name', async () => {
  const hosts = fakeHosts();
  const seen = [];
  const store = storageClient({ supabaseUrl: STORAGE_ORIGIN, serviceKey: 'sample-service-key', fetchImpl: async (address, init) => {
    seen.push({ address, init });
    return hosts.fetchImpl(address, init);
  } });
  const name = 'f1000000-0000-4000-8000-000000000001.jpg';
  assert.equal(await store.upload(name, CLEAN_JPEG), true);
  assert.equal(seen[0].address, `${STORAGE_ORIGIN}/storage/v1/object/${PUBLIC_HEADSHOT_BUCKET}/${name}`);
  assert.equal(seen[0].init.headers['x-upsert'], 'false');
  assert.equal(seen[0].init.headers['cache-control'], `max-age=${HEADSHOT_CACHE_SECONDS}`);
  assert.equal(seen[0].init.headers.Authorization, 'Bearer sample-service-key');
  await assert.rejects(() => store.upload(name, CLEAN_JPEG), /status 409/);
  await assert.rejects(() => store.upload('f1000000-0000-4000-8000-000000000002.jpg', jpeg(exifSegment())), /only a clean public JPEG/);
  await assert.rejects(() => store.upload('portrait.jpg', CLEAN_JPEG), /random uuid/);
  assert.deepEqual(await store.list(), [name]);
  assert.equal(await store.remove(name), true);
  assert.equal(await store.remove(name), false);
  assert.deepEqual(await store.list(), []);

  for (const address of ['http://sample.supabase.co', 'https://sample.supabase.co/rest', 'not an address']) {
    assert.throws(() => storageClient({ supabaseUrl: address, serviceKey: 'k', fetchImpl: hosts.fetchImpl }), /storage address/);
  }
  assert.ok(storageClient({ supabaseUrl: 'http://127.0.0.1:54321', serviceKey: 'k', fetchImpl: hosts.fetchImpl }), 'a local test stack is allowed');
});
