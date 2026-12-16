/**
 * How plan usage reads for customers (overview "Subscription Usage" and the
 * over-limit email). lib/usage keeps raw numbers in MB; this turns them into
 * "976 MB / 20 GB" instead of "975.87 / 20480".
 */

/** Usage keys whose numbers are megabytes. */
const SIZE_KEYS = new Set(['disk', 'bandwidth', 'ram'])

const LABELS: Record<string, string> = {
  disk: 'Hosting storage',
  bandwidth: 'Bandwidth',
  ram: 'Memory (RAM)',
}

export function usageLabel(key: string, fallback: string): string {
  return LABELS[key] ?? fallback
}

/** "512 MB", "1 GB", "13.1 GB"; counts as whole numbers. */
export function formatUsageValue(key: string, value: number): string {
  if (!SIZE_KEYS.has(key)) return String(Math.round(value))
  if (value < 1024) return `${Math.round(value)} MB`
  const gb = value / 1024
  return `${gb >= 100 ? Math.round(gb) : Number(gb.toFixed(1))} GB`
}

/** "976 MB / 20 GB", "3 / 10", "7 / unlimited". */
export function formatUsagePair(key: string, used: number, limit: number | null): string {
  return `${formatUsageValue(key, used)} / ${limit == null ? 'unlimited' : formatUsageValue(key, limit)}`
}

/**
 * Bar colour: red only when the plan's limit is exceeded; amber when close
 * to it or exactly full (1 of 1 websites is normal on a one-site plan, not
 * an error); calm otherwise.
 */
export type UsageTone = 'ok' | 'near' | 'over'

export function usageTone(used: number, limit: number | null): UsageTone {
  if (limit == null || limit <= 0) return 'ok'
  if (used > limit) return 'over'
  return used / limit >= 0.8 ? 'near' : 'ok'
}
