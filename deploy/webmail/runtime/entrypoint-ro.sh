#!/bin/sh
# Apsamo Mail inbox: entrypoint for the read-only root file system variant
# (docker-compose.readonly.yml, install.sh --read-only). Opt-in and not yet
# run on the server.
#
# The image's /entrypoint.sh (SnappyMail v3.2.0, .docker/release/files)
# rewrites files in the image on every start: sed -i on /etc/nginx/nginx.conf
# and /usr/local/etc/php-fpm.d/php-fpm.conf (upload and memory limits, IPv6
# listen), a new /usr/local/etc/php/conf.d/cookies.ini, and chown/chmod of the
# data folder. None of that works with read_only: true. Here those files are
# rendered by install.sh and mounted read-only, the cookie settings come from
# zz-apsamo.ini, and install.sh owns the data folder permissions. The
# logging settings the image's sed applies to application.ini are in
# config/application.overrides.ini instead. What remains:
set -eu

CFG=/var/lib/snappymail/_data_/_default_/configs/application.ini
if [ ! -f "$CFG" ]; then
    # First start: let SnappyMail create its data folder and application.ini.
    if ! su www-data -s /bin/sh -c 'php /snappymail/index.php' > /tmp/apsamo-init.out 2>&1; then
        cat /tmp/apsamo-init.out
        exit 1
    fi
fi

exec /usr/bin/supervisord -c /supervisor.conf --pidfile /run/supervisord.pid
