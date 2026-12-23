#!/bin/sh
set -eu
umask 0002

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}
quote() {
  case $1 in
    *[!A-Za-z0-9_./:-]*) printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf %s "$1" ;;
  esac
}
# The shell reacts only after a running migration, which would otherwise be left half done.
trap 'exit 143' TERM INT

data=${DATA_DIR:-/data}
[ -d "$data" ] || fail "The data directory $data does not exist. Mount a volume there."
# A folder that cannot be entered keeps its given name, and the loop below says why.
data=$(cd "$data" 2>/dev/null && pwd || printf %s "$data")
case $data in
  *[#?]*) fail "DATA_DIR must not contain # or ?: $data" ;;
esac
for path in "$data" "$data"/artifacts.db*; do
  [ ! -e "$path" ] || [ -w "$path" ] ||
    fail "$path is not writable for user $(id -u). Mount the volume read-write and give it to that user: chown -R $(id -u):$(id -g) $(quote "$data")"
done
# Held until this process ends, however it ends. Two servers on one database lose files.
exec 9< "$data"
flock -n 9 2>/dev/null || {
  # Any other code means that the file system has no locks.
  [ $? -ne 1 ] || fail "Another instance is using $data. Stop it first: two at once would lose data."
  echo "Warning: cannot lock $data, so make sure that no second instance uses it." >&2
}
# SQLite would create it without write access for the group, and its other files copy the mode.
[ -e "$data/artifacts.db" ] || : > "$data/artifacts.db"

export DATABASE_URL="file:$data/artifacts.db"
# Only from the folder of the schema does Prisma see that it needs no query engine, which the image lacks.
# The temporary files of a large table may find no other writable folder.
output=$(cd prisma/sqlite && SQLITE_TMPDIR=$data ../../node_modules/.bin/prisma migrate deploy 2>&1) || {
  failed=$(printf %s "$output" | sed -n '/P3009/,$s/^The `\([^`]*\)` migration started .* failed$/\1/p')
  [ -z "$failed" ] || output="$output

The migration $failed failed at an earlier start. Restore a backup of $data from before the update.
Without one, undo by hand what the migration has already changed. Then mark it as undone, in this image with the same volume:
  docker run --rm -v VOLUME:$(quote "$data") --entrypoint sh IMAGE -c $(quote "cd prisma/sqlite && DATABASE_URL=$(quote "$DATABASE_URL") ../../node_modules/.bin/prisma migrate resolve --rolled-back $failed")
and start again."
  fail "$output

The database in $data could not be migrated, so the server was not started."
}
unset DATABASE_URL

exec node dist/server.js
