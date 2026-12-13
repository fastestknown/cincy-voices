// Checking the result (Task B4): verify, after each go-live, withdrawal or takedown, and the
// audit of everything that is public.
//
//   verifyChecks(...)   what to ask after one confirmed operation, and what each answer must be
//   runChecks(...)      asks each address as a visitor would and judges the answers
//   auditAssetIds(...)  the assets at the video host that these tools know about
//   auditFindings(...)  what the audit reports, from a fresh snapshot, the rules, the video host's
//                       answers and the list of files in the public headshot bucket
//   auditReport(...)    the audit as text, for the batch folder
//
// verify asks signed out, with no cookies and no keys. After a go-live the profile, a topic page
// and the year page must show each clip, its public video address must answer, each headshot
// file must answer and show on the profile, and each quote must show on the profile. A quote is
// looked for by its own id, since its words are also in the transcript of the clip they come
// from. After a takedown or a withdrawal it checks the reverse. Either way the private version of each clip must still play with a freshly signed
// link, because the portal plays it. An answer that is not clear (no connection, a server error,
// a redirect) leaves that check "not checked", never passed.
//
// The audit changes nothing. It reports a live item the rules no longer pass (for a quote: its
// owner, the clip it comes from, and its public row against what was approved), a live or staged
// clip whose video or public video ID is gone, a public video ID or a headshot file that has
// neither a staged nor a live row, a live or staged headshot whose file is missing, and a public
// row and the ledger that disagree. It is also the check on anything done by hand.
//
// Pure apart from runChecks, which calls only the fetch and sign functions it is given.
import { CLIP_REASONS, HEADSHOT_REASONS, PERSON_REASONS, liveFindings } from './eligibility.mjs';
import { PUBLIC_HEADSHOT_BUCKET } from './headshot-store.mjs';
import { isNotFoundBody } from './site-rules.mjs';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const YEAR_PAGE = '/2026';
// What a profile page shows of the values a staged profile sets.
const SHOWN_ON_PROFILE = Object.freeze({ name: 'name', role: 'role', company: 'company', hero_quote: 'lead quote', linkedin_url: 'LinkedIn link' });
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE = new Set(['shows', 'lacks', 'gone']);
// The answers that show an address no longer serves: missing (404, 410), refused (403), or the
// storage service's answer for a missing file (400).
const STOPPED = new Set([400, 403, 404, 410]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value) => typeof value === 'string' && value.trim() !== '';
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function refuse(message) {
  const error = new Error(message);
  error.code = 'CV_VERIFY_REFUSED';
  return error;
}

// The site to check: https, or http on this computer. Nothing after the host.
export function siteOrigin(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw refuse('--site is not a web address');
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if ((url.protocol !== 'https:' && !local) || url.href !== `${url.origin}/`) {
    throw refuse('--site is the site\'s address alone, such as https://voices.example.com, with nothing after it');
  }
  return url.origin;
}

// Text as React writes it into a page.
export const htmlText = (value) => value.replace(/["&'<>]/g, (c) => ({ '"': '&quot;', '&': '&amp;', "'": '&#x27;', '<': '&lt;', '>': '&gt;' })[c]);

// What a page must hold, or must not hold. `any`: one of these strings.
const valueOnPage = (value) => ({ any: [...new Set([htmlText(value), value])] });
const idOnPage = (id) => ({ any: [id] });
// A link, as an attribute or inside the page's data, and not the start of a longer address.
const linkOnPage = (path) => ({ any: [`${path}"`, `${path}\\"`, `${path}?`, `${path}#`] });
// A profile value as the page shows it: a LinkedIn address as a whole link, so a shorter address is
// never found inside a longer one; anything else as the page writes it.
const shownOnPage = (key, value) => (key === 'linkedin_url' ? linkOnPage(value) : valueOnPage(value));

const holds = (text, find) => find.any.some((needle) => text.includes(needle));

// ---------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------

// A check is { what, expect, url } or { what, expect, signed: <private video ID> }, with `find` for
// a page that must or must not hold something. `blocked` says why a check could not be made.
//   shows    the page answers 200 and holds `find`
//   lacks    the page answers 200 without `find`, or is not there
//   gone     the page is not there
//   plays    the address answers 200
//   stopped  the address answers 400, 403, 404 or 410 (a rate limit or any other 4xx is not
//            proof that it stopped, so it leaves the check not checked)
//
// site            the site's origin (siteOrigin)
// storageOrigin   the storage service's origin, where the public headshots are served
// snapshot        the snapshot the operation was planned from: it names the pages and video IDs
export function verifyChecks({ kind, plan, snapshot, site, storageOrigin } = {}) {
  if (!['go-live', 'withdraw', 'takedown'].includes(kind)) throw refuse('verify checks a go-live, a withdrawal or a takedown');
  if (!isObject(plan) || !isObject(snapshot?.public_state) || !isObject(snapshot?.site)) throw refuse('verify needs the plan and the snapshot it was made from');
  const leaders = new Map(snapshot.site.leaders.map((leader) => [leader.id, leader]));
  const topics = new Map(snapshot.site.topics.map((topic) => [topic.id, topic]));
  const staged = new Map(snapshot.public_state.staged.map((row) => [row.id, row]));
  const shown = new Map(snapshot.public_state.clips.map((row) => [row.ledger_id, row]));
  const checks = [];
  const notes = [];
  const seen = new Set();
  const add = (check) => {
    const key = JSON.stringify([check.expect, check.url ?? null, check.signed ?? null, check.find ?? null, check.blocked ? check.what : null]);
    if (seen.has(key)) return;
    seen.add(key);
    checks.push(check);
  };

  const profilePath = (leaderId) => {
    const slug = leaders.get(leaderId)?.slug;
    return typeof slug === 'string' && SLUG.test(slug) ? `/leaders/${slug}` : null;
  };
  const topicPath = (topicId) => {
    const slug = topics.get(topicId)?.slug;
    return typeof slug === 'string' && SLUG.test(slug) ? `/topics/${slug}` : null;
  };
  const page = (what, path, expect, find) => {
    if (path === null) add({ what, expect, url: null, blocked: 'their profile row has no usable web address' });
    else add({ what: `${what} on ${path}`, expect, url: `${site}${path}`, ...(find ? { find } : {}) });
  };
  const stream = (what, playbackId, expect) => add({ what, expect, url: `https://stream.mux.com/${playbackId}.m3u8` });
  const file = (what, name, expect) => add({ what, expect, url: `${storageOrigin}/storage/v1/object/public/${PUBLIC_HEADSHOT_BUCKET}/${name}` });
  // The portal's own copy of a clip: the snapshot's video for that format, on the same asset. When
  // the portal has since moved the clip to another video, its copy is the one it plays now. When
  // the snapshot has none at all, the check is listed as not checked, never left out.
  const privateCopy = (title, formatId, assetId) => {
    const what = `"${title}": the private version still plays with a signed link`;
    const playable = snapshot.clips.filter((entry) => entry.format_id === formatId && filled(entry.video?.playback_id));
    const clip = playable.find((entry) => entry.video?.asset_id === assetId) ?? playable[0];
    if (!clip) {
      add({ what, expect: 'plays', url: null, blocked: 'the portal\'s private copy is not in this snapshot' });
      return;
    }
    if (clip.video.asset_id !== assetId) notes.push(`"${title}": the portal now plays another video for this clip, so its private check uses that one`);
    add({ what, expect: 'plays', signed: clip.video.playback_id });
  };
  const titleOf = (row) => row.title ?? row.format_id ?? 'a clip';

  if (kind === 'go-live') {
    for (const item of plan.items) {
      const row = staged.get(item.id);
      if (!row) throw refuse(`the snapshot the go-live was planned from has no staged item ${item.id}`);
      const path = profilePath(row.leader_id);
      if (row.item_kind === 'profile') {
        const values = isObject(row.leader_values) ? row.leader_values : {};
        const keys = Object.keys(SHOWN_ON_PROFILE).filter((key) => filled(values[key]));
        for (const key of keys) page(`profile ${SHOWN_ON_PROFILE[key]}`, path, 'shows', shownOnPage(key, values[key]));
        // A profile that changes nothing a page shows: its page must still be there, with their name.
        const name = leaders.get(row.leader_id)?.name;
        if (keys.length === 0) page('profile name', filled(name) ? path : null, 'shows', filled(name) ? valueOnPage(name) : undefined);
      } else if (row.item_kind === 'headshot') {
        file('headshot file answers', row.headshot_path, 'plays');
        page('headshot', path, 'shows', idOnPage(row.headshot_path));
      } else if (row.item_kind === 'quote') {
        page(`quote "${row.quote_text}"`, path, 'shows', idOnPage(row.public_quote_id));
      } else {
        const title = titleOf(row);
        page(`clip "${title}"`, path, 'shows', idOnPage(row.mux_playback_id));
        if (row.topic_id) page(`clip "${title}"`, topicPath(row.topic_id), 'shows', idOnPage(row.mux_playback_id));
        if (path !== null) page(`link to ${path}`, YEAR_PAGE, 'shows', linkOnPage(path));
        stream(`"${title}": public video address answers`, row.mux_playback_id, 'plays');
        privateCopy(title, row.format_id, row.mux_asset_id);
      }
    }
    for (const held of plan.held) {
      const row = staged.get(held.id);
      if (!row) throw refuse(`the snapshot the go-live was planned from has no staged item ${held.id}`);
      const path = profilePath(row.leader_id);
      if (held.item_kind === 'clip') {
        const title = titleOf(row);
        page(`held clip "${title}"`, path, 'lacks', idOnPage(held.mux_playback_id));
        if (row.topic_id) page(`held clip "${title}"`, topicPath(row.topic_id), 'lacks', idOnPage(held.mux_playback_id));
        stream(`held "${title}": public video address stopped`, held.mux_playback_id, 'stopped');
        privateCopy(title, row.format_id, held.mux_asset_id);
      } else if (held.item_kind === 'headshot') {
        file('held headshot file removed', held.headshot_path, 'stopped');
        page('held headshot', path, 'lacks', idOnPage(held.headshot_path));
      } else if (held.item_kind === 'quote') {
        page(`held quote "${row.quote_text}"`, path, 'lacks', idOnPage(row.public_quote_id));
      }
    }
  }

  if (kind === 'withdraw') {
    for (const item of plan.items) {
      const row = staged.get(item.id) ?? item;
      if (item.mux_playback_id) {
        stream(`withdrawn "${titleOf(row)}": public video address stopped`, item.mux_playback_id, 'stopped');
        privateCopy(titleOf(row), row.format_id, item.mux_asset_id);
      }
      if (item.headshot_path) file('withdrawn headshot file removed', item.headshot_path, 'stopped');
    }
  }

  if (kind === 'takedown') {
    const down = new Set(plan.clips.map((clip) => clip.ledger_id));
    const restored = new Map(plan.leaders.map((row) => [row.leader_id, row]));
    for (const clip of plan.clips) {
      const title = clip.title ?? clip.format_id;
      const path = profilePath(clip.leader_id);
      if (restored.get(clip.leader_id)?.restore?.visibility !== 'private') page(`clip "${title}"`, path, 'lacks', idOnPage(clip.mux_playback_id));
      const topicId = shown.get(clip.ledger_id)?.topic_id;
      if (topicId) page(`clip "${title}"`, topicPath(topicId), 'lacks', idOnPage(clip.mux_playback_id));
      stream(`"${title}": public video address stopped`, clip.mux_playback_id, 'stopped');
      privateCopy(title, clip.format_id, clip.mux_asset_id);
    }
    // A leader with no 2026 clip left is no longer on the year page.
    for (const leaderId of [...new Set(plan.clips.map((clip) => clip.leader_id))].sort()) {
      const left = snapshot.public_state.clips.filter((row) => row.leader_id === leaderId && row.event_year === 2026 && !down.has(row.ledger_id));
      const path = profilePath(leaderId);
      if (left.length === 0 && path !== null) page(`link to ${path}`, YEAR_PAGE, 'lacks', linkOnPage(path));
    }
    for (const shot of plan.headshots) {
      file('headshot file removed', shot.headshot_path, 'stopped');
      if (restored.get(shot.leader_id)?.restore?.visibility !== 'private') page('headshot', profilePath(shot.leader_id), 'lacks', idOnPage(shot.headshot_path));
    }
    for (const quote of plan.quotes ?? []) {
      const what = quote.quote_text ? `quote "${quote.quote_text}"` : 'quote';
      if (restored.get(quote.leader_id)?.restore?.visibility !== 'private') page(what, profilePath(quote.leader_id), 'lacks', idOnPage(quote.public_quote_id));
    }
    for (const row of plan.leaders) {
      const path = profilePath(row.leader_id);
      if (row.restore.visibility === 'private') {
        page('profile', path, 'gone');
        if (path !== null) page(`link to ${path}`, YEAR_PAGE, 'lacks', linkOnPage(path));
        continue;
      }
      for (const key of Object.keys(SHOWN_ON_PROFILE).filter((name) => Object.hasOwn(row.restore, name))) {
        const before = row.current[key];
        const after = row.restore[key];
        // A value taken back cannot be looked for inside the value put back in its place. A link is
        // matched whole, so it can.
        const inside = key !== 'linkedin_url' && filled(after) && after.includes(before);
        if (filled(before) && !inside) page(`profile ${SHOWN_ON_PROFILE[key]} taken back`, path, 'lacks', shownOnPage(key, before));
        if (filled(after)) page(`profile ${SHOWN_ON_PROFILE[key]} put back`, path, 'shows', shownOnPage(key, after));
      }
    }
    for (const item of plan.staged) {
      const row = staged.get(item.id) ?? item;
      if (item.mux_playback_id) {
        stream(`withdrawn "${titleOf(row)}": public video address stopped`, item.mux_playback_id, 'stopped');
        privateCopy(titleOf(row), row.format_id, item.mux_asset_id);
      }
      if (item.headshot_path) file('withdrawn headshot file removed', item.headshot_path, 'stopped');
    }
  }

  return { checks, notes };
}

// ---------------------------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------------------------

// One answer: { status, text } (the text of a page that answered 200), or { error }.
async function request(fetchImpl, url, readText) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET', redirect: 'manual', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { error: 'no answer' };
  }
  if (!isObject(response) || !Number.isInteger(response.status)) return { error: 'no answer' };
  if (readText && response.status === 200) {
    try {
      return { status: 200, text: await response.text() };
    } catch {
      return { error: 'the page could not be read' };
    }
  }
  try {
    await response.body?.cancel?.();
  } catch {
    // nothing to do
  }
  return { status: response.status };
}

const ok = (detail = null) => ({ outcome: 'ok', detail });
const fail = (detail) => ({ outcome: 'fail', detail });
const unchecked = (detail) => ({ outcome: 'unchecked', detail });

// What one answer means for one check.
export function judgeAnswer(check, answer) {
  if (!isObject(answer) || answer.error) return unchecked(answer?.error ?? 'no answer');
  const { status } = answer;
  if (status >= 500) return unchecked(`the server answered ${status}`);
  if (status >= 300 && status < 400) return unchecked(`it answered with a redirect (${status})`);
  if (status === 429) return unchecked('it answered 429 (too many requests)');
  // The live site answers 200, not 404, for a profile that is not there: the page streams behind
  // its loading screen, so the status goes out before the page finds no leader, and Next.js sends
  // its not-found page marked noindex. compare-site already counted that page as missing; this
  // check did not, so a profile takedown would have read as a failure (found in the G6 drill,
  // 2026-12-09).
  const notFoundPage = status === 200 && isNotFoundBody(answer.text);
  const gone = status === 404 || status === 410 || notFoundPage;
  const missing = notFoundPage ? 'the site shows its not-found page' : `the page is not there (${status})`;
  switch (check.expect) {
    case 'shows':
      if (gone) return fail(missing);
      if (status === 200) return holds(answer.text ?? '', check.find) ? ok() : fail('the page does not show it');
      return unchecked(`it answered ${status}`);
    case 'lacks':
      if (gone) return ok(notFoundPage ? missing : 'the page is not there');
      if (status === 200) return holds(answer.text ?? '', check.find) ? fail('the page still shows it') : ok();
      return unchecked(`it answered ${status}`);
    case 'gone':
      if (gone) return ok(notFoundPage ? missing : null);
      if (status === 200) return fail('the page still answers');
      return unchecked(`it answered ${status}`);
    case 'plays':
      if (status === 200) return ok();
      if (status >= 400) return fail(`it answered ${status}`);
      return unchecked(`it answered ${status}`);
    case 'stopped':
      if (STOPPED.has(status)) return ok();
      if (status === 200) return fail('it still answers');
      return unchecked(`it answered ${status}`);
    default:
      return unchecked('not a check this tool knows');
  }
}

// Asks each address once, in order. `sign(playbackId)` returns a signed address for a private
// video; it is used only for that request and never kept.
export async function runChecks(checks, { fetchImpl, sign } = {}) {
  if (typeof fetchImpl !== 'function') throw refuse('runChecks needs a fetch function');
  const pages = new Map();
  const results = [];
  for (const check of checks) {
    let answer;
    if (check.blocked) {
      answer = { error: check.blocked };
    } else if (check.signed) {
      let url = null;
      try {
        url = sign(check.signed);
      } catch {
        answer = { error: 'a signed link could not be made' };
      }
      if (url !== null) answer = await request(fetchImpl, url, false);
    } else {
      const readText = PAGE.has(check.expect);
      if (!pages.has(check.url)) pages.set(check.url, request(fetchImpl, check.url, readText));
      answer = await pages.get(check.url);
    }
    results.push({ ...check, ...judgeAnswer(check, answer) });
  }
  return results;
}

export function resultLine(result) {
  const label = result.outcome === 'ok' ? 'ok       ' : result.outcome === 'fail' ? 'FAIL     ' : 'unchecked';
  return `${label} ${result.what}${result.outcome === 'ok' || !result.detail ? '' : `: ${result.detail}`}`;
}

// ---------------------------------------------------------------------------------------------
// The audit
// ---------------------------------------------------------------------------------------------

// Every asset that a portal clip, a staged item or a ledger row names.
export function auditAssetIds(snapshot) {
  const ids = new Set();
  for (const clip of snapshot.clips) if (filled(clip.video?.asset_id)) ids.add(clip.video.asset_id);
  for (const row of [...snapshot.public_state.ledger, ...snapshot.public_state.staged]) if (filled(row.mux_asset_id)) ids.add(row.mux_asset_id);
  return [...ids].sort();
}

const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);
const reasonText = (codes, details, table) => codes.map((code) => sentence(details?.[code] ?? table[code] ?? code)).join(' ');
const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// snapshot    a fresh, full snapshot
// evaluation  the rules on it, with no decisions file (only the ledger counts as approval)
// assets      { asset id: what the video host answered (null: no such asset) }, for auditAssetIds
// files       every file name in the public headshot bucket
// Returns { findings: [{ code, what, detail }], counts }.
export function auditFindings({ snapshot, evaluation, assets, files } = {}) {
  const state = snapshot.public_state;
  const live = state.ledger.filter((row) => row.takedown_at === null);
  const liveClips = live.filter((row) => row.item_kind === 'clip');
  const liveShots = live.filter((row) => row.item_kind === 'headshot');
  const liveQuotes = live.filter((row) => row.item_kind === 'quote');
  const stagedNow = state.staged.filter((row) => row.status === 'staged');
  const ledger = new Map(state.ledger.map((row) => [row.id, row]));
  const shown = new Map(state.clips.map((row) => [row.ledger_id, row]));
  const leaders = new Map(snapshot.site.leaders.map((leader) => [leader.id, leader]));
  const names = new Map(evaluation.people.map((person) => [person.participant_id, person.name]));
  const whose = (row) => names.get(row.participant_id) ?? leaders.get(row.leader_id)?.name ?? 'someone not in this snapshot';
  const clipName = (row) => `"${shown.get(row.id)?.title ?? row.title ?? row.format_id}" (${whose(row)})`;
  const findings = [];
  const add = (code, what, detail) => findings.push({ code, what, detail });

  // The rules, on every live item.
  const rules = liveFindings(evaluation);
  for (const finding of rules.clips) {
    const row = ledger.get(finding.ledger_id);
    add('no_longer_qualifies', `live clip ${row ? clipName(row) : finding.format_id}`, reasonText(finding.reasons, finding.details, CLIP_REASONS));
  }
  for (const finding of rules.headshots) {
    add('no_longer_qualifies', `live headshot of ${names.get(finding.participant_id) ?? 'someone not in this snapshot'}`, reasonText(finding.reasons, finding.details, { ...PERSON_REASONS, ...HEADSHOT_REASONS }));
  }
  // A live quote passes while its owner qualifies, the clip it comes from is not confidential, and
  // its public row is still what was approved. A quote of someone outside this snapshot is not checked.
  const people = new Map(evaluation.people.map((person) => [person.participant_id, person]));
  const judgedClips = new Map(evaluation.clips.map((item) => [item.format_id, item]));
  const shownQuotes = new Map(state.quotes.map((row) => [row.ledger_id, row]));
  const stagedById = new Map(state.staged.map((row) => [row.id, row]));
  const quoteName = (row) => {
    const text = shownQuotes.get(row.id)?.quote_text ?? stagedById.get(row.staged_item_id)?.quote_text ?? null;
    return `live quote of ${whose(row)}${text ? ` ("${text}")` : ''}`;
  };
  let quotesNotChecked = 0;
  for (const row of liveQuotes) {
    const owner = people.get(row.participant_id);
    if (!owner) {
      quotesNotChecked += 1;
      continue;
    }
    if (owner.eligible !== true) add('no_longer_qualifies', quoteName(row), `Its owner does not qualify now (${owner.reasons.join(', ')}).`);
    if (judgedClips.get(row.format_id)?.reasons.includes('client_confidential')) add('no_longer_qualifies', quoteName(row), 'The clip it comes from is listed as confidential.');
    if (shownQuotes.get(row.id) && shownQuotes.get(row.id).fingerprint_ok !== true) add('no_longer_qualifies', quoteName(row), 'The public row no longer matches what was approved.');
  }
  const notChecked = rules.not_checked + quotesNotChecked;
  if (notChecked > 0) {
    add('not_checked', `${notChecked} live item${notChecked === 1 ? '' : 's'}`, 'their people are outside this snapshot, so the rules did not check them. Take a snapshot of everyone and audit again.');
  }

  // The video host.
  const asked = (assetId) => Object.hasOwn(assets, assetId);
  const hasPublic = (asset, playbackId) => asset.playback_ids.some((entry) => entry.id === playbackId && entry.policy === 'public');
  const accounted = new Set([...liveClips, ...stagedNow].filter((row) => filled(row.mux_playback_id)).map((row) => `${row.mux_asset_id}|${row.mux_playback_id}`));
  const videoChecks = [
    ...liveClips.map((row) => ({ row, what: `live clip ${clipName(row)}`, broken: 'so the site shows a player that does not play' })),
    ...stagedNow.filter((row) => row.item_kind === 'clip').map((row) => ({ row, what: `staged clip ${clipName(row)}`, broken: 'so the preview shows a player that does not play' })),
  ];
  for (const { row, what, broken } of videoChecks) {
    if (!asked(row.mux_asset_id)) {
      add('not_checked', what, 'the video host was not asked about its asset');
      continue;
    }
    const asset = assets[row.mux_asset_id];
    if (asset === null) {
      add('video_missing', what, `the video host has no such asset, ${broken}`);
      continue;
    }
    if (asset.status !== 'ready') add('video_not_ready', what, `its asset is ${asset.status ?? 'without a status'}`);
    if (!hasPublic(asset, row.mux_playback_id)) add('public_id_missing', what, `its public video ID is gone, ${broken}`);
  }
  for (const assetId of Object.keys(assets).sort()) {
    const asset = assets[assetId];
    if (!asset) continue;
    for (const entry of asset.playback_ids) {
      if (entry.policy === 'public' && !accounted.has(`${assetId}|${entry.id}`)) {
        add('orphan_public_id', `asset ${assetId}`, `public video ID ${entry.id} has neither a staged nor a live row. Anyone with its address can play the video.`);
      }
    }
  }

  // The public rows and the ledger.
  for (const row of liveClips) if (!shown.has(row.id)) add('live_not_shown', `live clip ${clipName(row)}`, 'the ledger says it is live, and no public clip row shows it');
  for (const clip of state.clips) {
    const row = ledger.get(clip.ledger_id);
    if (!row || row.takedown_at !== null) add('shown_not_live', `public clip "${clip.title}"`, 'it shows on the site with no live ledger row');
  }
  for (const row of liveQuotes) if (!shownQuotes.has(row.id)) add('live_not_shown', quoteName(row), 'the ledger says it is live, and no public quote row shows it');
  for (const quote of state.quotes) {
    const row = ledger.get(quote.ledger_id);
    if (!row || row.takedown_at !== null || row.item_kind !== 'quote') add('shown_not_live', `public quote "${quote.quote_text}"`, 'it shows on the site with no live ledger row');
  }

  // The public headshot bucket.
  const inBucket = new Set(files);
  const accountedFiles = new Set();
  for (const row of liveShots) {
    accountedFiles.add(row.headshot_path);
    if (!inBucket.has(row.headshot_path)) add('file_missing', `live headshot of ${whose(row)}`, 'its file is not in the public bucket, so the profile shows no picture');
    if ((leaders.get(row.leader_id)?.headshot_path ?? null) !== row.headshot_path) add('live_not_shown', `live headshot of ${whose(row)}`, 'their profile row does not show it, but its file is still public');
  }
  for (const row of stagedNow.filter((entry) => entry.item_kind === 'headshot')) {
    accountedFiles.add(row.headshot_path);
    if (!inBucket.has(row.headshot_path)) add('file_missing', `staged headshot of ${whose(row)}`, 'its file is not in the public bucket, so the preview shows no picture');
  }
  for (const leader of [...leaders.values()].sort((a, b) => compare(a.id, b.id))) {
    if (!filled(leader.headshot_path)) continue;
    accountedFiles.add(leader.headshot_path);
    if (!liveShots.some((row) => row.leader_id === leader.id && row.headshot_path === leader.headshot_path)) {
      add('shown_not_live', `the profile of ${leader.name}`, 'it shows a headshot that has no live ledger row');
    }
  }
  for (const name of [...inBucket].sort()) {
    if (!accountedFiles.has(name)) add('orphan_file', `file ${name}`, 'it is in the public bucket with neither a staged nor a live row. Anyone with its address can see it.');
  }

  return {
    findings,
    counts: {
      live_clips: liveClips.length,
      live_headshots: liveShots.length,
      live_quotes: liveQuotes.length,
      staged: stagedNow.length,
      assets: Object.keys(assets).length,
      files: inBucket.size,
    },
  };
}

export function auditReport({ findings, counts }, { capturedAt, auditedAt }) {
  const lines = ['# Audit of what is public', ''];
  lines.push(`Snapshot taken ${capturedAt}; audited ${auditedAt}. Nothing was changed.`, '');
  lines.push(`Live: ${count(counts.live_clips, 'clip')}, ${count(counts.live_headshots, 'headshot')} and ${count(counts.live_quotes ?? 0, 'quote')}. Staged: ${count(counts.staged, 'item')}.`);
  lines.push(`The video host was asked about ${count(counts.assets, 'asset')}, and the public headshot bucket holds ${count(counts.files, 'file')}.`, '');
  lines.push(`## Findings (${findings.length})`, '');
  for (const finding of findings) lines.push(`- ${finding.what}: ${finding.detail} [${finding.code}]`);
  if (findings.length === 0) lines.push('Nothing found.');
  return `${lines.join('\n')}\n`;
}
