// What the inputs file still lacks, person by person: the report inputs-check prints.
//
//   inputsReport({ inputs, evaluation, proposals })
//
//   inputs      the inputs file, passing validateInputs (inputs.mjs)
//   evaluation  optional. What evaluate() (eligibility.mjs) says about a batch's newest snapshot
//               with these inputs and no decisions. Without it only the file itself is read, and
//               people are known by their participant id alone.
//   proposals   optional, with an evaluation. The batch's proposals file. The people it names are
//               checked, with everyone in the inputs file; without it, everyone in the snapshot.
//
// Since 2026-12-05 (decisions 34 and 35) a person needs from the inputs file: whether they have a
// 2025 page (match) and, when they are new, their role and company (profile) and a headshot. The
// owner's word to stage something again (restage) is needed only after a takedown at someone's
// request. Delivery notices, exceptions and on-camera lists are no longer needed. What the owner
// approves in a packet is not an input, so it is never listed here. Every confirmation in the file
// should also carry the owner's words (confirmationsWithoutWords). The review before going live
// (decision 40) is not needed to stage anyone; the go-live brief says where each one stands.
//
// Pure: no files, network, environment or clock.
import { isEvaluation } from './eligibility.mjs';
import { confirmationsWithoutWords, validateInputs } from './inputs.mjs';

const MATCH = 'whether they have a 2025 page (match)';
const PROFILE = 'their role and company, as they are new in 2026 (profile)';
const HEADSHOT = 'a headshot choice, as they are new in 2026 (headshot)';

// Person reasons that only the inputs file can settle, and what to ask the owner for.
const PERSON_GAPS = {
  match_unconfirmed: MATCH,
  leader_row_unusable: 'a profile row they can be published under (match)',
  profile_incomplete: PROFILE,
  asked_for_takedown: 'the owner\'s word that they may be staged again after their request (restage)',
};
// Warnings that say a confirmed match may be wrong. Shown as notes; they never block.
const MATCH_NOTES = ['portal_suggests_match', 'portal_has_no_match'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// What a confirmation was about, from its path: people.<id>.<section>.confirmed_at is the
// section; people.<id>.review.<part>.confirmed_at is the owner clearing or waiving their review.
function confirmedWhat(path) {
  const parts = path.split('.');
  if (parts.at(-3) === 'review') return parts.at(-2) === 'waived' ? 'waiving their review' : 'clearing their page (review)';
  return `the ${parts.at(-2)}`;
}
const wordsGap = (field) => `the owner's words for ${confirmedWhat(field.path)} confirmed at ${field.at}`;

// What the file alone says is missing for one of its people.
function gapsFromFile(entry) {
  const missing = [];
  if (!entry.match) missing.push(MATCH);
  else if (entry.match.public_leader_id === null) {
    if (!entry.profile) missing.push(PROFILE);
    if (!entry.headshot) missing.push(HEADSHOT);
  }
  return missing;
}

// What evaluate() says is missing for one person, leaving out what waits on a packet.
function gapsFromEvaluation(item, shot) {
  const missing = [];
  for (const code of item.reasons) {
    if (!Object.hasOwn(PERSON_GAPS, code)) continue;
    missing.push(code === 'leader_row_unusable' ? `${PERSON_GAPS[code]}: ${item.details[code]}` : PERSON_GAPS[code]);
  }
  // no_headshot also stands while a chosen headshot waits on its approval. Only a missing choice,
  // or one that cannot be used or was taken down, is something the file must supply.
  if (item.reasons.includes('no_headshot') && !shot) missing.push(HEADSHOT);
  if (shot) {
    if (shot.reasons.includes('headshot_unusable')) missing.push(`a headshot that can be used (headshot): ${shot.details.headshot_unusable}`);
    if (shot.reasons.includes('taken_down_on_request')) missing.push('the owner\'s word that a headshot may be staged again after their request (restage)');
  }
  const notes = MATCH_NOTES.filter((code) => item.warnings.includes(code)).map((code) => item.warning_details[code]);
  return { missing, notes };
}

const byName = (a, b) => (a.name ?? '').localeCompare(b.name ?? '') || (a.participant_id < b.participant_id ? -1 : a.participant_id > b.participant_id ? 1 : 0);

// {
//   counts:        how much the file holds, by kind
//   without_words: every confirmation the owner's words do not cover, as { path, participant_id, at }
//   people:        one entry per person checked, as { participant_id, name, missing, notes },
//                  by name (or id, from the file alone)
//   file_gaps:     confirmations of rosters and on-camera lists with no words, as text
//   not_in_snapshot: participant ids in the file that the snapshot does not have
//   not_checked:   names of people in the snapshot outside this batch (not proposed, not in the file)
//   checked_against: null, or { captured_at, scope } of the snapshot the evaluation read
// }
export function inputsReport({ inputs, evaluation = null, proposals = null } = {}) {
  const valid = validateInputs(inputs);
  if (!valid.ok) throw new Error(`the inputs file is not valid:\n  ${valid.errors.join('\n  ')}`);
  if (evaluation !== null && !isEvaluation(evaluation)) throw new Error('inputsReport takes an evaluation from evaluate() in this process');
  if (proposals !== null && (evaluation === null || !isObject(proposals) || !isObject(proposals.people))) {
    throw new Error('inputsReport takes proposals only with an evaluation, and only with a people object');
  }

  const withoutWords = confirmationsWithoutWords(inputs);
  const wordsFor = (id) => withoutWords.filter((field) => field.participant_id === id).map(wordsGap);
  const counts = {
    people: Object.keys(inputs.people).length,
    group_rosters: Object.keys(inputs.group_rosters).length,
    on_camera_overrides: Object.keys(inputs.on_camera_overrides).length,
    confidential_clips: inputs.confidential_clips.length,
    confirmations: Array.isArray(inputs.confirmations) ? inputs.confirmations.length : null,
  };
  const fileGaps = withoutWords.filter((field) => field.participant_id === null).map((field) => `${field.path}: no words from the owner for the confirmation at ${field.at}`);

  if (evaluation === null) {
    const checked = Object.keys(inputs.people).sort().map((id) => ({
      participant_id: id,
      name: null,
      missing: [...gapsFromFile(inputs.people[id]), ...wordsFor(id)],
      notes: [],
    }));
    return { counts, without_words: withoutWords, people: checked, file_gaps: fileGaps, not_in_snapshot: [], not_checked: [], checked_against: null };
  }

  const items = new Map(evaluation.people.map((item) => [item.participant_id, item]));
  const shots = new Map(evaluation.headshots.filter((shot) => shot.chosen === true).map((shot) => [shot.participant_id, shot]));
  const inScope = new Set(Object.keys(inputs.people));
  if (proposals === null) for (const id of items.keys()) inScope.add(id);
  else for (const id of Object.keys(proposals.people)) inScope.add(id);

  const checked = [];
  const notInSnapshot = [];
  for (const id of inScope) {
    const item = items.get(id);
    if (!item) {
      notInSnapshot.push(id);
      continue;
    }
    const { missing, notes } = gapsFromEvaluation(item, shots.get(id) ?? null);
    checked.push({ participant_id: id, name: item.name, missing: [...missing, ...wordsFor(id)], notes });
  }
  checked.sort(byName);
  const notChecked = evaluation.people.filter((item) => !inScope.has(item.participant_id)).sort(byName).map((item) => item.name);
  return {
    counts,
    without_words: withoutWords,
    people: checked,
    file_gaps: fileGaps,
    not_in_snapshot: notInSnapshot.sort(),
    not_checked: notChecked,
    checked_against: { captured_at: evaluation.snapshot.captured_at, scope: evaluation.snapshot.scope },
  };
}
