// Tests for the inputs-file validator and for the path guard that keeps private files out of the
// tracked part of the repository. Synthetic people and ids only.
//
// Every file these tests write goes into a temp folder that is removed afterwards. Nothing is
// created inside the repository, and the real output folder is never written to or read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  INPUTS_SCHEMA_VERSION,
  confirmationsWithoutWords,
  emptyInputs,
  isTimestamp,
  isUuid,
  noticeValues,
  parseInputs,
  validateInputs,
} from '../scripts/public-2026/lib/inputs.mjs';
import {
  ENV_OUTPUT_ROOT,
  OUTPUT_ROOT_RELATIVE,
  REPO_ROOT,
  assertIgnored,
  batchDir,
  isBatchId,
  listBatches,
  outputRoot,
  readPrivateFile,
  resolveInBatch,
  writePrivateFile,
} from '../scripts/public-2026/lib/paths.mjs';

// ===========================================================================
// The inputs file

const FIXTURE_URL = new URL('./fixtures/public-2026/inputs.valid.json', import.meta.url);
const FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_URL, 'utf8'));

const FULL = '00000000-0000-4000-8000-0000000000a1'; // has all six sections
const NEW_IN_2026 = '00000000-0000-4000-8000-0000000000a2'; // public_leader_id is null
const EMPTY = '00000000-0000-4000-8000-0000000000a3'; // an empty object
const FAMILY = 'sample-clip-family-1';
const FORMAT = 'localtest-format-3';

// Applies `change` to a copy of the fixture and returns what the validator says about it.
function check(change) {
  const inputs = structuredClone(FIXTURE);
  change(inputs);
  return validateInputs(inputs);
}

// The change must be refused with exactly these errors and no others.
function assertRefusedWith(change, ...expected) {
  const result = check(change);
  assert.equal(result.ok, false, `expected a refusal, got ok. Wanted: ${expected.join(' | ')}`);
  assert.deepEqual(result.errors, expected);
}

const SECTION_FIELDS = {
  match: ['public_leader_id', 'confirmed_at'],
  profile: ['role', 'company', 'confirmed_at'],
  delivery: ['notice_at', 'gmail_message_id', 'confirmed_at'],
  exception: ['reference', 'recorded_at'],
  headshot: ['deliverable_id', 'use_retouched'],
  restage: ['reference', 'recorded_at'],
};
const TIMESTAMP_FIELDS = [
  ['match', 'confirmed_at'],
  ['profile', 'confirmed_at'],
  ['delivery', 'notice_at'],
  ['delivery', 'confirmed_at'],
  ['exception', 'recorded_at'],
  ['restage', 'recorded_at'],
];

test('the valid fixture is accepted and has the shapes it should', () => {
  assert.deepEqual(validateInputs(FIXTURE), { ok: true, errors: [] });
  assert.ok(Object.keys(FIXTURE.people).length >= 3);
  assert.deepEqual(Object.keys(FIXTURE.people[FULL]).sort(), Object.keys(SECTION_FIELDS).sort());
  assert.notEqual(FIXTURE.people[FULL].match.public_leader_id, null);
  assert.equal(FIXTURE.people[NEW_IN_2026].match.public_leader_id, null);
  assert.deepEqual(FIXTURE.people[EMPTY], {});
  assert.equal(FIXTURE.group_rosters[FAMILY].participants.length, 1);
  assert.deepEqual(FIXTURE.group_rosters[FAMILY].others, [{ label: 'Sample Guest One', cleared: true }]);
  assert.equal(Object.keys(FIXTURE.on_camera_overrides).length, 1);
  assert.deepEqual(FIXTURE.confidential_clips, ['localtest-format-9']);
});

test('emptyInputs() is accepted and is a new object each time', () => {
  assert.deepEqual(emptyInputs(), {
    schema_version: 1,
    people: {},
    group_rosters: {},
    on_camera_overrides: {},
    confidential_clips: [],
  });
  assert.deepEqual(validateInputs(emptyInputs()), { ok: true, errors: [] });
  const first = emptyInputs();
  first.people.changed = {};
  assert.deepEqual(emptyInputs().people, {});
});

test('isUuid accepts lowercase hyphenated 8-4-4-4-12 hex and nothing else', () => {
  assert.equal(isUuid(FULL), true);
  assert.equal(isUuid('123e4567-e89b-12d3-a456-426614174000'), true);
  const bad = [
    FULL.toUpperCase(),
    FULL.replaceAll('-', ''),
    `${FULL}0`,
    FULL.slice(1),
    `${FULL}\n`,
    ` ${FULL}`,
    'g0000000-0000-4000-8000-0000000000a1',
    'not-a-uuid',
    '',
    null,
    undefined,
    42,
    {},
  ];
  for (const value of bad) assert.equal(isUuid(value), false, `should refuse ${String(value)}`);
});

test('isTimestamp accepts a zone and refuses anything that is not a real moment', () => {
  const good = [
    '2026-12-04T15:30:00Z',
    '2026-12-04T15:30:00+00:00',
    '2026-12-04T15:30:00-05:00',
    '2026-12-04T15:30:00.5Z',
    '2026-12-04T15:30:00.123456+05:30',
    '2026-12-31T23:59:59Z',
    '2028-02-29T23:59:59Z', // a leap day
    '2000-02-29T00:00:00Z', // divisible by 400, so a leap year
  ];
  for (const value of good) assert.equal(isTimestamp(value), true, value);
  const bad = [
    '2026-12-04T15:30:00', // no zone
    '2026-12-04T15:30:00.123', // no zone after a fraction
    '2026-12-04T15:30Z', // no seconds
    '2026-12-04', // a date only
    '2026-12-04 15:30:00Z', // a space instead of T
    '2026-12-04t15:30:00z', // lower case
    '2026-12-04T15:30:00.Z', // a dot with no digits
    '2026-12-04T15:30:00.1234567Z', // seven fraction digits
    '2026-12-04T15:30:00+0500', // an offset without a colon
    '2026-12-04T15:30:00+05', // an offset without minutes
    '2026-02-30T10:00:00Z', // there is no 30 February
    '2026-02-29T10:00:00Z', // 2026 is not a leap year
    '2100-02-29T10:00:00Z', // 2100 is not a leap year either
    '2026-04-31T10:00:00Z', // April has 30 days
    '2026-13-01T10:00:00Z', // month 13
    '2026-00-10T10:00:00Z', // month 0
    '2026-12-00T10:00:00Z', // day 0
    '2026-12-04T24:00:00Z', // hour 24
    '2026-12-04T10:60:00Z', // minute 60
    '2026-12-04T10:00:60Z', // second 60
    '2026-12-04T10:00:00+24:00', // a zone hour of 24
    '2026-12-04T10:00:00+05:60', // a zone minute of 60
    ' 2026-12-04T10:00:00Z',
    '2026-12-04T10:00:00Z ',
    '2026-12-04T10:00:00Z\n',
    '',
    'yesterday',
    1796398200,
    null,
    undefined,
    new Date(),
  ];
  for (const value of bad) assert.equal(isTimestamp(value), false, `should refuse ${String(value)}`);
});

// --- the top level --------------------------------------------------------

test('all five top-level keys are required', () => {
  for (const key of ['schema_version', 'people', 'group_rosters', 'on_camera_overrides', 'confidential_clips']) {
    assertRefusedWith(inputs => { delete inputs[key]; }, `${key}: missing`);
  }
});

test('schema_version must be exactly 1', () => {
  assert.equal(INPUTS_SCHEMA_VERSION, 1);
  for (const bad of [0, 2, '1', null, true, 1.5]) {
    assertRefusedWith(inputs => { inputs.schema_version = bad; }, 'schema_version: must be 1');
  }
});

test('an unknown top-level key is refused, so a typo is caught', () => {
  assertRefusedWith(inputs => { inputs.confidential_clip = []; }, 'confidential_clip: unknown key');
});

test('the file must be an object, and each collection must have its own type', () => {
  for (const bad of [null, [], 'text', 7, true, undefined]) {
    assert.deepEqual(validateInputs(bad), { ok: false, errors: ['(top level): not an object'] });
  }
  assertRefusedWith(inputs => { inputs.people = []; }, 'people: not an object');
  assertRefusedWith(inputs => { inputs.group_rosters = 'x'; }, 'group_rosters: not an object');
  assertRefusedWith(inputs => { inputs.on_camera_overrides = null; }, 'on_camera_overrides: not an object');
  assertRefusedWith(inputs => { inputs.confidential_clips = {}; }, 'confidential_clips: not a list');
});

// --- people ---------------------------------------------------------------

test('an error starts with the path of the problem, in the form the brief gives', () => {
  const { errors } = check(inputs => { inputs.people[FULL].delivery.notice_at = '2026-12-04T10:00:00'; });
  assert.deepEqual(errors, [`people.${FULL}.delivery.notice_at: not a timestamp with a zone`]);
});

test('a person key must be a uuid', () => {
  assertRefusedWith(inputs => { inputs.people['Sample Person One'] = {}; }, 'people.Sample Person One: participant id is not a uuid');
  const shouted = FULL.toUpperCase();
  assertRefusedWith(inputs => { inputs.people[shouted] = {}; }, `people.${shouted}: participant id is not a uuid`);
});

test('a person must be an object, and may be an empty one', () => {
  for (const bad of [null, [], 'text', 5]) {
    assertRefusedWith(inputs => { inputs.people[EMPTY] = bad; }, `people.${EMPTY}: not an object`);
  }
  assert.equal(check(inputs => { inputs.people[EMPTY] = {}; }).ok, true);
});

test('an unknown section is refused', () => {
  assertRefusedWith(inputs => { inputs.people[EMPTY].notes = {}; }, `people.${EMPTY}.notes: unknown section`);
  assertRefusedWith(inputs => { inputs.people[EMPTY].constructor = {}; }, `people.${EMPTY}.constructor: unknown section`);
});

test('a section must be an object', () => {
  for (const section of Object.keys(SECTION_FIELDS)) {
    for (const bad of [null, [], 'text']) {
      assertRefusedWith(inputs => { inputs.people[FULL][section] = bad; }, `people.${FULL}.${section}: not an object`);
    }
  }
});

for (const [section, fields] of Object.entries(SECTION_FIELDS)) {
  for (const field of fields) {
    test(`people: ${section}.${field} is required`, () => {
      assertRefusedWith(inputs => { delete inputs.people[FULL][section][field]; }, `people.${FULL}.${section}.${field}: missing`);
    });
  }
  test(`people: ${section} refuses an extra key`, () => {
    assertRefusedWith(inputs => { inputs.people[FULL][section].extra = 1; }, `people.${FULL}.${section}.extra: unknown key`);
  });
}

test('public_leader_id must be written out: null is fine, leaving it out is not', () => {
  assert.equal(FIXTURE.people[NEW_IN_2026].match.public_leader_id, null);
  assert.equal(check(inputs => { inputs.people[FULL].match.public_leader_id = null; }).ok, true);
  assertRefusedWith(
    inputs => { delete inputs.people[NEW_IN_2026].match.public_leader_id; },
    `people.${NEW_IN_2026}.match.public_leader_id: missing`,
  );
  for (const bad of ['', FULL.toUpperCase(), 'not-a-uuid', 7, false]) {
    assertRefusedWith(
      inputs => { inputs.people[FULL].match.public_leader_id = bad; },
      `people.${FULL}.match.public_leader_id: not a uuid or null`,
    );
  }
});

const BAD_FIELD_VALUES = [
  ['profile', 'role', '', 'empty'],
  ['profile', 'role', '   ', 'empty'],
  ['profile', 'role', ' Fractional Chief Sample Officer', 'has leading or trailing whitespace'],
  ['profile', 'role', 7, 'not text'],
  ['profile', 'company', 'Sample Works ', 'has leading or trailing whitespace'],
  ['profile', 'company', '', 'empty'],
  ['profile', 'company', 7, 'not text or null'],
  ['profile', 'company', false, 'not text or null'],
  ['delivery', 'gmail_message_id', '', 'empty'],
  ['delivery', 'gmail_message_id', ' sample-message-0001', 'has leading or trailing whitespace'],
  ['delivery', 'gmail_message_id', 12, 'not text'],
  ['exception', 'reference', '  ', 'empty'],
  ['exception', 'reference', 'sample-exception-0001\n', 'has leading or trailing whitespace'],
  ['headshot', 'deliverable_id', 'not-a-uuid', 'not a uuid'],
  ['headshot', 'deliverable_id', null, 'not a uuid'],
  ['headshot', 'use_retouched', 'yes', 'not true or false'],
  ['headshot', 'use_retouched', 1, 'not true or false'],
  ['headshot', 'use_retouched', null, 'not true or false'],
];

test('each section field refuses a value of the wrong kind', () => {
  for (const [section, field, bad, reason] of BAD_FIELD_VALUES) {
    assertRefusedWith(
      inputs => { inputs.people[FULL][section][field] = bad; },
      `people.${FULL}.${section}.${field}: ${reason}`,
    );
  }
});

test('use_retouched may be false', () => {
  assert.equal(check(inputs => { inputs.people[FULL].headshot.use_retouched = false; }).ok, true);
});

test('a company of null is accepted, as a confirmed none, but a role of null is not', () => {
  assert.deepEqual(check(inputs => { inputs.people[FULL].profile.company = null; }), { ok: true, errors: [] });
  assertRefusedWith(inputs => { inputs.people[FULL].profile.role = null; }, `people.${FULL}.profile.role: not text`);
});

// One test per kind of bad timestamp, run against every field that holds one.
function everyTimestampFieldRefuses(bad) {
  for (const [section, field] of TIMESTAMP_FIELDS) {
    assertRefusedWith(
      inputs => { inputs.people[FULL][section][field] = bad; },
      `people.${FULL}.${section}.${field}: not a timestamp with a zone`,
    );
  }
  assertRefusedWith(
    inputs => { inputs.group_rosters[FAMILY].confirmed_at = bad; },
    `group_rosters.${FAMILY}.confirmed_at: not a timestamp with a zone`,
  );
  assertRefusedWith(
    inputs => { inputs.on_camera_overrides[FORMAT].confirmed_at = bad; },
    `on_camera_overrides.${FORMAT}.confirmed_at: not a timestamp with a zone`,
  );
}

test('a timestamp with no zone is refused everywhere', () => {
  everyTimestampFieldRefuses('2026-12-04T10:00:00');
});

test('a date that does not exist (30 February) is refused everywhere', () => {
  everyTimestampFieldRefuses('2026-02-30T10:00:00Z');
});

test('hour 24 is refused everywhere', () => {
  everyTimestampFieldRefuses('2026-12-04T24:00:00Z');
});

test('a timestamp that is not text is refused', () => {
  everyTimestampFieldRefuses(1796398200);
});

// --- group rosters --------------------------------------------------------

const roster = inputs => inputs.group_rosters[FAMILY];

test('a roster is fine with only participants or only others', () => {
  assert.equal(check(inputs => { roster(inputs).others = []; }).ok, true);
  assert.equal(check(inputs => { roster(inputs).participants = []; }).ok, true);
});

test('a roster with no participants and no others is refused', () => {
  assertRefusedWith(
    inputs => {
      roster(inputs).participants = [];
      roster(inputs).others = [];
    },
    `group_rosters.${FAMILY}: participants and others are both empty`,
  );
});

test('a roster needs exactly participants, others and confirmed_at', () => {
  for (const field of ['participants', 'others', 'confirmed_at']) {
    assertRefusedWith(inputs => { delete roster(inputs)[field]; }, `group_rosters.${FAMILY}.${field}: missing`);
  }
  assertRefusedWith(inputs => { roster(inputs).extra = 1; }, `group_rosters.${FAMILY}.extra: unknown key`);
  assertRefusedWith(inputs => { inputs.group_rosters[FAMILY] = []; }, `group_rosters.${FAMILY}: not an object`);
});

test('a roster refuses a repeated participant and anything that is not a uuid', () => {
  assertRefusedWith(
    inputs => { roster(inputs).participants = [FULL, NEW_IN_2026, FULL]; },
    `group_rosters.${FAMILY}.participants[2]: duplicate of [0]`,
  );
  assertRefusedWith(
    inputs => { roster(inputs).participants = ['Sample Person One']; },
    `group_rosters.${FAMILY}.participants[0]: not a uuid`,
  );
  assertRefusedWith(inputs => { roster(inputs).participants = FULL; }, `group_rosters.${FAMILY}.participants: not a list`);
});

test('an entry in others needs a clean label and a true or false cleared', () => {
  const other = inputs => roster(inputs).others[0];
  const at = `group_rosters.${FAMILY}.others[0]`;
  assertRefusedWith(inputs => { delete other(inputs).label; }, `${at}.label: missing`);
  assertRefusedWith(inputs => { delete other(inputs).cleared; }, `${at}.cleared: missing`);
  assertRefusedWith(inputs => { other(inputs).extra = true; }, `${at}.extra: unknown key`);
  assertRefusedWith(inputs => { other(inputs).label = ''; }, `${at}.label: empty`);
  assertRefusedWith(inputs => { other(inputs).label = ' Sample Guest One'; }, `${at}.label: has leading or trailing whitespace`);
  assertRefusedWith(inputs => { other(inputs).label = 4; }, `${at}.label: not text`);
  assertRefusedWith(inputs => { other(inputs).cleared = 'yes'; }, `${at}.cleared: not true or false`);
  assertRefusedWith(inputs => { roster(inputs).others = ['Sample Guest One']; }, `${at}: not an object`);
  assertRefusedWith(inputs => { roster(inputs).others = 'x'; }, `group_rosters.${FAMILY}.others: not a list`);
  assert.equal(check(inputs => { other(inputs).cleared = false; }).ok, true);
});

// --- on-camera overrides --------------------------------------------------

const override = inputs => inputs.on_camera_overrides[FORMAT];

test('an override needs at least one participant', () => {
  assertRefusedWith(
    inputs => { override(inputs).participants = []; },
    `on_camera_overrides.${FORMAT}.participants: must not be empty`,
  );
});

test('an override refuses a repeated participant and anything that is not a uuid', () => {
  assertRefusedWith(
    inputs => { override(inputs).participants = [NEW_IN_2026, NEW_IN_2026]; },
    `on_camera_overrides.${FORMAT}.participants[1]: duplicate of [0]`,
  );
  assertRefusedWith(
    inputs => { override(inputs).participants = ['x']; },
    `on_camera_overrides.${FORMAT}.participants[0]: not a uuid`,
  );
  assertRefusedWith(inputs => { override(inputs).participants = null; }, `on_camera_overrides.${FORMAT}.participants: not a list`);
});

test('an override has exactly participants and confirmed_at', () => {
  for (const field of ['participants', 'confirmed_at']) {
    assertRefusedWith(inputs => { delete override(inputs)[field]; }, `on_camera_overrides.${FORMAT}.${field}: missing`);
  }
  assertRefusedWith(inputs => { override(inputs).others = []; }, `on_camera_overrides.${FORMAT}.others: unknown key`);
});

test('roster and override keys are non-empty, at most 200 characters, with no outer whitespace', () => {
  for (const collection of ['group_rosters', 'on_camera_overrides']) {
    const rename = key => inputs => { inputs[collection] = { [key]: Object.values(inputs[collection])[0] }; };
    assert.equal(check(rename('a'.repeat(200))).ok, true);
    assertRefusedWith(rename('a'.repeat(201)), `${collection}.${'a'.repeat(201)}: key is longer than 200 characters`);
    assertRefusedWith(rename(''), `${collection}.: key is empty`);
    assertRefusedWith(rename('Sample Clip '), `${collection}.Sample Clip : key has leading or trailing whitespace ("Sample Clip ")`);
    assertRefusedWith(rename(' Sample Clip'), `${collection}. Sample Clip: key has leading or trailing whitespace (" Sample Clip")`);
  }
});

// --- confidential clips ---------------------------------------------------

test('confidential clips are unique, trimmed, non-empty text', () => {
  assert.equal(check(inputs => { inputs.confidential_clips = []; }).ok, true);
  assertRefusedWith(
    inputs => { inputs.confidential_clips = ['localtest-format-9', 'localtest-format-8', 'localtest-format-9']; },
    'confidential_clips[2]: duplicate of [0]',
  );
  assertRefusedWith(inputs => { inputs.confidential_clips = ['']; }, 'confidential_clips[0]: empty');
  assertRefusedWith(inputs => { inputs.confidential_clips = ['localtest-format-9 ']; }, 'confidential_clips[0]: has leading or trailing whitespace');
  assertRefusedWith(inputs => { inputs.confidential_clips = [9]; }, 'confidential_clips[0]: not text');
});

// --- confirmations: the owner's words --------------------------------------

// Every confirmed_at in the fixture, as written, in the order the file has them.
const FIXTURE_CONFIRMED = [
  { path: `people.${FULL}.match.confirmed_at`, participant_id: FULL, at: '2026-12-01T15:30:00Z' },
  { path: `people.${FULL}.profile.confirmed_at`, participant_id: FULL, at: '2026-12-01T10:31:00-05:00' },
  { path: `people.${FULL}.delivery.confirmed_at`, participant_id: FULL, at: '2026-12-01T15:32:00+00:00' },
  { path: `people.${NEW_IN_2026}.match.confirmed_at`, participant_id: NEW_IN_2026, at: '2026-12-01T15:40:00Z' },
  { path: `people.${NEW_IN_2026}.profile.confirmed_at`, participant_id: NEW_IN_2026, at: '2026-12-01T15:41:00Z' },
  { path: `people.${NEW_IN_2026}.delivery.confirmed_at`, participant_id: NEW_IN_2026, at: '2026-12-01T15:42:00Z' },
  { path: `group_rosters.${FAMILY}.confirmed_at`, participant_id: null, at: '2026-12-02T10:00:00Z' },
  { path: `on_camera_overrides.${FORMAT}.confirmed_at`, participant_id: null, at: '2026-12-02T10:05:00Z' },
];
// The last entry withWords adds: words about something no confirmed_at points to.
const LAST = FIXTURE_CONFIRMED.length;

// Gives the inputs one entry for each time the fixture confirms something, then one more.
function withWords(inputs) {
  inputs.confirmations = [
    ...FIXTURE_CONFIRMED.map(({ at }, index) => ({ at, words: `Sample words ${index + 1}`, about: `Sample question ${index + 1}` })),
    { at: '2026-12-03T09:00:00Z', words: 'Sample words about someone left out', about: 'Sample: who stays out of the file' },
  ];
}

test('a file without confirmations is still accepted, and then no confirmation in it carries words', () => {
  assert.equal(Object.hasOwn(FIXTURE, 'confirmations'), false);
  assert.deepEqual(validateInputs(FIXTURE), { ok: true, errors: [] });
  assert.deepEqual(confirmationsWithoutWords(FIXTURE), FIXTURE_CONFIRMED);
  assert.deepEqual(confirmationsWithoutWords(emptyInputs()), []);
});

test('confirmations that carry every confirmed_at are accepted, and then nothing lacks words', () => {
  const inputs = structuredClone(FIXTURE);
  withWords(inputs);
  assert.deepEqual(validateInputs(inputs), { ok: true, errors: [] });
  assert.deepEqual(confirmationsWithoutWords(inputs), []);
  assert.deepEqual(parseInputs(JSON.stringify(inputs)), inputs);
});

test('one entry carries every confirmation made at its time, and an entry no confirmed_at names is fine', () => {
  const inputs = structuredClone(FIXTURE);
  const at = '2026-12-08T12:40:46-05:00';
  for (const id of [FULL, NEW_IN_2026]) {
    for (const section of ['match', 'profile', 'delivery']) inputs.people[id][section].confirmed_at = at;
  }
  inputs.group_rosters[FAMILY].confirmed_at = at;
  inputs.on_camera_overrides[FORMAT].confirmed_at = at;
  inputs.confirmations = [
    { at, words: 'Sample yes', about: 'Sample question' },
    { at: '2026-12-08T12:44:17-05:00', words: 'Sample: leave someone out for now', about: 'Sample: who stays out of the file' },
  ];
  assert.deepEqual(validateInputs(inputs), { ok: true, errors: [] });
  assert.deepEqual(confirmationsWithoutWords(inputs), []);
});

test('with a confirmations list, a confirmed_at with no entry at its time is refused, by path', () => {
  for (const { path, at } of FIXTURE_CONFIRMED) {
    assertRefusedWith(
      inputs => {
        withWords(inputs);
        inputs.confirmations = inputs.confirmations.filter(entry => entry.at !== at);
      },
      `${path}: no entry in confirmations at this time`,
    );
  }
  const inputs = structuredClone(FIXTURE);
  withWords(inputs);
  inputs.confirmations.shift();
  assert.deepEqual(confirmationsWithoutWords(inputs), [FIXTURE_CONFIRMED[0]]);
});

test('an entry must give the time as the file writes it, not the same moment written another way', () => {
  assertRefusedWith(
    inputs => {
      withWords(inputs);
      inputs.confirmations.find(entry => entry.at === '2026-12-01T10:31:00-05:00').at = '2026-12-01T15:31:00Z';
    },
    `people.${FULL}.profile.confirmed_at: no entry in confirmations at this time`,
  );
});

test('an empty confirmations list carries no words, so every confirmed_at is refused', () => {
  assertRefusedWith(
    inputs => { inputs.confirmations = []; },
    ...FIXTURE_CONFIRMED.map(({ path }) => `${path}: no entry in confirmations at this time`),
  );
});

test('confirmations must be a list of objects', () => {
  for (const bad of [{}, 'text', null, 7, true]) {
    assertRefusedWith(inputs => { inputs.confirmations = bad; }, 'confirmations: not a list');
  }
  for (const bad of [null, [], 'text', 7]) {
    assertRefusedWith(inputs => { withWords(inputs); inputs.confirmations[LAST] = bad; }, `confirmations[${LAST}]: not an object`);
  }
});

test('an entry has exactly at, words and about', () => {
  for (const field of ['at', 'words', 'about']) {
    assertRefusedWith(inputs => { withWords(inputs); delete inputs.confirmations[LAST][field]; }, `confirmations[${LAST}].${field}: missing`);
  }
  assertRefusedWith(inputs => { withWords(inputs); inputs.confirmations[LAST].by = 'Sample'; }, `confirmations[${LAST}].by: unknown key`);
});

test('an entry refuses a value of the wrong kind', () => {
  const cases = [
    ['at', '2026-12-03T09:00:00', 'not a timestamp with a zone'],
    ['at', '2026-02-30T09:00:00Z', 'not a timestamp with a zone'],
    ['at', null, 'not a timestamp with a zone'],
    ['words', '', 'empty'],
    ['words', ' Sample yes', 'has leading or trailing whitespace'],
    ['words', 7, 'not text'],
    ['about', '   ', 'empty'],
    ['about', null, 'not text'],
  ];
  for (const [field, bad, reason] of cases) {
    assertRefusedWith(inputs => { withWords(inputs); inputs.confirmations[LAST][field] = bad; }, `confirmations[${LAST}].${field}: ${reason}`);
  }
});

test('two entries at the same time, as written, are refused', () => {
  assertRefusedWith(
    inputs => {
      withWords(inputs);
      inputs.confirmations.push({ at: FIXTURE_CONFIRMED[0].at, words: 'Sample other words', about: 'Sample other question' });
    },
    `confirmations[${LAST + 1}].at: the same time as [0]`,
  );
});

// --- review: the review before going live (decision 40) --------------------

const REVIEW = () => ({
  owner: { confirmed_at: '2026-12-09T10:00:00-05:00' },
  second: { by: 'Sample Colleague', cleared_at: '2026-12-09T09:30:00-05:00', reference: 'sample colleague note' },
  sent: { at: '2026-12-09T11:00:00-05:00', gmail_message_id: 'sample-message-0003' },
  reply: { at: '2026-12-10T08:00:00-05:00', reference: 'sample reply', asks_for_changes: true },
  waived: { confirmed_at: '2026-12-10T09:00:00-05:00' },
});
const REVIEW_FIELDS = {
  owner: ['confirmed_at'],
  second: ['by', 'cleared_at', 'reference'],
  sent: ['at', 'gmail_message_id'],
  reply: ['at', 'reference', 'asks_for_changes'],
  waived: ['confirmed_at'],
};
const withReview = (review = REVIEW()) => inputs => { inputs.people[NEW_IN_2026].review = review; };
const REVIEW_PATH = `people.${NEW_IN_2026}.review`;

test('a review may have all five parts, any one of them but a reply, or none', () => {
  assert.deepEqual(check(withReview()), { ok: true, errors: [] });
  assert.deepEqual(check(withReview({})), { ok: true, errors: [] });
  for (const part of ['owner', 'second', 'sent', 'waived']) {
    assert.deepEqual(check(withReview({ [part]: REVIEW()[part] })), { ok: true, errors: [] }, part);
  }
  assert.equal(check(withReview({ ...REVIEW(), reply: { ...REVIEW().reply, asks_for_changes: false } })).ok, true);
});

test('a review is an object of known parts, each complete, with no extra keys', () => {
  for (const bad of [null, [], 'text', true]) assertRefusedWith(withReview(bad), `${REVIEW_PATH}: not an object`);
  assertRefusedWith(withReview({ ...REVIEW(), notes: {} }), `${REVIEW_PATH}.notes: unknown key`);
  for (const [part, fields] of Object.entries(REVIEW_FIELDS)) {
    for (const bad of [null, [], 'text']) {
      const review = REVIEW();
      review[part] = bad;
      assertRefusedWith(withReview(review), `${REVIEW_PATH}.${part}: not an object`);
    }
    for (const field of fields) {
      const review = REVIEW();
      delete review[part][field];
      assertRefusedWith(withReview(review), `${REVIEW_PATH}.${part}.${field}: missing`);
    }
    const review = REVIEW();
    review[part].extra = 1;
    assertRefusedWith(withReview(review), `${REVIEW_PATH}.${part}.extra: unknown key`);
  }
});

test('each review field refuses a value of the wrong kind', () => {
  const cases = [
    ['owner', 'confirmed_at', '2026-12-09 10:00', 'not a timestamp with a zone'],
    ['second', 'by', ' Sample Colleague', 'has leading or trailing whitespace'],
    ['second', 'cleared_at', '2026-12-09', 'not a timestamp with a zone'],
    ['second', 'reference', '', 'empty'],
    ['sent', 'at', 1765296000000, 'not a timestamp with a zone'],
    ['sent', 'gmail_message_id', null, 'not text'],
    ['reply', 'at', '2026-02-30T08:00:00Z', 'not a timestamp with a zone'],
    ['reply', 'reference', 7, 'not text'],
    ['reply', 'asks_for_changes', 'no', 'not true or false'],
    ['waived', 'confirmed_at', null, 'not a timestamp with a zone'],
  ];
  for (const [part, field, bad, reason] of cases) {
    const review = REVIEW();
    review[part][field] = bad;
    assertRefusedWith(withReview(review), `${REVIEW_PATH}.${part}.${field}: ${reason}`);
  }
});

test('a reply needs the email it answers, and cannot come before it', () => {
  const { reply } = REVIEW();
  assertRefusedWith(withReview({ reply }), `${REVIEW_PATH}.reply: a reply needs the email it answers (review.sent)`);
  const early = REVIEW();
  early.reply.at = '2026-12-09T10:59:59-05:00';
  assertRefusedWith(withReview(early), `${REVIEW_PATH}.reply.at: before the email it answers (review.sent.at)`);
  const same = REVIEW();
  same.reply.at = '2026-12-09T16:00:00Z';
  assert.equal(check(withReview(same)).ok, true, 'the same moment, written another way, is not before it');
});

test("the owner's clearing and waiver are confirmations, needing an entry when the file has a list", () => {
  const owner = { path: `${REVIEW_PATH}.owner.confirmed_at`, participant_id: NEW_IN_2026, at: '2026-12-09T10:00:00-05:00' };
  const waived = { path: `${REVIEW_PATH}.waived.confirmed_at`, participant_id: NEW_IN_2026, at: '2026-12-10T09:00:00-05:00' };
  const inputs = structuredClone(FIXTURE);
  withReview()(inputs);
  assert.deepEqual(confirmationsWithoutWords(inputs), [...FIXTURE_CONFIRMED.slice(0, 6), owner, waived, ...FIXTURE_CONFIRMED.slice(6)]);
  assertRefusedWith(
    next => { withReview()(next); withWords(next); },
    `${owner.path}: no entry in confirmations at this time`,
    `${waived.path}: no entry in confirmations at this time`,
  );
  const covered = check(next => {
    withReview()(next);
    withWords(next);
    next.confirmations.push(
      { at: owner.at, words: 'Sample: their page looks good', about: 'Sample: is their page ready' },
      { at: waived.at, words: 'Sample: no need to wait', about: 'Sample: wait for their answer' },
    );
  });
  assert.deepEqual(covered, { ok: true, errors: [] });
});

test('confirmationsWithoutWords never throws, whatever it is given', () => {
  const odd = [undefined, null, 0, 'text', [], {}, { people: null }, { people: { x: null, y: { match: 5 } } }, { group_rosters: [] }, { confirmations: 'x' }];
  for (const value of odd) assert.ok(Array.isArray(confirmationsWithoutWords(value)));
});

// --- reporting ------------------------------------------------------------

test('validateInputs reports every problem at once, each starting with its path', () => {
  const result = check(inputs => {
    inputs.surprise = true;
    inputs.schema_version = 2;
    inputs.people[FULL].delivery.notice_at = '2026-02-30T10:00:00Z';
    delete inputs.people[FULL].match.confirmed_at;
    inputs.people['not-a-uuid'] = {};
    inputs.group_rosters[FAMILY].participants = [FULL, FULL];
    inputs.on_camera_overrides[FORMAT].participants = [];
    inputs.confidential_clips.push('localtest-format-9');
  });
  assert.equal(result.ok, false);
  assert.deepEqual([...result.errors].sort(), [
    'confidential_clips[1]: duplicate of [0]',
    `group_rosters.${FAMILY}.participants[1]: duplicate of [0]`,
    `on_camera_overrides.${FORMAT}.participants: must not be empty`,
    'people.not-a-uuid: participant id is not a uuid',
    `people.${FULL}.delivery.notice_at: not a timestamp with a zone`,
    `people.${FULL}.match.confirmed_at: missing`,
    'schema_version: must be 1',
    'surprise: unknown key',
  ].sort());
});

test('validateInputs never throws, whatever it is given', () => {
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
    {
      schema_version: 1,
      people: { [FULL]: { match: [], profile: null, delivery: 3 } },
      group_rosters: { a: null, b: [] },
      on_camera_overrides: { c: 5 },
      confidential_clips: [null, {}, []],
    },
    Object.create(null),
    new Map(),
    () => {},
    Symbol('x'),
    10n,
  ];
  for (const value of odd) {
    const result = validateInputs(value);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every(error => typeof error === 'string' && error.length > 0));
  }
});

// --- parseInputs ----------------------------------------------------------

test('parseInputs returns the inputs for good text', () => {
  assert.deepEqual(parseInputs(fs.readFileSync(FIXTURE_URL, 'utf8')), FIXTURE);
  assert.deepEqual(parseInputs(JSON.stringify(emptyInputs())), emptyInputs());
});

test('parseInputs throws CV_INPUTS_INVALID with every problem listed, one per line', () => {
  const broken = structuredClone(FIXTURE);
  broken.schema_version = 2;
  broken.confidential_clips = 'x';
  broken.people[FULL].headshot.use_retouched = 'yes';
  assert.throws(
    () => parseInputs(JSON.stringify(broken)),
    error => {
      assert.ok(error instanceof Error);
      assert.equal(error.code, 'CV_INPUTS_INVALID');
      assert.equal(error.errors.length, 3);
      assert.deepEqual(error.errors, validateInputs(broken).errors);
      const lines = error.message.split('\n');
      assert.match(lines[0], /3 problems/);
      assert.deepEqual(lines.slice(1), error.errors);
      return true;
    },
  );
});

test('parseInputs refuses text that is not JSON, as one problem in the same form', () => {
  for (const text of ['', '{ not json', '{"schema_version": 1,}', 'undefined']) {
    assert.throws(
      () => parseInputs(text),
      error => {
        assert.equal(error.code, 'CV_INPUTS_INVALID');
        assert.equal(error.errors.length, 1);
        assert.match(error.errors[0], /^\(top level\): not valid JSON \(/);
        assert.match(error.message, /1 problem:/);
        assert.ok(error.message.includes(error.errors[0]));
        return true;
      },
    );
  }
});

test('parseInputs refuses JSON that is not an object', () => {
  for (const text of ['null', '[]', '"text"', '7']) {
    assert.throws(() => parseInputs(text), error => {
      assert.equal(error.code, 'CV_INPUTS_INVALID');
      assert.deepEqual(error.errors, ['(top level): not an object']);
      return true;
    });
  }
});

// --- noticeValues ---------------------------------------------------------

test('noticeValues is sorted by participant id and keeps each time as written', () => {
  const low = '00000000-0000-4000-8000-000000000001';
  const middle = '00000000-0000-4000-8000-000000000002';
  const high = '00000000-0000-4000-8000-000000000003';
  const delivery = noticeAt => ({ notice_at: noticeAt, gmail_message_id: 'sample-message', confirmed_at: '2026-12-01T00:00:00Z' });
  const inputs = emptyInputs();
  // Written out of order on purpose. The middle person has no delivery section.
  inputs.people[high] = { delivery: delivery('2026-11-20T09:15:00.250Z') };
  inputs.people[middle] = { exception: { reference: 'sample-exception', recorded_at: '2026-12-01T00:00:00Z' } };
  inputs.people[low] = { delivery: delivery('2026-11-18T14:00:00-05:00') };
  assert.equal(validateInputs(inputs).ok, true);

  assert.deepEqual(noticeValues(inputs), [
    { participant_id: low, notice_at: '2026-11-18T14:00:00-05:00' },
    { participant_id: high, notice_at: '2026-11-20T09:15:00.250Z' },
  ]);
  assert.deepEqual(noticeValues(emptyInputs()), []);
});

test('noticeValues honours the participants filter', () => {
  const [first, second] = noticeValues(FIXTURE);
  assert.equal(first.participant_id, FULL);
  assert.equal(second.participant_id, NEW_IN_2026);
  assert.deepEqual(noticeValues(FIXTURE, { participants: [NEW_IN_2026] }), [second]);
  assert.deepEqual(noticeValues(FIXTURE, { participants: [NEW_IN_2026, FULL] }), [first, second]);
  // An id with no delivery section, or not in the file at all, adds nothing.
  assert.deepEqual(noticeValues(FIXTURE, { participants: [EMPTY, '00000000-0000-4000-8000-0000000000ff'] }), []);
  assert.deepEqual(noticeValues(FIXTURE, { participants: [] }), []);
  assert.deepEqual(noticeValues(FIXTURE, { participants: undefined }), [first, second]);
  assert.equal(first.notice_at, '2026-11-20T09:15:00.250Z');
  assert.equal(second.notice_at, '2026-11-18T14:00:00-05:00');
});

// ===========================================================================
// The path guard

// A temp folder that is removed when the test ends. Tests that touch the disk use these and
// nothing else.
function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-public-2026-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const envFor = root => ({ env: { [ENV_OUTPUT_ROOT]: root } });
const NO_OVERRIDE = { env: {} };

// The call must throw a CV_PATH_REFUSED error whose message contains every text in `mentions`.
function assertRefused(call, ...mentions) {
  assert.throws(call, error => {
    assert.ok(error instanceof Error, 'a refusal is an Error');
    assert.equal(error.code, 'CV_PATH_REFUSED', error.message);
    for (const mention of mentions) {
      assert.ok(error.message.includes(mention), `the message should mention ${mention}: ${error.message}`);
    }
    return true;
  });
}

test('isBatchId accepts plain lowercase ids and refuses everything else', () => {
  const good = ['pilot-2026-12', 'a', '0', 'a-b', 'a1', 'x'.repeat(64), `a${'-'.repeat(62)}b`];
  for (const value of good) assert.equal(isBatchId(value), true, value);
  const bad = [
    'Pilot',
    'a/b',
    '..',
    '.',
    '',
    '-a',
    'a-',
    '-',
    'x'.repeat(65),
    'a_b',
    'a b',
    'a.b',
    'pilot\n',
    '\npilot',
    'a\0b',
    null,
    undefined,
    7,
    ['a'],
  ];
  for (const value of bad) assert.equal(isBatchId(value), false, `should refuse ${JSON.stringify(value)}`);
});

test('the constants and the default folder say where private files go', () => {
  assert.equal(OUTPUT_ROOT_RELATIVE, 'docs/review-packets/public-2026');
  assert.equal(ENV_OUTPUT_ROOT, 'CV_PUBLIC_2026_OUTPUT_ROOT');
  assert.ok(path.isAbsolute(REPO_ROOT));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'package.json')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'public-2026', 'lib', 'paths.mjs')));
  const expected = path.join(REPO_ROOT, 'docs', 'review-packets', 'public-2026');
  assert.equal(outputRoot(NO_OVERRIDE), expected);
  assert.equal(outputRoot({ env: { [ENV_OUTPUT_ROOT]: '' } }), expected);
  assert.equal(batchDir('pilot-2026-12', NO_OVERRIDE), path.join(expected, 'pilot-2026-12'));
});

test('assertIgnored passes for the default folder, which .gitignore covers', () => {
  assert.doesNotThrow(() => assertIgnored(NO_OVERRIDE));
});

test('an override folder outside the repository is used as given', t => {
  const tmp = makeTmp(t);
  assert.equal(outputRoot(envFor(tmp)), tmp);
  assert.equal(batchDir('pilot', envFor(tmp)), path.join(tmp, 'pilot'));
  assert.equal(resolveInBatch('pilot', 'a/b.txt', envFor(tmp)), path.join(tmp, 'pilot', 'a', 'b.txt'));
  assert.doesNotThrow(() => assertIgnored(envFor(tmp)));
});

test('an override that is not an absolute path is refused', () => {
  for (const bad of ['relative/folder', '.', '..', '~/private', ' /tmp/x', 42]) {
    assertRefused(() => outputRoot(envFor(bad)), ENV_OUTPUT_ROOT);
    assertRefused(() => assertIgnored(envFor(bad)));
  }
  assertRefused(() => outputRoot(envFor('relative/folder')), '"relative/folder"');
});

test('an override inside the repository is refused, even the default folder itself', () => {
  const inside = [
    REPO_ROOT,
    path.join(REPO_ROOT, 'tests'),
    path.join(REPO_ROOT, 'tests', 'not-there-yet', 'deeper'),
    path.join(REPO_ROOT, OUTPUT_ROOT_RELATIVE),
    path.join(REPO_ROOT, OUTPUT_ROOT_RELATIVE, 'pilot'),
  ];
  // Only calls that never write are made here, so even a broken guard could not create files.
  for (const folder of inside) {
    const opts = envFor(folder);
    assertRefused(() => outputRoot(opts), 'inside the repository');
    assertRefused(() => batchDir('pilot', opts));
    assertRefused(() => resolveInBatch('pilot', 'a.txt', opts));
    assertRefused(() => assertIgnored(opts));
    assertRefused(() => listBatches(opts));
  }
});

test('a link that leads into the repository does not get an override past the check', t => {
  const tmp = makeTmp(t);
  fs.symlinkSync(path.join(REPO_ROOT, 'tests'), path.join(tmp, 'sneaky'));
  assertRefused(() => outputRoot(envFor(path.join(tmp, 'sneaky'))), 'inside the repository');
  assertRefused(() => outputRoot(envFor(path.join(tmp, 'sneaky', 'not-there-yet'))), 'inside the repository');
});

test('spelling the repository path in other letter case does not get past the check', t => {
  const shouted = path.join(REPO_ROOT, 'tests').toUpperCase();
  if (!fs.existsSync(shouted)) {
    t.skip('this disk tells upper and lower case apart, so the shouted path is a different place');
    return;
  }
  assertRefused(() => outputRoot(envFor(shouted)), 'inside the repository');
});

test('an override that contains the repository is refused', () => {
  for (const around of [path.dirname(REPO_ROOT), path.parse(REPO_ROOT).root]) {
    assertRefused(() => outputRoot(envFor(around)), 'contains the repository');
  }
});

test('a bad batch id is refused everywhere, and nothing is created', t => {
  const tmp = makeTmp(t);
  const opts = envFor(tmp);
  for (const id of ['Pilot', 'a/b', '..', '', '-a', 'a-', 'x'.repeat(65), 'a b', undefined, 5]) {
    assertRefused(() => batchDir(id, opts));
    assertRefused(() => resolveInBatch(id, 'a.txt', opts));
    assertRefused(() => writePrivateFile(id, 'a.txt', 'data', opts));
    assertRefused(() => readPrivateFile(id, 'a.txt', opts));
  }
  assertRefused(() => batchDir('Pilot', opts), '"Pilot"');
  assert.deepEqual(fs.readdirSync(tmp), []);
});

// Each bad path, and a word the refusal must use to say why.
const BAD_PATHS = [
  ['../x', '".."'],
  ['a/../../x', '".."'],
  ['a/..', '".."'],
  ['..', '".."'],
  ['.', '"."'],
  ['./a', '"."'],
  ['a/./b', '"."'],
  ['/etc/passwd', 'absolute'],
  ['/', 'absolute'],
  ['a\\b.txt', 'backslash'],
  ['..\\x', 'backslash'],
  ['', 'non-empty'],
  ['a//b', 'empty part'],
  ['a/', 'empty part'],
  ['a\0b', 'NUL'],
];

test('a path that could leave the batch folder is refused, and nothing is created', t => {
  const tmp = makeTmp(t);
  const opts = envFor(tmp);
  for (const [relPath, reason] of BAD_PATHS) {
    const named = JSON.stringify(relPath);
    assertRefused(() => resolveInBatch('pilot', relPath, opts), named, reason);
    assertRefused(() => writePrivateFile('pilot', relPath, 'data', opts), named, reason);
    assertRefused(() => readPrivateFile('pilot', relPath, opts), named, reason);
  }
  for (const notText of [undefined, null, 5, ['a'], {}]) {
    assertRefused(() => resolveInBatch('pilot', notText, opts), 'not text');
    assertRefused(() => writePrivateFile('pilot', notText, 'data', opts));
  }
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('writePrivateFile writes a private file, and readPrivateFile and listBatches see it', t => {
  const tmp = makeTmp(t);
  const opts = envFor(tmp);
  const written = writePrivateFile('pilot-2026-12', 'snapshots/people/one.json', '{"sample":true}\n', opts);

  assert.equal(written, path.join(tmp, 'pilot-2026-12', 'snapshots', 'people', 'one.json'));
  assert.ok(written.startsWith(`${tmp}${path.sep}`), 'the path is under the override folder');
  assert.equal(fs.statSync(written).mode & 0o777, 0o600);
  for (const folder of ['pilot-2026-12', 'pilot-2026-12/snapshots', 'pilot-2026-12/snapshots/people']) {
    assert.equal(fs.statSync(path.join(tmp, ...folder.split('/'))).mode & 0o777, 0o700, folder);
  }
  const read = readPrivateFile('pilot-2026-12', 'snapshots/people/one.json', opts);
  assert.ok(Buffer.isBuffer(read));
  assert.equal(read.toString('utf8'), '{"sample":true}\n');
  assert.deepEqual(listBatches(opts), ['pilot-2026-12']);
});

test('writePrivateFile keeps bytes exactly, replaces an existing file, and leaves no temporary file', t => {
  const tmp = makeTmp(t);
  const opts = envFor(tmp);
  const bytes = Buffer.from([0, 1, 2, 253, 254, 255]);
  const file = writePrivateFile('pilot', 'a/b.bin', bytes, opts);
  assert.deepEqual(readPrivateFile('pilot', 'a/b.bin', opts), bytes);

  fs.chmodSync(file, 0o644);
  writePrivateFile('pilot', 'a/b.bin', 'second', opts);
  assert.equal(readPrivateFile('pilot', 'a/b.bin', opts).toString(), 'second');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'a replaced file is private again');
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'pilot', 'a')), ['b.bin']);
});

test('a write that fails part way removes its temporary file and leaves the target alone', t => {
  const tmp = makeTmp(t);
  const opts = envFor(tmp);
  // The target name is a folder with something in it, so renaming a file over it cannot work.
  fs.mkdirSync(path.join(tmp, 'pilot', 'taken'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'pilot', 'taken', 'inner.txt'), 'kept');
  assert.throws(() => writePrivateFile('pilot', 'taken', 'data', opts), Error);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'pilot')), ['taken']);
  assert.equal(fs.readFileSync(path.join(tmp, 'pilot', 'taken', 'inner.txt'), 'utf8'), 'kept');
});

test('writePrivateFile takes a string or a Buffer and nothing else', t => {
  const tmp = makeTmp(t);
  for (const bad of [undefined, null, 5, {}, ['x']]) {
    assert.throws(() => writePrivateFile('pilot', 'a.txt', bad, envFor(tmp)), TypeError);
  }
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('listBatches lists batch folders in order and ignores everything else', t => {
  const tmp = makeTmp(t);
  const elsewhere = makeTmp(t);
  const opts = envFor(tmp);
  assert.deepEqual(listBatches(envFor(path.join(tmp, 'not-created-yet'))), []);
  for (const name of ['pilot-2026-12', 'alpha', 'Not-A-Batch', '-bad', 'a_b']) fs.mkdirSync(path.join(tmp, name));
  fs.writeFileSync(path.join(tmp, 'beta'), 'a file, not a folder');
  fs.symlinkSync(elsewhere, path.join(tmp, 'linked'));
  assert.deepEqual(listBatches(opts), ['alpha', 'pilot-2026-12']);
});

test('listBatches sorts, whatever order the disk hands the names back in', t => {
  const tmp = makeTmp(t);
  for (const name of ['b2', 'a1', 'c3']) fs.mkdirSync(path.join(tmp, name));
  const real = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args) => real(...args).reverse()); // undone when the test ends
  assert.deepEqual(listBatches(envFor(tmp)), ['a1', 'b2', 'c3']);
});

test('a link inside the batch folder that leads outside the output folder is refused', t => {
  const tmp = makeTmp(t);
  const outside = makeTmp(t);
  const opts = envFor(tmp);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  fs.mkdirSync(path.join(tmp, 'pilot'));
  fs.symlinkSync(outside, path.join(tmp, 'pilot', 'out')); // a link to a folder
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(tmp, 'pilot', 'file')); // a link to a file
  fs.symlinkSync(path.join(outside, 'missing'), path.join(tmp, 'pilot', 'gone')); // a link to nothing

  const leadsOutside = ['out/x.txt', 'out/deeper/x.txt', 'out/secret.txt', 'file'];
  const leadsNowhere = ['gone', 'gone/x.txt'];
  for (const relPath of leadsOutside) {
    assertRefused(() => writePrivateFile('pilot', relPath, 'data', opts), relPath, 'link that leads to', 'outside the output folder');
    assertRefused(() => readPrivateFile('pilot', relPath, opts), relPath, 'link that leads to', 'outside the output folder');
  }
  for (const relPath of leadsNowhere) {
    assertRefused(() => writePrivateFile('pilot', relPath, 'data', opts), relPath, 'link that leads nowhere');
    assertRefused(() => readPrivateFile('pilot', relPath, opts), relPath, 'link that leads nowhere');
  }
  assert.deepEqual(fs.readdirSync(outside), ['secret.txt'], 'nothing was written outside');
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'outside');
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'pilot')).sort(), ['file', 'gone', 'out'], 'no temporary files left');
});

test('a batch folder that is itself a link to somewhere else is refused', t => {
  const tmp = makeTmp(t);
  const outside = makeTmp(t);
  fs.symlinkSync(outside, path.join(tmp, 'pilot'));
  assertRefused(() => writePrivateFile('pilot', 'x.txt', 'data', envFor(tmp)), 'x.txt');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a link that stays inside the output folder is allowed', t => {
  const tmp = makeTmp(t);
  const opts = envFor(tmp);
  fs.mkdirSync(path.join(tmp, 'pilot', 'real'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'pilot', 'real'), path.join(tmp, 'pilot', 'alias'));
  writePrivateFile('pilot', 'alias/x.txt', 'data', opts);
  assert.equal(fs.readFileSync(path.join(tmp, 'pilot', 'real', 'x.txt'), 'utf8'), 'data');
});

// --- the default folder: git must say it is ignored, and "cannot say" means no ---------------
//
// The real output folder is off limits to tests, so these run a copy of the lib folder placed
// inside a temp folder. The copy works out its own repository root from where it sits, so its
// "default folder" is inside the temp folder and the real repository is never involved. Each
// run is a fresh Node process with a cleaned environment: no personal git settings, no GIT_*
// variables, and git on the PATH only when the test wants it.

// A temp folder holding the copy. `git` makes it a repository; `ignore` adds the rule that
// ignores the output folder, the same one the real .gitignore has.
function makeRepoCopy(t, { git, ignore }) {
  const home = makeTmp(t);
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, 'scripts', 'public-2026'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'scripts', 'public-2026', 'lib'), path.join(repo, 'scripts', 'public-2026', 'lib'), { recursive: true });
  if (git) execFileSync('git', ['init', '-q'], { cwd: repo, env: cleanEnv(home, { withGit: true }), stdio: 'ignore' });
  if (ignore) fs.writeFileSync(path.join(repo, '.gitignore'), `${OUTPUT_ROOT_RELATIVE}/\n`);
  return { home, repo };
}

function cleanEnv(home, { withGit }) {
  return {
    PATH: withGit ? process.env.PATH : path.join(home, 'no-programs-here'),
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: home, // git may not look above the temp folder for a repository
  };
}

// Runs `snippet` against the copy's paths.mjs and returns the JSON it printed.
function runInCopy({ home, repo }, { withGit }, snippet) {
  const pathsUrl = pathToFileURL(path.join(repo, 'scripts', 'public-2026', 'lib', 'paths.mjs')).href;
  const script = `import * as paths from ${JSON.stringify(pathsUrl)};\n${snippet}`;
  const printed = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: repo,
    env: cleanEnv(home, { withGit }),
    encoding: 'utf8',
  });
  return JSON.parse(printed);
}

// Tries a write into the copy's default folder and reports what happened.
const TRY_WRITE = `
  try {
    const written = paths.writePrivateFile('pilot', 'a/b.txt', 'data', { env: {} });
    console.log(JSON.stringify({ written }));
  } catch (error) {
    console.log(JSON.stringify({ code: error.code, message: error.message }));
  }
`;

test('where git says the folder is ignored, a write into the default folder works and is private', t => {
  const copy = makeRepoCopy(t, { git: true, ignore: true });
  const result = runInCopy(copy, { withGit: true }, TRY_WRITE);
  const expected = path.join(fs.realpathSync(copy.repo), 'docs', 'review-packets', 'public-2026', 'pilot', 'a', 'b.txt');
  assert.deepEqual(result, { written: expected });
  assert.equal(fs.readFileSync(expected, 'utf8'), 'data');
  assert.equal(fs.statSync(expected).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(expected)).mode & 0o777, 0o700);
});

test('where git says the folder is not ignored, a write is refused and nothing is created', t => {
  const copy = makeRepoCopy(t, { git: true, ignore: false });
  const result = runInCopy(copy, { withGit: true }, TRY_WRITE);
  assert.equal(result.code, 'CV_PATH_REFUSED');
  assert.match(result.message, /git does not ignore it/);
  assert.equal(fs.existsSync(path.join(copy.repo, 'docs')), false);
});

test('where git cannot be run, a write is refused and nothing is created', t => {
  const copy = makeRepoCopy(t, { git: true, ignore: true });
  const result = runInCopy(copy, { withGit: false }, TRY_WRITE);
  assert.equal(result.code, 'CV_PATH_REFUSED');
  assert.match(result.message, /git could not say/);
  assert.match(result.message, /unknown counts as no/);
  assert.equal(fs.existsSync(path.join(copy.repo, 'docs')), false);
});

test('where the folder is not inside a git repository, a write is refused and nothing is created', t => {
  const copy = makeRepoCopy(t, { git: false, ignore: true });
  const result = runInCopy(copy, { withGit: true }, TRY_WRITE);
  assert.equal(result.code, 'CV_PATH_REFUSED');
  assert.match(result.message, /git could not say/);
  assert.equal(fs.existsSync(path.join(copy.repo, 'docs')), false);
});

test('assertIgnored reaches the same answers as the write does', t => {
  const asked = `
    try {
      paths.assertIgnored({ env: {} });
      console.log(JSON.stringify({ passed: true }));
    } catch (error) {
      console.log(JSON.stringify({ code: error.code }));
    }
  `;
  const ignored = makeRepoCopy(t, { git: true, ignore: true });
  assert.deepEqual(runInCopy(ignored, { withGit: true }, asked), { passed: true });
  assert.deepEqual(runInCopy(ignored, { withGit: false }, asked), { code: 'CV_PATH_REFUSED' });
  const notIgnored = makeRepoCopy(t, { git: true, ignore: false });
  assert.deepEqual(runInCopy(notIgnored, { withGit: true }, asked), { code: 'CV_PATH_REFUSED' });
});

test('with an override folder outside the repository, nothing needs git at all', t => {
  const copy = makeRepoCopy(t, { git: false, ignore: false });
  const override = makeTmp(t);
  const result = runInCopy(copy, { withGit: false }, `
    const opts = { env: { [paths.ENV_OUTPUT_ROOT]: ${JSON.stringify(override)} } };
    paths.assertIgnored(opts);
    const written = paths.writePrivateFile('pilot', 'a.txt', 'data', opts);
    console.log(JSON.stringify({ written }));
  `);
  assert.deepEqual(result, { written: path.join(override, 'pilot', 'a.txt') });
  assert.equal(fs.readFileSync(result.written, 'utf8'), 'data');
  assert.equal(fs.existsSync(path.join(copy.repo, 'docs')), false);
});
