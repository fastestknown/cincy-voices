#!/usr/bin/env bash
# Stops the disposable local stack (project cv-public-localtest) and discards its data.
#
#   bash tests/local-stack/down.sh
#
# Only this stack: the one supabase command here carries --workdir tests/local-stack, and never
# --all or another project ID, so other local stacks on this machine are not touched.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
cd "$root" || exit 2

PROJECT_ID="cv-public-localtest"
CONFIG="tests/local-stack/supabase/config.toml"
ENV_FILE="tests/local-stack/.env.localstack.local"

export DO_NOT_TRACK=1

fail() { echo "FAIL down.sh: $*" >&2; exit 1; }

command -v supabase >/dev/null 2>&1 || fail "supabase is not installed"
grep -q "^project_id = \"$PROJECT_ID\"\$" "$CONFIG" \
  || fail "$CONFIG does not say project_id = \"$PROJECT_ID\"; refusing to touch any other stack"

log="$(mktemp)"
trap 'rm -f "$log"' EXIT

# The env file describes a stack that is about to stop existing.
rm -f "$ENV_FILE"

# HTTPS goes to a proxy that is not there, so the CLI cannot reach the internet; the stack is
# plain http on loopback plus the Docker socket, which are unaffected.
if HTTPS_PROXY=http://127.0.0.1:1 https_proxy=http://127.0.0.1:1 \
   NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
   supabase stop --workdir tests/local-stack --no-backup >"$log" 2>&1; then
  echo "local stack stopped and its data discarded"
else
  sed -E 's/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/<redacted>/g; s/sb_(publishable|secret)_[A-Za-z0-9_-]+/<redacted>/g' "$log" | tail -20 >&2
  fail "supabase stop failed"
fi
