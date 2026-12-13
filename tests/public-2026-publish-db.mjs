// The publishing commands against the real migration, in a throwaway PostgreSQL 17 container with
// no network: staging, the preview's key, a withdrawal, the go-live with two holds, and four takedowns,
// in the order the runbook gives them, with the go-live's own refusals (past its run-by time, or a
// profile row changed after the plan) tried first. The session's part is played by psql here: each SQL file a command writes is
// sent as one string, the way the Supabase connector sends it, and what comes back (the dry run's
// error text, the read_back value) goes to the next command. The video host and the public bucket
// are the fakes from the command tests. Each snapshot is the sample batch's, with the site's leader
// rows and the public state read from this database the way the snapshot query reads them, and the
// clock the commands see is the database's. Made-up people, clips, keys and ids only. Needs Docker,
// so it is not part of `npm test`.
//
//   node tests/public-2026-publish-db.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../scripts/public-2026/cli.mjs';
import { captureLabel, publicStateSql, sha256Hex, siteLeadersSql } from '../scripts/public-2026/lib/snapshot.mjs';
import { EMPTY_READ_BACK, runByTime, sqlText, sqlTextOrNull, sqlUuid } from '../scripts/public-2026/lib/sql.mjs';
import {
  GUEST,
  IMAGE_BYTES,
  N1,
  N2,
  N3,
  N4,
  NEWCOMER,
  R1,
  RETURNING,
  RG,
  ROW_NEWCOMER,
  baseInputs,
  baseProposals,
  baseSnapshot,
  headshotsFor,
  transcriptsFor,
} from './public-2026-packet-world.mjs';
import { CLEAN_JPEG, STORAGE_ORIGIN, fakeHosts, sampleAssets, sha256, withFinishedReviews } from './public-2026-publish-world.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTAINER = `cv-publishtest-${process.pid}`;
const BATCH = 'pilot';
const SECRET = 'sample-preview-secret-for-a-throwaway-database';
const TITLES = {
  r1: 'Who decides what', rg: 'Three people, one price', n1: 'Built one person at a time',
  n2: 'Cash is a story about timing', n3: 'Hire for next year',
};
const QUOTES = {
  cash: 'Cash is a story about timing',
  process: 'Write the process down before you hand it to someone',
  robin: 'Usually the trouble is that nobody wrote down who decides what',
};
const LINKEDIN = 'https://www.linkedin.com/in/sample-nell';

// The sample proposals with quotes (one of the newcomer's from the clip to swap in), the
// newcomer's LinkedIn address, and a role that carries the company in place of the confirmed ones.
function proposalsWithQuotes() {
  const proposals = baseProposals();
  Object.assign(proposals.people[NEWCOMER], {
    quotes: [{ format_id: N2, text: QUOTES.cash }, { format_id: N4, text: QUOTES.process }],
    linkedin_url: LINKEDIN,
    role: 'Fractional CFO at Sample Books',
    company: null,
  });
  proposals.people[RETURNING].quotes = [{ format_id: R1, text: QUOTES.robin }];
  return proposals;
}

function docker(args) {
  return spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// One string, as the connector sends it: every statement in one implicit transaction, and only the
// last statement's rows printed.
function psql(sql, { role = null } = {}) {
  return docker([
    'exec', CONTAINER, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-X', '-q', '-At',
    '-v', 'ON_ERROR_STOP=1', '-v', 'SHOW_ALL_RESULTS=off', '-c', role ? `SET ROLE ${role};\n${sql}` : sql,
  ]);
}

// The last line a statement prints, which must succeed.
function value(sql, options) {
  const result = psql(sql, options);
  assert.equal(result.status, 0, `${sql.slice(0, 120)}\n${result.stderr}`);
  return result.stdout.split('\n').filter((line) => line !== '').at(-1) ?? '';
}

const asVisitor = (sql) => value(sql, { role: 'anon' });
const dbNow = () => value(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

// The batch's leader rows, topics and what is attached to each row, as the site holds them.
function seedSql(snapshot) {
  const leaders = snapshot.site.leaders.map((l) => `(${sqlUuid(l.id)}, ${sqlText(l.name)}, ${sqlText(l.slug)}, ${sqlTextOrNull(l.role)}, `
    + `${sqlTextOrNull(l.company)}, ${sqlTextOrNull(l.bio_summary)}, ${sqlTextOrNull(l.hero_quote)}, ${sqlText(l.cohort)}, ${sqlText(l.visibility)})`);
  const topics = snapshot.site.topics.map((t) => `(${sqlUuid(t.id)}, ${sqlText(t.slug)}, ${sqlText(t.name)}, ${t.sort_order})`);
  const attached = snapshot.site.leaders.flatMap(({ id, attached: a }) => [
    `INSERT INTO public.cincy_voices_segments (leader_id, visibility)
       SELECT ${sqlUuid(id)}, CASE WHEN n <= ${a.segments_public} THEN 'public' ELSE 'private' END FROM generate_series(1, ${a.segments}) AS n;`,
    `INSERT INTO public.cincy_voices_quotes (leader_id) SELECT ${sqlUuid(id)} FROM generate_series(1, ${a.quotes});`,
    `INSERT INTO public.cincy_voices_thread_items (leader_id) SELECT ${sqlUuid(id)} FROM generate_series(1, ${a.thread_items});`,
  ]);
  return [
    `INSERT INTO public.cincy_voices_leaders (id, name, slug, role, company, bio_summary, hero_quote, cohort, visibility) VALUES\n  ${leaders.join(',\n  ')};`,
    `INSERT INTO public.cincy_voices_topics (id, slug, name, sort_order) VALUES ${topics.join(', ')};`,
    ...attached,
  ].join('\n');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-publishtest-'));
const dir = path.join(tmp, BATCH);
const envFile = path.join(tmp, 'portal.env');
const siteEnv = path.join(tmp, 'site.env');
const base = baseSnapshot();
const hosts = fakeHosts(sampleAssets(base));
const reencode = (source) => ({
  bytes: CLEAN_JPEG, sha256: sha256(CLEAN_JPEG), width: 1280, height: 1600, quality: 82,
  source_sha256: sha256(fs.readFileSync(source)), source_had_location: false,
});
const opts = { env: { CV_PUBLIC_2026_OUTPUT_ROOT: tmp }, fetchImpl: hosts.fetchImpl, reencode };

const STATE_SQL = `SELECT pg_catalog.jsonb_build_object('captured_at', now(), 'leaders', ${siteLeadersSql()},
  'public_state', ${publicStateSql()})::text`;

// A snapshot of the batch as this database has it now, saved the way snapshot-save saves one. Two
// snapshots never share a second, since the file name is the capture time.
let lastLabel = null;
function snapshotNow() {
  for (;;) {
    const read = JSON.parse(value(STATE_SQL));
    const doc = baseSnapshot();
    doc.captured_at = read.captured_at;
    doc.site.leaders = read.leaders;
    doc.public_state = read.public_state;
    const label = captureLabel(doc);
    if (label === lastLabel) {
      execFileSync('sleep', ['1']);
      continue;
    }
    lastLabel = label;
    const text = JSON.stringify(doc);
    fs.writeFileSync(path.join(dir, `snapshot-${label}.json`), text);
    fs.writeFileSync(path.join(dir, `snapshot-${label}.stamp.json`), JSON.stringify({ snapshot_sha256: sha256Hex(text) }));
    return doc;
  }
}

// A command, on the database's clock. Returns what it printed.
async function run(argv) {
  const lines = [];
  const log = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    await main(argv, { ...opts, now: dbNow() });
  } finally {
    console.log = log;
  }
  return lines;
}

const opFile = (op, name) => path.join(dir, 'publish', op, name);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sqlOf = (op, name) => fs.readFileSync(opFile(op, name), 'utf8');

// A dry run must fail with its proof; the error text is what the session passes on.
function dryRun(op, name = 'dry-run.sql') {
  const result = psql(sqlOf(op, name));
  assert.notEqual(result.status, 0, `${op}: a dry run must end in its proof`);
  assert.match(result.stderr, /cv-dry-run-ok [0-9a-f]{32}:\d+/, result.stderr);
  return result.stderr;
}

const writeFile = (op, name) => value(sqlOf(op, name));
const visitorLeaders = () => asVisitor('SELECT coalesce(string_agg(name, \'|\' ORDER BY name), \'\') FROM public.cincy_voices_leaders');
const visitorClips = () => asVisitor('SELECT coalesce(string_agg(title, \'|\' ORDER BY title), \'\') FROM public.cincy_voices_public_clips');
const visitorQuotes = () => asVisitor('SELECT coalesce(string_agg(quote_text, \'|\' ORDER BY quote_text), \'\') FROM public.cincy_voices_public_quotes');
const publicQuoteId = (text) => value(`SELECT id FROM public.cincy_voices_public_quotes WHERE quote_text = ${sqlText(text)}`);
const preview = (secret = SECRET) => JSON.parse(asVisitor(`SELECT public.cincy_voices_staged_preview(${sqlText(secret)})::text`));
const previewRefused = (secret = SECRET) => {
  const result = psql(`SELECT public.cincy_voices_staged_preview(${sqlText(secret)})::text`, { role: 'anon' });
  return result.status !== 0 && /preview refused/.test(result.stderr);
};

// preview-access as the session runs it: the command writes the SQL, the connector runs it, and
// the command checks the read-back.
async function previewAccess(args) {
  const written = await run(['preview-access', '--batch', BATCH, ...args]);
  const file = /^next: run (\S+) through the connector/.exec(written[0])?.[1];
  assert.ok(file, written.join('\n'));
  return run(['preview-access', '--batch', BATCH, ...args, '--read-back', value(fs.readFileSync(file, 'utf8'))]);
}
const leaderRow = (id) => JSON.parse(value(`SELECT pg_catalog.jsonb_build_object('name', name, 'role', role, 'company', company,
    'bio_summary', bio_summary, 'hero_quote', hero_quote, 'expertise_tags', expertise_tags, 'headshot_path', headshot_path,
    'linkedin_url', linkedin_url, 'visibility', visibility)::text FROM public.cincy_voices_leaders WHERE id = ${sqlUuid(id)}`));
const publicIdsAt = (asset) => hosts.assets[asset].playback_ids.filter((entry) => entry.policy === 'public').map((entry) => entry.id);

let passed = 0;
function ok(label) {
  passed += 1;
  console.log(`ok ${passed} - ${label}`);
}

try {
  const started = docker(['run', '-d', '--name', CONTAINER, '--network', 'none', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '-v', `${ROOT}:/w:ro`, 'postgres:17']);
  assert.equal(started.status, 0, `could not start postgres:17: ${started.stderr}`);
  let ready = false;
  for (let i = 0; i < 120 && !ready; i += 1) {
    ready = docker(['exec', CONTAINER, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-q']).status === 0;
    if (!ready) execFileSync('sleep', ['0.5']);
  }
  assert.ok(ready, 'the database did not become ready');
  const loaded = docker(['exec', CONTAINER, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    '-f', '/w/tests/public-2026-publish-stubs.sql']);
  assert.equal(loaded.status, 0, `the site tables and the migrations did not load: ${loaded.stderr}`);
  value(seedSql(base));

  fs.mkdirSync(path.join(dir, 'assets', 'headshots'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(tmp, 'inputs.json'), JSON.stringify(baseInputs()));
  fs.writeFileSync(path.join(dir, 'proposals.json'), JSON.stringify(proposalsWithQuotes()));
  fs.writeFileSync(path.join(dir, 'assets', 'transcripts.json'), JSON.stringify(transcriptsFor(base)));
  const image = `assets/headshots/${NEWCOMER}.jpg`;
  fs.writeFileSync(path.join(dir, image), IMAGE_BYTES);
  fs.writeFileSync(path.join(dir, 'assets', 'headshots.json'), JSON.stringify({ [NEWCOMER]: { ...headshotsFor(base)[NEWCOMER], image } }));
  fs.writeFileSync(envFile, [
    'MUX_TOKEN_ID=sampletokenid', 'MUX_TOKEN_SECRET=sampletokensecret',
    `NEXT_PUBLIC_SUPABASE_URL=${STORAGE_ORIGIN}`, 'SUPABASE_SERVICE_ROLE_KEY=sample-service-key', '',
  ].join('\n'));
  fs.writeFileSync(siteEnv, `STAGED_PREVIEW_SECRET=${SECRET}\n`);
  const before = { leaders: visitorLeaders(), clips: visitorClips(), quotes: visitorQuotes() };
  assert.deepEqual(before, { leaders: 'Robin Returning', clips: '', quotes: '' });

  // 1. Staging, one person at a time.
  snapshotNow();
  const planned = await run(['stage-plan', '--batch', BATCH, '--staged-by', 'Sample Stager']);
  const runId = /^staging run (\S+) planned$/.exec(planned[0])?.[1];
  assert.ok(runId, planned.join('\n'));
  assert.equal(planned[1], '  2 people: 1 profile, 1 headshot, 5 clips, 3 quotes');
  const stagePlan = readJson(opFile(runId, 'plan.json'));
  const proof = dryRun(runId, 'dry-run-01.sql');
  assert.equal(value('SELECT count(*) FROM public.cincy_voices_staged_items'), '0');
  ok('the first person\'s staging dry run ends in the proof the plan expects and leaves nothing behind');

  const first = await run(['stage-prepare', '--batch', BATCH, '--run', runId, '--env-file', envFile, '--proof', proof]);
  assert.equal(first[0], 'Robin Returning: 2 public video IDs made, 0 headshots stored');
  const undo = ['stage-undo', '--batch', BATCH, '--run', runId, '--person', RETURNING, '--env-file', envFile];
  await run(undo);
  assert.equal(writeFile(runId, 'absence-01.sql'), EMPTY_READ_BACK, 'before the write, nothing of theirs is in the table');
  const readBack = writeFile(runId, 'write-01.sql');
  const present = writeFile(runId, 'absence-01.sql');
  assert.notEqual(present, EMPTY_READ_BACK);
  await assert.rejects(() => run([...undo, '--absent', present]), /are in the table, so the write went through/);
  assert.notEqual(psql(sqlOf(runId, 'write-01.sql')).status, 0, 'the same write a second time is refused');
  assert.deepEqual(await run(['stage-confirm', '--batch', BATCH, '--run', runId, '--person', RETURNING, '--read-back', readBack]), [
    'Robin Returning is staged: clip, clip, quote',
    '  1 person to go',
    `  next: run ${opFile(runId, 'dry-run-02.sql')} through the connector, the dry run for Nell Newcomer. It must fail with an error that starts "cv-dry-run-ok".`,
    `  then: stage-prepare --batch ${BATCH} --run ${runId} --env-file <portal env file> --proof "<that error text>"`,
  ]);
  ok('the write\'s read-back is the one the plan expects; the undo check tells a written person from one not written');

  const second = await run(['stage-prepare', '--batch', BATCH, '--run', runId, '--env-file', envFile, '--proof', dryRun(runId, 'dry-run-02.sql')]);
  assert.equal(second[0], 'Nell Newcomer: 3 public video IDs made, 1 headshot stored');
  const last = await run(['stage-confirm', '--batch', BATCH, '--run', runId, '--person', NEWCOMER, '--read-back', writeFile(runId, 'write-02.sql')]);
  assert.equal(last[1], `  everyone in ${runId} is staged; the private preview shows them`);
  assert.equal(value("SELECT count(*) FILTER (WHERE status = 'staged') || '/' || count(*) FROM public.cincy_voices_staged_items"), '10/10');
  assert.equal(value(`SELECT count(*) FILTER (WHERE content_sha256 = public.cincy_voices_public_quote_fingerprint(format_id, review_version,
    event_year::integer, quote_text)) || '/' || count(*) FROM public.cincy_voices_staged_items WHERE item_kind = 'quote'`), '3/3');
  ok('both people are staged: 1 profile, 1 headshot, 5 clips and 3 quotes, each with the fingerprint the plan worked out');

  assert.deepEqual({ leaders: visitorLeaders(), clips: visitorClips(), quotes: visitorQuotes() }, before);
  const hidden = psql('SELECT count(id) FROM public.cincy_voices_staged_items', { role: 'anon' });
  assert.notEqual(hidden.status, 0);
  assert.match(hidden.stderr, /permission denied/);
  ok('staging changes nothing a visitor sees, and a visitor cannot read what is staged');

  assert.ok(previewRefused(), 'no key, no preview');
  const keySet = await previewAccess(['--env-file', siteEnv, '--set-by', 'Sample Owner']);
  assert.deepEqual(keySet, ['the preview key is set: links signed with this STAGED_PREVIEW_SECRET open the staged site, and links signed with an earlier one no longer do']);
  assert.equal(value('SELECT set_by FROM public.cincy_voices_preview_access'), 'Sample Owner');
  const shown = preview();
  assert.deepEqual(shown.leaders.map((l) => l.name).sort(), ['Nell Newcomer', 'Robin Returning']);
  const shot = stagePlan.people[1].items.find((item) => item.item_kind === 'headshot');
  const newcomerShown = shown.leaders.find((l) => l.id === ROW_NEWCOMER);
  assert.deepEqual([newcomerShown.role, newcomerShown.company, newcomerShown.linkedin_url], ['Fractional CFO at Sample Books', null, LINKEDIN]);
  assert.equal(newcomerShown.hero_quote, 'A good team is built one person at a time');
  assert.deepEqual(shown.quotes.map((q) => [q.leader_id, q.display_order, q.quote_text]), [
    [ROW_NEWCOMER, 0, QUOTES.cash], [ROW_NEWCOMER, 1, QUOTES.process], [shown.leaders.find((l) => l.name === 'Robin Returning').id, 0, QUOTES.robin],
  ].sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]));
  assert.equal(newcomerShown.headshot_path, shot.headshot_path);
  assert.deepEqual(shown.clips.map((c) => c.title).sort(), [TITLES.n1, TITLES.n2, TITLES.n3, TITLES.rg, TITLES.r1]);
  assert.ok(shown.clips.every((c) => /^madepublic\d+$/.test(c.mux_playback_id)));
  assert.deepEqual(hosts.files.get(shot.headshot_path), CLEAN_JPEG);
  ok('preview-access sets the key; the private preview shows the staged people, clips and quotes as they will look');

  const ROTATED = `${SECRET}-rotated`;
  fs.writeFileSync(siteEnv, `STAGED_PREVIEW_SECRET=${ROTATED}\n`);
  await previewAccess(['--env-file', siteEnv, '--set-by', 'Sample Owner']);
  assert.ok(previewRefused(SECRET), 'a new key ends the old one');
  assert.equal(preview(ROTATED).leaders.length, 2);
  assert.deepEqual(await previewAccess(['--off']), ['the preview is off: no preview link opens the staged site until a key is set again']);
  assert.equal(value('SELECT count(*) FROM public.cincy_voices_preview_access'), '0');
  assert.ok(previewRefused(ROTATED));
  fs.writeFileSync(siteEnv, `STAGED_PREVIEW_SECRET=${SECRET}\n`);
  await previewAccess(['--env-file', siteEnv, '--set-by', 'Sample Owner']);
  assert.equal(preview().leaders.length, 2);
  ok('a new key ends the old one at once, --off ends the preview for everyone, and the key can be set again');

  // 2. A withdrawal before the go-live.
  snapshotNow();
  const n3 = stagePlan.people[1].items.find((item) => item.format_id === N3);
  const withdrawn = await run(['withdraw-plan', '--batch', BATCH, '--item', n3.id, '--reason', 'owner changed their mind', '--by', 'Sample Owner']);
  const withdrawOp = /^withdrawal (withdraw-\S+) planned: 1 staged item$/.exec(withdrawn[0])?.[1];
  assert.ok(withdrawOp, withdrawn.join('\n'));
  await run(['prepare', '--batch', BATCH, '--op', withdrawOp, '--proof', dryRun(withdrawOp)]);
  assert.deepEqual(await run(['confirm', '--batch', BATCH, '--op', withdrawOp, '--read-back', writeFile(withdrawOp, 'write.sql'), '--env-file', envFile]),
    ['  1 outside object removed', 'withdrawal confirmed: 1 staged item withdrawn']);
  assert.equal(value(`SELECT status || '|' || withdrawn_reason FROM public.cincy_voices_staged_items WHERE id = ${sqlUuid(n3.id)}`),
    'withdrawn|owner changed their mind');
  assert.deepEqual(publicIdsAt('asset5'), []);
  assert.deepEqual(preview().clips.map((c) => c.title).sort(), [TITLES.n1, TITLES.n2, TITLES.rg, TITLES.r1]);
  assert.equal(preview().quotes.length, 3, 'the quotes stay staged on their own');
  ok('a withdrawal takes the item out of the preview and removes its video ID once its read-back proves it');

  // 3. The go-live, holding one clip and one quote. The quote from the held clip still goes. First,
  // each review before going live (decision 40) is finished: both reviewers cleared the page after it
  // was last staged, the email went out, and the answer asked for no change.
  const reviewedAt = dbNow();
  fs.writeFileSync(path.join(tmp, 'inputs.json'), JSON.stringify(withFinishedReviews(baseInputs(), {
    second: reviewedAt, owner: reviewedAt, sent: reviewedAt, reply: reviewedAt,
  })));
  const approvedAt = dbNow();
  snapshotNow();
  const brief = await run(['go-live-brief', '--batch', BATCH]);
  assert.equal(brief[1], '  9 items would go live with a yes, 0 would stay staged');
  const words = path.join(tmp, 'words.txt');
  fs.writeFileSync(words, 'Yes, take it live, but hold the cash clip and the process quote.\n');
  const processQuote = stagePlan.people[1].items.find((item) => item.item_kind === 'quote' && item.quote_text === QUOTES.process);
  const goLivePlanned = await run(['go-live-plan', '--batch', BATCH, '--approved-by', 'Sample Approver', '--approved-at', approvedAt,
    '--words-file', words, '--run-by', 'Sample Runner', '--hold', `clip:${N2}`, '--hold', processQuote.id]);
  const goLiveOp = /^go-live (go-live-\S+) planned: 1 profile, 1 headshot, 3 clips, 2 quotes$/.exec(goLivePlanned[0])?.[1];
  assert.ok(goLiveOp, goLivePlanned.join('\n'));
  assert.deepEqual(goLivePlanned.slice(1, 3), [
    `  held, to be withdrawn: Nell Newcomer, clip "${TITLES.n2}"`,
    `  held, to be withdrawn: Nell Newcomer, quote "${QUOTES.process}"`,
  ]);
  const goLiveProof = dryRun(goLiveOp);
  assert.equal(value(`SELECT (SELECT count(*) FROM public.cincy_voices_go_lives) || '|'
    || (SELECT count(*) FROM public.cincy_voices_publication_ledger) || '|'
    || (SELECT count(*) FROM public.cincy_voices_staged_items WHERE status = 'staged')`), '0|0|9');
  ok('the go-live dry run ends in its proof and leaves nothing behind');

  await run(['prepare', '--batch', BATCH, '--op', goLiveOp, '--proof', goLiveProof]);
  const deadline = runByTime(readJson(opFile(goLiveOp, 'plan.json')).created_at);
  const expired = psql(sqlOf(goLiveOp, 'write.sql').replaceAll(deadline, '2026-01-01T00:00:00.000Z'));
  assert.notEqual(expired.status, 0);
  assert.match(expired.stderr, /cv-expired: this had to run by 2026-01-01T00:00:00\.000Z\. Nothing was changed\. Plan it again\./);
  assert.equal(value(`SELECT (SELECT count(*) FROM public.cincy_voices_go_lives) || '|'
    || (SELECT count(*) FROM public.cincy_voices_staged_items WHERE status = 'staged')`), '0|9');
  ok('the go-live write refuses to run past its run-by time, and changes nothing');

  value(`UPDATE public.cincy_voices_leaders SET role = 'Changed by hand' WHERE id = ${sqlUuid(ROW_NEWCOMER)}`);
  const moved = psql(sqlOf(goLiveOp, 'write.sql'));
  assert.notEqual(moved.status, 0);
  const profileItem = stagePlan.people[1].items.find((item) => item.item_kind === 'profile');
  assert.match(moved.stderr, new RegExp(`cv-go-live: the profile row of staged item ${profileItem.id} changed after it was staged\\. Nothing was changed\\.`));
  assert.equal(value(`SELECT (SELECT count(*) FROM public.cincy_voices_go_lives) || '|' || role FROM public.cincy_voices_leaders
    WHERE id = ${sqlUuid(ROW_NEWCOMER)}`), '0|Changed by hand');
  value(`UPDATE public.cincy_voices_leaders SET role = NULL WHERE id = ${sqlUuid(ROW_NEWCOMER)}`);
  ok('the go-live write refuses when a profile row it would write changed after the plan, and changes nothing');

  const goLiveReadBack = writeFile(goLiveOp, 'write.sql');
  assert.notEqual(psql(sqlOf(goLiveOp, 'write.sql')).status, 0, 'the same go-live a second time is refused');
  assert.deepEqual(await run(['confirm', '--batch', BATCH, '--op', goLiveOp, '--read-back', goLiveReadBack, '--env-file', envFile]),
    ['  1 outside object removed', 'go-live confirmed: 1 profile, 1 headshot, 3 clips, 2 quotes published; 2 held and withdrawn']);
  assert.equal(visitorLeaders(), 'Nell Newcomer|Robin Returning');
  assert.equal(visitorClips(), [TITLES.n1, TITLES.rg, TITLES.r1].join('|'));
  assert.equal(visitorQuotes(), [QUOTES.cash, QUOTES.robin].join('|'));
  assert.equal(value(`SELECT count(*) FROM public.cincy_voices_public_quotes q JOIN public.cincy_voices_publication_ledger p ON p.id = q.ledger_id
    WHERE p.content_sha256 = public.cincy_voices_public_quote_fingerprint(p.format_id, p.review_version, q.event_year::integer, q.quote_text)`), '2');
  assert.deepEqual(leaderRow(ROW_NEWCOMER), {
    name: 'Nell Newcomer', role: 'Fractional CFO at Sample Books', company: null, bio_summary: 'Ten years running a bakery taught her to listen first.',
    hero_quote: 'A good team is built one person at a time', expertise_tags: [], headshot_path: shot.headshot_path, linkedin_url: LINKEDIN,
    visibility: 'public',
  });
  assert.equal(value(`SELECT count(*) || '|' || count(DISTINCT go_live_id) || '|' || bool_and(approved_by = 'Sample Approver')
    FROM public.cincy_voices_publication_ledger`), '6|1|true');
  assert.equal(value('SELECT approved_words FROM public.cincy_voices_go_lives'), 'Yes, take it live, but hold the cash clip and the process quote.');
  assert.equal(value(`SELECT status || '|' || withdrawn_reason FROM public.cincy_voices_staged_items WHERE id = ${sqlUuid(processQuote.id)}`),
    'withdrawn|held at the go-live');
  assert.deepEqual(publicIdsAt('asset4'), [], 'the held clip\'s video ID is gone');
  assert.deepEqual(preview(), { leaders: [], clips: [], quotes: [] }, 'nothing is left staged');
  ok('the go-live publishes exactly what the plan lists in one write, withdraws the holds and removes the held clip\'s video ID');

  // 4. The newcomer's one live clip taken down: with no clip left, their profile goes back to
  // private and their headshot comes down too (decision 26).
  snapshotNow();
  const clipDown = await run(['takedown-plan', '--batch', BATCH, '--clip', N1, '--reason', 'owner decision', '--by', 'Sample Owner']);
  const clipOp = /^takedown (takedown-\S+) planned \(reason: owner decision\)$/.exec(clipDown[0])?.[1];
  assert.ok(clipOp, clipDown.join('\n'));
  assert.deepEqual(clipDown.slice(1), [
    `  clip "${TITLES.n1}" (Nell Newcomer)`,
    '  headshot of Nell Newcomer',
    `  quote of Nell Newcomer: "${QUOTES.cash}"`,
    '  profile row put back: name, role, bio_summary, hero_quote, linkedin_url, visibility',
    '  note: Nell Newcomer joined the site in 2026 and would have no clip left on it, so their profile goes back to private and their headshot and quotes come down too (decision 26)',
    `  next: run ${opFile(clipOp, 'dry-run.sql')} through the connector. It must fail with an error that starts "cv-dry-run-ok".`,
    `  then: prepare --batch ${BATCH} --op ${clipOp} --proof "<that error text>" --env-file <portal env file>`,
  ]);
  const clipPrepared = await run(['prepare', '--batch', BATCH, '--op', clipOp, '--proof', dryRun(clipOp), '--env-file', envFile]);
  assert.equal(clipPrepared[0], '  1 public video ID deleted at the video host');
  assert.deepEqual(publicIdsAt('asset3'), [], 'the clip stops playing before the write');
  assert.equal(hosts.files.size, 1, 'the headshot file stays until the write is proved');
  assert.deepEqual(await run(['confirm', '--batch', BATCH, '--op', clipOp, '--read-back', writeFile(clipOp, 'write.sql'), '--env-file', envFile]),
    ['  1 outside object removed', 'takedown confirmed: 1 clip, 1 headshot, 1 quote taken down']);
  assert.equal(visitorClips(), [TITLES.rg, TITLES.r1].join('|'));
  assert.equal(visitorQuotes(), QUOTES.robin);
  assert.equal(visitorLeaders(), 'Robin Returning');
  assert.deepEqual(leaderRow(ROW_NEWCOMER), {
    name: 'Sample Person', role: null, company: null, bio_summary: null, hero_quote: null, expertise_tags: [], headshot_path: null,
    linkedin_url: null, visibility: 'private',
  });
  assert.equal(hosts.files.size, 0);
  assert.equal(value(`SELECT string_agg(item_kind || ':' || takedown_reason, '|' ORDER BY item_kind) FROM public.cincy_voices_publication_ledger
    WHERE participant_id = ${sqlUuid(NEWCOMER)}`), 'clip:owner decision|headshot:owner decision|quote:owner decision');
  ok('the last clip of someone new comes down with their headshot and quotes, and their row goes back to what it was before');

  // 5. One quote taken down at its speaker's request: only that quote comes down, and its words
  // stay off staging until the owner says they may come back (decision 39).
  snapshotNow();
  const quoteDown = await run(['takedown-plan', '--batch', BATCH, '--quote', publicQuoteId(QUOTES.robin), '--reason', 'participant_request', '--by', 'Sample Owner']);
  const quoteOp = /^takedown (takedown-\S+) planned \(reason: participant_request\)$/.exec(quoteDown[0])?.[1];
  assert.ok(quoteOp, quoteDown.join('\n'));
  assert.equal(quoteDown[1], `  quote of Robin Returning: "${QUOTES.robin}"`);
  await run(['prepare', '--batch', BATCH, '--op', quoteOp, '--proof', dryRun(quoteOp), '--env-file', envFile]);
  assert.deepEqual(await run(['confirm', '--batch', BATCH, '--op', quoteOp, '--read-back', writeFile(quoteOp, 'write.sql')]),
    ['takedown confirmed: 0 clips, 0 headshots, 1 quote taken down']);
  assert.equal(visitorQuotes(), '');
  assert.equal(visitorClips(), [TITLES.rg, TITLES.r1].join('|'), 'the clip the quote came from stays up');
  assert.equal(value(`SELECT takedown_reason FROM public.cincy_voices_publication_ledger WHERE item_kind = 'quote' AND participant_id = ${sqlUuid(RETURNING)}`),
    'participant_request');
  snapshotNow();
  await assert.rejects(() => run(['stage-plan', '--batch', BATCH, '--staged-by', 'Sample Stager']),
    /Robin Returning: quotes\[0\] was taken down at someone's request and stays off until the owner says it may come back/);
  ok('a quote taken down at its speaker\'s request comes down alone, and staging those words again is refused');

  // 6. A guest taken down at their own request: the group clip they appear in comes down.
  snapshotNow();
  const guestDown = await run(['takedown-plan', '--batch', BATCH, '--person', GUEST, '--reason', 'participant_request', '--by', 'Sample Owner']);
  const guestOp = new RegExp(`^takedown (takedown-\\S+) planned \\(reason: participant_request:${GUEST}\\)$`).exec(guestDown[0])?.[1];
  assert.ok(guestOp, guestDown.join('\n'));
  assert.ok(guestDown.includes(`  clip "${TITLES.rg}" (Robin Returning's, with Gus Guest on camera)`), guestDown.join('\n'));
  assert.equal((await run(['prepare', '--batch', BATCH, '--op', guestOp, '--proof', dryRun(guestOp), '--env-file', envFile]))[0],
    '  1 public video ID deleted at the video host');
  assert.deepEqual(await run(['confirm', '--batch', BATCH, '--op', guestOp, '--read-back', writeFile(guestOp, 'write.sql')]),
    ['takedown confirmed: 1 clip, 0 headshots, 0 quotes taken down']);
  assert.equal(visitorClips(), TITLES.r1);
  assert.equal(value(`SELECT takedown_reason FROM public.cincy_voices_publication_ledger WHERE format_id = ${sqlText(RG)}`), `participant_request:${GUEST}`);
  ok('a person taken down at their request takes the group clip they appear in down with them');

  // 7. Nothing of the newcomer's is left live or staged, so a takedown of them finds nothing to do.
  snapshotNow();
  await assert.rejects(() => run(['takedown-plan', '--batch', BATCH, '--person', NEWCOMER, '--reason', 'participant_request', '--by', 'Sample Owner']),
    /nothing of that is live or staged/);
  ok('once someone new is down, a takedown of them finds nothing more to take down');

  // What is left outside matches what is left live.
  const live = value('SELECT string_agg(mux_playback_id, \'|\') FROM public.cincy_voices_public_clips');
  assert.deepEqual(Object.fromEntries(Object.keys(hosts.assets).map((asset) => [asset, publicIdsAt(asset)])), {
    asset1: [live], asset2: [], asset3: [], asset4: [], asset5: [], asset6: [],
  });
  assert.equal(value('SELECT count(*) FILTER (WHERE takedown_at IS NULL) || \'/\' || count(*) FROM public.cincy_voices_publication_ledger'), '1/6');
  ok('one public video ID is left outside, for the one clip still live, and no headshot file');

  console.log(`PASS tests/public-2026-publish-db.mjs (${passed} checks)`);
} catch (error) {
  console.error(`FAIL tests/public-2026-publish-db.mjs\n${error.stack ?? error}`);
  process.exitCode = 1;
} finally {
  docker(['rm', '-f', CONTAINER]);
  fs.rmSync(tmp, { recursive: true, force: true });
}
