# Apsamo Mail inbox: SnappyMail in place of SOGo

Mailbox users sign in at `https://mail.apsamo.com/` (the Apsamo sign-in page
in front of Mailcow) and land in a rebranded open-source inbox on its own
origin, `https://inbox.apsamo.com/`. This folder has everything needed to do
that. **Nothing here has been run on the server yet** (section 9).

| File | Purpose |
|---|---|
| `docker-compose.yml` | SnappyMail v3.2.0 container, pinned by digest. Loopback port `127.0.0.1:8095`, 320 MB memory cap, `/tmp` on tmpfs, own bridge network. |
| `docker-compose.readonly.yml`, `runtime/entrypoint-ro.sh` | Opt-in read-only root file system (`install.sh --read-only`). |
| `.env.example` | Non-secret settings (hosts, port, subnet, firewall, limits). `install.sh` writes the real `.env`. |
| `config/application.overrides.ini` | SnappyMail settings applied over its defaults: branding, root path, sign-in/sign-out links to the mail host, cookies, admin panel off, plugin on, auth log for fail2ban. |
| `config/domains/default.json` | Wildcard domain: every address signs in through `mail.apsamo.com:993/465/4190`. |
| `plugins/apsamo-sso-only/` | SnappyMail plugin that refuses its own password login. The only way in is `?Sso`. |
| `branding/theme/styles.css` | `Apsamo@custom` theme. Logos are copied from `deploy/mail-login/`. |
| `php/zz-apsamo.ini` | PHP session cookie name, no version header, no displayed errors. |
| `sso/apsamo-sso.php` | SSO bridge to SnappyMail's pre-auth API (section 3). |
| `caddy/apsamo-inbox-site.caddy.tpl` | The inbox's own site block (allowlist, CSP). Imported at the top level of the Caddyfile. |
| `caddy/apsamo-webmail.caddy.tpl` | Two routes on the mail host: `/apsamo-inbox-sso` and the `/mail` redirect. Imported inside the mail site block. |
| `firewall.sh`, `systemd/apsamo-webmail-firewall.service.tpl` | Container egress allow-list (DOCKER-USER) and optional SNAT, re-applied at boot. |
| `cron/apsamo-webmail.tpl` | Every minute: delete unredeemed SSO cache entries and stale limiter files. |
| `fail2ban/` | Jail that bans an IP on 80/443 after repeated failed webmail sign-ins. |
| `install.sh` | Idempotent installer with `status`, `rollback` and `restore`, health checks and automatic rollback. |
| `patches/01..04` | Required changes outside this folder: the sign-in page, `proxy.ts`, `setup-email.sh` and the panel ticket flow. Kept as patches, not applied. |

---

## 1. Decision: SnappyMail v3.2.0

Chosen over Roundcube 1.7.x because single sign-on is a supported API
(`\RainLoop\Api::CreateUserSsoHash()` redeemed at `?Sso`: single use, 10 s,
stored encrypted under the hash), it needs no database, and it uses less
memory on a 3.9 GB server that already runs Mailcow. v3.2.0 fixes IMAP/SMTP/
Sieve CRLF injection, stored XSS through folder names, GnuPG option injection
and an SSRF bypass, so earlier versions are not an option. The maintenance
risk (mostly one maintainer) is offset by digest pinning, isolation
(section 6) and the upgrade routine (section 8). If SnappyMail ever has to be
replaced, the routing, sign-in hand-off and rollback stay the same; only the
container and the bridge change.

---

## 2. Hosts and path layout

The inbox is on its **own origin** (finding H2). On `mail.apsamo.com` it would
share an origin with Mailcow's admin UI and the sign-in page, so a script bug
in either would reach the other's cookies and pages. Mailcow's `MCSESSID` is a
host-only cookie on the mail host and is never sent to the inbox host.

`INBOX_HOST` is a parameter (default `inbox.<MAIL_HOST without its first
label>`, so `inbox.apsamo.com`). DNS already resolves it through the wildcard
record and Caddy obtains its certificate on first use.

**`https://mail.apsamo.com/`** (sign-in and Mailcow)

| Path | Served by | Notes |
|---|---|---|
| `GET /` | Apsamo sign-in page (`/srv/apsamo-mail-login`) | Unchanged apart from patch 01. |
| `/apsamo-login/*` | Sign-in page assets | Unchanged. |
| `POST /`, `/?classic=1`, `/admin/*`, `/domainadmin/*`, `/user`, `/api/v1/*` | Mailcow | Unchanged. |
| `/SOGo/*`, `/Microsoft-Server-ActiveSync`, DAV, autodiscover | Mailcow | **Kept.** SOGo is the fallback inbox and still serves ActiveSync and CalDAV/CardDAV. |
| `/apsamo-inbox-sso` | Bridge, sign-in mode | **New.** `POST` → `apsamo-sso.php?signin`; `GET` → `?info` (`{"inbox":"https://inbox.apsamo.com/"}`); other methods 405. Caddy sets `X-Apsamo-Entry: signin` and overwrites `X-Real-IP`. This is the only place the bridge receives `MCSESSID`. |
| `/mail`, `/mail/*` | 308 → `https://inbox.apsamo.com/` | **New.** Old links and bookmarks. |

**`https://inbox.apsamo.com/`** (SnappyMail only). Allowlist (M3); everything
else is 404, `?admin` in any spelling is 404 (L1), methods other than
GET/HEAD/POST are 405:

| Path | What |
|---|---|
| `/`, `/index.php` | SnappyMail (`?/Json/`, `?Sso`, `?/Raw/`, `?/Upload/`, ...) |
| `/apsamo-sso.php` | Bridge: `?status` and the `?go` hop. Caddy sets `X-Apsamo-Entry: inbox`. |
| `/themes/Apsamo/*` | Apsamo theme files |
| `/snappymail/v/<version>/static/*`, `/snappymail/v/<version>/themes/*` | SnappyMail's static assets (`path_regexp`) |

**Loopback `http://127.0.0.1:8095/apsamo-sso.php`**: panel mode (no
`X-Real-IP`, which Caddy always sets) and the health check.

### Caddy wiring

`install.sh --with-caddy` renders both templates:

- `/etc/caddy/apsamo-webmail.caddy`, imported as the first line **inside** the
  mail site block: `    import /etc/caddy/apsamo-webmail.caddy`
- `/etc/caddy/apsamo-inbox-site.caddy`, imported at the **top level** (it is a
  site block of its own): `import /etc/caddy/apsamo-inbox-site.caddy`

It inserts the lines if missing, validates, reloads, runs the checks in R2
and restores the previous Caddyfile on any failure. Rollback replaces both
files with comment-only files, so both imports stay valid.

The panel regenerates the whole Caddyfile, so the generators must emit both
lines: `patches/02` (`proxy.ts`, `generateMailBlock()`, only when each file
exists) and `patches/03` (`setup-email.sh`, the top-level import only when it
is not already in the Caddyfile, because two would define the site twice).

---

## 3. Single sign-on

SnappyMail's supported mechanism is `CreateUserSsoHash()` followed by a POST
of `hash=` to `?Sso`. Two constraints from its v3.2.0 source shape the design:
the hash is valid for **10 s** and deleted on first use (`ServiceSso`), and
every service URL such as `?Sso` is refused unless `Sec-Fetch-Site` is
`same-origin` or `none` (`SecFetch::matchAnyRule`). So the last step is always
a same-origin hop page on the inbox host (`apsamo-sso.php?go`).

### H1: `?go` only accepts bound hand-offs

Every mode that mints a hash returns `{hash, ts, go_token, go}` where

```
go_token = HMAC-SHA256(secret, "apsamo-webmail-go-v1\n{mode}\n{ts}\n{hash}")   mode = signin | panel
```

`?go` (POST fields `mode`, `hash`, `ts`, `go_token`) requires:

- `Origin` exactly equal to the origin of that mode: the mail origin for
  `signin`, the panel origin for `panel`. A missing Origin, `null` or any other
  value is refused. So a sign-in hash cannot be fed to `?go` from the panel
  origin or anywhere else, and relabelling the mode breaks the token.
- a valid `go_token` for exactly that mode, timestamp and hash, at most 20 s
  old, and never used before (single-use record).

Both pages that start the hop must therefore send a real `Origin`: the sign-in
page now uses `<meta name="referrer" content="strict-origin">` (with
`same-origin` or `no-referrer` browsers send `Origin: null` on a cross-origin
form POST), and the panel page uses `strict-origin` too (meta tag and response
header). Login CSRF (logging a victim into an attacker's mailbox) would need
script running on the mail or panel origin.

### H4: the 2FA gate

Sign-in mode mints a hash only after confirming a **completed** Mailcow web
session for the same address. The browser posts to
`https://mail.apsamo.com/apsamo-inbox-sso`, same-origin, so it sends
`MCSESSID`. The bridge forwards only that cookie (and the User-Agent) to
Mailcow and asks two things. From Mailcow 2026-11b (`data/web`, read on
2026-12-01):

1. **`GET /api/v1/get/mailbox/<address>`** (`json_api.php`). For any session
   with `pending_tfa_setup` or `pending_pw_update` set it answers **403**
   ("API access denied until the pending account setup is finished"). The
   `get` branch runs only `if (isset($_SESSION['mailcow_cc_role']))`, which a
   session still at the second factor does not have (`user_login()` in
   `inc/functions.auth.inc.php` sets only `pending_mailcow_cc_username`,
   `pending_mailcow_cc_role` and `pending_tfa_methods` and returns
   `"pending"`). Otherwise it returns `mailbox('get', 'mailbox_details', …)`,
   which requires `hasMailboxObjectAccess($_SESSION['mailcow_cc_username'],
   $_SESSION['mailcow_cc_role'], $address)`. For the `user` role that is true
   only when the session's username **is** that address
   (`hasDomainAccess()` returns false for `user`). The bridge requires 200 and
   `username` equal to the address.
2. **`GET /user`** (`user.php`, `protect_route(['user'])`). 200 only for a
   signed-in `user` role with no pending step; no session, a pending session,
   admins and domain admins are redirected (3xx). This rules out an admin
   session, which could also read the mailbox in step 1.

Together: a `user`-role session for exactly that address, with the second
factor passed, no forced password change and no forced 2FA enrolment. Both
checks are read-only GETs (Mailcow's CSRF and UA checks in
`inc/sessions.inc.php` only affect POSTs). Anything else is refused
(`403 mailcow_session_required`), and an unreachable Mailcow fails closed
(`503`). Either way the sign-in page falls back to SOGo.

Where the bridge asks: `MAILCOW_URL`, default `https://mail.apsamo.com`
(resolved inside the container to the Docker host, so through the host's
Caddy, with full certificate verification). Mailcow's own
`https://127.0.0.1:8443` cannot be used: the bridge runs inside the container,
where 127.0.0.1 is the container itself, and Mailcow binds 8443 to the host's
loopback only (`HTTPS_BIND=127.0.0.1` in `setup-email.sh`).

The plugin **`apsamo-sso-only`** throws on SnappyMail's `json.before-login`
hook (and `json.before-accountsetup`), so its own JSON `Login` action can no
longer open a session with a bare password. `?Sso`, existing sessions and
"remember me" are untouched. The panel path keeps its HMAC (patch 04).

Note from the same Mailcow source: for 2FA accounts, Dovecot/Postfix logins
with the account password are denied ("TFA accounts use app passwords in mail
clients", `user_login()` with `is_internal`, called by
`data/conf/dovecot/auth/mailcowauth.php`). So the inbox cannot work for 2FA
accounts with their account password; the IMAP check below refuses them and
they land in SOGo, as before.

### M1: no loop back to the form

- The bridge logs in to IMAP (`AUTHENTICATE PLAIN` against `ssl://mail:993`,
  certificate verified) before minting a hash, in sign-in and panel mode. A
  credential SnappyMail would reject never becomes a hash
  (`401 imap_refused`), and the sign-in page goes to SOGo.
- If a hand-off still fails at `?Sso`, SnappyMail sends the browser to
  `https://mail.apsamo.com/?relogin=1`. The sign-in page stores the time of
  each hand-off in `sessionStorage` (`apsamo_inbox_handoff`). Back within 60 s
  means the inbox refused it: with a Mailcow session the page goes straight to
  SOGo (`/?classic=1`); without one it shows the form and uses SOGo for that
  page view.

### M2: sign-out ends both sessions

SnappyMail's sign-out goes to `custom_logout_link` =
`https://mail.apsamo.com/?signed_out=1`. There the sign-in page POSTs
`logout=1` to `/` (same origin) before enabling the form. Mailcow handles
`isset($_POST["logout"])` in `inc/sessions.inc.php` for every page, before its
CSRF check: it destroys the session (or ends a dual login). A third party can
link to `/?signed_out=1` and sign a user out (low impact, accepted).

### Flow A: sign-in page (`patches/01`)

```
browser @ mail.apsamo.com           Mailcow                 bridge (mail route)              inbox.apsamo.com
 POST / login_user,pass_user ─────►  302 accepted
 GET /?classic=1 ─────────────────►  302 signed in (no 2FA pending)
 POST /apsamo-inbox-sso {login,password}  (same-origin, MCSESSID) ──► Origin, Sec-Fetch-Site, rate limit,
                                                                     2FA gate (2 GETs to Mailcow), IMAP check
 ◄──────────────────────────────── {hash, ts, go_token, go} ──────────
 form POST go (mode=signin, hash, ts, go_token), Origin: https://mail.apsamo.com ─────────────► ?go: Origin,
                                                                                                token, once
                                                                     hop page ── POST ./?Sso ─► inbox session
```

- Admins and domain admins (no `@`) are not affected. 2FA-pending logins go to
  Mailcow's page and end in SOGo.
- Non-ASCII addresses are not handed off (they use SOGo; see "Addresses").
- If the bridge is missing or says no, the page does what it did before:
  `location.assign('/?classic=1')`, which lands in SOGo. Unpublishing the inbox
  is therefore a complete rollback for the sign-in page.
- On a normal visit the page asks `GET /apsamo-inbox-sso` where the inbox is,
  then `GET https://inbox…/apsamo-sso.php?status` (credentialed CORS, allowed
  for the mail origin only, returns one boolean). A live inbox session goes
  straight to the inbox; otherwise Mailcow's "already signed in" check runs.
  Both are skipped after `?relogin=1` / `?signed_out=1` (no loop).
- The hash travels only in POST bodies, never in a URL.

### Flow B: panel "Open webmail" (`patches/04`)

```
panel browser ── POST …/webmail-ticket (Bearer) ─► panel: owns mailbox? → ticket (30 s, single use)
panel browser ── GET …/webmail?t=ticket ─────────► panel: consume ticket, decrypt stored password
                                                    panel ──► http://127.0.0.1:8095/apsamo-sso.php
                                                              POST {email,password,ts,nonce,sig}, X-Apsamo-Panel: 1
                                                              sig = HMAC-SHA256(WEBMAIL_SSO_SECRET,
                                                                "apsamo-webmail-sso-v1\n{ts}\n{nonce}\n{email}\n{password}")
                                                              → IMAP check → {hash, ts, go_token}
panel browser ◄── HTML (Referrer-Policy: strict-origin): auto-POST mode=panel,hash,ts,go_token
                  to https://inbox.apsamo.com/apsamo-sso.php?go
browser ── POST ?go (Origin: panel origin) ─► hop page ── POST ./?Sso ─► inbox
```

- The password never passes through the browser; the browser carries a
  single-use, 10-second hash bound to the panel origin.
- Panel mode only on the loopback port, with a valid HMAC, timestamp within
  ±60 s and a never-seen nonce.
- If `WEBMAIL_SSO_SECRET`, `WEBMAIL_SSO_INTERNAL_URL` or `WEBMAIL_INBOX_URL`
  (https) is unset, the address is non-ASCII, or the bridge refuses,
  `requestInboxSsoHash()` returns `null` and the existing Mailcow form (SOGo)
  is used. The audit log records `target: inbox | sogo`.

### Addresses

ASCII only, on every path. The bridge refuses a non-ASCII address with
`400 non_ascii_address`; panel mode additionally requires the address already
in canonical form (trimmed, lower case), because it signs the exact bytes. The
panel and the sign-in page skip the inbox for such addresses. This removes
the signature mismatch between JavaScript's Unicode `toLowerCase()` and PHP's
ASCII-only `strtolower()`.

---

## 4. Install, rollout and rollback

Every step that changes the production server needs **explicit approval for
that step**. The scripts only prepare and check.

### Prerequisites

- `bash deploy/scripts/sync-mail-cert.sh` has run (Dovecot/Postfix serve the
  Let's Encrypt certificate for `mail.apsamo.com`; the webmail verifies it).
- Mailcow publishes 993, 465 and 4190 on the host (its default).
- `inbox.apsamo.com` resolves to the server (`dig +short inbox.apsamo.com`).
- The host firewall lets the container subnet reach `mail.apsamo.com:443`
  (Caddy). With ufw allowing 443 from anywhere, nothing to do.
- Recent Mailcow backup: `bash deploy/scripts/backup-mailcow.sh`.
- Optional: the panel's public origin. `install.sh` takes it from `APP_URL`
  (or `NEXT_PUBLIC_APP_URL`, `NEXTAUTH_URL`) in `/opt/apsamo/.env`, https only;
  set `PANEL_ORIGIN` otherwise.

### Rollout

| Phase | Action | Who sees what | Approval |
|---|---|---|---|
| **R0: dark install** | `sudo bash deploy/webmail/install.sh` | Nobody (loopback only). | Yes (server change) |
| **R1: private check** | `ssh -L 8095:127.0.0.1:8095 <server>`, then the tests below. | Only you. | No |
| **R2: publish the inbox host** | Mailcow → System → Configuration → Fail2ban → whitelist the address the R0 relay check printed for the webmail. Then `sudo bash deploy/webmail/install.sh --with-caddy`. | Anyone who opens `https://inbox.apsamo.com/`. The sign-in page still goes to SOGo until R3. | Yes (Caddy) |
| **R3: switch sign-in** | Apply `patches/01` and copy the page (`install -m 644 deploy/mail-login/index.html /srv/apsamo-mail-login/`). Apply `02` and `03` so regeneration keeps the routes. Apply `04`, deploy the panel, restart `apsamo-panel`. | Mailbox users land in the inbox. Admins unchanged. SOGo stays at `/SOGo/`. | Yes (production deploy) |
| **R4: settle** (2+ weeks) | Optional: point `WEBMAIL_HOSTNAME` at the sign-in page. Keep SOGo while anyone uses ActiveSync or CalDAV/CardDAV. | | Yes |

### What install.sh checks (and what to look at on the server)

**R0** (every run). Any failure rolls the run back automatically (first
install: container stopped; update: previous backup restored).

1. Preflight: Docker, ports, subnet, memory, **gid 82** on the host (if gid 82
   has members there, they could read `sso.json`; refused without `--force`),
   `WEBMAIL_DIR` under `/opt/`.
2. Container up, settings, plugin, wildcard domain.
3. Network: `MAIL_HOST` resolves to the Docker host gateway inside the
   container; `firewall.sh apply` (egress allow-list, optional SNAT), the
   systemd unit and the cron job are installed.
4. Health: bridge configured; signed-out visit redirected to
   `https://mail.apsamo.com/?relogin=1`; IMAP 993, SMTP 465, Sieve 4190 and
   Mailcow's `/user` reachable from the container with verified TLS.
5. **Relay check (H3).** From the container: unauthenticated `EHLO`,
   `MAIL FROM`, `RCPT TO:<relay-probe@example.com>` on 465 (and 587/25 if
   reachable, which the egress firewall should prevent). RCPT must be
   refused. Then the client address Postfix logged for that session (found by
   the unique HELO name in `docker logs` of `postfix-mailcow`) must be
   **outside** `postconf -h mynetworks`. Relay accepted, or the address inside
   mynetworks → rollback with guidance. Look at the printed lines:
   `465 refused 554`, `587 unreachable`, `25 unreachable`,
   `Postfix sees the webmail as <ip>, outside mynetworks`.
6. **Auth log (M4).** Mints a hash for a non-existent probe account, redeems it
   on the loopback port with `X-Real-IP: 203.0.113.77`, waits for
   `Auth failed: ip=203.0.113.77 user=apsamo-f2b-probe@…` in
   `data/_data_/_default_/logs/auth.log`, and runs
   `fail2ban-regex auth.log fail2ban/filter.d/apsamo-webmail.conf` (must match
   ≥ 1 line). This costs one failed IMAP login from the webmail's address in
   Mailcow's own fail2ban (it bans after 10 by default).

**R1** by hand (test mailbox). `http://localhost:8095/` redirects to the sign-in
page, which is expected now: the plugin refuses SnappyMail's own form. Test the
bridge directly instead:

```bash
curl -s http://127.0.0.1:8095/apsamo-sso.php?status          # {"ok":true,"configured":true,...}
sudo bash deploy/webmail/install.sh status                     # container, firewall, fail2ban, memory
sudo /opt/apsamo-webmail/firewall.sh status
docker exec apsamo-webmail curl -m 5 -sS https://example.com || echo "egress blocked (expected)"
```

**R2** (`--with-caddy`), through Caddy with local resolve; any failure restores
Caddy:

- `https://inbox.apsamo.com/apsamo-sso.php?status` answers (waits up to 90 s
  for the certificate);
- `https://mail.apsamo.com/` 200, `/SOGo/` and `/api/v1` still routed,
  `/mail/` → 308 to the inbox host;
- `GET /apsamo-inbox-sso` returns the inbox URL; `POST` without the headers
  is 403; `PUT` is 405;
- inbox `?admin`, `?/admin/`, `?ADMIN&x`, `/data/`, `/include.php`,
  `/snappymail/v/…/app/…`, `/.env` are 404; `?go` without an allowed Origin
  is 403; the Apsamo CSP header is present;
- **M4 through Caddy:** a probe sent with a forged `X-Real-IP: 198.51.100.23`
  must appear in `auth.log` as `ip=127.0.0.1` (the real peer), never as the
  forged address.

**Smoke test after R3** (test mailbox):

1. `https://mail.apsamo.com/` → sign in → `https://inbox.apsamo.com/`, Apsamo
   logo. `docker logs apsamo-webmail` shows no `signin refused`.
2. Wrong password → error on the sign-in page.
3. A test mailbox with 2FA: second factor on Mailcow's page → SOGo (the inbox
   needs app passwords for 2FA accounts, see H4).
4. Panel → Email → mailbox → **Open webmail** → inbox without a password
   prompt. Audit log `email.webmail.sso` shows `target: inbox`.
5. Sign out in the inbox → sign-in page; `https://mail.apsamo.com/user` now
   asks for a login (Mailcow session ended).
6. `/SOGo/`, `/admin/`, `/api/v1` and autodiscover behave as before.

### Rollback

| Situation | Command | Effect |
|---|---|---|
| Inbox misbehaves | `sudo bash deploy/webmail/install.sh rollback` | Both Caddy files become comment-only (validated reload). Sign-in page and panel fall back to SOGo by themselves. Container, data and firewall kept. |
| ...and stop it | `... rollback --stop` | Same, and frees the container's memory. |
| Remove the firewall rules | `sudo /opt/apsamo-webmail/firewall.sh remove && sudo systemctl disable apsamo-webmail-firewall` | Back to Docker's defaults for the container. |
| A config update broke it | `sudo bash deploy/webmail/install.sh restore /var/backups/apsamo-webmail/apsamo-webmail-<time>.tar.gz` | Restores files, settings, data, Caddy route files, unit and cron, re-applies the firewall, restarts. |
| Caddy is in a bad state | `cp /var/backups/apsamo-webmail/Caddyfile.<time> /etc/caddy/Caddyfile && caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy` | Caddyfile as it was before the run. |
| Undo the code changes | Revert patches 01–04, redeploy, re-copy `deploy/mail-login/index.html` to `/srv/apsamo-mail-login/`. | Exactly the previous behaviour. |

`restore` accepts only archives made of plain files and directories under the
webmail paths (`(/|$)`-anchored names, no `..`, no absolute paths, no symlinks
or hard links).

---

## 5. Relay check and SNAT (H3)

Docker masquerades container traffic that leaves for another bridge with that
bridge's gateway address. For Mailcow's network the gateway (e.g. 172.22.1.1)
is inside Mailcow's `mynetworks`, so Postfix could treat the webmail as a
trusted network and relay without login. Whether this happens depends on how
Docker carries the connection to the published port (DNAT or userland proxy);
it can only be confirmed on the server, which is why `install.sh` checks it on
every run and refuses to keep a trusted webmail.

If the check fails, re-run with `--snat-to <IPv4 of this host outside
mynetworks>` (usually the public IPv4). `firewall.sh` then adds
`iptables -t nat -I POSTROUTING 1 -s <subnet> -m conntrack --ctorigdst
<host gateway> -j SNAT --to-source <ip>` (tagged `apsamo-webmail-snat`). The
relay check runs again and must now log that address. If Postfix still logs
the Docker gateway, the userland proxy carries the connection and SNAT cannot
change it; the fix is then to narrow Mailcow's `mynetworks` (in
`data/conf/postfix/extra.cf`) so it excludes the gateway address, a Mailcow
change that needs its own approval. `--no-snat` removes the rule.

---

## 6. Security notes

**Isolation.** Own bridge network (`172.31.253.0/29`), not Mailcow's (which
reaches Redis, MySQL, Doveadm, Rspamd and is trusted by Postfix).
`cap_drop: ALL` plus the few capabilities the entrypoint needs,
`no-new-privileges`, memory/CPU/PID limits, port on loopback only, `/tmp` on
tmpfs.

**Egress allow-list (L5).** `firewall.sh` puts a jump for the container subnet
at the top of `DOCKER-USER` into `APSAMO-WEBMAIL-EGRESS`: established replies,
TCP to the host gateway on 993/465/4190/443 (original destination matched with
conntrack, since Docker DNATs those ports to Mailcow), DNS, then log
(rate-limited) and drop. Port 25, the internet and Mailcow's internal services
are unreachable. Traffic to host processes (Caddy on 443) uses INPUT and is
unaffected. Re-applied at boot and on every Docker restart by
`apsamo-webmail-firewall.service` (`PartOf=docker.service`). IPv4 only (the
container network has no IPv6).

**Container hardening (L5).** `read_only: true` is not the default because the
image's entrypoint (SnappyMail v3.2.0 `.docker/release/files/entrypoint.sh`)
edits `/etc/nginx/nginx.conf`, `/usr/local/etc/php-fpm.d/php-fpm.conf` and
writes `/usr/local/etc/php/conf.d/cookies.ini` on every start, and chowns the
data folder. `--read-only` is the opt-in variant: `install.sh` renders
`nginx.conf` and `php-fpm.conf` from the pinned image into
`/opt/apsamo-webmail/runtime/`, mounts them read-only, replaces the entrypoint
with `runtime/entrypoint-ro.sh` (creates `application.ini` on first start, then
supervisord), and adds tmpfs for `/tmp`, `/run`, `/var/lib/nginx`, `/var/log`.
Not yet run; try it in R1 and fall back with `--no-read-only`.

**TLS to Mailcow.** `verify_peer` and `verify_peer_name` on everywhere
(SnappyMail, bridge IMAP check, Mailcow session check). `extra_hosts` maps
`mail.apsamo.com` to the Docker host so the real certificate matches.

**CSP (inbox host).** SnappyMail sends its own policy (`HTTP/CSP.php`,
`Api::getCSP`): `default-src 'self' data:`, `script-src 'self' 'unsafe-eval'
'nonce-…'`, `img-src 'self' data: https: http:`, `style-src 'self'
'unsafe-inline'`, `connect-src 'self' data: keys.openpgp.org`, no
`frame-ancestors`, `object-src`, `form-action`. Caddy **adds** a second policy
(it does not replace SnappyMail's; browsers enforce both):
`default-src 'self' data:; script-src 'self' 'unsafe-eval' 'unsafe-inline';
style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src
'self'; object-src 'none'; base-uri 'self'; form-action 'self';
frame-ancestors 'none'`. Every source it allows is also allowed by
SnappyMail's policy, so it cannot block anything SnappyMail needs, while the
intersection drops plugins, framing, foreign form targets, `http:` images and
browser lookups at keys.openpgp.org. SnappyMail's nonce still governs inline
scripts. Other headers: HSTS, `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, `Permissions-Policy`, COOP `same-origin`.

**CSRF.** Sign-in mode: `?signin` only via the mail route (`X-Apsamo-Entry:
signin`, set by Caddy), `Content-Type: application/json`, `X-Apsamo-Signin: 1`
(forces a CORS preflight that is never answered), `Origin` equal to the mail
origin, `Sec-Fetch-Site: same-origin` when sent. Panel mode: HMAC, timestamp,
single-use nonce, loopback only. `?go`: H1 above. SnappyMail's own
`secfetch_allow` stays empty (default guard).

**Cookies.** SnappyMail: `Secure`, `SameSite=Strict`, path `/` on the inbox
host only. PHP sessions, if any: `SMSESSID`. Mailcow's `MCSESSID` stays on the
mail host; as defence in depth (L3) Caddy strips it from requests to the inbox
host with an anchored pattern (`(^|;\s*)MCSESSID=[^;]*`), in case it is ever
set for the parent domain.

**Client IP.** The image's nginx sets `REMOTE_ADDR` from `X-Real-IP`; Caddy
always overwrites `X-Real-IP` with the real peer (checked in R2).

**Rate limiting (L2).**
- Bridge: 30 hand-offs per 10 minutes per client, where a client is an IPv4
  address or an IPv6 **/64** (IPv4-mapped addresses count as IPv4). At most
  5000 limiter buckets: stale ones are pruned first; when still full, new
  clients are refused (existing ones keep working). Fails closed if its state
  cannot be written.
- SnappyMail: `fault_delay = 5` s on failed logins.
- fail2ban jail `apsamo-webmail`: 8 failures in 10 min → 1 h ban on 80/443,
  `logtimezone = UTC` to match the log.
- **Mailcow fail2ban whitelist** for the address Postfix/Dovecot see for the
  webmail (printed by the relay check), set by hand in R2, so one attacker
  cannot get the webmail banned for everyone.
- Not done: a Caddy `rate_limit` (third-party module).

**Unredeemed SSO entries (L2).** An SSO entry lives encrypted in SnappyMail's
file cache until redeemed. The bridge records where each one is (the file name
is a SHA-1 of the cache key; the hash itself is never stored) and the cron
job (`php apsamo-sso.php sweep`, every minute, uid 82) deletes entries older
than 60 s. SnappyMail's cache and the bridge's state are excluded from
backups.

**No password logging.** The bridge logs mode, outcome and IP only. SnappyMail
has `hide_passwords = On`; `auth.log` has ip, user, host, port. Hashes and
tokens travel only in POST bodies. The panel patch logs only `err.name`.

**Data and secrets.** `/opt/apsamo-webmail/data` is owned by uid 82, `750`.
`/etc/apsamo-webmail/sso.json` is `root:82 0640`; the panel `.env` holds
`WEBMAIL_SSO_SECRET` (`0600`, backed up before each change). All `.env`,
`ini` and `sso.json` writes go through a temporary file in the same directory
and `mv`, with owner and mode kept, and temporary files are removed on exit
(L4). Neither secret appears in the repository or in script output.

---

## 7. Secrets and variables (names only)

| Name | Where | Secret |
|---|---|---|
| `WEBMAIL_SSO_SECRET` | Panel `/opt/apsamo/.env`, and `secret` in `/etc/apsamo-webmail/sso.json` | **Yes** (64 hex, generated by `install.sh`) |
| `WEBMAIL_SSO_INTERNAL_URL` | Panel `.env` (`http://127.0.0.1:8095/apsamo-sso.php`) | No |
| `WEBMAIL_INBOX_URL` | Panel `.env` (`https://inbox.apsamo.com/`); the panel posts the hand-off to its `/apsamo-sso.php?go` | No |
| `MAIL_HOST`, `INBOX_HOST`, `MAILCOW_URL`, `PANEL_ORIGIN`, `WEBMAIL_PORT`, `WEBMAIL_SUBNET`, `HOST_GATEWAY_IP`, `EGRESS_FIREWALL`, `EGRESS_TCP_PORTS`, `SNAT_TO`, `READ_ONLY_ROOTFS`, `MEM_LIMIT`, `CPU_LIMIT`, `PHP_MAX_CHILDREN`, `PHP_MEMORY_LIMIT`, `UPLOAD_MAX_SIZE`, `TZ` | `/opt/apsamo-webmail/.env` | No |
| `MAIL_SERVER_HOSTNAME`, `APP_URL` | Panel `.env` (existing; defaults for `MAIL_HOST` and `PANEL_ORIGIN`) | No |

---

## 8. Operations

- **Health:** `install.sh status` (container, bridge, Caddy imports, firewall,
  fail2ban, memory). Logs: `docker logs apsamo-webmail` (bridge refusals are
  `[apsamo-sso] … refused: …`) and `data/_data_/_default_/logs/auth.log`.
- **Memory:** 320 MB cap; php-fpm 6 workers (ondemand). `docker stats`.
- **Backups:** each `install.sh` run makes a tarball in
  `/var/backups/apsamo-webmail` (newest 10 kept). Include that folder and
  `/opt/apsamo-webmail/data` (minus `_data_/_default_/cache`) in the nightly
  off-server backup. Test a restore once: `install.sh restore <tarball>`, then
  `install.sh status`.
- **Upgrading SnappyMail:** read the release notes; change tag and index
  digest in `docker-compose.yml`; check that the `application.overrides.ini`
  keys, `default.json` fields, the `json.before-login` hook, the SSO cache key
  (`KeyPathHelper::SsoCacherKey`) and the entrypoint's edited files are
  unchanged; re-run `install.sh` (backs up, checks, rolls back on failure).
- **Upgrading Mailcow:** re-check the two endpoints of the 2FA gate (section
  3, H4) in its release notes; R0 health and the R3 smoke test cover them.
- **Watch:** SnappyMail security advisories (`the-djmaze/snappymail`).

---

## 9. What was and was not verified

Verified on the development machine (Windows, PHP 8.5, Node 24; no Docker,
Caddy, fail2ban, iptables or shellcheck):

- `php -l` on the bridge and the plugin; `bash -n` on `install.sh` and
  `firewall.sh`, `sh -n` on `runtime/entrypoint-ro.sh`.
- **Bridge, 47 black-box tests** against stub SnappyMail, a stub Mailcow
  (`/api/v1/get/mailbox/…` and `/user` behaving as 2026-11b does) and a stub
  IMAP server: H4 (completed session ok; no session, second factor pending,
  forced password change, admin session, other mailbox, malformed cookie all
  refused, and none of them reached IMAP); M1 (IMAP refusal → 401 in both
  modes); H1 (missing/`null`/wrong Origin, sign-in hash from the panel
  origin, mode relabelling, tampered hash, missing token, replay, expiry,
  wrong entry route); panel HMAC, nonce replay, skew, canonical and
  non-ASCII addresses; `?info`, status CORS; rate limit 429. Plus 13 unit
  tests (IPv6 /64 and IPv4-mapped bucketing, address normalisation).
- **Against the real SnappyMail v3.2.0 source** run under PHP's built-in
  server: the plugin refuses JSON `Login` (no IMAP contact; with the plugin
  off the same request logs in); the overrides apply cleanly with
  `install.sh`'s `ini_set` to a freshly generated `application.ini`; the
  bridge's hash is redeemed by the real `?Sso`, the session exists afterwards,
  and the computed SSO cache path is correct (file present after minting,
  gone after redemption); the sweep deletes aged entries and refuses a marker
  pointing outside the cache; `f2b-probe` + `?Sso` writes the configured
  `auth.log` line, which the fail2ban `failregex` matches.
- **Browser end to end** (built-in browser, two origins
  `mail.localhost`/`inbox.localhost`, real SnappyMail and bridge, Mailcow
  stand-in): sign in → Mailcow → `/apsamo-inbox-sso` → `?go` arrived with
  `Origin: http://mail.localhost:18100` (so `strict-origin` keeps the Origin) →
  `?Sso` → signed in. Inbox sign-out link → Mailcow `logout` POST, form shown.
  Mailcow-accepted but IMAP-refused password → SOGo. Bounce marker + Mailcow
  session → SOGo; `?relogin=1` without marker → form, no loop. Not covered
  there: the "already signed in to the inbox" redirect, because
  `*.localhost` hosts are cross-site to each other and SameSite=Strict
  cookies were not sent (in production mail/inbox are same-site).
- Panel signature: Node-signed requests (as in patch 04, Unicode password
  included) verify in the PHP bridge.
- `install.sh` helpers: `WEBMAIL_DIR`/`BACKUP_DIR` validation (12 bad values
  refused), `ip_in_cidr`, atomic `env_write`, both Caddy imports (idempotent,
  mail import first in the mail block, site import once at top level, exit 3
  without a mail block), template rendering, `restore` archive validation
  (good archive passes; outside path, `..`, symlink and hard link refused),
  the relay probe against a stub SMTP (refused → exit 0, relay → exit 3), and
  the Postfix log address extraction.
- Patches: all four dry-run with `patch -p1 --binary --dry-run` against the
  current files (CRLF kept for the `.ts` files). Patched `webmail-sso.ts`,
  `route.ts` and `proxy.ts` type-check with the project's strict `tsconfig` in
  a temporary copy (a deliberate type error was caught, so the check is live).

**Not executed (server only):** `docker compose` and the real image (incl. the
`cap_drop` set and the read-only variant), `caddy validate` of both templates
(the `expression`, `path_regexp`, `header_up` regex replacement and
`+Content-Security-Policy` syntax are unvalidated), the ACME certificate for
the inbox host, `firewall.sh` with real iptables/DOCKER-USER, the relay check
against real Postfix (H3: which address Postfix logs and whether SNAT changes
it), `fail2ban-regex` and the jail on the real log (M4), the 2FA gate against
real Mailcow 2026-11b, Mailcow's logout through the real `/`, and `install.sh`
as a whole. All of these run first in R0–R2, where the health checks and
automatic rollback apply.
