#!/usr/bin/env bash
# Builds the disposable local data layer for the public site's access tests, filled with made-up
# data, and leaves it running.
#
#   bash tests/local-stack/up.sh                      the full seed: the 2026 class is public
#   SEED_2026=staged bash tests/local-stack/up.sh     the 2026 class is staged, nothing public yet
#   SEED_2026=0 bash tests/local-stack/up.sh          the same data with no 2026 content at all
#
# Every run also makes a fresh preview secret for this stack. Only its SHA-256 goes into the
# database; the secret itself goes only into the env file below, for dev.sh and the checks.
#
# Running it again: every run throws this stack's database away (supabase stop --no-backup) and
# builds it again from scratch, so a second run ends in the same state as the first and nothing
# can already exist. It takes 10 to 20 seconds.
#
# Safety:
#   * Touches only the stack in tests/local-stack (project cv-public-localtest). Every supabase
#     command here carries --workdir tests/local-stack. Other local stacks on this machine are
#     never stopped, restarted, entered or reconfigured.
#   * Never talks to a remote project, never downloads anything, never pulls a Docker image. The
#     three service images are pinned to versions already on this machine (see PG_TAG below),
#     and the start is watched: if the CLI ever begins pulling, it is interrupted. The CLI is
#     also given a dead HTTPS proxy (see sb below), so nothing it might try on the internet
#     leaves this machine.
#   * Never prints a key or the preview secret. They go only into
#     tests/local-stack/.env.localstack.local.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
cd "$root" || exit 2

PROJECT_ID="cv-public-localtest"
STORAGE_CONTAINER="supabase_storage_${PROJECT_ID}"
CONFIG="tests/local-stack/supabase/config.toml"
CLI_STATE="tests/local-stack/supabase/.temp"
ENV_FILE="tests/local-stack/.env.localstack.local"
BUCKET="cincy-voices-public-headshots"
SEED_2026="${SEED_2026:-1}"

# The CLI (3.5.0) wants newer service images than the ones on this machine, and a pull is not
# allowed. So the three images that vary are pinned, through the CLI's own .temp/*-version
# files, to the versions the other local stack already runs. Gateway: library/kong:2.8.1.
# If a pinned image is ever missing, this script stops and says so; it never pulls.
PG_TAG="17.6.1.075"
REST_TAG="v14.3"
STORAGE_TAG="v1.35.3"
KONG_TAG="2.8.1"

# Only the REST API (with its gateway) and Storage run. Auth, realtime, studio, the mail catcher,
# analytics, edge functions and the pooler are off in config.toml; naming them here as well keeps
# them off whatever the config says.
EXCLUDE="gotrue,realtime,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor"

# SHA-256 of the placeholder headshot embedded at the bottom of this file.
JPEG_SHA256="7aa0ad4262faa7128fc618981f4c7cb7d9880cfe5bed2fdf27eb30e30e44ca55"

# The CLI's own telemetry stays off for this process, whatever the machine-wide setting is.
export DO_NOT_TRACK=1

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

say() { echo "up.sh: $*"; }
fail() { echo "FAIL up.sh: $*" >&2; exit 1; }
# CLI output can contain keys; anything shown from it goes through here.
redact() {
  sed -E 's/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<redacted>/g; s/sb_(publishable|secret)_[A-Za-z0-9_-]+/<redacted>/g'
}
# Every supabase command goes through here, so none can run without --workdir tests/local-stack.
# HTTPS is pointed at a proxy that is not there: anything the CLI might try to reach on the
# internet (an update check, say) fails at once, on this machine. The stack itself is plain http
# on loopback plus the Docker socket, and neither is affected.
sb() {
  local sub="$1"; shift
  HTTPS_PROXY=http://127.0.0.1:1 https_proxy=http://127.0.0.1:1 \
    NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
    supabase "$sub" --workdir tests/local-stack "$@"
}

# ── Before touching anything ─────────────────────────────────────────────────
for c in docker supabase psql curl base64 shasum sed od tr head; do
  command -v "$c" >/dev/null 2>&1 || fail "$c is not installed"
done
docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"
grep -q "^project_id = \"$PROJECT_ID\"\$" "$CONFIG" \
  || fail "$CONFIG does not say project_id = \"$PROJECT_ID\"; refusing to touch any other stack"
case "$SEED_2026" in
  0|staged|1) ;;
  *) fail "SEED_2026 must be 0, staged or 1 (got '$SEED_2026')" ;;
esac
for img in "public.ecr.aws/supabase/postgres:$PG_TAG" "public.ecr.aws/supabase/postgrest:$REST_TAG" \
           "public.ecr.aws/supabase/storage-api:$STORAGE_TAG" "public.ecr.aws/supabase/kong:$KONG_TAG"; do
  docker image inspect "$img" >/dev/null 2>&1 \
    || fail "the image $img is not on this machine, and this script never pulls images"
done

# A failed run must not leave an env file that looks like a working stack.
rm -f "$ENV_FILE"

# ── Start from nothing ───────────────────────────────────────────────────────
say "discarding any previous copy of this stack"
if ! sb stop --no-backup >"$tmp/stop.log" 2>&1; then
  redact <"$tmp/stop.log" | tail -20 >&2
  fail "supabase stop failed"
fi
if command -v lsof >/dev/null 2>&1; then
  for port in 55321 55322; do
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      fail "port $port is held by something that is not this stack"
    fi
  done
fi

mkdir -p "$CLI_STATE"
printf '%s' "$PG_TAG" >"$CLI_STATE/postgres-version"
printf '%s' "$REST_TAG" >"$CLI_STATE/rest-version"
printf '%s' "$STORAGE_TAG" >"$CLI_STATE/storage-version"

say "starting the stack (REST API and Storage only; no image is pulled)"
sb start -x "$EXCLUDE" >"$tmp/start.log" 2>&1 &
start_pid=$!
while kill -0 "$start_pid" 2>/dev/null; do
  if grep -qE 'Pulling from|Pull complete|Download complete|Downloaded newer image' "$tmp/start.log"; then
    kill -INT "$start_pid" 2>/dev/null
    wait "$start_pid" 2>/dev/null
    grep -E 'Pulling from' "$tmp/start.log" | head -5 >&2
    fail "the Supabase CLI began pulling an image. It was interrupted. Nothing is downloaded by this script."
  fi
  sleep 1
done
wait "$start_pid"
rc=$?
if [ "$rc" -ne 0 ]; then
  redact <"$tmp/start.log" | tail -30 >&2
  fail "supabase start failed (exit $rc)"
fi

# ── Where it listens, and the two keys ───────────────────────────────────────
status="$(sb status -o env 2>/dev/null)" || fail "supabase status failed"
status_value() { printf '%s\n' "$status" | sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" | head -n 1; }
API_URL="$(status_value API_URL)"
DB_URL="$(status_value DB_URL)"
[ "$API_URL" = "http://127.0.0.1:55321" ] || fail "supabase status reported an unexpected API address"
[ -n "$DB_URL" ] || fail "supabase status did not report the database address"

# With auth switched off, CLI 3.5.0 prints no keys in `supabase status`. The CLI does hand the
# anon and service role keys to this stack's own storage container, so they are read from there.
container_env() {
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$STORAGE_CONTAINER" 2>/dev/null \
    | sed -n "s/^$1=//p" | head -n 1
}
ANON_KEY="$(container_env ANON_KEY)"
SERVICE_KEY="$(container_env SERVICE_KEY)"
for k in "$ANON_KEY" "$SERVICE_KEY"; do
  printf '%s' "$k" | grep -qE '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' \
    || fail "could not read the local keys from $STORAGE_CONTAINER"
done

# ── Load the SQL, in this order, stopping at the first error ─────────────────
load_sql() {
  local file="$1"
  shift
  say "loading $file"
  psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 "$@" -f "$file" \
    || fail "$file did not load. The first SQL error is printed above; nothing after it was loaded."
}
load_sql tests/local-stack/baseline.sql
load_sql supabase/migrations/20261106180000_protect_vault_credentials.sql
load_sql supabase/migrations/20261204190000_public_2026_clips.sql
load_sql tests/local-stack/seed.sql -v "seed_2026=$SEED_2026"

# ── Make the REST service see the new tables and columns ─────────────────────
wait_for_200() { # <label> <path> <key>
  local label="$1" path="$2" key="$3" code="" i
  for i in $(seq 1 60); do
    code="$(curl -sS -o /dev/null --max-time 5 -w '%{http_code}' \
      -H "apikey: $key" -H "Authorization: Bearer $key" "$API_URL$path" 2>/dev/null)" || code=000
    [ "$code" = 200 ] && return 0
    sleep 1
  done
  fail "$label did not answer HTTP 200 within 60 seconds (last answer: $code)"
}
say "asking the REST service to reload its schema"
psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -c "NOTIFY pgrst, 'reload schema'" || fail "could not send the schema reload"
wait_for_200 "the public clips table" "/rest/v1/cincy_voices_public_clips?select=id&limit=1" "$SERVICE_KEY"
wait_for_200 "the public quotes table" "/rest/v1/cincy_voices_public_quotes?select=id&limit=1" "$SERVICE_KEY"
wait_for_200 "the staged items table" "/rest/v1/cincy_voices_staged_items?select=id&limit=1" "$SERVICE_KEY"
wait_for_200 "the headshot_path column" "/rest/v1/cincy_voices_leaders?select=id,headshot_path&limit=1" "$ANON_KEY"
wait_for_200 "the headshot bucket" "/storage/v1/bucket/$BUCKET" "$SERVICE_KEY"

# ── One placeholder JPEG per headshot path used in the seed ──────────────────
placeholder_jpeg_base64() {
  cat <<'JPEG_BASE64'
/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAA
A6ABAAMAAAABAAEAAKACAAQAAAABAAAAYKADAAQAAAABAAAAYAAAAAD/7QA4UGhvdG9zaG9wIDMu
MAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAYABgAwEiAAIR
AQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAAB
fQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5
OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeo
qaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMB
AQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYS
QVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNU
VVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5
usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICBAICBAYEBAQG
CAYGBgYICggICAgICgwKCgoKCgoMDAwMDAwMDA4ODg4ODhAQEBAQEhISEhISEhISEv/bAEMBAwMD
BQQFCAQECBMNCw0TExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMT
ExMTE//dAAQABv/aAAwDAQACEQMRAD8A7SiiivyI/bQooooAKKKKACiiigAooooAKKKKAP/Q7Sii
ivyI/bQrS0nSdQ13UI9K0qPzZ5c7VyFztBY8sQOgPes2vRvhL/yUHT/+2v8A6KetKMFOcYPq0ZYi
o6dOVRdE2H/CpviD/wBA/wD8ixf/ABdH/CpviD/0D/8AyLF/8XX2lRXu/wBk0u7/AA/yPmf7dr/y
r8f8z4t/4VN8Qf8AoH/+RYv/AIuj/hU3xB/6B/8A5Fi/+Lr7Soo/sml3f4f5B/btf+Vfj/mfnzq2
k6hoWoSaVqsflTxY3LkNjcAw5UkdCO9ZtejfFr/koOof9sv/AEUlec14VaChOUF0bPpsPUdSnGo+
qTCiiiszU//R7SiiivyI/bQr0b4S/wDJQdP/AO2v/op685r0b4S/8lB0/wD7a/8Aop62w38WHqvz
OfGfwKno/wAj7Sooor68+CCiiigD4t+LX/JQdQ/7Zf8AopK85r0b4tf8lB1D/tl/6KSvOa+QxP8A
Fn6v8z73B/wKfovyCiiisToP/9LtKKKK/Ij9tCvRvhL/AMlB0/8A7a/+inrO0n4eeMNd0+PVdKs/
NglztbzI1ztJU8MwPUHtXR6T8PPijoWoR6rpVn5U8WdreZA2NwKnhmI6E9q6qFKpGcanI7XT2OLE
16UoTpe0SbTW6PsCivnP/jIH/P2Sj/jIH/P2Sve+u/8ATuX3HzH9nf8AT2H/AIF/wD6Mor5z/wCM
gf8AP2Sj/jIH/P2Sj67/ANO5fcH9nf8AT2H/AIF/wDzn4tf8lB1D/tl/6KSvOa9Y1b4efFHXdQk1
XVbPzZ5cbm8yBc7QFHCsB0A7VzmrfDzxhoWnyarqtn5UEWNzeZG2NxCjhWJ6kdq8GvSqSnKpyO12
9j6fDV6UYQpe0TaSW6OKooorlO0//9PtKKKK/Ij9tPtL4S/8k+0//tr/AOjXr0avOfhL/wAk+0//
ALa/+jXr0avrsN/Ch6L8j4PGfx6nq/zCiiitzmCiiigArzn4tf8AJPtQ/wC2X/o1K9Grzn4tf8k+
1D/tl/6NSsMT/Cn6P8jpwf8AHp+q/M+LaKKK+RPvD//U7SiiivyI/bT7S+Ev/JPtP/7a/wDo169G
rzn4S/8AJPtP/wC2v/o169Gr67Dfwoei/I+Dxn8ep6v8wooorc5gooooAK85+LX/ACT7UP8Atl/6
NSvRq85+LX/JPtQ/7Zf+jUrDE/wp+j/I6cH/AB6fqvzPi2iiivkT7w//2Q==
JPEG_BASE64
}
placeholder_jpeg_base64 >"$tmp/placeholder.b64"
base64 -d <"$tmp/placeholder.b64" >"$tmp/placeholder.jpg" 2>/dev/null \
  || base64 -D <"$tmp/placeholder.b64" >"$tmp/placeholder.jpg" 2>/dev/null \
  || fail "could not decode the embedded placeholder JPEG"
[ "$(shasum -a 256 "$tmp/placeholder.jpg" | cut -d' ' -f1)" = "$JPEG_SHA256" ] \
  || fail "the embedded placeholder JPEG did not decode to the expected bytes"

# A staged headshot's file exists from staging on, as in the real pipeline, so both the live
# paths and the staged ones get a file.
paths="$(psql "$DB_URL" -X -q -At -v ON_ERROR_STOP=1 \
  -c "select headshot_path from public.cincy_voices_leaders where headshot_path is not null
      union
      select headshot_path from public.cincy_voices_staged_items where item_kind = 'headshot' and status = 'staged'
      order by 1")" \
  || fail "could not read the headshot paths"
uploaded=0
for path in $paths; do
  code="$(curl -sS -o "$tmp/upload.out" -w '%{http_code}' -X POST "$API_URL/storage/v1/object/$BUCKET/$path" \
    -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
    -H "Content-Type: image/jpeg" -H "x-upsert: true" --data-binary @"$tmp/placeholder.jpg")" \
    || fail "uploading $path failed: could not reach Storage"
  [ "$code" = 200 ] || fail "uploading $path failed (HTTP $code): $(head -c 300 "$tmp/upload.out")"
  uploaded=$((uploaded + 1))
done
say "uploaded $uploaded placeholder headshot file(s) into $BUCKET"

# ── A preview secret for this stack only ─────────────────────────────────────
PREVIEW_SECRET="$(head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n')"
printf '%s' "$PREVIEW_SECRET" | grep -qE '^[0-9a-f]{64}$' || fail "could not make a preview secret"
PREVIEW_SHA256="$(printf '%s' "$PREVIEW_SECRET" | shasum -a 256 | cut -d' ' -f1)"
psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -v sha="$PREVIEW_SHA256" <<'SQL' >/dev/null || fail "could not store the preview secret's SHA-256"
INSERT INTO public.cincy_voices_preview_access (id, secret_sha256, set_by)
VALUES (true, :'sha', 'tests/local-stack/up.sh');
SQL

# ── Hand the values to the other scripts ─────────────────────────────────────
(
  umask 077
  {
    echo "# Written by tests/local-stack/up.sh for the disposable local stack. Made-up data only."
    echo "# Git-ignored by the .env*.local rule. Never put a real project's values in this file."
    echo "NEXT_PUBLIC_SUPABASE_URL=$API_URL"
    echo "NEXT_PUBLIC_SUPABASE_ANON_KEY=$ANON_KEY"
    echo "LOCALSTACK_SERVICE_ROLE_KEY=$SERVICE_KEY"
    echo "STAGED_PREVIEW_SECRET=$PREVIEW_SECRET"
  } >"$ENV_FILE"
) || fail "could not write $ENV_FILE"
say "wrote $ENV_FILE"

counts="$(psql "$DB_URL" -X -q -At -F ' ' -c "select
  (select count(*) from public.cincy_voices_leaders where visibility = 'public'),
  (select count(*) from public.cincy_voices_leaders),
  (select count(*) from public.cincy_voices_public_clips),
  (select count(*) from public.cincy_voices_public_quotes),
  (select count(*) from public.cincy_voices_publication_ledger),
  (select count(*) from public.cincy_voices_staged_items where status = 'staged')")" || fail "could not count the seeded rows"
set -- $counts
case "$SEED_2026" in
  1) say "full seed: $1 of $2 leaders public, $3 public clip rows, $4 public quote rows, $5 ledger rows, $6 items still staged" ;;
  staged) say "SEED_2026=staged: $1 of $2 leaders public, $3 public clip rows, $4 public quote rows, $5 ledger rows, $6 items staged" ;;
  *) say "SEED_2026=0: $1 of $2 leaders public, $3 public clip rows, $4 public quote rows, $5 ledger rows, $6 items staged (no 2026 content)" ;;
esac
echo "local stack ready"
