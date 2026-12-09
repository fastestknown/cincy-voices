// Taking something down (gate G9): one live clip, one live headshot, one live quote, or
// everything of one person's, each with the owner's yes.
//
//   restoreValues(...)   what a leader row goes back to once profiles come down
//   buildTakedown(...)   the plan: what comes down, what the row goes back to, and what of theirs
//                        is still staged and is withdrawn with it
//   takedownSql(plan)    the block, or its dry run, and the read-back
//
// The order: the dry run first. Then the public video IDs of the live clips are deleted at the
// video host, so nothing plays any more. Then one block removes the public clip rows, clears the
// headshot path, puts the leader row back, stamps the ledger and withdraws what is staged; its
// read-back proves it. Then the headshot files and the withdrawn items' video IDs are deleted.
//
// A person's takedown covers every live clip they own or appear in, and the group clips of
// others too: the ledger lists who is on camera for exactly this. Taken down at their own
// request, the reason names them ("participant_request:<their id>"), and the rules then keep
// everything of theirs from being staged again until the owner says so. A clip, a headshot or a
// quote taken down at someone's request keeps the bare reason, and the rules hold back that item
// alone (decision 39, eligibility.mjs): for a quote, those words.
//
// A clip that comes down takes back the lead quote it gave, and no other quote: each quote on a
// page comes down on its own. Undoing a lead quote never puts back an older one whose own clip
// is no longer live. Someone new to the site in 2026 whose last live clip comes down goes back to
// private, headshot and quotes and all (decision 26: a new profile is shown with its clips).
//
// The block refuses to run more than RUN_BY_MS after the plan was made (sql.mjs).
//
// Pure: no files, network, environment or clock.
import { isDeepStrictEqual } from 'node:util';
import { STAGED_TAKEDOWN_PREFIX, TAKEDOWN_REASON_PERSON_REQUEST } from './eligibility.mjs';
import { isUuid } from './inputs.mjs';
import { quoteWordsSha256 } from './proposals.mjs';
import {
  doBlock,
  dryRunProof,
  dryRunRaise,
  readBackOf,
  readBackSql,
  runByStatement,
  sqlInt,
  sqlJsonb,
  sqlText,
  sqlUuid,
  sqlUuidArray,
} from './sql.mjs';
import { LEAD_KEYS, PLAN_SCHEMA_VERSION, PROFILE_KEYS, leaderValue, leftOutside, requireFreshSnapshot, withdrawStatements } from './stage-plan.mjs';

export const TAKEDOWN_PLAN_KIND = 'cv-public-2026-takedown-plan';
const NONCE = /^[0-9a-f]{32}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value) => typeof value === 'string' && value.trim() !== '' && value === value.trim();
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const toIso = (now) => (now instanceof Date ? now.toISOString() : now);

function refuse(message, extra = {}) {
  const error = new Error(message);
  error.code = 'CV_TAKEDOWN_REFUSED';
  Object.assign(error, extra);
  return error;
}

// ---------------------------------------------------------------------------------------------
// The leader row
// ---------------------------------------------------------------------------------------------

// The values a leader row goes back to. Its published profiles are undone newest first, one
// column at a time, as long as the row still holds what that profile set. A column that already
// holds what the profile found (an earlier takedown put it back) counts as undone. A column
// changed by hand since is left as it is and reported. A profile that set a column again after
// an earlier takedown is undone on its own: the older one no longer matches, so the undoing
// stops there.
// `undo(profile, key)` says whether a profile's value may be undone at all; a clip's takedown
// undoes only the lead quote that came from that clip.
// Returns { restore: { key: value }, current: { key: value now }, changed_by_hand: [keys] }.
export function restoreValues(leader, profiles, { keys = PROFILE_KEYS, undo = () => true } = {}) {
  const current = Object.fromEntries(keys.map((key) => [key, leaderValue(leader, key)]));
  const sim = { ...current };
  const stopped = new Set();
  const met = new Set();
  const changedByHand = [];
  const newestFirst = [...profiles].sort((a, b) => compare(b.status_at, a.status_at) || compare(b.id, a.id));
  for (const profile of newestFirst) {
    const values = isObject(profile.leader_values) ? profile.leader_values : {};
    const before = isObject(profile.evidence?.before) ? profile.evidence.before : {};
    for (const key of Object.keys(values)) {
      if (!keys.includes(key) || stopped.has(key)) continue;
      const first = !met.has(key);
      met.add(key);
      if (!undo(profile, key)) {
        stopped.add(key);
        continue;
      }
      const found = Object.hasOwn(before, key) ? before[key] : null;
      if (isDeepStrictEqual(sim[key], values[key])) sim[key] = found;
      else if (!isDeepStrictEqual(sim[key], found)) {
        stopped.add(key);
        if (first) changedByHand.push(key);
      }
    }
  }
  const restore = {};
  for (const key of keys) if (!isDeepStrictEqual(sim[key], current[key])) restore[key] = sim[key];
  return {
    restore,
    current: Object.fromEntries(Object.keys(restore).map((key) => [key, current[key]])),
    changed_by_hand: changedByHand,
  };
}

// ---------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------

// target   { person: <participant id> } | { clip: <format id> } | { headshot: <participant id> }
//          | { quote: <public quote id> }
// reason   why, as the ledger keeps it. "participant_request" on a person's takedown is stored
//          as "participant_request:<their id>", so their group clips count as their request and
//          everything of theirs is held back. On a clip or a headshot it stays bare, and only
//          that item is held back. The named form is refused as typed: only the tool writes it.
// by       who asked for it
// names    { participant id: name }, for the plan's own description only
export function buildTakedown({ snapshot, snapshotSha256 = null, target, reason, by, takedownId, nonce, now, names = {} } = {}) {
  requireFreshSnapshot(snapshot, now);
  if (!isUuid(takedownId)) throw refuse('buildTakedown: the takedown needs an id');
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw refuse('buildTakedown: the nonce must be 32 hex characters');
  if (!filled(reason) || !filled(by)) throw refuse('a takedown needs a reason and who asked for it');
  // The named form means "everything of theirs" to the rules, so only a person's takedown writes it.
  if (reason.startsWith(`${TAKEDOWN_REASON_PERSON_REQUEST}:`)) {
    throw refuse(`give the reason as plain "${TAKEDOWN_REASON_PERSON_REQUEST}". A person's takedown adds their id itself, and a clip or headshot takedown holds back that item alone`);
  }
  if (!isObject(target) || Object.keys(target).length !== 1) throw refuse('name one person, one clip, one headshot or one quote');
  const [scope, id] = Object.entries(target)[0];
  if (!['person', 'clip', 'headshot', 'quote'].includes(scope)) throw refuse('name one person, one clip, one headshot or one quote');
  if (scope === 'quote' && !isUuid(id)) throw refuse('quote: not a public quote id');
  if (scope !== 'clip' && scope !== 'quote' && !isUuid(id)) throw refuse(`${scope}: not a participant id`);
  if (scope === 'clip' && !filled(id)) throw refuse('clip: not a format id');

  const state = snapshot.public_state;
  const live = state.ledger.filter((row) => row.takedown_at === null && !row.is_drill);
  const shown = new Map(state.clips.map((row) => [row.ledger_id, row]));
  const shownQuotes = new Map(state.quotes.map((row) => [row.ledger_id, row]));
  const stagedById = new Map(state.staged.map((row) => [row.id, row]));
  const leaders = new Map(snapshot.site.leaders.map((leader) => [leader.id, leader]));
  const published = state.staged.filter((row) => row.item_kind === 'profile' && row.status === 'published' && !row.is_drill);

  let clips = [];
  let shots = [];
  let quotes = [];
  let staged = [];
  const restores = new Map();
  const notes = [];
  const storedReason = scope === 'person' && reason === TAKEDOWN_REASON_PERSON_REQUEST ? `${reason}:${id}` : reason;

  if (scope === 'person') {
    clips = live.filter((row) => row.item_kind === 'clip' && (row.participant_id === id || row.on_camera_participant_ids.includes(id)));
    shots = live.filter((row) => row.item_kind === 'headshot' && row.participant_id === id);
    quotes = live.filter((row) => row.item_kind === 'quote' && row.participant_id === id);
    staged = state.staged.filter((row) => row.status === 'staged' && !row.is_drill
      && (row.participant_id === id || (row.on_camera_participant_ids ?? []).includes(id)));
    const ownLeaders = new Set([
      ...published.filter((row) => row.participant_id === id).map((row) => row.leader_id),
      ...live.filter((row) => row.participant_id === id).map((row) => row.leader_id),
    ]);
    for (const leaderId of [...ownLeaders].sort()) {
      const leader = leaders.get(leaderId);
      if (!leader) throw refuse('their profile row is not in the snapshot');
      const result = restoreValues(leader, published.filter((row) => row.leader_id === leaderId));
      if (Object.keys(result.restore).length > 0 || result.changed_by_hand.length > 0) restores.set(leaderId, { leader_id: leaderId, ...result });
    }
  } else if (scope === 'clip') {
    clips = live.filter((row) => row.item_kind === 'clip' && row.format_id === id);
    const later = state.staged.filter((row) => row.status === 'staged' && row.item_kind === 'clip' && row.format_id === id);
    if (later.length > 0) notes.push('another version of this clip is staged and stays staged');
    const quoted = live.filter((row) => row.item_kind === 'quote' && row.format_id === id).length;
    if (clips.length > 0 && quoted > 0) notes.push(`${quoted === 1 ? 'a live quote comes' : `${quoted} live quotes come`} from this clip and ${quoted === 1 ? 'stays' : 'stay'} up; take ${quoted === 1 ? 'it' : 'them'} down on ${quoted === 1 ? 'its' : 'their'} own if they should go too`);
  } else if (scope === 'quote') {
    quotes = live.filter((row) => row.item_kind === 'quote' && row.public_quote_id === id);
    const words = quotes.map((row) => stagedById.get(row.staged_item_id)?.quote_text).filter((text) => typeof text === 'string').map(quoteWordsSha256);
    const again = state.staged.filter((row) => row.status === 'staged' && !row.is_drill && row.item_kind === 'quote'
      && quotes.some((quote) => quote.leader_id === row.leader_id) && typeof row.quote_text === 'string' && words.includes(quoteWordsSha256(row.quote_text)));
    if (again.length > 0) notes.push('the same words are staged again; they stay staged, and the go-live holds them back only when the takedown was at someone\'s request');
  } else {
    shots = live.filter((row) => row.item_kind === 'headshot' && row.participant_id === id);
    for (const row of shots) {
      const leader = leaders.get(row.leader_id);
      if (leader && leaderValue(leader, 'visibility') === 'public'
          && published.some((profile) => profile.leader_id === row.leader_id && profile.leader_values?.visibility === 'public')) {
        notes.push('they joined the site in 2026; their profile stays public with no headshot');
      }
    }
  }

  // Someone new to the site in 2026 is shown with their clips (decision 26). One whose last live
  // clip comes down goes back to private, with their headshot, as before they went live.
  const down = new Set(clips.map((row) => row.id));
  const joined = new Set(published.filter((profile) => profile.leader_values?.visibility === 'public').map((profile) => profile.leader_id));
  for (const leaderId of [...new Set(clips.map((row) => row.leader_id))].sort()) {
    const leader = leaders.get(leaderId);
    if (restores.has(leaderId) || !joined.has(leaderId) || !leader || leaderValue(leader, 'visibility') !== 'public') continue;
    if (live.some((row) => row.item_kind === 'clip' && row.leader_id === leaderId && !down.has(row.id))) continue;
    restores.set(leaderId, { leader_id: leaderId, ...restoreValues(leader, published.filter((row) => row.leader_id === leaderId)) });
    for (const row of live.filter((entry) => entry.item_kind === 'headshot' && entry.leader_id === leaderId)) if (!shots.includes(row)) shots.push(row);
    const theirQuotes = live.filter((entry) => entry.item_kind === 'quote' && entry.leader_id === leaderId);
    for (const row of theirQuotes) if (!quotes.includes(row)) quotes.push(row);
    const who = names[published.find((profile) => profile.leader_id === leaderId)?.participant_id] ?? 'someone';
    notes.push(`${who} joined the site in 2026 and would have no clip left on it, so their profile goes back to private and their headshot${theirQuotes.length > 0 ? ' and quotes come' : ' comes'} down too (decision 26)`);
  }

  // A clip that comes down takes back the lead quote it gave, on any profile that stays up, and
  // links the 2025 lead clip again where that quote had unlinked it. An older quote is put back
  // only while the clip it came from is still live.
  const liveFormats = new Set(live.filter((row) => row.item_kind === 'clip').map((row) => row.format_id));
  const formatsDown = new Map();
  for (const row of clips) {
    if (restores.has(row.leader_id)) continue;
    if (!formatsDown.has(row.leader_id)) formatsDown.set(row.leader_id, new Set());
    formatsDown.get(row.leader_id).add(row.format_id);
  }
  for (const [leaderId, formats] of [...formatsDown].sort(([a], [b]) => compare(a, b))) {
    const leader = leaders.get(leaderId);
    if (!leader) continue;
    const result = restoreValues(leader, published.filter((profile) => profile.leader_id === leaderId), {
      keys: LEAD_KEYS,
      undo: (profile) => {
        const source = profile.evidence?.lead_quote?.format_id ?? null;
        return source !== null && (formats.has(source) || !liveFormats.has(source));
      },
    });
    if (Object.keys(result.restore).length > 0) {
      restores.set(leaderId, { leader_id: leaderId, ...result });
      notes.push(`the lead quote on ${names[published.find((profile) => profile.leader_id === leaderId)?.participant_id] ?? 'a profile'} came from a clip coming down, and goes back to the one before it`);
    }
  }

  for (const restore of restores.values()) {
    if (restore.changed_by_hand.length > 0) {
      notes.push(`changed by hand after going live, so left as it is: ${restore.changed_by_hand.join(', ')}`);
    }
  }
  if (clips.length === 0 && shots.length === 0 && quotes.length === 0 && staged.length === 0
      && [...restores.values()].every((row) => Object.keys(row.restore).length === 0)) {
    const byHand = [...restores.values()].flatMap((row) => row.changed_by_hand);
    throw refuse(byHand.length > 0
      ? `nothing to take down: what went live was changed by hand since (${byHand.join(', ')})`
      : 'nothing of that is live or staged');
  }

  // The headshot path is cleared only where the row still shows that file.
  const paths = shots.map((row) => ({
    ledger_id: row.id,
    leader_id: row.leader_id,
    headshot_path: row.headshot_path,
    shown: leaders.get(row.leader_id)?.headshot_path === row.headshot_path,
  }));
  const byLeader = new Map();
  for (const path of paths) byLeader.set(path.leader_id, { leader_id: path.leader_id, restore: {}, current: {}, changed_by_hand: [] });
  for (const restore of restores.values()) byLeader.set(restore.leader_id, restore);
  const leaderChecks = [...byLeader.values()].sort((a, b) => compare(a.leader_id, b.leader_id)).map((row) => {
    const leader = leaders.get(row.leader_id);
    const ours = paths.filter((path) => path.leader_id === row.leader_id && path.shown).map((path) => path.headshot_path);
    const now = leader?.headshot_path ?? null;
    return {
      leader_id: row.leader_id,
      restore: row.restore,
      current: row.current,
      changed_by_hand: row.changed_by_hand,
      headshot_path_after: now !== null && ours.includes(now) ? null : now,
    };
  });

  const describe = (row) => {
    const clip = shown.get(row.id) ?? null;
    const quote = shownQuotes.get(row.id) ?? null;
    return {
      ledger_id: row.id,
      staged_item_id: row.staged_item_id,
      item_kind: row.item_kind,
      participant_id: row.participant_id,
      leader_id: row.leader_id,
      format_id: row.format_id ?? null,
      title: clip?.title ?? null,
      on_camera: row.on_camera_participant_ids,
      mux_asset_id: row.mux_asset_id ?? null,
      mux_playback_id: row.mux_playback_id ?? null,
      headshot_path: row.headshot_path ?? null,
      public_quote_id: row.public_quote_id ?? null,
      quote_text: row.item_kind === 'quote' ? quote?.quote_text ?? stagedById.get(row.staged_item_id)?.quote_text ?? null : null,
      public_row: row.item_kind === 'quote' ? quote !== null : clip !== null,
    };
  };
  // The people involved: the one named (a quote's id names no one), and whoever owns what comes down.
  const named = scope === 'person' || scope === 'headshot' ? id : null;
  const involved = new Set([named, ...clips.map((row) => row.participant_id), ...shots.map((row) => row.participant_id), ...quotes.map((row) => row.participant_id), ...staged.map((row) => row.participant_id)].filter(isUuid));
  return {
    kind: TAKEDOWN_PLAN_KIND,
    schema_version: PLAN_SCHEMA_VERSION,
    takedown_id: takedownId,
    nonce,
    created_at: toIso(now),
    target: { [scope]: id },
    reason: storedReason,
    by,
    snapshot: { sha256: snapshotSha256, captured_at: snapshot.captured_at },
    clips: clips.map(describe).sort((a, b) => compare(a.ledger_id, b.ledger_id)),
    headshots: shots.map(describe).map((row) => ({ ...row, shown: paths.find((path) => path.ledger_id === row.ledger_id).shown }))
      .sort((a, b) => compare(a.ledger_id, b.ledger_id)),
    quotes: quotes.map(describe).sort((a, b) => compare(a.ledger_id, b.ledger_id)),
    leaders: leaderChecks,
    staged: staged.map((row) => ({ ...leftOutside(row), title: row.title ?? null })).sort((a, b) => compare(a.id, b.id)),
    notes,
    names: Object.fromEntries([...involved].sort().map((participantId) => [participantId, names[participantId] ?? null])),
  };
}

export function checkTakedownPlan(plan) {
  if (!isObject(plan) || plan.kind !== TAKEDOWN_PLAN_KIND || plan.schema_version !== PLAN_SCHEMA_VERSION) throw refuse('not a takedown plan');
  if (!isUuid(plan.takedown_id) || !NONCE.test(plan.nonce ?? '') || !filled(plan.reason) || !filled(plan.by) || !Array.isArray(plan.quotes)) {
    throw refuse('the takedown plan is incomplete');
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------
// The SQL
// ---------------------------------------------------------------------------------------------

const countCheck = (what, expected) => `  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> ${sqlInt(expected)} THEN
    RAISE EXCEPTION 'cv-takedown: % ${what}, ${expected} planned', v_rows;
  END IF;
  v_total := v_total + v_rows;`;

function leaderStatements(row) {
  const keys = Object.keys(row.restore);
  if (keys.length === 0) return '';
  const unchanged = keys.map((key) => `(pg_catalog.to_jsonb(l) -> ${sqlText(key)}) IS NOT DISTINCT FROM ${sqlJsonb(row.current[key])}`);
  return `  UPDATE public.cincy_voices_leaders l
     SET ${keys.map((key) => `${key} = r.${key}`).join(', ')}
    FROM pg_catalog.jsonb_populate_record(NULL::public.cincy_voices_leaders, ${sqlJsonb(row.restore)}) AS r
   WHERE l.id = ${sqlUuid(row.leader_id)}
     AND ${unchanged.join('\n     AND ')};
${countCheck('leader rows put back', 1)}`;
}

function statements(plan) {
  const parts = [];
  const shownClips = plan.clips.filter((row) => row.public_row);
  // Ledger rows are named by the staged item each one came from: a value the plan knows before
  // the go-live gives the row its own id.
  if (plan.clips.length > 0) {
    parts.push(`  DELETE FROM public.cincy_voices_public_clips c
   WHERE c.ledger_id IN (SELECT p.id FROM public.cincy_voices_publication_ledger p
                          WHERE p.staged_item_id = ANY (${sqlUuidArray(plan.clips.map((row) => row.staged_item_id))}));
${countCheck('public clip rows removed', shownClips.length)}`);
  }
  if (plan.quotes.length > 0) {
    parts.push(`  DELETE FROM public.cincy_voices_public_quotes q
   WHERE q.ledger_id IN (SELECT p.id FROM public.cincy_voices_publication_ledger p
                          WHERE p.staged_item_id = ANY (${sqlUuidArray(plan.quotes.map((row) => row.staged_item_id))}));
${countCheck('public quote rows removed', plan.quotes.filter((row) => row.public_row).length)}`);
  }
  for (const row of plan.headshots) {
    parts.push(`  UPDATE public.cincy_voices_leaders l SET headshot_path = NULL
   WHERE l.id = ${sqlUuid(row.leader_id)} AND l.headshot_path = ${sqlText(row.headshot_path)};
${countCheck('headshot paths cleared', row.shown ? 1 : 0)}`);
  }
  for (const row of plan.leaders) {
    const restore = leaderStatements(row);
    if (restore) parts.push(restore);
  }
  const stamped = [...plan.clips, ...plan.headshots, ...plan.quotes].map((row) => row.staged_item_id);
  if (stamped.length > 0) {
    parts.push(`  UPDATE public.cincy_voices_publication_ledger p
     SET takedown_at = pg_catalog.now(), takedown_reason = ${sqlText(plan.reason)}, takedown_by = ${sqlText(plan.by)}
   WHERE p.staged_item_id = ANY (${sqlUuidArray(stamped)}) AND p.takedown_at IS NULL;
${countCheck('ledger rows stamped', stamped.length)}`);
  }
  if (plan.staged.length > 0) {
    parts.push(`${withdrawStatements(plan.staged.map((row) => row.id), `${STAGED_TAKEDOWN_PREFIX}${plan.reason}`, plan.by)}
  v_total := v_total + v_rows;`);
  }
  return parts;
}

// How many rows the block changes, as its proof counts them.
function plannedCount(plan) {
  return plan.clips.filter((row) => row.public_row).length
    + plan.quotes.filter((row) => row.public_row).length
    + plan.headshots.filter((row) => row.shown).length
    + plan.leaders.filter((row) => Object.keys(row.restore).length > 0).length
    + plan.clips.length + plan.headshots.length + plan.quotes.length
    + plan.staged.length;
}

export function takedownSql(plan, { dryRun = false } = {}) {
  checkTakedownPlan(plan);
  const body = [runByStatement(plan.created_at), ...statements(plan), ...(dryRun ? [dryRunRaise(plan.nonce, 'v_total')] : [])].join('\n');
  const block = doBlock({ declare: ['v_rows integer;', 'v_total integer := 0;'], body });
  if (dryRun) return { sql: `${block}\n`, proof: dryRunProof(plan.nonce, plannedCount(plan)) };

  const live = [...plan.clips, ...plan.headshots, ...plan.quotes];
  const parts = [];
  if (live.length > 0) {
    parts.push(`SELECT p.staged_item_id::text || '|' || p.item_kind || '|'
              || CASE WHEN p.takedown_at IS NULL THEN 'live' ELSE 'down' END || '|'
              || CASE WHEN EXISTS (SELECT 1 FROM public.cincy_voices_public_clips c WHERE c.ledger_id = p.id)
                        OR EXISTS (SELECT 1 FROM public.cincy_voices_public_quotes q WHERE q.ledger_id = p.id)
                      THEN 'shown' ELSE 'gone' END AS line
          FROM public.cincy_voices_publication_ledger p
         WHERE p.staged_item_id = ANY (${sqlUuidArray(live.map((row) => row.staged_item_id))})`);
  }
  if (plan.leaders.length > 0) {
    const wanted = plan.leaders.map((row) => `(${sqlUuid(row.leader_id)}, ${sqlJsonb(row.restore)})`).join(', ');
    parts.push(`SELECT 'leader|' || l.id::text || '|' || coalesce(l.headshot_path, '-') || '|'
              || CASE WHEN NOT EXISTS (
                        SELECT 1 FROM pg_catalog.jsonb_each(w.restore) AS v(key, value)
                         WHERE (pg_catalog.to_jsonb(l) -> v.key) IS DISTINCT FROM v.value)
                      THEN 'restored' ELSE 'differs' END
          FROM public.cincy_voices_leaders l
          JOIN (VALUES ${wanted}) AS w(id, restore) ON w.id = l.id`);
  }
  if (plan.staged.length > 0) {
    parts.push(`SELECT s.id::text || '|' || s.status
          FROM public.cincy_voices_staged_items s
         WHERE s.id = ANY (${sqlUuidArray(plan.staged.map((row) => row.id))})`);
  }
  const readBack = readBackSql({ lineExpression: 'x.line', from: `(${parts.join('\n        UNION ALL\n        ')}) AS x(line)` });
  const lines = [
    ...live.map((row) => `${row.staged_item_id}|${row.item_kind}|down|gone`),
    ...plan.leaders.map((row) => `leader|${row.leader_id}|${row.headshot_path_after ?? '-'}|restored`),
    ...plan.staged.map((row) => `${row.id}|withdrawn`),
  ];
  return { sql: `${block}\n${readBack}\n`, expected: readBackOf(lines) };
}

// What the video host and the headshot bucket must lose, and when: the live clips' public video
// IDs before the block, everything else after its read-back.
export function takedownObjects(plan) {
  checkTakedownPlan(plan);
  return {
    before: plan.clips.map((row) => ({ object: 'playback', item_id: row.ledger_id, asset_id: row.mux_asset_id, playback_id: row.mux_playback_id })),
    after: [
      ...plan.headshots.map((row) => ({ object: 'headshot', item_id: row.ledger_id, name: row.headshot_path })),
      ...plan.staged.filter((row) => row.mux_playback_id).map((row) => ({ object: 'playback', item_id: row.id, asset_id: row.mux_asset_id, playback_id: row.mux_playback_id })),
      ...plan.staged.filter((row) => row.headshot_path).map((row) => ({ object: 'headshot', item_id: row.id, name: row.headshot_path })),
    ],
  };
}
