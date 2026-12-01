/**
 * Mail constants shared by server code (mail-admin.ts) and client components
 * (Admin → Email). Keep this file free of server-only imports.
 */

/** Services the mail system cannot work without; any of these down is critical. */
export const CORE_MAIL_SERVICES = [
  'postfix',
  'dovecot',
  'rspamd',
  'mysql',
  'redis',
  'nginx',
  'php-fpm',
  'unbound',
]
