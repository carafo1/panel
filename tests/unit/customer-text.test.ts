/**
 * Internal names never reach a customer (lib/customer-text), and generated
 * site config never carries placeholder database values.
 */
import { describe, it, expect } from 'bun:test'
import { scrubInternals } from '@/lib/customer-text'
import { generateLaravelEnv } from '@/lib/vps/laravel-env'

const slug = 'qansorobad-695a'
const names = {
  slug,
  subdomain: `${slug}.apsamo.com`,
  containerName: `deployhub-${slug}`,
  deployPath: `/opt/deployhub/projects/${slug}`,
}

describe('scrubInternals', () => {
  it('rewrites container names, host paths, the slug and the retired address', () => {
    const raw = [
      `Container: deployhub-${slug} (port 80 → host 32801)`,
      `Deploy path: /opt/deployhub/projects/${slug}`,
      `cp: cannot stat '/opt/deployhub/projects/${slug}/site/wp-config.php'`,
      ` Network ${slug}_default  Created`,
      ` Container deployhub-db-${slug}-a1b2  Running`,
      ` Container deployhub-${slug}-db  Started`,
      `Visit https://${slug}.apsamo.com now`,
      `Archiving /opt/apsamo/backups/x.tar.gz…`,
      'Network deployhub is external',
    ].join('\n')
    const out = scrubInternals(raw, names, 'apsamo.com')
    expect(out).not.toContain('deployhub')
    expect(out).not.toContain('/opt/')
    expect(out).not.toContain(slug)
    expect(out).toContain("cannot stat '/site/wp-config.php'")
    expect(out).toContain('Deploy path: the site folder')
    expect(out).toContain('Container site-database  Running')
    expect(out).toContain('Visit your site now')
    expect(out).toContain('Archiving [server path]…')
  })

  it('works without project names (generic patterns only)', () => {
    const out = scrubInternals('Container deployhub-abc-123 Started. Path /opt/deployhub/projects/abc-123/x', {}, 'apsamo.com')
    expect(out).toBe('Container site Started. Path [server path]')
  })

  it('shortens platform image names', () => {
    expect(scrubInternals('deployhub/wordpress:latest', {}, 'apsamo.com')).toBe('wordpress:latest')
  })

  it('hides the server IP in SSH/network errors', () => {
    expect(scrubInternals('connect ETIMEDOUT 203.0.113.5:22', {}, 'apsamo.com')).toBe('connect ETIMEDOUT (server)')
  })

  it('leaves ordinary build output alone', () => {
    const text = 'npm run build\nListening on http://localhost:3000\nsite built in 3.2s'
    expect(scrubInternals(text, names, 'apsamo.com')).toBe(text)
  })

  it('does not touch words that merely contain the slug', () => {
    expect(scrubInternals('xabc abcd abc abc-app-1', { slug: 'abc' }, 'apsamo.com')).toBe('xabc abcd site site-app-1')
  })
})

describe('generateLaravelEnv', () => {
  const project = { name: 'Sunrise Bakery', databaseHost: 'deployhub-db-x', databaseName: 'app', databaseUser: 'appuser' }

  it('writes the real database password, quoted', () => {
    const env = generateLaravelEnv(project, 'bakery.com', "pa$s'word")
    expect(env).not.toContain('CHANGE_ME')
    expect(env).toContain('DB_PASSWORD="pa\\$s\'word"')
    expect(env).toContain("DB_HOST='deployhub-db-x'")
    expect(env).toContain("APP_NAME='Sunrise Bakery'")
    expect(env).toContain('APP_URL=https://bakery.com')
    expect(env.startsWith('# Managed by APSAMO Panel')).toBe(true)
  })

  it('omits database settings instead of writing placeholders', () => {
    for (const env of [
      generateLaravelEnv(project, null, ''),
      generateLaravelEnv({ ...project, databaseHost: null }, null, 'secret'),
      generateLaravelEnv({ ...project, databaseUser: null }, null, 'secret'),
    ]) {
      expect(env).not.toMatch(/^DB_/m)
      expect(env).not.toContain("'db'")
      expect(env).not.toContain('laravel')
    }
  })
})
