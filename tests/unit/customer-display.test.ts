/**
 * Customer-facing wording found in a live walk-through of the panel:
 * plan usage in MB/GB, red only over a limit, readable invoice dates, one
 * monitor per address, and Analytics only where traffic is recorded.
 */
import { describe, expect, it } from 'bun:test'
import { formatUsagePair, formatUsageValue, usageLabel, usageTone } from '@/lib/usage-display'
import { formatDay, formatPeriod } from '@/lib/format-day'
import { monitorUrlKey } from '@/lib/monitor'
import { showsDeveloperSection, HIDDEN_SECTION_NOTE, type DeveloperToolsSummary } from '@/lib/developer-sections'

describe('plan usage', () => {
  it('reads sizes in MB and GB', () => {
    expect(formatUsagePair('disk', 975.87, 20480)).toBe('976 MB / 20 GB')
    expect(formatUsagePair('bandwidth', 13455.39, 102400)).toBe('13.1 GB / 100 GB')
    expect(formatUsagePair('ram', 397, 1024)).toBe('397 MB / 1 GB')
    expect(formatUsageValue('disk', 204800)).toBe('200 GB')
    expect(formatUsagePair('websites', 1, 1)).toBe('1 / 1')
    expect(formatUsagePair('backups', 7, null)).toBe('7 / unlimited')
    expect(usageLabel('disk', 'Disk (MB)')).toBe('Hosting storage')
    expect(usageLabel('websites', 'Websites')).toBe('Websites')
  })

  it('is red only over the limit; full or nearly full is amber', () => {
    expect(usageTone(1, 1)).toBe('near')
    expect(usageTone(2, 1)).toBe('over')
    expect(usageTone(900, 1024)).toBe('near')
    expect(usageTone(100, 1024)).toBe('ok')
    expect(usageTone(50, null)).toBe('ok')
  })
})

describe('dates customers read', () => {
  it('reads as "Dec 1, 2026" and periods as "Dec 1 – Dec 31, 2026"', () => {
    expect(formatDay(new Date(2026, 11, 1))).toBe('Dec 1, 2026')
    expect(formatPeriod(new Date(2026, 11, 1), new Date(2026, 11, 31))).toBe('Dec 1 – Dec 31, 2026')
    expect(formatPeriod(new Date(2026, 11, 18), new Date(2027, 0, 17))).toBe('Dec 18, 2026 – Jan 17, 2027')
  })
})

describe('one monitor per address', () => {
  it('treats a trailing slash, letter case and the default port as the same address', () => {
    const k = monitorUrlKey('https://qansorobad.so')
    expect(monitorUrlKey('https://qansorobad.so/')).toBe(k)
    expect(monitorUrlKey('https://QANSOROBAD.so:443/')).toBe(k)
    expect(monitorUrlKey('http://qansorobad.so/')).not.toBe(k)
    expect(monitorUrlKey('https://qansorobad.so/shop/')).toBe(monitorUrlKey('https://qansorobad.so/shop'))
    expect(monitorUrlKey('https://qansorobad.so/shop')).not.toBe(k)
  })
})

describe('Analytics in the menu', () => {
  const base: DeveloperToolsSummary = { pipelineSites: 0, pipelines: 0, githubConnections: 0, webhooks: 0 }
  it('shows only when traffic is recorded, whatever the websites are', () => {
    expect(showsDeveloperSection('analytics', { ...base, analyticsEvents: 0 })).toBe(false)
    expect(showsDeveloperSection('analytics', { ...base, pipelineSites: 3, analyticsEvents: 0 })).toBe(false)
    expect(showsDeveloperSection('analytics', { ...base, analyticsEvents: 1 })).toBe(true)
    // Older server without the count, or no summary: shown.
    expect(showsDeveloperSection('analytics', base)).toBe(true)
    expect(showsDeveloperSection('analytics', null)).toBe(true)
    expect(HIDDEN_SECTION_NOTE.analytics.title).toContain('Analytics')
  })
})
