#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Stage EVERY customer website (files + databases) for the off-site restic job.
#
#   offsite-site-backups.sh <work-dir>
#
# Replaces the part of /usr/local/sbin/apsamo-restic-daily that hard-coded one
# site (WP_DB_CONTAINER=deployhub-db-…, WP_SOURCE=/opt/deployhub/projects/…).
# That version backed up a single website, and under `set -e` a replaced DB
# container made `docker inspect` fail and aborted the WHOLE backup, panel and
# mail included.
#
# What it writes under <work-dir> (kept between runs, so rsync is incremental
# and restic sees a stable tree):
#   sites/<project-dir>/          live-safe copy of /opt/deployhub/projects/<dir>
#   databases/<container>.sql.gz  dump of every RUNNING deployhub-db-* container
#   MANIFEST.txt                  what was captured this run, and what failed
# Copies of projects / containers that no longer exist are removed, so a
# restore never mixes in a deleted site.
#
# Files: rsync, two passes. The first copies everything; the second picks up
# what changed while the first ran (a live site keeps writing). Files that
# vanish mid-copy (rsync exit 24) are normal on a live site and not an error.
# Excluded: node_modules, .next/cache, wp-content/cache (rebuildable caches).
#
# Databases: dumped INSIDE each container with whatever client it has
# (mariadb-dump, mysqldump, or pg_dumpall), credentials read from the
# container's own environment (MARIADB_ROOT_PASSWORD / MYSQL_ROOT_PASSWORD
# for --all-databases, else MARIADB_USER|MYSQL_USER + *_PASSWORD +
# *_DATABASE for that one database). The password is passed via MYSQL_PWD
# inside the container, never on a command line. A dump replaces the previous
# one only once it is complete and non-empty; on failure the last good dump
# stays in place (and the run is marked failed).
#
# Failure handling: one site or database failing NEVER stops the others.
# Everything is attempted; the script exits 1 at the end if anything failed
# (so the systemd unit shows it), 0 if all succeeded, 2 on a usage error.
#
# ── Wiring into /usr/local/sbin/apsamo-restic-daily ──────────────────────────
# Remove the WP_DB_CONTAINER / WP_SOURCE block (the docker inspect, the dump of
# that one container and the rsync of that one project) and add, BEFORE the
# `restic backup` call:
#
#     SITES_WORK=/var/backups/apsamo-sites
#     sites_rc=0
#     /opt/apsamo/deploy/scripts/offsite-site-backups.sh "$SITES_WORK" || sites_rc=$?
#
# then include "$SITES_WORK" in the `restic backup` paths, and at the very end
# of the script (after restic and its forget/prune have run):
#
#     [ "$sites_rc" -eq 0 ] || exit 1
#
# The `|| sites_rc=$?` matters: the restic script runs with `set -e`, and a
# partial site failure must still let restic save everything that DID work.
#
# Environment overrides (mainly for tests):
#   PROJECTS_ROOT (default /opt/deployhub/projects)
#   DB_CONTAINER_PREFIX (default deployhub-db-)
#   DOCKER_BIN (default docker), RSYNC_BIN (default rsync)
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail
umask 077

PROJECTS_ROOT="${PROJECTS_ROOT:-/opt/deployhub/projects}"
DB_CONTAINER_PREFIX="${DB_CONTAINER_PREFIX:-deployhub-db-}"
DOCKER_BIN="${DOCKER_BIN:-docker}"
RSYNC_BIN="${RSYNC_BIN:-rsync}"

log() { printf '%s [site-backups] %s\n' "$(date -u '+%F %T')" "$*"; }
err() { printf '%s [site-backups] ERROR: %s\n' "$(date -u '+%F %T')" "$*" >&2; }

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <work-dir>" >&2
  exit 2
fi
WORK="${1%/}"
case "$WORK" in
  /*) ;;
  *) echo "work-dir must be an absolute path" >&2; exit 2 ;;
esac
# Directories this script deletes inside; refuse anything that could be a
# system path by mistake.
case "$WORK" in
  ""|/|/bin|/boot|/dev|/etc|/home|/lib|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/var|/var/backups)
    echo "refusing to use $WORK as the work dir" >&2; exit 2 ;;
esac

mkdir -p "$WORK/sites" "$WORK/databases" || { err "cannot create $WORK"; exit 1; }

# One run at a time (a slow run overlapping the next timer would fight over
# the same files). flock is part of util-linux; skip the lock if absent.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$WORK/.lock"
  if ! flock -n 9; then err "another run holds $WORK/.lock"; exit 1; fi
fi

failures=()
manifest="$WORK/MANIFEST.txt.tmp"
: >"$manifest"
echo "run_started_utc=$(date -u '+%FT%TZ')" >>"$manifest"

# ── Files ────────────────────────────────────────────────────────────────────
copy_site() { # <project-dir-path>
  local src="$1" name dst pass rc
  name=$(basename "$src")
  dst="$WORK/sites/$name"
  mkdir -p "$dst" || { failures+=("files:$name"); err "mkdir $dst failed"; return 1; }
  for pass in 1 2; do
    "$RSYNC_BIN" -a --delete --numeric-ids \
      --exclude=node_modules/ --exclude=.next/cache/ --exclude=wp-content/cache/ \
      "$src/" "$dst/"
    rc=$?
    # 24 = some files vanished during the transfer: expected on a live site.
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 24 ]; then
      failures+=("files:$name")
      err "rsync of $name failed (pass $pass, exit $rc)"
      return 1
    fi
  done
  echo "site $name ok" >>"$manifest"
  log "site $name copied"
}

declare -A seen_sites=()
if [ -d "$PROJECTS_ROOT" ]; then
  for src in "$PROJECTS_ROOT"/*; do
    [ -d "$src" ] || continue
    name=$(basename "$src")
    seen_sites["$name"]=1
    copy_site "$src" || true
  done
else
  err "$PROJECTS_ROOT does not exist; no site files copied"
  failures+=("files:projects-root-missing")
fi

# Drop copies of projects that were deleted. Only when the projects root was
# readable, so a missing mount does not wipe the staged copies.
if [ -d "$PROJECTS_ROOT" ]; then
  for dst in "$WORK/sites"/*; do
    [ -d "$dst" ] || continue
    name=$(basename "$dst")
    if [ -z "${seen_sites[$name]:-}" ]; then
      rm -rf -- "${WORK:?}/sites/$name" && log "removed stale copy of deleted site $name"
    fi
  done
fi

# ── Databases ────────────────────────────────────────────────────────────────
# Runs inside the container. Single-quoted on purpose: every variable here is
# the CONTAINER's environment, not this host's.
# shellcheck disable=SC2016
DUMP_SCRIPT='
if command -v pg_dumpall >/dev/null 2>&1; then
  exec pg_dumpall -U "${POSTGRES_USER:-postgres}"
fi
DUMP=$(command -v mariadb-dump || command -v mysqldump) || { echo "no dump client in container" >&2; exit 127; }
ROOTPW="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"
if [ -n "$ROOTPW" ]; then
  MYSQL_PWD="$ROOTPW" exec "$DUMP" -uroot --all-databases --single-transaction --quick --routines --events --triggers
fi
U="${MARIADB_USER:-${MYSQL_USER:-}}"
P="${MARIADB_PASSWORD:-${MYSQL_PASSWORD:-}}"
D="${MARIADB_DATABASE:-${MYSQL_DATABASE:-}}"
if [ -z "$U" ] || [ -z "$D" ]; then echo "no usable credentials in container env" >&2; exit 3; fi
MYSQL_PWD="$P" exec "$DUMP" -u"$U" --no-tablespaces --single-transaction --quick --routines --triggers --databases "$D"
'

dump_db() { # <container>
  local c="$1" final tmp size
  final="$WORK/databases/$c.sql.gz"
  tmp="$final.partial"
  rm -f -- "$tmp"
  if ! "$DOCKER_BIN" exec "$c" sh -c "$DUMP_SCRIPT" | gzip -c >"$tmp"; then
    rm -f -- "$tmp"
    failures+=("db:$c")
    err "dump of $c failed (previous dump, if any, kept)"
    return 1
  fi
  size=$(wc -c <"$tmp" 2>/dev/null || echo 0)
  size="${size//[[:space:]]/}"
  # An empty dump gzips to ~20 bytes: that is a failure, not a backup.
  if [ "${size:-0}" -lt 100 ]; then
    rm -f -- "$tmp"
    failures+=("db:$c")
    err "dump of $c was empty (previous dump, if any, kept)"
    return 1
  fi
  mv -f -- "$tmp" "$final" || { failures+=("db:$c"); err "could not move dump of $c into place"; return 1; }
  echo "db $c ok $size" >>"$manifest"
  log "database $c dumped ($size bytes)"
}

declare -A seen_dbs=()
if containers=$("$DOCKER_BIN" ps --format '{{.Names}}' 2>/dev/null); then
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    case "$c" in "$DB_CONTAINER_PREFIX"*) ;; *) continue ;; esac
    seen_dbs["$c"]=1
    dump_db "$c" || true
  done <<<"$containers"

  # Dumps of containers that no longer run: keep for 7 days (a container may
  # be mid-replacement), then drop them.
  for f in "$WORK/databases"/*.sql.gz; do
    [ -f "$f" ] || continue
    c=$(basename "$f" .sql.gz)
    if [ -z "${seen_dbs[$c]:-}" ] && [ -n "$(find "$f" -mtime +7 2>/dev/null)" ]; then
      rm -f -- "$f" && log "removed old dump of gone container $c"
    fi
  done
else
  err "docker ps failed; no databases dumped"
  failures+=("db:docker-unavailable")
fi

# ── Result ───────────────────────────────────────────────────────────────────
echo "run_finished_utc=$(date -u '+%FT%TZ')" >>"$manifest"
if [ "${#failures[@]}" -gt 0 ]; then
  echo "failed=${failures[*]}" >>"$manifest"
fi
mv -f -- "$manifest" "$WORK/MANIFEST.txt" 2>/dev/null || true

if [ "${#failures[@]}" -gt 0 ]; then
  err "finished with ${#failures[@]} failure(s): ${failures[*]}"
  exit 1
fi
log "finished: ${#seen_sites[@]} site(s), ${#seen_dbs[@]} database(s)"
exit 0
