# ── Apsamo Mail inbox (SnappyMail) on its own origin: https://__INBOX_HOST__/ ──
# Written to /etc/caddy/apsamo-inbox-site.caddy by deploy/webmail/install.sh
# and pulled in at the TOP LEVEL of the Caddyfile (outside every site block):
#     import /etc/caddy/apsamo-inbox-site.caddy
# proxy.ts / setup-email.sh emit that line (deploy/webmail/patches/02, 03).
# Rollback (install.sh rollback) replaces this file with a comment-only file,
# so the import stays valid and the host simply stops being served.
#
# Why its own origin: on mail.apsamo.com the inbox would share an origin with
# Mailcow's admin UI and the sign-in page. Any script bug in either would
# reach the other's cookies and pages. Here nothing but SnappyMail runs, and
# Mailcow's session cookie (host-only, on mail.apsamo.com) is never sent.
#
# Allowlist (M3): only these reach the container; everything else is 404.
#   /                     SnappyMail (JSON API ?/Json/, ?Sso, ?/Raw/, ...)
#   /index.php            the same entry point
#   /apsamo-sso.php       bridge: ?status and the ?go hop (X-Apsamo-Entry: inbox)
#   /themes/Apsamo/*      the Apsamo theme (logo, icon)
#   /snappymail/v/<version>/static/*, /snappymail/v/<version>/themes/*
#                         SnappyMail's static assets
# Refused before that: ?admin in any spelling (L1) and methods other than
# GET, HEAD and POST.

(apsamo_inbox_upstream) {
	reverse_proxy 127.0.0.1:__WEBMAIL_PORT__ {
		header_up Host {host}
		# The image's nginx takes REMOTE_ADDR from X-Real-IP. Always
		# overwrite it with the real peer so a client cannot pick its own
		# address (rate limits, auth.log and fail2ban depend on it).
		header_up X-Real-IP {remote_host}
		header_up X-Forwarded-Proto https
		# Tells the bridge which public route this is; a client value is
		# overwritten. Only "inbox" is ever sent from this host.
		header_up X-Apsamo-Entry inbox
		header_up -X-Apsamo-Panel
		header_up -X-Apsamo-Signin
		# Defence in depth (L3): Mailcow's cookie is host-only on the mail
		# host and never sent here; should it ever be set for the parent
		# domain, it still never reaches the webmail. Anchored on a cookie
		# boundary, so a cookie merely ending in "MCSESSID" is left alone.
		header_up Cookie "(^|;\s*)MCSESSID=[^;]*" "$1"
		transport http {
			read_timeout 300s
			write_timeout 300s
		}
	}
}

__INBOX_HOST__ {
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
		Cross-Origin-Opener-Policy "same-origin"
		# A second CSP, added to the one SnappyMail sends (it is not replaced).
		# Browsers enforce both, so the effective policy is their
		# intersection: SnappyMail's nonce-based script-src still applies,
		# and this one adds what SnappyMail's lacks (no plugins, no framing,
		# forms and <base> limited to this origin, no http: images, no
		# third-party fetches). Everything here is allowed by SnappyMail's own
		# policy (HTTP/CSP.php + Api::getCSP, v3.2.0), so it cannot block
		# something SnappyMail needs. connect-src drops keys.openpgp.org:
		# public key-server lookups from the browser are disabled.
		+Content-Security-Policy "default-src 'self' data:; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
		-Server
		-X-Powered-By
	}

	@apsamo_inbox_admin expression `{http.request.uri.query}.matches("(?i)^[[:space:]/]*admin([/&]|$)")`
	handle @apsamo_inbox_admin {
		respond 404
	}

	@apsamo_inbox_method not method GET HEAD POST
	handle @apsamo_inbox_method {
		respond 405
	}

	@apsamo_inbox_app path / /index.php /apsamo-sso.php /themes/Apsamo/*
	handle @apsamo_inbox_app {
		import apsamo_inbox_upstream
	}

	@apsamo_inbox_assets path_regexp ^/snappymail/v/[0-9]+(\.[0-9]+)*/(static|themes)/
	handle @apsamo_inbox_assets {
		import apsamo_inbox_upstream
	}

	handle {
		respond 404
	}
}
