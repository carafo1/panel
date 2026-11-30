/**
 * Outgoing mail for customer websites — mailbox lifecycle.
 * ════════════════════════════════════════════════════════════════════════════
 * One Mailcow mailbox per site on the platform sending domain
 * (site-<slug>@<SITE_MAIL_DOMAIN>), its password encrypted in SiteMail.
 * How the site uses it is in lib/site-mail-config.ts.
 *
 * That mailbox is only the LOGIN (and envelope sender). The From visitors see
 * is always on a mail domain the owner hosts with us (default
 * noreply@<site domain>), allowed through the login's sender ACL (`@domain`).
 * The login address is never shown to customers (status, errors, deploy log).
 * Owners without any mail domain cannot turn sending on; sites enabled before
 * this rule keep sending as the login until a mail domain exists.
 *
 * Lifecycle:
 *   deploy (wordpress/php)  ensureSiteMail: create once (only when the owner
 *                           has a mail domain), repair if Mailcow creation
 *                           failed earlier, adopt the default sender, never
 *                           re-enable a site the owner switched off
 *   POST enable/disable/rotate/test   /api/hosting/[id]/mail
 *   project delete          removeSiteMail (lib/project-teardown)
 *
 * The password is never logged and never returned by any function here except
 * getSiteMailRuntime, whose output goes into the site's config only.
 */
import crypto from 'crypto'
import nodemailer from 'nodemailer'
import { db } from '@/lib/db'
import { encrypt, decrypt } from '@/lib/encryption'
import {
  createMailbox,
  updateMailbox,
  deleteMailbox,
  setMailboxRateLimit,
  setMailboxSenderAcl,
  isMailcowConfigured,
  mailcowDemoForbidden,
  friendlyMailcowError,
  MAIL_SERVER_NOT_CONFIGURED,
} from '@/lib/mailcow'
import {
  addressDomain,
  defaultFromAddress,
  generateSiteMailPassword,
  isSiteMailMethod,
  normalizeMailDomain,
  NEEDS_MAIL_DOMAIN_MESSAGE,
  senderAclFor,
  siteMailDomain,
  siteMailLocalPart,
  siteMailQuotaMB,
  siteMailRateLimitPerHour,
  siteMailSmtpHost,
  siteMailSmtpPort,
  type SiteMailRuntime,
} from '@/lib/site-mail-config'

export class SiteMailError extends Error {
  constructor(message: string, public status = 400, public code?: string) {
    super(message)
  }
}

/** Minimum time between two test emails for one site. */
export const TEST_COOLDOWN_MS = 60_000

const newPassword = () => generateSiteMailPassword((max) => crypto.randomInt(max))

function mailcowErrorText(err: string | undefined): string {
  return friendlyMailcowError(err).slice(0, 300)
}

/**
 * Status shape returned to the UI (no secrets). The internal site login
 * (site-…@<platform domain>) is NOT part of it: customers only ever see their
 * own address. Admins get it under `admin` for support.
 */
export interface SiteMailStatus {
  supported: boolean
  method: string | null
  enabled: boolean
  provisioned: boolean
  /** The saved sender on the customer's domain (what the site uses), or null. */
  fromAddress: string | null
  /**
   * When fromAddress is not saved: the address the site will send as once it
   * is turned on / saved (noreply@ the site's domain, or the first mail domain).
   */
  suggestedFromAddress: string | null
  fromName: string | null
  rateLimitPerHour: number | null
  lastError: string | null
  lastTest: { at: string; ok: boolean; message: string | null } | null
  /** Domains the owner hosts mail for with us — the only valid From domains. */
  fromDomains: string[]
  /** True when the owner hosts no mail domain: sending cannot be turned on. */
  needsMailDomain: boolean
  /** WordPress applies immediately; PHP needs a redeploy to rebuild msmtp. */
  appliesOn: 'immediately' | 'redeploy' | null
  /** Admins only: the internal login and mail server, for support. */
  admin?: { loginMailbox: string | null; smtpHost: string; smtpPort: number }
}

/** A mail domain that no longer receives mail cannot be a sender. */
const DEAD_DOMAIN_STATUSES = ['deleted', 'suspended', 'expired']

/**
 * Mail domains the owner hosts with us, sorted. Two products create them:
 *
 *   - Email Hosting (EmailService, status 'active')
 *   - the site's Email tab and domain provisioning (Domain with
 *     emailHosted=true, mailboxes in EmailMailbox) — e.g. info@ / admin@ /
 *     support@ created when a domain is set up with a website.
 *
 * Only the first used to be read, so owners whose mail came from the second
 * path got `fromDomains: []`. A Domain-backed name is skipped when an
 * EmailService for it exists that is not the owner's active one (another
 * tenant's, or the owner's suspended/cancelled service).
 */
export async function ownerMailDomains(ownerId: string): Promise<string[]> {
  const [services, domains] = await Promise.all([
    db.emailService.findMany({ where: { userId: ownerId, status: 'active' }, select: { domain: true } }),
    db.domain.findMany({
      where: { userId: ownerId, emailHosted: true, status: { notIn: DEAD_DOMAIN_STATUSES } },
      select: { name: true },
    }),
  ])
  const out = new Set(services.map((s) => normalizeMailDomain(s.domain)).filter(Boolean))
  const extra = [...new Set(domains.map((d) => normalizeMailDomain(d.name)).filter((d) => d && !out.has(d)))]
  if (extra.length) {
    const blocked = await db.emailService.findMany({
      where: { domain: { in: extra }, NOT: { userId: ownerId, status: 'active' } },
      select: { domain: true },
    })
    const blockedSet = new Set(blocked.map((b) => normalizeMailDomain(b.domain)))
    for (const d of extra) if (!blockedSet.has(d)) out.add(d)
  }
  return [...out].sort()
}

/** The site's own domains, most specific first: custom domain, primary, other verified. */
async function siteDomainsFor(projectId: string, customDomain: string | null): Promise<string[]> {
  const rows = await db.websiteDomain.findMany({
    where: { projectId, verified: true },
    select: { domain: true },
    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
  })
  return [customDomain, ...rows.map((r) => r.domain)].map(normalizeMailDomain).filter(Boolean)
}

/** Default sender for a project, or null when the owner hosts no mail domain. */
async function suggestedSender(projectId: string, customDomain: string | null, mailDomains: string[]): Promise<string | null> {
  if (!mailDomains.length) return null
  return defaultFromAddress(await siteDomainsFor(projectId, customDomain), mailDomains)
}

const LOGIN_PLACEHOLDER = "the website's sending account"

/** Remove the internal login (and any other site-* platform address) from customer-facing text. */
function redactLogin(text: string | null | undefined, login: string | null | undefined): string | null {
  if (!text) return text ?? null
  let out = text
  if (login) out = out.replace(new RegExp(escapeRe(login), 'gi'), LOGIN_PLACEHOLDER)
  const platform = siteMailDomain()
  if (platform) out = out.replace(new RegExp(`site-[a-z0-9-]+@${escapeRe(platform)}`, 'gi'), LOGIN_PLACEHOLDER)
  return out
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export async function getSiteMailStatus(projectId: string, opts: { admin?: boolean } = {}): Promise<SiteMailStatus> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { userId: true, customDomain: true, deploymentMethod: true, siteMail: true },
  })
  if (!project) throw new SiteMailError('Project not found', 404)
  const m = project.siteMail
  const method = project.deploymentMethod || null
  const fromDomains = await ownerMailDomains(project.userId)
  // A saved sender whose domain is no longer hosted is shown as not set.
  const saved = m?.fromAddress && fromDomains.includes(addressDomain(m.fromAddress)) ? m.fromAddress : null
  const shown = (t: string | null | undefined) => (opts.admin ? t ?? null : redactLogin(t, m?.address))
  const status: SiteMailStatus = {
    supported: isSiteMailMethod(method),
    method,
    enabled: !!m?.enabled,
    provisioned: !!m?.mailboxCreated,
    fromAddress: saved,
    suggestedFromAddress: saved ? null : await suggestedSender(projectId, project.customDomain, fromDomains),
    fromName: m?.fromName ?? null,
    rateLimitPerHour: m?.rateLimitPerHour ?? null,
    lastError: shown(m?.lastError),
    lastTest: m?.lastTestAt
      ? { at: m.lastTestAt.toISOString(), ok: !!m.lastTestOk, message: shown(m.lastTestMessage) }
      : null,
    fromDomains,
    needsMailDomain: fromDomains.length === 0,
    appliesOn: method === 'wordpress' ? 'immediately' : method === 'php' ? 'redeploy' : null,
  }
  if (opts.admin) {
    status.admin = { loginMailbox: m?.address ?? null, smtpHost: siteMailSmtpHost(), smtpPort: siteMailSmtpPort() }
  }
  return status
}

/**
 * Give a provisioned site with no saved sender the default sender on the
 * owner's domain (sender ACL first, then the database). Best-effort.
 */
async function adoptDefaultSender(
  row: { id: string; address: string; fromAddress: string | null; mailboxCreated: boolean },
  project: { id: string; userId: string; customDomain: string | null },
  log: (m: string) => void
): Promise<void> {
  if (row.fromAddress || !row.mailboxCreated) return
  const from = await suggestedSender(project.id, project.customDomain, await ownerMailDomains(project.userId))
  if (!from) return
  const acl = await setMailboxSenderAcl(row.address, senderAclFor(from))
  if (!acl.success) {
    log(`Website email: could not allow ${from} yet (${mailcowErrorText(acl.error)}). The next deploy retries.`)
    return
  }
  await db.siteMail.update({ where: { id: row.id }, data: { fromAddress: from } })
  log(`Website email sends as ${from}.`)
}

/** Pick an address no other site holds. */
async function freeAddress(slug: string): Promise<string> {
  const domain = siteMailDomain()
  if (!domain) throw new SiteMailError('No sending domain is configured (SITE_MAIL_DOMAIN / NO_REPLY_EMAIL).', 503)
  for (let i = 0; i < 5; i++) {
    const local = siteMailLocalPart(slug, i === 0 ? undefined : crypto.randomBytes(3).toString('hex'))
    const address = `${local}@${domain}`
    const taken = await db.siteMail.findUnique({ where: { address }, select: { id: true } })
    if (!taken) return address
  }
  throw new SiteMailError('Could not choose a sending address for this site.', 500)
}

/**
 * Create the Mailcow mailbox for a row whose mailbox does not exist yet.
 * An existing mailbox under our site-* name is an orphan of an earlier
 * attempt (the address is unique in our table): take it over with our password.
 */
async function provisionMailbox(row: { id: string; address: string; passwordEnc: string; rateLimitPerHour: number; fromAddress: string | null }, displayName: string): Promise<boolean> {
  const [localPart, domain] = row.address.split('@')
  const password = decrypt(row.passwordEnc)
  let res = await createMailbox({ localPart, domain, password, name: displayName, quota: siteMailQuotaMB() })
  if (!res.success && /object_exists|is_alias_or_mailbox/i.test(res.error || '')) {
    res = await updateMailbox({ address: row.address, password, active: true })
  }
  if (!res.success) {
    await db.siteMail.update({ where: { id: row.id }, data: { lastError: mailcowErrorText(res.error) } })
    return false
  }
  const problems: string[] = []
  const rl = await setMailboxRateLimit(row.address, row.rateLimitPerHour, 'h')
  if (!rl.success) problems.push(`rate limit not applied: ${mailcowErrorText(rl.error)}`)
  if (row.fromAddress) {
    const acl = await setMailboxSenderAcl(row.address, senderAclFor(row.fromAddress))
    if (!acl.success) problems.push(`From address not allowed yet: ${mailcowErrorText(acl.error)}`)
  }
  await db.siteMail.update({
    where: { id: row.id },
    data: { mailboxCreated: true, lastError: problems.length ? problems.join('; ') : null },
  })
  return true
}

/**
 * Make sure a WordPress/PHP site has a working sending identity. Called by the
 * deployer; idempotent. Never throws — a mail problem must not fail a deploy —
 * and returns the runtime config, or null when mail is off or unavailable.
 */
export async function ensureSiteMail(projectId: string, log: (m: string) => void = () => {}): Promise<SiteMailRuntime | null> {
  try {
    const project = await db.project.findUnique({
      where: { id: projectId },
      select: { id: true, userId: true, customDomain: true, slug: true, name: true, deploymentMethod: true, siteMail: true },
    })
    if (!project || !isSiteMailMethod(project.deploymentMethod)) return null
    let row = project.siteMail
    if (row && !row.enabled) {
      log('Outgoing mail is switched off for this site.')
      return null
    }
    if (mailcowDemoForbidden()) {
      log(`Outgoing mail not set up: ${MAIL_SERVER_NOT_CONFIGURED}.`)
      return null
    }
    if (!row) {
      // A new site only sends from the customer's own domain. Without one the
      // platform address would be the From, which customers must never get.
      const from = await suggestedSender(projectId, project.customDomain, await ownerMailDomains(project.userId))
      if (!from) {
        log(`Website email not set up: ${NEEDS_MAIL_DOMAIN_MESSAGE}`)
        return null
      }
      const address = await freeAddress(project.slug)
      try {
        row = await db.siteMail.create({
          data: {
            projectId,
            address,
            passwordEnc: encrypt(newPassword()),
            rateLimitPerHour: siteMailRateLimitPerHour(),
            fromAddress: from,
          },
        })
      } catch {
        // A concurrent deploy/API call created it first.
        row = await db.siteMail.findUnique({ where: { projectId } })
        if (!row) throw new Error('could not create the site mail record')
      }
    }
    if (!row.mailboxCreated) {
      const ok = await provisionMailbox(row, `Website ${project.name}`.slice(0, 100))
      if (!ok) {
        const fresh = await db.siteMail.findUnique({ where: { id: row.id }, select: { lastError: true } })
        log(`Outgoing mail not set up yet: ${redactLogin(fresh?.lastError, row.address) || 'mail server error'}. The next deploy retries.`)
        return null
      }
      // Deploy logs are customer-visible: never name the internal login.
      log(row.fromAddress
        ? `Outgoing mail: sending as ${row.fromAddress} (${row.rateLimitPerHour}/hour).`
        : `Outgoing mail is set up (${row.rateLimitPerHour}/hour).`)
    } else {
      await adoptDefaultSender(row, project, log)
    }
    return getSiteMailRuntime(projectId)
  } catch (err) {
    log(`Outgoing mail not set up: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** Runtime config (with the plaintext password) for an enabled, provisioned site. */
export async function getSiteMailRuntime(projectId: string): Promise<SiteMailRuntime | null> {
  const row = await db.siteMail.findUnique({ where: { projectId } })
  if (!row || !row.enabled || !row.mailboxCreated) return null
  let password: string
  try {
    password = decrypt(row.passwordEnc)
  } catch {
    return null
  }
  return {
    host: siteMailSmtpHost(),
    port: siteMailSmtpPort(),
    user: row.address,
    password,
    from: row.fromAddress || row.address,
    fromName: row.fromName,
  }
}

async function projectFor(projectId: string) {
  const p = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, userId: true, customDomain: true, slug: true, name: true, deploymentMethod: true },
  })
  if (!p) throw new SiteMailError('Project not found', 404)
  if (!isSiteMailMethod(p.deploymentMethod)) {
    throw new SiteMailError('Outgoing mail is available for WordPress and PHP sites only.', 422)
  }
  if (mailcowDemoForbidden()) throw new SiteMailError(MAIL_SERVER_NOT_CONFIGURED, 503)
  return p
}

/**
 * Turn sending on (creating the mailbox if needed) and set the From.
 *
 * The From is always on a mail domain the PROJECT OWNER hosts with us (see
 * ownerMailDomains): an explicit `fromAddress` outside them is refused (422);
 * `fromAddress: null`, or no saved sender, picks the default
 * (noreply@<site domain> or the first mail domain). With no mail domain at
 * all, enabling is refused (409, code NEEDS_MAIL_DOMAIN): the platform
 * address is never used as a From for a newly enabled site.
 */
export async function enableSiteMail(
  projectId: string,
  input: { fromAddress?: string | null; fromName?: string | null }
): Promise<void> {
  const p = await projectFor(projectId)
  const domains = await ownerMailDomains(p.userId)
  if (!domains.length) throw new SiteMailError(NEEDS_MAIL_DOMAIN_MESSAGE, 409, 'NEEDS_MAIL_DOMAIN')
  if (input.fromAddress && !domains.includes(addressDomain(input.fromAddress))) {
    throw new SiteMailError('The From address must be on an email domain you host with us.', 422, 'FROM_DOMAIN_NOT_ALLOWED')
  }

  const existing = await db.siteMail.findUnique({ where: { projectId } })
  const savedOk = !!existing?.fromAddress && domains.includes(addressDomain(existing.fromAddress))
  // The sender to save: the explicit one, else the default when none is saved
  // (or the saved one's domain is no longer hosted). undefined = keep.
  let from: string | undefined
  if (input.fromAddress) from = input.fromAddress
  else if (input.fromAddress === null || !savedOk) {
    from = (await suggestedSender(projectId, p.customDomain, domains)) ?? undefined
  }

  let row = existing
  if (!row) {
    await ensureSiteMail(projectId)
    row = await db.siteMail.findUnique({ where: { projectId } })
    if (!row) throw new SiteMailError('Could not set up the sending mailbox.', 502)
  }
  const data: { enabled: boolean; fromAddress?: string; fromName?: string | null; lastError?: null } = { enabled: true }
  if (from !== undefined) data.fromAddress = from
  if (input.fromName !== undefined) data.fromName = input.fromName

  if (!row.mailboxCreated) {
    row = await db.siteMail.update({ where: { id: row.id }, data })
    const ok = await provisionMailbox(row, `Website ${p.name}`.slice(0, 100))
    if (!ok) {
      const lastError = (await db.siteMail.findUnique({ where: { id: row.id } }))?.lastError
      throw new SiteMailError(`The mail server refused the mailbox: ${redactLogin(lastError, row.address) || 'unknown error'}`, 502)
    }
    return
  }

  // Mail server first, database second: a saved From the server does not
  // allow yet would make every message from the site bounce.
  const active = await updateMailbox({ address: row.address, active: true })
  if (!active.success) throw new SiteMailError(`Could not activate the mailbox: ${redactLogin(mailcowErrorText(active.error), row.address)}`, 502)
  // The ACL allows the whole domain, so a new part before the @ alone needs
  // no change. It is still set on every save that touches the sender: cheap,
  // and it repairs an ACL lost on the mail server.
  if (from !== undefined || input.fromAddress !== undefined) {
    const target = from ?? row.fromAddress
    const acl = await setMailboxSenderAcl(row.address, senderAclFor(target))
    if (!acl.success) throw new SiteMailError(`Could not allow that From address: ${redactLogin(mailcowErrorText(acl.error), row.address)}`, 502)
  }
  data.lastError = null
  await db.siteMail.update({ where: { id: row.id }, data })
}

/** Stop sending: deactivate the mailbox (kept, so enabling again is instant). */
export async function disableSiteMail(projectId: string): Promise<void> {
  await projectFor(projectId)
  const row = await db.siteMail.findUnique({ where: { projectId } })
  if (!row) {
    // Record the choice so the next deploy does not provision one.
    const address = await freeAddress((await db.project.findUnique({ where: { id: projectId }, select: { slug: true } }))!.slug)
    await db.siteMail.create({
      data: { projectId, address, passwordEnc: encrypt(newPassword()), enabled: false, rateLimitPerHour: siteMailRateLimitPerHour() },
    })
    return
  }
  if (row.mailboxCreated) {
    const res = await updateMailbox({ address: row.address, active: false })
    if (!res.success) throw new SiteMailError(`Could not deactivate the mailbox: ${redactLogin(mailcowErrorText(res.error), row.address)}`, 502)
  }
  await db.siteMail.update({ where: { id: row.id }, data: { enabled: false } })
}

/** New random password in Mailcow first, then in the database. */
export async function rotateSiteMailPassword(projectId: string): Promise<void> {
  await projectFor(projectId)
  const row = await db.siteMail.findUnique({ where: { projectId } })
  if (!row || !row.mailboxCreated) throw new SiteMailError('Outgoing mail is not set up for this site yet.', 409)
  const password = newPassword()
  const res = await updateMailbox({ address: row.address, password })
  if (!res.success) throw new SiteMailError(`The mail server refused the new password: ${redactLogin(mailcowErrorText(res.error), row.address)}`, 502)
  await db.siteMail.update({ where: { id: row.id }, data: { passwordEnc: encrypt(password), lastError: null } })
}

/** PHP snippet a test runs inside the site container. The recipient comes from the environment. */
export function containerTestScript(method: 'wordpress' | 'php'): string {
  const subject = 'Test email from your website'
  const body = 'This test was sent by your website through the hosting mail server. If you can read it, your site can send email.'
  if (method === 'wordpress') {
    return [
      "$_SERVER['HTTP_HOST'] = $_SERVER['HTTP_HOST'] ?? 'localhost';",
      "define('WP_USE_THEMES', false);",
      "require '/var/www/html/wp-load.php';",
      "$err = '';",
      "add_action('wp_mail_failed', function ($e) use (&$err) { $err = $e->get_error_message(); });",
      `$ok = wp_mail(getenv('APSAMO_TEST_TO'), '${subject}', '${body}');`,
      "echo $ok ? 'APSAMO_MAIL_OK' : ('APSAMO_MAIL_FAIL ' . $err);",
    ].join(' ')
  }
  return `$ok = mail(getenv('APSAMO_TEST_TO'), '${subject}', '${body}'); echo $ok ? 'APSAMO_MAIL_OK' : 'APSAMO_MAIL_FAIL mail() returned false';`
}

/**
 * Send a test email to the project OWNER's account address.
 *
 * Where the site is deployed on a real server, the email is sent from INSIDE
 * the site container (the path real mail takes). Otherwise the panel sends it
 * over SMTP with the site's credentials, which proves the mailbox and the
 * mail server but not the container's network path; `via` says which.
 */
export async function sendSiteMailTest(
  projectId: string,
  runInContainer: (method: 'wordpress' | 'php', script: string, to: string) => Promise<{ ok: boolean; message: string } | null>
): Promise<{ ok: boolean; message: string; to: string; via: 'container' | 'panel' | 'simulated' }> {
  const p = await projectFor(projectId)
  const row = await db.siteMail.findUnique({ where: { projectId } })
  if (!row || !row.enabled || !row.mailboxCreated) {
    throw new SiteMailError('Turn outgoing mail on before sending a test.', 409)
  }
  if (row.lastTestAt && Date.now() - row.lastTestAt.getTime() < TEST_COOLDOWN_MS) {
    throw new SiteMailError('Please wait a minute between test emails.', 429)
  }
  const owner = await db.user.findUnique({ where: { id: p.userId }, select: { email: true } })
  if (!owner?.email) throw new SiteMailError('The site owner has no email address.', 409)
  const to = owner.email
  // Claim the cooldown slot before sending so parallel requests cannot both send.
  await db.siteMail.update({ where: { id: row.id }, data: { lastTestAt: new Date() } })

  let result: { ok: boolean; message: string; via: 'container' | 'panel' | 'simulated' }
  if (!isMailcowConfigured()) {
    result = { ok: true, message: 'Simulated: no mail server is configured in this environment.', via: 'simulated' }
  } else {
    const inContainer = await runInContainer(p.deploymentMethod as 'wordpress' | 'php', containerTestScript(p.deploymentMethod as 'wordpress' | 'php'), to).catch(
      (e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) })
    )
    if (inContainer) {
      result = { ...inContainer, via: 'container' }
    } else {
      const rt = await getSiteMailRuntime(projectId)
      if (!rt) throw new SiteMailError('Outgoing mail is not set up for this site yet.', 409)
      try {
        const t = nodemailer.createTransport({
          host: rt.host,
          port: rt.port,
          secure: rt.port === 465,
          requireTLS: rt.port !== 465,
          auth: { user: rt.user, pass: rt.password },
          connectionTimeout: 15_000,
          greetingTimeout: 15_000,
          socketTimeout: 30_000,
        })
        await t.sendMail({
          from: rt.fromName ? { name: rt.fromName, address: rt.from } : rt.from,
          sender: rt.user,
          envelope: { from: rt.user, to },
          to,
          subject: 'Test email from your website',
          text: 'This test was sent with your website\'s mail settings through the hosting mail server.',
        })
        result = { ok: true, message: 'Sent.', via: 'panel' }
      } catch (err) {
        // nodemailer errors carry the SMTP response, never the password.
        result = { ok: false, message: (err instanceof Error ? err.message : String(err)).slice(0, 300), via: 'panel' }
      }
    }
  }
  await db.siteMail.update({
    where: { id: row.id },
    data: { lastTestOk: result.ok, lastTestMessage: result.message.slice(0, 300) },
  })
  // Shown to the customer: SMTP replies can quote the internal login.
  return { ...result, message: redactLogin(result.message, row.address) ?? '', to }
}

/** Project deletion: remove the mailbox. Returns a warning or null. Never throws. */
export async function removeSiteMail(projectId: string): Promise<string | null> {
  try {
    const row = await db.siteMail.findUnique({ where: { projectId } })
    if (!row) return null
    if (row.mailboxCreated) {
      const res = await deleteMailbox(row.address)
      if (!res.success && !/access_denied/i.test(res.error || '')) {
        return `The website's sending account could not be deleted: ${redactLogin(mailcowErrorText(res.error), row.address)}`
      }
    }
    await db.siteMail.delete({ where: { id: row.id } }).catch(() => {})
    return null
  } catch (err) {
    return `Sending mailbox cleanup failed: ${err instanceof Error ? err.message : String(err)}`
  }
}
