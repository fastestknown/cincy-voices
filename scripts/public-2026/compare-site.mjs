#!/usr/bin/env node
// Compares the public site as it is with the site as it would be, page by page, and says
// which differences are the ones the update is meant to make.
//
//   node --env-file=.env.local scripts/public-2026/compare-site.mjs \
//     --base https://voices.workwithmean.ing --candidate <address of the new build>
//
// Read-only. Every request is a GET: pages from the two addresses, and three tables read
// with the public key the site ships to every browser (NEXT_PUBLIC_SUPABASE_URL and
// NEXT_PUBLIC_SUPABASE_ANON_KEY, taken from the environment and never printed). Those rows
// say which clips are withheld, so no list or count is written down anywhere in this
// repository. Run it while the public key can still read the withheld rows: once they are
// private, the tool can no longer tell why their words left a page.
//
// Options
//   --base <address>               the site as it is
//   --candidate <address>          the site as it would be
//   --save-base <folder>           also keep the base pages, to compare against later
//   --base-saved <folder>          use pages kept earlier in place of --base
//   --only <path,path>             compare just these paths, and skip the sitemap
//   --max-pages <n>                stop at n pages (default 400)
//   --concurrency <n>              pages fetched at once (default 2)
//   --same-site <address>          one more address that means "this site" inside a page
//   --candidate-header-env <NAME>  send the header held in that variable ("name: value")
//                                  to the candidate, for a preview behind a login
//   --verbose                      list every knock-on effect and every piece of noise
//
// The report names withheld rows by ID and never prints their words. Text it cannot explain
// is printed as found, so keep a saved report out of the repository.
//
// The last line is "<n> unexpected differences". Exit code: 0 when n is 0, 1 when it is
// not, 2 when the comparison could not run.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SITE } from '../../lib/constants.ts';
import { PROFILE_COPY } from '../../lib/site-copy.ts';
import { extractPage, parseSitemap } from './lib/site-diff.mjs';
import { buildTruth, classifyPage, classifySitemap, isNotFoundBody, tally } from './lib/site-rules.mjs';

const USER_AGENT = 'site-compare/1.0';
const SKIP_PREFIXES = ['/vault', '/api', '/_next'];
// What the update is meant to change. Everything else has to be explained by these.
const EXPECT = {
  newPages: ['/2025'],
  copyLinkRuns: [PROFILE_COPY.copyLink.label, `[aria-label] ${PROFILE_COPY.copyLink.label}`],
  rotatingPosterPaths: ['/'],
};
// Always looked at, linked or not: the new year page, and the one that must stay missing.
const ALWAYS = ['/', '/2025', '/2026'];

function fail(message) {
  console.error(`FAIL compare-site: ${message}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Arguments

function readArgs(argv) {
  const args = { sameSite: [], verbose: false, maxPages: 400, concurrency: 2 };
  const names = {
    '--base': 'base',
    '--candidate': 'candidate',
    '--save-base': 'saveBase',
    '--base-saved': 'baseSaved',
    '--only': 'only',
    '--max-pages': 'maxPages',
    '--concurrency': 'concurrency',
    '--candidate-header-env': 'candidateHeaderEnv',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--verbose') args.verbose = true;
    else if (arg === '--same-site') args.sameSite.push(argv[++i] ?? fail('--same-site needs an address'));
    else if (names[arg]) args[names[arg]] = argv[++i] ?? fail(`${arg} needs a value`);
    else fail(`unknown option ${arg}`);
  }
  for (const name of ['maxPages', 'concurrency']) {
    args[name] = Number(args[name]);
    if (!Number.isInteger(args[name]) || args[name] < 1) fail(`--${name === 'maxPages' ? 'max-pages' : 'concurrency'} must be a whole number above zero`);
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

// ---------------------------------------------------------------------------
// The database, read with the public key

async function readTruth() {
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
  return { host: new URL(url).host, rows: { leaders: leaders.length, segments: segments.length, quotes: quotes.length }, truth: buildTruth({ leaders, segments, quotes }) };
}

// ---------------------------------------------------------------------------
// Pages

async function fetchPage(origin, pagePath, headers) {
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(origin + pagePath, {
        redirect: 'manual',
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/xml', ...headers },
        signal: AbortSignal.timeout(60000),
      });
      const body = await res.text();
      last = { status: res.status, body, location: res.headers.get('location') };
      if (res.status < 500) return last;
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

// ---------------------------------------------------------------------------
// A saved base

const fileFor = index => `page-${String(index).padStart(4, '0')}.html`;

async function loadSaved(folder) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
  } catch {
    return fail(`no saved base in ${folder} (manifest.json is missing or unreadable)`);
  }
  return {
    origin: manifest.origin,
    sitemap: manifest.sitemap,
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
    case 'sitemap-entry':
    case 'sitemap-entry-added':
    case 'sitemap-entry-removed':
      return `${item.kind} ${item.entry}`;
    case 'copy-link':
      return `copy-link button (${short(item.run, 60)})`;
    case 'stat':
      return `${item.label} ${item.base} → ${item.candidate}${'allowedDrop' in item ? ` (may drop by at most ${item.allowedDrop})` : ''}`;
    case 'meta-changed':
      return `${item.key}: "${short(item.base, 70)}" → "${short(item.candidate, 70)}"`;
    case 'build-hash':
      return `build hash in ${item.key}`;
    case 'withheld-still-present':
      return `WITHHELD CONTENT STILL PRESENT ${item.id} (${item.where})`;
    case 'page-appeared':
      return `page appeared (base answered ${item.baseStatus})`;
    case 'page-missing':
      return `page missing (candidate answered ${item.candidateStatus})`;
    case 'status-changed':
      return `status ${item.baseStatus} → ${item.candidateStatus}`;
    case 'redirect-changed':
      return `redirect ${item.base} → ${item.candidate}`;
    default: {
      const detail = item.id ?? item.run ?? item.url ?? item.link ?? item.block ?? '';
      return detail === '' ? item.kind : `${item.kind} ${item.run !== undefined ? `"${short(detail)}"` : short(detail)}`;
    }
  }
}

function printBin(title, results, bin) {
  const pages = results.filter(result => result[bin].length > 0);
  const total = pages.reduce((sum, result) => sum + result[bin].length, 0);
  console.log(`\n${title}: ${total}`);
  for (const result of pages) {
    const counts = new Map();
    for (const item of result[bin]) {
      const line = describe(item);
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    console.log(`  ${result.path}`);
    for (const [line, count] of counts) console.log(`    ${line}${count > 1 ? `  ×${count}` : ''}`);
  }
}

function printKinds(title, results, bin) {
  const counts = new Map();
  for (const result of results) for (const item of result[bin]) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const pages = results.filter(result => result[bin].length > 0).length;
  const list = [...counts].sort().map(([kind, count]) => `${kind} ×${count}`).join(', ');
  console.log(`\n${title}: ${total}${total ? ` on ${pages} pages (${list})` : ''}`);
}

// ---------------------------------------------------------------------------
// Main

const args = readArgs(process.argv.slice(2));
const candidateOrigin = originOf(args.candidate, '--candidate');
const saved = args.baseSaved ? await loadSaved(args.baseSaved) : null;
const baseOrigin = saved ? originOf(saved.origin, 'the saved base address') : originOf(args.base, '--base');

const candidateHeaders = {};
if (args.candidateHeaderEnv) {
  const value = process.env[args.candidateHeaderEnv] ?? '';
  const colon = value.indexOf(':');
  if (colon < 1) fail(`the variable ${args.candidateHeaderEnv} must hold a header as "name: value"`);
  candidateHeaders[value.slice(0, colon).trim()] = value.slice(colon + 1).trim();
}

const { host, rows, truth } = await readTruth();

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

async function load(paths) {
  await inBatches(paths, args.concurrency, async pagePath => {
    const [base, candidate] = await Promise.all([
      pagePath === '/' ? baseHome : getBase(pagePath),
      pagePath === '/' ? candidateHome : getCandidate(pagePath),
    ]);
    raw.set(pagePath, { base, candidate });
  });
}

const first = queue.slice(0, args.maxPages);
capped ||= queue.length > first.length;
await load(first);

let linked = 0;
if (!only) {
  const seen = new Set(queue);
  const more = [];
  for (const [pagePath, pair] of raw) {
    for (const side of [toSide(pair.base, baseOrigin, pagePath, origins), toSide(pair.candidate, candidateOrigin, pagePath, origins)]) {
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

// Keep the base for later, before anything is judged.
if (args.saveBase) {
  await mkdir(args.saveBase, { recursive: true });
  const pages = {};
  let index = 0;
  for (const [pagePath, pair] of raw) {
    const entry = { status: pair.base?.status ?? null, location: pair.base?.location ?? null, file: null };
    if (pair.base?.body) {
      entry.file = fileFor(index++);
      await writeFile(path.join(args.saveBase, entry.file), pair.base.body);
    }
    pages[pagePath] = entry;
  }
  await writeFile(path.join(args.saveBase, 'manifest.json'), JSON.stringify({ origin: baseOrigin, savedAt: new Date().toISOString(), sitemap: savedSitemap ?? [], pages }, null, 2));
}

const results = [];
const unreachable = [];
for (const pagePath of [...raw.keys()].sort()) {
  const pair = raw.get(pagePath);
  for (const [name, answer] of [['base', pair.base], ['candidate', pair.candidate]]) {
    if (answer && (answer.status === 0 || answer.status >= 500)) unreachable.push(`${name} ${pagePath} (${answer.status === 0 ? answer.error : answer.status})`);
  }
  results.push(
    classifyPage({
      path: pagePath,
      base: toSide(pair.base, baseOrigin, pagePath, origins),
      candidate: toSide(pair.candidate, candidateOrigin, pagePath, origins),
      truth,
      expect: EXPECT,
    }),
  );
}
if (sitemapResult) results.push(sitemapResult);

// Report
const totals = tally(results);
console.log('site comparison');
console.log(`  base       ${saved ? `saved copy of ${baseOrigin} (${args.baseSaved})` : baseOrigin}`);
console.log(`  candidate  ${candidateOrigin}`);
console.log(`  database   ${host}, read with the public key: ${rows.leaders} leaders, ${rows.segments} clips, ${rows.quotes} quotes`);
console.log(`  withheld   ${truth.withheld.length} clips the public key can read, ${truth.hiddenQuotes.length} quotes hidden with them`);
if (truth.overlaps.length) console.log(`  note       words of ${truth.overlaps.length} withheld items are also said in a public clip, so they are not searched for: ${truth.overlaps.join(', ')}`);
console.log(`  pages      ${raw.size} compared (${raw.size - linked} from the sitemaps and fixed paths, ${linked} more that those pages link to)${only ? ', sitemap skipped' : ''}`);
if (capped) console.log(`  WARNING    stopped at --max-pages ${args.maxPages}; some pages were not compared`);
if (args.saveBase) console.log(`  saved      base pages kept in ${args.saveBase}`);
for (const line of unreachable) console.log(`  WARNING    no usable answer: ${line}`);

printBin('expected changes', results, 'expected');
if (args.verbose) {
  printBin('knock-on effects of those changes', results, 'follows');
  printBin('noise', results, 'noise');
} else {
  printKinds('knock-on effects of those changes', results, 'follows');
  printKinds('noise', results, 'noise');
}
printBin('unexpected', results, 'unexpected');

console.log(`\nwithheld items still present in the candidate: ${totals.stillPresent}`);
const blocking = totals.unexpected + (capped ? 1 : 0) + unreachable.length;
if (blocking !== totals.unexpected) console.log('pages that were skipped or gave no usable answer count as unexpected');
console.log(`${blocking} unexpected differences`);
process.exit(blocking === 0 ? 0 : 1);
