# Apsamo Mail inbox (deploy/webmail/install.sh). Every minute: delete SSO
# cache entries that were never redeemed (older than 60 s), and stale
# rate-limit / nonce files. Runs as uid 82 (www-data in the container).
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
* * * * * root docker exec -u 82:82 __CONTAINER__ php /snappymail/apsamo-sso.php sweep >/dev/null 2>&1
