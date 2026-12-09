#!/usr/bin/env bash
# Six checks of what the public key can and cannot do against the local stack, using only the
# values in tests/local-stack/.env.localstack.local and curl against the local REST and Storage
# APIs. One line per check. Exits non-zero if any check fails.
#
#   bash tests/local-stack/up.sh && bash tests/local-stack/check.sh
#
# Which seed is loaded (full, SEED_2026=staged, or SEED_2026=0 with no 2026 content) is detected
# from the data: with no clip or quote rows, no staged items and no headshot paths, the 2026
# checks pass on empty sets or are skipped.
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
PREVIEW_SECRET="$(value STAGED_PREVIEW_SECRET)"
{ [ -n "$URL" ] && [ -n "$ANON" ] && [ -n "$SVC" ] && [ -n "$PREVIEW_SECRET" ]; } \
  || die "$envfile lacks a value. Run: bash tests/local-stack/up.sh"
# up.sh makes it as 64 hex characters, so it goes into a JSON string as it is.
[[ "$PREVIEW_SECRET" =~ ^[0-9a-f]{64}$ ]] || die "the preview secret in $envfile is not what up.sh writes. Run: bash tests/local-stack/up.sh"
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
# post_rpc <key> <function>: posts the JSON body read from stdin, so a secret in it never shows
# in the process list. Sets HTTP_CODE and BODY. Returns 1 only when curl itself failed. Feed it
# with a redirect (<<<), never a pipe: a function at the end of a pipe runs in a subshell, and
# the values it sets are lost.
post_rpc() {
  local out
  if ! out="$(curl -sS --max-time 20 -w $'\n%{http_code}' -X POST \
      -H "apikey: $1" -H "Authorization: Bearer $1" -H "Content-Type: application/json" \
      --data-binary @- "$URL/rest/v1/rpc/$2" 2>&1)"; then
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

# ── 1 and 2. The public key reads live clips and quotes only ────────────────
# check_live_rows_only <table> <noun>: the public key reads exactly the rows of the table whose
# leader is public.
check_live_rows_only() {
  local table="$1" noun="$2"
  local name="public key reads live ${noun}s only"
  local pub leaders all shown total pub_ids expected diff
  if ! get "$ANON" "/rest/v1/$table?select=id&order=id"; then
    fail "$name" "the public read failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] || { fail "$name" "the public read answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  pub="$BODY"
  if ! get "$SVC" "/rest/v1/cincy_voices_leaders?select=id&visibility=eq.public"; then
    fail "$name" "the service role read of public leaders failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] || { fail "$name" "the service role read of public leaders answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  leaders="$BODY"
  if ! get "$SVC" "/rest/v1/$table?select=id,leader_id&order=id"; then
    fail "$name" "the service role read of ${noun}s failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] || { fail "$name" "the service role read of ${noun}s answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  all="$BODY"
  is_array "$pub" && is_array "$leaders" && is_array "$all" \
    || { fail "$name" "a read did not return a JSON list"; return; }

  shown="$(printf '%s' "$pub" | jq 'length')"
  total="$(printf '%s' "$all" | jq 'length')"
  pub_ids="$(printf '%s' "$pub" | jq -r '.[].id' | sort)"
  # What the public key should see: every row the service role sees whose leader is public.
  expected="$(printf '%s' "$all" | jq -r --argjson leaders "$leaders" \
    '($leaders | map(.id)) as $public | .[] | select(.leader_id | IN($public[])) | .id' | sort)"

  if [ "$total" -eq 0 ]; then
    if [ "$shown" -eq 0 ]; then
      pass "$name (no 2026 rows seeded)"
    else
      fail "$name" "the service role sees no $noun rows but the public key read $shown"
    fi
    return
  fi
  if [ "$pub_ids" != "$expected" ]; then
    diff="$(comm -3 <(printf '%s\n' "$pub_ids") <(printf '%s\n' "$expected") | tr -d '\t' | head -3 | tr '\n' ' ')"
    fail "$name" "the public key read $shown $noun rows, not the ${noun}s under public leaders (differences: $diff)"
    return
  fi
  if [ "$total" -le "$shown" ]; then
    fail "$name" "the service role sees $total $noun rows and the public key $shown; with no $noun under a private leader this check proves nothing"
    return
  fi
  pass "$name"
}

# ── 3. The private tables are closed to the public key ──────────────────────
# The ledger, the staged items, the go-live records and the preview secret's record.
check_private_tables_closed() {
  local name="private tables are closed to the public key" why table select
  for table in cincy_voices_publication_ledger cincy_voices_staged_items cincy_voices_go_lives \
               cincy_voices_preview_access; do
    select=id
    [ "$table" = cincy_voices_preview_access ] && select=secret_sha256
    if ! why="$(refused "/rest/v1/$table?select=$select&limit=1")"; then
      fail "$name" "$why"; return
    fi
    # Control: the service role reads the same table, so the refusal is about privilege and not
    # a missing table.
    if ! get "$SVC" "/rest/v1/$table?select=$select&limit=1" || [ "$HTTP_CODE" != 200 ]; then
      fail "$name" "the service role cannot read $table either (HTTP $HTTP_CODE: $(snippet "$BODY")); the table may be missing"
      return
    fi
  done
  pass "$name"
}

# ── 4. Hidden columns are refused ───────────────────────────────────────────
check_hidden_columns() {
  local name="hidden column is refused" why path
  for path in \
    "/rest/v1/cincy_voices_leaders?select=vault_token&limit=1" \
    "/rest/v1/cincy_voices_public_clips?select=ledger_id&limit=1" \
    "/rest/v1/cincy_voices_public_quotes?select=ledger_id&limit=1" \
    "/rest/v1/cincy_voices_public_quotes?select=*&limit=1" \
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

# ── 5. A seeded headshot is served from its public address ──────────────────
check_headshot_served() {
  local name="headshot file is served" live staged paths path n result served=0
  if ! get "$SVC" "/rest/v1/cincy_voices_leaders?select=headshot_path&headshot_path=not.is.null&order=headshot_path"; then
    fail "$name" "the service role read of headshot paths failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] && is_array "$BODY" \
    || { fail "$name" "reading the headshot paths answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  live="$BODY"
  # A staged headshot's file exists from staging on, before anything links to it.
  if ! get "$SVC" "/rest/v1/cincy_voices_staged_items?select=headshot_path&item_kind=eq.headshot&status=eq.staged&order=headshot_path"; then
    fail "$name" "the service role read of staged headshots failed: $(snippet "$BODY")"; return
  fi
  [ "$HTTP_CODE" = 200 ] && is_array "$BODY" \
    || { fail "$name" "reading the staged headshots answered HTTP $HTTP_CODE: $(snippet "$BODY")"; return; }
  staged="$BODY"
  paths="$(printf '%s\n%s' "$live" "$staged" | jq -rs 'add | .[].headshot_path' | sort -u)"
  n="$(printf '%s' "$paths" | grep -c . || true)"
  if [ "$n" -eq 0 ]; then
    echo "SKIP headshot file (no 2026 rows seeded)"
    return
  fi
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

# ── 6. The preview answers only to its secret, and shows only what is staged ─
# The public key may call the preview function, so the secret is the only thing standing
# between a visitor and the staged items. Wrong, empty and missing secrets must all be refused.
check_preview() {
  local name="preview needs its secret" body code staged leaders got_leaders got_clips got_quotes want_leaders want_clips want_quotes
  for body in '{"p_secret": "not-the-secret-not-the-secret-not-the-secret-0000"}' '{"p_secret": ""}' '{"p_secret": null}'; do
    if ! post_rpc "$ANON" cincy_voices_staged_preview <<<"$body"; then
      fail "$name" "the request failed: $(snippet "$BODY")"; return
    fi
    code="$(printf '%s' "$BODY" | jq -r 'if type == "object" then (.code // "") else "" end' 2>/dev/null)"
    if [ "$code" != 42501 ]; then
      fail "$name" "a call with a wrong or missing secret was not refused with 42501 (HTTP $HTTP_CODE)"; return
    fi
  done
  # The right secret, read from the env file and sent on stdin (printf is built into the shell,
  # so the secret is never an argument of another program).
  body="$(printf '{"p_secret": "%s"}' "$PREVIEW_SECRET")"
  if ! post_rpc "$ANON" cincy_voices_staged_preview <<<"$body"; then
    fail "$name" "the request with the secret failed: $(snippet "$BODY")"; return
  fi
  if [ "$HTTP_CODE" != 200 ] || ! printf '%s' "$BODY" | jq -e '(.leaders | type == "array") and (.clips | type == "array") and (.quotes | type == "array")' >/dev/null 2>&1; then
    fail "$name" "the preview with the secret answered HTTP $HTTP_CODE, not three lists"; return
  fi
  case "$BODY" in
    *PRIVATEMARKER*) fail "$name" "the preview holds the private leader's clip or quote"; return ;;
  esac
  got_leaders="$(printf '%s' "$BODY" | jq -r '.leaders[].id' | sort)"
  got_clips="$(printf '%s' "$BODY" | jq -r '.clips[].id' | sort)"
  got_quotes="$(printf '%s' "$BODY" | jq -r '.quotes[].id' | sort)"

  # What it should hold, worked out with the service role: every staged clip and quote whose leader
  # will be public after the go-live, and those leaders. A staged profile's visibility wins over
  # the row's.
  if ! get "$SVC" "/rest/v1/cincy_voices_staged_items?select=item_kind,leader_id,public_clip_id,public_quote_id,leader_values&status=eq.staged&is_drill=is.false"; then
    fail "$name" "the service role read of staged items failed: $(snippet "$BODY")"; return
  fi
  staged="$BODY"
  if ! get "$SVC" "/rest/v1/cincy_voices_leaders?select=id,visibility,cohort"; then
    fail "$name" "the service role read of leaders failed: $(snippet "$BODY")"; return
  fi
  leaders="$BODY"
  want_leaders="$(printf '%s' "$staged" | jq -r --argjson leaders "$leaders" '
    . as $items
    | [$items[].leader_id] | unique | .[]
    | . as $id
    | ($leaders[] | select(.id == $id)) as $row
    | (([$items[] | select(.item_kind == "profile" and .leader_id == $id) | .leader_values.visibility // empty] | first)
        // $row.visibility) as $visibility
    | select($visibility == "public" and $row.cohort != "test")
    | $id' | sort)"
  want_clips="$(printf '%s' "$staged" | jq -r --arg want "$want_leaders" '
    ($want | split("\n")) as $public
    | .[] | select(.item_kind == "clip" and (.leader_id | IN($public[]))) | .public_clip_id' | sort)"
  want_quotes="$(printf '%s' "$staged" | jq -r --arg want "$want_leaders" '
    ($want | split("\n")) as $public
    | .[] | select(.item_kind == "quote" and (.leader_id | IN($public[]))) | .public_quote_id' | sort)"
  if [ "$got_leaders" != "$want_leaders" ]; then
    fail "$name" "the preview's leaders are not the leaders of the staged items who will be public"; return
  fi
  if [ "$got_clips" != "$want_clips" ]; then
    fail "$name" "the preview's clips are not the staged clips of those leaders"; return
  fi
  if [ "$got_quotes" != "$want_quotes" ]; then
    fail "$name" "the preview's quotes are not the staged quotes of those leaders"; return
  fi
  if [ -z "$want_clips" ] && [ -z "$want_quotes" ]; then
    pass "$name (nothing staged; the preview is empty)"
  else
    pass "$name ($(printf '%s\n' "$got_leaders" | grep -c .) leaders, $(printf '%s\n' "$got_clips" | grep -c .) clips, $(printf '%s\n' "$got_quotes" | grep -c .) quotes staged)"
  fi
}

check_live_rows_only cincy_voices_public_clips clip
check_live_rows_only cincy_voices_public_quotes quote
check_private_tables_closed
check_hidden_columns
check_headshot_served
check_preview

[ "$failures" -eq 0 ]
