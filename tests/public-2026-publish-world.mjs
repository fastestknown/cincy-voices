// A made-up staging run on the packet tests' sample batch, the snapshots that follow it, and fakes
// of the video host and the public headshot bucket. Made-up people, clips, keys and ids only. Not a
// test file itself (npm test runs tests/*.test.mjs); shared by the publishing tests.
import crypto from 'node:crypto';
import { PUBLIC_HEADSHOT_BUCKET } from '../scripts/public-2026/lib/headshot-store.mjs';
import { STAGED_TAKEDOWN_PREFIX } from '../scripts/public-2026/lib/eligibility.mjs';
import { MUX_API_ORIGIN } from '../scripts/public-2026/lib/mux.mjs';
import { stagingContent } from '../scripts/public-2026/lib/packet.mjs';
import { buildStagePlan } from '../scripts/public-2026/lib/stage-plan.mjs';
import { IMAGE_SHA256, KEY_ID, NEWCOMER, NOW, SIGNING_KEY, batch } from './public-2026-packet-world.mjs';

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const STORAGE_ORIGIN = 'https://sample.supabase.co';
export const STREAM_ORIGIN = 'https://stream.mux.com';
export const SITE_ORIGIN = 'https://voices.sample.test';

// ---------------------------------------------------------------------------------------------
// JPEG files, built from their segments
// ---------------------------------------------------------------------------------------------

export function segment(marker, payload) {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

const JFIF = segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const QUANT = segment(0xdb, Buffer.alloc(65, 1));
const FRAME = segment(0xc0, Buffer.from([8, 0, 16, 0, 16, 1, 1, 0x11, 0]));
const SCAN = segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0]));

// A small JPEG: start, JFIF header, any extra segments, tables, frame, scan, image data, end.
export function jpeg(...extra) {
  return Buffer.concat([Buffer.from([0xff, 0xd8]), JFIF, ...extra, QUANT, FRAME, SCAN, Buffer.from([0x12, 0x34, 0x56]), Buffer.from([0xff, 0xd9])]);
}

export const CLEAN_JPEG = jpeg();

// An Exif block whose first directory points to a GPS directory, with a latitude or empty.
export function exifSegment({ latitude = true } = {}) {
  const tiff = Buffer.alloc(latitude ? 44 : 32);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(0x2a, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8825, 10);
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18);
  tiff.writeUInt16LE(latitude ? 1 : 0, 26);
  if (latitude) {
    tiff.writeUInt16LE(0x0002, 28);
    tiff.writeUInt16LE(5, 30);
    tiff.writeUInt32LE(3, 32);
  }
  return segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]));
}

// ---------------------------------------------------------------------------------------------
// The staging run
// ---------------------------------------------------------------------------------------------

// Ids that count up, so a plan comes out the same every run.
export function counter(prefix = 'f0000000-0000-4000-8000-') {
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}${String(n).padStart(12, '0')}`;
  };
}

export const NONCE = 'cd'.repeat(16);
export const RUN_ID = 'cv-stage-2026-12-01-pilot-001';
export const HEADSHOT_NAME = 'f1000000-0000-4000-8000-000000000001.jpg';
export const SNAPSHOT_SHA = 'ab'.repeat(32);

export function publicHeadshot(change = {}) {
  return {
    name: HEADSHOT_NAME,
    file: `publish/${RUN_ID}/headshots/${HEADSHOT_NAME}`,
    sha256: sha256(CLEAN_JPEG),
    bytes: CLEAN_JPEG.length,
    width: 1280,
    height: 1600,
    quality: 82,
    source_sha256: IMAGE_SHA256,
    source_had_location: false,
    ...change,
  };
}

// The review before someone's first go-live (decision 40), finished: both reviewers cleared the
// page after the sample staging at 12:10, the leader was asked to look, and they answered asking
// for no change, all before the sample go-live yes at 12:15. Made-up names and references.
export const REVIEWED = Object.freeze({
  second: '2026-12-01T12:12:00Z', owner: '2026-12-01T12:12:30Z', sent: '2026-12-01T12:13:00Z', reply: '2026-12-01T12:13:30Z',
});

export const finishedReview = (times = REVIEWED) => ({
  owner: { confirmed_at: times.owner },
  second: { by: 'Sample Colleague', cleared_at: times.second, reference: 'sample colleague note' },
  sent: { at: times.sent, gmail_message_id: 'sample-review-message' },
  reply: { at: times.reply, reference: 'sample reply', asks_for_changes: false },
});

// The inputs with a finished review for everyone in them.
export function withFinishedReviews(inputs, times = REVIEWED) {
  const next = structuredClone(inputs);
  for (const person of Object.values(next.people)) person.review = finishedReview(times);
  return next;
}

// The sample batch (changed by `change` first), what it stages, and the plan. A `snapshot` given
// here stands in for the batch's own after the proposals were read, as when the state of the site
// changed in between: the plan's own checks are what it tests. Everyone's review is finished
// (REVIEWED), so a go-live judges the rest; a test of the review changes w.inputs.
export function stageWorld({ change = () => {}, createdAt = NOW, publicHeadshots = { [NEWCOMER]: publicHeadshot() }, newId = counter(), snapshot } = {}) {
  const w = batch(change);
  w.inputs = withFinishedReviews(w.inputs);
  if (snapshot) w.snapshot = snapshot;
  const content = stagingContent({
    evaluation: w.evaluation, snapshot: w.snapshot, inputs: w.inputs, proposals: w.proposals,
    transcripts: w.transcripts, headshots: w.headshots, batchId: 'pilot',
  });
  const plan = buildStagePlan({
    content, snapshot: w.snapshot, snapshotFile: 'snapshot-20261201T120000Z.json', snapshotSha256: SNAPSHOT_SHA,
    batchId: 'pilot', runId: RUN_ID, stagedBy: 'Sample Stager', createdAt, newId, nonce: NONCE, publicHeadshots,
  });
  return { w, content, plan };
}

export const itemsOf = (plan) => plan.people.flatMap((person) => person.items.map((item) => ({ ...item, person })));
export const playbackFor = (item) => `pub${item.format_id.replaceAll('-', '')}`;
export const playbacksOf = (plan) => Object.fromEntries(itemsOf(plan).filter((item) => item.item_kind === 'clip').map((item) => [item.id, playbackFor(item)]));

// The staged items as a snapshot shows them once the plan's writes went through at `stagedAt`.
export function stagedRows(plan, { stagedAt, playbacks = playbacksOf(plan) }) {
  return itemsOf(plan).map((item) => {
    const clip = item.item_kind === 'clip';
    const shot = item.item_kind === 'headshot';
    const quote = item.item_kind === 'quote';
    return {
      id: item.id,
      item_kind: item.item_kind,
      is_drill: false,
      leader_id: item.person.leader_id,
      participant_id: item.person.participant_id,
      on_camera_participant_ids: clip ? item.on_camera_participant_ids : [],
      staging_run_id: plan.run_id,
      format_id: clip || quote ? item.format_id : null,
      review_version: clip || quote ? item.review_version : null,
      mux_asset_id: clip ? item.mux_asset_id : null,
      mux_playback_id: clip ? playbacks[item.id] : null,
      public_clip_id: clip ? item.public_clip_id : null,
      event_year: clip || quote ? item.event_year : null,
      kind: clip ? item.kind : null,
      title: clip ? item.title : null,
      duration_ms: clip ? item.duration_ms : null,
      topic_id: clip ? item.topic_id : null,
      display_order: clip || quote ? item.display_order : null,
      quote_text: quote ? item.quote_text : null,
      public_quote_id: quote ? item.public_quote_id : null,
      headshot_path: shot ? item.headshot_path : null,
      source_deliverable_id: shot ? item.source_deliverable_id : null,
      leader_values: item.item_kind === 'profile' ? item.leader_values : null,
      content_sha256: item.content_sha256,
      evidence: item.evidence,
      staged_by: plan.staged_by,
      staged_at: stagedAt,
      status: 'staged',
      status_at: stagedAt,
      withdrawn_reason: null,
      withdrawn_by: null,
      transcript_sha256: clip ? sha256(item.transcript) : null,
      transcript_chars: clip ? item.transcript.length : null,
      fingerprint_ok: clip || quote ? true : null,
    };
  });
}

// A copy of a snapshot, taken at `capturedAt`, with its public state changed by `change`.
export function later(snapshot, capturedAt, change = () => {}) {
  const next = structuredClone(snapshot);
  next.captured_at = capturedAt;
  change(next);
  return next;
}

// What a go-live plan publishes, applied to a snapshot the way the database does it.
export function applyGoLive(snapshot, goLive, { publishedAt, newId = counter('1e000000-0000-4000-8000-') }) {
  return later(snapshot, snapshot.captured_at, (next) => {
    const state = next.public_state;
    const rows = new Map(state.staged.map((row) => [row.id, row]));
    const leaders = new Map(next.site.leaders.map((leader) => [leader.id, leader]));
    for (const held of goLive.held) {
      Object.assign(rows.get(held.id), { status: 'withdrawn', status_at: publishedAt, withdrawn_reason: 'held at the go-live', withdrawn_by: goLive.approved_by });
    }
    state.go_lives.push({
      id: goLive.go_live_id, is_drill: false, approved_by: goLive.approved_by, approved_at: goLive.approved_at,
      items: goLive.items.map((item) => ({ staged_item_id: item.id, content_sha256: item.content_sha256 })),
      recorded_by: goLive.recorded_by, recorded_at: publishedAt,
    });
    for (const item of goLive.items) {
      const row = rows.get(item.id);
      Object.assign(row, { status: 'published', status_at: publishedAt });
      const leader = leaders.get(row.leader_id);
      if (row.item_kind === 'profile') {
        Object.assign(leader, row.leader_values);
        continue;
      }
      const ledgerId = newId();
      state.ledger.push({
        id: ledgerId, item_kind: row.item_kind, is_drill: false, leader_id: row.leader_id, participant_id: row.participant_id,
        on_camera_participant_ids: row.on_camera_participant_ids, format_id: row.format_id, review_version: row.review_version,
        source_deliverable_id: row.source_deliverable_id, mux_asset_id: row.mux_asset_id, mux_playback_id: row.mux_playback_id,
        public_clip_id: row.public_clip_id, public_quote_id: row.public_quote_id ?? null, headshot_path: row.headshot_path, content_sha256: row.content_sha256,
        permission_basis: 'owner_approval', evidence: row.evidence, packet_id: row.staging_run_id, approved_by: goLive.approved_by,
        approved_at: goLive.approved_at, go_live_id: goLive.go_live_id, staged_item_id: row.id, published_at: publishedAt,
        published_by: goLive.published_by, takedown_at: null, takedown_reason: null, takedown_by: null,
      });
      if (row.item_kind === 'headshot') {
        leader.headshot_path = row.headshot_path;
        continue;
      }
      if (row.item_kind === 'quote') {
        state.quotes.push({
          id: row.public_quote_id, ledger_id: ledgerId, leader_id: row.leader_id, event_year: row.event_year,
          quote_text: row.quote_text, display_order: row.display_order, published_at: publishedAt, fingerprint_ok: true,
        });
        continue;
      }
      state.clips.push({
        id: row.public_clip_id, ledger_id: ledgerId, leader_id: row.leader_id, event_year: row.event_year, kind: row.kind,
        title: row.title, duration_ms: row.duration_ms, mux_playback_id: row.mux_playback_id, topic_id: row.topic_id,
        display_order: row.display_order, published_at: publishedAt, transcript_sha256: row.transcript_sha256,
        transcript_chars: row.transcript_chars, fingerprint_ok: true,
      });
    }
  });
}

// What a confirmed takedown leaves in the database, applied to a snapshot: the public clip and
// quote rows gone, the ledger stamped, the leader rows put back, and what was staged withdrawn.
export function applyTakedown(snapshot, plan, at) {
  return later(snapshot, snapshot.captured_at, (next) => {
    const state = next.public_state;
    const down = new Set([...plan.clips, ...plan.headshots, ...plan.quotes].map((row) => row.ledger_id));
    state.clips = state.clips.filter((clip) => !down.has(clip.ledger_id));
    state.quotes = state.quotes.filter((quote) => !down.has(quote.ledger_id));
    for (const row of state.ledger) if (down.has(row.id)) Object.assign(row, { takedown_at: at, takedown_reason: plan.reason, takedown_by: plan.by });
    const leaders = new Map(next.site.leaders.map((leader) => [leader.id, leader]));
    for (const row of plan.leaders) Object.assign(leaders.get(row.leader_id), row.restore, { headshot_path: row.headshot_path_after });
    for (const item of plan.staged) {
      Object.assign(state.staged.find((row) => row.id === item.id), {
        status: 'withdrawn', status_at: at, withdrawn_reason: `${STAGED_TAKEDOWN_PREFIX}${plan.reason}`, withdrawn_by: plan.by,
      });
    }
  });
}

// ---------------------------------------------------------------------------------------------
// The video host and the public bucket, answering from memory
// ---------------------------------------------------------------------------------------------

// A signed link's token is good when the sample signing key made it, for this video.
function goodToken(token, playbackId) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) return false;
  const signed = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey(SIGNING_KEY), Buffer.from(parts[2], 'base64url'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  return signed && payload.sub === playbackId && payload.aud === 'v' && payload.kid === KEY_ID;
}

// assets: { [asset id]: { status, playback_ids: [{ id, policy }] } }. `hosts.trouble(call)` may
// answer 'fail' (no answer, nothing done) or 'lost' (done, but the answer never arrives).
// The video host's stream addresses play what the assets hold: a public ID as it is, a signed one
// with a good token. The public bucket serves its files. `hosts.site` holds the site's pages, by
// path: { status, html }; a path it does not hold answers 404.
export function fakeHosts(assets = {}) {
  const hosts = {
    assets: structuredClone(assets),
    files: new Map(),
    site: new Map(),
    calls: [],
    trouble: () => null,
    made: 0,
  };
  const text = (status, body) => new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  async function answer(url, init) {
    const method = init.method ?? 'GET';
    if (url.origin === MUX_API_ORIGIN) {
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const asset = hosts.assets[parts[3]];
      if (method === 'GET' && parts.length === 4) {
        return asset ? json(200, { data: { id: parts[3], status: asset.status, playback_ids: asset.playback_ids } }) : json(404, { error: 'not found' });
      }
      if (!asset) return json(404, { error: 'not found' });
      if (method === 'POST' && parts[4] === 'playback-ids') {
        hosts.made += 1;
        const id = `madepublic${hosts.made}`;
        asset.playback_ids.push({ id, policy: JSON.parse(init.body).policy });
        return json(201, { data: { id, policy: 'public' } });
      }
      if (method === 'DELETE' && parts[4] === 'playback-ids') {
        const before = asset.playback_ids.length;
        asset.playback_ids = asset.playback_ids.filter((entry) => entry.id !== parts[5]);
        return before === asset.playback_ids.length ? json(404, { error: 'not found' }) : new Response(null, { status: 204 });
      }
      return json(400, { error: 'unexpected' });
    }
    if (url.origin === STORAGE_ORIGIN) {
      const prefix = `/storage/v1/object/${PUBLIC_HEADSHOT_BUCKET}`;
      if (method === 'POST' && url.pathname.startsWith(`${prefix}/`)) {
        const name = url.pathname.slice(prefix.length + 1);
        if (hosts.files.has(name)) return json(409, { error: 'exists' });
        hosts.files.set(name, Buffer.from(init.body));
        return json(200, { Key: `${PUBLIC_HEADSHOT_BUCKET}/${name}` });
      }
      if (method === 'DELETE' && url.pathname === prefix) {
        const removed = JSON.parse(init.body).prefixes.filter((name) => hosts.files.delete(name));
        return json(200, removed.map((name) => ({ name })));
      }
      if (method === 'POST' && url.pathname === `/storage/v1/object/list/${PUBLIC_HEADSHOT_BUCKET}`) {
        return json(200, [...hosts.files.keys()].sort().map((name) => ({ name })));
      }
      const publicPrefix = `/storage/v1/object/public/${PUBLIC_HEADSHOT_BUCKET}/`;
      if (method === 'GET' && url.pathname.startsWith(publicPrefix)) {
        const name = url.pathname.slice(publicPrefix.length);
        // The storage service answers 400 for a file that is not there.
        return hosts.files.has(name) ? new Response(hosts.files.get(name), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }) : json(400, { error: 'not_found' });
      }
      return json(400, { error: 'unexpected' });
    }
    if (url.origin === STREAM_ORIGIN) {
      const id = /^\/([A-Za-z0-9]+)\.m3u8$/.exec(url.pathname)?.[1];
      const entry = Object.values(hosts.assets).flatMap((asset) => asset.playback_ids).find((playback) => playback.id === id);
      if (!entry) return text(404, 'not found');
      if (entry.policy === 'public') return text(200, '#EXTM3U');
      return goodToken(url.searchParams.get('token'), id) ? text(200, '#EXTM3U') : text(403, 'forbidden');
    }
    if (url.origin === SITE_ORIGIN) {
      const page = hosts.site.get(url.pathname);
      return page ? new Response(page.html, { status: page.status, headers: { 'Content-Type': 'text/html' } }) : text(404, 'not found');
    }
    throw new Error(`no such host: ${url.origin}`);
  }
  const hostName = { [MUX_API_ORIGIN]: 'mux', [STORAGE_ORIGIN]: 'storage', [STREAM_ORIGIN]: 'stream', [SITE_ORIGIN]: 'site' };
  hosts.fetchImpl = async (address, init = {}) => {
    const url = new URL(address);
    const call = `${init.method ?? 'GET'} ${hostName[url.origin] ?? url.origin} ${decodeURIComponent(url.pathname)}`;
    hosts.calls.push(call);
    const trouble = hosts.trouble(call);
    if (trouble === 'fail') throw new TypeError('fetch failed');
    const response = await answer(url, init);
    if (trouble === 'lost') throw new TypeError('fetch failed');
    return response;
  };
  return hosts;
}

// The assets of the sample batch's clips: ready, with their private (signed) ID and nothing else.
export function sampleAssets(snapshot) {
  return Object.fromEntries(snapshot.clips.map((clip) => [clip.video.asset_id, { status: 'ready', playback_ids: [{ id: clip.video.playback_id, policy: 'signed' }] }]));
}
