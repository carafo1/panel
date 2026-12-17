/**
 * WordPress wording and templates for the website's Advanced tools
 * (Terminal and Cron jobs). Pure; unit-tested in
 * tests/unit/developer-sections.test.ts.
 *
 * The managed WordPress container runs the stock `wordpress:php*-apache`
 * image (lib/vps/deployer generateMethodCompose), which has PHP but no
 * WP-CLI. The panel copies WP-CLI into every running WordPress container
 * (lib/vps/wp-cli), so `wp …` works in the Terminal and in cron jobs and runs
 * as www-data.
 *
 * The cron template stays the plain-PHP form: it is equivalent, works even in
 * the minutes before WP-CLI is copied into a new container, and jobs already
 * added keep being recognised as the template.
 */

/** Where WordPress lives in its container (the terminal starts here). */
export const WORDPRESS_ROOT = '/var/www/html'

export interface TerminalExample {
  command: string
  description: string
}

/** Example commands shown in the terminal of a WordPress site. */
export const WORDPRESS_TERMINAL_EXAMPLES: readonly TerminalExample[] = [
  { command: 'wp plugin list', description: 'List plugins with their status and version' },
  { command: 'wp user list', description: 'List users and their roles' },
  { command: 'wp cache flush', description: 'Clear the WordPress object cache' },
  { command: 'php -v', description: 'Show the PHP version the site runs' },
]

/**
 * One-click cron job: run WordPress's due scheduled tasks every 15 minutes.
 *
 * WordPress normally runs them when a visitor loads a page, so on a quiet
 * site scheduled posts and plugin jobs run late. Running wp-cron.php from the
 * command line runs whatever is due. It runs as www-data, the user Apache
 * runs WordPress as, so files it writes keep the right owner (cron jobs
 * otherwise run as root in the container).
 */
export const WORDPRESS_CRON_TEMPLATE = {
  expression: '*/15 * * * *',
  command: `su -s /bin/sh -c 'php ${WORDPRESS_ROOT}/wp-cron.php' www-data`,
  description: 'Run due WordPress tasks',
} as const

/** Is this cron job the WordPress template (already added)? */
export function isWordPressCronTemplate(job: { command: string }): boolean {
  return job.command.trim() === WORDPRESS_CRON_TEMPLATE.command
}
