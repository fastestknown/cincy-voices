#!/usr/bin/env bash
# Runs one SQL test file in a throwaway PostgreSQL 17 container with no network.
# Never point this at a real project: the test files create roles and tables from scratch.
#
#   bash tests/run-sql-test.sh tests/public-2026-access.sql
#
# The repository is mounted read-only at /w, so a test file can load a migration with
#   \i /w/supabase/migrations/<file>.sql
set -uo pipefail

file="${1:?usage: bash tests/run-sql-test.sh <sql file, relative to the repository root>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$root/$file" ]; then
  echo "FAIL $file (file not found)"
  exit 2
fi

name="cv-sqltest-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

if ! docker run -d --name "$name" --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -v "$root":/w:ro postgres:17 >/dev/null; then
  echo "FAIL $file (could not start postgres:17)"
  exit 2
fi

# The image starts a temporary server on a socket while it initializes, then the real one.
# Only the real one listens on 127.0.0.1, so wait for that.
ready=0
for _ in $(seq 1 120); do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -q >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "$ready" -ne 1 ]; then
  echo "FAIL $file (database did not become ready)"
  exit 2
fi

if docker exec "$name" psql -h 127.0.0.1 -U postgres -X -q -v ON_ERROR_STOP=1 -f "/w/$file"; then
  echo "PASS $file"
else
  echo "FAIL $file"
  exit 1
fi
