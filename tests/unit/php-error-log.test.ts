/**
 * PHP error log shaping (lib/php-error-log), the AI assistant's prompt for
 * WordPress-only customers (lib/assistant-prompt), and the menu while the
 * developer-section counts load (lib/developer-sections menuNavItems).
 */
import { describe, it, expect } from 'bun:test'
import {
  DEFAULT_LOG_LINES,
  MAX_LOG_LINES,
  clampLines,
  cleanLogLine,
  cleanQuery,
  demoPhpErrorLines,
  filterLines,
  isPhpErrorLine,
  lastLines,
  lineSeverity,
  logDownloadName,
  splitLogLines,
} from '../../src/lib/php-error-log'
import {
  DEVELOPER_ASSISTANT_PROMPT,
  WORDPRESS_ASSISTANT_PROMPT,
  assistantSystemPrompt,
  isWordPressOnlyAccount,
} from '../../src/lib/assistant-prompt'
import { menuNavItems, menuShowsDeveloperSection, type DeveloperToolsSummary } from '../../src/lib/developer-sections'

describe('log lines', () => {
  it('strips ANSI colours and control characters, keeps tabs, caps long lines', () => {
    expect(cleanLogLine('\x1b[31mPHP Fatal error:\x1b[0m  boom\r')).toBe('PHP Fatal error:  boom')
    expect(cleanLogLine('a\x1b]0;title\x07b')).toBe('ab')
    expect(cleanLogLine('tab\there\x00\x08')).toBe('tab\there')
    expect(cleanLogLine('x'.repeat(5000)).length).toBeLessThan(4010)
    expect(splitLogLines('one\r\n\r\n\x1b[33mtwo\x1b[0m\n  \n')).toEqual(['one', 'two'])
  })

  it('tells PHP messages from Apache access and start-up lines', () => {
    for (const l of [
      '[Tue Dec 15 09:41:07.123 2026] [php:warn] [pid 23] [client 1.2.3.4:5] PHP Warning:  Undefined variable $x in /var/www/html/a.php on line 3',
      'PHP Fatal error:  Uncaught Error: Call to undefined function x()',
      'PHP Parse error:  syntax error, unexpected end of file',
      'PHP Deprecated:  Creation of dynamic property',
      '[15-Dec-2026 09:00:00] WARNING: [pool www] child 7 said into stderr: "NOTICE: PHP message: PHP Notice:  Undefined index"',
      '#0 /var/www/html/index.php(17): require()',
      '  thrown in /var/www/html/a.php on line 12',
    ]) {
      expect(isPhpErrorLine(l)).toBe(true)
    }
    for (const l of [
      '172.18.0.1 - - [15/Dec/2026:09:41:07 +0000] "GET / HTTP/1.1" 200 5120 "-" "curl/8.5"',
      '[Tue Dec 15 09:40:00.000 2026] [mpm_prefork:notice] [pid 1] AH00163: Apache/2.4.62 (Debian) PHP/8.2.27 configured',
      'AH00558: apache2: Could not reliably determine the server\'s fully qualified domain name',
    ]) {
      expect(isPhpErrorLine(l)).toBe(false)
    }
  })

  it('searches case-insensitively and keeps the newest lines', () => {
    const lines = ['PHP Warning: a', 'PHP Fatal error: B', 'PHP Notice: c', 'PHP fatal error: d']
    expect(filterLines(lines, 'FATAL')).toEqual(['PHP Fatal error: B', 'PHP fatal error: d'])
    expect(filterLines(lines, null)).toBe(lines)
    expect(lastLines(lines, 2)).toEqual(['PHP Notice: c', 'PHP fatal error: d'])
    expect(lineSeverity('PHP Fatal error: x')).toBe('fatal')
    expect(lineSeverity('PHP Warning: x')).toBe('warning')
    expect(lineSeverity('PHP Deprecated: x')).toBe('notice')
    expect(lineSeverity('#0 {main}')).toBe('other')
  })

  it('bounds the line count and the search term', () => {
    expect(clampLines('500')).toBe(500)
    expect(clampLines('999999')).toBe(MAX_LOG_LINES)
    expect(clampLines('-3')).toBe(DEFAULT_LOG_LINES)
    expect(clampLines('abc')).toBe(DEFAULT_LOG_LINES)
    expect(clampLines(undefined)).toBe(DEFAULT_LOG_LINES)
    expect(cleanQuery('  fatal\n ')).toBe('fatal')
    expect(cleanQuery('   ')).toBeNull()
    expect(cleanQuery('x'.repeat(500))!.length).toBe(200)
  })

  it('download names are safe file names', () => {
    expect(logDownloadName('my-shop', new Date('2026-12-15T10:00:00Z'))).toBe('php-errors-my-shop-2026-12-15.log')
    expect(logDownloadName('a"b/../c', new Date('2026-12-15T10:00:00Z'))).toBe('php-errors-a-b-..-c-2026-12-15.log')
  })

  it('the demo log looks like a real one', () => {
    const lines = demoPhpErrorLines(new Date('2026-12-15T10:00:00Z'))
    expect(lines.some((l) => l.includes('PHP Fatal error'))).toBe(true)
    expect(lines[0]).toMatch(/^\[\d{2}-[A-Z][a-z]{2}-2026 \d{2}:\d{2}:\d{2} UTC\] PHP /)
  })
})

describe('AI assistant prompt', () => {
  const wpOnly: DeveloperToolsSummary = { pipelineSites: 0, pipelines: 0, githubConnections: 0, webhooks: 0 }
  const coder: DeveloperToolsSummary = { ...wpOnly, pipelineSites: 1 }

  it('a WordPress-only customer gets the WordPress prompt, which never offers deployment help', () => {
    expect(assistantSystemPrompt(wpOnly)).toBe(WORDPRESS_ASSISTANT_PROMPT)
    expect(isWordPressOnlyAccount(wpOnly)).toBe(true)
    expect(WORDPRESS_ASSISTANT_PROMPT).not.toMatch(/expert in .*deployment/i)
    expect(WORDPRESS_ASSISTANT_PROMPT).not.toContain('build log snippet')
    expect(WORDPRESS_ASSISTANT_PROMPT).toContain('Do not bring up deployments, CI/CD')
    expect(WORDPRESS_ASSISTANT_PROMPT).toContain('Apply settings')
  })

  it('customers with a coded website, staff, and unknown counts keep the developer prompt', () => {
    expect(assistantSystemPrompt(coder)).toBe(DEVELOPER_ASSISTANT_PROMPT)
    expect(assistantSystemPrompt(null)).toBe(DEVELOPER_ASSISTANT_PROMPT)
    expect(assistantSystemPrompt(wpOnly, { staff: true })).toBe(DEVELOPER_ASSISTANT_PROMPT)
    // Existing pipeline data alone does not make WordPress sites deployable.
    expect(assistantSystemPrompt({ ...wpOnly, pipelines: 2 })).toBe(WORDPRESS_ASSISTANT_PROMPT)
  })
})

describe('menu while the counts load', () => {
  const NAV = ['overview', 'hosting', 'deployments', 'github', 'pipelines', 'webhooks'].map((id) => ({ id }))
  const ids = (s: DeveloperToolsSummary | null | undefined) => menuNavItems(NAV, s).map((i) => i.id)

  it('not loaded yet (undefined): developer sections stay out instead of flashing in', () => {
    expect(ids(undefined)).toEqual(['overview', 'hosting'])
    expect(menuShowsDeveloperSection('deployments', undefined)).toBe(false)
  })

  it('could not count (null): everything shows, as before; loaded counts decide', () => {
    expect(ids(null)).toEqual(NAV.map((n) => n.id))
    expect(ids({ pipelineSites: 0, pipelines: 0, githubConnections: 0, webhooks: 1 })).toEqual(['overview', 'hosting', 'webhooks'])
  })
})
