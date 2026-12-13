import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  byLastName,
  dailyOrder,
  dayKey,
  filterLeaders,
  normalize,
  rotateQuotes,
  sameTopics,
  toDirectoryLeader,
} from '../lib/directory.ts';
import { SCALE_TEST_PEOPLE, makeScaleTest, scaleTestEnabled } from '../lib/scale-test.ts';
import { DIRECTORY_COPY, HOME_COPY, PROFILE_COPY, TOPIC_COPY, YEAR_PAGE_COPY, recordedIn } from '../lib/site-copy.ts';

// Everyone here is made up.
const topic = (slug, count) => ({ slug, name: slug.toUpperCase(), color: '#000', count });
const person = (id, name, topics, extra = {}) => ({
  id, slug: id, name, roleLine: '', photo: null, photoPosition: '50% 50%', microClipUrl: null, topics, focus: [], href: `/leaders/${id}`, ...extra,
});

test('the day order is the same all day, whatever order the list came in, and new each day', () => {
  const people = Array.from({ length: 40 }, (_, i) => ({ id: `p${i}` }));
  const today = dailyOrder(people, p => p.id, 'x|2026-12-13');
  assert.deepEqual(dailyOrder([...people].reverse(), p => p.id, 'x|2026-12-13'), today, 'input order does not matter');
  assert.equal(new Set(today.map(p => p.id)).size, 40, 'everyone, once');
  const tomorrow = dailyOrder(people, p => p.id, 'x|2026-12-14');
  assert.notDeepEqual(tomorrow.map(p => p.id), today.map(p => p.id));
  // Over a month of days, no one is first more than a few times: the alphabet decides nothing
  const firsts = new Map();
  for (let d = 1; d <= 30; d++) {
    const first = dailyOrder(people, p => p.id, `x|2026-11-${String(d).padStart(2, '0')}`)[0].id;
    firsts.set(first, (firsts.get(first) ?? 0) + 1);
  }
  assert.ok(Math.max(...firsts.values()) <= 4, `someone was first ${Math.max(...firsts.values())} times`);
});

test('the day is the calendar day in Cincinnati', () => {
  assert.equal(dayKey(new Date('2026-12-14T03:00:00Z')), '2026-12-13', '10 PM in Cincinnati is still the 13th');
  assert.equal(dayKey(new Date('2026-12-14T06:00:00Z')), '2026-12-14');
});

test('A to Z goes by last name', () => {
  const names = ['Zed Adams', 'Ann Young', 'Mary Kay Baker', 'Bob Adams'].map(name => ({ name }));
  assert.deepEqual([...names].sort(byLastName).map(n => n.name), ['Bob Adams', 'Zed Adams', 'Mary Kay Baker', 'Ann Young']);
});

test('search matches every word typed in the name or role line, ignoring case and accents', () => {
  const people = [
    person('a', 'Renée Sample', [topic('t1', 1)], { roleLine: 'Fractional CFO, Sample Co' }),
    person('b', 'Robin Example', [topic('t2', 2)], { roleLine: 'Fractional HR Leader', focus: ['People & HR'] }),
  ];
  const find = filter => filterLeaders(people, { query: '', topic: null, focus: null, ...filter }).map(p => p.id);
  assert.deepEqual(find({ query: 'renee' }), ['a']);
  assert.deepEqual(find({ query: 'fractional' }), ['a', 'b']);
  assert.deepEqual(find({ query: 'fractional hr' }), ['b']);
  assert.deepEqual(find({ query: '  CFO   sample ' }), ['a']);
  assert.deepEqual(find({ topic: 't2' }), ['b']);
  assert.deepEqual(find({ focus: 'People & HR' }), ['b']);
  assert.deepEqual(find({ query: 'nobody' }), []);
  assert.equal(normalize('  Ünïcode   Text '), 'unicode text');
});

test('a leader becomes a directory row: role line, topics most-talked-about first, no focus until it is on record', () => {
  const row = toDirectoryLeader(
    { id: 'x', slug: 'sam-sample', name: 'Sam Sample', role: 'Fractional CFO', company: null, micro_clip_url: null,
      topic_tags: [topic('a', 1), topic('b', 3), topic('c', 3)] },
    { photo: '/headshots/sam-sample.jpg', photoPosition: '50% 20%' }
  );
  assert.equal(row.roleLine, 'Fractional CFO');
  assert.deepEqual(row.topics.map(t => t.slug), ['b', 'c', 'a'], 'ties keep their order');
  assert.deepEqual(row.focus, []);
  assert.equal(row.href, '/leaders/sam-sample');
});

test('"talks about the same things" ranks by topics in common, never shows self, the excluded or no overlap', () => {
  const me = person('me', 'Me', [topic('trust', 5), topic('growth', 1)]);
  const everyone = [
    me,
    person('close', 'Close', [topic('trust', 4), topic('growth', 1)]),
    person('some', 'Some', [topic('growth', 6)]),
    person('none', 'None', [topic('origin', 3)]),
    person('shown', 'Shown', [topic('trust', 5)]),
  ];
  const matches = sameTopics(me, everyone, { seed: '2026-12-13', exclude: new Set(['shown']) });
  assert.deepEqual(matches.map(m => m.leader.id), ['close', 'some']);
  assert.deepEqual(matches[0].shared.map(t => t.slug), ['trust', 'growth'], 'the topic both talk about most comes first');
  assert.deepEqual(sameTopics(me, everyone, { seed: '2026-12-13', limit: 1 }).map(m => m.leader.id).length, 1);
  assert.equal(PROFILE_COPY.sameTopics.line(['Trust', 'Growth']), 'Also talks about Trust and Growth');
  assert.equal(PROFILE_COPY.sameTopics.line(['Trust']), 'Also talks about Trust');
});

test('homepage quotes go one person at a time, so a few people never crowd out the rest', () => {
  const quotes = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, leaderId: 'a' })),
    { id: 'b0', leaderId: 'b' },
    { id: 'c0', leaderId: 'c' },
  ];
  const picked = rotateQuotes(quotes, '2026-12-13', 5);
  assert.equal(picked.length, 5);
  assert.deepEqual(new Set(picked.slice(0, 3).map(q => q.leaderId)), new Set(['a', 'b', 'c']), 'everyone once before anyone twice');
  assert.equal(rotateQuotes(quotes, '2026-12-13', 50).length, 12, 'never more than there are');
  assert.deepEqual(rotateQuotes([], 'x', 5), []);
});

test('the scale test is made-up people only, and runs only under next dev with its setting', () => {
  const { people } = makeScaleTest();
  assert.equal(people.length, SCALE_TEST_PEOPLE);
  for (const p of people) {
    assert.match(p.name, /^Sample Leader \d{3}$/);
    assert.equal(p.photo, null, 'gray boxes, never a picture');
    assert.ok(p.href.startsWith('/scale-test/'), 'links stay inside the scale test');
    assert.ok(p.quotes.every(q => q.text.startsWith('Placeholder quote')));
    assert.ok(!p.vouchesFor.includes(p.id));
  }
  assert.deepEqual(makeScaleTest().people.map(p => p.topics), people.map(p => p.topics), 'the same every run');

  assert.equal(scaleTestEnabled({ CV_SCALE_TEST: '1', NODE_ENV: 'development' }), true);
  assert.equal(scaleTestEnabled({ NODE_ENV: 'development' }), false, 'off unless asked for');
  assert.equal(scaleTestEnabled({ CV_SCALE_TEST: '1', NODE_ENV: 'production' }), false, 'never in a build');
  assert.equal(scaleTestEnabled({ CV_SCALE_TEST: '1', NODE_ENV: 'development', VERCEL: '1' }), false, 'never on Vercel');
  assert.equal(scaleTestEnabled({ CV_SCALE_TEST: '1', NODE_ENV: 'test' }), false);
});

// Every file under a folder, recursively.
function filesUnder(dir) {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

test('the real pages never read the scale test, and every scale test page checks it is allowed to run', () => {
  const site = filesUnder('app').filter(file => /\.tsx?$/.test(file));
  const scalePages = site.filter(file => file.includes(`${path.sep}scale-test${path.sep}`));
  const realFiles = [...site.filter(file => !scalePages.includes(file)), ...filesUnder('components'), ...filesUnder('lib').filter(f => !f.endsWith('scale-test.ts'))];
  for (const file of realFiles) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /scale-test['"]/, `${file} imports the scale test`);
  }
  assert.ok(scalePages.length >= 4);
  for (const file of scalePages) {
    const source = readFileSync(file, 'utf8');
    assert.match(source, /if \(!scaleTestEnabled\(process\.env\)\) notFound\(\);/, `${file} has no guard`);
    // A fixed title would name the scale test on the not-found page of every deployed build.
    assert.doesNotMatch(source, /export const metadata/, `${file} sets a title even where the scale test is off`);
  }
});

test('the year is a detail: no class headings, strip or class row left in the wording', () => {
  const copy = readFileSync('lib/site-copy.ts', 'utf8');
  assert.doesNotMatch(copy, /CLASS OF/i);
  assert.equal(HOME_COPY.yearStrip, undefined);
  assert.equal(PROFILE_COPY.classRow, undefined);
  assert.equal(TOPIC_COPY.yearGroup.eyebrow, 'MORE VOICES');
  for (const year of [2025, 2026]) assert.equal(YEAR_PAGE_COPY[year].eyebrow, 'THE GATHERINGS');
  assert.equal(recordedIn(2026), 'Recorded September 2026');
  assert.equal(recordedIn(2031), 'Recorded 2031');
  assert.equal(DIRECTORY_COPY.count(3, 26), '3 of 26 leaders');
  assert.equal(DIRECTORY_COPY.count(26, 26), '26 leaders');
  for (const file of ['app/(site)/page.tsx', 'app/(site)/leaders/[slug]/page.tsx', 'components/homepage/meet-the-leaders.tsx']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /YearStrip|classRow|CLASS_ROW|getYearLeaders/, file);
  }
});

test('connections say only what is on record: shared episodes and shared topics, never trust', () => {
  const page = readFileSync('app/(site)/leaders/[slug]/page.tsx', 'utf8');
  const lines = [PROFILE_COPY.recordedTogether.heading, PROFILE_COPY.sameTopics.heading, PROFILE_COPY.sameTopics.eyebrow, PROFILE_COPY.sameTopics.line(['A', 'B'])];
  for (const line of lines) assert.doesNotMatch(line, /trust|vouch|recommend|work(ed|s)? with|referr/i, line);
  assert.doesNotMatch(page, /vouchesFor|kind="vouch/, 'the real profile has no trust links: none are on record');
});
