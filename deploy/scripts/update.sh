#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════════
# update.sh — Pull latest code + rebuild + restart (with auto-backup)
# ════════════════════════════════════════════════════════════════════════════
#
#   Usage:
#     apsamo update              # update from current branch
#     apsamo update --branch X   # switch to branch X first
#     apsamo update --tag v1.2   # checkout specific tag
#     apsamo update --no-backup  # skip pre-update backup (faster, risky)
#
#   Billing safety: the worker (which runs the billing sweep) is stopped for
#   the update, and scripts/billing-preview.ts runs against the new code
#   before it starts again. If the sweep would suspend anyone or take a
#   cancelled plan's websites offline, the worker is HELD (left stopped) so
#   the list can be checked first; start it with: systemctl start apsamo-worker
#
#   The script will:
#     1. Create a pre-update backup (DB + .env + storage)
#     2. git pull (or checkout to specified branch/tag)
#     3. bun install (in case deps changed)
#     4. bun run db:push (in case schema changed)
#     5. bun run seed (re-seed plans/servers/templates if missing)
#     6. Download the build made on GitHub for this commit (BUILD_ON_SERVER=1 builds here)
#     7. Restart services in order: realtime → worker → panel
#
#   The panel will be down for ~30 seconds during restart. For zero-downtime
#   updates, run two panel instances behind Caddy (not yet supported by this
#   script — use blue-green deploy manually if needed).
# ════════════════════════════════════════════════════════════════════════════
set -euo pipefail

INSTALL_DIR="${APSAMO_DIR:-/opt/apsamo}"
BRANCH=""
TAG=""
BACKUP=1

# Parse args
while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch)     BRANCH="$2"; shift 2 ;;
    --tag)        TAG="$2"; shift 2 ;;
    --no-backup)  BACKUP=0; shift ;;
    *)            echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

# ── Colors ────────────────────────────────────────────────────────────────
RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'
BLUE=$'\033[0;34m'; BOLD=$'\033[1m'; NC=$'\033[0m'
ok()   { echo "${GREEN}✓${NC} $*"; }
warn() { echo "${YELLOW}!${NC} $*"; }
err()  { echo "${RED}✗${NC} $*" >&2; }
step() { echo ""; echo "${BLUE}${BOLD}── $* ──${NC}"; }

cd "$INSTALL_DIR"

# ── Wait for running site imports ─────────────────────────────────────────
# Imports run inside the panel process; restarting it cuts them off (they are
# restarted automatically afterwards, but a 400 MB transfer starts over).
# Wait for them to finish first, up to IMPORT_WAIT_MINUTES (default 45);
# IMPORT_WAIT_MINUTES=0 skips the wait.
IMPORT_WAIT_MINUTES="${IMPORT_WAIT_MINUTES:-45}"
DB_FILE="$INSTALL_DIR/db/custom.db"
if [[ "$IMPORT_WAIT_MINUTES" -gt 0 ]] && command -v sqlite3 >/dev/null && [[ -f "$DB_FILE" ]]; then
  running() { sqlite3 "file:$DB_FILE?mode=ro" "select count(*) from SiteMigration where status in ('pending','detecting','running','verifying');" 2>/dev/null || echo 0; }
  n=$(running)
  if [[ "$n" -gt 0 ]]; then
    step "Waiting for $n running site import(s) to finish"
    for ((i = 0; i < IMPORT_WAIT_MINUTES * 4; i++)); do
      sleep 15
      n=$(running)
      [[ "$n" -eq 0 ]] && break
    done
    if [[ "$n" -gt 0 ]]; then
      warn "$n import(s) still running after ${IMPORT_WAIT_MINUTES} min — continuing; they restart automatically after the update."
    else
      ok "Imports finished"
    fi
  fi
fi

# ── Pause background jobs ─────────────────────────────────────────────────
# The worker drives the billing sweep. Keep it stopped until the new code
# has been checked (see "Billing preview" below), so new billing rules never
# act on customers before anyone has seen what they will do.
step "Pausing background worker"
systemctl stop apsamo-worker 2>/dev/null || true
ok "Worker paused"

# If any step below fails (e.g. the build is killed for lack of memory), the
# old build keeps serving, so the worker must run again too: imports, the
# 5-minute sweeps and billing would otherwise stay stopped until someone
# notices.
restart_worker_on_failure() {
  systemctl start apsamo-worker 2>/dev/null || true
  echo "Update failed — the previous build keeps running and the worker was started again." >&2
}
trap restart_worker_on_failure ERR

# ── Pre-update backup ─────────────────────────────────────────────────────
if [[ "$BACKUP" == "1" ]]; then
  step "Creating pre-update backup"
  bash "$INSTALL_DIR/deploy/scripts/backup.sh" --output "$INSTALL_DIR/backups/pre-update-$(date +%Y%m%d-%H%M%S).tar.gz"
fi

# ── Pull latest code ──────────────────────────────────────────────────────
step "Updating code"

if [[ -n "$TAG" ]]; then
  ok "Checking out tag: $TAG"
  git fetch --tags
  git checkout "$TAG"
elif [[ -n "$BRANCH" ]]; then
  ok "Switching to branch: $BRANCH"
  git fetch origin
  git checkout "$BRANCH"
  git pull origin "$BRANCH"
else
  ok "Pulling latest from current branch"
  git pull
fi

CURRENT=$(git rev-parse --short HEAD)
ok "Now at commit: $CURRENT"

# ── Install dependencies ──────────────────────────────────────────────────
step "Installing dependencies"
bun install --production
ok "Dependencies installed"

# ── Push schema (in case of changes) ──────────────────────────────────────
step "Pushing database schema"
bun run db:push
ok "Schema up to date"

# ── Re-seed (idempotent — only adds missing rows) ─────────────────────────
step "Re-seeding database"
bun run scripts/run-seed.ts 2>/dev/null || warn "seed script (run-seed) failed — continuing"
bun run scripts/seed-templates-and-payment.ts 2>/dev/null || warn "seed script (templates) failed — continuing"
ok "Seed complete"

# ── Build ─────────────────────────────────────────────────────────────────
# The build is made on GitHub (.github/workflows/release-build.yml) and
# downloaded here: building on this server next to the mail system runs out
# of memory, and a killed build used to leave the panel without its files.
# The running build is only replaced once the new one is complete and
# verified. BUILD_ON_SERVER=1 builds here instead (manual override).
SA="$INSTALL_DIR/.next/standalone"
if [[ "${BUILD_ON_SERVER:-0}" == "1" ]]; then
  step "Building production bundle (on this server)"
  NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}" bun run build
  ok "Build complete"
else
  step "Installing the production build for $CURRENT"
  FULL_SHA="$(git rev-parse HEAD)"
  REPO_PATH="$(git remote get-url origin | sed -E 's#^(https://|git@)github\.com[:/]##; s#\.git$##')"
  BASE_URL="https://github.com/$REPO_PATH/releases/download/build-$FULL_SHA"
  WORK="$(mktemp -d /tmp/apsamo-build.XXXXXX)"
  WAIT_MIN="${PREBUILT_WAIT_MINUTES:-25}"
  deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
  until curl -fsSL --retry 3 -o "$WORK/panel-build.tgz.sha256" "$BASE_URL/panel-build.tgz.sha256" 2>/dev/null; do
    if (( $(date +%s) >= deadline )); then
      err "No build published for $FULL_SHA after $WAIT_MIN minutes (GitHub Actions → Release build)."
      rm -rf "$WORK"
      false
    fi
    echo "  waiting for GitHub to finish building $CURRENT…"
    sleep 30
  done
  curl -fsSL --retry 3 -o "$WORK/panel-build.tgz" "$BASE_URL/panel-build.tgz"
  ( cd "$WORK" && sha256sum -c panel-build.tgz.sha256 >/dev/null ) || { err "Checksum mismatch for the downloaded build."; rm -rf "$WORK"; false; }
  mkdir -p "$WORK/x"
  tar -xzf "$WORK/panel-build.tgz" -C "$WORK/x"
  [[ -f "$WORK/x/standalone/server.js" ]] || { err "The downloaded build has no server.js."; rm -rf "$WORK"; false; }
  [[ "$(cat "$WORK/x/standalone/BUILD_COMMIT" 2>/dev/null)" == "$FULL_SHA" ]] || { err "The downloaded build is for another commit."; rm -rf "$WORK"; false; }
  # Swap in place (same filesystem): the old build stays as standalone.prev
  # for a rollback.
  mkdir -p "$INSTALL_DIR/.next"
  rm -rf "$SA.next"
  mv "$WORK/x/standalone" "$SA.next"
  rm -rf "$WORK"
  rm -rf "$SA.prev"
  [[ -d "$SA" ]] && mv "$SA" "$SA.prev"
  mv "$SA.next" "$SA"
  ok "Build installed (previous build kept as .next/standalone.prev)"
fi
# From here on the normal path starts (or deliberately holds) the worker.
trap - ERR

# ── Restart services ──────────────────────────────────────────────────────
step "Restarting services"

ok "Restarting realtime..."
systemctl restart apsamo-realtime
sleep 2

# ── Billing preview (read only) ───────────────────────────────────────────
HOLD_WORKER=0
if [[ -f scripts/billing-preview.ts ]]; then
  step "Billing preview — what the next sweep would do"
  PREVIEW_JSON="$(mktemp)"
  # --out writes the JSON to the file directly, so log lines printed by the
  # app while it starts or stops can never corrupt it (that used to hold the
  # worker after every update).
  if bun run scripts/billing-preview.ts --json --out "$PREVIEW_JSON" >/dev/null 2>&1; then
    bun run scripts/billing-preview.ts || true
    # Hold only for actions that take websites offline.
    IMPACT=$(bun -e "const r=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).rows||[];console.log(r.filter(x=>x.action==='suspend'||x.action==='end_cancelled').length)" "$PREVIEW_JSON" 2>/dev/null || echo "?")
    if [[ "$IMPACT" != "0" ]]; then
      HOLD_WORKER=1
      warn "The billing sweep would take websites offline for $IMPACT subscription(s) (listed above)."
    fi
  else
    HOLD_WORKER=1
    warn "Billing preview could not run — holding the worker to be safe."
  fi
  rm -f "$PREVIEW_JSON"
fi

if [[ "$HOLD_WORKER" == "1" ]]; then
  warn "Worker HELD (stopped): no renewals, suspensions, monitors or deploy sweeps until you start it."
else
  ok "Starting worker..."
  systemctl start apsamo-worker
  sleep 2
fi

ok "Restarting panel..."
systemctl restart apsamo-panel
sleep 5

# ── Verify ────────────────────────────────────────────────────────────────
step "Verifying"

SERVICES="apsamo-panel apsamo-realtime"
[[ "$HOLD_WORKER" == "1" ]] || SERVICES="$SERVICES apsamo-worker"
for svc in $SERVICES; do
  status=$(systemctl is-active "$svc")
  if [[ "$status" == "active" ]]; then
    ok "$svc: active"
  else
    err "$svc: $status (check: journalctl -u $svc -n 50)"
  fi
done

# HTTP check: the page and one of its static files must load. If the new
# build does not come up within a minute, put the previous one back.
panel_ok() {
  local code asset
  code=$(curl -s -o /tmp/apsamo-home.html -w "%{http_code}" --max-time 10 http://localhost:3000/ 2>/dev/null || echo "000")
  [[ "$code" == "200" ]] || return 1
  asset=$(grep -oE '/_next/static/[^"]+\.(css|js)' /tmp/apsamo-home.html | head -1)
  [[ -z "$asset" ]] && return 0
  [[ "$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 "http://localhost:3000$asset" 2>/dev/null)" == "200" ]]
}
HTTP_OK=0
for _ in $(seq 1 12); do
  if panel_ok; then HTTP_OK=1; break; fi
  sleep 5
done
if [[ "$HTTP_OK" == "1" ]]; then
  ok "Panel HTTP check: page and static files load"
elif [[ -d "$SA.prev" ]]; then
  err "The new build did not come up — rolling back to the previous build."
  rm -rf "$SA.failed"; mv "$SA" "$SA.failed"; mv "$SA.prev" "$SA"
  systemctl restart apsamo-panel
  sleep 8
  if panel_ok; then warn "Rolled back: the previous build is serving again (failed build kept in .next/standalone.failed)."; else err "Rollback did not come up either — check: journalctl -u apsamo-panel -n 50; tail -50 $INSTALL_DIR/logs/panel.log"; fi
  exit 1
else
  err "Panel HTTP check failed (check: tail -50 $INSTALL_DIR/logs/panel.log)"
fi
rm -f /tmp/apsamo-home.html

echo ""
echo "${BOLD}══════════════════════════════════════════════${NC}"
ok "Update complete!"
echo "  Commit:   $CURRENT"
echo "  Backup:   $INSTALL_DIR/backups/pre-update-*.tar.gz"
echo "  Rollback: apsamo restore <pre-update-backup>"
if [[ "$HOLD_WORKER" == "1" ]]; then
  echo ""
  warn "Background worker is HELD. Review the billing preview above; mark any"
  warn "invoice that was actually paid as paid in Admin -> Invoices, re-check with:"
  echo "      cd $INSTALL_DIR && bun run scripts/billing-preview.ts"
  warn "then start it:  systemctl start apsamo-worker"
fi
echo ""
