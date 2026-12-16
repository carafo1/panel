/**
 * WordPress update operations for automatic updates (lib/wp-auto-update.ts)
 * ===========================================================================
 *
 * Three things, each over the same WP-CLI path as the WordPress tab (runWp:
 * a throwaway `wordpress:cli` container with the site's volumes, on the
 * `deployhub` network):
 *
 *   readInventory  core version, the MINOR core update on offer, plugins and
 *                  themes with their available updates (read-only)
 *   applyUpdates   exactly the planned updates: `wp core update --minor`
 *                  (never a major release), named plugins, named themes
 *   checkHealth    GET / and /wp-login.php from inside the platform network
 *                  (PHP in the wordpress:cli container, so the host needs no
 *                  curl): HTTP status and known PHP-fatal markers. Requests go
 *                  straight to the site's container with the site's Host and
 *                  X-Forwarded-Proto: https, which is what Caddy sends.
 *
 * Every slug is validated and shell-quoted. In DEMO MODE the in-memory model
 * of lib/vps/wordpress is used, so the UI can be exercised end to end.
 */
import { shellQuote } from './ssh'
import { demoState, lastLine, parseJsonArray, runWp, type Site, type WpExtension } from './wordpress'
import { siteHostname } from '@/lib/site-address'

export interface WpInventory {
  coreVersion: string | null
  /** Versions offered by `wp core check-update --minor` (minor/security only). */
  coreUpdates: string[]
  plugins: WpExtension[]
  themes: WpExtension[]
}

export interface UpdatePlan {
  /** Target minor core version, or null for no core update. */
  core: string | null
  plugins: string[]
  themes: string[]
}

export interface HealthCheck {
  path: string
  status: number
  /** Fatal-error markers found in the response body. */
  markers: string[]
  error?: string
}

/** Strings that mean PHP or WordPress failed while building the page. */
export const FATAL_MARKERS = [
  'PHP Fatal error',
  '<b>Fatal error</b>',
  'PHP Parse error',
  '<b>Parse error</b>',
  'There has been a critical error on this website',
  'Error establishing a database connection',
] as const

/** The paths the health check requests. */
export const HEALTH_PATHS = ['/', '/wp-login.php'] as const

/** Which FATAL_MARKERS a body contains (case-insensitive, like PHP stripos). */
export function findFatalMarkers(body: string): string[] {
  const lower = (body || '').toLowerCase()
  return FATAL_MARKERS.filter((m) => lower.includes(m.toLowerCase()))
}

const SLUG = /^[a-z0-9][a-z0-9_.-]{0,99}$/

/** Sections of a `@@name` separated WP-CLI script output. */
function sections(output: string): Record<string, string> {
  const out: Record<string, string> = {}
  let current = ''
  for (const line of output.split('\n')) {
    const m = /^@@(\w+)$/.exec(line.trim())
    if (m) {
      current = m[1]
      out[current] = ''
    } else if (current) {
      out[current] += line + '\n'
    }
  }
  return out
}

// ─── Inventory ─────────────────────────────────────────────────────────────

export async function readInventory(site: Site, demo: boolean): Promise<WpInventory> {
  if (demo) {
    const s = demoState(site.id)
    // The demo offers 6.7.1 to a 6.6.x site: a MAJOR release, never automatic.
    return {
      coreVersion: s.coreVersion,
      coreUpdates: [],
      plugins: s.plugins.map((p) => ({ ...p })),
      themes: s.themes.map((t) => ({ ...t })),
    }
  }
  const S = '--skip-plugins --skip-themes'
  const script = [
    "echo; echo '@@core'; wp core version 2>/dev/null",
    `echo; echo '@@update'; wp core check-update --minor --format=json ${S} 2>/dev/null`,
    `echo; echo '@@plugins'; wp plugin list --fields=name,title,status,version,update,update_version --format=json ${S} 2>/dev/null`,
    `echo; echo '@@themes'; wp theme list --fields=name,title,status,version,update,update_version --format=json ${S} 2>/dev/null`,
    'echo',
  ].join('\n')
  const { output } = await runWp(site, script, 180_000, [], { requireRunning: true })
  const sec = sections(output)
  const coreVersion = (sec.core || '').trim().split('\n').pop()?.trim() || null
  if (!coreVersion || !(sec.plugins || '').includes('[')) {
    throw new Error(
      !coreVersion
        ? 'WordPress files were not found in this website.'
        : 'WordPress did not respond — its database may be unreachable.'
    )
  }
  return {
    coreVersion,
    coreUpdates: parseJsonArray<{ version: string }>(sec.update || '')
      .map((u) => String(u.version || ''))
      .filter(Boolean),
    plugins: parseJsonArray<WpExtension>(sec.plugins || ''),
    themes: parseJsonArray<WpExtension>(sec.themes || ''),
  }
}

// ─── Applying updates ──────────────────────────────────────────────────────

/** The WP-CLI script for a plan. Pure (unit-tested); slugs are validated. */
export function buildUpdateScript(plan: UpdatePlan): string {
  const S = '--skip-plugins --skip-themes'
  const lines = ['rc=0']
  if (plan.core) {
    // --minor: only x.y.Z releases of the installed x.y. Never a major update.
    lines.push(`wp core update --minor ${S} || rc=1`)
    lines.push(`wp core update-db ${S} || rc=1`)
  }
  const quote = (list: string[], what: string) =>
    list.map((s) => {
      if (!SLUG.test(s)) throw new Error(`Invalid ${what} slug: ${s}`)
      return shellQuote(s)
    })
  if (plan.plugins.length) lines.push(`wp plugin update ${quote(plan.plugins, 'plugin').join(' ')} ${S} || rc=1`)
  if (plan.themes.length) lines.push(`wp theme update ${quote(plan.themes, 'theme').join(' ')} ${S} || rc=1`)
  // A run that stopped half-way can leave WordPress's .maintenance file behind.
  // The site was healthy (not in maintenance) before updating, so lift it.
  lines.push(`if wp maintenance-mode is-active ${S} >/dev/null 2>&1; then wp maintenance-mode deactivate ${S} >/dev/null 2>&1; fi`)
  lines.push('exit $rc')
  return lines.join('\n')
}

export interface ApplyResult {
  ok: boolean
  /** Last meaningful WP-CLI line when something failed. */
  error?: string
  output: string
}

export async function applyUpdates(site: Site, demo: boolean, plan: UpdatePlan): Promise<ApplyResult> {
  if (demo) {
    const s = demoState(site.id)
    if (plan.core) s.coreVersion = plan.core
    for (const list of [plan.plugins.length ? s.plugins.filter((p) => plan.plugins.includes(p.name)) : [], plan.themes.length ? s.themes.filter((t) => plan.themes.includes(t.name)) : []]) {
      for (const x of list) {
        if (x.update === 'available') Object.assign(x, { version: x.update_version, update: 'none', update_version: '' })
      }
    }
    return { ok: true, output: `[demo] ${buildUpdateScript(plan).split('\n').filter((l) => l.startsWith('wp ')).join('; ')}` }
  }
  const { output, exitCode } = await runWp(site, buildUpdateScript(plan), 600_000, [], { requireRunning: true })
  return exitCode === 0 ? { ok: true, output: output.slice(-4000) } : { ok: false, error: lastLine(output), output: output.slice(-4000) }
}

// ─── Health check ──────────────────────────────────────────────────────────

/**
 * PHP run inside the wordpress:cli container. Follows up to three redirects
 * that stay on the site's own host (e.g. to the www. form), never elsewhere.
 * Prints one `@@HC {json}` line per path. Pure (unit-tested).
 */
export function buildHealthScript(opts: { base: string; host: string }): string {
  const host = opts.host.toLowerCase()
  const cfg = {
    base: opts.base.replace(/\/+$/, ''),
    host,
    hosts: [host.replace(/^www\./, '')],
    paths: [...HEALTH_PATHS],
    markers: [...FATAL_MARKERS],
  }
  const b64 = Buffer.from(JSON.stringify(cfg)).toString('base64')
  const php = [
    `$c=json_decode(base64_decode("${b64}"),true);`,
    'foreach($c["paths"] as $p){',
    ' $url=$c["base"].$p; $host=$c["host"]; $status=0; $body=""; $err="";',
    ' for($i=0;$i<4;$i++){',
    '  $ctx=stream_context_create(["http"=>["method"=>"GET","header"=>"Host: ".$host."\\r\\nX-Forwarded-Proto: https\\r\\nUser-Agent: ApsamoHealthCheck/1.0\\r\\nAccept: text/html\\r\\n","follow_location"=>0,"ignore_errors"=>true,"timeout"=>25]]);',
    '  $body=@file_get_contents($url,false,$ctx);',
    '  $hdr=function_exists("http_get_last_response_headers")?(http_get_last_response_headers()?:[]):(isset($http_response_header)?$http_response_header:[]);',
    '  $status=0; $loc="";',
    '  foreach($hdr as $h){ if(preg_match("#^HTTP/\\S+\\s+(\\d{3})#",$h,$m)){$status=(int)$m[1];$loc="";} elseif(stripos($h,"Location:")===0){$loc=trim(substr($h,9));} }',
    '  if($body===false){$body=""; if(!$status){$err="no response";}}',
    '  if($status>=300&&$status<400&&$loc!==""){',
    '   $u=parse_url($loc); $h2=isset($u["host"])?strtolower($u["host"]):$host;',
    '   if(in_array(preg_replace("/^www\\./","",$h2),$c["hosts"],true)){ $host=$h2; $url=$c["base"].(isset($u["path"])?$u["path"]:"/").(isset($u["query"])?"?".$u["query"]:""); continue; }',
    '  }',
    '  break;',
    ' }',
    ' $found=[]; foreach($c["markers"] as $mk){ if(stripos($body,$mk)!==false){$found[]=$mk;} }',
    ' echo "@@HC ".json_encode(["path"=>$p,"status"=>$status,"markers"=>$found,"error"=>$err]).PHP_EOL;',
    '}',
  ].join('\n')
  return `php -d display_errors=0 -r ${shellQuote(php)}`
}

/** Parse the `@@HC` lines of buildHealthScript's output. */
export function parseHealthOutput(output: string): HealthCheck[] {
  const out: HealthCheck[] = []
  for (const line of output.split('\n')) {
    const m = /^@@HC (\{.*\})\s*$/.exec(line.trim())
    if (!m) continue
    try {
      const v = JSON.parse(m[1]) as { path?: unknown; status?: unknown; markers?: unknown; error?: unknown }
      out.push({
        path: String(v.path ?? ''),
        status: Number(v.status) || 0,
        markers: Array.isArray(v.markers) ? v.markers.map(String) : [],
        ...(v.error ? { error: String(v.error) } : {}),
      })
    } catch {
      /* not a result line */
    }
  }
  return out
}

/** Where the health check sends its requests, and with which Host. */
export function healthTarget(site: Pick<Site, 'containerName' | 'containerPort' | 'customDomain' | 'subdomain'> & { websiteDomains?: Array<{ domain: string; verified: boolean; isPrimary: boolean }> }) {
  const port = site.containerPort || 80
  const host = siteHostname(site) || site.customDomain || site.subdomain
  return { base: `http://${site.containerName}${port === 80 ? '' : `:${port}`}`, host }
}

/**
 * @param hostOverride  the site's public host when the caller knows it better
 *                      (e.g. a verified WebsiteDomain row; Site has no relations)
 */
export async function checkHealth(site: Site, demo: boolean, hostOverride?: string | null): Promise<HealthCheck[]> {
  if (demo) return HEALTH_PATHS.map((path) => ({ path, status: 200, markers: [] }))
  const target = healthTarget(site)
  const base = target.base
  const host = hostOverride || target.host
  const { output } = await runWp(site, buildHealthScript({ base, host }), 120_000, [], { requireRunning: true })
  return parseHealthOutput(output)
}
