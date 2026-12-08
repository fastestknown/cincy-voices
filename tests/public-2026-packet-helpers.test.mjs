// Tests for the helpers a local review packet is built from: the env file reader, the preview
// link signer, the finder and downloader of private files, the caption reader, and the check on
// the proposals file. Made-up ids, keys and text only.
//
// The signing keys are made fresh on each run and are never written anywhere. Every file these
// tests write goes into a temp folder that is removed afterwards. The network is a fake, and the
// real one is never used.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnvText, readEnvFile } from '../scripts/public-2026/lib/env-file.mjs';
import {
  PREVIEW_TTL_SECONDS,
  decodeSigningKey,
  previewLinks,
  signPlaybackToken,
} from '../scripts/public-2026/lib/preview-links.mjs';
import {
  CAPTION_BUCKET,
  CAPTION_MAX_BYTES,
  HEADSHOT_BUCKET,
  PRIVATE_BUCKETS,
  captionObject,
  fetchPrivateObject,
  headshotObject,
  srtToText,
} from '../scripts/public-2026/lib/private-assets.mjs';
import {
  PROPOSALS_SCHEMA_VERSION,
  proposalsSha256,
  validateProposals,
} from '../scripts/public-2026/lib/proposals.mjs';

// ===========================================================================
// Shared helpers

// Everything an error says in text, so a test can check that a secret is not in it.
const everythingSaid = error => `${error.message}\n${JSON.stringify(error)}`;

// The call must throw an Error with this code. `inspect` may look at the error further, and
// `label` says which case this is when a test goes through a list of them.
function assertThrowsCode(call, code, inspect = () => {}, label = '') {
  assert.throws(call, error => {
    assert.ok(error instanceof Error, `${label}: a refusal is an Error`);
    assert.equal(error.code, code, `${label}: ${error.message}`);
    inspect(error);
    return true;
  });
}

async function assertRejectsCode(call, code, inspect = () => {}) {
  await assert.rejects(call, error => {
    assert.ok(error instanceof Error, 'a refusal is an Error');
    assert.equal(error.code, code, error.message);
    inspect(error);
    return true;
  });
}

// A temp folder that is removed when the test ends.
function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-packet-helpers-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeEnv(t, text) {
  const file = path.join(makeTmp(t), 'sample.env');
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

// ===========================================================================
// The env file: parseEnvText

test('parseEnvText returns a Map of name to value', () => {
  const values = parseEnvText('ONE=1\nTWO=two\n');
  assert.ok(values instanceof Map);
  assert.deepEqual([...values], [['ONE', '1'], ['TWO', 'two']]);
  assert.deepEqual([...parseEnvText('')], []);
});

test('blank lines and lines that start with # are skipped', () => {
  const values = parseEnvText(['# a comment', '', '   ', '   # an indented comment', 'ONE=1', '#TWO=2', ''].join('\n'));
  assert.deepEqual([...values], [['ONE', '1']]);
});

test('a line may start with export', () => {
  const values = parseEnvText(['export ONE=1', 'export   TWO=2', 'export_dir=three', 'export=four'].join('\n'));
  assert.deepEqual(Object.fromEntries(values), { ONE: '1', TWO: '2', export_dir: 'three', export: 'four' });
});

test('a name is letters, digits and underscores, and does not start with a digit', () => {
  const values = parseEnvText(['_UNDER=1', 'Mixed_Case_9=2', 'a=3'].join('\n'));
  assert.deepEqual(Object.fromEntries(values), { _UNDER: '1', Mixed_Case_9: '2', a: '3' });
  for (const bad of ['1A=x', 'A-B=x', 'A.B=x', 'A B=x', 'A =x', '=x']) {
    assertThrowsCode(() => parseEnvText(bad), 'CV_ENV_FILE');
  }
});

test('an unquoted value is trimmed, and a trailing note is dropped', () => {
  const values = parseEnvText([
    'TRIMMED=   spaced out   ',
    'NOTE=keep this # drop this',
    'NOTE_TAB=keep this\t# drop this',
    'HASH_INSIDE=abc#def',
    'HASH_FIRST=#abc',
    'ONLY_A_NOTE= # nothing here',
    'EMPTY=',
    'EQUALS=a=b=c',
  ].join('\n'));
  assert.deepEqual(Object.fromEntries(values), {
    TRIMMED: 'spaced out',
    NOTE: 'keep this',
    NOTE_TAB: 'keep this',
    HASH_INSIDE: 'abc#def',
    HASH_FIRST: '#abc',
    ONLY_A_NOTE: '',
    EMPTY: '',
    EQUALS: 'a=b=c',
  });
});

test('a single-quoted value is taken literally', () => {
  const line = String.raw`SINGLE='literal \n, # and "quotes" and \\'`;
  assert.equal(parseEnvText(line).get('SINGLE'), String.raw`literal \n, # and "quotes" and \\`);
  assert.equal(parseEnvText("SPACED='  keeps its spaces  '").get('SPACED'), '  keeps its spaces  ');
  assert.equal(parseEnvText("EMPTY=''").get('EMPTY'), '');
});

test('a double-quoted value turns \\n into a line break and unescapes \\" and \\\\', () => {
  const line = String.raw`DOUBLE="one\ntwo \"three\" four\\five # not a note"`;
  assert.equal(parseEnvText(line).get('DOUBLE'), 'one\ntwo "three" four\\five # not a note');
  assert.equal(parseEnvText('SPACED="  keeps its spaces  "').get('SPACED'), '  keeps its spaces  ');
});

test('double-quoted escapes are read in one pass, and any other backslash stays', () => {
  // An escaped backslash followed by n is a backslash and an n, not a line break.
  assert.equal(parseEnvText(String.raw`X="a\\nb"`).get('X'), 'a\\nb');
  assert.equal(parseEnvText(String.raw`X="tab\there \$HOME \'"`).get('X'), String.raw`tab\there \$HOME \'`);
});

test('a note after a closing quote is allowed and is not part of the value', () => {
  const values = parseEnvText([
    "AFTER_SINGLE='kept' # a note",
    'AFTER_DOUBLE="kept"   # a note',
    'AFTER_SPACES="kept"    ',
    'SPACE_BEFORE=  "kept"',
  ].join('\n'));
  assert.deepEqual(Object.fromEntries(values), {
    AFTER_SINGLE: 'kept',
    AFTER_DOUBLE: 'kept',
    AFTER_SPACES: 'kept',
    SPACE_BEFORE: 'kept',
  });
});

test('a later line for the same name wins', () => {
  const values = parseEnvText('KEY=first\nOTHER=x\nKEY=second\n');
  assert.equal(values.get('KEY'), 'second');
  assert.equal(values.size, 2);
});

test('Windows line ends and a byte-order mark are handled', () => {
  const values = parseEnvText('\u{FEFF}FIRST=1\r\n\r\n# note\r\nSECOND="two"\r\nTHIRD=3 # note\r\n');
  assert.deepEqual(Object.fromEntries(values), { FIRST: '1', SECOND: 'two', THIRD: '3' });
});

const MALFORMED = [
  ['no equals sign', 'JUST-WORDS-SECRET'],
  ['a space in the name', 'BAD NAME=SECRET'],
  ['a name that starts with a digit', '1BAD=SECRET'],
  ['a dash in the name', 'BAD-NAME=SECRET'],
  ['a space before the equals sign', 'BAD =SECRET'],
  ['no name', '=SECRET'],
  ['export with no setting', 'export SECRET'],
  ['a single quote that is never closed', "UNCLOSED='SECRET"],
  ['a double quote that is never closed', 'UNCLOSED="SECRET'],
  ['a closing quote that is escaped', String.raw`ESCAPED="SECRET\"`],
  ['text after a single-quoted value', "TRAILING='SECRET' extra"],
  ['text after a double-quoted value', 'TRAILING="SECRET"extra'],
  ['a note with no space before it', "TRAILING='SECRET'# note"],
];

test('a malformed line throws CV_ENV_FILE and names its line number and nothing else', () => {
  for (const [what, line] of MALFORMED) {
    const text = ['GOOD_ONE=fine', '# a comment', line, 'GOOD_TWO=fine'].join('\n');
    assertThrowsCode(() => parseEnvText(text), 'CV_ENV_FILE', error => {
      assert.match(error.message, /line 3\b/, what);
      assert.equal(error.line, 3, what);
      assert.doesNotMatch(everythingSaid(error), /SECRET|UNCLOSED|TRAILING|BAD|ESCAPED|GOOD|JUST/, what);
    });
  }
});

test('the line number counts every line, including blank ones and Windows line ends', () => {
  assertThrowsCode(() => parseEnvText('BAD LINE'), 'CV_ENV_FILE', error => assert.equal(error.line, 1));
  assertThrowsCode(() => parseEnvText('\u{FEFF}BAD LINE'), 'CV_ENV_FILE', error => assert.equal(error.line, 1));
  assertThrowsCode(() => parseEnvText('A=1\r\n\r\nBAD LINE\r\n'), 'CV_ENV_FILE', error => assert.equal(error.line, 3));
  assertThrowsCode(() => parseEnvText('A=1\n\n\n\nBAD LINE'), 'CV_ENV_FILE', error => assert.equal(error.line, 5));
});

test('a key that spans lines is refused rather than half read', () => {
  const text = 'KEY="-----BEGIN SAMPLE-----\nbody-line\n-----END SAMPLE-----"\n';
  assertThrowsCode(() => parseEnvText(text), 'CV_ENV_FILE', error => {
    assert.equal(error.line, 1);
    assert.doesNotMatch(everythingSaid(error), /BEGIN|body-line/);
  });
});

test('parseEnvText refuses text that is not a string', () => {
  for (const bad of [undefined, null, 5, {}, Buffer.from('A=1')]) assertThrowsCode(() => parseEnvText(bad), 'CV_ENV_FILE');
});

// ===========================================================================
// The env file: readEnvFile

test('readEnvFile returns a plain object with exactly the requested names', t => {
  const file = writeEnv(t, 'ONE=first\nTWO=second\nTHREE=third\n');
  const result = readEnvFile(file, ['TWO', 'ONE']);
  assert.ok(!(result instanceof Promise), 'the read is synchronous');
  assert.deepEqual(result, { TWO: 'second', ONE: 'first' });
  assert.deepEqual(Object.keys(result), ['TWO', 'ONE']);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(readEnvFile(file, []), {});
  assert.deepEqual(readEnvFile(file, ['ONE', 'ONE']), { ONE: 'first' });
});

test('readEnvFile uses the value of a later line, and unquotes values', t => {
  const file = writeEnv(t, 'KEY=old\nQUOTED="new value" # note\nKEY=latest\n');
  assert.deepEqual(readEnvFile(file, ['KEY', 'QUOTED']), { KEY: 'latest', QUOTED: 'new value' });
});

test('a missing or empty name is reported by name, with the others, and never with a value', t => {
  const file = writeEnv(t, [
    'HAS_VALUE=sample-secret-value-123',
    'EMPTY_ONE=',
    'QUOTED_EMPTY=""',
    'OTHER=sample-other-secret-456',
  ].join('\n'));
  assertThrowsCode(() => readEnvFile(file, ['HAS_VALUE', 'EMPTY_ONE', 'QUOTED_EMPTY', 'NOT_THERE']), 'CV_ENV_MISSING', error => {
    assert.deepEqual(error.names, ['EMPTY_ONE', 'QUOTED_EMPTY', 'NOT_THERE']);
    assert.match(error.message, /EMPTY_ONE, QUOTED_EMPTY, NOT_THERE/);
    assert.doesNotMatch(everythingSaid(error), /sample-secret-value-123|sample-other-secret-456|HAS_VALUE|OTHER/);
  });
});

test('readEnvFile reports a malformed file by line number, without its contents', t => {
  const file = writeEnv(t, 'GOOD=1\nBAD LINE sample-secret-value-123\n');
  assertThrowsCode(() => readEnvFile(file, ['GOOD']), 'CV_ENV_FILE', error => {
    assert.equal(error.line, 2);
    assert.doesNotMatch(everythingSaid(error), /sample-secret-value-123|BAD LINE/);
  });
});

test('readEnvFile needs a regular file, and says nothing about its path', t => {
  const dir = makeTmp(t);
  assertThrowsCode(() => readEnvFile(dir, ['A']), 'CV_ENV_FILE', error => {
    assert.match(error.message, /regular file/);
    assert.ok(!everythingSaid(error).includes(dir));
  });
  const missing = path.join(dir, 'missing.env');
  assertThrowsCode(() => readEnvFile(missing, ['A']), 'CV_ENV_FILE', error => {
    assert.match(error.message, /ENOENT/);
    assert.ok(!everythingSaid(error).includes(missing));
  });
  for (const bad of ['', undefined, null, 5, ['x']]) assertThrowsCode(() => readEnvFile(bad, ['A']), 'CV_ENV_FILE');
});

test('readEnvFile needs a list of valid setting names', t => {
  const file = writeEnv(t, 'A=1\n');
  for (const bad of [undefined, null, 'A', {}, [''], ['A B'], [1], ['1A'], [null], ['A', 'not a name']]) {
    assertThrowsCode(() => readEnvFile(file, bad), 'CV_ENV_FILE');
  }
});

test('readEnvFile logs nothing, whether it works or fails', t => {
  const file = writeEnv(t, 'ONE=sample-secret-value-123\nEMPTY=\n');
  const written = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, method, (...args) => { written.push(args); });
  }
  t.mock.method(process.stdout, 'write', (...args) => { written.push(args); return true; });
  t.mock.method(process.stderr, 'write', (...args) => { written.push(args); return true; });
  try {
    assert.deepEqual(readEnvFile(file, ['ONE']), { ONE: 'sample-secret-value-123' });
    assert.throws(() => readEnvFile(file, ['ONE', 'EMPTY']));
    assert.throws(() => readEnvFile(`${file}.missing`, ['ONE']));
  } finally {
    t.mock.restoreAll();
  }
  assert.deepEqual(written, []);
});

// ===========================================================================
// Preview links

const { publicKey: PUBLIC_KEY, privateKey: PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY_PEM = PRIVATE_KEY.export({ type: 'pkcs8', format: 'pem' });
const KEY_PKCS1_PEM = PRIVATE_KEY.export({ type: 'pkcs1', format: 'pem' });
const KEY_AS_BASE64 = Buffer.from(KEY_PEM, 'utf8').toString('base64');
const KEY_WITH_BACKSLASH_N = KEY_PEM.replaceAll('\n', '\\n');
// Pieces of the key that must never turn up in an error.
const KEY_BODY_LINE = KEY_PEM.split('\n')[1];
const KEY_BASE64_PIECE = KEY_AS_BASE64.slice(40, 90);

const NOW = new Date('2026-12-05T15:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const PLAYBACK_ID = 'SamplePlaybackId0001';
const KEY_ID = 'SampleSigningKey0001';

const sign = (overrides = {}) => signPlaybackToken({
  playbackId: PLAYBACK_ID,
  keyId: KEY_ID,
  privateKey: PRIVATE_KEY,
  audience: 'v',
  now: NOW,
  ...overrides,
});

function readToken(token) {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'a token has three parts');
  const [header, payload, signature] = parts;
  const payloadText = Buffer.from(payload, 'base64url').toString('utf8');
  return {
    headerText: Buffer.from(header, 'base64url').toString('utf8'),
    payloadText,
    claims: JSON.parse(payloadText),
    signedBytes: Buffer.from(`${header}.${payload}`, 'utf8'),
    signatureBytes: Buffer.from(signature, 'base64url'),
  };
}

const verifies = (token, publicKey = PUBLIC_KEY) => {
  const { signedBytes, signatureBytes } = readToken(token);
  return crypto.verify('sha256', signedBytes, publicKey, signatureBytes);
};

function assertNoKeyText(error, raw) {
  const said = everythingSaid(error);
  const pieces = [KEY_BODY_LINE, KEY_BASE64_PIECE, typeof raw === 'string' && raw.length > 3 ? raw : null];
  for (const piece of pieces) {
    if (piece) assert.ok(!said.includes(piece), 'the error holds some of the key text');
  }
}

test('PREVIEW_TTL_SECONDS is 72 hours', () => {
  assert.equal(PREVIEW_TTL_SECONDS, 72 * 60 * 60);
  assert.equal(PREVIEW_TTL_SECONDS, 259200);
});

test('a token signed with a key made in the test verifies with the matching public key', () => {
  const token = sign();
  assert.equal(verifies(token), true);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal(verifies(token, other.publicKey), false, 'another key does not verify it');
  const [header, payload, signature] = token.split('.');
  const changed = Buffer.from(JSON.stringify({ ...readToken(token).claims, sub: 'SomeoneElse' }), 'utf8').toString('base64url');
  assert.equal(verifies(`${header}.${changed}.${signature}`), false, 'a changed payload does not verify');
});

test('the header kid and the payload sub, aud, exp and kid are right, in the order the portal writes them', () => {
  const token = readToken(sign());
  assert.equal(token.headerText, `{"alg":"RS256","typ":"JWT","kid":"${KEY_ID}"}`);
  assert.equal(token.payloadText, `{"sub":"${PLAYBACK_ID}","aud":"v","exp":${NOW_SECONDS + PREVIEW_TTL_SECONDS},"kid":"${KEY_ID}"}`);
  assert.deepEqual(token.claims, { sub: PLAYBACK_ID, aud: 'v', exp: NOW_SECONDS + 259200, kid: KEY_ID });
});

test('the signature is RSASSA-PKCS1-v1_5 with SHA-256, not PSS', () => {
  const token = readToken(sign());
  assert.equal(token.signatureBytes.length, 256, 'a 2048-bit key gives a 256-byte signature');
  const pss = { key: PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO };
  assert.equal(crypto.verify('sha256', token.signedBytes, pss, token.signatureBytes), false);
  const pkcs1 = { key: PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING };
  assert.equal(crypto.verify('sha256', token.signedBytes, pkcs1, token.signatureBytes), true);
});

test('a token is three base64url parts with no padding', () => {
  assert.match(sign(), /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
});

test('exp is exactly 72 hours after now, for a Date and for epoch milliseconds', () => {
  assert.equal(readToken(sign()).claims.exp - NOW_SECONDS, 72 * 60 * 60);
  assert.equal(readToken(sign({ now: NOW.getTime() })).claims.exp, NOW_SECONDS + 259200);
  // The milliseconds are dropped, not rounded up.
  assert.equal(readToken(sign({ now: 1_800_000_000_999 })).claims.exp, 1_800_000_000 + 259200);
  assert.equal(readToken(sign({ now: new Date(1_800_000_000_999) })).claims.exp, 1_800_000_000 + 259200);
});

test('ttlSeconds can shorten the life of a token, down to a minute', () => {
  assert.equal(readToken(sign({ ttlSeconds: 3600 })).claims.exp, NOW_SECONDS + 3600);
  assert.equal(readToken(sign({ ttlSeconds: 60 })).claims.exp, NOW_SECONDS + 60);
  assert.equal(readToken(sign({ ttlSeconds: PREVIEW_TTL_SECONDS })).claims.exp, NOW_SECONDS + 259200);
  assert.equal(readToken(sign({ ttlSeconds: undefined })).claims.exp, NOW_SECONDS + 259200);
});

test('a TTL over 72 hours is refused, and so is anything that is not a whole number from 60 up', () => {
  const bad = [PREVIEW_TTL_SECONDS + 1, PREVIEW_TTL_SECONDS * 2, 59, 1, 0, -60, 1.5, '3600', null, NaN, Infinity, {}, [60]];
  for (const ttlSeconds of bad) {
    assertThrowsCode(() => sign({ ttlSeconds }), 'CV_PREVIEW_REFUSED', error => assertNoKeyText(error));
    assertThrowsCode(
      () => previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY, now: NOW, ttlSeconds }),
      'CV_PREVIEW_REFUSED',
    );
  }
});

test('the same inputs give the same token', () => {
  assert.equal(sign(), sign());
  assert.notEqual(sign(), sign({ now: new Date(NOW.getTime() + 1000) }));
  assert.notEqual(sign(), sign({ audience: 't' }));
});

test('signing never reads the clock: the time is passed in and is required', t => {
  const clock = t.mock.method(Date, 'now', () => { throw new Error('the clock was read'); });
  try {
    assert.equal(sign(), sign({ now: NOW.getTime() }));
    const links = previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY, now: NOW.getTime() });
    assert.equal(links.expires_at, '2026-12-08T15:00:00.000Z');
  } finally {
    clock.mock.restore();
  }
  assertThrowsCode(() => sign({ now: undefined }), 'CV_PREVIEW_REFUSED');
  assertThrowsCode(
    () => previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY }),
    'CV_PREVIEW_REFUSED',
  );
});

test('now must be a Date or epoch milliseconds', () => {
  const bad = [undefined, null, '2026-12-05T15:00:00Z', NaN, Infinity, new Date(NaN), -1, {}, 1e300, true];
  for (const now of bad) assertThrowsCode(() => sign({ now }), 'CV_PREVIEW_REFUSED', error => assertNoKeyText(error));
});

test('the audience is v for the video and t for the thumbnail, and nothing else', () => {
  assert.equal(readToken(sign({ audience: 'v' })).claims.aud, 'v');
  assert.equal(readToken(sign({ audience: 't' })).claims.aud, 't');
  for (const audience of ['g', 's', 'V', 'T', '', 'video', undefined, null, ['v']]) {
    assertThrowsCode(() => sign({ audience }), 'CV_PREVIEW_REFUSED', error => assertNoKeyText(error));
  }
});

test('a playback id and a key id are 1 to 128 letters and digits', () => {
  const good = ['a', 'A1', 'a'.repeat(128), 'Zz09'];
  for (const value of good) {
    assert.equal(readToken(sign({ playbackId: value })).claims.sub, value);
    assert.equal(readToken(sign({ keyId: value })).claims.kid, value);
  }
  const bad = ['', 'a'.repeat(129), 'has-dash', 'has_underscore', 'has space', 'a/b', 'a.b', 'a?b', 'a#b', 'a@b', 'a:b', 'a%2Fb', 'a\nb', 'ab\n', undefined, null, 5, ['a'], {}];
  for (const value of bad) {
    assertThrowsCode(() => sign({ playbackId: value }), 'CV_PREVIEW_REFUSED', error => assertNoKeyText(error));
    assertThrowsCode(() => sign({ keyId: value }), 'CV_PREVIEW_REFUSED', error => assertNoKeyText(error));
  }
  assertThrowsCode(() => signPlaybackToken(), 'CV_PREVIEW_REFUSED');
});

test('a PEM with line breaks, a PEM with backslash-n, a base64 key and a PKCS1 key all work', () => {
  assert.ok(!KEY_WITH_BACKSLASH_N.includes('\n'), 'this form has no real line break');
  assert.ok(KEY_WITH_BACKSLASH_N.includes('\\n'), 'this form has the two characters backslash and n');
  assert.ok(KEY_WITH_BACKSLASH_N.includes('-----BEGIN'));
  assert.ok(!KEY_AS_BASE64.includes('-----BEGIN'), 'the base64 form does not show the PEM header');
  const forms = [
    ['a PEM with line breaks', KEY_PEM],
    ['a PEM with backslash-n', KEY_WITH_BACKSLASH_N],
    ['base64 of a PEM', KEY_AS_BASE64],
    ['a PKCS1 PEM', KEY_PKCS1_PEM],
    ['a PKCS1 PEM with backslash-n', KEY_PKCS1_PEM.replaceAll('\n', '\\n')],
    ['base64 of a PKCS1 PEM', Buffer.from(KEY_PKCS1_PEM, 'utf8').toString('base64')],
  ];
  for (const [what, raw] of forms) {
    const key = decodeSigningKey(raw);
    assert.equal(key.type, 'private', what);
    assert.equal(key.asymmetricKeyType, 'rsa', what);
    assert.equal(verifies(sign({ privateKey: raw })), true, what);
    assert.equal(verifies(previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: raw, now: NOW }).stream.split('token=')[1]), true, what);
  }
});

test('a key that cannot be used throws CV_PREVIEW_KEY, with no key text in the message', () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicPem = PUBLIC_KEY.export({ type: 'spki', format: 'pem' });
  const unusable = [
    '',
    '   ',
    undefined,
    null,
    5,
    {},
    'not a key at all',
    'BEGIN',
    Buffer.from('not a key at all').toString('base64'),
    KEY_PEM.slice(0, 200),
    `${KEY_PEM.slice(0, 120)}CORRUPTED${KEY_PEM.slice(120)}`,
    KEY_WITH_BACKSLASH_N.slice(0, 300),
    publicPem,
    Buffer.from(publicPem, 'utf8').toString('base64'),
    ec.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    PRIVATE_KEY.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'sample-passphrase' }),
  ];
  for (const raw of unusable) {
    assertThrowsCode(() => decodeSigningKey(raw), 'CV_PREVIEW_KEY', error => assertNoKeyText(error, raw));
    assertThrowsCode(() => sign({ privateKey: raw }), 'CV_PREVIEW_KEY', error => assertNoKeyText(error, raw));
  }
});

test('a key object that is not an RSA private key throws CV_PREVIEW_KEY', () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const bad = [PUBLIC_KEY, ec.privateKey, crypto.createSecretKey(Buffer.alloc(32, 1)), undefined, null, 5, {}, Buffer.from(KEY_PEM)];
  for (const privateKey of bad) {
    assertThrowsCode(() => sign({ privateKey }), 'CV_PREVIEW_KEY', error => assertNoKeyText(error));
  }
});

test('no refusal repeats the key, whatever else is wrong', () => {
  const calls = [
    () => signPlaybackToken({ playbackId: '', keyId: KEY_ID, privateKey: KEY_PEM, audience: 'v', now: NOW }),
    () => signPlaybackToken({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_PEM, audience: 'x', now: NOW }),
    () => signPlaybackToken({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_PEM, audience: 'v', now: NOW, ttlSeconds: PREVIEW_TTL_SECONDS + 1 }),
    () => signPlaybackToken({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_PEM, audience: 'v' }),
    () => previewLinks({ playbackId: 'bad id', keyId: KEY_ID, privateKey: KEY_WITH_BACKSLASH_N, now: NOW }),
    () => previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_AS_BASE64, now: NOW, ttlSeconds: 5 }),
    () => decodeSigningKey(`${KEY_PEM.slice(0, 100)}CORRUPTED${KEY_PEM.slice(100)}`),
  ];
  for (const call of calls) {
    assert.throws(call, error => {
      assert.ok(typeof error.code === 'string' && error.code.startsWith('CV_PREVIEW_'), error.message);
      assertNoKeyText(error);
      return true;
    });
  }
});

test('previewLinks gives the stream link, the thumbnail link and the time they expire, and nothing else', () => {
  const links = previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_PEM, now: NOW });
  assert.deepEqual(Object.keys(links).sort(), ['expires_at', 'stream', 'thumbnail']);

  const stream = new URL(links.stream);
  assert.equal(stream.origin, 'https://stream.mux.com');
  assert.equal(stream.pathname, `/${PLAYBACK_ID}.m3u8`);
  assert.deepEqual([...stream.searchParams.keys()], ['token']);
  const thumbnail = new URL(links.thumbnail);
  assert.equal(thumbnail.origin, 'https://image.mux.com');
  assert.equal(thumbnail.pathname, `/${PLAYBACK_ID}/thumbnail.jpg`);
  assert.deepEqual([...thumbnail.searchParams.keys()], ['token']);

  const videoToken = stream.searchParams.get('token');
  const thumbnailToken = thumbnail.searchParams.get('token');
  assert.equal(readToken(videoToken).claims.aud, 'v');
  assert.equal(readToken(thumbnailToken).claims.aud, 't', 'the thumbnail token has audience t');
  assert.equal(verifies(videoToken), true);
  assert.equal(verifies(thumbnailToken), true);
  assert.equal(videoToken, sign({ audience: 'v' }));
  assert.equal(thumbnailToken, sign({ audience: 't' }));

  assert.equal(links.expires_at, '2026-12-08T15:00:00.000Z');
  assert.equal(links.expires_at, new Date(readToken(videoToken).claims.exp * 1000).toISOString());
  assert.equal(readToken(videoToken).claims.exp, readToken(thumbnailToken).claims.exp);
});

test('previewLinks honours a shorter ttlSeconds in both tokens and in expires_at', () => {
  const links = previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_PEM, now: NOW, ttlSeconds: 3600 });
  assert.equal(links.expires_at, '2026-12-05T16:00:00.000Z');
  for (const link of [links.stream, links.thumbnail]) {
    assert.equal(readToken(new URL(link).searchParams.get('token')).claims.exp, NOW_SECONDS + 3600);
  }
});

test('the only hosts in previewLinks output are stream.mux.com and image.mux.com', () => {
  const links = previewLinks({ playbackId: PLAYBACK_ID, keyId: KEY_ID, privateKey: KEY_PEM, now: NOW });
  const text = JSON.stringify(links);
  const hosts = new Set([...text.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/"?#]+)/g)].map(match => match[1]));
  assert.deepEqual([...hosts].sort(), ['image.mux.com', 'stream.mux.com']);
  assert.ok(!text.includes('http://'), 'every link is https');
  // An id that could add a host, a path or a query is refused before any link is made.
  const sneaky = ['evil.example.com/x', 'a.b', 'a@evil.example.com', 'a/../b', 'a%2Fb', 'a:80', 'a?x=1', 'a#frag', 'a b', '//evil.example.com'];
  for (const playbackId of sneaky) {
    assertThrowsCode(
      () => previewLinks({ playbackId, keyId: KEY_ID, privateKey: KEY_PEM, now: NOW }),
      'CV_PREVIEW_REFUSED',
      error => assertNoKeyText(error),
    );
  }
});

// ===========================================================================
// Private files: where they are

const COHORT = 'c0000000-0000-4000-8000-000000000001';
const OTHER_COHORT = 'c0000000-0000-4000-8000-000000000002';
const PERSON_A = 'a0000000-0000-4000-8000-000000000001';
const PERSON_B = 'a0000000-0000-4000-8000-000000000002';
const SHA = 'ab'.repeat(32); // 64 lower-case hex characters, made up
const CAPTION_KEY = `${COHORT}/${PERSON_A}/review/clip-0001.srt`;

const captions = (overrides = {}) => ({ key: CAPTION_KEY, bytes: 1234, sha256: SHA, mime_type: 'application/x-subrip', ...overrides });
const captionFor = (overrides, ids = {}) => captionObject({ cohortId: COHORT, participantId: PERSON_A, captions: captions(overrides), ...ids });

// The call must be refused with CV_ASSET_REFUSED, and say none of the ids, the hash or the
// `secret` texts. A text shorter than 8 characters is too short to look for.
function assertRefusedAsset(call, label = '', ...secret) {
  assertThrowsCode(call, 'CV_ASSET_REFUSED', error => {
    const said = everythingSaid(error);
    for (const text of [COHORT, PERSON_A, SHA, ...secret]) {
      if (typeof text === 'string' && text.length >= 8) assert.ok(!said.includes(text), `${label}: the error repeats ${text.slice(0, 24)}`);
    }
  }, label);
}

test('both bucket names are exported from one place', () => {
  assert.equal(CAPTION_BUCKET, 'cincy-voices-private-review');
  assert.equal(HEADSHOT_BUCKET, 'cincy-voices-private');
  assert.deepEqual([...PRIVATE_BUCKETS], [CAPTION_BUCKET, HEADSHOT_BUCKET]);
  assert.ok(Object.isFrozen(PRIVATE_BUCKETS));
  assert.equal(CAPTION_MAX_BYTES, 2000000);
});

test('captionObject returns the bucket, the path, the length as a number and the hash', () => {
  assert.deepEqual(captionFor(), { bucket: 'cincy-voices-private-review', path: CAPTION_KEY, bytes: 1234, sha256: SHA });
  const fromText = captionFor({ bytes: '1234' });
  assert.equal(fromText.bytes, 1234);
  assert.equal(typeof fromText.bytes, 'number');
  for (const name of ['a.srt', 'clip_1-final.v2.srt', 'A1.srt', '0.srt']) {
    assert.equal(captionFor({ key: `${COHORT}/${PERSON_A}/review/${name}` }).path, `${COHORT}/${PERSON_A}/review/${name}`);
  }
});

const BAD_CAPTION_KEYS = [
  ['another participant', `${COHORT}/${PERSON_B}/review/clip-0001.srt`],
  ['another cohort', `${OTHER_COHORT}/${PERSON_A}/review/clip-0001.srt`],
  ['upper-case ids', `${COHORT.toUpperCase()}/${PERSON_A}/review/clip-0001.srt`],
  ['a dot-dot inside the file name', `${COHORT}/${PERSON_A}/review/a..b.srt`],
  ['a dot-dot folder', `${COHORT}/${PERSON_A}/review/../clip-0001.srt`],
  ['a dot-dot before the folders', `../${COHORT}/${PERSON_A}/review/clip-0001.srt`],
  ['a dot-dot that climbs out and back', `${COHORT}/${PERSON_A}/review/../review/clip-0001.srt`],
  ['a double slash', `${COHORT}/${PERSON_A}/review//clip-0001.srt`],
  ['a backslash', `${COHORT}/${PERSON_A}/review/a\\b.srt`],
  ['an encoded dot', `${COHORT}/${PERSON_A}/review/%2e%2e.srt`],
  ['an encoded dot-dot folder', `${COHORT}/${PERSON_A}/review/%2e%2e/clip-0001.srt`],
  ['an encoded slash', `${COHORT}/${PERSON_A}/review/a%2Fb.srt`],
  ['an encoded space', `${COHORT}/${PERSON_A}/review/clip%200001.srt`],
  ['a .vtt extension', `${COHORT}/${PERSON_A}/review/clip-0001.vtt`],
  ['a double extension', `${COHORT}/${PERSON_A}/review/clip-0001.srt.txt`],
  ['an upper-case extension', `${COHORT}/${PERSON_A}/review/clip-0001.SRT`],
  ['no extension', `${COHORT}/${PERSON_A}/review/clip-0001`],
  ['an empty file name', `${COHORT}/${PERSON_A}/review/.srt`],
  ['a folder inside the review folder', `${COHORT}/${PERSON_A}/review/sub/clip-0001.srt`],
  ['no review folder', `${COHORT}/${PERSON_A}/clip-0001.srt`],
  ['another folder name', `${COHORT}/${PERSON_A}/final/clip-0001.srt`],
  ['a space in the file name', `${COHORT}/${PERSON_A}/review/clip 0001.srt`],
  ['a line break at the end', `${CAPTION_KEY}\n`],
  ['a leading slash', `/${CAPTION_KEY}`],
  ['a leading space', ` ${CAPTION_KEY}`],
  ['an empty key', ''],
  ['a key that is not text', 42],
  ['no key', undefined],
];

test('captionObject refuses a key outside this person\'s review folder or with an odd name', () => {
  for (const [what, key] of BAD_CAPTION_KEYS) assertRefusedAsset(() => captionFor({ key }), what, key);
});

test('captionObject refuses a missing key by leaving it out too', () => {
  const { key, ...withoutKey } = captions();
  assert.ok(key);
  assertRefusedAsset(() => captionObject({ cohortId: COHORT, participantId: PERSON_A, captions: withoutKey }), 'no key');
});

test('captionObject refuses any mime type but application/x-subrip', () => {
  const bad = ['text/vtt', 'text/plain', 'application/x-subrip; charset=utf-8', 'APPLICATION/X-SUBRIP', ' application/x-subrip', '', null, undefined, 7];
  for (const mime_type of bad) assertRefusedAsset(() => captionFor({ mime_type }), `mime type ${String(mime_type)}`);
  const { mime_type, ...withoutMime } = captions();
  assert.ok(mime_type);
  assertRefusedAsset(() => captionObject({ cohortId: COHORT, participantId: PERSON_A, captions: withoutMime }), 'no mime type');
});

test('captionObject accepts 1 to 2000000 bytes as a number or a string of digits, and nothing else', () => {
  for (const [given, expected] of [[1, 1], [2000000, 2000000], ['1', 1], ['2000000', 2000000], [1234, 1234], ['001234', 1234]]) {
    assert.equal(captionFor({ bytes: given }).bytes, expected, String(given));
  }
  const bad = [0, '0', 2000001, '2000001', '99999999999999999999', -1, '-1', 1.5, '1.5', NaN, Infinity, '', ' 1', '1 ', '1e3', '0x10', 'abc', null, undefined, true, [1], {}, 10n];
  for (const bytes of bad) assertRefusedAsset(() => captionFor({ bytes }), `bytes ${String(bytes)}`);
  const { bytes, ...withoutBytes } = captions();
  assert.ok(bytes);
  assertRefusedAsset(() => captionObject({ cohortId: COHORT, participantId: PERSON_A, captions: withoutBytes }), 'no bytes');
});

test('captionObject needs a sha256 of 64 lower-case hex characters', () => {
  const bad = [SHA.toUpperCase(), SHA.slice(1), `${SHA}0`, 'g'.repeat(64), `sha256:${SHA}`, `${SHA}\n`, ` ${SHA}`, '', null, undefined, 123];
  for (const sha256 of bad) assertRefusedAsset(() => captionFor({ sha256 }), `sha256 ${String(sha256).slice(0, 12)}`, sha256);
  const { sha256, ...withoutHash } = captions();
  assert.ok(sha256);
  assertRefusedAsset(() => captionObject({ cohortId: COHORT, participantId: PERSON_A, captions: withoutHash }), 'no sha256');
});

test('captionObject needs lower-case uuids and an object for captions', () => {
  const badIds = [COHORT.toUpperCase(), 'not-a-uuid', ` ${COHORT}`, `${COHORT}\n`, '', null, undefined, 5];
  for (const id of badIds) {
    assertRefusedAsset(() => captionObject({ cohortId: id, participantId: PERSON_A, captions: captions() }), `cohort ${String(id)}`);
    assertRefusedAsset(() => captionObject({ cohortId: COHORT, participantId: id, captions: captions() }), `participant ${String(id)}`);
  }
  for (const bad of [null, undefined, [], 'text', 5, true]) {
    assertRefusedAsset(() => captionObject({ cohortId: COHORT, participantId: PERSON_A, captions: bad }), `captions ${String(bad)}`);
  }
  assertRefusedAsset(() => captionObject(), 'no arguments');
});

const HEADSHOT_PREFIX = `storage://cincy-voices-private/${COHORT}/${PERSON_A}/`;
const headshotFor = (reference, ids = {}) => headshotObject({ cohortId: COHORT, participantId: PERSON_A, reference, ...ids });

test('headshotObject returns the bucket and the path inside it', () => {
  assert.deepEqual(headshotFor(`${HEADSHOT_PREFIX}portrait-1.jpg`), {
    bucket: 'cincy-voices-private',
    path: `${COHORT}/${PERSON_A}/portrait-1.jpg`,
  });
  for (const name of ['a.jpg', 'a.jpeg', 'a.png', 'A_b-9.JPG', 'A_b-9.JPEG', 'A_b-9.PNG', 'x.Png']) {
    assert.equal(headshotFor(`${HEADSHOT_PREFIX}${name}`).path, `${COHORT}/${PERSON_A}/${name}`, name);
  }
});

const BAD_HEADSHOT_REFERENCES = [
  ['another participant', `storage://cincy-voices-private/${COHORT}/${PERSON_B}/portrait.jpg`],
  ['another cohort', `storage://cincy-voices-private/${OTHER_COHORT}/${PERSON_A}/portrait.jpg`],
  ['the caption bucket', `storage://cincy-voices-private-review/${COHORT}/${PERSON_A}/portrait.jpg`],
  ['another bucket', `storage://other-bucket/${COHORT}/${PERSON_A}/portrait.jpg`],
  ['a web address', `https://cincy-voices-private/${COHORT}/${PERSON_A}/portrait.jpg`],
  ['no scheme', `cincy-voices-private/${COHORT}/${PERSON_A}/portrait.jpg`],
  ['upper-case ids', `storage://cincy-voices-private/${COHORT.toUpperCase()}/${PERSON_A}/portrait.jpg`],
  ['a dot-dot folder', `storage://cincy-voices-private/${COHORT}/${PERSON_A}/../portrait.jpg`],
  ['a dot-dot in the name', `${HEADSHOT_PREFIX}a..png`],
  ['a dot in the name', `${HEADSHOT_PREFIX}a.b.png`],
  ['a double slash', `storage://cincy-voices-private/${COHORT}//${PERSON_A}/portrait.jpg`],
  ['a double slash before the name', `${HEADSHOT_PREFIX}/portrait.jpg`],
  ['a backslash', `${HEADSHOT_PREFIX}a\\b.png`],
  ['an encoded dot', `${HEADSHOT_PREFIX}%2e%2e.png`],
  ['an encoded dot-dot folder', `${HEADSHOT_PREFIX}%2e%2e/portrait.jpg`],
  ['an encoded space', `${HEADSHOT_PREFIX}a%20b.png`],
  ['a .gif extension', `${HEADSHOT_PREFIX}portrait.gif`],
  ['a .webp extension', `${HEADSHOT_PREFIX}portrait.webp`],
  ['an .svg extension', `${HEADSHOT_PREFIX}portrait.svg`],
  ['an extension that only starts like a good one', `${HEADSHOT_PREFIX}portrait.png.exe`],
  ['no extension', `${HEADSHOT_PREFIX}portrait`],
  ['an empty file name', `${HEADSHOT_PREFIX}.png`],
  ['a folder in the name', `${HEADSHOT_PREFIX}sub/portrait.png`],
  ['a query', `${HEADSHOT_PREFIX}portrait.png?x=1`],
  ['a fragment', `${HEADSHOT_PREFIX}portrait.png#x`],
  ['a line break at the end', `${HEADSHOT_PREFIX}portrait.png\n`],
  ['a space in the name', `${HEADSHOT_PREFIX}por trait.png`],
  ['a space before it', ` ${HEADSHOT_PREFIX}portrait.png`],
  ['the bare folder', HEADSHOT_PREFIX],
  ['an empty reference', ''],
  ['a reference that is not text', 42],
  ['no reference', undefined],
];

test('headshotObject refuses another person, another cohort, a wrong bucket, a bad name or a wrong extension', () => {
  for (const [what, reference] of BAD_HEADSHOT_REFERENCES) assertRefusedAsset(() => headshotFor(reference), what, reference);
});

test('headshotObject needs lower-case uuids', () => {
  const reference = `${HEADSHOT_PREFIX}portrait.jpg`;
  for (const id of [COHORT.toUpperCase(), 'not-a-uuid', '', null, undefined, 5]) {
    assertRefusedAsset(() => headshotFor(reference, { cohortId: id }), `cohort ${String(id)}`);
    assertRefusedAsset(() => headshotFor(reference, { participantId: id }), `participant ${String(id)}`);
  }
  assertRefusedAsset(() => headshotObject(), 'no arguments');
});

// ===========================================================================
// Private files: downloading

const SUPABASE_URL = 'http://127.0.0.1:54321';
const SERVICE_KEY = 'sample-service-key-abc123.def456_GHI';
const URL_PASSWORD = 'sample-url-password-789';
const BODY_TEXT = 'SECRET BODY TEXT';
const BODY = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello there friends\n', 'utf8');
const BODY_SHA = crypto.createHash('sha256').update(BODY).digest('hex');
const OBJECT_PATH = CAPTION_KEY;

// A fetch that records what it was asked and answers with `respond(url, options)`.
function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return respond(url, options);
  };
  return { fetchImpl, calls };
}

const answerWith = body => () => new Response(body, { status: 200 });
const answerStatus = status => () => new Response(status === 204 ? null : BODY_TEXT, { status });
const fetchCaption = (overrides = {}) => fetchPrivateObject({
  supabaseUrl: SUPABASE_URL,
  serviceKey: SERVICE_KEY,
  bucket: CAPTION_BUCKET,
  path: OBJECT_PATH,
  maxBytes: CAPTION_MAX_BYTES,
  ...overrides,
});

// The call must be refused with CV_ASSET_FETCH and say nothing secret.
async function assertFetchRefused(call, inspect = () => {}) {
  await assertRejectsCode(call, 'CV_ASSET_FETCH', error => {
    const said = everythingSaid(error);
    for (const secret of [SERVICE_KEY, URL_PASSWORD, BODY_TEXT, OBJECT_PATH, COHORT, PERSON_A]) {
      assert.ok(!said.includes(secret), `the error repeats ${secret.slice(0, 24)}`);
    }
    inspect(error);
  });
}

test('fetchPrivateObject asks for the right address with the right headers, and returns the bytes', async () => {
  const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
  const result = await fetchCaption({ fetchImpl, expectBytes: BODY.length, expectSha256: BODY_SHA });
  assert.ok(Buffer.isBuffer(result));
  assert.deepEqual(result, BODY);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `http://127.0.0.1:54321/storage/v1/object/authenticated/cincy-voices-private-review/${COHORT}/${PERSON_A}/review/clip-0001.srt`,
  );
  assert.equal(calls[0].options.method, 'GET');
  assert.deepEqual(calls[0].options.headers, { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY });
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.cache, 'no-store');
});

test('fetchPrivateObject works for both private buckets', async () => {
  const headshot = headshotFor(`${HEADSHOT_PREFIX}portrait.png`);
  const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
  await fetchCaption({ fetchImpl, bucket: headshot.bucket, path: headshot.path });
  assert.equal(calls[0].url, `${SUPABASE_URL}/storage/v1/object/authenticated/cincy-voices-private/${COHORT}/${PERSON_A}/portrait.png`);
});

test('fetchPrivateObject takes an https origin, with or without a slash, and a local http one', async () => {
  const cases = [
    ['https://sample-project.supabase.co', 'https://sample-project.supabase.co'],
    ['https://sample-project.supabase.co/', 'https://sample-project.supabase.co'],
    ['http://127.0.0.1:54321', 'http://127.0.0.1:54321'],
    ['http://127.0.0.1:54321/', 'http://127.0.0.1:54321'],
    ['http://localhost:54321', 'http://localhost:54321'],
    ['http://localhost', 'http://localhost'],
  ];
  for (const [given, origin] of cases) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await fetchCaption({ fetchImpl, supabaseUrl: given });
    assert.equal(calls[0].url, `${origin}/storage/v1/object/authenticated/cincy-voices-private-review/${OBJECT_PATH}`, given);
  }
});

test('fetchPrivateObject encodes each part of the path and keeps the slashes', async () => {
  const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
  await fetchCaption({ fetchImpl, path: 'folder one/a#b?c%d.srt' });
  assert.equal(calls[0].url, `${SUPABASE_URL}/storage/v1/object/authenticated/cincy-voices-private-review/folder%20one/a%23b%3Fc%25d.srt`);
  // A part that looks like an encoded dot-dot is sent as its own odd name, never as a way up.
  await fetchCaption({ fetchImpl, path: 'a/%2e%2e/b.srt' });
  assert.equal(calls[1].url, `${SUPABASE_URL}/storage/v1/object/authenticated/cincy-voices-private-review/a/%252e%252e/b.srt`);
  await fetchCaption({ fetchImpl, path: 'caf\u{E9}/\u{1F35E}.srt' });
  assert.equal(calls[2].url, `${SUPABASE_URL}/storage/v1/object/authenticated/cincy-voices-private-review/caf%C3%A9/%F0%9F%8D%9E.srt`);
});

test('fetchPrivateObject reads a response that only has arrayBuffer()', async () => {
  const whole = BODY.buffer.slice(BODY.byteOffset, BODY.byteOffset + BODY.byteLength);
  const { fetchImpl } = fakeFetch(() => ({ status: 200, arrayBuffer: async () => whole }));
  assert.deepEqual(await fetchCaption({ fetchImpl, expectBytes: BODY.length, expectSha256: BODY_SHA }), BODY);
});

test('fetchPrivateObject refuses any status but 200, naming the status only', async () => {
  for (const status of [201, 204, 206, 301, 302, 400, 401, 403, 404, 429, 500, 503]) {
    const { fetchImpl, calls } = fakeFetch(answerStatus(status));
    await assertFetchRefused(() => fetchCaption({ fetchImpl }), error => {
      assert.match(error.message, new RegExp(`status ${status}$`));
      assert.ok(!error.message.includes('Not Found'));
    });
    assert.equal(calls.length, 1);
  }
  const { fetchImpl: noStatus } = fakeFetch(() => ({ body: null }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: noStatus }), error => assert.match(error.message, /status unknown$/));
  const { fetchImpl: nothing } = fakeFetch(() => undefined);
  await assertFetchRefused(() => fetchCaption({ fetchImpl: nothing }));
});

test('fetchPrivateObject refuses a body over the cap, and a body exactly at the cap is fine', async () => {
  const { fetchImpl: tooBig } = fakeFetch(answerWith(Buffer.alloc(11)));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: tooBig, maxBytes: 10 }), error => assert.match(error.message, /longer than the limit/));
  const { fetchImpl: justRight } = fakeFetch(answerWith(Buffer.alloc(10, 7)));
  assert.deepEqual(await fetchCaption({ fetchImpl: justRight, maxBytes: 10 }), Buffer.alloc(10, 7));
  const { fetchImpl: byBuffer } = fakeFetch(() => ({ status: 200, arrayBuffer: async () => new ArrayBuffer(11) }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: byBuffer, maxBytes: 10 }));
});

test('fetchPrivateObject stops reading as soon as the cap is passed', async () => {
  let pulls = 0;
  let cancelled = false;
  const endless = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(4));
    },
    cancel() {
      cancelled = true;
    },
  });
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: endless }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl, maxBytes: 10 }), error => assert.match(error.message, /longer than the limit/));
  assert.ok(pulls <= 6, `reading went on after the cap was passed (${pulls} reads)`);
  assert.equal(cancelled, true, 'the stream was let go');
});

test('fetchPrivateObject reads a body that only has getReader(), or one that can be looped over', async () => {
  const chunks = [BODY.subarray(0, 10), BODY.subarray(10)];
  const readerOnly = (parts, log) => ({
    getReader() {
      let next = 0;
      return {
        read: async () => (next < parts.length ? { done: false, value: parts[next++] } : { done: true, value: undefined }),
        cancel: async () => { log.cancelled = true; },
      };
    },
  });
  const loopable = parts => ({ async *[Symbol.asyncIterator]() { yield* parts; } });

  const whole = { cancelled: false };
  const { fetchImpl: byReader } = fakeFetch(() => ({ status: 200, body: readerOnly(chunks, whole) }));
  assert.deepEqual(await fetchCaption({ fetchImpl: byReader, expectBytes: BODY.length, expectSha256: BODY_SHA }), BODY);
  assert.equal(whole.cancelled, false, 'a stream that was read to its end is not cancelled');
  const { fetchImpl: byLoop } = fakeFetch(() => ({ status: 200, body: loopable(chunks) }));
  assert.deepEqual(await fetchCaption({ fetchImpl: byLoop, expectBytes: BODY.length, expectSha256: BODY_SHA }), BODY);

  // Over the cap, the reader is let go.
  const tooLong = { cancelled: false };
  const { fetchImpl: longReader } = fakeFetch(() => ({ status: 200, body: readerOnly(chunks, tooLong) }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: longReader, maxBytes: BODY.length - 1 }), error => assert.match(error.message, /longer than the limit/));
  assert.equal(tooLong.cancelled, true);
  const { fetchImpl: longLoop } = fakeFetch(() => ({ status: 200, body: loopable(chunks) }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: longLoop, maxBytes: BODY.length - 1 }), error => assert.match(error.message, /longer than the limit/));

  // A chunk that is not bytes stops the read at once, even in a body that never ends.
  const endlessText = { async *[Symbol.asyncIterator]() { for (;;) yield 'text'; } };
  const { fetchImpl: textual } = fakeFetch(() => ({ status: 200, body: endlessText }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: textual }), error => assert.match(error.message, /could not be read/));
});

test('fetchPrivateObject refuses a length that is not the recorded one', async () => {
  const { fetchImpl } = fakeFetch(answerWith(BODY));
  for (const expectBytes of [BODY.length + 1, BODY.length - 1, 0]) {
    await assertFetchRefused(() => fetchCaption({ fetchImpl, expectBytes }), error => assert.match(error.message, /length/));
  }
  assert.deepEqual(await fetchCaption({ fetchImpl, expectBytes: BODY.length }), BODY);
});

test('fetchPrivateObject refuses a hash that is not the recorded one', async () => {
  const { fetchImpl } = fakeFetch(answerWith(BODY));
  const wrong = BODY_SHA.replace(/^./, first => (first === '0' ? '1' : '0'));
  await assertFetchRefused(() => fetchCaption({ fetchImpl, expectSha256: wrong }), error => {
    assert.match(error.message, /hash/);
    assert.ok(!error.message.includes(BODY_SHA) && !error.message.includes(wrong));
  });
  assert.deepEqual(await fetchCaption({ fetchImpl, expectSha256: BODY_SHA }), BODY);
});

test('fetchPrivateObject refuses an address that is not https, or http on this computer', async () => {
  const bad = [
    'http://sample-project.supabase.co',
    'http://127.0.0.1.example.com',
    'http://localhost.example.com',
    'http://[::1]:54321',
    'http://0.0.0.0:54321',
    'http://192.168.1.10:54321',
    'ftp://127.0.0.1',
    'file:///tmp/x',
    'ws://127.0.0.1',
    'sample-project.supabase.co',
    '//sample-project.supabase.co',
    '',
    '   ',
    undefined,
    null,
    5,
    { toString: () => 'https://sample-project.supabase.co' },
  ];
  for (const supabaseUrl of bad) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, supabaseUrl }));
    assert.equal(calls.length, 0, `a request was sent to ${String(supabaseUrl)}`);
  }
});

test('fetchPrivateObject refuses an address with credentials, a path, a query or a fragment', async () => {
  const bad = [
    `https://user:${URL_PASSWORD}@sample-project.supabase.co`,
    `https://:${URL_PASSWORD}@sample-project.supabase.co`,
    `http://user:${URL_PASSWORD}@127.0.0.1:54321`,
    'https://sample-project.supabase.co/rest/v1',
    'https://sample-project.supabase.co/storage/v1',
    'https://sample-project.supabase.co//',
    'https://sample-project.supabase.co?x=1',
    'https://sample-project.supabase.co/?x=1',
    'https://sample-project.supabase.co/?',
    'https://sample-project.supabase.co#frag',
    'https://sample-project.supabase.co/#',
    'http://127.0.0.1:54321/path',
  ];
  for (const supabaseUrl of bad) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, supabaseUrl }));
    assert.equal(calls.length, 0, `a request was sent to ${supabaseUrl.replace(URL_PASSWORD, '...')}`);
  }
});

test('fetchPrivateObject only reads the two private buckets', async () => {
  for (const bucket of [CAPTION_BUCKET, HEADSHOT_BUCKET]) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await fetchCaption({ fetchImpl, bucket });
    assert.equal(calls.length, 1);
  }
  const bad = ['other-bucket', `${HEADSHOT_BUCKET}/extra`, `${CAPTION_BUCKET}/`, '../cincy-voices-private', '', 'CINCY-VOICES-PRIVATE', undefined, null, 5, ['cincy-voices-private']];
  for (const bucket of bad) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, bucket }));
    assert.equal(calls.length, 0, `a request was sent for bucket ${String(bucket)}`);
  }
});

test('fetchPrivateObject refuses a path that is empty, has an empty part, or climbs', async () => {
  const bad = ['', '/', '/a/b.srt', 'a//b.srt', 'a/b.srt/', '.', '..', '../x.srt', 'a/../b.srt', 'a/./b.srt', 'a/b/..', '\u{D800}', undefined, null, 5, ['a/b']];
  for (const path_ of bad) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, path: path_ }));
    assert.equal(calls.length, 0, `a request was sent for path ${String(path_)}`);
  }
});

test('fetchPrivateObject checks its other arguments before it sends anything', async () => {
  const badKeys = ['', 'has space', 'new\nline', 'tab\tkey', `${SERVICE_KEY}\n`, 'caf\u{E9}', undefined, null, 5];
  for (const serviceKey of badKeys) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, serviceKey }));
    assert.equal(calls.length, 0);
  }
  for (const maxBytes of [undefined, null, 0, -1, 1.5, '10', NaN, Infinity]) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, maxBytes }));
    assert.equal(calls.length, 0);
  }
  for (const expectBytes of [-1, 1.5, '10', NaN]) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, expectBytes }));
    assert.equal(calls.length, 0);
  }
  for (const expectSha256 of [BODY_SHA.toUpperCase(), BODY_SHA.slice(1), 'g'.repeat(64), '', 5]) {
    const { fetchImpl, calls } = fakeFetch(answerWith(BODY));
    await assertFetchRefused(() => fetchCaption({ fetchImpl, expectSha256 }));
    assert.equal(calls.length, 0);
  }
  await assertFetchRefused(() => fetchPrivateObject());
});

test('fetchPrivateObject never falls back to the real fetch', async t => {
  const real = t.mock.method(globalThis, 'fetch', () => { throw new Error('the real network was used'); });
  for (const fetchImpl of [undefined, null, 'fetch', {}]) {
    await assertFetchRefused(() => fetchCaption({ fetchImpl }));
  }
  assert.equal(real.mock.callCount(), 0);
});

test('a fetch or a body that fails is reported without what it said', async () => {
  const leaky = new Error(`boom ${SERVICE_KEY} ${BODY_TEXT} ${OBJECT_PATH}`);
  leaky.code = 'CV_ASSET_FETCH';
  const { fetchImpl: throws } = fakeFetch(() => { throw leaky; });
  await assertFetchRefused(() => fetchCaption({ fetchImpl: throws }));
  const { fetchImpl: rejects } = fakeFetch(() => Promise.reject(leaky));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: rejects }));

  const broken = new ReadableStream({ start(controller) { controller.error(leaky); } });
  const { fetchImpl: brokenBody } = fakeFetch(() => ({ status: 200, body: broken }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: brokenBody }));
  const { fetchImpl: brokenBuffer } = fakeFetch(() => ({ status: 200, arrayBuffer: async () => { throw leaky; } }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: brokenBuffer }));
  const { fetchImpl: noBody } = fakeFetch(() => ({ status: 200 }));
  await assertFetchRefused(() => fetchCaption({ fetchImpl: noBody }));
});

test('no fetchPrivateObject error repeats the service key, the address or the body', async () => {
  const cases = [
    () => fetchCaption({ fetchImpl: fakeFetch(answerStatus(500)).fetchImpl }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, maxBytes: 3 }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, expectBytes: 3 }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, expectSha256: SHA }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, supabaseUrl: `http://user:${URL_PASSWORD}@example.com/path?x=1` }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, bucket: OBJECT_PATH }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, path: `${OBJECT_PATH}/..` }),
    () => fetchCaption({ fetchImpl: fakeFetch(answerWith(BODY_TEXT)).fetchImpl, serviceKey: `${SERVICE_KEY} ` }),
  ];
  for (const call of cases) await assertFetchRefused(call);
});

// ===========================================================================
// Caption text

test('srtToText turns a caption file into plain text, whatever is in it', () => {
  const sample = [
    '\u{FEFF}1',
    '00:00:01,000 --> 00:00:02,500',
    '<i>Hello</i> there,',
    'friends.',
    '',
    '2',
    '00:00:03.000 --> 00:00:04.200 X1:100 X2:200',
    '{\\an8}<font color="#ffffff">We started in <b>2019</b>.</font>',
    '',
    '3',
    '00:00:05,000 --> 00:00:06,000',
    '2026',
    '',
    '4',
    '00:00:07,000 --> 00:00:08,000',
    '<u> </u>',
    '',
    '5',
    '00:00:09,000 --> 00:00:10,000',
    '<U>Last</U> line',
    '',
  ].join('\r\n');
  assert.equal(srtToText(sample), 'Hello there, friends. We started in 2019. 2026 Last line');
});

test('srtToText handles Unix and old Mac line ends the same way', () => {
  const lines = ['1', '00:00:01,000 --> 00:00:02,000', 'One', 'two', '', '2', '00:00:03,000 --> 00:00:04,000', 'Three'];
  for (const end of ['\n', '\r\n', '\r']) assert.equal(srtToText(lines.join(end)), 'One two Three');
});

test('srtToText drops cue numbers and timing lines, in both time styles', () => {
  assert.equal(srtToText('7\n00:00:01,000 --> 00:00:02,500\nAlpha\n'), 'Alpha');
  assert.equal(srtToText('7\n00:00:01.000 --> 00:00:02.500\nAlpha\n'), 'Alpha');
  assert.equal(srtToText('7\n01:02:03,004-->01:02:05,006\nAlpha\n'), 'Alpha');
  assert.equal(srtToText('00:00:01,000 --> 00:00:02,500\nNo cue number\n'), 'No cue number');
  assert.equal(srtToText('  12  \n  00:00:01,000 --> 00:00:02,500  \n  Padded  \n'), 'Padded');
});

test('srtToText keeps a caption that is only a number, because it is not a cue number', () => {
  assert.equal(srtToText('1\n00:00:01,000 --> 00:00:02,000\n42\n\n2\n00:00:03,000 --> 00:00:04,000\n7\n8\n'), '42 7 8');
});

test('srtToText removes simple tags and style codes but leaves other angle brackets alone', () => {
  const text = '1\n00:00:01,000 --> 00:00:02,000\n<i>a</i><b>b</b><u>c</u><s>d</s><em>e</em><strong>f</strong><font color="red" size="2">g</font>{\\an8}{\\pos(10,20)}h\n';
  assert.equal(srtToText(text), 'abcdefgh');
  assert.equal(srtToText('1\n00:00:01,000 --> 00:00:02,000\nif x < y and y > z then 3 <3 you\n'), 'if x < y and y > z then 3 <3 you');
  assert.equal(srtToText('1\n00:00:01,000 --> 00:00:02,000\nun<i>believ</i>able\n'), 'unbelievable');
});

test('srtToText collapses runs of whitespace and trims', () => {
  assert.equal(srtToText('1\n00:00:01,000 --> 00:00:02,000\n  a \t b\u{A0}\u{A0}c  \n\n\n   d   \n'), 'a b c d');
});

test('srtToText throws CV_ASSET_REFUSED when no caption text is left, without repeating anything', () => {
  const empty = [
    '',
    '   \n\n\t\n',
    '\u{FEFF}',
    '1\n00:00:01,000 --> 00:00:02,000\n\n',
    '1\n00:00:01,000 --> 00:00:02,000\n<i></i>\n{\\an8}\n  \n',
    '1\n00:00:01,000 --> 00:00:02,000\n',
  ];
  for (const text of empty) assertThrowsCode(() => srtToText(text), 'CV_ASSET_REFUSED', error => assert.match(error.message, /no caption text/));
  for (const bad of [undefined, null, 5, {}, Buffer.from('SECRET CAPTION')]) {
    assertThrowsCode(() => srtToText(bad), 'CV_ASSET_REFUSED', error => assert.ok(!everythingSaid(error).includes('SECRET')));
  }
});

// ===========================================================================
// The proposals file

const TOPIC_ONE = 'b0000000-0000-4000-8000-000000000001';
const TOPIC_TWO = 'b0000000-0000-4000-8000-000000000002';
const PERSON_C = 'a0000000-0000-4000-8000-000000000003';
const PERSON_D = 'a0000000-0000-4000-8000-000000000004';

// Person A has four clips and proposes three of them. Person B has two and proposes both.
function validContext() {
  return {
    transcripts: {
      'fmt-a1': 'We started a small bakery in Quarry Hill in 2019. Customers kept asking for gluten free bread, so we learned how to bake it. I don\'t think anyone expected the line out the door.',
      'fmt-a2': 'The hardest lesson was hiring slowly. A good team is built one person at a time, and every hire changes the kitchen.',
      'fmt-a3': 'Our supplier Harbor Mill delivers flour every Tuesday. Without that rhythm the whole week falls apart.',
      'fmt-a4': 'Next year we plan to open a second shop on Willow Street.',
      'fmt-b1': 'Teaching taught me that patience is a skill you can practice every single day.',
      'fmt-b2': 'The best advice I ever got was to ask for help before you need it.',
    },
    clipOwners: {
      'fmt-a1': PERSON_A,
      'fmt-a2': PERSON_A,
      'fmt-a3': PERSON_A,
      'fmt-a4': PERSON_A,
      'fmt-b1': PERSON_B,
      'fmt-b2': PERSON_B,
    },
    topics: [TOPIC_ONE, TOPIC_TWO],
    profiles: {
      [PERSON_A]: { role: 'Founder', company: 'Corner Loaf Bakery' },
      [PERSON_B]: { role: 'Teacher', company: 'Eastside Academy 42' },
    },
  };
}

function validFile() {
  return {
    schema_version: 1,
    batch_id: 'batch-sample-1',
    people: {
      [PERSON_A]: {
        clips: [
          { format_id: 'fmt-a1', title: 'Starting a bakery', topic_id: TOPIC_ONE },
          { format_id: 'fmt-a2', title: 'Hiring slowly', topic_id: null },
          { format_id: 'fmt-a3', title: 'A steady supplier', topic_id: TOPIC_TWO },
        ],
        lead_quote: { format_id: 'fmt-a2', text: 'A good team is built one person at a time' },
        bio: 'Founder of Corner Loaf Bakery, who learned to hire slowly. Started in 2019.',
      },
      [PERSON_B]: {
        clips: [
          { format_id: 'fmt-b1', title: 'Patience as a skill', topic_id: null },
          { format_id: 'fmt-b2', title: 'Ask for help early', topic_id: null },
        ],
        lead_quote: { format_id: 'fmt-b2', text: 'ask for help before you need it' },
        bio: null,
      },
    },
  };
}

// Applies `change(file, context)` to a fresh valid file and context, and returns what the check says.
function check(change) {
  const file = validFile();
  const context = validContext();
  change(file, context);
  return validateProposals(file, context);
}

function assertRefusedWith(change, ...expected) {
  const result = check(change);
  assert.equal(result.ok, false, `expected a refusal. Wanted: ${expected.join(' | ')}`);
  assert.deepEqual(result.errors, expected);
}

function assertAccepted(change) {
  assert.deepEqual(check(change), { ok: true, errors: [] });
}

const personA = file => file.people[PERSON_A];
const personB = file => file.people[PERSON_B];
const A_PATH = `people.${PERSON_A}`;
const B_PATH = `people.${PERSON_B}`;
const NOT_IN_SOURCES = 'not found in this person\'s proposed transcripts, role or company';

test('a valid file passes', () => {
  assert.equal(PROPOSALS_SCHEMA_VERSION, 1);
  assert.deepEqual(validateProposals(validFile(), validContext()), { ok: true, errors: [] });
});

test('validateProposals does not change the file or the context it is given', () => {
  const file = validFile();
  const context = validContext();
  file.people[PERSON_A].clips[0].title = `${'x'.repeat(95)}`;
  const fileBefore = structuredClone(file);
  const contextBefore = structuredClone(context);
  assert.equal(validateProposals(file, context).ok, false);
  assert.deepEqual(file, fileBefore);
  assert.deepEqual(context, contextBefore);
});

// --- the shape ------------------------------------------------------------

test('an unknown key is refused at every level', () => {
  assertRefusedWith(file => { file.surprise = 1; }, 'surprise: unknown key');
  // A key that does not look like a field name is not copied into the message.
  for (const odd of ['has space', 'text: with punctuation!', 'x'.repeat(41), '', '1starts_with_a_digit']) {
    assertRefusedWith(file => { personA(file)[odd] = 1; }, `${A_PATH}.(unusual key): unknown key`);
  }
  assertAccepted(() => {});
  assertRefusedWith(file => { personA(file).extra = 1; }, `${A_PATH}.extra: unknown key`);
  assertRefusedWith(file => { personA(file).clips[1].extra = 1; }, `${A_PATH}.clips[1].extra: unknown key`);
  assertRefusedWith(file => { personA(file).lead_quote.extra = 1; }, `${A_PATH}.lead_quote.extra: unknown key`);
  assertRefusedWith(file => { personB(file).clips[0].topicId = TOPIC_ONE; }, `${B_PATH}.clips[0].topicId: unknown key`);
});

test('every key in the schema is required', () => {
  assertRefusedWith(file => { delete file.schema_version; }, 'schema_version: missing');
  assertRefusedWith(file => { delete file.batch_id; }, 'batch_id: missing');
  assertRefusedWith(file => { delete file.people; }, 'people: missing');
  assertRefusedWith(file => { delete personA(file).bio; }, `${A_PATH}.bio: missing`);
  assertRefusedWith(file => { delete personA(file).lead_quote; }, `${A_PATH}.lead_quote: missing`);
  assertRefusedWith(file => { delete personA(file).clips[0].title; }, `${A_PATH}.clips[0].title: missing`);
  assertRefusedWith(file => { delete personA(file).clips[0].topic_id; }, `${A_PATH}.clips[0].topic_id: missing`);
  assertRefusedWith(file => { delete personA(file).lead_quote.text; }, `${A_PATH}.lead_quote.text: missing`);
  const noClips = check(file => { delete personA(file).clips; });
  assert.ok(noClips.errors.includes(`${A_PATH}.clips: missing`));
  const noFormat = check(file => { delete personA(file).clips[0].format_id; });
  assert.ok(noFormat.errors.includes(`${A_PATH}.clips[0].format_id: missing`));
});

test('the file, each person, each clip and the lead quote must be objects, and clips a list', () => {
  for (const bad of [null, [], 'text', 7, undefined]) {
    assert.deepEqual(validateProposals(bad, validContext()), { ok: false, errors: ['(top level): not an object'] });
  }
  assertRefusedWith(file => { file.people = []; }, 'people: not an object');
  assert.ok(check(file => { personA(file).clips = {}; }).errors.includes(`${A_PATH}.clips: not a list`));
  assert.ok(check(file => { personA(file).clips[1] = 'x'; }).errors.includes(`${A_PATH}.clips[1]: not an object`));
  assertRefusedWith(file => { personA(file).lead_quote = 'x'; }, `${A_PATH}.lead_quote: not an object`);
  const person = check(file => { file.people[PERSON_A] = null; });
  assert.deepEqual(person.errors, [`${A_PATH}: not an object`]);
});

test('schema_version must be 1', () => {
  for (const bad of [0, 2, '1', null, true, 1.5]) {
    assertRefusedWith(file => { file.schema_version = bad; }, 'schema_version: must be 1');
  }
});

test('batch_id must be filled-in text', () => {
  assertRefusedWith(file => { file.batch_id = ''; }, 'batch_id: empty');
  assertRefusedWith(file => { file.batch_id = '   '; }, 'batch_id: empty');
  for (const bad of [5, null, [], {}]) assertRefusedWith(file => { file.batch_id = bad; }, 'batch_id: not text');
});

test('a person key must be a lower-case uuid, and a key that is not one is named by position', () => {
  const shouted = PERSON_A.toUpperCase();
  const result = check(file => { file.people[shouted] = { clips: [], lead_quote: { format_id: 'x', text: 'x' }, bio: null }; });
  assert.ok(result.errors.includes('people.(person 3): participant id is not a uuid'));
  assert.ok(!result.errors.join('\n').includes(shouted), 'a key that is not a lower-case uuid is not copied into an error');
  const named = check(file => { file.people['Sample Person'] = personB(file); delete file.people[PERSON_B]; });
  assert.ok(named.errors.includes('people.(person 2): participant id is not a uuid'));
  assert.ok(!named.errors.join('\n').includes('Sample'), 'a name used as a key is not copied into an error');
  assert.equal(named.ok, false);
  // The mistakes inside that person are still found, under the same position.
  assert.ok(named.errors.some(error => error.startsWith('people.(person 2).clips[0].format_id: ')));
});

// --- clips ----------------------------------------------------------------

test('each clip error starts with its path, in the form the brief gives', () => {
  assertRefusedWith(file => { personA(file).clips[2].title = 'x'.repeat(91); }, `${A_PATH}.clips[2].title: too long`);
});

test('fewer than three clips is allowed only when the person has fewer than three', () => {
  // A has four clips, so proposing two or one is refused and three is fine.
  assertRefusedWith(file => { personA(file).clips.pop(); }, `${A_PATH}.clips: must have between 3 and 6 clips`);
  assertRefusedWith(file => {
    personA(file).clips = [personA(file).clips[1]];
    personA(file).bio = null;
  }, `${A_PATH}.clips: must have between 3 and 6 clips`);
  assertAccepted(() => {});
  // B has two clips, so two is fine and one is refused.
  assertRefusedWith(file => { personB(file).clips.shift(); }, `${B_PATH}.clips: must have between 2 and 6 clips`);
  // A person with one clip may propose just that one, and not none.
  const lonely = (file, context) => {
    context.clipOwners['fmt-c1'] = PERSON_C;
    context.transcripts['fmt-c1'] = 'Nobody warned me how loud a bakery gets at five in the morning.';
    context.profiles[PERSON_C] = null;
    file.people[PERSON_C] = {
      clips: [{ format_id: 'fmt-c1', title: 'Five in the morning', topic_id: null }],
      lead_quote: { format_id: 'fmt-c1', text: 'how loud a bakery gets at five' },
      bio: null,
    };
  };
  assertAccepted(lonely);
  assertRefusedWith((file, context) => {
    lonely(file, context);
    file.people[PERSON_C].clips = [];
  }, `people.${PERSON_C}.clips: must have between 1 and 6 clips`, `people.${PERSON_C}.lead_quote.format_id: not one of this person's proposed clips`);
});

test('a person may propose at most six clips', () => {
  const crowd = count => (file, context) => {
    const clips = [];
    for (let index = 1; index <= 8; index += 1) {
      context.clipOwners[`fmt-d${index}`] = PERSON_D;
      context.transcripts[`fmt-d${index}`] = `Clip number ${index} says something worth hearing today.`;
    }
    for (let index = 1; index <= count; index += 1) clips.push({ format_id: `fmt-d${index}`, title: `Clip ${index}`, topic_id: null });
    context.profiles[PERSON_D] = null;
    file.people[PERSON_D] = { clips, lead_quote: { format_id: 'fmt-d1', text: 'says something worth hearing today' }, bio: null };
  };
  assertAccepted(crowd(6));
  assertAccepted(crowd(3));
  assertRefusedWith(crowd(7), `people.${PERSON_D}.clips: must have between 3 and 6 clips`);
  assertRefusedWith(crowd(8), `people.${PERSON_D}.clips: must have between 3 and 6 clips`);
  assertRefusedWith(crowd(2), `people.${PERSON_D}.clips: must have between 3 and 6 clips`);
});

// --- clips the owner can swap in ------------------------------------------

const alternateA = (change = {}) => file => {
  personA(file).alternates = [{ format_id: 'fmt-a4', title: 'A second shop', topic_id: TOPIC_ONE, ...change }];
};

test('alternates are optional, and may list a person\'s other clips for a swap', () => {
  assertAccepted(() => {});
  assertAccepted(alternateA());
  assertAccepted(file => { personA(file).alternates = []; });
});

test('an alternate gets the same checks as a proposed clip', () => {
  assertRefusedWith(alternateA({ title: 'x'.repeat(91) }), `${A_PATH}.alternates[0].title: too long`);
  assertRefusedWith(alternateA({ title: 'Em \u{2014} dash' }), `${A_PATH}.alternates[0].title: has an em or en dash`);
  assertRefusedWith(alternateA({ topic_id: 'b0000000-0000-4000-8000-0000000000ff' }), `${A_PATH}.alternates[0].topic_id: not null or a known topic`);
  assertRefusedWith(alternateA({ extra: 1 }), `${A_PATH}.alternates[0].extra: unknown key`);
  assertRefusedWith(alternateA({ format_id: 'fmt-a1' }), `${A_PATH}.alternates[0].format_id: already used at ${A_PATH}.clips[0].format_id`);
  assertRefusedWith(
    alternateA({ format_id: 'fmt-b1' }),
    `${A_PATH}.alternates[0].format_id: not one of this person's clips`,
    `${B_PATH}.clips[0].format_id: already used at ${A_PATH}.alternates[0].format_id`,
  );
  assertRefusedWith((file, context) => {
    alternateA()(file);
    delete context.transcripts['fmt-a4'];
  }, `${A_PATH}.alternates[0].format_id: the clip has no transcript`);
  const missing = check(file => {
    alternateA()(file);
    delete personA(file).alternates[0].title;
  });
  assert.deepEqual(missing.errors, [`${A_PATH}.alternates[0].title: missing`]);
});

test('alternates must be a list of objects', () => {
  for (const bad of [{}, null, 'fmt-a4', 4]) {
    assertRefusedWith(file => { personA(file).alternates = bad; }, `${A_PATH}.alternates: not a list`);
  }
  assertRefusedWith(file => { personA(file).alternates = ['fmt-a4']; }, `${A_PATH}.alternates[0]: not an object`);
});

test('alternates do not count toward the clips proposed, and have no limit of their own', () => {
  assertRefusedWith(file => {
    const moved = personA(file).clips.pop();
    personA(file).alternates = [moved, { format_id: 'fmt-a4', title: 'A second shop', topic_id: null }];
  }, `${A_PATH}.clips: must have between 3 and 6 clips`);
  assertAccepted((file, context) => {
    const clip = index => ({ format_id: `fmt-d${index}`, title: `Clip ${index}`, topic_id: null });
    for (let index = 1; index <= 9; index += 1) {
      context.clipOwners[`fmt-d${index}`] = PERSON_D;
      context.transcripts[`fmt-d${index}`] = `Clip number ${index} says something worth hearing today.`;
    }
    context.profiles[PERSON_D] = null;
    file.people[PERSON_D] = {
      clips: [1, 2, 3].map(clip),
      alternates: [4, 5, 6, 7, 8, 9].map(clip),
      lead_quote: { format_id: 'fmt-d1', text: 'says something worth hearing today' },
      bio: null,
    };
  });
});

test('an alternate is not a source for the lead quote or the bio', () => {
  assertRefusedWith(file => {
    alternateA()(file);
    personA(file).lead_quote = { format_id: 'fmt-a4', text: 'open a second shop' };
  }, `${A_PATH}.lead_quote.format_id: not one of this person's proposed clips`);
  // "Willow Street" is only in the alternate's transcript.
  assertRefusedWith(file => {
    alternateA()(file);
    personA(file).bio = 'Founder of Corner Loaf Bakery, opening a second shop on Willow Street.';
  }, `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
});

test('a lead quote of null proposes nothing new, and must still be given', () => {
  assertAccepted(file => { personA(file).lead_quote = null; });
  assertAccepted(file => {
    personA(file).lead_quote = null;
    personB(file).lead_quote = null;
  });
  assertRefusedWith(file => { delete personA(file).lead_quote; }, `${A_PATH}.lead_quote: missing`);
  assertRefusedWith(file => { personA(file).lead_quote = 'none'; }, `${A_PATH}.lead_quote: not an object`);
});

test('a person with no clips of their own cannot have a lead quote', () => {
  const result = check(file => {
    file.people[PERSON_D] = { clips: [], lead_quote: { format_id: 'fmt-a1', text: 'We started a small bakery' }, bio: null };
  });
  assert.deepEqual(result.errors, [`people.${PERSON_D}.lead_quote.format_id: not one of this person's proposed clips`]);
});

test('each format id appears once in the whole file', () => {
  assertRefusedWith(
    file => { personA(file).clips[2].format_id = 'fmt-a1'; },
    `${A_PATH}.clips[2].format_id: already used at ${A_PATH}.clips[0].format_id`,
  );
  assertRefusedWith(
    file => { personB(file).clips[0].format_id = 'fmt-a1'; },
    `${B_PATH}.clips[0].format_id: already used at ${A_PATH}.clips[0].format_id`,
    `${B_PATH}.clips[0].format_id: not one of this person's clips`,
  );
});

test('a clip must belong to that person according to clipOwners', () => {
  assertRefusedWith(
    file => { personA(file).clips[2].format_id = 'fmt-b1'; },
    `${A_PATH}.clips[2].format_id: not one of this person's clips`,
    `${B_PATH}.clips[0].format_id: already used at ${A_PATH}.clips[2].format_id`,
  );
  assertRefusedWith(
    file => { personA(file).clips[2].format_id = 'fmt-nobody-owns-this'; },
    `${A_PATH}.clips[2].format_id: not one of this person's clips`,
    `${A_PATH}.clips[2].format_id: the clip has no transcript`,
  );
  // Now A has three clips and B has three, and B proposes only two of them.
  assertRefusedWith(
    (file, context) => { context.clipOwners['fmt-a3'] = PERSON_B; },
    `${A_PATH}.clips[2].format_id: not one of this person's clips`,
    `${B_PATH}.clips: must have between 3 and 6 clips`,
  );
});

test('a clip must have a transcript that is not empty', () => {
  assertRefusedWith((file, context) => { context.transcripts['fmt-a3'] = ''; }, `${A_PATH}.clips[2].format_id: the clip has no transcript`);
  assertRefusedWith((file, context) => { context.transcripts['fmt-a3'] = ' \n\t '; }, `${A_PATH}.clips[2].format_id: the clip has no transcript`);
  assertRefusedWith((file, context) => { delete context.transcripts['fmt-a3']; }, `${A_PATH}.clips[2].format_id: the clip has no transcript`);
  assertRefusedWith((file, context) => { context.transcripts['fmt-a3'] = null; }, `${A_PATH}.clips[2].format_id: the clip has no transcript`);
});

test('a format id must be text', () => {
  assertRefusedWith(file => { personA(file).clips[2].format_id = 5; }, `${A_PATH}.clips[2].format_id: not text`);
  assertRefusedWith(file => { personA(file).clips[2].format_id = '  '; }, `${A_PATH}.clips[2].format_id: empty`);
});

test('a format id such as constructor is looked up as data, never on the prototype', () => {
  const result = check((file, context) => {
    personA(file).clips[0].format_id = 'constructor';
    personA(file).clips[1].format_id = '__proto__';
    personA(file).clips[2].format_id = 'toString';
    context.transcripts = {};
  });
  assert.equal(result.ok, false);
  for (const index of [0, 1, 2]) assert.ok(result.errors.includes(`${A_PATH}.clips[${index}].format_id: not one of this person's clips`));
});

// --- titles and topics ----------------------------------------------------

test('a title is 1 to 90 characters, equal to its own trim, with no line break and no em or en dash', () => {
  const good = ['x', 'x'.repeat(90), 'Caf\u{E9} and bread', 'Well-known for bread', '\u{1F35E}'.repeat(90), 'Tabs\tinside are fine'];
  for (const title of good) assertAccepted(file => { personA(file).clips[0].title = title; });
  const bad = [
    ['', 'empty'],
    ['   ', 'empty'],
    [' Padded', 'has leading or trailing whitespace'],
    ['Padded ', 'has leading or trailing whitespace'],
    ['Padded\n', 'has leading or trailing whitespace'],
    ['x'.repeat(91), 'too long'],
    ['\u{1F35E}'.repeat(91), 'too long'],
    ['Line one\nLine two', 'has a line break'],
    ['Line one\r\nLine two', 'has a line break'],
    ['Line one\u{2028}Line two', 'has a line break'],
    ['Em \u{2014} dash', 'has an em or en dash'],
    ['En \u{2013} dash', 'has an em or en dash'],
    ['Dash\u{2014}', 'has an em or en dash'],
    [5, 'not text'],
    [null, 'not text'],
    [['x'], 'not text'],
  ];
  for (const [title, reason] of bad) {
    assertRefusedWith(file => { personA(file).clips[0].title = title; }, `${A_PATH}.clips[0].title: ${reason}`);
  }
});

test('a topic is null or one of the known topics', () => {
  assertAccepted(file => { personA(file).clips[0].topic_id = null; });
  assertAccepted(file => { personA(file).clips[0].topic_id = TOPIC_TWO; });
  for (const bad of ['b0000000-0000-4000-8000-0000000000ff', TOPIC_ONE.toUpperCase(), '', 5, undefined, {}, [TOPIC_ONE]]) {
    assertRefusedWith(file => { personA(file).clips[0].topic_id = bad; }, `${A_PATH}.clips[0].topic_id: not null or a known topic`);
  }
  assertRefusedWith((file, context) => { context.topics = []; }, `${A_PATH}.clips[0].topic_id: not null or a known topic`, `${A_PATH}.clips[2].topic_id: not null or a known topic`);
});

// --- the lead quote -------------------------------------------------------

const quoteOn = (formatId, text) => file => { personA(file).lead_quote = { format_id: formatId, text }; };
// Replaces the transcript of clip a3, which the bio does not draw on, and quotes from it.
const quoteFromA3 = (transcript, text) => (file, context) => {
  context.transcripts['fmt-a3'] = transcript;
  quoteOn('fmt-a3', text)(file);
};
const NOT_IN_TRANSCRIPT = `${A_PATH}.lead_quote.text: not word for word in the transcript of its clip`;

test('a lead quote that is not in the transcript is refused', () => {
  assertRefusedWith(quoteOn('fmt-a1', 'Customers kept asking for sourdough bread please'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteOn('fmt-a2', 'We started a small bakery in Quarry Hill'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteOn('fmt-a1', 'Customers kept asking for gluten free bread'));
});

test('a lead quote may sit anywhere in the transcript, across sentences and punctuation', () => {
  assertAccepted(quoteOn('fmt-a1', 'Customers kept asking for gluten free bread, so we learned how to bake it.'));
  assertAccepted(quoteOn('fmt-a1', 'in 2019. Customers kept asking for gluten free bread'));
  assertAccepted(quoteOn('fmt-a1', 'We started a small bakery in Quarry Hill in 2019. Customers kept asking for gluten free bread, so we learned how to bake it. I don\'t think anyone expected the line out the door.'));
});

test('curly and straight quotes match each other, in either direction', () => {
  assertAccepted(quoteFromA3(
    'She said \u{201C}we never close early\u{201D} and I don\u{2019}t doubt it.',
    'said "we never close early" and I don\'t doubt it',
  ));
  assertAccepted(quoteFromA3(
    'She said "we never close early" and I don\'t doubt it.',
    'said \u{201C}we never close early\u{201D} and I don\u{2019}t doubt it',
  ));
  assertAccepted(quoteFromA3(
    'The owner\u{2018}s \u{2018}old oven\u{2019} still works fine.',
    'owner\'s \'old oven\' still works fine',
  ));
});

test('line breaks and runs of spaces in the transcript, or in the quote, still match', () => {
  const transcript = 'We opened at six.\nBy seven the line\n  was out the door.\r\nNobody   minded.';
  assertAccepted(quoteFromA3(transcript, 'By seven the line was out the door'));
  assertAccepted(quoteFromA3(transcript, 'By seven   the line\nwas out the door'));
  assertAccepted(quoteFromA3(transcript, '  out the door. Nobody minded  '));
  assertAccepted(quoteFromA3('one two three four five', 'one\ttwo\u{A0}three\n\nfour'));
});

test('punctuation must match exactly; capital letters may differ', () => {
  const transcript = 'Customers kept asking for gluten free bread, so we learned how to bake it.';
  assertAccepted(quoteFromA3(transcript, 'Customers kept asking for gluten free bread, so we learned'));
  // Captions capitalize unevenly, and a quote that starts mid-sentence starts with a capital.
  assertAccepted(quoteFromA3(transcript, 'customers kept asking for gluten free bread'));
  assertAccepted(quoteFromA3(transcript, 'CUSTOMERS KEPT ASKING FOR GLUTEN FREE BREAD'));
  assertAccepted(quoteFromA3(transcript, 'So we learned how to bake it.'));
  assertRefusedWith(quoteFromA3(transcript, 'Customers kept asking for gluten-free bread'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'Customers kept asking for gluten free bread so we learned'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'Customers kept asking for gluten free bread, so we learned how to bake it!'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'Customers kept asking, for gluten free bread'), NOT_IN_TRANSCRIPT);
});

test('a quote that starts in the middle of a word is refused', () => {
  const transcript = 'We believe in community first. I don\'t know what we don\'t know yet today.';
  assertAccepted(quoteFromA3(transcript, 'We believe in community first'));
  assertRefusedWith(quoteFromA3(transcript, 'lieve in community first'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'e believe in community first'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'ommunity first. I don\'t know'), NOT_IN_TRANSCRIPT);
  // The part of "don't" after the apostrophe is not a word of its own.
  assertRefusedWith(quoteFromA3(transcript, 't know yet today'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteFromA3(transcript, 'know what we don\'t know yet today'));
});

test('a quote that ends in the middle of a word is refused', () => {
  const transcript = 'We believe in community first. I don\'t know what we don\'t know yet today.';
  assertRefusedWith(quoteFromA3(transcript, 'We believe in commun'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'We believe in community fir'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'know what we don'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'I don\'t know what we don\'t know yet toda'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteFromA3(transcript, 'I don\'t know what we don\'t know yet today'));
});

test('a quote may start after a quote mark or end before punctuation', () => {
  const transcript = 'He said "we open at six" and meant it. (Really, we did.)';
  assertAccepted(quoteFromA3(transcript, 'we open at six'));
  assertAccepted(quoteFromA3(transcript, '"we open at six" and meant'));
  assertAccepted(quoteFromA3(transcript, 'six" and meant it'));
  assertAccepted(quoteFromA3(transcript, 'meant it. (Really, we did'));
  assertAccepted(quoteFromA3(transcript, 'it. (Really, we did.)'));
});

test('a quote with letters, digits and symbols is matched word for word, and nothing in it is a pattern', () => {
  const transcript = 'Why does it matter? (Because people do.) Honestly, [that] is $5 + 5 * 2 = 15 or a|b.';
  assertAccepted(quoteFromA3(transcript, 'Why does it matter? (Because people do.)'));
  assertRefusedWith(quoteFromA3(transcript, 'Why does it matter (Because people do.)'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteFromA3(transcript, 'Honestly, [that] is $5 + 5 * 2 = 15 or a|b'));
  assertRefusedWith(quoteFromA3(transcript, 'Honestly, .* is $5 + 5'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3(transcript, 'Why does it matte. (Because'), NOT_IN_TRANSCRIPT);
  // A dot in a quote is a dot, not "any letter".
  assertRefusedWith(quoteFromA3('one two three four five', 'one tw. three four'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteFromA3('one two three four five', 'one two three four'));
});

test('word boundaries work for accented letters and digits too', () => {
  assertRefusedWith(quoteFromA3('The caf\u{E9}teria food is great every day.', 'teria food is great every day'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteFromA3('The caf\u{E9} owners know the neighborhood well.', 'owners know the neighborhood well'));
  assertAccepted(quoteFromA3('The caf\u{E9} owners know the neighborhood well.', 'The caf\u{E9} owners know'));
  assertRefusedWith(quoteFromA3('Yesterday we served 2019 customers in total.', '019 customers in total'), NOT_IN_TRANSCRIPT);
  assertRefusedWith(quoteFromA3('Yesterday we served 2019 customers in total.', 'Yesterday we served 201'), NOT_IN_TRANSCRIPT);
  assertAccepted(quoteFromA3('Yesterday we served 2019 customers in total.', 'Yesterday we served 2019 customers'));
});

test('a lead quote has at least four words and at most 280 characters', () => {
  assertRefusedWith(quoteOn('fmt-a2', 'A good team'), `${A_PATH}.lead_quote.text: fewer than 4 words`);
  assertAccepted(quoteOn('fmt-a2', 'A good team is'));
  assertAccepted(quoteOn('fmt-a2', 'hardest lesson was hiring'));
  // A mark by itself is not a word.
  assertRefusedWith(quoteFromA3('one two - - three', 'one two - - three'), `${A_PATH}.lead_quote.text: fewer than 4 words`);

  const quote280 = `${'abcd '.repeat(55)}efghi`;
  const quote281 = `${'abcd '.repeat(55)}efghij`;
  assert.equal(quote280.length, 280);
  assert.equal(quote281.length, 281);
  assertAccepted(quoteFromA3(quote280, quote280));
  assertRefusedWith(quoteFromA3(quote281, quote281), `${A_PATH}.lead_quote.text: too long`);
  // Characters are counted as a person counts them, so an emoji counts as one, not two.
  const bread = `${'ab\u{1F35E} '.repeat(69)}ab\u{1F35E}`;
  assert.equal(Array.from(bread).length, 279);
  assert.ok(bread.length > 280, 'longer than 280 when counted in UTF-16 units');
  assertAccepted(quoteFromA3(bread, bread));
  const tooMuchBread = `${'ab\u{1F35E} '.repeat(70)}ab\u{1F35E}`;
  assert.equal(Array.from(tooMuchBread).length, 283);
  assertRefusedWith(quoteFromA3(tooMuchBread, tooMuchBread), `${A_PATH}.lead_quote.text: too long`);
});

test('a lead quote text must be text that is not empty', () => {
  assertRefusedWith(quoteOn('fmt-a2', ''), `${A_PATH}.lead_quote.text: empty`);
  assertRefusedWith(quoteOn('fmt-a2', '  \n '), `${A_PATH}.lead_quote.text: empty`);
  for (const bad of [5, null, ['x'], {}]) assertRefusedWith(quoteOn('fmt-a2', bad), `${A_PATH}.lead_quote.text: not text`);
});

test('a lead quote must come from one of that person\'s proposed clips', () => {
  // fmt-a4 is theirs but not proposed. fmt-b1 is someone else's. The last one is nobody's.
  for (const formatId of ['fmt-a4', 'fmt-b1', 'fmt-nobody']) {
    assertRefusedWith(quoteOn(formatId, 'We started a small bakery'), `${A_PATH}.lead_quote.format_id: not one of this person's proposed clips`);
  }
  assertRefusedWith(quoteOn(5, 'We started a small bakery'), `${A_PATH}.lead_quote.format_id: not text`);
  // The quote is looked for in the transcript of the clip it names, and nowhere else.
  assertRefusedWith(quoteOn('fmt-a3', 'A good team is built one person at a time'), NOT_IN_TRANSCRIPT);
});

// --- the quotes on the page -----------------------------------------------

const quotesOf = (...quotes) => file => { personA(file).quotes = quotes; };
const Q_PATH = `${A_PATH}.quotes`;

test('quotes may come from the person\'s proposed clips and alternates, in any number up to 8', () => {
  assertAccepted(quotesOf());
  assertAccepted(quotesOf(
    { format_id: 'fmt-a1', text: 'Customers kept asking for gluten free bread' },
    { format_id: 'fmt-a2', text: 'A good team is built one person at a time' },
  ));
  // An alternate is a source for a quote, though not for the lead quote.
  assertAccepted(file => {
    personA(file).alternates = [{ format_id: 'fmt-a4', title: 'A second shop', topic_id: null }];
    quotesOf({ format_id: 'fmt-a4', text: 'open a second shop on Willow Street' })(file);
  });
  assertRefusedWith(quotesOf({ format_id: 'fmt-a4', text: 'open a second shop on Willow Street' }),
    `${Q_PATH}[0].format_id: not one of this person's proposed clips or alternates`);
  assertRefusedWith(quotesOf({ format_id: 'fmt-b1', text: 'patience is a skill you can practice' }),
    `${Q_PATH}[0].format_id: not one of this person's proposed clips or alternates`);
  const nine = Array.from({ length: 9 }, (_, i) => ({ format_id: 'fmt-a1', text: ['We started a small bakery', 'started a small bakery in', 'a small bakery in Quarry', 'small bakery in Quarry Hill', 'bakery in Quarry Hill in', 'in Quarry Hill in 2019', 'Quarry Hill in 2019. Customers', 'Hill in 2019. Customers kept', 'in 2019. Customers kept asking'][i] }));
  assertAccepted(quotesOf(...nine.slice(0, 8)));
  assertRefusedWith(quotesOf(...nine), `${Q_PATH}: at most 8 quotes`);
  assertRefusedWith(file => { personA(file).quotes = 'quotes'; }, `${Q_PATH}: not a list`);
});

test('each quote is word for word, 4 or more words, at most 280 characters, and written as it will show', () => {
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1', text: 'Customers kept asking for sourdough bread' }),
    `${Q_PATH}[0].text: not word for word in the transcript of its clip`);
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1', text: 'We started a' }), `${Q_PATH}[0].text: fewer than 4 words`);
  assertAccepted(quotesOf({ format_id: 'fmt-a1', text: 'So we learned how to bake it.' }));
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1', text: ' we learned how to bake it' }), `${Q_PATH}[0].text: has leading or trailing whitespace`);
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1', text: 'we learned how\nto bake it' }), `${Q_PATH}[0].text: has a line break`);
  assertRefusedWith((file, context) => {
    context.transcripts['fmt-a3'] = 'Flour comes Tuesday \u{2014} every single week, rain or shine.';
    quotesOf({ format_id: 'fmt-a3', text: 'Flour comes Tuesday \u{2014} every single week' })(file);
  }, `${Q_PATH}[0].text: has an em or en dash`);
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1', text: '' }), `${Q_PATH}[0].text: empty`);
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1' }), `${Q_PATH}[0].text: missing`);
  assertRefusedWith(quotesOf({ format_id: 'fmt-a1', text: 'We started a small bakery', note: 'x' }), `${Q_PATH}[0].note: unknown key`);
});

test('the same words appear once among a person\'s quotes, and the lead quote may be one of them', () => {
  assertRefusedWith(quotesOf(
    { format_id: 'fmt-a1', text: 'We started a small bakery' },
    { format_id: 'fmt-a1', text: 'we started a   small bakery' },
  ), `${Q_PATH}[1].text: the same words as ${Q_PATH}[0].text`);
  assertAccepted(quotesOf(
    { format_id: 'fmt-a1', text: 'We started a small bakery' },
    { format_id: 'fmt-a2', text: 'A good team is built one person at a time' },
  ));
});

// --- role, company and LinkedIn -------------------------------------------

test('a role or company in the file stands in for the portal\'s, and is plain text of up to 120 characters or null', () => {
  // The bio is left out here: it may draw on the role and company, which these change.
  const profileOf = (field, value) => file => { personA(file)[field] = value; personA(file).bio = null; };
  assertAccepted(file => { profileOf('role', 'Owner')(file); personA(file).company = null; });
  assertAccepted(profileOf('role', 'x'.repeat(120)));
  assertRefusedWith(profileOf('role', 'x'.repeat(121)), `${A_PATH}.role: too long`);
  assertRefusedWith(profileOf('company', ''), `${A_PATH}.company: empty`);
  assertRefusedWith(profileOf('company', 'Corner Loaf '), `${A_PATH}.company: has leading or trailing whitespace`);
  assertRefusedWith(profileOf('role', 'Owner\nBaker'), `${A_PATH}.role: has a line break`);
  assertRefusedWith(profileOf('role', 'Owner \u{2013} Baker'), `${A_PATH}.role: has an em or en dash`);
  assertRefusedWith(profileOf('role', 5), `${A_PATH}.role: not text or null`);
  // The bio may draw on the role and company in the file, in place of the portal's.
  const bio = 'Head Baker at Willow Loaves.';
  assertRefusedWith(file => { personA(file).bio = bio; }, `${A_PATH}.bio: 3 capitalized words ${NOT_IN_SOURCES}`);
  assertAccepted(file => { personA(file).bio = bio; personA(file).role = 'Head Baker'; personA(file).company = 'Willow Loaves'; });
  assertRefusedWith(file => { personA(file).bio = 'Founder of Corner Loaf Bakery.'; personA(file).company = null; }, `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
});

test('a LinkedIn address has the form the site\'s other profiles use', () => {
  assertAccepted(file => { personA(file).linkedin_url = 'https://www.linkedin.com/in/corner-loaf_baker2'; });
  for (const bad of [
    'https://linkedin.com/in/cornerloaf', 'http://www.linkedin.com/in/cornerloaf', 'https://www.linkedin.com/in/cornerloaf/',
    'https://www.linkedin.com/company/cornerloaf', 'https://www.linkedin.com/in/cl', 'https://www.linkedin.com/in/corner loaf',
    'https://www.linkedin.com.example.com/in/cornerloaf', 'https://www.linkedin.com/in/cornerloaf?trk=x', 'javascript:alert(1)',
  ]) {
    assertRefusedWith(file => { personA(file).linkedin_url = bad; }, `${A_PATH}.linkedin_url: not a LinkedIn profile address of the form https://www.linkedin.com/in/<name>`);
  }
  assertRefusedWith(file => { personA(file).linkedin_url = null; }, `${A_PATH}.linkedin_url: not text`);
});

// --- the bio --------------------------------------------------------------

const bioOf = text => file => { personA(file).bio = text; };

test('a bio may be null', () => {
  assertAccepted(bioOf(null));
});

test('a bio that draws on the proposed transcripts, the role and the company passes', () => {
  assertAccepted(bioOf('Founder of Corner Loaf Bakery, who learned to hire slowly. Started in 2019.'));
  assertAccepted(bioOf('Works as a Founder.'));
  assertAccepted(bioOf('Buys flour from Harbor Mill every week.'));
  assertAccepted(bioOf('Hires slowly and bakes gluten free bread.'));
});

test('a bio with a number that is not in the sources is refused', () => {
  assertRefusedWith(bioOf('Founder of Corner Loaf Bakery for 25 years.'), `${A_PATH}.bio: 1 number ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Opened 3 shops in 2022 with 40 staff.'), `${A_PATH}.bio: 3 numbers ${NOT_IN_SOURCES}`);
  // A number must appear as the whole number: 20 is not in 2019, and 201 is not either.
  assertRefusedWith(bioOf('Baking for 20 years.'), `${A_PATH}.bio: 1 number ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Opened in 201.'), `${A_PATH}.bio: 1 number ${NOT_IN_SOURCES}`);
  assertAccepted(bioOf('Opened in 2019 and again in 2019.'));
});

test('a number in the role or company counts as being in the sources', () => {
  assertAccepted(file => { personB(file).bio = 'Teacher at Eastside Academy 42.'; });
  assertRefusedWith(file => { personB(file).bio = 'Teacher at Eastside Academy 43.'; }, `${B_PATH}.bio: 1 number ${NOT_IN_SOURCES}`);
});

test('a bio with a capitalized name that is not in the sources is refused', () => {
  assertRefusedWith(bioOf('Founder of Corner Loaf Bakery, working with Zephyr Labs.'), `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Founder who trained in Cincinnati.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Founder, born in Zephyr, raised in Zephyr.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Founder of Corner Loaf Bakery (Zephyr branch).'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Founder and CEO.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
});

test('a capitalized word is fine when it is in the transcripts, the role or the company, ignoring case', () => {
  assertAccepted(bioOf('Founder of CORNER LOAF BAKERY.'));
  assertAccepted(bioOf('Founder of corner loaf Bakery.'));
  assertAccepted(bioOf('Supplied by Harbor Mill and Tuesday deliveries.'));
  assertAccepted(bioOf('Founder of Corner Loaf Bakery\'s kitchen.'));
  assertAccepted(bioOf('Founder of Corner\u{2019}s Loaf Bakery.'));
  assertAccepted(bioOf('Founder of Corner-Loaf Bakery.'));
});

test('the first word of a sentence, and the word I, need not be in the sources', () => {
  assertAccepted(bioOf('Zephyr is a baker.'));
  assertAccepted(bioOf('Baker. Zephyr taught her. Quill helped!'));
  assertAccepted(bioOf('Why bake? Because bread is good. Hmm... Quill agrees.'));
  assertAccepted(bioOf('"Quote" starts here. (Zephyr) starts too.'));
  assertAccepted(bioOf('A founder who says I learned to hire slowly. I think so.'));
  assertAccepted(bioOf('I\'m a founder and I\'d say so.'));
  // The same words in the middle of a sentence are checked.
  assertRefusedWith(bioOf('A baker named Zephyr.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Why bake? Because Zephyr asked.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Baker; Zephyr taught her'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
});

test('the full stop after a title such as Dr does not make the next word the start of a sentence', () => {
  assertRefusedWith(bioOf('Dr. Zephyr founded a bakery.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Baker. Mr. Zephyr taught her.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  assertAccepted(bioOf('Baker. Zephyr taught her.'));
});

test('a bio draws only on that person\'s proposed clips, not on someone else\'s or on clips left out', () => {
  // Eastside Academy is in B's profile, and Willow Street is in A's clip a4, which A did not propose.
  assertRefusedWith(bioOf('Founder, formerly at Eastside Academy.'), `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
  assertRefusedWith(bioOf('Founder, planning a shop on Willow Street.'), `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
  assertAccepted(file => {
    personA(file).clips.push({ format_id: 'fmt-a4', title: 'Next year', topic_id: null });
    personA(file).bio = 'Founder, planning a shop on Willow Street.';
  });
  // Teaching is in B's transcript. It is not in A's.
  assertRefusedWith(bioOf('Founder who loves Teaching.'), `${A_PATH}.bio: 1 capitalized word ${NOT_IN_SOURCES}`);
  // A person without a profile has only the transcripts to draw on. Bakery is in A's own
  // transcripts, so only Corner and Loaf are left without a source.
  assertRefusedWith((file, context) => { context.profiles[PERSON_A] = null; }, `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
  assertRefusedWith((file, context) => { delete context.profiles[PERSON_A]; }, `${A_PATH}.bio: 2 capitalized words ${NOT_IN_SOURCES}`);
});

test('a bio is 1 to 400 characters', () => {
  assertAccepted(bioOf('a'.repeat(400)));
  assertRefusedWith(bioOf('a'.repeat(401)), `${A_PATH}.bio: too long`);
  assertAccepted(bioOf('\u{1F35E}'.repeat(400)));
  assertRefusedWith(bioOf('\u{1F35E}'.repeat(401)), `${A_PATH}.bio: too long`);
  assertAccepted(bioOf('a'));
  assertRefusedWith(bioOf(''), `${A_PATH}.bio: empty`);
  assertRefusedWith(bioOf('   '), `${A_PATH}.bio: empty`);
  for (const bad of [5, true, [], {}]) assertRefusedWith(bioOf(bad), `${A_PATH}.bio: not text or null`);
});

test('a bio may not have an em dash or an en dash', () => {
  assertRefusedWith(bioOf('Founder \u{2014} baker.'), `${A_PATH}.bio: has an em or en dash`);
  assertRefusedWith(bioOf('Founder \u{2013} baker.'), `${A_PATH}.bio: has an em or en dash`);
  assertAccepted(bioOf('Founder - baker, hyphen-free? no, hyphens are fine.'));
});

// --- what an error may say ------------------------------------------------

test('no error message contains transcript text, a title, a quote, a bio or any other value from the file', () => {
  const context = {
    transcripts: {
      'fmt-a1': 'zorblax quibbleton frumious snickerdoodle wumpus',
      'fmt-a2': 'gribblesnort mumblecrunch flibbertigibbet yammering',
      'fmt-a3': 'blorptastic hoopleheimer zanzibarkle wunderkind',
    },
    clipOwners: { 'fmt-a1': PERSON_A, 'fmt-a2': PERSON_A, 'fmt-a3': PERSON_A, 'fmt-a4': PERSON_A, 'fmt-b1': PERSON_B },
    topics: [TOPIC_ONE],
    profiles: { [PERSON_A]: { role: 'Snorkelmaster', company: 'Gloopwhistle Industries' } },
  };
  const file = {
    schema_version: 2,
    batch_id: '',
    surprisekey: 'unknownvaluemarker',
    'oddkeymarker: here!': 1,
    people: {
      [PERSON_A]: {
        clips: [
          { format_id: 'fmt-a1', title: `Quibblebox\nTitleMarkerOne\u{2014}${'x'.repeat(95)}`, topic_id: 'topicmarkernotknown' },
          { format_id: 'fmt-b1', title: ' TitleMarkerTwo ', topic_id: TOPIC_TWO },
          { format_id: 'fmt-unknownmarker', title: 'TitleMarkerThree', topic_id: null },
          { format_id: 'fmt-a1', title: 5, topic_id: null, extramarker: 'extravaluemarker' },
        ],
        lead_quote: { format_id: 'fmt-a1', text: 'a snazzyquote that appears nowhere in quotemarker land at all' },
        bio: 'Founder at Nonexistentcorp with 987654 plumbuses and Mortimerson Wackadoodle \u{2014} truly.',
      },
      'Sample Person Marker': {
        clips: 'clipsmarker',
        lead_quote: { format_id: 'fmt-a2', text: 'x' },
        bio: 7,
      },
    },
  };
  const result = validateProposals(file, context);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 12, `expected many errors, got ${result.errors.length}`);

  const forbidden = new Set();
  const collect = value => {
    if (typeof value === 'string') {
      if (value.length >= 6) forbidden.add(value);
      for (const word of value.split(/[^\p{L}\p{N}]+/u)) if (word.length >= 5) forbidden.add(word);
    } else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(context.transcripts);
  collect(context.profiles[PERSON_A]);
  for (const person of Object.values(file.people)) collect(person);
  collect(file.surprisekey);
  // A key that is not a field name or a uuid is not a value to copy either.
  forbidden.add('Sample Person Marker');
  forbidden.add('oddkeymarker');
  // The ids that are used as keys, and the batch, schema and key names, are not values to hide.
  for (const keyOnly of [PERSON_A, PERSON_B, TOPIC_ONE, TOPIC_TWO]) forbidden.delete(keyOnly);
  assert.ok(forbidden.size > 40);
  for (const error of result.errors) {
    assert.equal(typeof error, 'string');
    for (const secret of forbidden) {
      assert.ok(!error.includes(secret), `an error repeats a value from the file: ${secret.slice(0, 30)}`);
    }
  }
});

test('no error repeats text even when a quote is nearly right', () => {
  const result = check((file, context) => {
    context.transcripts['fmt-a3'] = 'Distinctive transcript marker words appear right here';
    quoteOn('fmt-a3', 'Distinctive transcript marker words appear wrong here')(file);
    personA(file).bio = 'Founder of Distinctiveco and Zephyrcorp.';
  });
  assert.equal(result.ok, false);
  const said = result.errors.join('\n');
  for (const marker of ['Distinctive', 'transcript marker', 'wrong', 'Distinctiveco', 'Zephyrcorp']) {
    assert.ok(!said.includes(marker), `an error repeats ${marker}`);
  }
});

test('validateProposals never throws, whatever it is given', () => {
  const trap = new Proxy({}, { get() { throw new Error('a trap was sprung'); }, ownKeys() { throw new Error('a trap was sprung'); } });
  const getter = { get schema_version() { throw new Error('a getter was read'); }, batch_id: 'x', people: {} };
  const odd = [
    undefined,
    null,
    0,
    'text',
    [],
    [[]],
    {},
    { people: null },
    { people: { x: null } },
    { schema_version: 1, batch_id: 5, people: { [PERSON_A]: { clips: [null, 5, {}], lead_quote: [], bio: {} } } },
    { schema_version: 1, batch_id: 'x', people: { [PERSON_A]: { clips: [{ format_id: 'fmt-a1', title: 'x', topic_id: null }], lead_quote: { format_id: 'fmt-a1', text: { toString() { throw new Error('read'); } } }, bio: null } } },
    Object.create(null),
    new Map(),
    () => {},
    Symbol('x'),
    10n,
    trap,
    getter,
  ];
  for (const value of odd) {
    const result = validateProposals(value, validContext());
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every(error => typeof error === 'string' && error.length > 0));
  }
  const oddContexts = [
    undefined,
    null,
    5,
    'text',
    [],
    {},
    { transcripts: null, clipOwners: null, topics: null, profiles: null },
    { transcripts: [], clipOwners: [], topics: {}, profiles: [] },
    { transcripts: { 'fmt-a1': 5 }, clipOwners: { 'fmt-a1': {} }, topics: [null], profiles: { [PERSON_A]: 'x' } },
    { transcripts: trap, clipOwners: trap, topics: [], profiles: trap },
    Object.create(null),
  ];
  for (const context of oddContexts) {
    const result = validateProposals(validFile(), context);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every(error => typeof error === 'string' && error.length > 0));
  }
});

test('a context that is missing a part says so, and the file is still checked', () => {
  const noTopics = validateProposals(validFile(), { ...validContext(), topics: undefined });
  assert.ok(noTopics.errors.includes('(context).topics: not a list'));
  const noOwners = validateProposals(validFile(), { ...validContext(), clipOwners: undefined });
  assert.ok(noOwners.errors.includes('(context).clipOwners: not an object'));
  assert.ok(noOwners.errors.includes(`${A_PATH}.clips[0].format_id: not one of this person's clips`));
  assert.deepEqual(validateProposals(validFile(), null).errors.slice(0, 1), ['(context): not an object']);
});

// --- the fingerprint ------------------------------------------------------

test('proposalsSha256 is 64 lower-case hex characters, and the same for the same data', () => {
  const hash = proposalsSha256(validFile());
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, proposalsSha256(validFile()));
  assert.equal(hash, proposalsSha256(structuredClone(validFile())));
});

test('proposalsSha256 does not depend on the order of keys, but does depend on everything else', () => {
  const file = validFile();
  const reordered = {
    people: Object.fromEntries(Object.entries(file.people).reverse().map(([id, person]) => [id, {
      bio: person.bio,
      lead_quote: { text: person.lead_quote.text, format_id: person.lead_quote.format_id },
      clips: person.clips.map(clip => ({ topic_id: clip.topic_id, title: clip.title, format_id: clip.format_id })),
    }])),
    batch_id: file.batch_id,
    schema_version: file.schema_version,
  };
  assert.equal(proposalsSha256(reordered), proposalsSha256(file));
  assert.equal(proposalsSha256(JSON.parse(JSON.stringify(file, null, 4))), proposalsSha256(file));

  const hash = proposalsSha256(file);
  const changes = [
    f => { f.batch_id = 'batch-sample-2'; },
    f => { personA(f).clips[0].title = 'Starting a bakery.'; },
    f => { personA(f).clips[0].topic_id = null; },
    f => { personA(f).clips.reverse(); },
    f => { personA(f).lead_quote.text += ' '; },
    f => { personA(f).bio = null; },
    f => { personB(f).bio = ''; },
    f => { delete f.people[PERSON_B]; },
  ];
  const seen = new Set([hash]);
  for (const change of changes) {
    const changed = validFile();
    change(changed);
    const other = proposalsSha256(changed);
    assert.ok(!seen.has(other), 'a change did not change the fingerprint');
    seen.add(other);
  }
});

test('proposalsSha256 hashes JSON with every object\'s keys sorted, and nothing else', () => {
  const value = { b: 1, a: [true, null, 'x', { z: 1, y: 'caf\u{E9}' }], 10: 'ten', 9: 'nine' };
  const expected = '{"10":"ten","9":"nine","a":[true,null,"x",{"y":"caf\u{E9}","z":1}],"b":1}';
  assert.equal(proposalsSha256(value), crypto.createHash('sha256').update(expected, 'utf8').digest('hex'));
  assert.equal(proposalsSha256(null), crypto.createHash('sha256').update('null', 'utf8').digest('hex'));
  assert.equal(proposalsSha256([]), crypto.createHash('sha256').update('[]', 'utf8').digest('hex'));
});

test('proposalsSha256 refuses a value that is not plain JSON data', () => {
  const bad = [undefined, () => {}, Symbol('x'), NaN, Infinity, new Date(0), new Map(), { a: undefined }, [undefined], { a: () => {} }, { nested: { deeper: new Set() } }];
  for (const value of bad) assertThrowsCode(() => proposalsSha256(value), 'CV_PROPOSALS_REFUSED');
  assertThrowsCode(() => proposalsSha256(10n), 'CV_PROPOSALS_REFUSED');
});
