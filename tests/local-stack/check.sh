#!/usr/bin/env bash
# Four checks of what the public key can and cannot do against the local stack, using only the
# values in tests/local-stack/.env.localstack.local and curl against the local REST and Storage
# APIs. One line per check. Exits non-zero if any check fails.
#
#   bash tests/local-stack/up.sh && bash tests/local-stack/check.sh
#
# Which seed is loaded (full, or SEED_2026=0 with no 2026 content) is detected from the data:
# with no clip rows and no headshot paths, the 2026 checks pass on empty sets or are skipped.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
envfile="$here/.env.localstack.local"
BUCKET="cincy-voices-public-headshots"

die() { echo "FAIL setup: $*" >&2; exit 2; }
[ -f "$envfile" ] || die "$envfile is missing. Run: bash tests/local-stack/up.sh"
for c in curl jq sed sort comm; do
  command -v "$c" >/dev/null 2>&1 || die "$c is not installed"
done
value() { sed -n "s/^$1=//p" "$envfile" | head -n 1; }
URL="$(value NEXT_PUBLIC_SUPABASE_URL)"
ANON="$(value NEXT_PUBLIC_SUPABASE_ANON_KEY)"
SVC="$(value LOCALSTACK_SERVICE_ROLE_KEY)"
{ [ -n "$URL" ] && [ -n "$ANON" ] && [ -n "$SVC" ]; } \
  || die "$envfile lacks a value. Run: bash tests/local-stack/up.sh"
case "$URL" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) die "refusing to run against $URL: it is not a local address" ;;
esac

failures=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: $2"; failures=$((failures + 1)); }

HTTP_CODE=""
BODY=""
# get <key> <path>: sets HTTP_CODE and BODY. Returns 1 only when curl itself failed.
get() {
  local out
  if ! out="$(curl -sS --max-time 20 -w $'\n%{http_code}' \
      -H "apikey: $1" -H "Authorization: Bearer $1" "$URL$2" 2>&1)"; then
    HTTP_CODE=000
    BODY="$out"
    return 1
  fi
  HTTP_CODE="${out##*$'\n'}"
  BODY="${out%$'\n'*}"
}
snippet() { printf '%s' "$1" | head -c 150; }
is_array() { printf '%s' "$1" | jq -e 'type == "array"' >/dev/null 2>&1; }

# refused <path>: with the PUBLIC key, succeeds only if the read is refused with PostgreSQL
# code 42501. Otherwise prints why and returns 1. An empty 200 response is a failure.
refused() {
  local code detail
  if ! get "$ANON" "$1"; then
    echo "the request to $1 failed: $(snippet "$BODY")"
    return 1
  fi
  code="$(printf '%s' "$BODY" | jq -r 'if type == "object" then (.code // "") else "" end' 2>/dev/null)"
  if [ "$code" = "42501" ]; then
    return 0
  fi
  # Say what came back without printing row contents: they may be the very thing that must stay hidden.
  detail="$(printf '%s' "$BODY" | jq -r 'if type == "array" then "\(length) row(s) came back" elif type == "object" then "error \(.code // "?"): \((.message // "") | .[0:80])" else "unexpected response" end' 2>/dev/null)"
  echo "$1 was not refused with code 42501: HTTP $HTTP_CODE, ${detail:-the response was not JSON}"
  return 1
}

# ── 1. The public key reads live clips only ─────────────────────────────────
check_live_clips_only() {
  local name="public key reads live clips only"
  local pub leaders clips shown total pub_ids expected diff
  if ! get "$ANON" "/rest/v1/cincy_voices_public_clips?select=id&order=id"; then
    fail "$name" "the public read failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] || { fail "$name" "the public read answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  pub="$BODY"
  if ! get "$SVC" "/rest/v1/cincy_voices_leaders?select=id&visibility=eq.public"; then
    fail "$name" "the service role read of public leaders failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] || { fail "$name" "the service role read of public leaders answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  leaders="$BODY"
  if ! get "$SVC" "/rest/v1/cincy_voices_public_clips?select=id,leader_id&order=id"; then
    fail "$name" "the service role read of clips failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] || { fail "$name" "the service role read of clips answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  clips="$BODY"
  is_array "$pub" && is_array "$leaders" && is_array "$clips" \
    || { fail "$name" "a read did not return a JSON list"; return; }

  shown="$(printf '%s' "$pub" | jq 'length')"
  total="$(printf '%s' "$clips" | jq 'length')"
  pub_ids="$(printf '%s' "$pub" | jq -r '.[].id' | sort)"
  # What the public key should see: every clip the service role sees whose leader is public.
  expected="$(printf '%s' "$clips" | jq -r --argjson leaders "$leaders" \
    '($leaders | map(.id)) as $public | .[] | select(.leader_id | IN($public[])) | .id' | sort)"

  if [ "$total" -eq 0 ]; then
    if [ "$shown" -eq 0 ]; then
      pass "$name (no 2026 rows seeded)"
    else
      fail "$name" "the service role sees no clip rows but the public key read $shown"
    fi
    return
  fi
  if [ "$pub_ids" != "$expected" ]; then
    diff="$(comm -3 <(printf '%s\n' "$pub_ids") <(printf '%s\n' "$expected") | tr -d '\t' | head -3 | tr '\n' ' ')"
    fail "$name" "the public key read $shown clip rows, not the clips under public leaders (differences: $diff)"
    return
  fi
  if [ "$total" -le "$shown" ]; then
    fail "$name" "the service role sees $total clip rows and the public key $shown; with no clip under a private leader this check proves nothing"
    return
  fi
  pass "$name"
}

# ── 2. The ledger is closed to the public key ───────────────────────────────
check_ledger_closed() {
  local name="ledger is closed to the public key" why
  if ! why="$(refused "/rest/v1/cincy_voices_publication_ledger?select=id&limit=1")"; then
    fail "$name" "$why"; return
  fi
  # Control: the service role reads the same table, so the refusal is about privilege and not a
  # missing table.
  if ! get "$SVC" "/rest/v1/cincy_voices_publication_ledger?select=id&limit=1" || [ "$HTTP_CODE" != 200 ]; then
    fail "$name" "the service role cannot read the ledger either (HTTP $HTTP_CODE: $(snippet "$BODY")); the table may be missing"
    return
  fi
  pass "$name"
}

# ── 3. Hidden columns are refused ───────────────────────────────────────────
check_hidden_columns() {
  local name="hidden column is refused" why path
  for path in \
    "/rest/v1/cincy_voices_leaders?select=vault_token&limit=1" \
    "/rest/v1/cincy_voices_public_clips?select=ledger_id&limit=1" \
    "/rest/v1/cincy_voices_leaders?select=*&limit=1"; do
    if ! why="$(refused "$path")"; then
      fail "$name" "$why"; return
    fi
  done
  # Control: the columns the public key may read still work, so the refusals above are about
  # the hidden columns and not about a broken key or table.
  if ! get "$ANON" "/rest/v1/cincy_voices_leaders?select=id,slug,headshot_path&limit=1" || [ "$HTTP_CODE" != 200 ]; then
    fail "$name" "the public key cannot read the allowed leader columns either (HTTP $HTTP_CODE: $(snippet "$BODY"))"
    return
  fi
  pass "$name"
}

# ── 4. A seeded headshot is served from its public address ──────────────────
check_headshot_served() {
  local name="headshot file is served" paths path n result served=0
  if ! get "$SVC" "/rest/v1/cincy_voices_leaders?select=headshot_path&headshot_path=not.is.null&order=headshot_path"; then
    fail "$name" "the service role read of headshot paths failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] && is_array "$BODY" \
    || { fail "$name" "reading the headshot paths answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  n="$(printf '%s' "$BODY" | jq 'length')"
  if [ "$n" -eq 0 ]; then
    echo "SKIP headshot file (no 2026 rows seeded)"
    return
  fi
  paths="$(printf '%s' "$BODY" | jq -r '.[].headshot_path')"
  for path in $paths; do
    if ! result="$(curl -sS -o /dev/null --max-time 20 -w '%{http_code} %{content_type}' \
        "$URL/storage/v1/object/public/$BUCKET/$path" 2>&1)"; then
      fail "$name" "could not fetch $BUCKET/$path: $result"; return
    fi
    case "$result" in
      "200 image/jpeg"|"200 image/jpeg;"*) served=$((served + 1)) ;;
      *) fail "$name" "$BUCKET/$path answered '$result', expected '200 image/jpeg'"; return ;;
    esac
  done
  pass "$name"
}

check_live_clips_only
check_ledger_closed
check_hidden_columns
check_headshot_served

[ "$failures" -eq 0 ]
