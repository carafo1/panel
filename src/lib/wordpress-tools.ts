/**
 * WordPress wording and templates for the website's Advanced tools
 * (Terminal and Cron jobs). Pure; unit-tested in
 * tests/unit/developer-sections.test.ts.
 *
 * The managed WordPress container runs the stock `wordpress:php*-apache`
 * image (lib/vps/deployer generateMethodCompose). That image has PHP and the
 * usual shell tools but NOT WP-CLI: the panel runs WP-CLI in a separate,
 * throwaway `wordpress:cli` container (lib/vps/wordpress runWp). The
 * terminal and cron jobs run inside the site's own container, so `wp …`
 * would answer "wp: not found" there. Everything below therefore uses PHP
 * and plain shell commands that work in that image today.
 *
 * Owner decision pending: once WP-CLI is part of the site image, the
 * examples can become `wp plugin list`, `wp cache flush`, `wp user list`,
 * `wp option get siteurl`, and the cron template `wp cron event run --due-now`.
 */

/** Where WordPress lives in its container (the terminal starts here). */
export const WORDPRESS_ROOT = '/var/www/html'

export interface TerminalExample {
  command: string
  description: string
}

/** Example commands shown in the terminal of a WordPress site. */
export const WORDPRESS_TERMINAL_EXAMPLES: readonly TerminalExample[] = [
  { command: 'ls wp-content/plugins', description: 'List the installed plugin folders' },
  { command: 'du -sh wp-content/uploads', description: 'See how much space your media uses' },
  { command: 'tail -n 50 wp-content/debug.log', description: 'Read the end of the WordPress debug log' },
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
