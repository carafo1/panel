/**
 * The must-use plugin behind one-click sign-in to wp-admin
 * ========================================================
 *
 * Installed by the panel (lib/vps/wordpress-users.ts) at
 * wp-content/mu-plugins/apsamo-sso.php, rewritten only when its contents
 * change. It is inert on every request that does not carry ?apsamo_sso=.
 *
 * How a sign-in works:
 *   1. The panel makes a random 32-byte token and keeps only its SHA-256 in
 *      WordPress, as a transient set through WP-CLI that expires after 60 s
 *      (and carries its own expiry time, checked again here, in case an
 *      object cache ignores transient lifetimes).
 *   2. The customer's browser opens https://site/wp-login.php?apsamo_sso=TOKEN.
 *   3. This plugin hashes the token, finds the record, DELETES it before
 *      anything else (only the request whose delete succeeds may continue, so
 *      a link works once even when two requests race), compares hashes with
 *      hash_equals, checks the expiry, requires HTTPS and an administrator,
 *      then sets the auth cookie and redirects to /wp-admin/.
 *
 * The token itself is never stored, and nothing but the panel (through
 * WP-CLI on the server) can create a record.
 */

export const WP_SSO_PLUGIN_PATH = 'wp-content/mu-plugins/apsamo-sso.php'
export const WP_SSO_QUERY_ARG = 'apsamo_sso'
export const WP_SSO_TTL_SECONDS = 60
/** Transient key prefix; the key is this plus the first 32 hex of the hash. */
export const WP_SSO_TRANSIENT_PREFIX = 'apsamo_sso_'

export const WP_SSO_PLUGIN = [
  '<?php',
  '/**',
  ' * Plugin Name: Apsamo Sign-in',
  ' * Description: One-click sign-in to wp-admin from Apsamo Panel with single-use links that expire after 60 seconds. Managed by Apsamo Panel; inert unless a sign-in link is opened.',
  ' * Version: 1.0.0',
  ' */',
  "if (!defined('ABSPATH')) {",
  '    exit;',
  '}',
  `if (!isset($_GET['${WP_SSO_QUERY_ARG}']) || (defined('WP_CLI') && WP_CLI)) {`,
  '    return;',
  '}',
  '',
  "add_action('init', function () {",
  '    $refuse = function ($message) {',
  "        wp_die(esc_html($message), 'Sign-in link not accepted', array('response' => 403));",
  '    };',
  '    nocache_headers();',
  "    header('Referrer-Policy: no-referrer');",
  '    if (!is_ssl()) {',
  "        $refuse('One-click sign-in only works over HTTPS.');",
  '        return;',
  '    }',
  `    $token = is_string($_GET['${WP_SSO_QUERY_ARG}']) ? $_GET['${WP_SSO_QUERY_ARG}'] : '';`,
  "    $expired = 'This sign-in link is invalid, was already used or has expired. Request a new one from the hosting panel.';",
  "    if (!preg_match('/^[A-Za-z0-9_-]{43}$/', $token)) {",
  '        $refuse($expired);',
  '        return;',
  '    }',
  "    $hash = hash('sha256', $token);",
  `    $key = '${WP_SSO_TRANSIENT_PREFIX}' . substr($hash, 0, 32);`,
  '    $record = get_transient($key);',
  '    // Single use: the record is deleted before it is trusted. Only the',
  '    // request that actually removed it may go on.',
  '    if (!is_array($record) || !delete_transient($key)) {',
  '        $refuse($expired);',
  '        return;',
  '    }',
  "    if (!isset($record['h'], $record['u'], $record['e']) || !is_string($record['h'])",
  "        || !hash_equals($record['h'], $hash) || (int) $record['e'] < time()) {",
  '        $refuse($expired);',
  '        return;',
  '    }',
  "    $user = get_user_by('id', (int) $record['u']);",
  "    $admin = $user && (in_array('administrator', (array) $user->roles, true) || (is_multisite() && is_super_admin($user->ID)));",
  '    if (!$admin) {',
  "        $refuse('This account is not an administrator of this site.');",
  '        return;',
  '    }',
  '    wp_set_current_user($user->ID);',
  '    wp_set_auth_cookie($user->ID, false, true);',
  "    do_action('wp_login', $user->user_login, $user);",
  '    wp_safe_redirect(admin_url());',
  '    exit;',
  '}, 0);',
  '',
].join('\n')
