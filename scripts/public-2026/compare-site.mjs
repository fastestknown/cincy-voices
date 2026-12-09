#!/usr/bin/env node
// Compares the public site as it is with the site as it would be, page by page, and says
// which differences are the ones the update is meant to make.
//
//   node --env-file=.env.local scripts/public-2026/compare-site.mjs \
//     --base https://voices.workwithmean.ing --candidate <address of the new build>
//
// The update is meant to change four things, and everything else has to be explained by them:
//   1. a new page, /2025, made only of what the site already shows and its approved wording
//   2. a copy-link button on every leader profile
//   3. content from withheld clips going away, with any quote taken from one
//   4. a clip's share page no longer answering for a withheld clip, or under another leader's name
//
// Read-only. Every request is a GET: pages from the two addresses, and three tables read
// with the public key the site ships to every browser (NEXT_PUBLIC_SUPABASE_URL and
// NEXT_PUBLIC_SUPABASE_ANON_KEY, taken from the environment and never printed). Those rows
// say which clips are withheld, so no list or count is written down anywhere in this
// repository.
//
// The tool can only look for what it knows is withheld. If the public key reads no withheld
// clip it stops, because every check for withheld content would then pass whatever is on the
// page. Two ways on from there: --base-saved with a base kept while the rows were readable
// (the rows are kept with it), or --expect-no-withheld when there really are none.
//
// Share pages are not linked from anywhere, so they are asked for on purpose: one for every
// withheld clip, two public clips under somebody else's name, and a spread of public clips
// under their own leader's name, which must stay as they are.
//
// Compare complete pages: the live site, or a production build. A dev server sends a page in
// pieces while it is still working on it. The tool asks again when that happens, and counts a
// page that still arrives in pieces as not compared.
//
// Options
//   --base <address>               the site as it is
//   --candidate <address>          the site as it would be
//   --save-base <folder>           also keep the base pages and the withheld rows, to compare
//                                  against later. The folder holds withheld words: it must be
//                                  outside the repository, or one git ignores
//   --base-saved <folder>          use pages and rows kept earlier in place of --base
//   --expect-no-withheld           carry on when the public key reads no withheld clip
//   --share-sample <n>             how many public clips' share pages to compare (default 20)
//   --only <path,path>             compare just these paths; skips the sitemap and share pages
//   --max-pages <n>                stop at n pages (default 400)
//   --concurrency <n>              pages fetched at once (default 2)
//   --same-site <address>          one more address that means "this site" inside a page
//   --candidate-header-env <NAME>  send the header held in that variable ("name: value")
//                                  to the candidate, for a preview behind a login
//   --verbose                      list every knock-on effect, every piece of noise and every
//                                  share page
//
// The report names withheld rows by ID and never prints their words. Text it cannot explain
// is printed as found, so keep a saved report out of the repository.
//
// The last line is "<n> unexpected differences". Exit code: 0 when n is 0, 1 when it is
// not, 2 when the comparison could not run.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE } from '../../lib/constants.ts';
import { PROFILE_COPY, YEAR_PAGE_COPY, YEAR_PAGE_SHARED_COPY } from '../../lib/site-copy.ts';
import { extractPage, parseSitemap } from './lib/site-diff.mjs';
import {
  buildCorpus,
  buildTruth,
  classifyPage,
  classifySharePage,
  classifySitemap,
  isNotFoundBody,
  mergeSavedRows,
  pageStates,
  rowsToSave,
  tally,
  truthProblem,
} from './lib/site-rules.mjs';

const USER_AGENT = 'site-compare/1.0';
const SKIP_PREFIXES = ['/vault', '/api', '/_next'];
// This file is scripts/public-2026/compare-site.mjs, two folders below the repository root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// What the update is meant to change. Everything else has to be explained by these.
const YEAR = YEAR_PAGE_COPY[2025];
const EXPECT = {
  newPages: ['/2025'],
  // The wording approved for the new page. Everything else on it must already be on the base site.
  newPageCopy: {
    '/2025': {
      text: [
        YEAR.eyebrow,
        YEAR.heading,
        YEAR.intro,
        YEAR.leadersHeading,
        YEAR_PAGE_SHARED_COPY.futureHeading,
        YEAR_PAGE_SHARED_COPY.futureBody,
        YEAR_PAGE_SHARED_COPY.futureLink,
      ],
      meta: [YEAR.metaTitle, `${YEAR.metaTitle} | ${SITE.name}`, YEAR.metaDescription],
    },
  },
  copyLinkRuns: [PROFILE_COPY.copyLink.label, `[aria-label] ${PROFILE_COPY.copyLink.label}`],
  rotatingPosterPaths: ['/'],
};
// Always looked at, linked or not: the new year page, and the one that must stay missing.
const ALWAYS = ['/', '/2025', '/2026'];
// How a server marks a page it sends in pieces: a placeholder, and the piece that fills it later.
const IN_PIECES = /<template id="B:|<div hidden id="S:/;
const TRIES = 3;

function fail(message) {
  console.error(`FAIL compare-site: ${message}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Arguments

function readArgs(argv) {
  const args = { sameSite: [], verbose: false, expectNoWithheld: false, maxPages: 400, concurrency: 2, shareSample: 20 };
  const names = {
    '--base': 'base',
    '--candidate': 'candidate',
    '--save-base': 'saveBase',
    '--base-saved': 'baseSaved',
    '--only': 'only',
    '--max-pages': 'maxPages',
    '--concurrency': 'concurrency',
    '--share-sample': 'shareSample',
    '--candidate-header-env': 'candidateHeaderEnv',
  };
  const flags = { '--verbose': 'verbose', '--expect-no-withheld': 'expectNoWithheld' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (flags[arg]) args[flags[arg]] = true;
    else if (arg === '--same-site') args.sameSite.push(argv[++i] ?? fail('--same-site needs an address'));
    else if (names[arg]) args[names[arg]] = argv[++i] ?? fail(`${arg} needs a value`);
    else fail(`unknown option ${arg}`);
  }
  for (const [name, option, least] of [['maxPages', '--max-pages', 1], ['concurrency', '--concurrency', 1], ['shareSample', '--share-sample', 0]]) {
    args[name] = Number(args[name]);
    if (!Number.isInteger(args[name]) || args[name] < least) fail(`${option} must be a whole number${least > 0 ? ' above zero' : ', zero or more'}`);
  }
  if (!args.candidate) fail('--candidate is required');
  if (Boolean(args.base) === Boolean(args.baseSaved)) fail('give exactly one of --base and --base-saved');
  if (args.saveBase && args.baseSaved) fail('--save-base needs a live --base');
  return args;
}

function originOf(value, name) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http');
    return url.origin;
  } catch {
    return fail(`${name} is not a web address: ${value}`);
  }
}

// A build served on this machine answers at 127.0.0.1 and writes "localhost" into its own
// pages, or the other way round. Both names, and the IPv6 one, mean the same site.
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
function loopbackAliases(origin) {
  const url = new URL(origin);
  if (!LOOPBACK.includes(url.hostname)) return [];
  return LOOPBACK.filter(name => name !== url.hostname).map(name => `${url.protocol}//${name}${url.port ? `:${url.port}` : ''}`);
}

// ---------------------------------------------------------------------------
// The database, read with the public key

async function readRows() {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '');
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
  if (!url || !key) fail('NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set (use --env-file).');

  async function readAll(table, select) {
    const rows = [];
    for (;;) {
      const address = `${url}/rest/v1/${table}?select=${encodeURIComponent(select)}&order=id&limit=500&offset=${rows.length}`;
      const res = await fetch(address, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(60000) });
      if (!res.ok) fail(`could not read ${table} with the public key (HTTP ${res.status})`);
      const page = await res.json();
      rows.push(...page);
      if (page.length === 0) return rows;
    }
  }

  const [leaders, segments, quotes] = await Promise.all([
    readAll('cincy_voices_leaders', 'id,slug,name,role,company'),
    readAll('cincy_voices_segments', 'id,leader_id,text,mux_playback_id,duration_ms,usage_rights'),
    readAll('cincy_voices_quotes', 'id,leader_id,segment_id,quote_text'),
  ]);
  if (leaders.length === 0 || segments.length === 0) fail('the public key read no leaders or no clips; nothing to compare against');
  return { host: new URL(url).host, leaders, segments, quotes };
}

// ---------------------------------------------------------------------------
// Pages

async function fetchPage(origin, pagePath, headers) {
  let last = null;
  for (let attempt = 0; attempt < TRIES; attempt++) {
    try {
      const res = await fetch(origin + pagePath, {
        redirect: 'manual',
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/xml', ...headers },
        signal: AbortSignal.timeout(60000),
      });
      const body = await res.text();
      // A missing page with a loading state always arrives in pieces; that one is read as it is.
      const inPieces = res.status === 200 && IN_PIECES.test(body) && !isNotFoundBody(body);
      last = { status: res.status, body, location: res.headers.get('location'), inPieces };
      if (res.status < 500 && !inPieces) return last;
    } catch (error) {
      last = { status: 0, body: '', location: null, error: String(error?.message ?? error) };
    }
  }
  return last;
}

async function inBatches(items, size, work) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

// A raw answer becomes what the rules compare: a status, the page's facts, and where a
// redirect leads. A 200 that carries the not-found body counts as a missing page.
function toSide(raw, origin, pagePath, siteOrigins) {
  if (!raw) return { status: null, facts: null, location: null };
  let status = raw.status;
  if (status === 200 && isNotFoundBody(raw.body)) status = 404;
  let location = null;
  if (raw.location) {
    try {
      const target = new URL(raw.location, origin + pagePath);
      location = siteOrigins.includes(target.origin) ? target.pathname + target.search : target.href;
    } catch {
      location = raw.location;
    }
  }
  const facts = status === 200 ? extractPage(raw.body, origin + pagePath, { siteOrigins }) : null;
  return { status, facts, location };
}

const originsInSitemap = xml =>
  [...String(xml ?? '').matchAll(/<loc\b[^>]*>\s*(https?:\/\/[^<\s]+)/gi)].flatMap(match => {
    try {
      return [new URL(match[1]).origin];
    } catch {
      return [];
    }
  });

function linkedPaths(facts) {
  const found = [];
  for (const link of facts?.links ?? []) {
    if (!link.startsWith('/') || link.startsWith('//')) continue;
    const clean = link.replace(/[?#].*$/, '');
    if (SKIP_PREFIXES.some(prefix => clean === prefix || clean.startsWith(`${prefix}/`))) continue;
    if (/\.[a-z0-9]{2,5}$/i.test(clean)) continue;
    found.push(clean || '/');
  }
  return found;
}

// The share pages to ask for: { path, id, why } with why 'withheld', 'wrong-leader' or 'public'.
function sharePagesFor(rows, truth, sample) {
  const slugById = new Map(rows.leaders.map(leader => [leader.id, leader.slug]));
  const slugs = [...new Set(rows.leaders.map(leader => leader.slug).filter(Boolean))].sort();
  const withheldIds = new Set(truth.withheld.map(clip => clip.id));
  const byId = (a, b) => String(a.id).localeCompare(String(b.id));
  const pathFor = (slug, id) => `/vault/${slug}/clip/${id}`;
  const list = [];
  // Every withheld clip, under its own leader's name. A clip whose leader is not public is
  // asked for under another name: the page must not answer for it under any.
  for (const clip of [...truth.withheld].sort(byId)) {
    const slug = clip.leaderSlug ?? slugs[0];
    if (slug) list.push({ path: pathFor(slug, clip.id), id: `clip:${clip.id}`, why: 'withheld' });
  }
  const publicClips = rows.segments.filter(segment => !withheldIds.has(segment.id) && slugById.get(segment.leader_id)).sort(byId);
  // Two public clips under somebody else's name.
  for (const clip of new Set([publicClips[0], publicClips.at(-1)].filter(Boolean))) {
    const other = slugs.find(slug => slug !== slugById.get(clip.leader_id));
    if (other) list.push({ path: pathFor(other, clip.id), id: `clip:${clip.id}`, why: 'wrong-leader' });
  }
  // An even spread of public clips under their own leader's name.
  const step = Math.max(1, Math.floor(publicClips.length / Math.max(1, sample)));
  for (let index = 0, taken = 0; index < publicClips.length && taken < sample; index += step, taken++) {
    const clip = publicClips[index];
    list.push({ path: pathFor(slugById.get(clip.leader_id), clip.id), id: `clip:${clip.id}`, why: 'public' });
  }
  return list;
}

// ---------------------------------------------------------------------------
// A saved base

const fileFor = index => `page-${String(index).padStart(4, '0')}.html`;

// Where a folder really is, links followed. A part that does not exist yet is added back as written.
function realLocation(target) {
  let existing = path.resolve(target);
  const missing = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync.native(existing), ...missing);
}

// The saved base holds the pages as they are today and the withheld rows, so it must never be
// somewhere it could be committed. If git cannot be asked, the answer is no.
function checkSaveFolder(folder) {
  let relative;
  let repo;
  try {
    repo = realLocation(REPO_ROOT);
    relative = path.relative(repo, realLocation(folder));
  } catch (error) {
    return fail(`could not work out where --save-base ${folder} really is (${error.code ?? error.message})`);
  }
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (outside) return;
  if (relative === '') fail('--save-base cannot be the repository itself');
  try {
    execFileSync('git', ['check-ignore', '-q', '--', path.join(relative, 'manifest.json')], { cwd: repo, stdio: 'ignore' });
  } catch (error) {
    fail(
      error.status === 1
        ? `--save-base ${folder} is inside the repository and git does not ignore it. It would hold withheld words: use a folder outside the repository, or one git ignores.`
        : `git could not say whether --save-base ${folder} is ignored, and unknown counts as no. Use a folder outside the repository.`,
    );
  }
}

async function loadSaved(folder) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
  } catch {
    return fail(`no saved base in ${folder} (manifest.json is missing or unreadable)`);
  }
  if (!Array.isArray(manifest.share)) fail(`the saved base in ${folder} lists no share pages, so it was kept by an older version of this tool. Save it again.`);
  let withheld = null;
  try {
    withheld = JSON.parse(await readFile(path.join(folder, 'withheld.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') fail(`withheld.json in ${folder} is unreadable`);
  }
  return {
    origin: manifest.origin,
    sitemap: manifest.sitemap,
    share: manifest.share,
    withheld,
    async page(pagePath) {
      const entry = manifest.pages[pagePath];
      if (!entry) return null;
      const body = entry.file ? await readFile(path.join(folder, entry.file), 'utf8') : '';
      return { status: entry.status, body, location: entry.location ?? null };
    },
  };
}

// ---------------------------------------------------------------------------
// Report

const short = (value, length = 110) => {
  const text = String(value ?? '').replace(/\s+/g, ' ');
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
};

function describe(item) {
  switch (item.kind) {
    case 'new-page':
      return 'new page';
    case 'new-page-unchecked':
      return 'NEW PAGE NOT CHECKED: there was no base site to hold it to';
    case 'new-page-meta':
      return `new-page-meta ${item.key}: "${short(item.candidate, 70)}" is neither on the base site nor approved wording`;
    case 'new-page-mismatch':
      return `new-page-mismatch "${short(item.run, 60)}" sits under ${item.link}, and is not that leader's`;
    case 'sitemap-entry':
    case 'sitemap-entry-added':
    case 'sitemap-entry-removed':
      return `${item.kind} ${item.entry}`;
    case 'copy-link':
      return `copy-link button (${short(item.run, 60)})`;
    case 'stat':
      return `${item.label} ${item.base} → ${item.candidate}${'allowedDrop' in item ? ` (may drop by at most ${item.allowedDrop} on this page)` : ''}`;
    case 'meta-changed':
      return `${item.key}: "${short(item.base, 70)}" → "${short(item.candidate, 70)}"`;
    case 'withheld-metadata':
      return `withheld content left ${item.key} (${item.id})`;
    case 'backfill-metadata':
      return `${item.key} now holds public words`;
    case 'build-hash':
      return `build hash in ${item.key}`;
    case 'withheld-still-present':
      return `WITHHELD CONTENT STILL PRESENT ${item.id} (${item.where})`;
    case 'withheld-share-page':
      return `share page no longer answers for withheld ${item.id}`;
    case 'share-page-wrong-leader':
      return `share page no longer answers under another leader's name for ${item.id}`;
    case 'share-page-wrong-leader-served':
      return `SHARE PAGE STILL ANSWERS UNDER ANOTHER LEADER'S NAME ${item.id}`;
    case 'share-page-status':
      return `share page for ${item.id} gave no usable answer (${'candidateStatus' in item ? `candidate answered ${item.candidateStatus ?? 'nothing'}` : `base answered ${item.baseStatus ?? 'nothing'}`})`;
    case 'page-appeared':
      return `page appeared (base answered ${item.baseStatus})`;
    case 'page-missing':
      return `page missing (candidate answered ${item.candidateStatus})`;
    case 'status-changed':
      return `status ${item.baseStatus} → ${item.candidateStatus}`;
    case 'redirect-changed':
      return `redirect ${item.base} → ${item.candidate}`;
    case 'not-compared':
      return `NOT COMPARED: both sides answered ${item.status ?? 'nothing'}`;
    default: {
      const detail = item.id ?? item.run ?? item.url ?? item.link ?? item.entry ?? item.block ?? '';
      return detail === '' ? item.kind : `${item.kind} ${item.run !== undefined ? `"${short(detail)}"` : short(detail)}`;
    }
  }
}

// What a share page's expected change is called when the pages are not listed one by one.
const SHARE_SUMMARY = {
  'withheld-share-page': 'share page of a withheld clip no longer answers',
  'share-page-wrong-leader': "share page no longer answers under another leader's name",
};

// With `foldShare`, share pages are summed up in one block instead of listed one by one.
function printBin(title, results, bin, { foldShare = false } = {}) {
  const total = results.reduce((sum, result) => sum + result[bin].length, 0);
  console.log(`\n${title}: ${total}`);
  const print = (heading, items, name = describe) => {
    const counts = new Map();
    for (const item of items) {
      const line = name(item);
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    console.log(`  ${heading}`);
    for (const [line, count] of counts) console.log(`    ${line}${count > 1 ? `  ×${count}` : ''}`);
  };
  const folded = [];
  for (const result of results) {
    if (result[bin].length === 0) continue;
    if (foldShare && result.share) folded.push(...result[bin]);
    else print(result.path, result[bin]);
  }
  if (folded.length) print('share pages, asked for on purpose', folded, item => SHARE_SUMMARY[item.kind] ?? item.kind);
}

function printKinds(title, results, bin) {
  const counts = new Map();
  for (const result of results) for (const item of result[bin]) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const pages = results.filter(result => result[bin].length > 0).length;
  const list = [...counts].sort().map(([kind, count]) => `${kind} ×${count}`).join(', ');
  console.log(`\n${title}: ${total}${total ? ` on ${pages} pages (${list})` : ''}`);
}

const STATE_WORDS = [
  ['compared', 'compared on both sides'],
  ['candidate-only', 'only on the candidate'],
  ['base-only', 'only on the base'],
  ['missing-both', 'missing on both sides'],
  ['redirect-both', 'the same redirect on both sides'],
  ['not-compared', 'NOT COMPARED'],
];
function statesLine(results) {
  const states = pageStates(results);
  return STATE_WORDS.filter(([state]) => states[state]).map(([state, words]) => `${states[state]} ${words}`).join(', ');
}

// ---------------------------------------------------------------------------
// Main

const args = readArgs(process.argv.slice(2));
const candidateOrigin = originOf(args.candidate, '--candidate');
if (args.saveBase) checkSaveFolder(args.saveBase);
const saved = args.baseSaved ? await loadSaved(args.baseSaved) : null;
const baseOrigin = saved ? originOf(saved.origin, 'the saved base address') : originOf(args.base, '--base');

const candidateHeaders = {};
if (args.candidateHeaderEnv) {
  const value = process.env[args.candidateHeaderEnv] ?? '';
  const colon = value.indexOf(':');
  if (colon < 1) fail(`the variable ${args.candidateHeaderEnv} must hold a header as "name: value"`);
  candidateHeaders[value.slice(0, colon).trim()] = value.slice(colon + 1).trim();
}

// What is withheld: the rows the public key reads now, with any rows kept beside a saved base.
const live = await readRows();
const rows = saved?.withheld ? mergeSavedRows(live, saved.withheld) : live;
const truth = buildTruth(rows);
const readableNow = buildTruth(live).withheld.length;
const problem = truthProblem(truth, { expectNoWithheld: args.expectNoWithheld });
if (problem) fail(problem);

const getBase = pagePath => (saved ? saved.page(pagePath) : fetchPage(baseOrigin, pagePath, {}));
const getCandidate = pagePath => fetchPage(candidateOrigin, pagePath, candidateHeaders);

// Both sides have to answer before anything is worth comparing.
const [baseHome, candidateHome] = await Promise.all([getBase('/'), getCandidate('/')]);
if (!baseHome || baseHome.status !== 200) fail(`the base home page answered ${baseHome?.status ?? 'nothing'}${baseHome?.error ? ` (${baseHome.error})` : ''}`);
if (candidateHome.status === 401 || candidateHome.status === 403) {
  fail(`the candidate answered ${candidateHome.status}: it is behind a login. Pass --candidate-header-env with the header that opens it.`);
}
if (candidateHome.status !== 200) fail(`the candidate home page answered ${candidateHome.status}${candidateHome.error ? ` (${candidateHome.error})` : ''}`);

// Sitemaps
const only = args.only ? args.only.split(',').map(value => value.trim()).filter(Boolean) : null;
let sitemapResult = null;
let sitemapPaths = [];
const siteOrigins = new Set([baseOrigin, candidateOrigin, new URL(SITE.url).origin, ...args.sameSite.map(value => originOf(value, '--same-site'))]);
for (const origin of [...siteOrigins]) for (const alias of loopbackAliases(origin)) siteOrigins.add(alias);
let savedSitemap = null;
if (!only) {
  const [baseMap, candidateMap] = await Promise.all([
    saved ? Promise.resolve({ status: 200, body: null }) : fetchPage(baseOrigin, '/sitemap.xml', {}),
    fetchPage(candidateOrigin, '/sitemap.xml', candidateHeaders),
  ]);
  if (!saved && baseMap.status !== 200) fail(`the base sitemap answered ${baseMap.status}`);
  if (candidateMap.status !== 200) fail(`the candidate sitemap answered ${candidateMap.status}`);
  const basePaths = saved ? saved.sitemap : parseSitemap(baseMap.body);
  const candidatePaths = parseSitemap(candidateMap.body);
  for (const origin of [...originsInSitemap(baseMap.body), ...originsInSitemap(candidateMap.body)]) siteOrigins.add(origin);
  sitemapResult = classifySitemap({ basePaths, candidatePaths, expect: EXPECT });
  sitemapPaths = [...new Set([...basePaths, ...candidatePaths])];
  savedSitemap = basePaths;
}
const origins = [...siteOrigins];

// Pages: the sitemaps of both sides, then whatever those pages link to on this site.
const queue = [...new Set(only ?? [...ALWAYS, ...sitemapPaths])];
const raw = new Map(); // path -> { base, candidate }
let capped = false;

async function load(paths, into = raw) {
  await inBatches(paths, args.concurrency, async pagePath => {
    const [base, candidate] = await Promise.all([
      pagePath === '/' ? baseHome : getBase(pagePath),
      pagePath === '/' ? candidateHome : getCandidate(pagePath),
    ]);
    into.set(pagePath, { base, candidate });
  });
}

// Each page is read once; the links on it and the comparison both use that reading.
const sides = new Map();
function sidesOf(pagePath, pair) {
  if (!sides.has(pagePath)) {
    sides.set(pagePath, {
      base: toSide(pair.base, baseOrigin, pagePath, origins),
      candidate: toSide(pair.candidate, candidateOrigin, pagePath, origins),
    });
  }
  return sides.get(pagePath);
}

const first = queue.slice(0, args.maxPages);
capped ||= queue.length > first.length;
await load(first);

let linked = 0;
if (!only) {
  const seen = new Set(queue);
  const more = [];
  for (const [pagePath, pair] of raw) {
    const both = sidesOf(pagePath, pair);
    for (const side of [both.base, both.candidate]) {
      for (const found of linkedPaths(side.facts)) {
        if (seen.has(found)) continue;
        seen.add(found);
        more.push(found);
      }
    }
  }
  const room = Math.max(0, args.maxPages - raw.size);
  capped ||= more.length > room;
  linked = Math.min(more.length, room);
  await load(more.slice(0, room));
}

// Share pages. A saved base says which ones it holds, so the same ones are asked for again.
const sharePages = only ? [] : saved ? saved.share : sharePagesFor(rows, truth, args.shareSample);
const shareRaw = new Map();
await load(sharePages.map(entry => entry.path), shareRaw);

// Keep the base for later, before anything is judged.
if (args.saveBase) {
  await mkdir(args.saveBase, { recursive: true, mode: 0o700 });
  const keep = (name, data) => writeFile(path.join(args.saveBase, name), data, { mode: 0o600 });
  const pages = {};
  let index = 0;
  for (const [pagePath, pair] of [...raw, ...shareRaw]) {
    const entry = { status: pair.base?.status ?? null, location: pair.base?.location ?? null, file: null };
    if (pair.base?.body) {
      entry.file = fileFor(index++);
      await keep(entry.file, pair.base.body);
    }
    pages[pagePath] = entry;
  }
  const savedAt = new Date().toISOString();
  await keep('manifest.json', JSON.stringify({ origin: baseOrigin, savedAt, sitemap: savedSitemap ?? [], share: sharePages, pages }, null, 2));
  // The withheld rows as the public key reads them now, for the day they are private.
  await keep('withheld.json', JSON.stringify({ savedAt, host: live.host, ...rowsToSave(live) }, null, 2));
}

// What a new page may be made of: everything the base site shows on the pages looked at.
const corpus = buildCorpus([
  toSide(baseHome, baseOrigin, '/', origins).facts,
  ...[...raw].map(([pagePath, pair]) => sidesOf(pagePath, pair).base.facts),
]);

const results = [];
const unreachable = [];
const inPieces = [];
const noteAnswers = (pagePath, pair) => {
  for (const [name, answer] of [['base', pair.base], ['candidate', pair.candidate]]) {
    if (answer && (answer.status === 0 || answer.status >= 500)) unreachable.push(`${name} ${pagePath} (${answer.status === 0 ? answer.error : answer.status})`);
    if (answer?.inPieces) inPieces.push(`${name} ${pagePath}`);
  }
};
for (const pagePath of [...raw.keys()].sort()) {
  const pair = raw.get(pagePath);
  noteAnswers(pagePath, pair);
  results.push(classifyPage({ path: pagePath, ...sidesOf(pagePath, pair), truth, expect: EXPECT, corpus }));
}
const siteResults = [...results];
for (const entry of sharePages) {
  const pair = shareRaw.get(entry.path);
  noteAnswers(entry.path, pair);
  const base = toSide(pair.base, baseOrigin, entry.path, origins);
  const candidate = toSide(pair.candidate, candidateOrigin, entry.path, origins);
  const result =
    entry.why === 'public'
      ? classifyPage({ path: entry.path, base, candidate, truth, expect: EXPECT, corpus })
      : classifySharePage({ path: entry.path, id: entry.id, why: entry.why, base, candidate });
  results.push({ ...result, share: entry.why, baseStatus: base.status, candidateStatus: candidate.status });
}
if (sitemapResult) results.push(sitemapResult);

// Report
const totals = tally(results);
const fromSaved = truth.withheld.length - readableNow;
console.log('site comparison');
console.log(`  base       ${saved ? `saved copy of ${baseOrigin} (${args.baseSaved})` : baseOrigin}`);
console.log(`  candidate  ${candidateOrigin}`);
console.log(`  database   ${live.host}, read with the public key: ${live.leaders.length} leaders, ${live.segments.length} clips, ${live.quotes.length} quotes`);
console.log(
  `  withheld   ${truth.withheld.length} clips${fromSaved > 0 ? ` (${readableNow} the public key reads now, ${fromSaved} kept with the saved base)` : ' the public key can read'}, ${truth.hiddenQuotes.length} quotes hidden with them`,
);
if (truth.withheld.length === 0) console.log('  note       no withheld clip is known, as --expect-no-withheld says, so nothing withheld was looked for');
if (truth.overlaps.length) console.log(`  note       words of ${truth.overlaps.length} withheld items are also said in a public clip, so they are not searched for: ${truth.overlaps.join(', ')}`);
if (truth.unsearchable.length) {
  console.log(`  note       ${truth.unsearchable.length} withheld items have nothing to search for (too short, or every word is also public): ${truth.unsearchable.join(', ')}`);
}
console.log(`  pages      ${raw.size} looked at: ${statesLine(siteResults)}`);
console.log(`             ${raw.size - linked} from the sitemaps and fixed paths, ${linked} more that those pages link to${only ? '; sitemap and share pages skipped' : ''}`);
if (sharePages.length) {
  const group = why => results.filter(result => result.share === why);
  const served = (list, side) => list.filter(result => result[side] === 200).length;
  for (const [why, label] of [['withheld', 'of withheld clips'], ['wrong-leader', "under another leader's name"]]) {
    const list = group(why);
    if (list.length) console.log(`  share      ${list.length} asked for ${label}: the base serves ${served(list, 'baseStatus')}, the candidate serves ${served(list, 'candidateStatus')}`);
  }
  const open = group('public');
  if (open.length) console.log(`  share      ${open.length} of public clips: ${statesLine(open)}`);
} else if (!only) console.log('  share      no share page was asked for');
if (capped) console.log(`  WARNING    stopped at --max-pages ${args.maxPages}; some pages were not compared`);
if (args.saveBase) console.log(`  saved      base pages and withheld rows kept in ${args.saveBase}`);
for (const line of unreachable) console.log(`  WARNING    no usable answer: ${line}`);
for (const line of inPieces) console.log(`  WARNING    still arrived in pieces after ${TRIES} tries: ${line}`);

printBin('expected changes', results, 'expected', { foldShare: !args.verbose });
if (args.verbose) {
  printBin('knock-on effects of those changes', results, 'follows');
  printBin('noise', results, 'noise');
} else {
  printKinds('knock-on effects of those changes', results, 'follows');
  printKinds('noise', results, 'noise');
}
printBin('unexpected', results, 'unexpected');

console.log(`\nwithheld items still present in the candidate: ${totals.stillPresent}`);
const blocking = totals.unexpected + (capped ? 1 : 0) + unreachable.length + inPieces.length;
if (blocking !== totals.unexpected) console.log('pages that were skipped, gave no usable answer or arrived in pieces count as unexpected');
console.log(`${blocking} unexpected differences`);
process.exit(blocking === 0 ? 0 : 1);
