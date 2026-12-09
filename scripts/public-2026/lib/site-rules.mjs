// Sorts the differences between two renderings of one page into four bins.
//
//   noise       build or per-render variation a visitor would not call a change
//   expected    one of the changes the update is meant to make
//   follows     a knock-on effect of an expected change, within what the database allows
//   unexpected  everything else
//
// "Expected" here means four things and no others: a page that is meant to be new, the
// copy-link button on a leader profile, content from withheld clips going away (with any
// quote taken from one), and a share page that stops answering for a withheld clip or under
// another leader's name. A knock-on effect is, for example, a clip count that drops by the
// number of clips withheld, or a public clip that moves up into a freed slot.
//
// A knock-on effect is tied to the item that caused it. A name, a job title, a leader link or
// a headshot is accepted only for the leader of an item that left or arrived on that page, so
// a quote that changes hands, or a card whose link and photo are swapped, stays a surprise.
//
// One check runs whatever else is true: nothing withheld may be in the candidate, in the
// visible text, the head tags, the page data or the video list. A hit is reported as
// "withheld-still-present" and counts as unexpected. Words are matched two ways: from the start
// of the text or of a sentence (which also catches a short line cut off with an ellipsis), and
// as any run of eight words in a row (which catches a line shown from the middle or lightly
// edited). Words a public clip also says are not searched for.
//
// Pure functions: no network, files, environment or clock. An item that matched a withheld
// row carries that row's ID and never its words. Text nobody could explain is carried as
// found, so a printed report belongs outside the repository.
import { diffPages, findNeedles } from './site-diff.mjs';

const squash = value => String(value ?? '').toLowerCase().replace(/\s+/g, '');
const ATTRIBUTE_PREFIX = /^\[(?:alt|aria-label|title)\]\s*/;
// Pages wrap a clip's words in quote marks and sometimes cut them short with an ellipsis.
const bare = value =>
  String(value ?? '')
    .replace(ATTRIBUTE_PREFIX, '')
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '')
    .replace(/(?:\.\.\.|…)$/, '');
const key = value => squash(bare(value));

// Shorter than this, a match against a transcript says too little to rely on.
const MIN_MATCH = 20;
const MIN_NEEDLE = 25;
// findNeedles matches a long needle on its first 80 characters.
const PROBE = 80;
// This many words in a row, found on a page, are taken to be the same words.
const RUN_WORDS = 8;
// Lines that travel with one showing of a clip or quote: name, role, image text, duration, marks.
const LINES_PER_ITEM = 6;
// Link and image places that travel with one showing: the leader link (often twice), a headshot, a thumbnail.
const PLACES_PER_ITEM = 4;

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
// Head tags that hold words, and head tags that hold the address of an image.
const META_TEXT = ['title', 'description', 'ogTitle', 'ogDescription', 'twitterTitle', 'twitterDescription'];
const META_IMAGE = ['ogImage', 'twitterImage'];

// The same split the site uses when it picks a sentence to show.
function sentencesOf(text) {
  const value = String(text ?? '');
  return (value.match(/[^.!?]+[.!?]+/g) ?? [value]).map(part => part.trim().replace(/^,\s*/, '')).filter(Boolean);
}

const toSource = text => ({ text: squash(text), starts: sentencesOf(text).map(squash).filter(Boolean) });
const probeOf = text => squash(String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, PROBE));

// Words as a reader hears them: letters and digits, lower case, no punctuation.
const wordsOf = text => String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
function* runsIn(words) {
  for (let i = 0; i + RUN_WORDS <= words.length; i++) yield words.slice(i, i + RUN_WORDS).join(' ');
}
// Page data is JSON inside a script, so a quote mark or a line break arrives escaped.
const unescapeJson = value =>
  String(value ?? '').replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (match, hex, char) =>
    hex !== undefined ? String.fromCharCode(parseInt(hex, 16)) : 'nrtbf'.includes(char) ? ' ' : char);

// True when page text is an excerpt of a transcript or quote that begins where the whole
// text or one of its sentences begins. A site shows a clip's words from a sentence start, so
// this catches every such excerpt while a common phrase in the middle of a sentence
// ("fractional leadership") does not make a heading or a menu label look like somebody's words.
function isExcerpt(probe, source) {
  if (probe.length < MIN_MATCH) return false;
  if (source.text.startsWith(probe)) return true;
  if (source.text.length >= MIN_MATCH && probe.startsWith(source.text)) return true;
  return source.starts.some(start => start.startsWith(probe) || (start.length >= MIN_MATCH && probe.startsWith(start)));
}

// The page reader marks where a link starts and where an image sits, in reading order:
// "[link] <address>", "[img] <address>" or "[img] <address> in <address of the link around it>".
function parseMarker(entry) {
  const text = String(entry ?? '');
  if (text.startsWith('[link] ')) return { type: 'link', address: text.slice(7), inside: null };
  if (!text.startsWith('[img] ')) return null;
  const rest = text.slice(6);
  const at = rest.lastIndexOf(' in ');
  return at === -1 ? { type: 'img', address: rest, inside: null } : { type: 'img', address: rest.slice(0, at), inside: rest.slice(at + 4) };
}
const isMarker = entry => parseMarker(entry) !== null;

const leaderSlugOf = path => /^\/leaders\/([^/?#]+)\/?$/.exec(String(path ?? ''))?.[1] ?? null;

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
  const shownQuotes = quotes.filter(quote => !isHidden(quote));

  // Each public text keeps its leader, so a line that arrives on a page can be tied to a person.
  const publicSources = [
    ...publicRows.map(segment => ({ ...toSource(segment.text), leaderSlug: slugById.get(segment.leader_id) ?? null })),
    ...shownQuotes.map(quote => ({ ...toSource(quote.quote_text), leaderSlug: slugById.get(quote.leader_id) ?? null })),
  ].filter(source => source.text.length >= MIN_MATCH);
  const alsoPublic = probe => publicSources.some(source => source.text.includes(probe));

  const publicRuns = new Set();
  for (const text of [...publicRows.map(segment => segment.text), ...shownQuotes.map(quote => quote.quote_text)]) {
    for (const run of runsIn(wordsOf(text))) publicRuns.add(run);
  }

  const withheld = withheldRows.map(segment => {
    const videoId = segment.mux_playback_id || null;
    return {
      id: segment.id,
      leaderSlug: slugById.get(segment.leader_id) ?? null,
      source: toSource(segment.text),
      raw: String(segment.text ?? ''),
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

  // Every way a page names a leader beside their clip or quote, and whose line each one is.
  const attributions = new Map();
  for (const leader of leaders) {
    const name = String(leader.name ?? '').trim();
    const role = String(leader.role ?? '').trim();
    const company = String(leader.company ?? '').trim();
    const forms = [role, company];
    if (name) forms.push(name, `${name} speaking`, `— ${name}`, `-- ${name}`);
    if (role && company) forms.push(`${role}, ${company}`, `${role} · ${company}`);
    for (const form of forms) {
      const squashed = squash(form);
      if (!squashed) continue;
      if (!attributions.has(squashed)) attributions.set(squashed, new Set());
      attributions.get(squashed).add(leader.slug);
    }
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
  const leaderOf = new Map();
  const withheldRuns = new Map(); // eight words in a row -> the item that says them
  const searchable = new Set();
  const claimRuns = (text, id) => {
    for (const run of runsIn(wordsOf(text))) {
      if (publicRuns.has(run)) continue;
      if (!withheldRuns.has(run)) withheldRuns.set(run, id);
      searchable.add(id);
    }
  };
  for (const clip of withheld) {
    const id = `clip:${clip.id}`;
    groupOf.set(id, id);
    leaderOf.set(id, clip.leaderSlug);
    for (const sentence of clip.sentences) {
      if (squash(sentence).length < MIN_NEEDLE) continue;
      if (alsoPublic(probeOf(sentence))) overlaps.add(id);
      else {
        needles.push({ id, text: sentence });
        searchable.add(id);
      }
    }
    claimRuns(clip.raw, id);
    if (clip.videoId) {
      needles.push({ id, videoId: clip.videoId });
      searchable.add(id);
    }
  }
  for (const quote of hiddenQuotes) {
    const id = `quote:${quote.id}`;
    groupOf.set(id, quote.group);
    leaderOf.set(id, quote.leaderSlug);
    claimRuns(quote.raw, id);
    if (quote.source.text.length < MIN_NEEDLE) continue;
    if (alsoPublic(probeOf(quote.raw))) overlaps.add(id);
    else {
      needles.push({ id, text: quote.raw });
      searchable.add(id);
    }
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
    withheldRuns,
    overlaps: [...overlaps].sort(),
    // Items with nothing to look for: too short, or every word of them is also public.
    unsearchable: [...groupOf.keys()].filter(id => !searchable.has(id)).sort(),
    groupOf,
    leaderOf,
  };
}

// Rows kept from an earlier run are added to what the public key reads now, so the rules still
// know what was withheld after those rows have been made private. A row the key can read wins.
export function mergeSavedRows(live = {}, saved = {}) {
  const merge = (now = [], kept = []) => {
    const have = new Set(now.map(row => row.id));
    return [...now, ...kept.filter(row => !have.has(row.id))];
  };
  return {
    leaders: merge(live.leaders, saved?.leaders),
    segments: merge(live.segments, saved?.segments),
    quotes: merge(live.quotes, saved?.quotes),
  };
}

// The rows worth keeping for later: the withheld clips, the quotes taken from them, their leaders.
export function rowsToSave({ leaders = [], segments = [], quotes = [], withheldValue = 'withheld' } = {}) {
  const kept = segments.filter(segment => segment.usage_rights === withheldValue);
  const ids = new Set(kept.map(segment => segment.id));
  const keptQuotes = quotes.filter(quote => ids.has(quote.segment_id));
  const leaderIds = new Set([...kept, ...keptQuotes].map(row => row.leader_id));
  return { leaders: leaders.filter(leader => leaderIds.has(leader.id)), segments: kept, quotes: keptQuotes };
}

// Why this truth cannot be used as it stands, or null. With no withheld row to look for, the
// check for withheld content passes whatever is on the page, so that has to be said out loud.
export function truthProblem(truth, { expectNoWithheld = false } = {}) {
  if (truth.withheld.length > 0 || expectNoWithheld) return null;
  return 'the public key read no withheld clip, so nothing withheld could be found or explained. If the withheld rows have been made private, compare against a base saved while they were readable (--base-saved). If there really are none, pass --expect-no-withheld.';
}

function publicLeadersOf(run, truth) {
  const probe = key(run);
  return truth.publicSources.filter(source => isExcerpt(probe, source)).map(source => source.leaderSlug).filter(Boolean);
}

function isPublicText(run, truth) {
  const probe = key(run);
  return truth.publicSources.some(source => isExcerpt(probe, source));
}

// What kind of line sits beside a clip or a quote: a mark with no letter or digit in it (a
// quote mark the page sets on its own), a clip length, or a leader's name, title or company.
// `slugs` says whose line it is; a mark or a length belongs to nobody in particular.
function lineKind(run, truth) {
  if (isMarker(run)) return null;
  const shown = String(run ?? '').replace(ATTRIBUTE_PREFIX, '');
  if (!/[\p{L}\p{N}]/u.test(shown)) return { kind: 'mark', slugs: null };
  const text = bare(run).trim();
  if (DURATION.test(text)) return { kind: 'duration', slugs: null };
  const slugs = truth.attributions.get(squash(text));
  return slugs ? { kind: 'attribution', slugs } : null;
}

function runOwners(words, truth) {
  const ids = new Set();
  if (truth.withheldRuns.size === 0) return ids;
  for (const run of runsIn(words)) {
    const id = truth.withheldRuns.get(run);
    if (id) ids.add(id);
  }
  return ids;
}

// The withheld clip or hidden quote a run of page text belongs to, as "clip:<id>" or "quote:<id>".
// A name or a job title never belongs to one: a speaker saying their own title is not a leak.
function withheldOwner(run, truth) {
  if (isMarker(run) || lineKind(run, truth)) return null;
  // Eight words in a row that no public clip says.
  for (const id of runOwners(wordsOf(run), truth)) return id;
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
  const text = facts.text ?? [];
  for (const hit of findNeedles(facts, truth.needles)) {
    if (hit.inVisibleText) note(hit.id, 'visible text');
    if (hit.inPayload) note(hit.id, 'page data');
    if (hit.inVideoIds) note(hit.id, 'video');
  }
  // A site can also cut a sentence short, so each visible run is matched on its own.
  for (const run of text) {
    const owner = withheldOwner(run, truth);
    if (owner) note(owner, 'visible text');
  }
  // A line split over several elements, or shown from the middle, is still eight words in a row.
  const visibleWords = wordsOf(text.map(run => String(run).replace(ATTRIBUTE_PREFIX, '')).join(' '));
  for (const id of runOwners(visibleWords, truth)) note(id, 'visible text');

  // The head: search results and link previews show these to people who never open the page.
  const meta = facts.meta ?? {};
  const headValues = Object.values(meta).filter(value => typeof value === 'string' && value);
  for (const hit of findNeedles({ text: headValues, payloadText: '', videoIds: [] }, truth.needles)) {
    if (hit.inVisibleText) note(hit.id, 'page metadata');
  }
  for (const name of META_TEXT) {
    const value = meta[name];
    if (!value) continue;
    const owner = withheldOwner(value, truth);
    if (owner) note(owner, 'page metadata');
    for (const id of runOwners(wordsOf(value), truth)) note(id, 'page metadata');
  }

  // The data a page carries for its scripts.
  const payload = String(facts.payloadText ?? '');
  if (payload && truth.withheldRuns.size > 0) {
    for (const variant of new Set([payload, unescapeJson(payload)])) {
      for (const id of runOwners(wordsOf(variant), truth)) note(id, 'page data');
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Stats

// A stat is a number and a label, as one run ("12 Clips") or as neighbouring runs
// ("12", "Clips" or "262", "Video", "Clips"). `index` is the entry that carries the number.
// Link and image markers are passed over, so a number and its label stay neighbours.
function readStats(entries) {
  const runs = [];
  entries.forEach((entry, index) => {
    if (!isMarker(entry)) runs.push({ value: String(entry).trim(), index });
  });
  const stats = [];
  const labelOf = label => STAT_LABELS.find(([name]) => name === label);
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i].value;
    const joined = /^(\d+)\s+(\D.*)$/.exec(run);
    if (joined) {
      const match = labelOf(joined[2].trim().toLowerCase());
      if (match) stats.push({ label: match[0], kind: match[1], value: Number(joined[1]), index: runs[i].index });
      continue;
    }
    if (!/^\d+$/.test(run)) continue;
    const next = [runs[i + 1]?.value ?? '', runs[i + 2]?.value ?? ''].map(value => value.toLowerCase());
    const match = labelOf(`${next[0]} ${next[1]}`) ?? labelOf(next[0]);
    if (match) stats.push({ label: match[0], kind: match[1], value: Number(run), index: runs[i].index });
  }
  return stats;
}

// ---------------------------------------------------------------------------
// One page

// The image a build makes for link previews gets a new name and a new token with every build.
// Only that is set aside, and only in the two head tags that hold it. Every other head tag,
// and everything after a question mark anywhere else, is compared as it is.
const GENERATED_IMAGE = /^(.*\/(?:opengraph-image|twitter-image))(?:-[a-z0-9]+)?(?:\?[0-9a-f]+)?$/i;
function withoutBuildHash(name, value) {
  if (!META_IMAGE.includes(name) || typeof value !== 'string') return value ?? null;
  return GENERATED_IMAGE.exec(value)?.[1] ?? value;
}

function takeOne(list, value) {
  const at = list.indexOf(value);
  if (at === -1) return false;
  list.splice(at, 1);
  return true;
}

// What a new page may be made of: everything the base site already shows somewhere.
//   pages  the facts of every base page that rendered
export function buildCorpus(pages = []) {
  const corpus = { flow: new Set(), links: new Set(), images: new Set(), videoIds: new Set(), jsonLd: new Set(), meta: new Map() };
  for (const facts of pages) {
    if (!facts) continue;
    for (const entry of facts.flow ?? facts.text ?? []) corpus.flow.add(entry);
    for (const link of facts.links ?? []) corpus.links.add(link);
    for (const url of facts.images ?? []) corpus.images.add(url);
    for (const id of facts.videoIds ?? []) corpus.videoIds.add(id);
    for (const block of facts.jsonLd ?? []) corpus.jsonLd.add(block);
    for (const [name, value] of Object.entries(facts.meta ?? {})) {
      if (value === null || value === undefined) continue;
      if (!corpus.meta.has(name)) corpus.meta.set(name, new Set());
      corpus.meta.get(name).add(withoutBuildHash(name, value));
    }
  }
  return corpus;
}

// A page that is meant to be new has nothing to be compared with, so it is held to a rule of
// its own: everything on it must already be on the base site, or be wording approved for it.
// A leader's name, title or photo must also sit under that leader's own link.
//   copy  { text: [...], links: [...], meta: [...] }  the approved wording and addresses
function checkNewPage({ add, path, facts, truth, copy = {}, corpus }) {
  if (!corpus) {
    add('unexpected', 'new-page-unchecked');
    return;
  }
  const approvedText = new Set(copy.text ?? []);
  const approvedLinks = new Set(copy.links ?? []);
  const approvedMeta = new Set(copy.meta ?? []);

  let block = null; // the leader whose link was the last to open
  for (const entry of facts.flow ?? facts.text ?? []) {
    const marker = parseMarker(entry);
    if (marker?.type === 'link') {
      block = leaderSlugOf(marker.address);
      if (!corpus.links.has(marker.address) && !approvedLinks.has(marker.address)) add('unexpected', 'new-page-link', { link: marker.address });
      continue;
    }
    if (marker) {
      // The same photo under the same link as somewhere on the base site.
      if (!corpus.flow.has(entry)) add('unexpected', 'new-page-image', { entry });
      continue;
    }
    if (!corpus.flow.has(entry) && !approvedText.has(entry)) {
      add('unexpected', 'new-page-text', { run: entry });
      continue;
    }
    const line = lineKind(entry, truth);
    if (block && line?.kind === 'attribution' && !line.slugs.has(block)) {
      add('unexpected', 'new-page-mismatch', { run: entry, link: `/leaders/${block}` });
    }
  }
  // Images and videos that are not an <img>: posters, backgrounds, players.
  const marked = new Set((facts.flow ?? []).map(parseMarker).filter(marker => marker?.type === 'img').map(marker => marker.address));
  for (const url of facts.images ?? []) {
    if (!marked.has(url) && !corpus.images.has(url)) add('unexpected', 'new-page-image', { entry: url });
  }
  for (const id of facts.videoIds ?? []) {
    if (!corpus.videoIds.has(id)) add('unexpected', 'new-page-video', { id });
  }
  for (const data of facts.jsonLd ?? []) {
    if (!corpus.jsonLd.has(data)) add('unexpected', 'new-page-structured-data', { block: data });
  }
  for (const [name, value] of Object.entries(facts.meta ?? {})) {
    if (value === null || value === undefined) continue;
    const plain = withoutBuildHash(name, value);
    const ownAddress = (name === 'canonical' || name === 'ogUrl') && plain === path;
    if (ownAddress || approvedMeta.has(value) || corpus.meta.get(name)?.has(plain)) continue;
    add('unexpected', 'new-page-meta', { key: name, candidate: value });
  }
}

// base, candidate: { status, facts, location } where facts is extractPage()'s result, or null
// when the page did not render, and location is where a redirect leads.
// expect: { newPages, newPageCopy, copyLinkRuns, rotatingPosterPaths }.
// corpus: buildCorpus() of the base site; a new page is checked against it.
//
// The result also says how the page stood: "compared" (both sides rendered), "candidate-only",
// "base-only", "missing-both", "redirect-both" or "not-compared".
export function classifyPage({ path, base, candidate, truth, expect = {}, corpus = null }) {
  const out = { path, state: 'compared', noise: [], expected: [], follows: [], unexpected: [] };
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
    const baseStatus = base?.status ?? null;
    const candidateStatus = candidate?.status ?? null;
    if (!baseOk && candidateOk) {
      out.state = 'candidate-only';
      if ((expect.newPages ?? []).includes(path)) {
        add('expected', 'new-page');
        checkNewPage({ add, path, facts: candidate.facts, truth, copy: expect.newPageCopy?.[path], corpus });
      } else add('unexpected', 'page-appeared', { baseStatus });
    } else if (baseOk && !candidateOk) {
      out.state = 'base-only';
      add('unexpected', 'page-missing', { candidateStatus });
    } else if (baseStatus !== candidateStatus) {
      out.state = 'not-compared';
      add('unexpected', 'status-changed', { baseStatus, candidateStatus });
    } else if ((base?.location ?? null) !== (candidate?.location ?? null)) {
      // Two redirects with the same status that lead to different places.
      out.state = 'not-compared';
      add('unexpected', 'redirect-changed', { base: base?.location ?? null, candidate: candidate?.location ?? null });
    } else if (baseStatus === 404 || baseStatus === 410) {
      out.state = 'missing-both';
    } else if (baseStatus >= 300 && baseStatus < 400) {
      out.state = 'redirect-both';
    } else {
      // Both sides refused, or neither answered: nothing was compared, and that has to show.
      out.state = 'not-compared';
      add('unexpected', 'not-compared', { status: baseStatus });
    }
    return out;
  }

  // ── Stats, judged before anything is compared ────────
  // A changed number is swapped for the same marker on both sides. Left in, a "2" that means
  // quotes on one side and clips on the other would be lined up as if nothing had moved.
  const slug = leaderSlugOf(path);
  const bounds = (slug ? truth.perLeader.get(slug) : truth.totals) ?? { clips: 0, quotes: 0, minutes: 0 };
  const limit = { clips: bounds.clips, quotes: bounds.quotes, minutes: Math.ceil(bounds.minutes) + (bounds.clips > 0 ? 1 : 0), fixed: 0 };
  const baseFlow = [...(base.facts.flow ?? base.facts.text ?? [])];
  const candidateFlow = [...(candidate.facts.flow ?? candidate.facts.text ?? [])];
  const candidateStats = readStats(candidateFlow);
  const used = new Set();
  const statItems = [];
  // The drops of one kind on a page may not add up to more than was withheld. The same number
  // shown twice (the same before and after) is one drop.
  const dropped = { clips: 0, quotes: 0, minutes: 0, fixed: 0 };
  const sameDrop = new Set();
  for (const before of readStats(baseFlow)) {
    const at = candidateStats.findIndex((stat, index) => !used.has(index) && stat.label === before.label);
    if (at === -1) continue;
    used.add(at);
    const after = candidateStats[at];
    if (after.value === before.value) continue;
    const drop = before.value - after.value;
    let allowed = drop > 0 && drop <= limit[before.kind];
    const number = `${before.kind} ${before.value} ${after.value}`;
    if (allowed && !sameDrop.has(number)) {
      if (dropped[before.kind] + drop > limit[before.kind]) allowed = false;
      else {
        dropped[before.kind] += drop;
        sameDrop.add(number);
      }
    }
    const marker = `\u0000stat ${statItems.length}`;
    baseFlow[before.index] = marker;
    candidateFlow[after.index] = marker;
    statItems.push(
      allowed
        ? ['follows', { label: before.label, base: before.value, candidate: after.value }]
        : ['unexpected', { label: before.label, base: before.value, candidate: after.value, allowedDrop: limit[before.kind] }],
    );
  }

  // The page in reading order, with a marker where each link and image sits. Compared in order,
  // it shows a link or photo that moved to another card, which a plain list of links cannot.
  const diff = diffPages({ ...base.facts, text: baseFlow }, { ...candidate.facts, text: candidateFlow });
  const textRemoved = diff.textRemoved.filter(entry => !isMarker(entry));
  const textAdded = diff.textAdded.filter(entry => !isMarker(entry));
  const placesRemoved = diff.textRemoved.filter(isMarker);
  const placesAdded = diff.textAdded.filter(isMarker);
  const imagesRemoved = [...diff.imagesRemoved];
  const imagesAdded = [...diff.imagesAdded];
  const videoRemoved = [...diff.videoIdsRemoved];
  const videoAdded = [...diff.videoIdsAdded];
  const linksRemoved = [...diff.linksRemoved];
  const linksAdded = [...diff.linksAdded];
  // A link or image that left the page, or is new on it, is judged once, as a link or an image.
  // What is left in the two lists of places is a link or image the page still has, or already
  // had, that now sits somewhere else, or once more, or once less.
  for (const [places, links, images] of [
    [placesRemoved, new Set(diff.linksRemoved), new Set(diff.imagesRemoved)],
    [placesAdded, new Set(diff.linksAdded), new Set(diff.imagesAdded)],
  ]) {
    for (const entry of [...places]) {
      const marker = parseMarker(entry);
      if ((marker.type === 'link' ? links : images).has(marker.address)) takeOne(places, entry);
    }
  }

  // ── The head ─────────────────────────────────────────
  for (const change of diff.metaChanged) {
    const name = change.key;
    if (withoutBuildHash(name, change.base) === withoutBuildHash(name, change.candidate)) {
      add('noise', 'build-hash', { key: name });
      continue;
    }
    // Withheld words or a withheld video in a head tag of the base: going away is the point.
    const clipOf = value => truth.withheldVideoIds.get(MUX_IMAGE.exec(String(value ?? ''))?.[1]);
    const ownerOf = value => {
      if (!value) return null;
      if (META_TEXT.includes(name)) return withheldOwner(value, truth);
      const clip = META_IMAGE.includes(name) ? clipOf(value) : null;
      return clip ? `clip:${clip}` : null;
    };
    const before = ownerOf(change.base);
    const after = ownerOf(change.candidate);
    if (before && !after) {
      add('expected', 'withheld-metadata', { key: name, id: before });
      if (change.candidate === null) continue;
      const publicNow = META_TEXT.includes(name)
        ? isPublicText(change.candidate, truth)
        : truth.publicVideoIds.has(MUX_IMAGE.exec(String(change.candidate))?.[1]);
      if (publicNow) add('follows', 'backfill-metadata', { key: name });
      else add('unexpected', 'meta-changed', { key: name, base: `(withheld, ${before})`, candidate: change.candidate });
      continue;
    }
    add('unexpected', 'meta-changed', {
      key: name,
      base: before ? `(withheld, ${before})` : change.base,
      candidate: after ? `(withheld, ${after})` : change.candidate,
    });
  }

  // ── Noise ────────────────────────────────────────────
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
  const onBase = new Set([...affected.keys(), ...gone]);
  const items = new Set([...onBase].map(id => truth.groupOf.get(id) ?? id)).size;
  // A clip that showed only as a video or a thumbnail is a place too.
  for (const id of gone) if (!goneAsText.has(id)) places += 1;
  const freed = Math.max(items, places);
  // Whose lines may leave: the leaders of the withheld items this page carried.
  const leaving = new Set([...onBase].map(id => truth.leaderOf.get(id)).filter(Boolean));
  // Whose lines may arrive: the leaders of the public items that take a freed place.
  const arriving = new Set();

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
    // A public clip or quote that the page now shows in another position, for example the one
    // that becomes the lead clip. No more of these than places were freed: a page whose public
    // clips are simply in a new order is a surprise.
    let moved = 0;
    for (const run of [...textRemoved]) {
      if (moved >= freed) break;
      if (!textAdded.includes(run) || !isPublicText(run, truth)) continue;
      takeOne(textRemoved, run);
      takeOne(textAdded, run);
      moved += 1;
      for (const leader of publicLeadersOf(run, truth)) {
        leaving.add(leader);
        arriving.add(leader);
      }
      add('follows', 'moved', { run });
    }

    // A public clip or quote that takes a freed place. One for one, never more. Words the page
    // already showed somewhere else are a move, and a move past the limit above stays a surprise.
    let backfilled = 0;
    for (const run of [...textAdded]) {
      if (backfilled >= freed) break;
      if (textRemoved.includes(run) || !isPublicText(run, truth)) continue;
      takeOne(textAdded, run);
      backfilled += 1;
      for (const leader of publicLeadersOf(run, truth)) arriving.add(leader);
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
    // Every place has its own, so a clip and its quote shown apart bring two sets. A name, a
    // title or a company counts only if it is that leader's.
    const lines = LINES_PER_ITEM * (freed + backfilled + moved);
    for (const [list, leaders] of [[textRemoved, leaving], [textAdded, arriving]]) {
      let spent = 0;
      for (const run of [...list]) {
        if (spent >= lines) break;
        const line = lineKind(run, truth);
        if (!line) continue;
        if (line.kind === 'attribution' && ![...line.slugs].some(leader => leaders.has(leader))) continue;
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
    // The link to a leader whose only item on this page was withheld, and the link to a leader
    // whose item arrived.
    for (const [list, leaders] of [[linksRemoved, leaving], [linksAdded, arriving]]) {
      for (const link of [...list]) {
        const linked = leaderSlugOf(link);
        if (!linked || !leaders.has(linked)) continue;
        takeOne(list, link);
        add('follows', 'accompanying-link', { link });
      }
    }
    // One showing less, or one more, of a link or image the page still has: the leader's link
    // or headshot beside the item, or a thumbnail from a recording other clips use.
    const room = PLACES_PER_ITEM * (freed + backfilled + moved);
    for (const [list, leaders, videos] of [
      [placesRemoved, leaving, truth.sharedVideoIds],
      [placesAdded, arriving, backfilled + moved > 0 ? truth.publicVideoIds : new Set()],
    ]) {
      let spent = 0;
      for (const entry of [...list]) {
        if (spent >= room) break;
        const marker = parseMarker(entry);
        const leader = leaderSlugOf(marker.type === 'link' ? marker.address : marker.inside);
        const tied = (leader && leaders.has(leader)) || (marker.type === 'img' && videos.has(MUX_IMAGE.exec(marker.address)?.[1]));
        if (!tied) continue;
        takeOne(list, entry);
        spent += 1;
        add('follows', 'accompanying-place', { entry });
      }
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
  for (const link of linksAdded) add('unexpected', 'link-added', { link });
  for (const entry of placesRemoved) add('unexpected', parseMarker(entry).type === 'link' ? 'link-place-removed' : 'image-place-removed', { entry });
  for (const entry of placesAdded) add('unexpected', parseMarker(entry).type === 'link' ? 'link-place-added' : 'image-place-added', { entry });
  for (const block of diff.jsonLdRemoved) add('unexpected', 'structured-data-removed', { block });
  for (const block of diff.jsonLdAdded) add('unexpected', 'structured-data-added', { block });
  return out;
}

// A clip's share page, asked for on purpose: for a withheld clip, or for a public clip under
// another leader's name. The candidate must not serve it. The base serving it today is the
// change the update is meant to make.
//   why  'withheld' | 'wrong-leader'
export function classifySharePage({ path, id, why = 'withheld', base, candidate }) {
  const out = { path, state: 'compared', noise: [], expected: [], follows: [], unexpected: [] };
  const baseStatus = base?.status ?? null;
  const candidateStatus = candidate?.status ?? null;
  const missing = status => status === 404 || status === 410;
  if (candidateStatus === 200) {
    out.unexpected.push(
      why === 'withheld'
        ? { kind: 'withheld-still-present', id, where: 'share page' }
        : { kind: 'share-page-wrong-leader-served', id },
    );
  } else if (!missing(candidateStatus)) {
    out.state = 'not-compared';
    out.unexpected.push({ kind: 'share-page-status', id, candidateStatus });
  }
  if (baseStatus === 200) {
    if (missing(candidateStatus)) out.expected.push({ kind: why === 'withheld' ? 'withheld-share-page' : 'share-page-wrong-leader', id });
  } else if (missing(baseStatus)) {
    if (missing(candidateStatus)) out.state = 'missing-both';
  } else {
    out.state = 'not-compared';
    out.unexpected.push({ kind: 'share-page-status', id, baseStatus });
  }
  return out;
}

// The sitemap: only pages that are meant to be new may appear, and none may leave.
export function classifySitemap({ basePaths = [], candidatePaths = [], expect = {} }) {
  const out = { path: '/sitemap.xml', state: 'compared', noise: [], expected: [], follows: [], unexpected: [] };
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

// How many results stood in each state, so a report can say how many pages were really compared.
export function pageStates(results) {
  const states = {};
  for (const result of results ?? []) states[result.state ?? 'compared'] = (states[result.state ?? 'compared'] ?? 0) + 1;
  return states;
}

// A page with a loading state starts streaming before it knows the page is missing, so it
// answers 200 with the not-found body. For comparing, that is a missing page.
export function isNotFoundBody(html) {
  const source = String(html ?? '');
  return source.includes('NEXT_NOT_FOUND') && /<meta name="robots" content="noindex"/.test(source);
}
