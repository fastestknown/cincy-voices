// The review packet: what it shows, what it may load, and how the owner's choices become the
// decisions file. Made-up people, clips, keys and ids only (see public-2026-packet-world.mjs).
// No network or database.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate, validateDecisions } from '../scripts/public-2026/lib/eligibility.mjs';
import { clipFingerprint } from '../scripts/public-2026/lib/fingerprint.mjs';
import {
  NOTES_MAX,
  PACKET_CSP,
  describeDecisions,
  isPacketId,
  itemIdOf,
  makePacketId,
  packetProblems,
  packetSha256,
  parseChoices,
  personContentSha256,
} from '../scripts/public-2026/lib/packet.mjs';
import { PREVIEW_TTL_SECONDS } from '../scripts/public-2026/lib/preview-links.mjs';
import { sha256Hex } from '../scripts/public-2026/lib/snapshot.mjs';
import {
  BUILT,
  CAPTURED,
  DECIDED,
  GUEST,
  HLS_SCRIPT,
  LATER,
  N1,
  N2,
  N3,
  N4,
  NEWCOMER,
  PACKET_ID,
  R1,
  RETURNING,
  RG,
  ROW_NEWCOMER,
  TOPIC_TWO,
  TRANSCRIPTS,
  approveEverything,
  batch,
  build,
  previewsFor,
  readChoices,
  render,
} from './public-2026-packet-world.mjs';

function refusedWith(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.match(error.message, pattern);
    return true;
  });
}

const personIn = (packet, id) => packet.people.find((p) => p.participant_id === id);
const clipIn = (packet, formatId) => packet.people.flatMap((p) => p.clips).find((c) => c.format_id === formatId);

// ---------------------------------------------------------------------------------------------
// The plan's acceptance cases
// ---------------------------------------------------------------------------------------------

test('the page loads nothing from outside except the video host, and says so in its own policy', () => {
  const w = batch();
  const html = render(build(w));
  const marker = '<script id="hls-lib">';
  const start = html.indexOf(marker);
  const end = html.indexOf('</script>', start);
  assert.ok(start > 0 && end > start);
  // The player script is the installed file, copied in unchanged.
  assert.equal(html.slice(start + marker.length, end), HLS_SCRIPT);
  const outside = html.slice(0, start) + html.slice(end);
  const addresses = [...outside.matchAll(/(?:https?:)?\/\/[^\s"'<>)\\;,]+/gi)].map((m) => m[0]);
  assert.ok(addresses.length > 0);
  for (const address of addresses) {
    const host = /^(?:https?:)?\/\/([^/?#]+)/i.exec(address)[1].toLowerCase();
    assert.ok(['stream.mux.com', 'image.mux.com', '*.mux.com'].includes(host), `unexpected address host ${host}`);
    assert.ok(address.startsWith('https://'), `not https: ${address}`);
  }
  // Every element that loads something points at the video host or is embedded.
  for (const [, attr, value] of outside.matchAll(/\s(src|poster|href|data-stream)="([^"]*)"/g)) {
    if (attr === 'href') assert.ok(value.startsWith('#'), `a link that leaves the page: ${value}`);
    else if (attr === 'src') assert.ok(value.startsWith('data:image/'), `an image that is not embedded: ${value.slice(0, 30)}`);
    else assert.ok(/^https:\/\/(stream|image)\.mux\.com\//.test(value), `${attr} is not on the video host`);
  }
  // No stylesheet, font or background image is fetched.
  assert.ok(!/<link\b/i.test(outside), 'a <link> element');
  const styles = [...outside.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
  assert.ok(styles.length > 0);
  assert.ok(!/url\(/i.test(styles) && !/@import/i.test(styles), 'the styles load something');
  for (const [, value] of outside.matchAll(/\sstyle="([^"]*)"/g)) assert.ok(!/url\(/i.test(value), 'a style attribute loads something');
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${PACKET_CSP.replace(/'/g, '&#39;')}">`));
  assert.match(PACKET_CSP, /default-src 'none'/);
});

test('every item has a content hash, and a clip\'s is the clip fingerprint the database checks', () => {
  const w = batch();
  const packet = build(w);
  assert.equal(packet.items.length, 2 + 6 + 1); // two profiles, six clips, the newcomer's headshot
  for (const item of packet.items) assert.match(item.content_sha256, /^[0-9a-f]{64}$/, item.item_id);
  for (const p of packet.people) {
    assert.match(p.content_sha256, /^[0-9a-f]{64}$/);
    assert.equal(p.seen.content_sha256, p.content_sha256);
    for (const c of p.clips) {
      const expected = clipFingerprint({
        format_id: c.format_id,
        review_version: c.review_version,
        event_year: 2026,
        kind: c.public_kind,
        title: c.title,
        transcript: TRANSCRIPTS[c.format_id],
        duration_ms: c.duration_ms,
        topic_id: c.topic?.id ?? null,
      });
      assert.equal(c.content_sha256, expected);
      assert.equal(c.seen.content_sha256, expected);
      assert.equal(c.seen.transcript_sha256, sha256Hex(TRANSCRIPTS[c.format_id]));
    }
  }
  assert.equal(clipIn(packet, RG).public_kind, 'group');
  assert.match(personIn(packet, NEWCOMER).headshot.content_sha256, /^[0-9a-f]{64}$/);
});

test('an exported choices file round-trips, validates, and makes the approved items eligible', () => {
  const w = batch();
  const packet = build(w);
  // Through text and back, as it goes through a download.
  const choices = JSON.parse(JSON.stringify(approveEverything(packet)));
  assert.deepEqual(parseChoices(choices, packet), { ok: true, errors: [] });
  const { decisions, report } = readChoices(w, packet, choices);
  const reread = JSON.parse(JSON.stringify(decisions));
  assert.deepEqual(validateDecisions(reread), { ok: true, errors: [] });
  assert.deepEqual(report.stale, []);
  assert.equal(report.decided.length, packet.items.length);
  assert.equal(decisions.packet_id, PACKET_ID);
  assert.equal(decisions.approved_by, 'Sample Approver');
  // `seen` comes from the packet, never from the page.
  assert.deepEqual(decisions.clips[N1].seen, clipIn(packet, N1).seen);
  assert.deepEqual(decisions.people[NEWCOMER].seen, personIn(packet, NEWCOMER).seen);

  const judged = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions: reread, now: LATER });
  const eligible = (list, key, id) => list.find((item) => item[key] === id).eligible;
  // The group clip goes up too: the guest on camera, who is not in this packet, holds nothing
  // back (decision 34).
  for (const id of [N1, N2, N3, N4, R1, RG]) assert.equal(eligible(judged.clips, 'format_id', id), true, id);
  assert.equal(eligible(judged.people, 'participant_id', NEWCOMER), true);
  assert.equal(eligible(judged.people, 'participant_id', RETURNING), true);
  assert.equal(eligible(judged.headshots, 'participant_id', NEWCOMER), true);
});

for (const [what, change, pattern] of [
  ['title', (w) => { w.proposals.people[NEWCOMER].clips[0].title = 'Built one hire at a time'; }, /the title/],
  ['topic', (w) => { w.proposals.people[NEWCOMER].clips[0].topic_id = TOPIC_TWO; }, /the topic/],
  ['version', (w) => {
    const c = w.snapshot.clips.find((row) => row.format_id === N1);
    c.review_version = 'v2';
    c.siblings[0].review_version = 'v2';
    c.video.review_version = 'v2';
  }, /the version/],
  ['transcript', (w) => {
    w.snapshot.clips.find((row) => row.format_id === N1).captions.sha256 = 'captions-recut';
    w.transcripts[N1] = { captions_sha256: 'captions-recut', text: `${TRANSCRIPTS[N1]} Then we doubled the staff.` };
  }, /the transcript/],
]) {
  test(`changing the ${what} after approval makes that item stale, and evaluate no longer counts it`, () => {
    const w = batch();
    const packet = build(w);
    const choices = approveEverything(packet);
    change(w);
    const { decisions, report } = readChoices(w, packet, choices);
    assert.equal(decisions.clips[N1].stale, true);
    assert.equal(decisions.clips[N2].stale, undefined);
    const row = report.stale.find((entry) => entry.item_id === itemIdOf.clip(N1));
    assert.match(row.why, pattern);
    assert.equal(report.stale.length, 1);
    const judged = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions, now: LATER });
    const item = judged.clips.find((entry) => entry.format_id === N1);
    assert.equal(item.eligible, false);
    assert.ok(item.reasons.includes('approval_stale') || item.reasons.includes('version_changed'), item.reasons.join(','));
  });
}

test('a lead quote that is not word for word in a transcript is refused', () => {
  const w = batch((b) => { b.proposals.people[NEWCOMER].lead_quote.text = 'A great team is built one person at a time'; });
  refusedWith(() => build(w), /lead_quote\.text: not word for word in the transcript of its clip/);
});

test('a preview link carries a 72-hour expiry, and the page says until when', () => {
  const w = batch();
  const packet = build(w);
  const preview = clipIn(packet, N1).preview;
  assert.equal(Date.parse(preview.expires_at) - Date.parse(BUILT), PREVIEW_TTL_SECONDS * 1000);
  assert.equal(PREVIEW_TTL_SECONDS, 72 * 60 * 60);
  for (const address of [preview.stream, preview.thumbnail]) {
    const token = new URL(address).searchParams.get('token');
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(payload.exp - Date.parse(BUILT) / 1000, 72 * 60 * 60);
  }
  assert.equal(packet.previews_expire_at, preview.expires_at);
  assert.match(render(packet), /Preview works until Dec 4, 2026, 7:06 AM ET\./);
});

// ---------------------------------------------------------------------------------------------
// What the packet shows
// ---------------------------------------------------------------------------------------------

test('the packet follows the July packets\' field names and records what it was built from', () => {
  const packet = build(batch());
  assert.equal(packet.packet_id, PACKET_ID);
  assert.equal(packet.packet_type, 'public-2026-review');
  assert.equal(packet.created_at, BUILT);
  assert.deepEqual(Object.values(packet.production_boundary), Array(7).fill(false));
  for (const item of packet.items) {
    assert.deepEqual(Object.keys(item).sort(), ['content_sha256', 'ford_decision', 'ford_notes', 'item_id', 'item_kind', 'leader_name', 'leader_slug', 'participant_id', 'title']);
    assert.equal(item.ford_decision, null);
  }
  assert.equal(packet.sources.snapshot_sha256, 'ab'.repeat(32));
  assert.equal(packet.sources.snapshot_captured_at, CAPTURED);
});

test('the page says no signed release or other approval is needed, and shows no permission details (decision 34)', () => {
  // The visitor on camera in the group clip is not marked cleared. Nothing says so.
  const w = batch((b) => { b.inputs.group_rosters['GS-1'].others[0].cleared = false; });
  const packet = build(w);
  for (const person of packet.people) {
    assert.equal(Object.hasOwn(person, 'permission'), false);
    assert.equal(Object.hasOwn(person, 'delivery'), false);
    for (const clip of person.clips) {
      assert.equal(Object.hasOwn(clip, 'window_closed_at'), false);
      for (const other of clip.others) assert.deepEqual(Object.keys(other), ['label']);
    }
  }
  const html = render(packet);
  assert.match(html, /You cleared all of this content for release on Dec 5, 2026, so neither a signed release nor anyone else's approval is needed\./);
  assert.match(html, /What is listed under <strong>Worth knowing<\/strong> is for your information and holds nothing back\./);
  assert.match(html, /On camera: Robin Returning, Gus Guest; also Sample Visitor<\/p>/);
  assert.doesNotMatch(html, /No signed release|Delivery notice|Review window|<dt>Permission|not cleared/);
});

test('proposed clips come first, swaps after, and a returning leader sees today\'s profile beside the proposal', () => {
  const packet = build(batch());
  const newcomer = personIn(packet, NEWCOMER);
  assert.deepEqual(newcomer.clips.map((c) => [c.format_id, c.proposed]), [[N1, true], [N2, true], [N3, true], [N4, false]]);
  assert.equal(clipIn(packet, N1).lead_quote_source, true);
  assert.deepEqual(newcomer.profile.proposed.lead_quote, { format_id: N1, text: 'A good team is built one person at a time', clip_title: 'Built one person at a time' });
  assert.equal(newcomer.profile.current, null);
  const returning = personIn(packet, RETURNING);
  assert.equal(returning.new_to_site, false);
  assert.equal(returning.leader_slug, 'robin-returning');
  assert.deepEqual(returning.profile.current, {
    name: 'Robin Returning', role: 'Fractional COO', company: 'Sample Partners', lead_quote: 'Clarity is kind.', bio: 'Robin helps owners decide who decides.',
    linkedin_url: null, slug: 'robin-returning',
  });
  assert.deepEqual(returning.profile.proposed, { name: 'Robin Returning', role: null, company: null, lead_quote: null, bio: null, linkedin_url: null, quotes: [] });
  assert.deepEqual(clipIn(packet, RG).on_camera.map((p) => p.name), ['Robin Returning', 'Gus Guest']);
  const html = render(packet);
  assert.ok(html.indexOf('Built one person at a time') < html.indexOf('Other clips you can swap in (1)'));
  assert.ok(html.indexOf('Other clips you can swap in (1)') < html.indexOf('Write it down first'));
  assert.match(html, /On the site now/);
  assert.match(html, /On camera: Robin Returning, Gus Guest; also Sample Visitor/);
  assert.match(html, /Approve <span class="hint">\(nothing in it is confidential to a client\)<\/span>/);
});

test('people outside the packet are listed with why they wait', () => {
  const packet = build(batch());
  assert.deepEqual(packet.waiting.map((p) => [p.name, p.status]), [['Gus Guest', 'Ready for a packet, but not proposed in this one.']]);
});

test('feedback on the current version is shown for information, with nothing to tick, and holds nothing back', () => {
  const w = batch((b) => {
    b.snapshot.clips.find((c) => c.format_id === N2).feedback = [
      { format_id: N2, review_version: 'v1', revision: 1, note: 'Please cut the last sentence.', in_ms: 50000, out_ms: 61000, saved_at: '2026-11-12T12:00:00Z' },
      { format_id: N2, review_version: 'v0', revision: 1, note: 'An older note.', in_ms: null, out_ms: null, saved_at: '2026-10-12T12:00:00Z' },
    ];
  });
  const packet = build(w);
  const c = clipIn(packet, N2);
  assert.deepEqual(c.feedback.current.map((row) => row.note), ['Please cut the last sentence.']);
  assert.equal(c.feedback.earlier, 1);
  const html = render(packet);
  assert.match(html, /Please cut the last sentence\. <span class="small">\(Nov 12, 2026 at 0:50 to 1:01\)<\/span>/);
  assert.doesNotMatch(html, /An older note/);
  assert.doesNotMatch(html, /feedback-read|I have read their feedback|Tick the feedback box|class="warn/);
  const { decisions, report } = readChoices(w, packet, approveEverything(packet));
  assert.equal(decisions.clips[N2].decision, 'approve');
  assert.equal(Object.hasOwn(decisions.clips[N2], 'feedback_read'), false);
  assert.ok(!report.warnings.some((line) => /feedback/.test(line)), 'no warning about feedback');
  // Approved, the clip is eligible: their feedback is a warning, never a hold (decision 34).
  const judged = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions, now: LATER });
  const item = judged.clips.find((clip) => clip.format_id === N2);
  assert.equal(item.eligible, true, item.reasons.join(', '));
  assert.ok(item.warnings.includes('feedback_on_clip'));
});

test('names, titles and transcripts are escaped on the page', () => {
  const w = batch((b) => {
    b.snapshot.people.find((p) => p.participant_id === NEWCOMER).name = 'Nell <img src=x onerror=alert(1)>';
    b.transcripts[N3].text = `${TRANSCRIPTS[N3]} </script><script>alert(1)</script>`;
  });
  const html = render(build(w));
  assert.ok(html.includes('Nell &lt;img src=x onerror=alert(1)&gt;'), 'the name is on the page, escaped');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
  const data = html.slice(html.indexOf('id="packet-data">') + 17, html.indexOf('</script>', html.indexOf('id="packet-data">')));
  assert.equal(JSON.parse(data).packet_id, PACKET_ID);
});

test('the page carries the packet hash its choices must repeat', () => {
  const packet = build(batch());
  const html = render(packet);
  const sha = packetSha256(packet);
  assert.ok(html.includes(`"packet_sha256":"${sha}"`));
  assert.ok(html.includes(`Packet hash ${sha.slice(0, 12)}`));
});

// ---------------------------------------------------------------------------------------------
// What the builder refuses
// ---------------------------------------------------------------------------------------------

test('a proposed person who is not ready for a decision is refused, with the reason', () => {
  const w = batch((b) => { delete b.inputs.people[NEWCOMER].profile; });
  refusedWith(() => build(w), /not ready for a packet/);
});

test('someone the portal lists as withdrawn is still in the packet, with that under Worth knowing (decision 34)', () => {
  const w = batch((b) => { b.snapshot.people.find((p) => p.participant_id === NEWCOMER).status = 'withdrawn'; });
  const packet = build(w);
  const warning = personIn(packet, NEWCOMER).warnings.find((row) => row.code === 'portal_status');
  assert.equal(warning.text, 'Their status in the portal is "withdrawn".');
  assert.ok(render(packet).includes('Their status in the portal is &quot;withdrawn&quot;.'));
});

test('a ready clip of a proposed person with no title is refused', () => {
  const w = batch((b) => { delete b.proposals.people[NEWCOMER].alternates; });
  refusedWith(() => build(w), /Nell Newcomer: a ready clip \("Portal working title 6"\) has no title; add it to clips or alternates/);
});

test('a transcript read from another caption file, or none at all, is refused', () => {
  const stale = batch((b) => { b.transcripts[N2].captions_sha256 = 'captions-from-before'; });
  refusedWith(() => build(stale), /\("Cash is a story about timing"\) cannot be shown, because its downloaded transcript came from a different caption file/);
  const missing = batch((b) => { delete b.transcripts[N3]; });
  refusedWith(() => build(missing), /no transcript has been downloaded for it/);
});

test('a clip with no preview, or a preview on another host, is refused', () => {
  const none = batch((b) => { b.previews = previewsFor(b.snapshot); delete b.previews[N1]; });
  refusedWith(() => build(none), /"Built one person at a time" has no preview link on the video host/);
  const elsewhere = batch((b) => {
    b.previews = previewsFor(b.snapshot);
    b.previews[N1] = { ...b.previews[N1], stream: 'https://videos.example.com/x.m3u8' };
  });
  refusedWith(() => build(elsewhere), /has no preview link on the video host/);
});

test('someone new to the site needs a lead quote; a returning leader may keep theirs', () => {
  const w = batch((b) => { b.proposals.people[NEWCOMER].lead_quote = null; });
  refusedWith(() => build(w), /Nell Newcomer: someone new to the site needs a lead quote/);
  assert.equal(personIn(build(batch()), RETURNING).profile.proposed.lead_quote, null);
});

test('a proposals file for another batch, or a downloaded headshot that is not the chosen one, is refused', () => {
  const other = batch((b) => { b.proposals.batch_id = 'batch-two'; });
  refusedWith(() => build(other), /the proposals file is for a different batch/);
  const shot = batch((b) => { b.headshots[NEWCOMER].use_retouched = false; });
  refusedWith(() => build(shot), /the chosen headshot has not been downloaded, or a different file was/);
});

test('the proposals can be checked before any preview link is signed', () => {
  const check = (w) => packetProblems({ evaluation: w.evaluation, snapshot: w.snapshot, inputs: w.inputs, proposals: w.proposals, transcripts: w.transcripts, headshots: w.headshots, batchId: 'pilot' });
  assert.deepEqual(check(batch((b) => { b.previews = {}; })), []);
  const problems = check(batch((b) => {
    delete b.proposals.people[NEWCOMER].alternates;
    b.proposals.people[NEWCOMER].lead_quote.text = 'A great team is built one person at a time';
  }));
  assert.equal(problems.length, 2);
  assert.match(problems[0], /lead_quote\.text: not word for word in the transcript of its clip/);
  assert.match(problems[1], /a ready clip \("Portal working title 6"\) has no title/);
  // Someone not ready is named with the reason, as a problem rather than a crash.
  const unready = check(batch((b) => { delete b.inputs.people[NEWCOMER].profile; }));
  assert.equal(unready.length, 1);
  assert.match(unready[0], /not ready for a packet/);
  assert.throws(() => packetProblems({ batchId: 'Not A Batch' }), /not a batch id/);
});

test('packet ids follow the July form', () => {
  assert.equal(makePacketId({ date: '2026-12-01', batchId: 'pilot', sequence: 1 }), PACKET_ID);
  assert.equal(isPacketId(PACKET_ID), true);
  assert.equal(isPacketId('cv-review-2026-12-01-Pilot-001'), false);
  assert.throws(() => makePacketId({ date: '2026-12-01', batchId: 'pilot', sequence: 1000 }));
  assert.throws(() => makePacketId({ date: '12/01/2026', batchId: 'pilot', sequence: 1 }));
});

// ---------------------------------------------------------------------------------------------
// Reading the choices
// ---------------------------------------------------------------------------------------------

test('a choices file is checked field by field, without repeating notes', () => {
  const w = batch();
  const packet = build(w);
  const good = approveEverything(packet);
  const secret = 'a private note that must not be echoed';
  const bad = structuredClone(good);
  bad.choices['clip:not-in-this-packet'] = { decision: 'approve', decided_at: DECIDED, notes: '' };
  bad.choices[itemIdOf.person(NEWCOMER)] = { decision: 'confidential', decided_at: DECIDED, notes: secret };
  bad.choices[itemIdOf.headshot(NEWCOMER)] = { decision: 'approve', decided_at: null, notes: '', feedback_read: true };
  bad.choices[itemIdOf.clip(N1)] = { decision: 'hold', decided_at: DECIDED, notes: 'x'.repeat(NOTES_MAX + 1) };
  // The feedback tick is gone (decision 34): a choices file that still carries one is refused.
  bad.choices[itemIdOf.clip(N2)] = { decision: 'approve', decided_at: DECIDED, notes: '', feedback_read: true };
  bad.choices[itemIdOf.clip(N3)] = { decision: 'approve', decided_at: DECIDED };
  bad.extra = true;
  const result = parseChoices(bad, packet);
  assert.equal(result.ok, false);
  const text = result.errors.join('\n');
  assert.match(text, /choices file: unknown field extra/);
  assert.match(text, /not an item in this packet/);
  assert.match(text, new RegExp(`person:${NEWCOMER}: decision must be approve, hold or null`));
  assert.match(text, new RegExp(`headshot:${NEWCOMER}: unknown field feedback_read`));
  assert.match(text, new RegExp(`headshot:${NEWCOMER}: decided_at must be a timestamp`));
  assert.match(text, new RegExp(`clip:${N2}: unknown field feedback_read`));
  assert.match(text, new RegExp(`clip:${N3}: notes is missing`));
  assert.match(text, new RegExp(`clip:${N1}: notes must be text of at most ${NOTES_MAX} characters`));
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes('not-in-this-packet'));
});

test('choices made on another build of the packet, or dated in the future, are refused', () => {
  const w = batch();
  const packet = build(w);
  const other = { ...approveEverything(packet), packet_sha256: 'cd'.repeat(32) };
  refusedWith(() => readChoices(w, packet, other), /made on a different build of this packet/);
  const future = approveEverything(packet, { [itemIdOf.clip(N1)]: { decision: 'approve', decided_at: '2026-12-02T00:00:00Z', notes: '' } });
  refusedWith(() => readChoices(w, packet, future), /dated in the future/);
});

test('an approved item that is gone from the proposals, or cannot be re-read, is stale', () => {
  const w = batch();
  const packet = build(w);
  const choices = approveEverything(packet);
  delete w.proposals.people[NEWCOMER].alternates;
  delete w.transcripts[N2];
  const { decisions, report } = readChoices(w, packet, choices);
  assert.equal(decisions.clips[N4].stale, true);
  assert.equal(decisions.clips[N2].stale, true);
  assert.equal(decisions.people[NEWCOMER].stale, undefined);
  const why = (id) => report.stale.find((row) => row.item_id === itemIdOf.clip(id)).why;
  assert.equal(why(N4), 'It is no longer in the proposals.');
  assert.equal(why(N2), 'It cannot be checked now: no transcript has been downloaded for it.');
  assert.equal(report.stale.length, 2);
  assert.ok(describeDecisions(packet, report).includes('Stale, needs a new look: Nell Newcomer: "Write it down first". It is no longer in the proposals.'));
  const judged = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions, now: LATER });
  for (const id of [N2, N4]) assert.equal(judged.clips.find((c) => c.format_id === id).eligible, false, id);
});

test('holds, confidential marks, notes and undecided items are recorded as given', () => {
  const w = batch();
  const packet = build(w);
  const choices = approveEverything(packet, {
    [itemIdOf.clip(N3)]: { decision: 'confidential', decided_at: DECIDED, notes: 'Names a client.' },
    [itemIdOf.clip(N4)]: { decision: null, decided_at: null, notes: 'Maybe later.' },
    [itemIdOf.clip(R1)]: { decision: 'hold', decided_at: DECIDED, notes: '' },
  });
  delete choices.choices[itemIdOf.clip(RG)];
  const { decisions, report } = readChoices(w, packet, choices);
  assert.equal(decisions.clips[N3].decision, 'confidential');
  assert.equal(decisions.clips[N3].notes, 'Names a client.');
  assert.equal(decisions.clips[R1].decision, 'hold');
  assert.equal(Object.hasOwn(decisions.clips, N4), false);
  assert.equal(Object.hasOwn(decisions.clips, RG), false);
  assert.deepEqual(report.undecided.map((row) => row.item_id).sort(), [itemIdOf.clip(N4), itemIdOf.clip(RG)].sort());
  assert.deepEqual(report.notes_only.map((row) => row.notes), ['Maybe later.']);
  const judged = evaluate({ snapshot: w.snapshot, inputs: w.inputs, decisions, now: LATER });
  assert.ok(judged.clips.find((c) => c.format_id === N3).reasons.includes('client_confidential'));
});

test('combinations worth a second look are reported, and read back in plain sentences', () => {
  const w = batch();
  const packet = build(w);
  const choices = approveEverything(packet, {
    [itemIdOf.clip(N1)]: { decision: 'hold', decided_at: DECIDED, notes: '' },
    [itemIdOf.person(RETURNING)]: { decision: 'hold', decided_at: DECIDED, notes: 'Waiting on a new role.' },
  });
  const { report } = readChoices(w, packet, choices);
  assert.ok(report.warnings.includes('Nell Newcomer: the lead quote comes from a clip that is not approved.'));
  assert.ok(report.warnings.includes('Robin Returning: 2 clips are approved, and the profile is not. Nothing of theirs publishes until it is.'));
  const lines = describeDecisions(packet, report);
  assert.ok(lines.includes('Nell Newcomer: profile approved.'));
  assert.ok(lines.includes('  Headshot approved.'));
  assert.ok(lines.includes('  Clips approved: "Cash is a story about timing", "Hire for next year", "Write it down first".'));
  assert.ok(lines.includes('  Held: "Built one person at a time".'));
  assert.ok(lines.includes('Robin Returning: profile held.'));
  assert.ok(lines.includes("  Note on Robin Returning's profile: Waiting on a new role."));
  assert.ok(lines.includes('Check: Nell Newcomer: the lead quote comes from a clip that is not approved.'));
});

test('a person\'s content hash covers the profile as it would be written', () => {
  const base = {
    participant_id: NEWCOMER,
    publish_under: ROW_NEWCOMER,
    new_to_site: true,
    name: 'Nell Newcomer',
    role: 'Fractional CFO',
    company: 'Sample Books',
    lead_quote: { format_id: N1, text: 'A good team is built one person at a time' },
    bio: null,
    linkedin_url: null,
    quotes: [{ format_id: N1, text: 'A good team is built one person at a time' }],
  };
  const hash = personContentSha256(base);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(personContentSha256({ ...base }), hash);
  const changes = [
    { role: 'CFO' }, { company: null }, { bio: 'x' }, { name: 'Nell N.' }, { lead_quote: null }, { new_to_site: false },
    { linkedin_url: 'https://www.linkedin.com/in/sample-nell' }, { quotes: [] },
    { quotes: [{ format_id: N2, text: 'A good team is built one person at a time' }] },
  ];
  for (const change of changes) {
    assert.notEqual(personContentSha256({ ...base, ...change }), hash, Object.keys(change)[0]);
  }
  assert.throws(() => personContentSha256({ ...base, extra: 1 }));
  const { bio, ...missing } = base;
  assert.throws(() => personContentSha256(missing));
  // A change in the profile marks the person stale.
  const w = batch();
  const packet = build(w);
  const choices = approveEverything(packet);
  w.inputs.people[NEWCOMER].profile.role = 'Fractional CEO';
  const { decisions, report } = readChoices(w, packet, choices);
  assert.equal(decisions.people[NEWCOMER].stale, true);
  assert.match(report.stale.find((row) => row.item_id === itemIdOf.person(NEWCOMER)).why, /the role/);
});
