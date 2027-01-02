#!/bin/sh
# Private Unix socket, fresh cluster and empty client environment on every run.
set -eu
if [ "$#" -ne 0 ]; then
  echo "This fixture accepts no arguments." >&2
  exit 2
fi
cd "$(dirname "$0")/../../.."
exec env -i PATH="$PATH" sh -eu <<'LAB'
umask 077
lab=$(mktemp -d /tmp/prefix-test.XXXXXXXX)
export HOME="$lab" PGHOST="$lab" PGUSER=fixture PGPORT=5432
export PAPERCLIP_HOME="$lab/app" PGDATA="$lab/data"
export PAPERCLIP_ISSUE_PREFIX_ALIASES=11111111-1111-4111-8111-111111111111:AAA:BBB
cleanup() {
  if [ -s "$PGDATA/postmaster.pid" ]; then
    pg_ctl -w -m fast stop
  fi
  rm -rf -- "$lab"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
for cmd in initdb pg_ctl pg_dump pg_restore createdb dropdb; do
  "$cmd" --version | grep 'PostgreSQL) 17\.'
done
initdb -U fixture -A trust --no-locale -E UTF8 >/dev/null
pg_ctl -w -l "$lab/server.log" -o "-c listen_addresses='' -k $lab -c lock_timeout=5000 -c statement_timeout=30000" start
createdb sample
createdb restored
server/node_modules/.bin/tsx server/scripts/prefix-rekey/rehearse.mts
LAB
