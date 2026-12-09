// The public headshot: the file the site shows, made from the chosen private headshot, and the
// storage calls that put it in the public bucket and take it out again.
//
//   reencodeHeadshot(...)  a new JPEG at most HEADSHOT_MAX_PIXELS on its longer side, made with
//                          the image tool built into macOS by way of a bitmap, so nothing from the
//                          original file comes along except the picture. Every metadata segment
//                          the tool writes is then removed, and the result is refused unless it
//                          has none, so no location or camera data can reach the public file.
//   storageClient(...)     upload, remove, list and a public read, for the public bucket only.
//
// A file is uploaded under a random name and never overwritten, with a short cache time, so a
// takedown is not held up by long-lived copies (plan Task B4). Keys are passed in and never
// appear in a message. The network is passed in as `fetchImpl`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PUBLIC_HEADSHOT_BUCKET = 'cincy-voices-public-headshots';
// The bucket refuses anything over 1 MiB. Stay a little under it.
export const PUBLIC_HEADSHOT_MAX_BYTES = 1_000_000;
// The 2025 headshots are 1280 by 1600. A larger picture is scaled down to this on its longer side.
export const HEADSHOT_MAX_PIXELS = 1600;
// How long the storage service and anything in front of it may keep a copy.
export const HEADSHOT_CACHE_SECONDS = 300;
export const SIPS = '/usr/bin/sips';

const QUALITIES = [82, 72, 62];
const FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/;
const HEADER_VALUE = /^[\x21-\x7e]+$/;
const LIST_PAGE = 1000;

const sha256Bytes = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function refuse(why) {
  const error = new Error(`headshot: ${why}`);
  error.code = 'CV_HEADSHOT';
  return error;
}

export const isPublicHeadshotName = (value) => typeof value === 'string' && FILE_NAME.test(value);

// ---------------------------------------------------------------------------------------------
// JPEG segments
// ---------------------------------------------------------------------------------------------

// The segments of a JPEG before its image data: [{ marker, start, end }], `end` exclusive, then
// where the image data starts. Throws when the bytes are not a JPEG laid out the usual way.
export function jpegSegments(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw refuse('not a JPEG');
  const segments = [];
  let at = 2;
  for (;;) {
    if (at + 4 > bytes.length || bytes[at] !== 0xff) throw refuse('the JPEG is not laid out as expected');
    const marker = bytes[at + 1];
    // Fill bytes between segments.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd9) throw refuse('the JPEG ends before its image data');
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) throw refuse('a JPEG segment runs past the end of the file');
    segments.push({ marker, start: at, end: at + 2 + length });
    if (marker === 0xda) return { segments, scan: at };
    at += 2 + length;
  }
}

// APP1 to APP15 and comments: everything that can carry data about the picture rather than the
// picture itself.
const isMetadata = (marker) => (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;

// The same JPEG with every metadata segment taken out. The picture itself is copied unchanged.
export function stripJpegMetadata(bytes) {
  const { segments, scan } = jpegSegments(bytes);
  const kept = segments.filter((segment) => segment.marker === 0xda || !isMetadata(segment.marker));
  return Buffer.concat([
    bytes.subarray(0, 2),
    ...kept.filter((segment) => segment.marker !== 0xda).map((segment) => bytes.subarray(segment.start, segment.end)),
    bytes.subarray(scan),
  ]);
}

// What would stop a file from being published: anything but a plain JPEG with no metadata.
export function publicJpegProblems(bytes) {
  let layout;
  try {
    layout = jpegSegments(bytes);
  } catch (error) {
    return [error.message];
  }
  const problems = [];
  const markers = layout.segments.map((segment) => segment.marker);
  if (markers.some(isMetadata)) problems.push('it still carries a metadata segment');
  if (!markers.some((marker) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)) {
    problems.push('it has no frame header');
  }
  if (bytes.length > PUBLIC_HEADSHOT_MAX_BYTES) problems.push('it is larger than the public bucket allows');
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) problems.push('it does not end the way a JPEG ends');
  return problems;
}

// Whether an original file says where it was taken: an Exif block (in a JPEG or a PNG) that
// points to GPS data, or an XMP packet that names a GPS field. Only reported: the public file is
// made without any of it.
export function hasLocationData(bytes) {
  if (!Buffer.isBuffer(bytes)) return false;
  const exifBlocks = [];
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    try {
      for (const segment of jpegSegments(bytes).segments) {
        const data = bytes.subarray(segment.start + 4, segment.end);
        if (segment.marker === 0xe1 && data.subarray(0, 6).toString('latin1') === 'Exif\0\0') exifBlocks.push(data.subarray(6));
      }
    } catch {
      // A file this cannot read is judged by the text search below.
    }
  } else if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    let at = 8;
    while (at + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(at);
      const type = bytes.subarray(at + 4, at + 8).toString('latin1');
      if (at + 12 + length > bytes.length) break;
      if (type === 'eXIf') exifBlocks.push(bytes.subarray(at + 8, at + 8 + length));
      at += 12 + length;
    }
  }
  if (exifBlocks.some(tiffPointsToGps)) return true;
  return /GPS(?:Latitude|Longitude|Position|Altitude)/.test(bytes.toString('latin1'));
}

// True when a TIFF block (the body of an Exif block) holds a latitude or a longitude: its first
// directory points to a GPS directory, and that directory has either. Many cameras write an empty
// GPS directory, which says nothing about where the picture was taken.
function tiffPointsToGps(tiff) {
  if (tiff.length < 8) return false;
  const order = tiff.subarray(0, 2).toString('latin1');
  if (order !== 'II' && order !== 'MM') return false;
  const u16 = (at) => (order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at) => (order === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  // The tags of one directory, with the four bytes each one holds.
  const directory = (offset) => {
    if (offset + 2 > tiff.length) return [];
    const entries = [];
    const count = u16(offset);
    for (let i = 0; i < count; i += 1) {
      const entry = offset + 2 + i * 12;
      if (entry + 12 > tiff.length) break;
      entries.push({ tag: u16(entry), value: u32(entry + 8) });
    }
    return entries;
  };
  const pointer = directory(u32(4)).find((entry) => entry.tag === 0x8825);
  if (!pointer) return false;
  return directory(pointer.value).some((entry) => entry.tag === 0x0002 || entry.tag === 0x0004);
}

// ---------------------------------------------------------------------------------------------
// Making the public file
// ---------------------------------------------------------------------------------------------

// Reads width, height and orientation with sips. `run` is execFileSync, or a fake in a test.
function sipsFacts(source, { sips, run }) {
  const text = run(sips, ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'orientation', source], { encoding: 'utf8', timeout: 60000 });
  const read = (name) => new RegExp(`^\\s*${name}:\\s*(.*)$`, 'm').exec(text)?.[1]?.trim() ?? null;
  const width = Number(read('pixelWidth'));
  const height = Number(read('pixelHeight'));
  const orientation = read('orientation');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw refuse('the size of the original could not be read');
  return { width, height, orientation: orientation === null || orientation === '<nil>' ? null : orientation };
}

// The public JPEG made from `source` (a path). Returns { bytes, sha256, width, height, quality,
// source_sha256, source_had_location }. Refuses an original that relies on a rotation flag, since
// the flag would not survive and the picture would be shown on its side.
export function reencodeHeadshot(source, { sips = SIPS, run = execFileSync, tempRoot = os.tmpdir() } = {}) {
  const original = fs.readFileSync(source);
  const facts = sipsFacts(source, { sips, run });
  if (facts.orientation !== null && facts.orientation !== '1') {
    throw refuse('the original is stored on its side with a rotation flag. Export it upright and download it again.');
  }
  const longer = Math.max(facts.width, facts.height);
  const scale = longer > HEADSHOT_MAX_PIXELS ? HEADSHOT_MAX_PIXELS / longer : 1;
  const dir = fs.mkdtempSync(path.join(tempRoot, 'cv-public-headshot-'));
  try {
    const bitmap = path.join(dir, 'picture.bmp');
    run(sips, ['-s', 'format', 'bmp', source, '--out', bitmap], { stdio: 'ignore', timeout: 60000 });
    for (const quality of QUALITIES) {
      const out = path.join(dir, `public-${quality}.jpg`);
      const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality)];
      if (scale < 1) args.push('-Z', String(HEADSHOT_MAX_PIXELS));
      run(sips, [...args, bitmap, '--out', out], { stdio: 'ignore', timeout: 60000 });
      const bytes = stripJpegMetadata(fs.readFileSync(out));
      if (bytes.length > PUBLIC_HEADSHOT_MAX_BYTES) continue;
      const problems = publicJpegProblems(bytes);
      if (problems.length > 0) throw refuse(`the public file is not clean: ${problems.join('; ')}`);
      return {
        bytes,
        sha256: sha256Bytes(bytes),
        width: Math.round(facts.width * scale),
        height: Math.round(facts.height * scale),
        quality,
        source_sha256: sha256Bytes(original),
        source_had_location: hasLocationData(original),
      };
    }
    throw refuse('the public file stays larger than the bucket allows at every quality tried');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// The public bucket
// ---------------------------------------------------------------------------------------------

// The storage service's origin, from the project address in the env file: only an https origin,
// or http on this computer for a local test stack, with nothing else in it.
export function storageOrigin(supabaseUrl) {
  let url;
  try {
    url = new URL(supabaseUrl);
  } catch {
    throw refuse('the storage address is not a web address');
  }
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if ((url.protocol !== 'https:' && !local) || url.href !== `${url.origin}/`) {
    throw refuse('the storage address must be an https origin with nothing after it');
  }
  return url.origin;
}

function requireName(name) {
  if (!isPublicHeadshotName(name)) throw refuse('a public headshot name is a random uuid followed by .jpg');
  return name;
}

export function storageClient({ supabaseUrl, serviceKey, fetchImpl } = {}) {
  if (typeof fetchImpl !== 'function') throw refuse('fetchImpl must be a function');
  if (typeof serviceKey !== 'string' || !HEADER_VALUE.test(serviceKey)) throw refuse('the service key must be text with no spaces');
  const origin = storageOrigin(supabaseUrl);
  const auth = { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey };

  async function call(address, init, what) {
    try {
      const response = await fetchImpl(address, { redirect: 'error', cache: 'no-store', ...init });
      if (!isObject(response) || !Number.isInteger(response.status)) throw new Error('no answer');
      return response;
    } catch {
      throw refuse(`${what}: the request could not be completed`);
    }
  }
  async function json(response, what) {
    try {
      return JSON.parse(await response.text());
    } catch {
      throw refuse(`${what}: the answer is not JSON`);
    }
  }

  return {
    // Never overwrites: a name that is taken fails.
    async upload(name, bytes) {
      requireName(name);
      if (publicJpegProblems(bytes).length > 0) throw refuse('only a clean public JPEG is uploaded');
      const response = await call(`${origin}/storage/v1/object/${PUBLIC_HEADSHOT_BUCKET}/${name}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'image/jpeg', 'cache-control': `max-age=${HEADSHOT_CACHE_SECONDS}`, 'x-upsert': 'false' },
        body: bytes,
      }, 'uploading a headshot');
      if (response.status !== 200 && response.status !== 201) throw refuse(`uploading a headshot failed with status ${response.status}`);
      return true;
    },

    // True when it was removed now, false when it was not there.
    async remove(name) {
      requireName(name);
      const response = await call(`${origin}/storage/v1/object/${PUBLIC_HEADSHOT_BUCKET}`, {
        method: 'DELETE',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: [name] }),
      }, 'removing a headshot');
      if (response.status !== 200) throw refuse(`removing a headshot failed with status ${response.status}`);
      const body = await json(response, 'removing a headshot');
      return Array.isArray(body) && body.some((entry) => isObject(entry) && entry.name === name);
    },

    // Every file name in the bucket, sorted.
    async list() {
      const names = [];
      for (let offset = 0; ; offset += LIST_PAGE) {
        const response = await call(`${origin}/storage/v1/object/list/${PUBLIC_HEADSHOT_BUCKET}`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefix: '', limit: LIST_PAGE, offset, sortBy: { column: 'name', order: 'asc' } }),
        }, 'listing headshots');
        if (response.status !== 200) throw refuse(`listing headshots failed with status ${response.status}`);
        const page = await json(response, 'listing headshots');
        if (!Array.isArray(page)) throw refuse('listing headshots: the answer is not a list');
        for (const entry of page) if (isObject(entry) && typeof entry.name === 'string') names.push(entry.name);
        if (page.length < LIST_PAGE) return names.sort();
      }
    },

    // The status a visitor gets for the file's public address.
    async publicStatus(name) {
      requireName(name);
      const response = await call(`${origin}/storage/v1/object/public/${PUBLIC_HEADSHOT_BUCKET}/${name}`, { method: 'GET' }, 'reading a public headshot');
      try {
        await response.body?.cancel?.();
      } catch {
        // nothing to do
      }
      return response.status;
    },
  };
}
