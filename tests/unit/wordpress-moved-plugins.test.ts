/**
 * Plugins the move to Apsamo switched off (folder renamed to
 * "<slug>.apsamo-disabled") must never be updated: an update reinstalls the
 * plugin under its original folder, where WordPress still has it active.
 * Found while testing automatic updates on a staging copy of a moved site.
 */
import { describe, expect, test } from 'bun:test'
import {
  buildUpdateAllPluginsScript,
  isSwitchedOffByMove,
  markSwitchedOffByMove,
  MOVE_DISABLED_SUFFIX,
  type WpExtension,
} from '@/lib/vps/wordpress'

const ext = (name: string, update_version = ''): WpExtension => ({
  name,
  title: name,
  status: 'inactive',
  version: '1.0.0',
  update: update_version ? 'available' : 'none',
  update_version,
})

describe('plugins switched off by the move', () => {
  test('are recognised by the folder suffix the migration uses', () => {
    expect(MOVE_DISABLED_SUFFIX).toBe('.apsamo-disabled')
    expect(isSwitchedOffByMove('litespeed-cache.apsamo-disabled')).toBe(true)
    expect(isSwitchedOffByMove('litespeed-cache')).toBe(false)
    expect(isSwitchedOffByMove('apsamo-disabled')).toBe(false)
  })

  test('are marked, and their update is hidden; other plugins are untouched', () => {
    const [off, on] = markSwitchedOffByMove([ext('litespeed-cache.apsamo-disabled', '7.9.5'), ext('woocommerce', '10.7.1')])
    expect(off).toMatchObject({ update: 'none', update_version: '', switchedOffByMove: true })
    expect(on).toEqual(ext('woocommerce', '10.7.1'))
  })

  test('are left out of "Update all"', () => {
    const script = buildUpdateAllPluginsScript()
    expect(script).toContain("grep -F .apsamo-disabled")
    expect(script).toContain('wp plugin update --all --exclude="$ex"')
    // With none present it is still a plain update of everything.
    expect(script).toContain('else wp plugin update --all; fi')
  })
})
