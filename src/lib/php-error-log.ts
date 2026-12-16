/**
 * The customer's PHP error log: shaping the lines (pure, unit-tested in
 * tests/unit/php-error-log.test.ts). Reading them from the server is
 * lib/vps/php-error-log.
 *
 * Where PHP errors are on a site:
 *   - WordPress   PHP writes them to /var/log/apsamo/php-errors.log, a file in
 *                 the site's deploy folder outside the web root (php-sizing
 *                 sitePhpIni + the deployer's ./logs mount, from the first
 *                 "Apply settings" after this shipped). Until then, and for
 *                 anything PHP could not write there, they are in Apache's
 *                 error log, which the official image sends to the
 *                 container's stderr.
 *   - PHP         Apache's error log → the container's stderr.
 *   - Laravel     PHP-FPM's stderr ("PHP message: …"); Laravel's own errors
 *                 are in storage/logs/laravel.log.
 * Container output also carries Apache's access log and notices, so lines
 * from there are filtered down to PHP's own messages.
 */

export const DEFAULT_LOG_LINES = 200
export const MAX_LOG_LINES = 2000
export const MAX_DOWNLOAD_LINES = 5000
export const MAX_QUERY_LENGTH = 200
/** Longest line kept; a runaway stack trace or a dumped payload is cut. */
export const MAX_LINE_CHARS = 4000

export type PhpLogSource = 'file' | 'container' | 'demo' | 'none'

/** How many lines to show: a whole number between 1 and the maximum. */
export function clampLines(raw: unknown, max = MAX_LOG_LINES): number {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : typeof raw === 'number' ? raw : NaN
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LOG_LINES
  return Math.min(max, Math.trunc(n))
}

/** A search term, or null. Control characters are dropped, length capped. */
export function cleanQuery(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const q = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_QUERY_LENGTH)
  return q || null
}

// ANSI escape sequences (colours, cursor moves) and the C1 "CSI" form.
const ANSI_RE = /(?:\x1b\[[0-?]*[ -/]*[@-~])|(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))|(?:\x1b[@-Z\\-_])|(?:\x9b[0-?]*[ -/]*[@-~])/g
// Other control characters except tab.
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g

/** One log line without colour codes or control characters, length-capped. */
export function cleanLogLine(line: string): string {
  const clean = line.replace(ANSI_RE, '').replace(CONTROL_RE, '').replace(/\s+$/, '')
  return clean.length > MAX_LINE_CHARS ? clean.slice(0, MAX_LINE_CHARS) + ' …' : clean
}

/** Split raw output into clean, non-empty lines. */
export function splitLogLines(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(cleanLogLine)
    .filter((l) => l.trim() !== '')
}

const PHP_LINE_RE =
  /\bPHP (?:Fatal error|Parse error|Warning|Notice|Deprecated|Strict Standards|Recoverable fatal error|Catchable fatal error|Core (?:error|warning)|Compile (?:error|warning)|User (?:error|warning|notice|deprecated)|Stack trace|\s*\d+\.)|\[(?:php\d?|proxy_fcgi):[a-z]+\]|PHP message:|^\s*#\d+ \S|^\s*thrown in \S/i

/**
 * Is this line from PHP (an error, a warning, or part of its stack trace),
 * rather than Apache's access log or start-up notices?
 */
export function isPhpErrorLine(line: string): boolean {
  return PHP_LINE_RE.test(line)
}

/** Lines that contain the query (case-insensitive), all lines when there is none. */
export function filterLines(lines: string[], query: string | null): string[] {
  if (!query) return lines
  const q = query.toLowerCase()
  return lines.filter((l) => l.toLowerCase().includes(q))
}

/** Keep the last `n` lines. */
export function lastLines(lines: string[], n: number): string[] {
  return lines.length > n ? lines.slice(lines.length - n) : lines
}

/** Severity of a line, for colouring in the viewer. */
export function lineSeverity(line: string): 'fatal' | 'warning' | 'notice' | 'other' {
  if (/fatal error|parse error|\[php\d?:(?:error|crit|alert|emerg)\]|uncaught/i.test(line)) return 'fatal'
  if (/warning|\[php\d?:warn\]/i.test(line)) return 'warning'
  if (/notice|deprecated|strict standards/i.test(line)) return 'notice'
  return 'other'
}

/** A safe file name for a download: php-errors-<slug>-<date>.log. */
export function logDownloadName(slug: string, at: Date): string {
  const safe = (slug || 'site').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60) || 'site'
  return `php-errors-${safe}-${at.toISOString().slice(0, 10)}.log`
}

/** PHP's own timestamp format: [15-Dec-2026 09:41:07 UTC]. */
function phpTime(d: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const p = (n: number) => String(n).padStart(2, '0')
  return `[${p(d.getUTCDate())}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC]`
}

/**
 * The log a demo site shows (no real server): what a typical WordPress
 * site's log looks like, timed relative to `now`.
 */
export function demoPhpErrorLines(now: Date = new Date()): string[] {
  const at = (minutesAgo: number) => phpTime(new Date(now.getTime() - minutesAgo * 60_000))
  return [
    `${at(2900)} PHP Deprecated:  Creation of dynamic property Starter_Slider::$args is deprecated in /var/www/html/wp-content/plugins/starter-slider/includes/class-slider.php on line 42`,
    `${at(1440)} PHP Warning:  Undefined array key "layout" in /var/www/html/wp-content/themes/twentytwentyfour/functions.php on line 118`,
    `${at(620)} PHP Notice:  Function wp_enqueue_script was called incorrectly. Scripts and styles should not be registered or enqueued until the wp_enqueue_scripts hook. in /var/www/html/wp-includes/functions.php on line 6114`,
    `${at(95)} PHP Fatal error:  Uncaught Error: Call to undefined function starter_slider_render() in /var/www/html/wp-content/themes/twentytwentyfour/front-page.php:12`,
    'Stack trace:',
    '#0 /var/www/html/wp-includes/template-loader.php(106): include()',
    '#1 /var/www/html/wp-blog-header.php(19): require_once(\'/var/www/html/w...\')',
    '#2 /var/www/html/index.php(17): require(\'/var/www/html/w...\')',
    '#3 {main}',
    '  thrown in /var/www/html/wp-content/themes/twentytwentyfour/front-page.php on line 12',
    `${at(12)} PHP Warning:  Undefined variable $price in /var/www/html/wp-content/plugins/garden-prices/garden-prices.php on line 57`,
  ]
}
