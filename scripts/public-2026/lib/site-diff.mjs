// Compares two renderings of a public page by what a visitor or crawler can notice.
// Pure functions: no network, files, environment, clock or randomness.

const NAMED_ENTITIES = new Map(
  Object.entries({
    amp: 0x26, lt: 0x3c, gt: 0x3e, quot: 0x22, apos: 0x27, nbsp: 0xa0, shy: 0xad,
    copy: 0xa9, reg: 0xae, trade: 0x2122, deg: 0xb0, plusmn: 0xb1, micro: 0xb5, para: 0xb6, sect: 0xa7, middot: 0xb7,
    bull: 0x2022, hellip: 0x2026, ndash: 0x2013, mdash: 0x2014,
    lsquo: 0x2018, rsquo: 0x2019, sbquo: 0x201a, ldquo: 0x201c, rdquo: 0x201d, bdquo: 0x201e,
    laquo: 0xab, raquo: 0xbb, lsaquo: 0x2039, rsaquo: 0x203a,
    times: 0xd7, divide: 0xf7, cent: 0xa2, pound: 0xa3, yen: 0xa5, euro: 0x20ac,
    ensp: 0x2002, emsp: 0x2003, thinsp: 0x2009, zwnj: 0x200c, zwj: 0x200d,
    larr: 0x2190, uarr: 0x2191, rarr: 0x2192, darr: 0x2193, harr: 0x2194, check: 0x2713,
    frac14: 0xbc, frac12: 0xbd, frac34: 0xbe, iexcl: 0xa1, iquest: 0xbf,
    Aacute: 0xc1, Eacute: 0xc9, Iacute: 0xcd, Oacute: 0xd3, Uacute: 0xda, Ntilde: 0xd1, Ccedil: 0xc7,
    Auml: 0xc4, Ouml: 0xd6, Uuml: 0xdc,
    aacute: 0xe1, eacute: 0xe9, iacute: 0xed, oacute: 0xf3, uacute: 0xfa, agrave: 0xe0, egrave: 0xe8,
    ntilde: 0xf1, ccedil: 0xe7, auml: 0xe4, euml: 0xeb, ouml: 0xf6, uuml: 0xfc, szlig: 0xdf,
  }).map(([name, code]) => [name, String.fromCodePoint(code)]),
);

// Elements whose content is not markup. Only script, title and textarea content is read.
const RAW_TEXT = new Set(['script', 'style', 'noscript', 'textarea', 'title']);
const RAW_TEXT_CLOSERS = new Map([...RAW_TEXT].map((name) => [name, new RegExp(`</${name}(?=[\\s/>])`, 'gi')]));
const END_TAG = /<\/([A-Za-z][^\s/>]*)[^>]*>?/y;

// Head tags read from the name or property attribute of a <meta>. The first one with a usable value wins.
const META_FIELDS = new Map([
  ['description', 'description'],
  ['og:title', 'ogTitle'],
  ['og:description', 'ogDescription'],
  ['og:image', 'ogImage'],
  ['robots', 'robots'],
  ['og:url', 'ogUrl'],
  ['og:type', 'ogType'],
  ['og:site_name', 'ogSiteName'],
  ['twitter:card', 'twitterCard'],
  ['twitter:title', 'twitterTitle'],
  ['twitter:description', 'twitterDescription'],
  ['twitter:image', 'twitterImage'],
]);
// Fields whose content is an address. It is reduced like a link, so one page served from two origins agrees.
const META_ADDRESS_FIELDS = new Set(['ogImage', 'ogUrl', 'twitterImage']);
const META_ORDER = [
  'title', 'description', 'canonical', 'ogTitle', 'ogDescription', 'ogImage', 'robots',
  'ogUrl', 'ogType', 'ogSiteName', 'twitterCard', 'twitterTitle', 'twitterDescription', 'twitterImage',
];

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/gi;
const FLIGHT_PUSH = /self\.__next_f\.push\(\s*\[\s*1\s*,\s*"/g;

// Attributes that carry words a visitor can get but that never show up as a text node.
const ATTRIBUTE_TEXT = ['alt', 'aria-label', 'title'];

// Mux playback IDs: 20 or more letters and digits. The optional backslashes and quotes let the
// patterns match JSON that sits inside an escaped script string.
const VIDEO_ID_PATTERNS = [
  /(?:stream|image)\.mux\.com(?:\\?\/|%2[Ff])([A-Za-z0-9]{20,})/g,
  /playback-id\s*=\s*(?:\\*["'])?([A-Za-z0-9]{20,})/gi,
  /(?<![A-Za-z0-9_])(?:playbackId|playback_id|mux_playback_id|mux_master_playback_id)(?:\\*["'])?\s*:\s*(?:\\*["'])?([A-Za-z0-9]{20,})/g,
];
// Beyond the brief: the live home page passes a "playbackIds":[...] array to a client component.
const VIDEO_ID_LIST = /(?<![A-Za-z0-9_])playbackIds(?:\\*["'])?\s*:\s*\[([^\]]*)\]/g;

// ---------------------------------------------------------------------------
// Text helpers

function codePointToString(code) {
  const invalid = !Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
  return String.fromCodePoint(invalid ? 0xfffd : code);
}

function decodeEntities(value) {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));/g, (match, dec, hex, name) => {
    if (dec !== undefined) return codePointToString(parseInt(dec, 10));
    if (hex !== undefined) return codePointToString(parseInt(hex, 16));
    return NAMED_ENTITIES.get(name) ?? match;
  });
}

const collapse = (value) => value.replace(/\s+/g, ' ').trim();

const JSON_ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };

// Decodes the escapes of a JSON string body. Lenient: an unknown escape yields the character itself.
function unescapeJsonString(value) {
  if (!value.includes('\\')) return value;
  return value.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (match, hex, char) =>
    hex !== undefined ? String.fromCharCode(parseInt(hex, 16)) : (JSON_ESCAPES[char] ?? char));
}

// ---------------------------------------------------------------------------
// URLs

// Returns the address as it should be compared, or null when it is empty or build noise.
function normalizeUrl(raw, context, depth = 0) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  let url;
  try {
    url = new URL(value, context.base);
  } catch {
    return value;
  }
  if (url.pathname === '/_next/image' && depth < 2) {
    const inner = url.searchParams.get('url');
    if (inner) return normalizeUrl(inner, { ...context, base: url.href }, depth + 1);
  }
  if (url.pathname.startsWith('/_next/static/')) return null;
  if (url.search.includes('dpl')) {
    // Filter the raw query so the other parameters keep their exact encoding.
    const kept = url.search.slice(1).split('&').filter((part) => part !== 'dpl' && !part.startsWith('dpl='));
    url.search = kept.join('&');
  }
  return context.origins.has(url.origin) ? url.pathname + url.search + url.hash : url.href;
}

// Candidate URLs of a srcset value, following the HTML parsing rules (a data: URI may contain commas).
function parseSrcset(value) {
  const urls = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && (/\s/.test(value[i]) || value[i] === ',')) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !/\s/.test(value[i])) i++;
    let url = value.slice(start, i);
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      let inParens = false;
      while (i < n) {
        const c = value[i++];
        if (c === '(') inParens = true;
        else if (c === ')') inParens = false;
        else if (c === ',' && !inParens) break;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

// ---------------------------------------------------------------------------
// Tokenizer

const isSpace = (c) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';

function readStartTag(html, start) {
  const n = html.length;
  let j = start + 1;
  while (j < n && !isSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
  const name = html.slice(start + 1, j).toLowerCase();
  const attrs = new Map();
  let selfClosing = false;
  while (j < n) {
    const c = html[j];
    if (isSpace(c)) {
      j++;
    } else if (c === '>') {
      j++;
      break;
    } else if (c === '/') {
      j++;
      if (html[j] === '>') {
        selfClosing = true;
        j++;
        break;
      }
    } else {
      const nameStart = j++;
      while (j < n && !isSpace(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
      const attrName = html.slice(nameStart, j).toLowerCase();
      while (j < n && isSpace(html[j])) j++;
      let value = '';
      if (html[j] === '=') {
        j++;
        while (j < n && isSpace(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, j + 1);
          value = html.slice(j + 1, close === -1 ? n : close);
          j = close === -1 ? n : close + 1;
        } else {
          const valueStart = j;
          while (j < n && !isSpace(html[j]) && html[j] !== '>') j++;
          value = html.slice(valueStart, j);
        }
      }
      if (!attrs.has(attrName)) attrs.set(attrName, decodeEntities(value));
    }
  }
  return { name, attrs, selfClosing, end: j };
}

// Yields { t: 'text' | 'comment' | 'start' | 'end' } tokens. Start tokens of raw text elements carry `raw`.
function* tokenize(html) {
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      yield { t: 'text', value: html.slice(i) };
      return;
    }
    if (lt > i) yield { t: 'text', value: html.slice(i, lt) };
    i = lt;
    const next = html[i + 1] ?? '';
    if (next === '!' || next === '?') {
      // Comments, doctype, CDATA and processing instructions. An unterminated one runs to the end.
      // Searching from i + 2 also accepts the empty comments <!--> and <!--->.
      const [closer, from] = html.startsWith('<!--', i) ? ['-->', i + 2] : ['>', i];
      const found = html.indexOf(closer, from);
      i = found === -1 ? n : found + closer.length;
      yield { t: 'comment' };
    } else if (next === '/') {
      END_TAG.lastIndex = i;
      const match = END_TAG.exec(html);
      if (match) {
        i += match[0].length;
        yield { t: 'end', name: match[1].toLowerCase() };
      } else {
        const end = html.indexOf('>', i);
        i = end === -1 ? n : end + 1;
        yield { t: 'comment' };
      }
    } else if (/[A-Za-z]/.test(next)) {
      const tag = readStartTag(html, i);
      i = tag.end;
      const token = { t: 'start', name: tag.name, attrs: tag.attrs, selfClosing: tag.selfClosing };
      if (RAW_TEXT.has(tag.name)) {
        token.raw = '';
        // A self-closed raw text element (only seen in SVG) has no content.
        if (!tag.selfClosing) {
          const closer = RAW_TEXT_CLOSERS.get(tag.name);
          closer.lastIndex = i;
          const found = closer.exec(html);
          const stop = found ? found.index : n;
          token.raw = html.slice(i, stop);
          i = stop;
        }
      }
      yield token;
    } else {
      yield { t: 'text', value: '<' };
      i++;
    }
  }
}

// ---------------------------------------------------------------------------
// Page facts

function readFlightChunks(script) {
  const chunks = [];
  let resume = 0;
  for (const match of script.matchAll(FLIGHT_PUSH)) {
    if (match.index < resume) continue;
    const start = match.index + match[0].length;
    let end = start;
    while (end < script.length && script[end] !== '"') end += script[end] === '\\' ? 2 : 1;
    chunks.push(unescapeJsonString(script.slice(start, Math.min(end, script.length))));
    resume = end + 1;
  }
  return chunks;
}

function findVideoIds(value) {
  const ids = [];
  for (const pattern of VIDEO_ID_PATTERNS) {
    for (const match of value.matchAll(pattern)) ids.push(match[1]);
  }
  for (const match of value.matchAll(VIDEO_ID_LIST)) ids.push(...(match[1].match(/[A-Za-z0-9]{20,}/g) ?? []));
  return ids;
}

// Strings that are addresses on this site lose their origin, like links do.
function canonicalJson(value, origins) {
  if (Array.isArray(value)) return value.map((item) => canonicalJson(item, origins));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key], origins)]));
  }
  if (typeof value === 'string' && /^https?:\/\/\S+$/i.test(value)) {
    try {
      const url = new URL(value);
      if (origins.has(url.origin)) return url.pathname + url.search + url.hash;
    } catch {
      // Not an address after all.
    }
  }
  return value;
}

function jsonLdBlock(raw, origins) {
  const body = raw.trim();
  if (!body) return null;
  try {
    return JSON.stringify(canonicalJson(JSON.parse(body), origins));
  } catch {
    return `[unparseable] ${collapse(body)}`;
  }
}

// The facts of one rendered page. They leave out build noise, so two renderings of the same page agree.
//   meta         the head tags and the canonical link (META_ORDER); null for a tag that is missing.
//   text         one entry per text node in document order, plus an "[alt] ...", "[aria-label] ..." or
//                "[title] ..." entry for each of those attributes. It has no link or image markers.
//   flow         every entry of text, in the same order, plus a "[link] <href>" entry where an anchor with a
//                usable address starts and an "[img] <src>" entry for each <img> that has one ("[img] <src> in
//                <href>" inside a link). It is not sorted or de-duplicated, so it shows a link or photo that
//                moved to another card or that is shown twice, which the lists below cannot.
//   links, images, videoIds, jsonLd   unique and sorted: they say what is on the page, not where.
//   payloadText  the decoded Next.js flight payload. It is searched, never diffed.
//
// options.siteOrigins: further origins to treat as this site, so one page served from two
// addresses gives the same facts. Throws TypeError for an unusable pageUrl or origin.
export function extractPage(html, pageUrl, options = {}) {
  const source = String(html ?? '');
  const page = new URL(pageUrl);
  const origins = new Set([page.origin]);
  for (const origin of [options?.siteOrigins ?? []].flat()) {
    try {
      origins.add(new URL(origin).origin);
    } catch {
      throw new TypeError(`extractPage: siteOrigins entry is not an origin: ${origin}`);
    }
  }
  const context = { base: page.href, origins };

  const meta = Object.fromEntries(META_ORDER.map((key) => [key, null]));
  const text = [];
  const flow = [];
  const links = new Set();
  const images = new Set();
  const jsonLd = [];
  const flightChunks = [];
  // Returns the address it added, or null when the address is empty or build noise.
  const addUrl = (set, raw) => {
    const url = normalizeUrl(raw, context);
    if (url) set.add(url);
    return url;
  };
  // The flow holds everything the text holds, so every text entry goes into both. Markers go into the flow only.
  const addText = (entry) => {
    text.push(entry);
    flow.push(entry);
  };

  // Adjacent text separated only by comments (React's <!-- --> markers) is one run.
  let pending = '';
  const flush = () => {
    const run = collapse(pending);
    pending = '';
    if (run) addText(run);
  };

  let inHead = false;
  let templateDepth = 0;
  let svgDepth = 0;
  // Where the open <a> points. Null when none is open or it has no usable address.
  let anchorHref = null;

  for (const token of tokenize(source)) {
    if (token.t === 'comment') continue;
    if (token.t === 'text') {
      if (!inHead && templateDepth === 0) pending += decodeEntities(token.value);
      continue;
    }
    flush();
    if (token.t === 'end') {
      if (token.name === 'template') templateDepth = Math.max(0, templateDepth - 1);
      else if (token.name === 'head') inHead = false;
      else if (token.name === 'svg') svgDepth = Math.max(0, svgDepth - 1);
      // A </a> inside a template belongs to the template, so it leaves an open anchor alone.
      else if (token.name === 'a' && templateDepth === 0) anchorHref = null;
      continue;
    }

    const { name, attrs } = token;
    if (name === 'template') {
      if (!token.selfClosing) templateDepth++;
      continue;
    }
    if (templateDepth > 0) continue;
    if (name === 'head') inHead = !token.selfClosing;
    if (name === 'body') inHead = false;
    if (name === 'svg' && !token.selfClosing) svgDepth++;

    if (name === 'script') {
      const type = (attrs.get('type') ?? '').trim().toLowerCase();
      if (type.startsWith('application/ld+json')) {
        const block = jsonLdBlock(token.raw, origins);
        if (block) jsonLd.push(block);
      } else if (token.raw.includes('__next_f')) {
        flightChunks.push(...readFlightChunks(token.raw));
      }
      continue;
    }
    if (name === 'title') {
      if (svgDepth === 0 && meta.title === null) meta.title = collapse(decodeEntities(token.raw)) || null;
      continue;
    }
    if (name === 'meta') {
      for (const attr of ['name', 'property']) {
        const field = META_FIELDS.get((attrs.get(attr) ?? '').trim().toLowerCase());
        if (field && meta[field] === null) {
          const content = collapse(attrs.get('content') ?? '');
          meta[field] = META_ADDRESS_FIELDS.has(field) ? normalizeUrl(content, context) : content || null;
        }
      }
      continue;
    }
    if (name === 'link') {
      const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
      if (rel.includes('canonical') && meta.canonical === null) meta.canonical = normalizeUrl(attrs.get('href'), context);
      continue;
    }
    if (inHead) continue;

    // Addresses come before the attribute text so that a link or image marker stands first in its tag.
    // Anchors do not nest: a new <a> replaces the open one, even when it has no usable address.
    if (name === 'a') {
      anchorHref = attrs.has('href') ? addUrl(links, attrs.get('href')) : null;
      if (anchorHref) flow.push(`[link] ${anchorHref}`);
    }
    if (name === 'img' || name === 'source') {
      const src = addUrl(images, attrs.get('src'));
      const candidates = parseSrcset(attrs.get('srcset') ?? '').map((candidate) => addUrl(images, candidate));
      // An <img> is named by its src, or by the first srcset candidate when it has no usable src.
      // A <source>, a poster and a CSS url() stay in images only.
      const address = src ?? candidates[0];
      if (name === 'img' && address) flow.push(anchorHref ? `[img] ${address} in ${anchorHref}` : `[img] ${address}`);
    }
    if (attrs.has('poster')) addUrl(images, attrs.get('poster'));
    for (const match of (attrs.get('style') ?? '').matchAll(CSS_URL)) addUrl(images, match[1] ?? match[2] ?? match[3]);

    // alt, aria-label and title are content that never shows up as a text node.
    for (const attr of ATTRIBUTE_TEXT) {
      const value = collapse(attrs.get(attr) ?? '');
      if (value) addText(`[${attr}] ${value}`);
    }

    if (name === 'textarea') {
      const run = collapse(decodeEntities(token.raw));
      if (run) addText(run);
    }
  }
  flush();

  const payloadText = flightChunks.join('');
  const videoIds = new Set([...findVideoIds(source), ...findVideoIds(payloadText)]);
  return {
    meta,
    text,
    flow,
    links: [...links].sort(),
    images: [...images].sort(),
    videoIds: [...videoIds].sort(),
    jsonLd: jsonLd.sort(),
    payloadText,
  };
}

// ---------------------------------------------------------------------------
// Sitemap

// Path plus query of every <loc>, unique and sorted.
export function parseSitemap(xml) {
  const paths = new Set();
  for (const match of String(xml ?? '').matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(match[1]);
    const loc = decodeEntities(cdata ? cdata[1] : match[1]).trim();
    if (!loc) continue;
    try {
      const url = new URL(loc, 'https://sitemap.invalid');
      paths.add(url.pathname + url.search);
    } catch {
      // Not an address; skip it.
    }
  }
  return [...paths].sort();
}

// ---------------------------------------------------------------------------
// Diff

// Last row of the LCS length table for a[aLo..aHi) against b[bLo..bHi), or of the reversed sequences.
function lcsLastRow(a, aLo, aHi, b, bLo, bHi, reverse) {
  const width = bHi - bLo;
  let previous = new Uint32Array(width + 1);
  let current = new Uint32Array(width + 1);
  for (let step = 0; step < aHi - aLo; step++) {
    const x = reverse ? a[aHi - 1 - step] : a[aLo + step];
    for (let j = 1; j <= width; j++) {
      const y = reverse ? b[bHi - j] : b[bLo + j - 1];
      current[j] = x === y ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1]);
    }
    [previous, current] = [current, previous];
  }
  return previous;
}

// Longest common subsequence in linear space (Hirschberg). Pushes matched index pairs, in order, as a0, b0, a1, b1, ...
function lcsPairs(a, aLo, aHi, b, bLo, bHi, pairs) {
  if (aLo >= aHi || bLo >= bHi) return;
  if (aHi - aLo === 1) {
    for (let j = bLo; j < bHi; j++) {
      if (b[j] === a[aLo]) {
        pairs.push(aLo, j);
        return;
      }
    }
    return;
  }
  const mid = (aLo + aHi) >>> 1;
  const left = lcsLastRow(a, aLo, mid, b, bLo, bHi, false);
  const right = lcsLastRow(a, mid, aHi, b, bLo, bHi, true);
  const width = bHi - bLo;
  let split = 0;
  let best = -1;
  for (let k = 0; k <= width; k++) {
    const total = left[k] + right[width - k];
    if (total > best) {
      best = total;
      split = k;
    }
  }
  lcsPairs(a, aLo, mid, b, bLo, bLo + split, pairs);
  lcsPairs(a, mid, aHi, b, bLo + split, bHi, pairs);
}

function diffRuns(base, candidate) {
  let start = 0;
  while (start < base.length && start < candidate.length && base[start] === candidate[start]) start++;
  let baseEnd = base.length;
  let candidateEnd = candidate.length;
  while (baseEnd > start && candidateEnd > start && base[baseEnd - 1] === candidate[candidateEnd - 1]) {
    baseEnd--;
    candidateEnd--;
  }
  const ids = new Map();
  const intern = (run) => {
    if (!ids.has(run)) ids.set(run, ids.size);
    return ids.get(run);
  };
  const a = base.slice(start, baseEnd).map(intern);
  const b = candidate.slice(start, candidateEnd).map(intern);
  const pairs = [];
  lcsPairs(a, 0, a.length, b, 0, b.length, pairs);
  const keptA = new Uint8Array(a.length);
  const keptB = new Uint8Array(b.length);
  for (let p = 0; p < pairs.length; p += 2) {
    keptA[pairs[p]] = 1;
    keptB[pairs[p + 1]] = 1;
  }
  const removed = [];
  const added = [];
  for (let i = 0; i < a.length; i++) if (!keptA[i]) removed.push(base[start + i]);
  for (let j = 0; j < b.length; j++) if (!keptB[j]) added.push(candidate[start + j]);
  return { removed, added };
}

// Items of `from` that `other` does not have, counting repeats.
function multisetMinus(from, other) {
  const counts = new Map();
  for (const item of other) counts.set(item, (counts.get(item) ?? 0) + 1);
  const result = [];
  for (const item of from) {
    const count = counts.get(item) ?? 0;
    if (count > 0) counts.set(item, count - 1);
    else result.push(item);
  }
  return result.sort();
}

// The payload is never compared. Text is diffed in order; the other lists are compared as multisets.
// The flow is left to the caller: it adds where each link and image sits, which none of these lists show.
export function diffPages(base, candidate) {
  const keys = [...new Set([...META_ORDER, ...Object.keys(base.meta ?? {}), ...Object.keys(candidate.meta ?? {})])];
  const metaChanged = [];
  for (const key of keys) {
    const before = base.meta?.[key] ?? null;
    const after = candidate.meta?.[key] ?? null;
    if (before !== after) metaChanged.push({ key, base: before, candidate: after });
  }
  const text = diffRuns(base.text ?? [], candidate.text ?? []);
  const sets = (field) => [
    multisetMinus(base[field] ?? [], candidate[field] ?? []),
    multisetMinus(candidate[field] ?? [], base[field] ?? []),
  ];
  const [linksRemoved, linksAdded] = sets('links');
  const [imagesRemoved, imagesAdded] = sets('images');
  const [videoIdsRemoved, videoIdsAdded] = sets('videoIds');
  const [jsonLdRemoved, jsonLdAdded] = sets('jsonLd');
  return {
    metaChanged,
    textRemoved: text.removed,
    textAdded: text.added,
    linksRemoved,
    linksAdded,
    imagesRemoved,
    imagesAdded,
    videoIdsRemoved,
    videoIdsAdded,
    jsonLdRemoved,
    jsonLdAdded,
  };
}

export function isEmptyDiff(diff) {
  return Object.values(diff).every((list) => list.length === 0);
}

// ---------------------------------------------------------------------------
// Needles

// Matching ignores case, whitespace and entity encoding. It is meant to err towards "still there".
const squash = (value) => value.toLowerCase().replace(/\s+/g, '');

// needle: { id, text?, videoId? }. A videoId is also looked for as plain text in the visible text and payload.
export function findNeedles(facts, needles) {
  const runs = facts.text ?? [];
  const visible = squash(runs.join(' '));
  const payload = String(facts.payloadText ?? '');
  const videoIds = new Set(facts.videoIds ?? []);
  // The payload is JSON-like, so a quote or newline in a needle appears escaped there.
  let payloadHaystacks = null;
  const inPayloadText = (probe) => {
    payloadHaystacks ??= [payload, unescapeJsonString(payload)].map((variant) => squash(decodeEntities(variant)));
    return payloadHaystacks.some((haystack) => haystack.includes(probe));
  };

  return [...(needles ?? [])].map((needle) => {
    let inVisibleText = false;
    let inPayload = false;
    let inVideoIds = false;

    const normalised = collapse(decodeEntities(String(needle.text ?? '')));
    // A long needle is matched on its first 80 characters.
    const probe = squash(normalised.slice(0, 80));
    if (probe) {
      inVisibleText = visible.includes(probe);
      inPayload = inPayloadText(probe);
    }

    const videoId = String(needle.videoId ?? '').trim();
    if (videoId) {
      inVideoIds = videoIds.has(videoId);
      inVisibleText ||= runs.some((run) => run.includes(videoId));
      inPayload ||= payload.includes(videoId);
    }
    return { id: needle.id, inVisibleText, inPayload, inVideoIds };
  });
}
