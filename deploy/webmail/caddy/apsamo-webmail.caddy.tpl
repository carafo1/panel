# ── Apsamo Mail inbox: routes on the mail host https://__MAIL_HOST__/ ──
# Written to /etc/caddy/apsamo-webmail.caddy by deploy/webmail/install.sh and
# pulled INTO the mail host's site block with:
#     import /etc/caddy/apsamo-webmail.caddy
# (proxy.ts / setup-email.sh emit that line; see deploy/webmail/README.md).
# The inbox itself is a separate site, https://__INBOX_HOST__/
# (/etc/caddy/apsamo-inbox-site.caddy, imported at the top level).
# Rollback (install.sh rollback) replaces this file with a comment-only file,
# so the import stays valid and everything falls back to Mailcow/SOGo.
#
# Only two things are added on the mail host:
#   /mail, /mail/*        308 to the inbox host (old links and bookmarks)
#   /apsamo-inbox-sso     the bridge's sign-in mode (POST; GET only says where
#                         the inbox lives). It is on the
#                         mail origin on purpose: the browser sends Mailcow's
#                         session cookie (MCSESSID) here, and only here, so the
#                         bridge can confirm a completed (2FA-passed) Mailcow
#                         session before it mints an inbox hash.
# Everything else (GET / sign-in page, /apsamo-login/*, POST / and the rest
# of Mailcow, /SOGo/*, /api/v1/*, autodiscover) is untouched and still
# reaches the handlers that follow in the site block.

@apsamo_inbox_moved {
	host __MAIL_HOST__
	path /mail /mail/*
}
redir @apsamo_inbox_moved https://__INBOX_HOST__/ 308

@apsamo_inbox_signin {
	host __MAIL_HOST__
	path /apsamo-inbox-sso
}
handle @apsamo_inbox_signin {
	@apsamo_inbox_signin_method not method GET HEAD POST
	respond @apsamo_inbox_signin_method 405

	# Fixed targets and queries: nothing from the client's URL reaches PHP.
	# GET -> where the inbox lives ({"inbox":"https://__INBOX_HOST__/"}),
	# POST -> sign-in mode (credentials + Mailcow session -> hash).
	@apsamo_inbox_signin_get method GET HEAD
	rewrite @apsamo_inbox_signin_get /apsamo-sso.php?info
	@apsamo_inbox_signin_post method POST
	rewrite @apsamo_inbox_signin_post /apsamo-sso.php?signin

	header {
		Cache-Control "no-store"
		X-Content-Type-Options "nosniff"
		-Server
		-X-Powered-By
	}

	reverse_proxy 127.0.0.1:__WEBMAIL_PORT__ {
		header_up Host {host}
		# Real peer address, never the client's (rate limit, logs).
		header_up X-Real-IP {remote_host}
		header_up X-Forwarded-Proto https
		# The bridge accepts sign-in mode only with this value, which only
		# this route sets (client values are overwritten).
		header_up X-Apsamo-Entry signin
		header_up -X-Apsamo-Panel
		transport http {
			read_timeout 30s
			write_timeout 30s
		}
	}
}
