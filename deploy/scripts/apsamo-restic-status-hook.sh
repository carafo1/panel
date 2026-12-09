#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Report the result of the nightly restic off-site backup to the panel.
#
# Admin → Backups reads BACKUP_DIR/.offsite-restic-status.json (see
# src/lib/offsite-status.ts). The restic job (/usr/local/sbin/apsamo-restic-daily,
# 04:15) never wrote it, so the page said off-site replication "never reported
# a result" although restic ran fine every night. This hook writes that file.
# It needs no network, no API key and no panel login: it is a local file the
# panel reads.
#
# Install (as root, on the server):
#
#   install -m 0755 /opt/apsamo/deploy/scripts/apsamo-restic-status-hook.sh \
#       /usr/local/sbin/apsamo-restic-status-hook
#
# then add ONE line near the top of /usr/local/sbin/apsamo-restic-daily, after
# `set -e…` and before the backup starts:
#
#   trap 'rc=$?; /usr/local/sbin/apsamo-restic-status-hook "$rc" || true' EXIT
#
# The trap reports success (exit 0) and every failure (non-zero exit) without
# changing the job's own exit code. Test it by hand:
#
#   /usr/local/sbin/apsamo-restic-status-hook 0     # writes state "ok"
#   cat /opt/apsamo/backups/.offsite-restic-status.json
#
# Even without the hook the panel falls back to the log's last
# "===== RESTIC BACKUP SUCCESS: <iso> =====" line when it can read
# /var/log/apsamo-backup/restic-daily.log (OFFSITE_RESTIC_LOG overrides it).
#
# Usage: apsamo-restic-status-hook <exit-code> [detail]
# Env:   BACKUP_DIR (default /opt/apsamo/backups)
#        OFFSITE_LABEL (default "Bunny storage (restic)")
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

rc="${1:-}"
extra="${2:-}"
BACKUP_DIR="${BACKUP_DIR:-/opt/apsamo/backups}"
LABEL="${OFFSITE_LABEL:-Bunny storage (restic)}"
OUT="$BACKUP_DIR/.offsite-restic-status.json"

if ! [[ "$rc" =~ ^[0-9]+$ ]]; then
  echo "usage: $0 <exit-code> [detail]" >&2
  exit 2
fi
if [ ! -d "$BACKUP_DIR" ]; then
  echo "apsamo-restic-status-hook: $BACKUP_DIR does not exist" >&2
  exit 1
fi

# JSON-escape a string: backslash, double quote, control characters dropped.
json_escape() {
  printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [ "$rc" -eq 0 ]; then
  state="ok"
  detail="restic backup to $LABEL completed."
else
  state="failed"
  detail="restic backup to $LABEL FAILED (exit code $rc). See /var/log/apsamo-backup/restic-daily.log."
fi
if [ -n "$extra" ]; then detail="$detail $extra"; fi

# Atomic replace: the panel never reads a half-written file.
tmp="$(mktemp "$BACKUP_DIR/.offsite-restic-status.XXXXXX")" || exit 1
printf '{"state":"%s","detail":"%s","at":"%s","provider":"restic","exitCode":%s}\n' \
  "$state" "$(json_escape "$detail")" "$at" "$rc" > "$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" "$OUT"
