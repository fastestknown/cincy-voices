// A made-up batch for the review packet tests: a returning leader with a solo and a group clip, a
// newcomer with four clips (three proposed, one to swap in), and a guest who is on camera in the
// group clip. Made-up people, clips, keys and ids only. Not a test file itself (npm test runs
// tests/*.test.mjs), only shared by the packet and packet command tests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { evaluate } from '../scripts/public-2026/lib/eligibility.mjs';
import {
  CHOICES_KIND,
  buildPacket,
  currentContent,
  decisionsFromChoices,
  packetSha256,
  renderPacketHtml,
} from '../scripts/public-2026/lib/packet.mjs';
import { previewLinks } from '../scripts/public-2026/lib/preview-links.mjs';
import { HEADSHOT_BUCKET } from '../scripts/public-2026/lib/private-assets.mjs';

export const HLS_SCRIPT = fs.readFileSync(new URL('../node_modules/hls.js/dist/hls.min.js', import.meta.url), 'utf8');
export const { privateKey: SIGNING_KEY } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
export const KEY_ID = 'samplekey01';

const sha256Bytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

export const RETURNING = 'a0000000-0000-4000-8000-000000000001';
export const NEWCOMER = 'a0000000-0000-4000-8000-000000000002';
export const GUEST = 'a0000000-0000-4000-8000-000000000003';
export const ROW_RETURNING = 'b0000000-0000-4000-8000-000000000001';
export const ROW_NEWCOMER = 'b0000000-0000-4000-8000-000000000002';
export const ROW_GUEST = 'b0000000-0000-4000-8000-000000000003';
export const ROW_2025 = 'b0000000-0000-4000-8000-000000000025';
export const TOPIC = 'c0000000-0000-4000-8000-000000000001';
export const TOPIC_TWO = 'c0000000-0000-4000-8000-000000000002';
export const COHORT = 'd0000000-0000-4000-8000-000000000001';
export const SHOT_NEWCOMER = 'e0000000-0000-4000-8000-000000000002';
export const SHOT_GUEST = 'e0000000-0000-4000-8000-000000000003';

export const R1 = 'returning-one-16x9';
export const RG = 'returning-group-16x9';
export const N1 = 'newcomer-one-16x9';
export const N2 = 'newcomer-two-16x9';
export const N3 = 'newcomer-three-16x9';
export const N4 = 'newcomer-four-16x9';

export const NOTICE = '2026-11-10T15:00:00Z';
export const WINDOW = { start: '2026-11-10T16:00:00Z', end: '2026-11-18T05:00:00Z' };
export const CAPTURED = '2026-12-01T12:00:00Z';
export const NOW = '2026-12-01T12:05:00Z';
export const BUILT = '2026-12-01T12:06:00Z';
export const DECIDED = '2026-12-01T13:00:00Z';
export const LATER = '2026-12-01T13:30:00Z';
export const CONFIRMED = '2026-11-30T15:00:00Z';
export const PACKET_ID = 'cv-review-2026-12-01-pilot-001';

export const TRANSCRIPTS = {
  [R1]: 'Most owners call me about marketing. Usually the trouble is that nobody wrote down who decides what.',
  [RG]: 'We sat at one table and argued about pricing until the answer was obvious to all three of us.',
  [N1]: 'I spent ten years running a bakery. A good team is built one person at a time, and you listen first.',
  [N2]: 'Cash is a story about timing. When you see it that way, the monthly close stops being scary.',
  [N3]: 'Hire for the job you will have next year, not the one you have today.',
  [N4]: 'Write the process down before you hand it to someone, or you are handing them a guess.',
};

// The caption file of a clip, as the portal stores it: one cue holding the whole transcript.
export const srtFor = (formatId) => `1\n00:00:00,000 --> 00:01:01,000\n${TRANSCRIPTS[formatId]}\n`;

function captionsFor(formatId, owner) {
  const bytes = Buffer.from(srtFor(formatId), 'utf8');
  return { key: `${COHORT}/${owner}/review/${formatId}.srt`, bytes: bytes.length, sha256: sha256Bytes(bytes), mime_type: 'application/x-subrip' };
}

// The bytes of every headshot file: made up, starting the way a JPEG does.
export const IMAGE_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('made-up jpeg bytes for a sample headshot')]);
export const IMAGE_SHA256 = sha256Bytes(IMAGE_BYTES);

export function release(consentId) {
  return {
    consent_id: consentId,
    subject_type: 'participant',
    document_key: 'participant_release',
    document_version: 'v1.5',
    grants: { content_license: true, name_likeness: true },
    signed_name: 'Sample Signer',
    signed_at: '2026-09-01T12:00:00Z',
  };
}

export function headshotFile(deliverableId, participantId) {
  const folder = `storage://${HEADSHOT_BUCKET}/${COHORT}/${participantId}`;
  return {
    deliverable_id: deliverableId,
    url: `${folder}/headshot-${deliverableId.slice(-4)}-original.jpg`,
    retouched_url: `${folder}/headshot-${deliverableId.slice(-4)}-retouched.jpg`,
    retouched_reviewed_at: '2026-10-20T12:00:00Z',
    external_exposure: false,
    superseded_at: null,
    delivered_at: '2026-10-25T12:00:00Z',
    created_at: '2026-10-01T12:00:00Z',
    label: null,
  };
}

export function person(id, leaderId, name, change = {}) {
  return {
    participant_id: id,
    name,
    status: 'consented',
    role_title: null,
    company: null,
    has_sign_in: true,
    leader_id: leaderId,
    portal: {
      access_granted_at: '2026-11-10T16:00:00Z',
      owner_access: true,
      delivery_permission: true,
      restricted: false,
      review_notified_at: null,
      review_opened_at: '2026-11-11T10:00:00Z',
    },
    match_hint: { confirmed_at: null, confirmed_by: null, method: null, candidate_count: 0 },
    releases: [],
    granted: { content_license: null, name_likeness: null },
    revocations: [],
    headshots: [],
    notice_at: NOTICE,
    window: { ...WINDOW },
    ...change,
  };
}

let playbackNumber = 0;
export function clip(formatId, owner, leaderId, change = {}) {
  playbackNumber += 1;
  return {
    format_id: formatId,
    review_version: 'v1',
    manifest_sha256: `manifest-${formatId}`,
    created_at: '2026-10-20T12:00:00Z',
    owner_participant_id: owner,
    leader_id: leaderId,
    moment_id: `S-SAMPLE-0${playbackNumber}`,
    kind: 'solo',
    aspect: '16x9',
    duration_ms: 61000,
    title: `Portal working title ${playbackNumber}`,
    holds: [],
    holds_readable: true,
    labels: {
      editorial_acceptance: null,
      stage_state: null,
      finishing: null,
      attendee_delivery_approval: null,
      publication_approval: null,
      publication_approved: null,
      release_state: null,
      caption_delivery: null,
      question_status: null,
    },
    video: { asset_id: `asset${playbackNumber}`, playback_id: `playback${playbackNumber}`, policy: 'signed', status: 'ready', review_version: 'v1', sha256: 'aa' },
    captions: captionsFor(formatId, owner),
    source: { source_id: null, root_media_id: null, window: null },
    membership: null,
    parent_review_version: null,
    siblings: [{ format_id: formatId, review_version: 'v1', aspect: '16x9', active: true }],
    edit_status: [],
    edit_jobs: [],
    feedback: [],
    version_window: { ...WINDOW },
    ...change,
  };
}

export function leader(id, change = {}) {
  return {
    id,
    name: 'Sample Person',
    slug: `sample-${id.slice(-4)}`,
    role: null,
    company: null,
    bio_summary: null,
    hero_quote: null,
    hero_segment_id: null,
    cohort: 'round_two',
    visibility: 'private',
    attached: { segments: 0, segments_public: 0, quotes: 0, thread_items: 0 },
    headshot_path: null,
    ...change,
  };
}

export function baseSnapshot() {
  playbackNumber = 0;
  return {
    schema_version: 1,
    kind: 'cv-public-2026-snapshot',
    captured_at: CAPTURED,
    read_only: 'on',
    partial: false,
    database: { role: 'sample', server_version: '17.0' },
    scope: { participants: null },
    event: {
      year: 2026,
      cohort_id: COHORT,
      cohort_slug: 'cincy-voices-2026',
      event_date: '2026-09-30',
      cohort_review_window_days: 5,
      cohort_review_close_at: null,
      window_business_days: 5,
      holidays_through: '2027-07-05',
    },
    people: [
      person(RETURNING, ROW_RETURNING, 'Robin Returning', { releases: [release('99000000-0000-4000-8000-000000000001')], match_hint: { confirmed_at: null, confirmed_by: null, method: null, candidate_count: 1 } }),
      person(NEWCOMER, ROW_NEWCOMER, 'Nell Newcomer', { headshots: [headshotFile(SHOT_NEWCOMER, NEWCOMER)] }),
      person(GUEST, ROW_GUEST, 'Gus Guest', { status: 'guest', headshots: [headshotFile(SHOT_GUEST, GUEST)], releases: [release('99000000-0000-4000-8000-000000000003')] }),
    ],
    clips: [
      clip(R1, RETURNING, ROW_RETURNING),
      clip(RG, RETURNING, ROW_RETURNING, { kind: 'group', moment_id: 'GS-1-RE-01' }),
      clip(N1, NEWCOMER, ROW_NEWCOMER),
      clip(N2, NEWCOMER, ROW_NEWCOMER),
      clip(N3, NEWCOMER, ROW_NEWCOMER),
      clip(N4, NEWCOMER, ROW_NEWCOMER),
    ],
    sensitive: { rights_holds: [], operator_boundaries: [], source_bindings: [] },
    site: {
      leaders: [
        leader(ROW_RETURNING),
        leader(ROW_NEWCOMER),
        leader(ROW_GUEST),
        leader(ROW_2025, {
          name: 'Robin Returning',
          slug: 'robin-returning',
          role: 'Fractional COO',
          company: 'Sample Partners',
          hero_quote: 'Clarity is kind.',
          bio_summary: 'Robin helps owners decide who decides.',
          cohort: 'round_one',
          visibility: 'public',
          attached: { segments: 4, segments_public: 3, quotes: 2, thread_items: 1 },
        }),
      ],
      topics: [
        { id: TOPIC, slug: 'sample-topic', name: 'Sample Topic', sort_order: 1 },
        { id: TOPIC_TWO, slug: 'other-topic', name: 'Other Topic', sort_order: 2 },
      ],
    },
    public_state: { clips: [], ledger: [] },
  };
}

export function baseInputs() {
  const delivery = (n) => ({ notice_at: NOTICE, gmail_message_id: `sample-message-${n}`, confirmed_at: CONFIRMED });
  return {
    schema_version: 1,
    people: {
      [RETURNING]: { match: { public_leader_id: ROW_2025, confirmed_at: CONFIRMED }, delivery: delivery(1) },
      [NEWCOMER]: {
        match: { public_leader_id: null, confirmed_at: CONFIRMED },
        profile: { role: 'Fractional CFO', company: 'Sample Books', confirmed_at: CONFIRMED },
        delivery: delivery(2),
        headshot: { deliverable_id: SHOT_NEWCOMER, use_retouched: true },
      },
      [GUEST]: {
        match: { public_leader_id: null, confirmed_at: CONFIRMED },
        profile: { role: 'Owner', company: 'Sample Shop', confirmed_at: CONFIRMED },
        delivery: delivery(3),
        headshot: { deliverable_id: SHOT_GUEST, use_retouched: false },
      },
    },
    group_rosters: {
      'GS-1': { participants: [RETURNING, GUEST], others: [{ label: 'Sample Visitor', cleared: true }], confirmed_at: CONFIRMED },
    },
    on_camera_overrides: {},
    confidential_clips: [],
  };
}

export function baseProposals() {
  return {
    schema_version: 1,
    batch_id: 'pilot',
    people: {
      [RETURNING]: {
        clips: [
          { format_id: R1, title: 'Who decides what', topic_id: TOPIC },
          { format_id: RG, title: 'Three people, one price', topic_id: TOPIC_TWO },
        ],
        lead_quote: null,
        bio: null,
      },
      [NEWCOMER]: {
        clips: [
          { format_id: N1, title: 'Built one person at a time', topic_id: TOPIC },
          { format_id: N2, title: 'Cash is a story about timing', topic_id: TOPIC_TWO },
          { format_id: N3, title: 'Hire for next year', topic_id: null },
        ],
        alternates: [{ format_id: N4, title: 'Write it down first', topic_id: TOPIC }],
        lead_quote: { format_id: N1, text: 'A good team is built one person at a time' },
        bio: 'Ten years running a bakery taught her to listen first.',
      },
    },
  };
}

export const transcriptsFor = (snapshot) => Object.fromEntries(snapshot.clips.map((c) => [c.format_id, { captions_sha256: c.captions.sha256, text: TRANSCRIPTS[c.format_id] }]));

export function headshotsFor(snapshot) {
  const file = snapshot.people.find((p) => p.participant_id === NEWCOMER).headshots[0];
  return {
    [NEWCOMER]: { deliverable_id: file.deliverable_id, use_retouched: true, file: file.retouched_url, mime: 'image/jpeg', sha256: IMAGE_SHA256, bytes: IMAGE_BYTES.length },
  };
}

export function previewsFor(snapshot, now = new Date(BUILT)) {
  return Object.fromEntries(snapshot.clips.map((c) => [c.format_id, previewLinks({ playbackId: c.video.playback_id, keyId: KEY_ID, privateKey: SIGNING_KEY, now })]));
}

// Everything a packet is built from. `change` edits any part first.
export function batch(change = () => {}) {
  const w = { snapshot: baseSnapshot(), inputs: baseInputs(), proposals: baseProposals() };
  w.transcripts = transcriptsFor(w.snapshot);
  w.headshots = headshotsFor(w.snapshot);
  change(w);
  w.previews ??= previewsFor(w.snapshot);
  w.evaluation = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  return w;
}

export const build = (w, extra = {}) => buildPacket({
  evaluation: w.evaluation,
  snapshot: w.snapshot,
  inputs: w.inputs,
  proposals: w.proposals,
  transcripts: w.transcripts,
  headshots: w.headshots,
  previews: w.previews,
  packetId: PACKET_ID,
  batchId: 'pilot',
  createdAt: BUILT,
  sources: { snapshot_sha256: 'ab'.repeat(32) },
  ...extra,
});

export const render = (packet) => renderPacketHtml(packet, { images: { [NEWCOMER]: { mime: 'image/jpeg', base64: IMAGE_BYTES.toString('base64') } }, hlsScript: HLS_SCRIPT });

// The data as it stands now, re-read the way the decisions step reads it.
export function currentOf(w) {
  const evaluation = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: null, now: NOW });
  return currentContent({ evaluation, snapshot: w.snapshot, inputs: w.inputs, proposals: w.proposals, transcripts: w.transcripts, headshots: w.headshots });
}

// The owner's choices, as the page exports them: every item approved, feedback read.
export function approveEverything(packet, change = {}) {
  const choices = {};
  for (const item of packet.items) {
    choices[item.item_id] = { decision: 'approve', decided_at: DECIDED, notes: '' };
    if (item.item_kind === 'clip') choices[item.item_id].feedback_read = true;
  }
  return { kind: CHOICES_KIND, schema_version: 1, packet_id: packet.packet_id, packet_sha256: packetSha256(packet), exported_at: LATER, choices: { ...choices, ...change } };
}

export const readChoices = (w, packet, choices, extra = {}) => decisionsFromChoices({ packet, choices, current: currentOf(w), approvedBy: 'Sample Approver', now: LATER, ...extra });
