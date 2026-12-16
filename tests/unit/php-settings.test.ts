/**
 * PHP settings (lib/php-settings): which sites have them, the versions each
 * can run, the plan's limits, validation, and how the values are rendered
 * into php.ini (WordPress, mounted) and the Dockerfile (PHP / Laravel), plus
 * the WordPress image tag and error-log mount in docker-compose.yml.
 */
import { describe, it, expect } from 'bun:test'
import {
  DEFAULT_PHP_VERSION,
  WORDPRESS_PHP_VERSIONS,
  currentPhpVersion,
  effectivePhpValues,
  phpDefaults,
  phpIniDirectives,
  phpLimits,
  phpSiteKind,
  phpVersionsFor,
  postMaxMB,
  storedPhpOverrides,
  storedPhpSettings,
  validatePhpSettings,
  wordpressImage,
} from '../../src/lib/php-settings'
import { sitePhpIni, WORDPRESS_PHP_ERROR_LOG, phpMemoryLimitMB } from '../../src/lib/vps/php-sizing'
import { __deployerTestHooks as hooks } from '../../src/lib/vps/deployer'
import { advancedSectionsFor, resolveHash } from '../../src/components/hosting/site/site-areas'

const WP = { deploymentMethod: 'wordpress', stack: 'wordpress', framework: 'wordpress' }
const valid = { version: '8.3', uploadMaxMB: 128, memoryLimitMB: 256, maxExecutionTime: 120, maxInputVars: 5000 }

describe('which sites have PHP settings', () => {
  it('WordPress, PHP and Laravel sites built by the method pipeline', () => {
    expect(phpSiteKind(WP)).toBe('wordpress')
    expect(phpSiteKind({ deploymentMethod: 'php', stack: 'php' })).toBe('php')
    expect(phpSiteKind({ deploymentMethod: 'laravel', stack: 'php', framework: 'laravel' })).toBe('laravel')
  })

  it('not Node, static, or legacy rows without a method (their compose writes no php.ini)', () => {
    expect(phpSiteKind({ deploymentMethod: 'nodejs', stack: 'nodejs' })).toBeNull()
    expect(phpSiteKind({ deploymentMethod: 'static' })).toBeNull()
    expect(phpSiteKind({ stack: 'wordpress', framework: 'wordpress' })).toBeNull()
    expect(phpSiteKind(null)).toBeNull()
  })
})

describe('PHP versions', () => {
  it('WordPress offers the official image tags, with 8.2 (what every site ran) still there', () => {
    expect(phpVersionsFor('wordpress')).toEqual(WORDPRESS_PHP_VERSIONS)
    expect(WORDPRESS_PHP_VERSIONS).toContain(DEFAULT_PHP_VERSION)
  })

  it('PHP and Laravel offer what the new-website wizard offers', () => {
    expect(phpVersionsFor('php')).toEqual(['8.3', '8.2', '8.1', '8.0', '7.4'])
    expect(phpVersionsFor('laravel')).toEqual(['8.3', '8.2', '8.1', '8.0'])
  })

  it('the WordPress image tag only ever carries an offered version', () => {
    expect(wordpressImage('8.3')).toBe('wordpress:php8.3-apache')
    expect(wordpressImage(null)).toBe('wordpress:php8.2-apache')
    expect(wordpressImage('7.4')).toBe('wordpress:php8.2-apache')
    expect(wordpressImage('8.3\nimage: evil')).toBe('wordpress:php8.2-apache')
    expect(currentPhpVersion('  8.1 ')).toBe('8.1')
    expect(currentPhpVersion('latest')).toBe('8.2')
  })
})

describe('plan limits and defaults', () => {
  it('memory_limit is bounded by the container (half of it, 128–2048 MB)', () => {
    expect(phpLimits(512).memoryLimitMB).toEqual({ min: 64, max: 256 })
    expect(phpLimits(1024).memoryLimitMB.max).toBe(512)
    expect(phpLimits(2048).memoryLimitMB.max).toBe(1024)
    expect(phpLimits(16384).memoryLimitMB.max).toBe(2048)
    // Never below the default a small container already gets.
    expect(phpLimits(256).memoryLimitMB.max).toBe(192)
    expect(phpLimits(null).memoryLimitMB.max).toBe(512) // unknown plan → 1 GB
  })

  it('bigger plans allow bigger uploads, longer requests and more input variables', () => {
    expect(phpLimits(1024).uploadMaxMB.max).toBe(256)
    expect(phpLimits(2048).uploadMaxMB.max).toBe(512)
    expect(phpLimits(1024).maxExecutionTime.max).toBe(300)
    expect(phpLimits(4096).maxExecutionTime.max).toBe(600)
    expect(phpLimits(1024).maxInputVars.max).toBe(10000)
    expect(phpLimits(4096).maxInputVars.max).toBe(20000)
  })

  it('defaults are what the platform has always written, and always within the limits', () => {
    expect(phpDefaults('wordpress', 1024)).toEqual({ uploadMaxMB: 256, memoryLimitMB: 256, maxExecutionTime: 300, maxInputVars: 5000 })
    expect(phpDefaults('php', 1024)).toEqual({ uploadMaxMB: 128, memoryLimitMB: 256, maxExecutionTime: 120, maxInputVars: 3000 })
    expect(phpDefaults('php', 512).memoryLimitMB).toBe(phpMemoryLimitMB(512))
    for (const ram of [256, 512, 1024, 2048, 4096, 8192]) {
      for (const kind of ['wordpress', 'php', 'laravel'] as const) {
        const d = phpDefaults(kind, ram)
        const l = phpLimits(ram)
        for (const f of Object.keys(d) as Array<keyof typeof d>) {
          expect(d[f]).toBeGreaterThanOrEqual(l[f].min)
          expect(d[f]).toBeLessThanOrEqual(l[f].max)
        }
      }
    }
  })

  it('post_max_size follows the upload size', () => {
    expect(postMaxMB(256)).toBe(272)
    expect(phpIniDirectives(effectivePhpValues('wordpress', 1024, { uploadMaxMB: 64 }))).toContain('post_max_size = 80M')
  })
})

describe('validation', () => {
  const ctx = { kind: 'wordpress' as const, ramMB: 1024, currentVersion: '8.2' }

  it('accepts values within the plan, numbers or numeric strings', () => {
    const r = validatePhpSettings(valid, ctx)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toEqual({ version: '8.3', values: { uploadMaxMB: 128, memoryLimitMB: 256, maxExecutionTime: 120, maxInputVars: 5000 } })
    expect(validatePhpSettings({ ...valid, uploadMaxMB: '64' }, ctx).ok).toBe(true)
  })

  it('refuses memory over half the container, uploads over the plan, and non-integers', () => {
    const r = validatePhpSettings({ ...valid, memoryLimitMB: 600, uploadMaxMB: 1024, maxInputVars: 12.5 }, ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.map((e) => e.field).sort()).toEqual(['maxInputVars', 'memoryLimitMB', 'uploadMaxMB'])
      expect(r.errors.find((e) => e.field === 'memoryLimitMB')!.message).toContain('between 64 and 512 MB')
    }
    expect(validatePhpSettings({ ...valid, maxExecutionTime: 5 }, ctx).ok).toBe(false)
    expect(validatePhpSettings({ ...valid, maxExecutionTime: '1e3' }, ctx).ok).toBe(false)
    expect(validatePhpSettings({ ...valid, memoryLimitMB: undefined }, ctx).ok).toBe(false)
  })

  it('refuses a version the site type cannot run, but always keeps the current one', () => {
    const r = validatePhpSettings({ ...valid, version: '7.4' }, ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0].field).toBe('version')
    expect(validatePhpSettings({ ...valid, version: '7.4' }, { ...ctx, kind: 'php' }).ok).toBe(true)
    // A WordPress site somehow on 8.1 can still save its other settings.
    expect(validatePhpSettings({ ...valid, version: '8.1' }, { ...ctx, currentVersion: '8.1' }).ok).toBe(true)
    expect(validatePhpSettings({ ...valid, version: '' }, ctx).ok).toBe(false)
  })

  it('refuses a missing or non-object body', () => {
    expect(validatePhpSettings(null, ctx).ok).toBe(false)
    expect(validatePhpSettings([1], ctx).ok).toBe(false)
  })
})

describe('stored settings', () => {
  it('only integers survive, clamped to absolute bounds (they reach a RUN line)', () => {
    expect(
      storedPhpOverrides({ php: { uploadMaxMB: 64, memoryLimitMB: '512M; rm -rf /', maxExecutionTime: 1e9, maxInputVars: 1.5 } })
    ).toEqual({ uploadMaxMB: 64, maxExecutionTime: 3600 })
    expect(storedPhpOverrides({})).toEqual({})
    expect(storedPhpOverrides({ php: 'x' })).toEqual({})
    expect(storedPhpSettings({ php: { previousVersion: '8.2', updatedAt: '2026-12-01T00:00:00.000Z' } })).toEqual({
      previousVersion: '8.2',
      updatedAt: '2026-12-01T00:00:00.000Z',
    })
    expect(storedPhpSettings({ php: { previousVersion: '8.2; x' } }).previousVersion).toBeUndefined()
  })
})

describe('rendering', () => {
  it('WordPress php.ini without changes is byte-for-byte what it was', () => {
    const ini = sitePhpIni(1024)
    expect(ini).toContain(
      'memory_limit = 256M\nupload_max_filesize = 256M\npost_max_size = 272M\nmax_execution_time = 300\nmax_input_time = 300\nmax_input_vars = 5000\nexpose_php = Off\ndisplay_errors = Off\nlog_errors = On\nopcache.enable = 1'
    )
    expect(ini).not.toContain('error_log')
  })

  it('WordPress php.ini carries the saved values and the error log file', () => {
    const ini = sitePhpIni(1024, { uploadMaxMB: 64, memoryLimitMB: 384, maxExecutionTime: 60, maxInputVars: 8000 }, { errorLog: WORDPRESS_PHP_ERROR_LOG })
    expect(ini).toContain('memory_limit = 384M')
    expect(ini).toContain('upload_max_filesize = 64M')
    expect(ini).toContain('post_max_size = 80M')
    expect(ini).toContain('max_execution_time = 60')
    expect(ini).toContain('max_input_vars = 8000')
    expect(ini).toContain('error_log = /var/log/apsamo/php-errors.log')
    expect(ini).toContain('opcache.memory_consumption = 96')
    // A bad path is never written.
    expect(sitePhpIni(1024, {}, { errorLog: '/x\nauto_prepend_file=/etc/passwd' })).not.toContain('error_log')
  })

  it('the PHP / Laravel Dockerfile bakes in the saved values, on one RUN line', () => {
    const block = hooks.phpIniBlock(1024, { uploadMaxMB: 32, maxInputVars: 4000 }, 'php')
    expect(block.split('\n')).toHaveLength(1)
    expect(block).toContain("echo 'upload_max_filesize = 32M'")
    expect(block).toContain("echo 'post_max_size = 48M'")
    expect(block).toContain("echo 'max_input_vars = 4000'")
    expect(block).toContain("echo 'max_execution_time = 120'")
    expect(block).toContain("echo 'display_errors = Off'")

    const df = hooks.generateMethodDockerfile(
      'php',
      { name: 'Shop', slug: 'shop', runtimeVersion: '7.4', resourceRamMB: 1024 },
      { php: { memoryLimitMB: 384 } }
    )
    expect(df).toContain('FROM php:7.4-apache')
    expect(df).toContain("echo 'memory_limit = 384M'")
  })

  it('the WordPress compose uses the chosen PHP image and mounts the error log outside the site', () => {
    const yml = hooks.generateMethodCompose(
      'wordpress',
      { slug: 'blog', runtimeVersion: '8.4', resourceRamMB: 1024 },
      {},
      { containerName: 'deployhub-blog', deployPath: '/opt/x', containerPort: 80, externalPort: 30001, envVars: {} }
    )
    expect(yml).toContain('image: wordpress:php8.4-apache')
    expect(yml).toContain(`- ${hooks.PHP_LOG_MOUNT}`)
    expect(hooks.PHP_LOG_MOUNT).toBe('./logs:/var/log/apsamo')
    const legacy = hooks.generateMethodCompose(
      'wordpress',
      { slug: 'blog', runtimeVersion: null },
      {},
      { containerName: 'deployhub-blog', deployPath: '/opt/x', containerPort: 80, externalPort: 30001, envVars: {} }
    )
    expect(legacy).toContain('image: wordpress:php8.2-apache')
  })

  it('the log folder script never writes through a link (rename and remove only)', () => {
    const s = hooks.PHP_LOG_DIR_SCRIPT
    expect(s).toContain('if [ -L logs ]; then rm -f logs; fi')
    expect(s).toContain('chown 33:33 logs')
    expect(s).toContain('[ ! -L "$f" ]')
    expect(s).toContain('mv -f "$f" "$f.1"')
    expect(s).not.toMatch(/>\s*"\$f"/)
  })
})

describe('Advanced → PHP on the website page', () => {
  it('is listed for PHP sites only, and #php / #php-error-log open it', () => {
    expect(advancedSectionsFor(false, { wordpress: true, php: true }).map((s) => s.id)).toContain('php')
    expect(advancedSectionsFor(true, {}).map((s) => s.id)).not.toContain('php')
    expect(resolveHash('#php', 'wordpress', false, { wordpress: true, php: true })).toEqual({
      area: 'advanced',
      advanced: 'php',
      section: null,
    })
    expect(resolveHash('#php-error-log', 'apptools', true, { php: true }).advanced).toBe('php')
    // A static site has no PHP tool: the link falls back to Overview.
    expect(resolveHash('#php', null, true, {}).area).toBe('overview')
  })
})
