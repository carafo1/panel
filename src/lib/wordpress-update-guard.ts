/**
 * WordPress update guard
 * ======================
 *
 * A managed must-use plugin (wp-content/mu-plugins/apsamo-updates.php) that
 * turns off WordPress's own background updates on every WordPress site.
 *
 * Why: on Apsamo, updates go through the panel only, either from the
 * WordPress tab or from the panel's automatic updates (lib/wp-auto-update),
 * and those always take a backup first and check the site afterwards. WordPress's
 * built-in updater would otherwise install releases at any time with no backup
 * and no way back.
 *
 * Explicit updates are not affected: the panel runs them through WP-CLI
 * (`wp core update`, `wp plugin update`), which calls the upgrader directly,
 * and the Updates screen in wp-admin keeps working for manual updates too.
 *
 * Written by the deployer next to the mail plugin, so every WordPress site
 * gets it on its next deploy or "Apply settings".
 */

export const WP_UPDATE_GUARD_PATH = 'wp-content/mu-plugins/apsamo-updates.php'

export const WP_UPDATE_GUARD_PLUGIN = `<?php
/**
 * Plugin Name: Apsamo Updates
 * Description: Updates are managed by Apsamo Panel (with a backup first), so WordPress's own background updates are off. Managed by Apsamo Panel; rewritten on every deploy.
 * Version:     1.0.0
 * Author:      Apsamo
 */

if (!defined('ABSPATH')) {
    exit;
}

// No background updates of core, plugins, themes or translations.
add_filter('automatic_updater_disabled', '__return_true');
add_filter('auto_update_core', '__return_false');
add_filter('auto_update_plugin', '__return_false');
add_filter('auto_update_theme', '__return_false');
add_filter('auto_update_translation', '__return_false');

// Hide the per-plugin / per-theme "Enable auto-updates" switches: they would do nothing.
add_filter('plugins_auto_update_enabled', '__return_false');
add_filter('themes_auto_update_enabled', '__return_false');

// Site Health would report the disabled updater as a problem; it is on purpose.
add_filter('site_status_tests', function ($tests) {
    if (isset($tests['async']['background_updates'])) {
        unset($tests['async']['background_updates']);
    }
    return $tests;
});
`
