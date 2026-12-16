import { describe, expect, test } from 'bun:test'
import { WP_UPDATE_GUARD_PATH, WP_UPDATE_GUARD_PLUGIN } from '@/lib/wordpress-update-guard'

describe('WordPress update guard plugin', () => {
  test('is a must-use plugin next to the mail plugin', () => {
    expect(WP_UPDATE_GUARD_PATH).toBe('wp-content/mu-plugins/apsamo-updates.php')
  })

  test('refuses direct requests and has a plugin header', () => {
    expect(WP_UPDATE_GUARD_PLUGIN.startsWith('<?php\n')).toBe(true)
    expect(WP_UPDATE_GUARD_PLUGIN).toContain('Plugin Name: Apsamo Updates')
    expect(WP_UPDATE_GUARD_PLUGIN).toContain("if (!defined('ABSPATH')) {\n    exit;")
  })

  test("turns off every kind of WordPress background update", () => {
    for (const f of ['automatic_updater_disabled', 'auto_update_core', 'auto_update_plugin', 'auto_update_theme', 'auto_update_translation']) {
      expect(WP_UPDATE_GUARD_PLUGIN).toContain(`add_filter('${f}'`)
    }
    expect(WP_UPDATE_GUARD_PLUGIN).toContain("add_filter('automatic_updater_disabled', '__return_true')")
  })

  test('hides the auto-update switches and the Site Health warning', () => {
    expect(WP_UPDATE_GUARD_PLUGIN).toContain("add_filter('plugins_auto_update_enabled', '__return_false')")
    expect(WP_UPDATE_GUARD_PLUGIN).toContain("add_filter('themes_auto_update_enabled', '__return_false')")
    expect(WP_UPDATE_GUARD_PLUGIN).toContain("unset($tests['async']['background_updates'])")
  })

  test('does not block explicit updates or talk to other hosts', () => {
    // No filters on the upgrader or HTTP layer: wp-cli and wp-admin updates keep working.
    expect(WP_UPDATE_GUARD_PLUGIN).not.toMatch(/pre_http_request|upgrader_|http_request_args|https?:\/\//)
    // Balanced braces / parentheses: a syntax slip here would take every site down.
    const count = (c: string) => WP_UPDATE_GUARD_PLUGIN.split(c).length - 1
    expect(count('{')).toBe(count('}'))
    expect(count('(')).toBe(count(')'))
  })
})
