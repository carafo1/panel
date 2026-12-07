#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════════
# install.sh — Apsamo Mail inbox (SnappyMail) next to Mailcow
# ════════════════════════════════════════════════════════════════════════════
#
#   sudo bash deploy/webmail/install.sh                 # install / update the container only (R0)
#   sudo bash deploy/webmail/install.sh --with-caddy    # ... and publish https://<inbox host>/ (R2)
#   sudo bash deploy/webmail/install.sh status          # what is running, health, routes, firewall
#   sudo bash deploy/webmail/install.sh rollback        # unpublish the inbox (back to SOGo), keep container + data
#   sudo bash deploy/webmail/install.sh rollback --stop # ... and stop the container
#   sudo bash deploy/webmail/install.sh restore <file>  # put back a backup made by this script
#
# Options:  --with-caddy         write the two Caddy route files, import them
#                                (validated, reloaded, checked; restored on any failure)
#           --snat-to <ipv4>     source-NAT the container's connections to Mailcow to
#                                this host address (outside Mailcow's mynetworks; H3)
#           --no-snat            remove a previously set --snat-to
#           --no-egress-firewall do not install the container egress allow-list
#           --read-only          run with a read-only root file system (opt-in, L5)
#           --no-read-only       back to the normal container
#           --no-fail2ban        skip the fail2ban jail for failed webmail sign-ins
#           --no-panel-env       do not write WEBMAIL_SSO_* into the panel's .env
#           --force              continue with < 250 MB free memory, or when gid 82
#                                has members on the host
#
# Environment overrides (all optional; saved in <WEBMAIL_DIR>/.env):
#   MAIL_HOST       default: MAIL_SERVER_HOSTNAME from the panel .env, else mail.apsamo.com
#   INBOX_HOST      default: inbox.<MAIL_HOST without its first label>
#   PANEL_ORIGIN    default: origin of APP_URL / NEXT_PUBLIC_APP_URL / NEXTAUTH_URL (panel .env)
#   MAILCOW_URL     default: https://<MAIL_HOST> (Mailcow session check, through Caddy)
#   WEBMAIL_PORT    default: 8095 (loopback port Caddy proxies to)
#   WEBMAIL_SUBNET  default: 172.31.253.0/29
#   WEBMAIL_DIR     default: /opt/apsamo-webmail (must be a directory under /opt/)
#   PANEL_ENV       default: /opt/apsamo/.env
#   BACKUP_DIR      default: /var/backups/apsamo-webmail
#   RELAY_PROBE_RCPT default: relay-probe@example.com (external address for the relay check)
#
# Safe to re-run: every step checks before it changes anything, and each run
# first backs up the current webmail folder, bridge config and Caddy files.
# No secret is stored in the repository or printed: the SSO secret is
# generated here, kept in /etc/apsamo-webmail/sso.json (root:82, 0640) and
# copied into the panel's .env (0600).
# ════════════════════════════════════════════════════════════════════════════
set -Eeuo pipefail
umask 027

GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; RED=$'\033[0;31m'; BOLD=$'\033[1m'; NC=$'\033[0m'
ok()   { echo "  ${GREEN}✓${NC} $*"; }
warn() { echo "  ${YELLOW}!${NC} $*"; }
err()  { echo "  ${RED}✗${NC} $*" >&2; }
die()  { err "$*"; exit 1; }
step() { echo; echo "${BOLD}── $* ──${NC}"; }

# Temporary files are created next to their target (same file system, so the
# final mv is atomic) and removed on any exit.
TMP_FILES=()
cleanup() { local f; for f in "${TMP_FILES[@]}"; do [[ -n "$f" ]] && rm -f -- "$f"; done; }
trap cleanup EXIT
trap 'err "Stopped at line $LINENO (exit $?). Nothing after that step ran."' ERR
# mktemp_near <file>: sets REPLY to a new temporary file in the same directory.
mktemp_near() {
  local dir; dir="$(dirname -- "$1")"
  REPLY="$(mktemp "$dir/.$(basename -- "$1").XXXXXX")"
  TMP_FILES+=("$REPLY")
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOGIN_SRC="$(cd "$SCRIPT_DIR/../mail-login" 2>/dev/null && pwd || true)"

# ── Paths (L4: validated before anything uses them) ───────────────────────
# A path for rm -rf / tar -C / must be absolute, plain, below the expected
# parent and never the parent itself.
check_dir_var() {
  local name=$1 val=$2 parent=$3
  [[ -n "$val" ]] || die "$name is empty."
  [[ "$val" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "$name='$val' must be an absolute path of letters, digits, '.', '_', '-' and '/'."
  [[ "/$val/" != *"/../"* && "/$val/" != *"/./"* && "$val" != *"//"* && "$val" != */ ]] || die "$name='$val' must not contain '.', '..', '//' or a trailing '/'."
  [[ "$val" == "$parent"/?* ]] || die "$name='$val' must be below $parent/ (and not $parent itself)."
}
INSTALL_DIR="${WEBMAIL_DIR-/opt/apsamo-webmail}"
check_dir_var WEBMAIL_DIR "$INSTALL_DIR" /opt
BACKUP_DIR="${BACKUP_DIR-/var/backups/apsamo-webmail}"
check_dir_var BACKUP_DIR "$BACKUP_DIR" /var/backups
PANEL_ENV="${PANEL_ENV:-/opt/apsamo/.env}"
[[ "$PANEL_ENV" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "PANEL_ENV must be an absolute path."
CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
CADDY_SNIPPET="/etc/caddy/apsamo-webmail.caddy"        # imported inside the mail host's site block
CADDY_INBOX_SITE="/etc/caddy/apsamo-inbox-site.caddy"  # imported at the top level (own site block)
SSO_DIR="/etc/apsamo-webmail"
SSO_CONF="$SSO_DIR/sso.json"
FW_UNIT="/etc/systemd/system/apsamo-webmail-firewall.service"
CRON_FILE="/etc/cron.d/apsamo-webmail"
CONTAINER="apsamo-webmail"
WWW_UID=82   # www-data in the Alpine-based image
WWW_GID=82
DATA_PRIVATE="$INSTALL_DIR/data/_data_/_default_"
TS="$(date +%Y%m%d-%H%M%S)"
F2B_TEST_IP="203.0.113.77"   # TEST-NET-3: never a real client

# ── Arguments ──────────────────────────────────────────────────────────────
CMD="install"; WITH_CADDY=0; WITH_F2B=1; WITH_PANEL_ENV=1; FORCE=0; STOP=0; RESTORE_FILE=""
ARG_EGRESS=""; ARG_SNAT=""; ARG_RO=""
while (($#)); do
  case "$1" in
    install|status|rollback) CMD="$1" ;;
    restore) CMD="restore"; RESTORE_FILE="${2:-}"; shift || true ;;
    --with-caddy) WITH_CADDY=1 ;;
    --snat-to) ARG_SNAT="${2:-}"; [[ -n "$ARG_SNAT" ]] || die "--snat-to needs an IPv4 address"; shift ;;
    --no-snat) ARG_SNAT="none" ;;
    --no-egress-firewall) ARG_EGRESS=0 ;;
    --read-only) ARG_RO=1 ;;
    --no-read-only) ARG_RO=0 ;;
    --no-fail2ban) WITH_F2B=0 ;;
    --no-panel-env) WITH_PANEL_ENV=0 ;;
    --force) FORCE=1 ;;
    --stop) STOP=1 ;;
    -h|--help) sed -n '2,41p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "Unknown argument: $1 (see --help)" ;;
  esac
  shift
done

[[ $EUID -eq 0 ]] || die "Run as root (sudo)."

# ── Small helpers ──────────────────────────────────────────────────────────
# Value of KEY from a dotenv file (quotes stripped), or empty.
env_read() {
  local file=$1 key=$2
  [[ -f "$file" ]] || return 0
  grep -E "^${key}=" "$file" 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

# Set KEY="VALUE" in a dotenv file without printing VALUE. Atomic (temporary
# file in the same directory, then mv); owner and mode are kept.
env_write() {
  local file=$1 key=$2 val=$3 tmp
  mktemp_near "$file"; tmp=$REPLY
  if grep -qE "^${key}=" "$file"; then
    KEY="$key" VAL="$val" awk 'BEGIN{k=ENVIRON["KEY"]; v=ENVIRON["VAL"]}
      index($0, k "=") == 1 { print k "=\"" v "\""; next } { print }' "$file" > "$tmp"
  else
    cat "$file" > "$tmp"
    printf '%s="%s"\n' "$key" "$val" >> "$tmp"
  fi
  chown --reference="$file" "$tmp"; chmod --reference="$file" "$tmp"
  mv -f "$tmp" "$file"
}

# Set one key in one [section] of SnappyMail's application.ini. Adds the key,
# or the section, when missing. Atomic; owner and mode are kept.
ini_set() {
  local file=$1 section=$2 key=$3 val=$4 tmp
  mktemp_near "$file"; tmp=$REPLY
  SEC="[$section]" KEY="$key" VAL="$val" awk '
    BEGIN { s = ENVIRON["SEC"]; k = ENVIRON["KEY"]; v = ENVIRON["VAL"] }
    function put() { if (!done) { print k " = " v; done = 1 } }
    function flush() { while (nb > 0) { print ""; nb-- } }
    /^[ \t]*$/ { nb++; next }   # hold blank lines so a new key lands before them
    /^\[[^]]*\][ \t]*$/ { if (insec) put(); flush(); insec = ($0 == s); if (insec) seen = 1; print; next }
    insec && index($0, k) == 1 && substr($0, length(k) + 1) ~ /^[ \t]*=/ { flush(); put(); next }
    { flush(); print }
    END { if (insec) put(); flush(); if (!seen) { print ""; print s; print k " = " v } }
  ' "$file" > "$tmp"
  chown --reference="$file" "$tmp"; chmod --reference="$file" "$tmp"
  mv -f "$tmp" "$file"
}

http_code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$@" 2>/dev/null || echo 000; }

# ip_in_cidr <ipv4> <cidr>: true when the address is inside the IPv4 network.
ip_to_int() { local IFS=.; read -r a b c d <<<"$1"; echo $(( (a << 24) + (b << 16) + (c << 8) + d )); }
ip_in_cidr() {
  local ip=$1 net=${2%/*} bits=${2#*/}
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && "$net" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && "$2" == */* ]] || return 1
  local mask=$(( bits == 0 ? 0 : (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF ))
  (( ($(ip_to_int "$ip") & mask) == ($(ip_to_int "$net") & mask) ))
}

HOST_RE='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
origin_of() { sed -nE 's#^(https://[A-Za-z0-9.-]+(:[0-9]+)?)(/.*)?$#\1#p' <<<"$1" | tr '[:upper:]' '[:lower:]'; }

# ── Settings ───────────────────────────────────────────────────────────────
ENVF="$INSTALL_DIR/.env"
MAIL_HOST="${MAIL_HOST:-$(env_read "$ENVF" MAIL_HOST)}"
MAIL_HOST="${MAIL_HOST:-$(env_read "$PANEL_ENV" MAIL_SERVER_HOSTNAME)}"
MAIL_HOST="${MAIL_HOST:-mail.apsamo.com}"
INBOX_HOST="${INBOX_HOST:-$(env_read "$ENVF" INBOX_HOST)}"
INBOX_HOST="${INBOX_HOST:-inbox.${MAIL_HOST#*.}}"
WEBMAIL_PORT="${WEBMAIL_PORT:-$(env_read "$ENVF" WEBMAIL_PORT)}"
WEBMAIL_PORT="${WEBMAIL_PORT:-8095}"
WEBMAIL_SUBNET="${WEBMAIL_SUBNET:-$(env_read "$ENVF" WEBMAIL_SUBNET)}"
WEBMAIL_SUBNET="${WEBMAIL_SUBNET:-172.31.253.0/29}"
MAILCOW_URL="${MAILCOW_URL:-$(env_read "$ENVF" MAILCOW_URL)}"
MAILCOW_URL="${MAILCOW_URL:-https://$MAIL_HOST}"
PANEL_ORIGIN="${PANEL_ORIGIN:-$(env_read "$ENVF" PANEL_ORIGIN)}"
if [[ -z "$PANEL_ORIGIN" ]]; then
  for k in APP_URL NEXT_PUBLIC_APP_URL NEXTAUTH_URL; do
    PANEL_ORIGIN="$(origin_of "$(env_read "$PANEL_ENV" "$k")")"
    [[ -n "$PANEL_ORIGIN" ]] && break
  done
fi
EGRESS_FIREWALL="${ARG_EGRESS:-${EGRESS_FIREWALL:-$(env_read "$ENVF" EGRESS_FIREWALL)}}"
EGRESS_FIREWALL="${EGRESS_FIREWALL:-1}"
EGRESS_TCP_PORTS="${EGRESS_TCP_PORTS:-$(env_read "$ENVF" EGRESS_TCP_PORTS)}"
EGRESS_TCP_PORTS="${EGRESS_TCP_PORTS:-993 465 4190 443}"
SNAT_TO="${SNAT_TO-$(env_read "$ENVF" SNAT_TO)}"
[[ "$ARG_SNAT" == none ]] && SNAT_TO="" || SNAT_TO="${ARG_SNAT:-$SNAT_TO}"
READ_ONLY_ROOTFS="${ARG_RO:-${READ_ONLY_ROOTFS:-$(env_read "$ENVF" READ_ONLY_ROOTFS)}}"
READ_ONLY_ROOTFS="${READ_ONLY_ROOTFS:-0}"
RELAY_PROBE_RCPT="${RELAY_PROBE_RCPT:-relay-probe@example.com}"

[[ "$MAIL_HOST" =~ $HOST_RE ]] || die "MAIL_HOST '$MAIL_HOST' is not a valid lower-case host name."
[[ "$INBOX_HOST" =~ $HOST_RE ]] || die "INBOX_HOST '$INBOX_HOST' is not a valid lower-case host name."
[[ "$INBOX_HOST" != "$MAIL_HOST" ]] || die "INBOX_HOST must differ from MAIL_HOST (the inbox needs its own origin)."
[[ "$WEBMAIL_PORT" =~ ^[0-9]{4,5}$ ]] || die "WEBMAIL_PORT must be a number."
[[ "$WEBMAIL_SUBNET" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]] || die "WEBMAIL_SUBNET must look like 172.31.253.0/29."
[[ "$MAILCOW_URL" =~ ^https://[a-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "MAILCOW_URL must be https://host[:port] with no path."
[[ -z "$PANEL_ORIGIN" || "$PANEL_ORIGIN" =~ ^https://[a-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "PANEL_ORIGIN must be https://host[:port]."
[[ "$EGRESS_FIREWALL" =~ ^[01]$ ]] || die "EGRESS_FIREWALL must be 0 or 1."
[[ "$READ_ONLY_ROOTFS" =~ ^[01]$ ]] || die "READ_ONLY_ROOTFS must be 0 or 1."
[[ -z "$SNAT_TO" || "$SNAT_TO" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "--snat-to needs an IPv4 address."
for p in $EGRESS_TCP_PORTS; do [[ "$p" =~ ^[0-9]{1,5}$ ]] || die "EGRESS_TCP_PORTS: '$p' is not a port."; done
[[ "$RELAY_PROBE_RCPT" =~ ^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$ ]] || die "RELAY_PROBE_RCPT must be a plain address."

dc() {
  local files=(-f "$INSTALL_DIR/docker-compose.yml")
  [[ "$READ_ONLY_ROOTFS" == 1 ]] && files+=(-f "$INSTALL_DIR/docker-compose.readonly.yml")
  docker compose --project-directory "$INSTALL_DIR" "${files[@]}" "$@"
}

# ════════════════════════════════════════════════════════════════════════════
# Backups
# ════════════════════════════════════════════════════════════════════════════
LAST_BACKUP=""
backup_now() {
  install -d -m 700 "$BACKUP_DIR"
  local paths=() p id="${INSTALL_DIR#/}"
  for p in "$id" "${SSO_DIR#/}" "${CADDY_SNIPPET#/}" "${CADDY_INBOX_SITE#/}" "${FW_UNIT#/}" "${CRON_FILE#/}" \
           etc/fail2ban/jail.d/apsamo-webmail.local etc/fail2ban/filter.d/apsamo-webmail.conf; do
    [[ -e "/$p" ]] && paths+=("$p")
  done
  [[ -f "$CADDYFILE" ]] && cp -p "$CADDYFILE" "$BACKUP_DIR/Caddyfile.$TS"
  [[ -f "$PANEL_ENV" ]] && install -m 600 "$PANEL_ENV" "$BACKUP_DIR/panel.env.$TS"
  if ((${#paths[@]})); then
    LAST_BACKUP="$BACKUP_DIR/apsamo-webmail-$TS.tar.gz"
    # Data is small (settings, contacts); a consistent copy needs no stop.
    # Not backed up (L2): SnappyMail's cache (rebuilt on demand; it also
    # holds unredeemed, encrypted SSO entries) and the bridge's limiter and
    # nonce state.
    tar --exclude="$id/data/_data_/_default_/cache" --exclude="$id/data/apsamo-sso" \
      -czf "$LAST_BACKUP" -C / "${paths[@]}"
    chmod 600 "$LAST_BACKUP"
    ok "Backup: $LAST_BACKUP"
  else
    ok "Nothing installed yet; Caddyfile copy saved as $BACKUP_DIR/Caddyfile.$TS"
  fi
  # Keep the newest 10 of each kind.
  local kind
  for kind in 'apsamo-webmail-*.tar.gz' 'Caddyfile.*' 'panel.env.*' 'apsamo-webmail.caddy.*' 'apsamo-inbox-site.caddy.*'; do
    # shellcheck disable=SC2086
    { ls -1t "$BACKUP_DIR"/$kind 2>/dev/null || true; } | tail -n +11 | xargs -r rm -f
  done
}

# ════════════════════════════════════════════════════════════════════════════
# Caddy
# ════════════════════════════════════════════════════════════════════════════
caddy_reload_checked() {
  caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 || return 1
  systemctl reload caddy || return 1
  sleep 2
}

caddy_disabled_snippets() {
  local f
  for f in "$CADDY_SNIPPET" "$CADDY_INBOX_SITE"; do
    printf '# Apsamo Mail inbox: disabled by deploy/webmail/install.sh (%s).\n# Re-enable with: install.sh --with-caddy\n' "$TS" > "$f"
    chmod 644 "$f"
  done
}

caddy_restore() {
  [[ -f "$BACKUP_DIR/Caddyfile.$TS" ]] && cp -p "$BACKUP_DIR/Caddyfile.$TS" "$CADDYFILE"
  if [[ -n "${SNIPPET_BEFORE:-}" && -f "$SNIPPET_BEFORE" && -n "${SITE_BEFORE:-}" && -f "$SITE_BEFORE" ]]; then
    cp -p "$SNIPPET_BEFORE" "$CADDY_SNIPPET"; cp -p "$SITE_BEFORE" "$CADDY_INBOX_SITE"
  else
    caddy_disabled_snippets
  fi
  caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy || true
  warn "Caddy configuration restored to its state before this run."
}

# Insert "import <snippet>" as the first line of the site block that serves
# MAIL_HOST, unless it is already there anywhere in the Caddyfile.
caddy_ensure_import() {
  grep -qF "import $CADDY_SNIPPET" "$CADDYFILE" && return 0
  local tmp; mktemp_near "$CADDYFILE"; tmp=$REPLY
  HOST="$MAIL_HOST" LINE="    import $CADDY_SNIPPET" awk '
    BEGIN { h = ENVIRON["HOST"]; l = ENVIRON["LINE"] }
    !done && /^[^ \t#].*\{[ \t]*$/ {
      hdr = $0; sub(/\{[ \t]*$/, "", hdr); n = split(hdr, a, /[ ,\t]+/)
      for (i = 1; i <= n; i++) if (a[i] == h || a[i] == "https://" h) { print; print l; done = 1; next }
    }
    { print }
    END { exit done ? 0 : 3 }
  ' "$CADDYFILE" > "$tmp" || return 3
  chmod --reference="$CADDYFILE" "$tmp"; mv -f "$tmp" "$CADDYFILE"
}

# The inbox host is its own site block, so its file is imported at the top
# level (outside every block). Appended once; proxy.ts / setup-email.sh emit
# the same line when they regenerate the Caddyfile.
caddy_ensure_site_import() {
  grep -qE "^[[:space:]]*import[[:space:]]+${CADDY_INBOX_SITE//./\\.}[[:space:]]*$" "$CADDYFILE" && return 0
  printf '\n# Apsamo Mail inbox on its own host (deploy/webmail/install.sh)\nimport %s\n' "$CADDY_INBOX_SITE" >> "$CADDYFILE"
}

caddy_render() {
  sed -e "s/__MAIL_HOST__/$MAIL_HOST/g" -e "s/__INBOX_HOST__/$INBOX_HOST/g" -e "s/__WEBMAIL_PORT__/$WEBMAIL_PORT/g" "$1" > "$2"
  chmod 644 "$2"
}

caddy_publish() {
  step "Caddy: publish https://$INBOX_HOST/ and the sign-in hand-off on https://$MAIL_HOST/"
  command -v caddy >/dev/null || die "caddy not found."
  [[ -f "$CADDYFILE" ]] || die "$CADDYFILE not found."
  SNIPPET_BEFORE=""; SITE_BEFORE=""
  if [[ -f "$CADDY_SNIPPET" ]]; then SNIPPET_BEFORE="$BACKUP_DIR/apsamo-webmail.caddy.$TS"; cp -p "$CADDY_SNIPPET" "$SNIPPET_BEFORE"; fi
  if [[ -f "$CADDY_INBOX_SITE" ]]; then SITE_BEFORE="$BACKUP_DIR/apsamo-inbox-site.caddy.$TS"; cp -p "$CADDY_INBOX_SITE" "$SITE_BEFORE"; fi

  caddy_render "$SCRIPT_DIR/caddy/apsamo-webmail.caddy.tpl" "$CADDY_SNIPPET"
  caddy_render "$SCRIPT_DIR/caddy/apsamo-inbox-site.caddy.tpl" "$CADDY_INBOX_SITE"

  if ! caddy_ensure_import; then
    caddy_restore
    die "No site block for $MAIL_HOST found in $CADDYFILE. Add 'import $CADDY_SNIPPET' to it by hand (README) and re-run."
  fi
  caddy_ensure_site_import
  if ! caddy_reload_checked; then
    caddy validate --config "$CADDYFILE" --adapter caddyfile 2>&1 | tail -5 >&2 || true
    caddy_restore
    die "Caddy rejected the new configuration; nothing was changed."
  fi

  # Live checks through Caddy (local resolve, real certificates).
  local r=(--resolve "$MAIL_HOST:443:127.0.0.1" --resolve "$INBOX_HOST:443:127.0.0.1") failed=0 c i body hdr
  # The inbox certificate is obtained on first use; give ACME up to 90 s.
  for i in $(seq 1 30); do
    body="$(curl -fsS --max-time 10 "${r[@]}" "https://$INBOX_HOST/apsamo-sso.php?status" 2>/dev/null || true)"
    [[ "$body" == *'"ok":true'* ]] && break
    sleep 3
  done
  [[ "$body" == *'"ok":true'* ]] && ok "https://$INBOX_HOST/ answers with a valid certificate" \
    || { err "https://$INBOX_HOST/ is not answering (DNS, certificate or proxy). See: journalctl -u caddy"; failed=1; }
  c="$(http_code "${r[@]}" "https://$MAIL_HOST/")"
  [[ "$c" == 200 ]] && ok "Sign-in page still served at https://$MAIL_HOST/ ($c)" || { err "GET / returned $c"; failed=1; }
  c="$(http_code "${r[@]}" "https://$MAIL_HOST/SOGo/")"
  [[ "$c" =~ ^(200|301|302|303|401)$ ]] && ok "SOGo fallback still reachable at /SOGo/ ($c)" || { err "/SOGo/ returned $c"; failed=1; }
  c="$(http_code "${r[@]}" "https://$MAIL_HOST/api/v1/get/status/version")"
  [[ "$c" =~ ^(200|401|403)$ ]] && ok "Mailcow API still routed at /api/v1 ($c)" || { err "/api/v1 returned $c"; failed=1; }
  hdr="$(curl -sS -o /dev/null -D - --max-time 10 "${r[@]}" "https://$MAIL_HOST/mail/" 2>/dev/null | tr -d '\r')"
  [[ "$hdr" =~ HTTP/[0-9.]+\ 308 && "$hdr" == *"ocation: https://$INBOX_HOST/"* ]] && ok "/mail/ on $MAIL_HOST redirects (308) to https://$INBOX_HOST/" \
    || { err "/mail/ is not redirected to the inbox host"; failed=1; }
  body="$(curl -fsS --max-time 10 "${r[@]}" "https://$MAIL_HOST/apsamo-inbox-sso" 2>/dev/null || true)"
  [[ "$body" == *"\"inbox\":\"https://$INBOX_HOST/\""* ]] && ok "Sign-in page can find the inbox (GET /apsamo-inbox-sso)" || { err "GET /apsamo-inbox-sso: ${body:-no answer}"; failed=1; }
  c="$(http_code "${r[@]}" -X POST -H 'Content-Type: application/json' -d '{}' "https://$MAIL_HOST/apsamo-inbox-sso")"
  [[ "$c" == 403 ]] && ok "Sign-in mode without Origin / X-Apsamo-Signin refused ($c)" || { err "POST /apsamo-inbox-sso without headers returned $c (expected 403)"; failed=1; }
  c="$(http_code "${r[@]}" -X PUT "https://$MAIL_HOST/apsamo-inbox-sso")"
  [[ "$c" == 405 ]] && ok "Other methods refused on /apsamo-inbox-sso ($c)" || { err "PUT /apsamo-inbox-sso returned $c (expected 405)"; failed=1; }
  for path in '/?admin' '/?/admin/' '/?ADMIN&x' '/data/' '/include.php' '/snappymail/v/0.0.0/app/templates/Index.html' '/.env'; do
    c="$(http_code "${r[@]}" "https://$INBOX_HOST$path")"
    [[ "$c" == 404 ]] && ok "https://$INBOX_HOST$path refused ($c)" || { err "https://$INBOX_HOST$path returned $c (expected 404)"; failed=1; }
  done
  c="$(http_code "${r[@]}" -X POST "https://$INBOX_HOST/apsamo-sso.php?go")"
  [[ "$c" == 403 ]] && ok "?go without an allowed Origin refused ($c)" || { err "?go without Origin returned $c (expected 403)"; failed=1; }
  hdr="$(curl -sS -o /dev/null -D - --max-time 10 "${r[@]}" "https://$INBOX_HOST/" 2>/dev/null | tr -d '\r')"
  [[ "$hdr" == *"frame-ancestors 'none'"* ]] && ok "Inbox responses carry the Apsamo CSP" || { err "Inbox CSP header missing"; failed=1; }
  # M4 through Caddy: a client-supplied X-Real-IP must not reach auth.log.
  if ! f2b_probe_via_caddy; then failed=1; fi

  if ((failed)); then
    caddy_restore
    die "Post-reload checks failed; Caddy was put back. The container is still running on 127.0.0.1:$WEBMAIL_PORT."
  fi
  warn "If the panel regenerates the Caddyfile, it keeps these routes only once the"
  warn "proxy.ts change in deploy/webmail/patches/ is deployed (README, R3)."
}

# ════════════════════════════════════════════════════════════════════════════
# Health checks
# ════════════════════════════════════════════════════════════════════════════
health_local() {
  local body code loc
  body="$(curl -fsS --max-time 10 "http://127.0.0.1:$WEBMAIL_PORT/apsamo-sso.php?status" 2>/dev/null || true)"
  [[ "$body" == *'"ok":true'* ]] || { err "SSO bridge status failed: ${body:-no answer}"; return 1; }
  [[ "$body" == *'"configured":true'* ]] || { err "SSO bridge is not configured (sso.json unreadable?)"; return 1; }
  ok "SSO bridge answers on 127.0.0.1:$WEBMAIL_PORT"

  code="$(curl -sS -o /dev/null -D - --max-time 10 "http://127.0.0.1:$WEBMAIL_PORT/" 2>/dev/null | tr -d '\r')"
  loc="$(grep -i '^location:' <<<"$code" | head -1 | cut -d' ' -f2-)"
  [[ "$loc" == "https://$MAIL_HOST/?relogin=1" ]] || { err "Signed-out visit is not sent to the Apsamo sign-in page (Location: ${loc:-none})"; return 1; }
  ok "Signed-out visitors are sent to https://$MAIL_HOST/?relogin=1"

  # IMAP / SMTP / Sieve, and Mailcow's web UI for the 2FA gate, from inside
  # the container with full certificate and host-name verification.
  if ! docker exec -i -e MAIL_HOST="$MAIL_HOST" -e MAILCOW_URL="$MAILCOW_URL" "$CONTAINER" php <<'PHP'
<?php
$h = getenv('MAIL_HOST');
$ctx = stream_context_create(['ssl' => ['verify_peer' => true, 'verify_peer_name' => true, 'peer_name' => $h, 'SNI_enabled' => true]]);
$fail = 0;
foreach ([['IMAP', "ssl://$h:993", '/^\* OK/'], ['SMTP', "ssl://$h:465", '/^220[ -]/'], ['Sieve', "tcp://$h:4190", '/^"IMPLEMENTATION"|^"SIEVE"/']] as [$n, $u, $re]) {
    $s = @stream_socket_client($u, $eno, $estr, 8, STREAM_CLIENT_CONNECT, $ctx);
    if (!$s) { fwrite(STDERR, "  $n $u: $estr\n"); $fail = 1; continue; }
    stream_set_timeout($s, 8);
    $line = (string) fgets($s, 512);
    fclose($s);
    if (!preg_match($re, $line)) { fwrite(STDERR, "  $n $u: unexpected greeting\n"); $fail = 1; continue; }
    echo "  ok $n $u\n";
}
// Mailcow web UI (the bridge's session check): any HTTP answer from /user.
$u = rtrim(getenv('MAILCOW_URL'), '/') . '/user';
$c = stream_context_create(['http' => ['method' => 'GET', 'follow_location' => 0, 'ignore_errors' => true, 'timeout' => 8],
    'ssl' => ['verify_peer' => true, 'verify_peer_name' => true]]);
@file_get_contents($u, false, $c, 0, 1024);
$hd = function_exists('http_get_last_response_headers') ? (array) http_get_last_response_headers() : [];
if (!$hd || !preg_match('#^HTTP/\S+ [234][0-9][0-9]#', (string) $hd[0])) { fwrite(STDERR, "  Mailcow web $u: no HTTP answer\n"); $fail = 1; }
else { echo "  ok Mailcow web $u (" . trim(substr((string) $hd[0], 9, 3)) . ")\n"; }
exit($fail);
PHP
  then
    err "The webmail container cannot reach Mailcow (IMAP/SMTP/Sieve with a valid certificate, or its web UI)."
    err "Check: ports 993/465/4190 published on the host, sync-mail-cert.sh has run, Docker's host-gateway works,"
    err "and the host firewall lets $WEBMAIL_SUBNET reach $MAIL_HOST:443 (Caddy)."
    return 1
  fi
  ok "IMAP 993, SMTP 465, Sieve 4190 and Mailcow's web UI reachable with a verified certificate"
}

wait_healthy() {
  local i
  for i in $(seq 1 30); do
    curl -fsS --max-time 3 "http://127.0.0.1:$WEBMAIL_PORT/apsamo-sso.php?status" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

# H3: Postfix must not treat the webmail as a trusted network. From the
# container: unauthenticated EHLO / MAIL / RCPT to an external address on 465
# (and 25 / 587 if reachable). RCPT must be refused. Then the client address
# Postfix logged for this session must be outside mynetworks.
relay_probe() {
  local probe since out rc=0 pf ip mynet n hit=0
  probe="apsamo-relay-probe-$(openssl rand -hex 4).invalid"
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  out="$(docker exec -i -e MAIL_HOST="$MAIL_HOST" -e PROBE_HELO="$probe" -e PROBE_RCPT="$RELAY_PROBE_RCPT" "$CONTAINER" php <<'PHP'
<?php
$h = getenv('MAIL_HOST'); $helo = getenv('PROBE_HELO'); $rcpt = getenv('PROBE_RCPT');
$ctx = stream_context_create(['ssl' => ['verify_peer' => true, 'verify_peer_name' => true, 'peer_name' => $h, 'SNI_enabled' => true]]);
$accepted = 0;
function reply($s): string { $all = ''; while (($l = fgets($s, 1024)) !== false) { $all = $l; if (strlen($l) < 4 || $l[3] !== '-') break; } return rtrim($all); }
foreach ([['465', "ssl://$h:465"], ['587', "tcp://$h:587"], ['25', "tcp://$h:25"]] as [$port, $url]) {
    $s = @stream_socket_client($url, $eno, $estr, 6, STREAM_CLIENT_CONNECT, $ctx);
    if (!$s) { echo "$port unreachable\n"; continue; }
    stream_set_timeout($s, 15);
    if (substr(reply($s), 0, 3) !== '220') { echo "$port no-greeting\n"; fclose($s); continue; }
    fwrite($s, "EHLO $helo\r\n"); reply($s);
    fwrite($s, "MAIL FROM:<apsamo-relay-probe@$h>\r\n"); $m = reply($s);
    if (substr($m, 0, 1) !== '2') { fwrite($s, "MAIL FROM:<>\r\n"); $m = reply($s); }
    if (substr($m, 0, 1) !== '2') { echo "$port refused-at-mail " . substr($m, 0, 3) . "\n"; fwrite($s, "QUIT\r\n"); fclose($s); continue; }
    fwrite($s, "RCPT TO:<$rcpt>\r\n"); $r = reply($s);
    if (substr($r, 0, 1) === '2') { $accepted = 1; echo "$port RELAY-ACCEPTED " . substr($r, 0, 3) . "\n"; }
    else { echo "$port refused " . substr($r, 0, 3) . "\n"; }
    fwrite($s, "RSET\r\n"); reply($s); fwrite($s, "QUIT\r\n"); fclose($s);
}
exit($accepted ? 3 : 0);
PHP
)" || rc=$?
  sed 's/^/    /' <<<"$out"
  if ((rc == 3)); then
    err "Postfix ACCEPTED an unauthenticated recipient at an external domain from the webmail container (open relay)."
    relay_guidance; return 1
  elif ((rc != 0)); then
    err "Relay check could not run (exit $rc)."; return 1
  fi
  grep -qE '^(465|587|25) (refused|refused-at-mail) ' <<<"$out" || { err "Relay check reached no SMTP port; it must at least reach 465."; return 1; }
  ok "Unauthenticated RCPT to $RELAY_PROBE_RCPT refused on every reachable port"

  pf="$(docker ps --filter 'label=com.docker.compose.service=postfix-mailcow' --format '{{.Names}}' | head -1)"
  if [[ -z "$pf" ]]; then warn "Mailcow's postfix container not found; client address not checked."; return 0; fi
  for n in 1 2 3 4 5; do
    ip="$(docker logs --since "$since" "$pf" 2>&1 | grep -F "helo=<$probe>" | sed -nE 's/.* from [^[]*\[([0-9a-fA-F:.]+)\].*/\1/p' | head -1)"
    [[ -n "$ip" ]] && break; sleep 2
  done
  mynet="$(docker exec "$pf" postconf -h mynetworks 2>/dev/null || true)"
  if [[ -z "$ip" ]]; then
    warn "Could not read the webmail's client address from Postfix's log. Check by hand:"
    warn "  docker logs --since $since $pf 2>&1 | grep 'helo=<$probe>'   (mynetworks: ${mynet:-unknown})"
    return 0
  fi
  for n in $mynet; do
    if ip_in_cidr "$ip" "$n"; then
      err "Postfix sees the webmail as $ip, which is inside Mailcow's mynetworks ($n): it is a TRUSTED client."
      relay_guidance; return 1
    fi
  done
  ok "Postfix sees the webmail as $ip, outside mynetworks (${mynet:-unknown})"
  HOST_SEEN_AS="$ip"
}

relay_guidance() {
  err "Rolled back. Fix it, then re-run install.sh:"
  err "  1. sudo bash $SCRIPT_DIR/install.sh --snat-to <public IPv4 of this host>"
  err "     (source-NATs the container to an address outside mynetworks; README 'Relay check')."
  err "  2. If Postfix still logs the Docker gateway, Docker's userland proxy carries the"
  err "     connection; narrow Mailcow's mynetworks so it excludes that gateway (README)."
}

# M4: a failed login must land in auth.log with the client's address, and the
# fail2ban filter must match it. Redeems a hash for a non-existent account
# with X-Real-IP = $F2B_TEST_IP straight on the loopback port (the same header
# Caddy sets). Costs one failed IMAP login from the container's address.
f2b_probe() {
  local h log="$DATA_PRIVATE/logs/auth.log" i out matched
  h="$(docker exec -u "$WWW_UID:$WWW_GID" "$CONTAINER" php /snappymail/apsamo-sso.php f2b-probe 2>/dev/null | tail -1 || true)"
  [[ "$h" =~ ^[a-f0-9]{40}$ ]] || { err "Could not mint the fail2ban probe hash."; return 1; }
  curl -sS -o /dev/null --max-time 30 -H "X-Real-IP: $F2B_TEST_IP" --data "hash=$h" "http://127.0.0.1:$WEBMAIL_PORT/?Sso" || true
  for i in $(seq 1 15); do grep -q "Auth failed: ip=$F2B_TEST_IP user=apsamo-f2b-probe@" "$log" 2>/dev/null && break; sleep 1; done
  grep -q "Auth failed: ip=$F2B_TEST_IP user=apsamo-f2b-probe@" "$log" 2>/dev/null \
    || { err "A failed login did not appear in $log with the client address $F2B_TEST_IP."; return 1; }
  ok "auth.log records a failed login with the client's address (test line for $F2B_TEST_IP)"
  if command -v fail2ban-regex >/dev/null; then
    out="$(fail2ban-regex "$log" "$SCRIPT_DIR/fail2ban/filter.d/apsamo-webmail.conf" 2>&1 || true)"
    matched="$(sed -nE 's/^Lines: .* ([0-9]+) matched.*/\1/p' <<<"$out" | head -1)"
    if [[ -n "$matched" && "$matched" -ge 1 ]]; then ok "fail2ban-regex: the filter matches $matched line(s) of auth.log"
    else err "fail2ban-regex: the filter matches nothing in auth.log"; sed 's/^/    /' <<<"$out" | tail -15 >&2; return 1; fi
  else
    warn "fail2ban-regex not installed; filter not tested."
  fi
}

# R2: the same through Caddy, with a forged X-Real-IP that must be ignored.
f2b_probe_via_caddy() {
  local h log="$DATA_PRIVATE/logs/auth.log" forged="198.51.100.23" i before
  before="$(wc -l < "$log" 2>/dev/null || echo 0)"
  h="$(docker exec -u "$WWW_UID:$WWW_GID" "$CONTAINER" php /snappymail/apsamo-sso.php f2b-probe 2>/dev/null | tail -1 || true)"
  [[ "$h" =~ ^[a-f0-9]{40}$ ]] || { err "Could not mint the fail2ban probe hash."; return 1; }
  curl -sS -o /dev/null --max-time 30 --resolve "$INBOX_HOST:443:127.0.0.1" -H "X-Real-IP: $forged" --data "hash=$h" "https://$INBOX_HOST/?Sso" || true
  for i in $(seq 1 15); do (( $(wc -l < "$log") > before )) && break; sleep 1; done
  if tail -n +"$((before + 1))" "$log" | grep -q "ip=$forged"; then
    err "A client-chosen X-Real-IP reached auth.log through Caddy; fail2ban could be dodged."; return 1
  fi
  tail -n +"$((before + 1))" "$log" | grep -q "Auth failed: ip=127.0.0.1 user=apsamo-f2b-probe@" \
    || { err "No auth.log line for the probe sent through Caddy."; return 1; }
  ok "Through Caddy, auth.log shows the real peer (127.0.0.1 here), not a forged X-Real-IP"
}

auto_rollback() {
  err "Health check failed. Rolling this run back."
  docker logs --tail 40 "$CONTAINER" 2>&1 | sed 's/^/    /' >&2 || true
  dc down || true
  if [[ -n "$LAST_BACKUP" && -f "$LAST_BACKUP" ]]; then
    rm -rf -- "$INSTALL_DIR"
    tar -xzf "$LAST_BACKUP" -C /
    READ_ONLY_ROOTFS="$(env_read "$ENVF" READ_ONLY_ROOTFS)"; READ_ONLY_ROOTFS="${READ_ONLY_ROOTFS:-0}"
    [[ -x "$INSTALL_DIR/firewall.sh" ]] && "$INSTALL_DIR/firewall.sh" apply >/dev/null 2>&1 || true
    dc up -d && warn "Previous version restored from $LAST_BACKUP" || err "Could not start the previous version; see 'docker logs $CONTAINER'."
  else
    warn "First install: the container is stopped; files are left in $INSTALL_DIR for inspection."
  fi
  exit 1
}

# gid 82 is www-data inside the container. sso.json (the shared secret) is
# root:82 0640 on the host, so whoever has gid 82 on the HOST can read it.
check_gid82() {
  local g name members prim
  g="$(getent group "$WWW_GID" || true)"
  prim="$(awk -F: -v g="$WWW_GID" '$4 == g { print $1 }' /etc/passwd | paste -sd, -)"
  if [[ -z "$g" && -z "$prim" ]]; then ok "gid $WWW_GID is unused on the host"; return 0; fi
  name="${g%%:*}"; members="$(cut -d: -f4 <<<"$g")"
  if [[ -n "$members$prim" ]]; then
    local msg="gid $WWW_GID ('${name:-?}') on this host has users (${members}${members:+${prim:+,}}${prim}); they could read $SSO_CONF (root:$WWW_GID 0640)."
    ((FORCE)) && { warn "$msg Continuing (--force)."; return 0; }
    die "$msg Remove them from that group, or re-run with --force if that is intended."
  fi
  ok "gid $WWW_GID is '${name}' on the host, with no members"
}

# ════════════════════════════════════════════════════════════════════════════
# Commands
# ════════════════════════════════════════════════════════════════════════════
cmd_status() {
  step "Apsamo Mail inbox status"
  docker ps -a --filter "name=^/${CONTAINER}$" --format '  container: {{.Names}}  {{.Image}}  {{.Status}}' || true
  local s; s="$(curl -fsS --max-time 5 "http://127.0.0.1:$WEBMAIL_PORT/apsamo-sso.php?status" 2>/dev/null || echo 'no answer')"
  echo "  bridge:    $s"
  echo "  hosts:     inbox https://$INBOX_HOST/   sign-in https://$MAIL_HOST/"
  if [[ -f "$CADDY_INBOX_SITE" ]] && grep -q "^$INBOX_HOST {" "$CADDY_INBOX_SITE"; then echo "  caddy:     inbox published"; else echo "  caddy:     inbox not published (SOGo is the inbox)"; fi
  grep -qF "import $CADDY_SNIPPET" "$CADDYFILE" 2>/dev/null && echo "  caddyfile: mail-host import present" || echo "  caddyfile: mail-host import missing"
  grep -qF "import $CADDY_INBOX_SITE" "$CADDYFILE" 2>/dev/null && echo "  caddyfile: inbox-site import present" || echo "  caddyfile: inbox-site import missing"
  [[ -x "$INSTALL_DIR/firewall.sh" ]] && "$INSTALL_DIR/firewall.sh" status 2>/dev/null | sed 's/^/  /' || true
  command -v fail2ban-client >/dev/null && fail2ban-client status apsamo-webmail 2>/dev/null | sed 's/^/  /' || true
  docker stats --no-stream --format '  memory:    {{.MemUsage}}' "$CONTAINER" 2>/dev/null || true
}

cmd_rollback() {
  step "Rollback: SOGo becomes the inbox again"
  backup_now
  if [[ -f "$CADDY_SNIPPET" || -f "$CADDY_INBOX_SITE" ]]; then
    caddy_disabled_snippets
    if caddy_reload_checked; then ok "Inbox unpublished; Caddy reloaded"; else caddy_restore; die "Caddy reload failed; restored."; fi
  else
    ok "The inbox was not published"
  fi
  if ((STOP)) && [[ -f "$INSTALL_DIR/docker-compose.yml" ]]; then dc down && ok "Container stopped (data kept in $INSTALL_DIR/data)"; fi
  echo
  echo "  The sign-in page falls back to SOGo by itself once /apsamo-inbox-sso stops answering."
  echo "  Re-enable later with: sudo bash $SCRIPT_DIR/install.sh --with-caddy"
}

cmd_restore() {
  [[ -n "$RESTORE_FILE" && -f "$RESTORE_FILE" ]] || die "Usage: install.sh restore $BACKUP_DIR/apsamo-webmail-<time>.tar.gz"
  local listing names id="${INSTALL_DIR#/}" allowed
  listing="$(tar -tvzf "$RESTORE_FILE")" || die "$RESTORE_FILE is not a readable tar.gz."
  # Only plain files and directories: no symlinks, hard links or devices.
  if awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d") bad = 1 } END { exit bad ? 0 : 1 }' <<<"$listing"; then
    die "$RESTORE_FILE contains links or special files; refusing."
  fi
  names="$(tar -tzf "$RESTORE_FILE")"
  allowed="^(${id//./\\.}|etc/apsamo-webmail|etc/caddy/apsamo-webmail\\.caddy|etc/caddy/apsamo-inbox-site\\.caddy|etc/systemd/system/apsamo-webmail-firewall\\.service|etc/cron\\.d/apsamo-webmail|etc/fail2ban/jail\\.d/apsamo-webmail\\.local|etc/fail2ban/filter\\.d/apsamo-webmail\\.conf)(/|$)"
  if grep -vqE "$allowed" <<<"$names" || grep -qE '(^/|(^|/)\.\.(/|$))' <<<"$names"; then
    die "$RESTORE_FILE contains paths outside the webmail install; refusing."
  fi
  step "Restore $RESTORE_FILE"
  backup_now
  [[ -f "$INSTALL_DIR/docker-compose.yml" ]] && dc down || true
  rm -rf -- "$INSTALL_DIR"
  tar -xzf "$RESTORE_FILE" -C /
  READ_ONLY_ROOTFS="$(env_read "$ENVF" READ_ONLY_ROOTFS)"; READ_ONLY_ROOTFS="${READ_ONLY_ROOTFS:-0}"
  [[ -x "$INSTALL_DIR/firewall.sh" ]] && { "$INSTALL_DIR/firewall.sh" apply && ok "Firewall rules applied"; } || true
  command -v systemctl >/dev/null && systemctl daemon-reload || true
  dc up -d
  wait_healthy && ok "Container is up" || die "Container did not become healthy; see 'docker logs $CONTAINER'."
  if [[ -f "$CADDY_SNIPPET" ]] && command -v caddy >/dev/null; then
    caddy_reload_checked && ok "Caddy reloaded with the restored route files" || warn "Caddy reload failed; check 'caddy validate'."
  fi
  command -v fail2ban-client >/dev/null && fail2ban-client reload >/dev/null 2>&1 || true
}

write_env_file() {
  local tmp k v
  mktemp_near "$ENVF"; tmp=$REPLY
  {
    echo "# Written by deploy/webmail/install.sh ($TS). No secrets in this file."
    echo "MAIL_HOST=$MAIL_HOST"
    echo "INBOX_HOST=$INBOX_HOST"
    echo "MAILCOW_URL=$MAILCOW_URL"
    echo "PANEL_ORIGIN=$PANEL_ORIGIN"
    echo "WEBMAIL_PORT=$WEBMAIL_PORT"
    echo "WEBMAIL_SUBNET=$WEBMAIL_SUBNET"
    echo "HOST_GATEWAY_IP=${HOST_GATEWAY_IP:-$(env_read "$ENVF" HOST_GATEWAY_IP)}"
    echo "EGRESS_FIREWALL=$EGRESS_FIREWALL"
    echo "EGRESS_TCP_PORTS=\"$EGRESS_TCP_PORTS\""
    echo "SNAT_TO=$SNAT_TO"
    echo "READ_ONLY_ROOTFS=$READ_ONLY_ROOTFS"
    for k in MEM_LIMIT CPU_LIMIT PHP_MAX_CHILDREN PHP_MEMORY_LIMIT UPLOAD_MAX_SIZE TZ; do
      v="${!k:-$(env_read "$ENVF" "$k")}"
      [[ -z "$v" ]] && v="$(env_read "$SCRIPT_DIR/.env.example" "$k")"
      [[ -n "$v" ]] && echo "$k=$v"
    done
  } > "$tmp"
  chmod 644 "$tmp"; mv -f "$tmp" "$ENVF"
}

# Read-only variant: nginx.conf and php-fpm.conf rendered from the pinned
# image, the way its entrypoint would (README, "Container hardening").
render_runtime() {
  local image up mem ch
  image="$(sed -nE 's/^[[:space:]]+image:[[:space:]]*([^[:space:]]+).*/\1/p' "$INSTALL_DIR/docker-compose.yml" | head -1)"
  [[ -n "$image" ]] || die "No image in docker-compose.yml."
  up="$(env_read "$ENVF" UPLOAD_MAX_SIZE)"; up="${up:-25M}"
  mem="$(env_read "$ENVF" PHP_MEMORY_LIMIT)"; mem="${mem:-128M}"
  ch="$(env_read "$ENVF" PHP_MAX_CHILDREN)"; ch="${ch:-6}"
  install -d -m 755 "$INSTALL_DIR/runtime"
  docker run --rm --entrypoint cat "$image" /etc/nginx/nginx.conf \
    | sed -e "s/<UPLOAD_MAX_SIZE>/$up/g" -e '/listen \[::\]:/d' > "$INSTALL_DIR/runtime/nginx.conf"
  docker run --rm --entrypoint cat "$image" /usr/local/etc/php-fpm.d/php-fpm.conf \
    | sed -e "s/<UPLOAD_MAX_SIZE>/$up/g" -e "s/<MEMORY_LIMIT>/$mem/g" -e "s/^pm.max_children = .*/pm.max_children = $ch/" \
    > "$INSTALL_DIR/runtime/php-fpm.conf"
  install -m 644 "$SCRIPT_DIR/runtime/entrypoint-ro.sh" "$INSTALL_DIR/runtime/entrypoint-ro.sh"
  chmod 644 "$INSTALL_DIR/runtime/nginx.conf" "$INSTALL_DIR/runtime/php-fpm.conf"
  grep -q '<' "$INSTALL_DIR/runtime/php-fpm.conf" && die "php-fpm.conf still has placeholders; the image changed. Use --no-read-only."
  ok "Read-only runtime files rendered from $image"
}

cmd_install() {
  step "Preflight"
  command -v docker >/dev/null || die "docker not found."
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 plugin not found."
  command -v curl >/dev/null || die "curl not found."
  command -v openssl >/dev/null || die "openssl not found."
  [[ -n "$LOGIN_SRC" ]] || die "deploy/mail-login not found next to deploy/webmail."
  local f
  for f in icon.png logo-light.png logo-dark.png; do [[ -f "$LOGIN_SRC/$f" ]] || die "Missing $LOGIN_SRC/$f"; done
  ((EGRESS_FIREWALL)) && { command -v iptables >/dev/null || die "iptables not found (use --no-egress-firewall to skip the egress allow-list)."; }

  local avail_kb; avail_kb="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
  if ((avail_kb < 256000)) && ((!FORCE)); then die "Only $((avail_kb / 1024)) MB memory available; need ~250 MB (use --force to override)."; fi
  ok "Memory available: $((avail_kb / 1024)) MB (container capped at ${MEM_LIMIT:-320m})"

  for p in 993 465 4190; do
    ss -ltnH "sport = :$p" 2>/dev/null | grep -q . || die "Nothing listens on port $p. Is Mailcow running?"
  done
  ok "Mailcow ports 993, 465, 4190 are listening"

  if ss -ltnH "sport = :$WEBMAIL_PORT" 2>/dev/null | grep -q . \
     && ! docker ps --filter "name=^/${CONTAINER}$" --format '{{.Ports}}' | grep -q "127.0.0.1:$WEBMAIL_PORT->"; then
    die "Port $WEBMAIL_PORT is used by something else. Set WEBMAIL_PORT to a free port."
  fi
  ok "Port 127.0.0.1:$WEBMAIL_PORT is free or already ours"

  if ! docker network inspect apsamo-webmail >/dev/null 2>&1; then
    local prefix="${WEBMAIL_SUBNET%.*}."
    # shellcheck disable=SC2046
    if ip -o -4 route 2>/dev/null | awk '{print $1}' | grep -q "^${prefix//./\\.}" \
       || docker network inspect $(docker network ls -q) -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null | tr ' ' '\n' | grep -q "^${prefix//./\\.}"; then
      die "Subnet $WEBMAIL_SUBNET overlaps an existing network. Set WEBMAIL_SUBNET to a free /29."
    fi
  fi
  ok "Subnet $WEBMAIL_SUBNET is free or already ours"
  check_gid82
  [[ -n "$PANEL_ORIGIN" ]] && ok "Panel origin for the hand-off: $PANEL_ORIGIN" \
    || warn "Panel origin unknown (set PANEL_ORIGIN): the panel's 'Open webmail' will keep using SOGo."
  ok "Inbox host: $INBOX_HOST (sign-in stays on $MAIL_HOST)"

  step "Backup"
  backup_now

  step "Files"
  install -d -m 755 "$INSTALL_DIR" "$INSTALL_DIR/sso" "$INSTALL_DIR/php" "$INSTALL_DIR/branding" "$INSTALL_DIR/branding/theme"
  install -m 644 "$SCRIPT_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.yml"
  install -m 644 "$SCRIPT_DIR/docker-compose.readonly.yml" "$INSTALL_DIR/docker-compose.readonly.yml"
  install -m 644 "$SCRIPT_DIR/sso/apsamo-sso.php" "$INSTALL_DIR/sso/apsamo-sso.php"
  install -m 644 "$SCRIPT_DIR/php/zz-apsamo.ini" "$INSTALL_DIR/php/zz-apsamo.ini"
  install -m 755 "$SCRIPT_DIR/firewall.sh" "$INSTALL_DIR/firewall.sh"
  install -m 644 "$SCRIPT_DIR/branding/theme/styles.css" "$INSTALL_DIR/branding/theme/styles.css"
  for f in icon.png logo-light.png logo-dark.png; do install -m 644 "$LOGIN_SRC/$f" "$INSTALL_DIR/branding/theme/$f"; done
  install -d -m 750 -o "$WWW_UID" -g "$WWW_GID" "$INSTALL_DIR/data"
  write_env_file
  ((READ_ONLY_ROOTFS)) && render_runtime
  ok "Installed to $INSTALL_DIR"

  # SSO bridge config: origins + shared secret (generated once, kept).
  install -d -m 750 -o root -g "$WWW_GID" "$SSO_DIR"
  local secret="" tmp
  [[ -f "$SSO_CONF" ]] && secret="$(sed -n 's/.*"secret":"\([a-f0-9]\{64\}\)".*/\1/p' "$SSO_CONF")"
  if [[ -z "$secret" ]]; then secret="$(openssl rand -hex 32)"; ok "Generated a new SSO shared secret"; fi
  mktemp_near "$SSO_CONF"; tmp=$REPLY
  printf '{"origin":"https://%s","inbox_origin":"https://%s","panel_origin":"%s","mailcow_url":"%s","imap":"ssl://%s:993","secret":"%s"}\n' \
    "$MAIL_HOST" "$INBOX_HOST" "$PANEL_ORIGIN" "$MAILCOW_URL" "$MAIL_HOST" "$secret" > "$tmp"
  chown root:"$WWW_GID" "$tmp"; chmod 640 "$tmp"; mv -f "$tmp" "$SSO_CONF"
  ok "SSO config at $SSO_CONF (root:$WWW_GID, 0640)"

  step "Container"
  dc pull --quiet
  dc up -d --remove-orphans
  # Wait until nginx + php-fpm answer: by then the entrypoint has created
  # application.ini and finished its own edits to it (no write race).
  local ini="$DATA_PRIVATE/configs/application.ini"
  wait_healthy || auto_rollback
  [[ -s "$ini" ]] || { err "SnappyMail did not create $ini"; auto_rollback; }

  # Apsamo settings on top of SnappyMail's defaults.
  local section="" line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "${line//[[:space:]]/}" || "$line" =~ ^[[:space:]]*\; ]] && continue
    if [[ "$line" =~ ^\[([a-z_]+)\][[:space:]]*$ ]]; then section="${BASH_REMATCH[1]}"; continue; fi
    [[ "$line" =~ ^([a-z_]+)[[:space:]]*=[[:space:]]*(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"; val="${BASH_REMATCH[2]//__MAIL_HOST__/$MAIL_HOST}"; val="${val//__INBOX_HOST__/$INBOX_HOST}"
    ini_set "$ini" "$section" "$key" "$val"
  done < "$SCRIPT_DIR/config/application.overrides.ini"
  ok "Apsamo settings applied to application.ini"

  # Plugin that refuses SnappyMail's own password login (README, "2FA gate").
  install -d -m 750 -o "$WWW_UID" -g "$WWW_GID" "$DATA_PRIVATE/plugins" "$DATA_PRIVATE/plugins/apsamo-sso-only"
  install -m 640 -o root -g "$WWW_GID" "$SCRIPT_DIR/plugins/apsamo-sso-only/index.php" "$DATA_PRIVATE/plugins/apsamo-sso-only/index.php"
  ok "Plugin apsamo-sso-only installed (password login refused; ?Sso only)"

  # Domains: one wildcard entry (default.json = "*") pointing every customer
  # domain at Mailcow. Anything else SnappyMail ships is removed so it can
  # never be used to reach a third-party mail server.
  local dom="$DATA_PRIVATE/domains"
  install -d -m 750 -o "$WWW_UID" -g "$WWW_GID" "$dom"
  find "$dom" -mindepth 1 -maxdepth 1 ! -name default.json -exec rm -rf {} +
  sed "s/__MAIL_HOST__/$MAIL_HOST/g" "$SCRIPT_DIR/config/domains/default.json" > "$dom/default.json"
  chown "$WWW_UID:$WWW_GID" "$dom/default.json"; chmod 640 "$dom/default.json"
  ok "Wildcard domain: every address signs in through $MAIL_HOST"

  install -d -m 755 -o "$WWW_UID" -g "$WWW_GID" "$DATA_PRIVATE/logs"
  [[ -f "$DATA_PRIVATE/logs/auth.log" ]] || install -m 640 -o "$WWW_UID" -g "$WWW_GID" /dev/null "$DATA_PRIVATE/logs/auth.log"

  dc restart >/dev/null
  wait_healthy || auto_rollback

  step "Network"
  HOST_GATEWAY_IP="$(docker exec "$CONTAINER" php -r 'echo gethostbyname($argv[1]);' "$MAIL_HOST" 2>/dev/null || true)"
  [[ "$HOST_GATEWAY_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { err "$MAIL_HOST does not resolve inside the container."; auto_rollback; }
  ok "$MAIL_HOST resolves to the Docker host gateway $HOST_GATEWAY_IP inside the container"
  write_env_file
  sed "s#__WEBMAIL_DIR__#$INSTALL_DIR#g" "$SCRIPT_DIR/systemd/apsamo-webmail-firewall.service.tpl" > "$FW_UNIT"
  chmod 644 "$FW_UNIT"
  systemctl daemon-reload
  if ((EGRESS_FIREWALL)) || [[ -n "$SNAT_TO" ]]; then
    "$INSTALL_DIR/firewall.sh" apply || { err "Firewall rules could not be applied."; auto_rollback; }
    systemctl enable apsamo-webmail-firewall.service >/dev/null 2>&1 || true
    systemctl restart apsamo-webmail-firewall.service || { err "apsamo-webmail-firewall.service failed."; auto_rollback; }
    ((EGRESS_FIREWALL)) && ok "Egress allow-list active: $HOST_GATEWAY_IP tcp/{${EGRESS_TCP_PORTS// /,}} and DNS only"
    [[ -n "$SNAT_TO" ]] && ok "SNAT: connections to Mailcow leave as $SNAT_TO"
  else
    "$INSTALL_DIR/firewall.sh" remove || true
    systemctl disable apsamo-webmail-firewall.service >/dev/null 2>&1 || true
    warn "Egress allow-list off (--no-egress-firewall)."
  fi
  sed "s#__CONTAINER__#$CONTAINER#g" "$SCRIPT_DIR/cron/apsamo-webmail.tpl" > "$CRON_FILE"
  chmod 644 "$CRON_FILE"
  ok "Cron: unredeemed SSO entries are removed after 60 s ($CRON_FILE)"

  step "Health"
  health_local || auto_rollback

  step "Relay check (Postfix must not trust the webmail)"
  relay_probe || auto_rollback

  if ((WITH_F2B)) && command -v fail2ban-client >/dev/null; then
    step "fail2ban"
    install -m 644 "$SCRIPT_DIR/fail2ban/filter.d/apsamo-webmail.conf" /etc/fail2ban/filter.d/apsamo-webmail.conf
    install -m 644 "$SCRIPT_DIR/fail2ban/jail.d/apsamo-webmail.local" /etc/fail2ban/jail.d/apsamo-webmail.local
    sed -i "s|^logpath .*|logpath     = $DATA_PRIVATE/logs/auth.log|" /etc/fail2ban/jail.d/apsamo-webmail.local
    if fail2ban-client reload >/dev/null 2>&1 && fail2ban-client status apsamo-webmail >/dev/null 2>&1; then
      ok "fail2ban jail apsamo-webmail active (8 failures in 10 min -> 1 h ban on 80/443)"
    else
      rm -f /etc/fail2ban/jail.d/apsamo-webmail.local
      fail2ban-client reload >/dev/null 2>&1 || true
      warn "fail2ban did not accept the jail; removed it. Check 'fail2ban-client -d'."
    fi
  fi
  step "Auth log (fail2ban input)"
  f2b_probe || auto_rollback

  if ((WITH_PANEL_ENV)); then
    step "Panel settings"
    if [[ -f "$PANEL_ENV" ]]; then
      env_write "$PANEL_ENV" WEBMAIL_SSO_SECRET "$secret"
      env_write "$PANEL_ENV" WEBMAIL_SSO_INTERNAL_URL "http://127.0.0.1:$WEBMAIL_PORT/apsamo-sso.php"
      env_write "$PANEL_ENV" WEBMAIL_INBOX_URL "https://$INBOX_HOST/"
      chmod 600 "$PANEL_ENV"
      ok "WEBMAIL_SSO_SECRET, WEBMAIL_SSO_INTERNAL_URL, WEBMAIL_INBOX_URL set in $PANEL_ENV"
      warn "They take effect after the panel change ships and the panel restarts (README, R3)."
    else
      warn "$PANEL_ENV not found; panel single sign-on stays on the old (SOGo) flow."
    fi
  fi
  unset secret

  if ((WITH_CADDY)); then
    caddy_publish
  else
    echo
    echo "  The inbox runs on 127.0.0.1:$WEBMAIL_PORT but is not public yet."
    echo "  Publish it with: sudo bash $SCRIPT_DIR/install.sh --with-caddy"
  fi

  step "Done"
  cmd_status
  echo
  echo "  Rollback (SOGo again):  sudo bash $SCRIPT_DIR/install.sh rollback"
  [[ -n "$LAST_BACKUP" ]] && echo "  Restore this backup:    sudo bash $SCRIPT_DIR/install.sh restore $LAST_BACKUP"
  echo "  Mailcow fail2ban:       whitelist the address Postfix/Dovecot see for the webmail (${HOST_SEEN_AS:-see the relay check above}; README, 'Rate limiting')."
}

case "$CMD" in
  install)  cmd_install ;;
  status)   cmd_status ;;
  rollback) cmd_rollback ;;
  restore)  cmd_restore ;;
esac
