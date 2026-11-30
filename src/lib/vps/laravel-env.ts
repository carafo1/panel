/**
 * The panel-managed Laravel .env (pure, so it can be unit-tested without
 * loading the deployer).
 */

/** First line of every .env the panel writes for a Laravel site. */
export const MANAGED_LARAVEL_ENV_MARKER = '# Managed by APSAMO Panel'

/** A literal .env value (phpdotenv): single-quoted unless it holds a quote. */
function dotenvValue(v: string): string {
  const oneLine = v.replace(/[\r\n]+/g, ' ')
  if (!oneLine.includes("'")) return `'${oneLine}'`
  return `"${oneLine.replace(/[\\"$]/g, (m) => `\\${m}`)}"`
}

/**
 * The panel-managed Laravel .env. Database settings are written only when
 * every value is real (host, name, user and the decrypted password): the
 * old `db` / `laravel` / `CHANGE_ME` fallbacks pointed the site at a
 * database that does not exist.
 */
export function generateLaravelEnv(
  project: { name: string; databaseHost?: string | null; databaseName?: string | null; databaseUser?: string | null },
  host: string | null,
  dbPassword = '',
  /** The key already in the managed .env, kept so a redeploy never rotates it. */
  appKey = ''
): string {
  const key = /^base64:[A-Za-z0-9+/=]{20,}$/.test(appKey.trim()) ? appKey.trim() : ''
  // The site's own domain; never the internal platform subdomain. Laravel's
  // own default stands in until a domain is connected.
  const url = host ? `https://${host}` : 'http://localhost'
  const dbComplete = Boolean(project.databaseHost && project.databaseName && project.databaseUser && dbPassword)
  const dbBlock = dbComplete
    ? `DB_CONNECTION=mysql
DB_HOST=${dotenvValue(project.databaseHost!)}
DB_PORT=3306
DB_DATABASE=${dotenvValue(project.databaseName!)}
DB_USERNAME=${dotenvValue(project.databaseUser!)}
DB_PASSWORD=${dotenvValue(dbPassword)}
`
    : ''
  return `${MANAGED_LARAVEL_ENV_MARKER} — remove this line to keep your own .env on deploy.
APP_NAME=${dotenvValue(project.name)}
APP_ENV=production
APP_KEY=${key}
APP_DEBUG=false
APP_URL=${url}
LOG_CHANNEL=stack
LOG_LEVEL=info
${dbBlock}BROADCAST_DRIVER=log
CACHE_DRIVER=file
QUEUE_CONNECTION=sync
SESSION_DRIVER=file
SESSION_LIFETIME=120
`
}
