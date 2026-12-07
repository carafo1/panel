<?php
/**
 * Apsamo Mail SSO bridge for SnappyMail
 * =====================================
 *
 * Mounted read-only at /snappymail/apsamo-sso.php. It turns a credential that
 * was already checked into a SnappyMail session, using SnappyMail's supported
 * pre-auth API:
 *
 *   \RainLoop\Api::CreateUserSsoHash($email, $password)  ->  40-char hash
 *   POST ./?Sso  with  hash=<hash>                         ->  signed in, 302 ./
 *
 * SnappyMail keeps the credential encrypted under that hash in its cache,
 * accepts it for 10 seconds and deletes it on first use (ServiceSso in
 * RainLoop/ServiceActions.php, v3.2.0).
 *
 * Hosts (see deploy/webmail/README.md, "Path layout"):
 *
 *   https://<inbox host>/                 SnappyMail itself (own origin)
 *   https://<inbox host>/apsamo-sso.php   ?status, ?go           (Caddy sets X-Apsamo-Entry: inbox)
 *   https://<mail host>/apsamo-inbox-sso  sign-in mode           (Caddy sets X-Apsamo-Entry: signin)
 *   http://127.0.0.1:<port>/apsamo-sso.php  panel mode           (loopback only, no X-Real-IP)
 *
 * Modes (everything else is 404 / 405):
 *
 *   GET  ?info, entry "signin"                           (the sign-in page)
 *        {"inbox":"https://<inbox host>/"}: where the inbox lives.
 *
 *   GET  ?status
 *        {"ok","configured","signedIn"}. Health check. Answers CORS for the
 *        mail origin only, so the sign-in page can skip the form when an
 *        inbox session already exists (it learns one boolean, nothing else).
 *
 *   POST  ?signin, JSON, X-Apsamo-Signin: 1, entry "signin"   (the sign-in page)
 *        {"login","password"} -> {"hash","ts","go_token","go"}.
 *        Origin must be the mail origin, Sec-Fetch-Site (when sent)
 *        same-origin, and the custom header forces a CORS preflight for any
 *        other origin, which is never answered. Before a hash is minted:
 *          1. 2FA gate (H4): the browser's Mailcow session (MCSESSID, which
 *             only this mail-origin route receives) must be a COMPLETED
 *             mailbox-user session for the same address. A session that is
 *             still at the second factor, at a forced password change or at
 *             forced 2FA enrolment is refused (README, "2FA gate").
 *          2. IMAP check (M1): the same credential must log in to IMAP, so a
 *             hash is never handed out that SnappyMail would then reject.
 *
 *   POST  JSON, X-Apsamo-Panel: 1, loopback only          (the panel, server side)
 *        {"email","password","ts","nonce","sig"} -> {"hash","ts","go_token","go"}.
 *        HMAC-SHA256 with the shared secret, timestamp within 60 s, nonce
 *        never seen before, then the same IMAP check.
 *
 *   POST  ?go, entry "inbox", form fields hash, ts, go_token, mode   (browser hop)
 *        H1: Origin must be exactly the origin that the mode belongs to
 *        (signin -> mail origin, panel -> panel origin; a missing or "null"
 *        Origin is refused), and go_token must be
 *        HMAC(secret, "apsamo-webmail-go-v1\n{mode}\n{ts}\n{hash}") issued with
 *        the hash, used once, within APSAMO_GO_TTL seconds. Answers a tiny
 *        page that posts the hash to ./?Sso from the inbox origin (SnappyMail
 *        refuses service URLs whose Sec-Fetch-Site is not same-origin/none).
 *
 * CLI (inside the container, as uid 82):
 *   php apsamo-sso.php sweep       remove unredeemed SSO cache entries older
 *                                  than 60 s and stale limiter/nonce files
 *                                  (cron, installed by install.sh)
 *   php apsamo-sso.php f2b-probe   mint a hash for a non-existent probe
 *                                  account with a random password (used by
 *                                  install.sh to test auth.log + fail2ban)
 *
 * Addresses: ASCII only. A non-ASCII address is refused with
 * "non_ascii_address" on every path, so the panel's signature, the bridge and
 * Mailcow never normalise the same address differently.
 *
 * Never logged: passwords, hashes, tokens, signatures, session ids, bodies.
 */

declare(strict_types=1);

const APSAMO_RL_MAX       = 30;    // hand-offs per client (IPv4 address or IPv6 /64) ...
const APSAMO_RL_WINDOW    = 600;   // ... per 10 minutes
const APSAMO_RL_FILES_MAX = 5000;  // cap on limiter buckets (one small file each)
const APSAMO_PANEL_SKEW   = 60;    // seconds a panel request stays valid
const APSAMO_GO_TTL       = 20;    // seconds between minting a hash and ?go (the hash itself lives 10 s)
const APSAMO_SSO_KEEP     = 60;    // unredeemed SSO cache entries are removed after this many seconds
const APSAMO_MAX_BODY     = 8192;
const APSAMO_HTTP_TIMEOUT = 5;     // seconds, Mailcow session check
const APSAMO_IMAP_TIMEOUT = 10;    // seconds, IMAP check

// Test hooks: php-fpm clears the environment (clear_env), so in the
// container these always fall back to the fixed paths.
\define('APSAMO_CONFIG_FILE', (string) (\getenv('APSAMO_SSO_CONFIG') ?: '/run/apsamo/sso.json'));
\define('APSAMO_STATE_DIR', (string) (\getenv('APSAMO_SSO_STATE') ?: '/var/lib/snappymail/apsamo-sso'));

// ── Responses ──────────────────────────────────────────────────────────────

function apsamo_base_headers(): void
{
	if (\PHP_SAPI === 'cli') {
		return;
	}
	\header('Cache-Control: no-store, no-cache, must-revalidate, private');
	\header('Pragma: no-cache');
	\header('Referrer-Policy: no-referrer');
	\header('X-Content-Type-Options: nosniff');
	\header('X-Frame-Options: DENY');
	\header('X-Robots-Tag: noindex, nofollow');
}

function apsamo_json(int $status, array $body): never
{
	\http_response_code($status);
	\header('Content-Type: application/json; charset=utf-8');
	echo \json_encode($body, JSON_UNESCAPED_SLASHES);
	exit;
}

function apsamo_log(string $message): void
{
	// php-fpm stderr -> `docker logs apsamo-webmail`.
	\error_log('[apsamo-sso] ' . $message);
}

// ── Configuration (generated on the server by install.sh) ─────────────────

function apsamo_config(): array
{
	static $cfg = null;
	if (null === $cfg) {
		$cfg = [];
		$raw = @\file_get_contents(APSAMO_CONFIG_FILE);
		if (false !== $raw) {
			$data = \json_decode($raw, true);
			if (\is_array($data)) {
				$cfg = $data;
			}
		}
	}
	return $cfg;
}

function apsamo_cfg_origin(string $key): string
{
	$o = apsamo_config()[$key] ?? '';
	if (!\is_string($o)) {
		return '';
	}
	$o = \rtrim($o, '/');
	return \preg_match('#^https?://[a-z0-9.-]+(:[0-9]{1,5})?$#', $o) ? $o : '';
}

/** Mail origin: the Apsamo sign-in page and Mailcow (https://mail.apsamo.com). */
function apsamo_mail_origin(): string { return apsamo_cfg_origin('origin'); }
/** Inbox origin: SnappyMail (https://inbox.apsamo.com). */
function apsamo_inbox_origin(): string { return apsamo_cfg_origin('inbox_origin'); }
/** Panel origin, the only other origin allowed to start ?go (panel mode). */
function apsamo_panel_origin(): string { return apsamo_cfg_origin('panel_origin'); }

function apsamo_secret(): string
{
	$s = apsamo_config()['secret'] ?? '';
	return (\is_string($s) && \strlen($s) >= 32) ? $s : '';
}

/** Base URL used for the Mailcow session check (README, "2FA gate"). */
function apsamo_mailcow_url(): string
{
	return apsamo_cfg_origin('mailcow_url');
}

/** IMAP endpoint for the credential check, e.g. ssl://mail.apsamo.com:993. */
function apsamo_imap_endpoint(): array
{
	$u = apsamo_config()['imap'] ?? '';
	if (!\is_string($u) || !\preg_match('#^(ssl|tcp)://([a-z0-9.-]+):([0-9]{1,5})$#', $u, $m)) {
		return [];
	}
	return ['url' => $u, 'tls' => 'ssl' === $m[1], 'host' => $m[2]];
}

// ── Request helpers ────────────────────────────────────────────────────────

function apsamo_client_ip(): string
{
	// The image's nginx sets REMOTE_ADDR from X-Real-IP; Caddy overwrites
	// X-Real-IP with the real peer address, so a client cannot choose it.
	$ip = (string) ($_SERVER['REMOTE_ADDR'] ?? '');
	return \filter_var($ip, FILTER_VALIDATE_IP) ? $ip : 'unknown';
}

/** Rate-limit bucket: the IPv4 address, or the /64 of an IPv6 address. */
function apsamo_client_bucket(): string
{
	$ip = apsamo_client_ip();
	if (!\filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
		return $ip;
	}
	$bin = (string) \inet_pton($ip);
	// IPv4-mapped (::ffff:a.b.c.d): bucket by the IPv4 address.
	if (16 === \strlen($bin) && \str_repeat("\0", 10) . "\xff\xff" === \substr($bin, 0, 12)) {
		return (string) \inet_ntop(\substr($bin, 12));
	}
	return \bin2hex(\substr($bin, 0, 8)) . '::/64';
}

function apsamo_via_proxy(): bool
{
	return isset($_SERVER['HTTP_X_REAL_IP']) && '' !== $_SERVER['HTTP_X_REAL_IP'];
}

/** Which public route the request came through: "signin", "inbox" or "" (loopback). */
function apsamo_entry(): string
{
	if (!apsamo_via_proxy()) {
		return '';
	}
	$e = (string) ($_SERVER['HTTP_X_APSAMO_ENTRY'] ?? '');
	return \in_array($e, ['signin', 'inbox'], true) ? $e : 'unknown';
}

function apsamo_json_body(): array
{
	$type = \strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? ''));
	if (!\str_starts_with($type, 'application/json')) {
		apsamo_json(415, ['error' => 'unsupported_media_type']);
	}
	$raw = (string) \file_get_contents('php://input', false, null, 0, APSAMO_MAX_BODY + 1);
	if (\strlen($raw) > APSAMO_MAX_BODY) {
		apsamo_json(413, ['error' => 'too_large']);
	}
	$data = \json_decode($raw, true);
	if (!\is_array($data)) {
		apsamo_json(400, ['error' => 'bad_request']);
	}
	return $data;
}

/**
 * Mailbox address check. ASCII only: '' for anything unusable, null for a
 * non-ASCII address (refused with its own error so the caller can tell).
 * With $canonical the value must already be lower-case and trimmed (panel
 * mode signs the exact bytes, so nothing may be changed after signing).
 */
function apsamo_clean_login(mixed $v, bool $canonical = false): ?string
{
	if (!\is_string($v) || \strlen($v) > 254) {
		return '';
	}
	if (\preg_match('/[^\x00-\x7f]/', $v)) {
		return null;
	}
	$norm = \strtolower(\trim($v));
	if ($canonical && $norm !== $v) {
		return '';
	}
	if (\preg_match('/[\x00-\x20\x7f"\\\\]/', $norm)) {
		return '';
	}
	return \preg_match('/^[a-z0-9!#$%&\'*+\/=?^_`{|}~.-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/', $norm)
		? $norm : '';
}

/** The password, or '' when unusable. Line breaks / NUL are never valid. */
function apsamo_clean_password(mixed $v): string
{
	if (!\is_string($v) || '' === $v || \strlen($v) > 1024) {
		return '';
	}
	return \preg_match('/[\x00\r\n]/', $v) ? '' : $v;
}

// ── State: rate limits, nonces, SSO cache markers (inside the data volume) ─

function apsamo_state_dir(string $sub): string
{
	$dir = APSAMO_STATE_DIR . '/' . $sub;
	if (!\is_dir($dir) && !@\mkdir($dir, 0700, true) && !\is_dir($dir)) {
		apsamo_log('state directory not writable');
		apsamo_json(503, ['error' => 'unavailable']);
	}
	return $dir;
}

/** Delete files in $dir older than $age seconds. */
function apsamo_prune(string $dir, int $age): void
{
	$now = \time();
	foreach ((array) \glob($dir . '/*') as $f) {
		if (\is_string($f) && \is_file($f) && (int) @\filemtime($f) < $now - $age) {
			@\unlink($f);
		}
	}
}

/** Sliding-window limiter. Fails closed if the state cannot be written. */
function apsamo_rate_ok(string $bucket): bool
{
	$dir = apsamo_state_dir('rl');
	$file = $dir . '/' . \hash('sha256', $bucket);
	if (!\is_file($file)) {
		// Cap the number of buckets: prune stale ones first; if it is still
		// full, refuse new buckets (existing clients keep working).
		$count = \count((array) \glob($dir . '/*'));
		if ($count >= APSAMO_RL_FILES_MAX) {
			apsamo_prune($dir, APSAMO_RL_WINDOW);
			if (\count((array) \glob($dir . '/*')) >= APSAMO_RL_FILES_MAX) {
				apsamo_log('rate-limit bucket cap reached');
				return false;
			}
		}
	}
	$fh = @\fopen($file, 'c+');
	if (!$fh) {
		apsamo_log('rate-limit file not writable');
		apsamo_json(503, ['error' => 'unavailable']);
	}
	\flock($fh, LOCK_EX);
	$now = \time();
	$hits = \json_decode((string) \stream_get_contents($fh), true);
	$hits = \is_array($hits) ? $hits : [];
	$hits = \array_values(\array_filter($hits, static fn ($t) => \is_int($t) && $t > $now - APSAMO_RL_WINDOW));
	$ok = \count($hits) < APSAMO_RL_MAX;
	if ($ok) {
		$hits[] = $now;
	}
	\ftruncate($fh, 0);
	\rewind($fh);
	\fwrite($fh, \json_encode($hits));
	\fflush($fh);
	\flock($fh, LOCK_UN);
	\fclose($fh);
	return $ok;
}

/** True the first time a value is seen, false on any replay. */
function apsamo_once(string $kind, string $value): bool
{
	$dir = apsamo_state_dir('once');
	$fh = @\fopen($dir . '/' . \hash('sha256', $kind . '|' . $value), 'x');
	if (!$fh) {
		return false;
	}
	\fclose($fh);
	return true;
}

/** Housekeeping, also run every minute by cron (php apsamo-sso.php sweep). */
function apsamo_sweep(): void
{
	if (\is_dir(APSAMO_STATE_DIR . '/rl')) {
		apsamo_prune(APSAMO_STATE_DIR . '/rl', APSAMO_RL_WINDOW);
	}
	if (\is_dir(APSAMO_STATE_DIR . '/once')) {
		apsamo_prune(APSAMO_STATE_DIR . '/once', 4 * APSAMO_PANEL_SKEW);
	}
	$dir = APSAMO_STATE_DIR . '/sso';
	if (!\is_dir($dir)) {
		return;
	}
	$now = \time();
	foreach ((array) \glob($dir . '/*') as $marker) {
		if (!\is_string($marker) || !\is_file($marker) || (int) @\filemtime($marker) >= $now - APSAMO_SSO_KEEP) {
			continue;
		}
		$target = \trim((string) @\file_get_contents($marker));
		// The marker holds the cache file path; it must be a cache file whose
		// name equals the marker name (both are a SHA-1, never the hash).
		if ('' !== $target && \basename($target) === \basename($marker)
			&& \preg_match('#/cache/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{40}$#', $target) && \is_file($target)) {
			@\unlink($target);
		}
		@\unlink($marker);
	}
}

function apsamo_maybe_sweep(): void
{
	if (1 === \random_int(1, 25)) {
		apsamo_sweep();
	}
}

// ── SnappyMail ─────────────────────────────────────────────────────────────

function apsamo_snappymail(): void
{
	static $loaded = false;
	if (!$loaded) {
		// Boot SnappyMail as a library: no routing, no output.
		$_ENV['SNAPPYMAIL_INCLUDE_AS_API'] = true;
		require __DIR__ . '/index.php';
		$loaded = true;
	}
}

/**
 * Path of the file cache entry SnappyMail writes for an SSO hash
 * (MailSo\Cache\Drivers\File::generateCachedFileName with the key from
 * KeyPathHelper::SsoCacherKey and the cache index, v3.2.0). Only the SHA-1
 * of the key is in the path; the hash itself cannot be recovered from it.
 */
function apsamo_sso_cache_file(string $hash): string
{
	try {
		$cfg = \RainLoop\Api::Config();
		$index = (string) $cfg->Get('cache', 'fast_cache_index', '');
		$key = \RainLoop\KeyPathHelper::SsoCacherKey($hash) . (\strlen($index) ? "\x0" . $index : '');
		$folder = \trim((string) $cfg->Get('cache', 'path', '')) ?: (\defined('APP_PRIVATE_DATA') ? APP_PRIVATE_DATA . 'cache' : '');
	} catch (\Throwable $e) {
		return '';
	}
	if ('' === $folder) {
		return '';
	}
	$s = \sha1($key);
	return \rtrim($folder, '\\/') . '/' . \substr($s, 0, 2) . '/' . \substr($s, 2, 2) . '/' . $s;
}

/** Mint a hash and the go_token that binds it to $mode (H1). */
function apsamo_issue(string $mode, string $email, string $password): array
{
	apsamo_snappymail();
	try {
		$hash = \RainLoop\Api::CreateUserSsoHash($email, $password);
	} catch (\Throwable $e) {
		apsamo_log('could not create SSO hash: ' . \get_class($e));
		$hash = null;
	}
	if (!\is_string($hash) || !\preg_match('/^[a-f0-9]{40}$/', $hash)) {
		apsamo_json(500, ['error' => 'sso_unavailable']);
	}
	// L2: remember where the encrypted entry lives so it can be removed if it
	// is never redeemed (it is useless after 10 s but would stay on disk).
	$file = apsamo_sso_cache_file($hash);
	if ('' !== $file && \is_file($file)) {
		@\file_put_contents(apsamo_state_dir('sso') . '/' . \basename($file), $file);
	}
	$ts = \time();
	return [
		'hash' => $hash,
		'ts' => $ts,
		'go_token' => apsamo_go_token($mode, $ts, $hash),
		'go' => apsamo_inbox_origin() . '/apsamo-sso.php?go',
	];
}

function apsamo_go_token(string $mode, int $ts, string $hash): string
{
	return \hash_hmac('sha256', "apsamo-webmail-go-v1\n{$mode}\n{$ts}\n{$hash}", apsamo_secret());
}

// ── Checks before a hash is minted ─────────────────────────────────────────

/** Minimal HTTP GET (no redirects followed). [status, body] or null on failure. */
function apsamo_http_get(string $url, array $headers): ?array
{
	$ctx = \stream_context_create([
		'http' => [
			'method' => 'GET',
			'header' => \implode("\r\n", \array_merge($headers, ['Connection: close'])),
			'follow_location' => 0,
			'max_redirects' => 0,
			'ignore_errors' => true,
			'timeout' => APSAMO_HTTP_TIMEOUT,
			'protocol_version' => 1.0,
		],
		'ssl' => [
			'verify_peer' => true,
			'verify_peer_name' => true,
			'allow_self_signed' => false,
			'SNI_enabled' => true,
		],
	]);
	$body = @\file_get_contents($url, false, $ctx, 0, 262144);
	$lines = \function_exists('http_get_last_response_headers')
		? (array) \http_get_last_response_headers()
		: [];
	if (!$lines) {
		return null;
	}
	if (!\preg_match('#^HTTP/\S+\s+([0-9]{3})#', (string) $lines[0], $m)) {
		return null;
	}
	return [(int) $m[1], false === $body ? '' : $body];
}

/**
 * H4, 2FA gate. 'ok' when the browser's Mailcow session (MCSESSID) is a
 * completed mailbox-user session for $login; 'denied' when it is missing,
 * still pending (second factor, forced password change, forced 2FA
 * enrolment), another role or another mailbox; 'error' when Mailcow could not
 * be asked (the caller fails closed). Why these two requests are enough is in
 * the README ("2FA gate", Mailcow 2026-11 source).
 */
function apsamo_mailcow_session(string $login): string
{
	$base = apsamo_mailcow_url();
	$sid = $_COOKIE['MCSESSID'] ?? '';
	if ('' === $base) {
		return 'error';
	}
	if (!\is_string($sid) || !\preg_match('/^[A-Za-z0-9,-]{16,128}$/', $sid)) {
		return 'denied';
	}
	$ua = \substr((string) \preg_replace('/[\x00-\x1f\x7f]/', '', (string) ($_SERVER['HTTP_USER_AGENT'] ?? '')), 0, 512);
	$headers = ['Cookie: MCSESSID=' . $sid, 'User-Agent: ' . ('' !== $ua ? $ua : 'apsamo-sso')];

	// 1. json_api.php "get/mailbox/<address>": 403 while a 2FA enrolment or
	//    password change is pending, {} without a session or without access,
	//    the mailbox details when the session may read this mailbox.
	$r = apsamo_http_get($base . '/api/v1/get/mailbox/' . \rawurlencode($login), \array_merge($headers, ['Accept: application/json']));
	if (null === $r || $r[0] >= 500) {
		return 'error';
	}
	if (200 !== $r[0]) {
		return 'denied';
	}
	$d = \json_decode($r[1], true);
	if (!\is_array($d) || !\is_string($d['username'] ?? null) || \strtolower($d['username']) !== $login) {
		return 'denied';
	}

	// 2. /user is protect_route(['user']): 200 only for a signed-in mailbox
	//    user with nothing pending; admins, domain admins, pending sessions
	//    and no session are redirected (3xx). For the "user" role,
	//    hasMailboxObjectAccess() in step 1 is true only for its own address.
	$r = apsamo_http_get($base . '/user', \array_merge($headers, ['Accept: text/html']));
	if (null === $r || $r[0] >= 500) {
		return 'error';
	}
	return 200 === $r[0] ? 'ok' : 'denied';
}

/**
 * M1. 'ok' when $login/$password log in to IMAP (AUTHENTICATE PLAIN, the
 * same credential SnappyMail will use), 'refused' on NO, 'error' otherwise.
 */
function apsamo_imap_check(string $login, string $password): string
{
	$ep = apsamo_imap_endpoint();
	if (!$ep) {
		return 'error';
	}
	$ctx = \stream_context_create(['ssl' => [
		'verify_peer' => true,
		'verify_peer_name' => true,
		'allow_self_signed' => false,
		'peer_name' => $ep['host'],
		'SNI_enabled' => true,
	]]);
	$s = @\stream_socket_client($ep['url'], $eno, $estr, APSAMO_IMAP_TIMEOUT, STREAM_CLIENT_CONNECT, $ctx);
	if (!$s) {
		apsamo_log('IMAP check: cannot connect');
		return 'error';
	}
	\stream_set_timeout($s, APSAMO_IMAP_TIMEOUT);
	$read = static function () use ($s): string {
		$line = \fgets($s, 8192);
		return false === $line ? '' : \rtrim($line, "\r\n");
	};
	$result = 'error';
	try {
		if (!\str_starts_with($read(), '* OK')) {
			return 'error';
		}
		\fwrite($s, "A1 AUTHENTICATE PLAIN\r\n");
		$line = $read();
		for ($i = 0; $i < 20 && \str_starts_with($line, '* '); $i++) {
			$line = $read();
		}
		if (!\str_starts_with($line, '+')) {
			return 'error';
		}
		\fwrite($s, \base64_encode("\0" . $login . "\0" . $password) . "\r\n");
		for ($i = 0; $i < 50; $i++) {
			$line = $read();
			if ('' === $line && \stream_get_meta_data($s)['timed_out']) {
				break;
			}
			if (\str_starts_with($line, 'A1 ')) {
				$result = \str_starts_with($line, 'A1 OK') ? 'ok' : (\str_starts_with($line, 'A1 NO') ? 'refused' : 'error');
				break;
			}
		}
		if ('ok' === $result) {
			\fwrite($s, "A2 LOGOUT\r\n");
		}
	} finally {
		\fclose($s);
	}
	return $result;
}

// ── Modes ──────────────────────────────────────────────────────────────────

function apsamo_mode_status(): never
{
	// Credentialed CORS for the sign-in page on the mail origin only.
	$sent = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
	$mail = apsamo_mail_origin();
	\header('Vary: Origin');
	if ('' !== $mail && \hash_equals($mail, $sent)) {
		\header('Access-Control-Allow-Origin: ' . $mail);
		\header('Access-Control-Allow-Credentials: true');
	}
	$signedIn = false;
	try {
		apsamo_snappymail();
		$signedIn = null !== \RainLoop\Api::Actions()->getAccountFromToken(false);
	} catch (\Throwable $e) {
		$signedIn = false;
	}
	apsamo_json(200, [
		'ok' => true,
		'configured' => '' !== $mail && '' !== apsamo_inbox_origin() && '' !== apsamo_secret(),
		'signedIn' => $signedIn,
	]);
}

/**
 * GET on the mail host's /apsamo-inbox-sso: tells the (static) sign-in page
 * where the inbox lives. Public information; 404 when not configured, which
 * the page treats as "inbox not published".
 */
function apsamo_mode_info(): never
{
	$inbox = apsamo_inbox_origin();
	if ('signin' !== apsamo_entry() || '' === $inbox || '' === apsamo_secret()) {
		apsamo_json(404, ['error' => 'not_found']);
	}
	apsamo_json(200, ['inbox' => $inbox . '/']);
}

function apsamo_mode_signin(): never
{
	$origin = apsamo_mail_origin();
	$sentOrigin = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
	$site = $_SERVER['HTTP_SEC_FETCH_SITE'] ?? null;
	if ('signin' !== apsamo_entry() || '' === $origin || '' === apsamo_secret() || '' === apsamo_inbox_origin()
		|| '1' !== ($_SERVER['HTTP_X_APSAMO_SIGNIN'] ?? '')
		|| !\hash_equals($origin, $sentOrigin) || (null !== $site && 'same-origin' !== $site)) {
		apsamo_json(403, ['error' => 'forbidden']);
	}
	apsamo_maybe_sweep();
	if (!apsamo_rate_ok('signin|' . apsamo_client_bucket())) {
		apsamo_log('signin rate-limited ip=' . apsamo_client_ip());
		\header('Retry-After: ' . APSAMO_RL_WINDOW);
		apsamo_json(429, ['error' => 'rate_limited']);
	}
	$body = apsamo_json_body();
	$login = apsamo_clean_login($body['login'] ?? null);
	$password = apsamo_clean_password($body['password'] ?? null);
	unset($body);
	if (null === $login) {
		apsamo_json(400, ['error' => 'non_ascii_address']);
	}
	if ('' === $login || '' === $password) {
		apsamo_json(400, ['error' => 'bad_request']);
	}

	$mc = apsamo_mailcow_session($login);
	if ('ok' !== $mc) {
		apsamo_log('signin refused: mailcow session ' . $mc . ' ip=' . apsamo_client_ip());
		apsamo_json('error' === $mc ? 503 : 403, ['error' => 'error' === $mc ? 'mailcow_unreachable' : 'mailcow_session_required']);
	}
	$imap = apsamo_imap_check($login, $password);
	if ('ok' !== $imap) {
		apsamo_log('signin refused: imap ' . $imap . ' ip=' . apsamo_client_ip());
		apsamo_json('refused' === $imap ? 401 : 503, ['error' => 'refused' === $imap ? 'imap_refused' : 'imap_unreachable']);
	}
	apsamo_json(200, apsamo_issue('signin', $login, $password));
}

function apsamo_mode_panel(): never
{
	$secret = apsamo_secret();
	// Only on the loopback port: requests through Caddy always carry X-Real-IP.
	if ('' === $secret || apsamo_via_proxy() || '' === apsamo_inbox_origin()) {
		apsamo_json(403, ['error' => 'forbidden']);
	}
	apsamo_maybe_sweep();
	$body = apsamo_json_body();
	$email = apsamo_clean_login($body['email'] ?? null, true);
	$password = apsamo_clean_password($body['password'] ?? null);
	$ts = $body['ts'] ?? null;
	$nonce = $body['nonce'] ?? null;
	$sig = $body['sig'] ?? null;
	unset($body);
	if (null === $email) {
		apsamo_json(400, ['error' => 'non_ascii_address']);
	}
	if ('' === $email || '' === $password || !\is_int($ts)
		|| !\is_string($nonce) || !\preg_match('/^[A-Za-z0-9_-]{16,128}$/', $nonce)
		|| !\is_string($sig) || !\preg_match('/^[a-f0-9]{64}$/', $sig)) {
		apsamo_json(400, ['error' => 'bad_request']);
	}
	if (\abs(\time() - $ts) > APSAMO_PANEL_SKEW) {
		apsamo_json(401, ['error' => 'expired']);
	}
	$expected = \hash_hmac('sha256', "apsamo-webmail-sso-v1\n{$ts}\n{$nonce}\n{$email}\n{$password}", $secret);
	if (!\hash_equals($expected, $sig)) {
		apsamo_log('panel request with a bad signature');
		apsamo_json(401, ['error' => 'bad_signature']);
	}
	if (!apsamo_once('nonce', $nonce)) {
		apsamo_log('panel request replayed');
		apsamo_json(401, ['error' => 'replayed']);
	}
	$imap = apsamo_imap_check($email, $password);
	if ('ok' !== $imap) {
		apsamo_log('panel refused: imap ' . $imap);
		apsamo_json('refused' === $imap ? 401 : 503, ['error' => 'refused' === $imap ? 'imap_refused' : 'imap_unreachable']);
	}
	apsamo_json(200, apsamo_issue('panel', $email, $password));
}

/** Plain page for a refused hop (a browser navigation, so not JSON). */
function apsamo_go_refused(int $status): never
{
	$back = apsamo_mail_origin();
	\http_response_code($status);
	\header("Content-Security-Policy: default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
	\header('Content-Type: text/html; charset=utf-8');
	echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
		. '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">'
		. '<title>Apsamo Mail</title></head><body>'
		. '<p>This sign-in link is not valid or has expired.</p>'
		. ('' !== $back ? '<p><a href="' . \htmlspecialchars($back . '/?relogin=1', ENT_QUOTES) . '">Sign in to Apsamo Mail</a></p>' : '')
		. '</body></html>';
	exit;
}

function apsamo_mode_go(): never
{
	if ('inbox' !== apsamo_entry() || '' === apsamo_secret()) {
		apsamo_json(404, ['error' => 'not_found']);
	}
	if (!apsamo_rate_ok('go|' . apsamo_client_bucket())) {
		\header('Retry-After: ' . APSAMO_RL_WINDOW);
		apsamo_go_refused(429);
	}
	$mode = (string) ($_POST['mode'] ?? '');
	$hash = (string) ($_POST['hash'] ?? '');
	$ts = (string) ($_POST['ts'] ?? '');
	$token = (string) ($_POST['go_token'] ?? '');

	// H1: the hop must be started by the page that the mode belongs to.
	$expectedOrigin = match ($mode) {
		'signin' => apsamo_mail_origin(),
		'panel' => apsamo_panel_origin(),
		default => '',
	};
	$sentOrigin = (string) ($_SERVER['HTTP_ORIGIN'] ?? '');
	if ('' === $expectedOrigin || '' === $sentOrigin || !\hash_equals($expectedOrigin, $sentOrigin)) {
		apsamo_log('go refused: origin ip=' . apsamo_client_ip());
		apsamo_go_refused(403);
	}
	if (!\preg_match('/^[a-f0-9]{40}$/', $hash) || !\preg_match('/^[0-9]{9,11}$/', $ts) || !\preg_match('/^[a-f0-9]{64}$/', $token)) {
		apsamo_go_refused(400);
	}
	$age = \time() - (int) $ts;
	if ($age < -5 || $age > APSAMO_GO_TTL) {
		// Too late: the hash (10 s) is gone anyway. Back to the sign-in page.
		\header('Location: ' . apsamo_mail_origin() . '/?relogin=1', true, 303);
		exit;
	}
	if (!\hash_equals(apsamo_go_token($mode, (int) $ts, $hash), $token)) {
		apsamo_log('go refused: bad token ip=' . apsamo_client_ip());
		apsamo_go_refused(403);
	}
	if (!apsamo_once('go', $token)) {
		apsamo_go_refused(403);
	}

	$nonce = \base64_encode(\random_bytes(18));
	\header("Content-Security-Policy: default-src 'none'; style-src 'nonce-{$nonce}'; script-src 'nonce-{$nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
	\header('Content-Type: text/html; charset=utf-8');
	echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
		. '<meta name="viewport" content="width=device-width,initial-scale=1">'
		. '<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">'
		. '<title>Opening Apsamo Mail</title>'
		. '<style nonce="' . $nonce . '">'
		. 'html,body{margin:0;height:100%;background:#0B1020;color:#B8BED6;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}'
		. 'body{display:flex;align-items:center;justify-content:center}main{text-align:center;padding:0 16px}'
		. '.s{width:32px;height:32px;margin:0 auto 14px;border:3px solid rgba(255,255,255,.14);border-top-color:#8888FF;border-radius:50%;animation:r .8s linear infinite}'
		. '@keyframes r{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.s{animation:none}}'
		. 'button{margin-top:14px;height:44px;padding:0 18px;border:0;border-radius:12px;background:#5B57D6;color:#fff;font:inherit;font-weight:600;cursor:pointer}'
		. '</style></head><body><main role="status">'
		. '<div class="s" aria-hidden="true"></div><p>Opening your inbox…</p>'
		. '<form id="f" method="post" action="./?Sso">'
		. '<input type="hidden" name="hash" value="' . $hash . '">'
		. '<noscript><button type="submit">Continue</button></noscript></form>'
		. '</main><script nonce="' . $nonce . '">document.getElementById("f").submit();</script>'
		. '</body></html>';
	exit;
}

// ── CLI ────────────────────────────────────────────────────────────────────

function apsamo_cli(array $argv): never
{
	$cmd = $argv[1] ?? '';
	if ('sweep' === $cmd) {
		apsamo_sweep();
		exit(0);
	}
	if ('f2b-probe' === $cmd) {
		// A hash for an account that does not exist, with a random password:
		// redeeming it must fail at IMAP and write one auth.log line.
		$ep = apsamo_imap_endpoint();
		$domain = $ep ? $ep['host'] : 'invalid.example';
		$r = apsamo_issue('probe', 'apsamo-f2b-probe@' . $domain, \bin2hex(\random_bytes(16)));
		echo $r['hash'], "\n";
		exit(0);
	}
	\fwrite(STDERR, "usage: php apsamo-sso.php sweep|f2b-probe\n");
	exit(2);
}

// ── Dispatch ───────────────────────────────────────────────────────────────

if (\PHP_SAPI === 'cli') {
	apsamo_cli($_SERVER['argv'] ?? []);
}

apsamo_base_headers();
$method = (string) ($_SERVER['REQUEST_METHOD'] ?? 'GET');

if ('GET' === $method || 'HEAD' === $method) {
	if (isset($_GET['status'])) {
		apsamo_mode_status();
	}
	if (isset($_GET['info'])) {
		apsamo_mode_info();
	}
	apsamo_json(404, ['error' => 'not_found']);
}

if ('POST' !== $method) {
	\header('Allow: GET, POST');
	apsamo_json(405, ['error' => 'method_not_allowed']);
}

if (isset($_GET['go'])) {
	apsamo_mode_go();
}
if ('1' === ($_SERVER['HTTP_X_APSAMO_PANEL'] ?? '')) {
	apsamo_mode_panel();
}
if (isset($_GET['signin'])) {
	apsamo_mode_signin();
}
apsamo_json(404, ['error' => 'not_found']);
