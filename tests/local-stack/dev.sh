#!/usr/bin/env bash
# Runs the Next.js dev server on port 3100 against the local test stack and nothing else.
#
#   bash tests/local-stack/up.sh && bash tests/local-stack/dev.sh
#
# Runs in the foreground; Ctrl-C stops it. Then open http://localhost:3100
#
# The server gets the local stack's address and keys from tests/local-stack/.env.localstack.local
# (written by up.sh). Every other setting the app reads is set here, to a blank or a "disabled"
# value, because Next.js fills any variable the shell has not set from .env.local, and that file
# holds the real site's credentials. A variable set in the shell, even to an empty string, wins.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
envfile="$here/.env.localstack.local"
PORT=3100

fail() { echo "FAIL dev.sh: $*" >&2; exit 1; }

[ -f "$envfile" ] || fail "$envfile is missing. Run: bash tests/local-stack/up.sh"
for c in curl lsof sed; do
  command -v "$c" >/dev/null 2>&1 || fail "$c is not installed"
done
[ -x "$root/node_modules/.bin/next" ] \
  || fail "node_modules/.bin/next is missing. This script downloads nothing; install the project's dependencies first."

value() { sed -n "s/^$1=//p" "$envfile" | head -n 1; }
URL="$(value NEXT_PUBLIC_SUPABASE_URL)"
ANON="$(value NEXT_PUBLIC_SUPABASE_ANON_KEY)"
SVC="$(value LOCALSTACK_SERVICE_ROLE_KEY)"
PREVIEW="$(value STAGED_PREVIEW_SECRET)"
{ [ -n "$URL" ] && [ -n "$ANON" ] && [ -n "$SVC" ]; } \
  || fail "$envfile lacks a value. Run: bash tests/local-stack/up.sh"
[[ "$PREVIEW" =~ ^[0-9a-f]{64}$ ]] \
  || fail "$envfile has no preview setting. Run: bash tests/local-stack/up.sh"
case "$URL" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) fail "refusing to start: $URL is not a local address" ;;
esac

# The stack must be answering, or every page would show an error instead of the thing under test.
if ! curl -sS --max-time 10 -o /dev/null -f \
    -H "apikey: $ANON" "$URL/rest/v1/cincy_voices_topics?select=id&limit=1" 2>/dev/null; then
  fail "the local stack at $URL is not answering. Run: bash tests/local-stack/up.sh"
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  fail "port $PORT is already in use. This script does not stop other processes; free the port or stop that server yourself."
fi

# The local stack: its address, its public key, and its service key under the name the app reads.
export NEXT_PUBLIC_SUPABASE_URL="$URL"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$ANON"
export SUPABASE_SERVICE_ROLE_KEY="$SVC"
# The preview setting up.sh made for this stack (the database holds only its hash), so the
# private preview can be tried here. It is not the live site's setting.
export STAGED_PREVIEW_SECRET="$PREVIEW"

# Everything else the app reads, blank or off, so nothing real can come in from .env.local.
export RECOMMENDATIONS_ENABLED=false
export RECOMMENDATIONS_DELIVERY_ENABLED=false
export RECOMMENDATIONS_REST_URL=
export RECOMMENDATIONS_SERVICE_ROLE_KEY=
export RECOMMENDATIONS_SITE_ORIGIN=
export RESEND_API_KEY=
export HUBSPOT_PRIVATE_APP_TOKEN=
export BEEHIIV_API_KEY=
export BEEHIIV_PUBLICATION_ID=
export VAULT_SECRET=
export VAULT_OPERATOR_SECRET=
export CRON_SECRET=

# Belt and braces: any other name an env file in the project root defines is blanked as well, so
# a credential the app does not even read (a video host token, say) never enters this server's
# environment. Only the names are read from those files, never the values.
for file in .env.development.local .env.local .env.development .env; do
  [ -f "$root/$file" ] || continue
  for name in $(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)[[:space:]]*=.*/\2/p' "$root/$file"); do
    # Skip anything this script has already set, to a real local value or to a blank.
    printenv "$name" >/dev/null 2>&1 || export "$name="
  done
done

# Next.js sends usage reports and, in dev, checks the npm registry for a newer version; both stop
# when telemetry is off and none of these test switches is set.
export NEXT_TELEMETRY_DISABLED=1
unset DEBUG NEXT_TEST_MODE __NEXT_TEST_MODE

# next/font/google would fetch the site's font from Google in dev. Send HTTPS through a proxy that
# is not there so the fetch fails at once and Next falls back to a system font (it warns about
# this at startup). The local stack is plain http on loopback and is exempt either way.
export https_proxy=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1
export NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1

cd "$root" || exit 2

# Next.js keeps fetched data between runs; a stale copy would hide what the stack now returns.
rm -rf .next/cache/fetch-cache

echo "dev server: http://localhost:$PORT  (local stack $URL; no production credentials)"
exec node_modules/.bin/next dev -H 127.0.0.1 -p "$PORT"
