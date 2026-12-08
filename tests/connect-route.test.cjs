const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const ts = require('typescript');

// Runs a TypeScript module with every import replaced by a mock. Supabase is a
// fake client and fetch is a recorder, so nothing reaches Supabase, Beehiiv,
// HubSpot or Resend. An import without a mock fails the test.
function load(file, { mocks, fetch, logger }) {
  const exports = {};
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(js, {
    exports, process, Date, URL, fetch, console: logger,
    require: name => {
      if (name in mocks) return mocks[name];
      throw new Error(`unmocked import: ${name}`);
    },
  }, { filename: file });
  return exports;
}

const ENV = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://synthetic.supabase.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'synthetic-public-key',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic-server-key',
  BEEHIIV_PUBLICATION_ID: 'pub_synthetic',
  BEEHIIV_API_KEY: 'synthetic-beehiiv-key',
  HUBSPOT_PRIVATE_APP_TOKEN: 'synthetic-hubspot-token',
  RESEND_API_KEY: 'synthetic-resend-key',
};
const valid = { name: 'Test Person', email: 'test@example.com', type: 'leader', message: '' };
const plain = value => JSON.parse(JSON.stringify(value));

function setup(t, { insertResult = { error: null }, env = {} } = {}) {
  const saved = Object.fromEntries(Object.keys(ENV).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, ENV);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const logs = [];
  const logger = { error: (...args) => logs.push(args.map(String).join(' ')), warn() {}, log() {} };
  const network = [];
  const fetch = async (url, init = {}) => {
    network.push({ url: String(url), method: init.method, cache: init.cache });
    return { ok: true, status: 200, json: async () => ({ results: [] }) };
  };
  const db = { clients: [], inserts: [] };
  const createClient = (url, key, options) => {
    db.clients.push({ url, key, options });
    return { from: table => ({ insert: async row => {
      db.inserts.push({ table, row: plain(row) });
      if (insertResult instanceof Error) throw insertResult;
      return insertResult;
    } }) };
  };

  const leads = load('lib/leads.ts', {
    mocks: { 'server-only': {}, '@supabase/supabase-js': { createClient } }, fetch, logger,
  });
  const route = load('app/api/connect/route.ts', {
    mocks: {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body: plain(body), status: init.status || 200 }) } },
      '@/lib/leads': leads,
    },
    fetch, logger,
  });
  return { post: body => route.POST({ json: async () => body }), db, network, logs };
}

test('saves the lead with the server key, then runs the newsletter, HubSpot and notice steps', async t => {
  const s = setup(t);
  const res = await s.post(valid);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true });
  assert.equal(s.db.clients.length, 1);
  assert.equal(s.db.clients[0].url, ENV.NEXT_PUBLIC_SUPABASE_URL);
  assert.equal(s.db.clients[0].key, ENV.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(s.db.clients[0].options.auth.persistSession, false);
  assert.deepEqual(s.db.inserts, [{
    table: 'cincy_voices_leads',
    row: { name: 'Test Person', email: 'test@example.com', type: 'leader', message: null },
  }]);
  assert.deepEqual(s.network.map(call => new URL(call.url).host),
    ['api.beehiiv.com', 'api.hubapi.com', 'api.hubapi.com', 'api.resend.com']);
  assert.deepEqual(s.logs, []);
});

test('a failed save answers 500, skips the other steps and logs only the error code', async t => {
  const s = setup(t, { insertResult: { error: {
    code: '42501',
    message: 'permission denied for table cincy_voices_leads',
    details: 'Failing row contains (synthetic-row-detail)',
  } } });
  const res = await s.post({ ...valid, type: 'business', message: 'hello' });
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Failed to save' });
  assert.equal(s.db.inserts.length, 1);
  assert.deepEqual(s.network, []);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /42501/);
  assert.doesNotMatch(s.logs[0], /synthetic-row-detail|test@example\.com|Test Person|hello/);
});

test('without the server key nothing is saved or sent, and the public key is not used instead', async t => {
  const s = setup(t, { env: { SUPABASE_SERVICE_ROLE_KEY: undefined } });
  const res = await s.post(valid);
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Failed to save' });
  assert.deepEqual(s.db.clients, []);
  assert.deepEqual(s.network, []);
  assert.equal(s.logs.length, 1);
});

test('a thrown database error answers 500 and sends nothing', async t => {
  const s = setup(t, { insertResult: new TypeError('synthetic network failure for test@example.com') });
  const res = await s.post(valid);
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: 'Failed to save' });
  assert.deepEqual(s.network, []);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /request failed/);
  assert.doesNotMatch(s.logs[0], /test@example\.com/);
});

test('missing fields answer 400 before any database or network call', async t => {
  const s = setup(t);
  for (const missing of ['name', 'email', 'type']) {
    const body = { ...valid };
    delete body[missing];
    const res = await s.post(body);
    assert.equal(res.status, 400, missing);
  }
  assert.deepEqual(s.db.clients, []);
  assert.deepEqual(s.network, []);
});

test('the server client never uses the Next data cache', async t => {
  const s = setup(t);
  await s.post(valid);
  s.network.length = 0;
  await s.db.clients[0].options.global.fetch(`${ENV.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/cincy_voices_leads`, { method: 'POST', cache: 'force-cache' });
  assert.equal(s.network[0].cache, 'no-store');
  assert.equal(s.network[0].method, 'POST');
});

test('the lead writer is server-only and the route no longer uses the public client', () => {
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib/leads.ts'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, '..', 'app/api/connect/route.ts'), 'utf8');
  assert.match(lib, /^import 'server-only';/m);
  assert.doesNotMatch(lib, /NEXT_PUBLIC_SUPABASE_ANON_KEY/);
  assert.doesNotMatch(route, /@\/lib\/supabase['"]/);
});

test('the migration turns row security on and leaves the public roles no rights', () => {
  const dir = path.join(__dirname, '..', 'supabase', 'migrations');
  const files = fs.readdirSync(dir).filter(name => name.endsWith('_protect_connect_leads.sql'));
  assert.equal(files.length, 1);
  const sql = fs.readFileSync(path.join(dir, files[0]), 'utf8').replace(/--.*$/gm, '').toLowerCase();
  assert.match(sql, /alter table public\.cincy_voices_leads enable row level security;/);
  assert.match(sql, /revoke all on public\.cincy_voices_leads from public, anon, authenticated, authenticator;/);
  assert.doesNotMatch(sql, /\bgrant\b|create policy|disable row level security/);
});
