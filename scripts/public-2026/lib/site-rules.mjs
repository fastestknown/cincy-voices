// Sorts the differences between two renderings of one page into four bins.
//
//   noise       build or per-render variation a visitor would not call a change
//   expected    one of the changes the update is meant to make
//   follows     a knock-on effect of an expected change, within what the database allows
//   unexpected  everything else
//
// "Expected" here means three things and no others: a page that is meant to be new, the
// copy-link button on a leader profile, and content from withheld clips going away (with any
// quote taken from one). A knock-on effect is, for example, a clip count that drops by the
// number of clips withheld, or a public clip that moves up into a freed slot.
//
// One check runs whatever else is true: nothing withheld may be in the candidate. A hit is
// reported as "withheld-still-present" and counts as unexpected.
//
// Pure functions: no network, files, environment or clock. An item that matched a withheld
// row carries that row's ID and never its words. Text nobody could explain is carried as
// found, so a printed report belongs outside the repository.
import { diffPages, findNeedles } from './site-diff.mjs';

const squash = value => String(value ?? '').toLowerCase().replace(/\s+/g, '');
// Pages wrap a clip's words in quote marks and sometimes cut them short with an ellipsis.
const bare = value =>
  String(value ?? '')
    .replace(/^\[(?:alt|aria-label)\]\s*/, '')
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '')
    .replace(/(?:\.\.\.|…)$/, '');
const key = value => squash(bare(value));

// Shorter than this, a match against a transcript says too little to rely on.
const MIN_MATCH = 20;
const MIN_NEEDLE = 25;
// findNeedles matches a long needle on its first 80 characters.
const PROBE = 80;
// Lines that travel with one showing of a clip or quote: name, role, image text, duration, marks.
const LINES_PER_ITEM = 6;

const DURATION = /^(?:\d+s|\d+:\d{2})$/;
const MUX_IMAGE = /^https:\/\/image\.mux\.com\/([A-Za-z0-9]{20,})\//;
// A number followed by one of these labels is a stat. "fixed" stats never change.
const STAT_LABELS = [
  ['video clips', 'clips'],
  ['pull quotes', 'quotes'],
  ['leaders captured', 'fixed'],
  ['topic threads', 'fixed'],
  ['clips', 'clips'],
  ['quotes', 'quotes'],
  ['minutes', 'minutes'],
  ['topics', 'fixed'],
];

// The same split the site uses when it picks a sentence to show.
function sentencesOf(text) {
  const value = String(text ?? '');
  return (value.match(/[^.!?]+[.!?]+/g) ?? [value]).map(part => part.trim().replace(/^,\s*/, '')).filter(Boolean);
}

const toSource = text => ({ text: squash(text), starts: sentencesOf(text).map(squash).filter(Boolean) });
const probeOf = text => squash(String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, PROBE));

// True when page text is an excerpt of a transcript or quote that begins where the whole
// text or one of its sentences begins. A site shows a clip's words from a sentence start, so
// this catches every excerpt while a common phrase in the middle of a sentence ("fractional
// leadership") does not make a heading or a menu label look like somebody's words.
function isExcerpt(probe, source) {
  if (probe.length < MIN_MATCH) return false;
  if (source.text.startsWith(probe)) return true;
  if (source.text.length >= MIN_MATCH && probe.startsWith(source.text)) return true;
  return source.starts.some(start => start.startsWith(probe) || (start.length >= MIN_MATCH && probe.startsWith(start)));
}

// ---------------------------------------------------------------------------
// Truth

// Turns rows read with the public key into what the rules need.
//   leaders   [{ id, slug, name, role, company }]
//   segments  [{ id, leader_id, text, mux_playback_id, duration_ms, usage_rights }]  every readable clip row
//   quotes    [{ id, leader_id, segment_id, quote_text }]
export function buildTruth({ leaders = [], segments = [], quotes = [], withheldValue = 'withheld' } = {}) {
  const slugById = new Map(leaders.map(leader => [leader.id, leader.slug]));
  const readable = new Set(segments.map(segment => segment.id));
  const withheldRows = segments.filter(segment => segment.usage_rights === withheldValue);
  const publicRows = segments.filter(segment => segment.usage_rights !== withheldValue);
  const withheldIds = new Set(withheldRows.map(segment => segment.id));
  const publicVideoIds = new Set(publicRows.map(segment => segment.mux_playback_id).filter(Boolean));

  // The site shows a quote only if it has no clip, or its clip is readable and not withheld.
  const isHidden = quote => Boolean(quote.segment_id) && (withheldIds.has(quote.segment_id) || !readable.has(quote.segment_id));

  const publicSources = [
    ...publicRows.map(segment => toSource(segment.text)),
    ...quotes.filter(quote => !isHidden(quote)).map(quote => toSource(quote.quote_text)),
  ].filter(source => source.text.length >= MIN_MATCH);
  const alsoPublic = probe => publicSources.some(source => source.text.includes(probe));

  const withheld = withheldRows.map(segment => {
    const videoId = segment.mux_playback_id || null;
    return {
      id: segment.id,
      leaderSlug: slugById.get(segment.leader_id) ?? null,
      source: toSource(segment.text),
      sentences: sentencesOf(segment.text),
      // A video shared with a public clip (one long recording, several clips) stays on the site.
      videoId: videoId && !publicVideoIds.has(videoId) ? videoId : null,
      sharedVideoId: videoId && publicVideoIds.has(videoId) ? videoId : null,
      minutes: (Number(segment.duration_ms) || 0) / 60000,
    };
  });

  const hiddenQuotes = quotes.filter(isHidden).map(quote => ({
    id: quote.id,
    leaderSlug: slugById.get(quote.leader_id) ?? null,
    source: toSource(quote.quote_text),
    raw: String(quote.quote_text ?? ''),
    // A quote taken from a withheld clip is the same item as that clip when counting.
    group: withheldIds.has(quote.segment_id) ? `clip:${quote.segment_id}` : `quote:${quote.id}`,
  }));

  const attributions = new Set();
  for (const leader of leaders) {
    const name = String(leader.name ?? '').trim();
    const role = String(leader.role ?? '').trim();
    const company = String(leader.company ?? '').trim();
    const forms = [name, `${name} speaking`, `— ${name}`, `-- ${name}`, role, company];
    if (role && company) forms.push(`${role}, ${company}`, `${role} · ${company}`);
    for (const form of forms) if (squash(form)) attributions.add(squash(form));
  }

  const perLeader = new Map();
  const tallyFor = slug => {
    if (!perLeader.has(slug)) perLeader.set(slug, { clips: 0, quotes: 0, minutes: 0 });
    return perLeader.get(slug);
  };
  for (const clip of withheld) {
    const entry = tallyFor(clip.leaderSlug);
    entry.clips += 1;
    entry.minutes += clip.minutes;
  }
  for (const quote of hiddenQuotes) tallyFor(quote.leaderSlug).quotes += 1;
  const totals = { clips: withheld.length, quotes: hiddenQuotes.length, minutes: withheld.reduce((sum, clip) => sum + clip.minutes, 0) };

  // What to look for in a rendering. Words a public clip also says are left out: the public
  // clip puts them on the site by right, so finding them proves nothing. They are counted.
  const needles = [];
  const overlaps = new Set();
  const groupOf = new Map();
  for (const clip of withheld) {
    groupOf.set(`clip:${clip.id}`, `clip:${clip.id}`);
    for (const sentence of clip.sentences) {
      if (squash(sentence).length < MIN_NEEDLE) continue;
      if (alsoPublic(probeOf(sentence))) overlaps.add(`clip:${clip.id}`);
      else needles.push({ id: `clip:${clip.id}`, text: sentence });
    }
    if (clip.videoId) needles.push({ id: `clip:${clip.id}`, videoId: clip.videoId });
  }
  for (const quote of hiddenQuotes) {
    groupOf.set(`quote:${quote.id}`, quote.group);
    if (quote.source.text.length < MIN_NEEDLE) continue;
    if (alsoPublic(probeOf(quote.raw))) overlaps.add(`quote:${quote.id}`);
    else needles.push({ id: `quote:${quote.id}`, text: quote.raw });
  }

  return {
    withheld,
    hiddenQuotes,
    publicSources,
    publicVideoIds,
    withheldVideoIds: new Map(withheld.filter(clip => clip.videoId).map(clip => [clip.videoId, clip.id])),
    sharedVideoIds: new Set(withheld.map(clip => clip.sharedVideoId).filter(Boolean)),
    attributions,
    perLeader,
    totals,
    needles,
    overlaps: [...overlaps].sort(),
    groupOf,
  };
}

function isPublicText(run, truth) {
  const probe = key(run);
  return truth.publicSources.some(source => isExcerpt(probe, source));
}

// A name, a job title, a company or a clip length: lines that sit beside a clip or a quote. So
// does a mark with no letter or digit in it, such as a quote mark the page sets on its own.
function isAccompanying(run, truth) {
  const shown = String(run ?? '').replace(/^\[(?:alt|aria-label)\]\s*/, '');
  if (!/[\p{L}\p{N}]/u.test(shown)) return true;
  const text = bare(run).trim();
  return DURATION.test(text) || truth.attributions.has(squash(text));
}

// The withheld clip or hidden quote a run of page text belongs to, as "clip:<id>" or "quote:<id>".
// A name or a job title never belongs to one: a speaker saying their own title is not a leak.
function withheldOwner(run, truth) {
  if (isAccompanying(run, truth)) return null;
  const probe = key(run);
  if (probe.length < MIN_MATCH) return null;
  if (truth.publicSources.some(source => isExcerpt(probe, source))) return null;
  for (const clip of truth.withheld) if (isExcerpt(probe, clip.source)) return `clip:${clip.id}`;
  for (const quote of truth.hiddenQuotes) if (isExcerpt(probe, quote.source)) return `quote:${quote.id}`;
  return null;
}

// IDs of withheld clips and hidden quotes that show up anywhere in a rendering.
function foundIn(facts, truth) {
  const found = new Map(); // id -> where
  const note = (id, where) => {
    if (!found.has(id)) found.set(id, new Set());
    found.get(id).add(where);
  };
  for (const hit of findNeedles(facts, truth.needles)) {
    if (hit.inVisibleText) note(hit.id, 'visible text');
    if (hit.inPayload) note(hit.id, 'page data');
    if (hit.inVideoIds) note(hit.id, 'video');
  }
  // A site can also cut a sentence short, so each visible run is matched on its own.
  for (const run of facts.text ?? []) {
    const owner = withheldOwner(run, truth);
    if (owner) note(owner, 'visible text');
  }
  return found;
}

// ---------------------------------------------------------------------------
// Stats

// A stat is a number and a label, as one run ("12 Clips") or as neighbouring runs
// ("12", "Clips" or "262", "Video", "Clips"). `index` is the run that carries the number.
function readStats(text) {
  const stats = [];
  const labelOf = label => STAT_LABELS.find(([name]) => name === label);
  for (let i = 0; i < text.length; i++) {
    const run = String(text[i]).trim();
    const joined = /^(\d+)\s+(\D.*)$/.exec(run);
    if (joined) {
      const match = labelOf(joined[2].trim().toLowerCase());
      if (match) stats.push({ label: match[0], kind: match[1], value: Number(joined[1]), index: i });
      continue;
    }
    if (!/^\d+$/.test(run)) continue;
    const next = [text[i + 1] ?? '', text[i + 2] ?? ''].map(value => String(value).trim().toLowerCase());
    const match = labelOf(`${next[0]} ${next[1]}`) ?? labelOf(next[0]);
    if (match) stats.push({ label: match[0], kind: match[1], value: Number(run), index: i });
  }
  return stats;
}

// ---------------------------------------------------------------------------
// One page

const stripBuildHash = value =>
  String(value ?? '')
    .replace(/\?.*$/, '')
    .replace(/\/(opengraph-image|twitter-image|icon|apple-icon)-[a-z0-9]{4,}$/i, '/$1');

function takeOne(list, value) {
  const at = list.indexOf(value);
  if (at === -1) return false;
  list.splice(at, 1);
  return true;
}

const leaderSlugOf = path => /^\/leaders\/([^/?#]+)\/?$/.exec(path)?.[1] ?? null;

// base, candidate: { status, facts, location } where facts is extractPage()'s result, or null
// when the page did not render, and location is where a redirect leads.
// expect: { newPages, copyLinkRuns, rotatingPosterPaths }.
export function classifyPage({ path, base, candidate, truth, expect = {} }) {
  const out = { path, noise: [], expected: [], follows: [], unexpected: [] };
  const add = (bin, kind, detail = {}) => out[bin].push({ kind, ...detail });
  const baseOk = base?.status === 200 && Boolean(base.facts);
  const candidateOk = candidate?.status === 200 && Boolean(candidate.facts);

  // Whatever else is true, nothing withheld may be in the candidate.
  if (candidateOk) {
    for (const [id, where] of foundIn(candidate.facts, truth)) {
      add('unexpected', 'withheld-still-present', { id, where: [...where].sort().join(', ') });
    }
  }

  if (!baseOk || !candidateOk) {
    if (!baseOk && candidateOk) {
      if ((expect.newPages ?? []).includes(path)) add('expected', 'new-page');
      else add('unexpected', 'page-appeared', { baseStatus: base?.status ?? null });
    } else if (baseOk && !candidateOk) {
      add('unexpected', 'page-missing', { candidateStatus: candidate?.status ?? null });
    } else if ((base?.status ?? null) !== (candidate?.status ?? null)) {
      add('unexpected', 'status-changed', { baseStatus: base?.status ?? null, candidateStatus: candidate?.status ?? null });
    } else if ((base?.location ?? null) !== (candidate?.location ?? null)) {
      // Two redirects with the same status that lead to different places.
      add('unexpected', 'redirect-changed', { base: base?.location ?? null, candidate: candidate?.location ?? null });
    }
    return out;
  }

  // ── Stats, judged before anything is compared ────────
  // A changed number is swapped for the same marker on both sides. Left in, a "2" that means
  // quotes on one side and clips on the other would be lined up as if nothing had moved.
  const slug = leaderSlugOf(path);
  const bounds = (slug ? truth.perLeader.get(slug) : truth.totals) ?? { clips: 0, quotes: 0, minutes: 0 };
  const limit = { clips: bounds.clips, quotes: bounds.quotes, minutes: Math.ceil(bounds.minutes) + (bounds.clips > 0 ? 1 : 0), fixed: 0 };
  const baseText = [...(base.facts.text ?? [])];
  const candidateText = [...(candidate.facts.text ?? [])];
  const candidateStats = readStats(candidateText);
  const used = new Set();
  const statItems = [];
  for (const before of readStats(baseText)) {
    const at = candidateStats.findIndex((stat, index) => !used.has(index) && stat.label === before.label);
    if (at === -1) continue;
    used.add(at);
    const after = candidateStats[at];
    if (after.value === before.value) continue;
    const drop = before.value - after.value;
    const allowed = drop > 0 && drop <= limit[before.kind];
    const marker = `\u0000stat ${statItems.length}`;
    baseText[before.index] = marker;
    candidateText[after.index] = marker;
    statItems.push(
      allowed
        ? ['follows', { label: before.label, base: before.value, candidate: after.value }]
        : ['unexpected', { label: before.label, base: before.value, candidate: after.value, allowedDrop: limit[before.kind] }],
    );
  }

  const diff = diffPages({ ...base.facts, text: baseText }, { ...candidate.facts, text: candidateText });
  const textRemoved = [...diff.textRemoved];
  const textAdded = [...diff.textAdded];
  const imagesRemoved = [...diff.imagesRemoved];
  const imagesAdded = [...diff.imagesAdded];
  const videoRemoved = [...diff.videoIdsRemoved];
  const videoAdded = [...diff.videoIdsAdded];
  const linksRemoved = [...diff.linksRemoved];

  // ── Noise ────────────────────────────────────────────
  for (const change of diff.metaChanged) {
    if (stripBuildHash(change.base) === stripBuildHash(change.candidate)) add('noise', 'build-hash', { key: change.key });
    else add('unexpected', 'meta-changed', { key: change.key, base: change.base, candidate: change.candidate });
  }
  if ((expect.rotatingPosterPaths ?? []).includes(path)) {
    // The page picks its first background video at random. The video is listed on both
    // sides; only which poster image is in the markup differs.
    const onBoth = new Set((base.facts.videoIds ?? []).filter(id => (candidate.facts.videoIds ?? []).includes(id)));
    for (const list of [imagesRemoved, imagesAdded]) {
      for (const url of [...list]) {
        const id = MUX_IMAGE.exec(url)?.[1];
        if (id && onBoth.has(id)) {
          takeOne(list, url);
          add('noise', 'poster-rotation', { id });
        }
      }
    }
  }

  // ── Expected: withheld content going away ────────────
  const affected = foundIn(base.facts, truth);
  const gone = new Set();
  const goneAsText = new Set();
  // Each showing of withheld words is one place on the page.
  let places = 0;
  for (const run of [...textRemoved]) {
    const owner = withheldOwner(run, truth);
    if (!owner) continue;
    takeOne(textRemoved, run);
    gone.add(owner);
    goneAsText.add(owner);
    places += 1;
    add('expected', 'withheld-text', { id: owner });
  }
  for (const id of [...videoRemoved]) {
    const clip = truth.withheldVideoIds.get(id);
    if (!clip) continue;
    takeOne(videoRemoved, id);
    gone.add(`clip:${clip}`);
    add('expected', 'withheld-video', { id: `clip:${clip}` });
  }
  for (const url of [...imagesRemoved]) {
    const clip = truth.withheldVideoIds.get(MUX_IMAGE.exec(url)?.[1]);
    if (!clip) continue;
    takeOne(imagesRemoved, url);
    gone.add(`clip:${clip}`);
    add('expected', 'withheld-thumbnail', { id: `clip:${clip}` });
  }
  // A clip and a quote taken from it count once.
  const items = new Set([...affected.keys(), ...gone].map(id => truth.groupOf.get(id) ?? id)).size;
  // A clip that showed only as a video or a thumbnail is a place too.
  for (const id of gone) if (!goneAsText.has(id)) places += 1;

  // ── Expected: the copy-link button ───────────────────
  if (slug) {
    for (const run of expect.copyLinkRuns ?? []) {
      if (takeOne(textAdded, run)) add('expected', 'copy-link', { run });
    }
  }

  // ── Follows: stats ───────────────────────────────────
  for (const [bin, detail] of statItems) add(bin, 'stat', detail);

  // ── Follows: only on a page that carried withheld content ──
  if (items > 0) {
    let moved = 0;
    for (const run of [...textRemoved]) {
      if (!textAdded.includes(run) || !(isPublicText(run, truth) || isAccompanying(run, truth))) continue;
      takeOne(textRemoved, run);
      takeOne(textAdded, run);
      moved += 1;
      add('follows', 'moved', { run });
    }

    // A public clip or quote that takes a freed place. One for one, never more.
    let backfilled = 0;
    for (const run of [...textAdded]) {
      if (backfilled >= items) break;
      if (!isPublicText(run, truth)) continue;
      takeOne(textAdded, run);
      backfilled += 1;
      add('follows', 'backfill-text', { run });
    }
    let videos = 0;
    for (const id of [...videoAdded]) {
      if (videos >= items) break;
      if (!truth.publicVideoIds.has(id)) continue;
      takeOne(videoAdded, id);
      videos += 1;
      add('follows', 'backfill-video', { id });
    }
    let thumbnails = 0;
    for (const url of [...imagesAdded]) {
      if (thumbnails >= items) break;
      if (!truth.publicVideoIds.has(MUX_IMAGE.exec(url)?.[1])) continue;
      takeOne(imagesAdded, url);
      thumbnails += 1;
      add('follows', 'backfill-thumbnail', { url });
    }

    // Names, roles, image text, durations and marks that belonged to what left or arrived.
    // Every place has its own, so a clip and its quote shown apart bring two sets.
    const budget = LINES_PER_ITEM * (Math.max(items, places) + backfilled + moved);
    for (const list of [textRemoved, textAdded]) {
      let spent = 0;
      for (const run of [...list]) {
        if (spent >= budget) break;
        if (!isAccompanying(run, truth)) continue;
        takeOne(list, run);
        spent += 1;
        add('follows', 'accompanying-line', { run });
      }
    }
    // A thumbnail cut from a recording that public clips also use.
    let shared = 0;
    for (const url of [...imagesRemoved]) {
      if (shared >= items) break;
      if (!truth.sharedVideoIds.has(MUX_IMAGE.exec(url)?.[1])) continue;
      takeOne(imagesRemoved, url);
      shared += 1;
      add('follows', 'accompanying-thumbnail', { url });
    }
    // The recording itself, when no public clip on this page uses it.
    let recordings = 0;
    for (const id of [...videoRemoved]) {
      if (recordings >= items) break;
      if (!truth.sharedVideoIds.has(id)) continue;
      takeOne(videoRemoved, id);
      recordings += 1;
      add('follows', 'accompanying-video', { id });
    }
    // The link to a leader whose only item on this page was withheld.
    for (const link of [...linksRemoved]) {
      const linked = leaderSlugOf(link);
      if (!linked || !truth.perLeader.has(linked)) continue;
      takeOne(linksRemoved, link);
      add('follows', 'accompanying-link', { link });
    }
  }

  // ── Everything left is a surprise ────────────────────
  for (const run of textRemoved) add('unexpected', 'text-removed', { run });
  for (const run of textAdded) {
    const owner = withheldOwner(run, truth);
    if (owner) add('unexpected', 'withheld-text-added', { id: owner });
    else add('unexpected', 'text-added', { run });
  }
  for (const url of imagesRemoved) add('unexpected', 'image-removed', { url });
  for (const url of imagesAdded) {
    const clip = truth.withheldVideoIds.get(MUX_IMAGE.exec(url)?.[1]);
    if (clip) add('unexpected', 'withheld-thumbnail-added', { id: `clip:${clip}` });
    else add('unexpected', 'image-added', { url });
  }
  for (const id of videoRemoved) add('unexpected', 'video-removed', { id });
  for (const id of videoAdded) {
    const clip = truth.withheldVideoIds.get(id);
    if (clip) add('unexpected', 'withheld-video-added', { id: `clip:${clip}` });
    else add('unexpected', 'video-added', { id });
  }
  for (const link of linksRemoved) add('unexpected', 'link-removed', { link });
  for (const link of diff.linksAdded) add('unexpected', 'link-added', { link });
  for (const block of diff.jsonLdRemoved) add('unexpected', 'structured-data-removed', { block });
  for (const block of diff.jsonLdAdded) add('unexpected', 'structured-data-added', { block });
  return out;
}

// The sitemap: only pages that are meant to be new may appear, and none may leave.
export function classifySitemap({ basePaths = [], candidatePaths = [], expect = {} }) {
  const out = { path: '/sitemap.xml', noise: [], expected: [], follows: [], unexpected: [] };
  const before = new Set(basePaths);
  const after = new Set(candidatePaths);
  for (const path of after) {
    if (before.has(path)) continue;
    if ((expect.newPages ?? []).includes(path)) out.expected.push({ kind: 'sitemap-entry', entry: path });
    else out.unexpected.push({ kind: 'sitemap-entry-added', entry: path });
  }
  for (const path of before) if (!after.has(path)) out.unexpected.push({ kind: 'sitemap-entry-removed', entry: path });
  return out;
}

// Totals over classifyPage and classifySitemap results. `stillPresent` is the part of
// `unexpected` that is withheld content found in the candidate.
export function tally(results) {
  const totals = { pages: 0, noise: 0, expected: 0, follows: 0, unexpected: 0, stillPresent: 0 };
  for (const result of results ?? []) {
    totals.pages += 1;
    for (const bin of ['noise', 'expected', 'follows', 'unexpected']) totals[bin] += result[bin].length;
    totals.stillPresent += result.unexpected.filter(item => item.kind === 'withheld-still-present').length;
  }
  return totals;
}

// A page with a loading state starts streaming before it knows the page is missing, so it
// answers 200 with the not-found body. For comparing, that is a missing page.
export function isNotFoundBody(html) {
  const source = String(html ?? '');
  return source.includes('NEXT_NOT_FOUND') && /<meta name="robots" content="noindex"/.test(source);
}
