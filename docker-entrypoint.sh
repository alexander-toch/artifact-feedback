#!/bin/sh
set -eu

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}
# The shell reacts only after a running migration, which would otherwise be left half done.
trap 'exit 143' TERM INT

data=${DATA_DIR:-/data}
[ -d "$data" ] || fail "The data directory $data does not exist. Mount a volume there."
for path in "$data" "$data"/artifacts.db*; do
  [ ! -e "$path" ] || [ -w "$path" ] ||
    fail "$path is not writable for user $(id -u). Mount the volume read-write and give it to that user: chown -R $(id -u):$(id -g) $data"
done

data=$(cd "$data" && pwd)
# Only from the folder of the schema does Prisma see that it needs no query engine, which the image lacks.
output=$(
  cd prisma/sqlite
  CHECKPOINT_DISABLE=1 DATABASE_URL="file:$data/artifacts.db" ../../node_modules/.bin/prisma migrate deploy 2>&1
) || fail "$output

The database in $data could not be migrated, so the server was not started."

exec node dist/server.js
