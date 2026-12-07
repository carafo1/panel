#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════════
# firewall.sh — network rules for the Apsamo Mail inbox container
# ════════════════════════════════════════════════════════════════════════════
#
#   firewall.sh apply     add / refresh the rules (idempotent)
#   firewall.sh remove    take them out again
#   firewall.sh status    print them
#
# Installed to /opt/apsamo-webmail/firewall.sh by install.sh and run at boot
# by apsamo-webmail-firewall.service (after docker.service). Settings come
# from /opt/apsamo-webmail/.env next to this file:
#
#   WEBMAIL_SUBNET      the container network (172.31.253.0/29)
#   HOST_GATEWAY_IP     what MAIL_HOST resolves to inside the container
#                       (Docker's host-gateway), found by install.sh
#   EGRESS_FIREWALL     1 = egress allow-list on (default), 0 = off
#   EGRESS_TCP_PORTS    ports allowed to HOST_GATEWAY_IP (993 465 4190 443)
#   SNAT_TO             optional: an address on this host outside Mailcow's
#                       mynetworks; connections from the container to the
#                       host gateway are source-NATed to it (H3, opt-in)
#
# 1. Egress allow-list (L5). Docker sends traffic that leaves a container for
#    another network or the internet through the FORWARD chain, where
#    DOCKER-USER is evaluated first. A jump for the container subnet into the
#    chain APSAMO-WEBMAIL-EGRESS allows only:
#      - replies to connections that are already established,
#      - TCP to HOST_GATEWAY_IP on EGRESS_TCP_PORTS (IMAP 993, SMTP 465,
#        Sieve 4190 are DNAT-ed by Docker to Mailcow's containers; the
#        original destination is matched with conntrack),
#      - DNS (53/udp, 53/tcp), in case the container ever uses a resolver
#        other than Docker's embedded one (127.0.0.11, which never crosses
#        FORWARD),
#    and drops (and rate-limited logs) everything else: a compromised webmail
#    cannot reach the internet, Mailcow's internal services or port 25.
#    Traffic to processes on the host itself (Caddy on 443) goes through
#    INPUT, not FORWARD, and is not affected.
#
# 2. SNAT (H3, opt-in). Docker masquerades container traffic that leaves for
#    another bridge with that bridge's gateway address. For Mailcow's network
#    the gateway (e.g. 172.22.1.1) is inside Mailcow's mynetworks, so Postfix
#    would treat the webmail as a trusted network (relay without login).
#    install.sh checks this after every start. If it finds the webmail inside
#    mynetworks, set SNAT_TO (install.sh --snat-to <address>) to an address of
#    this host that is NOT in mynetworks, typically its public IPv4 address.
#    Limitation: if Docker's userland proxy, not DNAT, carries the
#    connection, Postfix sees the proxy's address and SNAT cannot change it;
#    install.sh's relay check reports the address Postfix logs either way.
#
# IPv4 only: the container network has no IPv6.
# ════════════════════════════════════════════════════════════════════════════
set -Eeuo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENVF="${APSAMO_WEBMAIL_ENV:-$DIR/.env}"
CHAIN="APSAMO-WEBMAIL-EGRESS"
IPT=(iptables -w 10)

die() { echo "firewall.sh: $*" >&2; exit 1; }
val() { [[ -f "$ENVF" ]] || return 0; grep -E "^$1=" "$ENVF" | tail -1 | cut -d= -f2- | tr -d '"'"'"; }

SUBNET="$(val WEBMAIL_SUBNET)"
HGW="$(val HOST_GATEWAY_IP)"
EGRESS="$(val EGRESS_FIREWALL)"; EGRESS="${EGRESS:-1}"
PORTS="$(val EGRESS_TCP_PORTS)"; PORTS="${PORTS:-993 465 4190 443}"
SNAT_TO="$(val SNAT_TO)"

IPV4='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
[[ "$SUBNET" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]] || die "WEBMAIL_SUBNET missing or invalid in $ENVF"
[[ -z "$HGW" || "$HGW" =~ $IPV4 ]] || die "HOST_GATEWAY_IP invalid in $ENVF"
[[ -z "$SNAT_TO" || "$SNAT_TO" =~ $IPV4 ]] || die "SNAT_TO invalid in $ENVF"
for p in $PORTS; do [[ "$p" =~ ^[0-9]{1,5}$ ]] || die "EGRESS_TCP_PORTS: '$p' is not a port"; done

snat_rule() { echo "-s $SUBNET -m conntrack --ctorigdst $HGW -m comment --comment apsamo-webmail-snat -j SNAT --to-source $SNAT_TO"; }

remove_rules() {
  # Jump(s) from DOCKER-USER.
  while "${IPT[@]}" -C DOCKER-USER -s "$SUBNET" -j "$CHAIN" 2>/dev/null; do
    "${IPT[@]}" -D DOCKER-USER -s "$SUBNET" -j "$CHAIN"
  done
  if "${IPT[@]}" -n -L "$CHAIN" >/dev/null 2>&1; then
    "${IPT[@]}" -F "$CHAIN"
    "${IPT[@]}" -X "$CHAIN"
  fi
  # Any SNAT rule of ours, whatever address it used.
  local rule
  while rule="$("${IPT[@]}" -t nat -S POSTROUTING | grep -- '--comment apsamo-webmail-snat' | head -1)" && [[ -n "$rule" ]]; do
    # shellcheck disable=SC2086
    "${IPT[@]}" -t nat ${rule/-A POSTROUTING/-D POSTROUTING}
  done
}

apply_rules() {
  command -v iptables >/dev/null || die "iptables not found"
  "${IPT[@]}" -n -L DOCKER-USER >/dev/null 2>&1 || die "chain DOCKER-USER not found (is Docker managing iptables?)"
  remove_rules

  if [[ "$EGRESS" == 1 ]]; then
    [[ -n "$HGW" ]] || die "HOST_GATEWAY_IP is not set; re-run install.sh"
    "${IPT[@]}" -N "$CHAIN"
    "${IPT[@]}" -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
    local p
    for p in $PORTS; do
      "${IPT[@]}" -A "$CHAIN" -p tcp -m conntrack --ctorigdst "$HGW" --ctorigdstport "$p" -j RETURN
    done
    "${IPT[@]}" -A "$CHAIN" -p udp --dport 53 -j RETURN
    "${IPT[@]}" -A "$CHAIN" -p tcp --dport 53 -j RETURN
    "${IPT[@]}" -A "$CHAIN" -m limit --limit 6/min --limit-burst 6 -j LOG --log-prefix "apsamo-webmail-egress: "
    "${IPT[@]}" -A "$CHAIN" -j DROP
    "${IPT[@]}" -I DOCKER-USER 1 -s "$SUBNET" -j "$CHAIN"
  fi

  if [[ -n "$SNAT_TO" ]]; then
    [[ -n "$HGW" ]] || die "HOST_GATEWAY_IP is not set; re-run install.sh"
    ip -o -4 addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -qxF "$SNAT_TO" \
      || die "SNAT_TO $SNAT_TO is not an address of this host"
    # shellcheck disable=SC2046
    "${IPT[@]}" -t nat -I POSTROUTING 1 $(snat_rule)
  fi
}

status_rules() {
  echo "DOCKER-USER:"; "${IPT[@]}" -S DOCKER-USER 2>/dev/null | grep -F -- "$CHAIN" || echo "  (no jump for $SUBNET)"
  echo "$CHAIN:"; "${IPT[@]}" -S "$CHAIN" 2>/dev/null || echo "  (chain absent)"
  echo "SNAT:"; "${IPT[@]}" -t nat -S POSTROUTING 2>/dev/null | grep -- 'apsamo-webmail-snat' || echo "  (none)"
}

case "${1:-}" in
  apply)  apply_rules ;;
  remove) remove_rules ;;
  status) status_rules ;;
  *) echo "usage: $0 apply|remove|status" >&2; exit 2 ;;
esac
