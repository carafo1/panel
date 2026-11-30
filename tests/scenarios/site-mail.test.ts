/**
 * Website outgoing mail API (/api/hosting/[id]/mail).
 *
 * Mailcow is blank in scenarios (preload), so mailbox calls run in demo mode
 * and the projects have no server: nothing leaves the process.
 *
 * The site sends FROM the owner's own mail domain; the internal
 * site-…@<platform> login is never shown to customers.
 */
import { describe, it, expect } from 'bun:test'
import { db } from '@/lib/db'
import { generateToken } from '@/lib/auth'
import { decrypt, encrypt } from '@/lib/encryption'
import * as mailRoute from '@/app/api/hosting/[id]/mail/route'
import { ensureSiteMail, removeSiteMail, getSiteMailRuntime } from '@/lib/site-mail'
import { makeUser, makeProject, makePlan, authed, params, uid } from './helpers'

let ip = 0
const fresh = () => ({ 'x-forwarded-for': `10.88.${Math.floor(++ip / 250)}.${ip % 250}` })
const get = (token: string | null, id: string) =>
  mailRoute.GET(authed(token, `/api/hosting/${id}/mail`), params({ id }))
const post = (token: string | null, id: string, body: unknown) =>
  mailRoute.POST(
    authed(token, `/api/hosting/${id}/mail`, { method: 'POST', body: JSON.stringify(body), headers: fresh() }),
    params({ id })
  )

/** A mail domain hosted through the site's Email tab / domain provisioning (Domain.emailHosted). */
async function hostMailDomain(userId: string, name = `${uid('mail')}.test`) {
  await db.domain.create({ data: { userId, name, status: 'active', emailHosted: true } })
  return name
}

describe('website outgoing mail API', () => {
  it('requires a session and hides other people’s projects', async () => {
    const owner = await makeUser('mail-owner')
    const stranger = await makeUser('mail-stranger')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    expect((await get(null, site.id)).status).toBe(401)
    expect((await post(null, site.id, { action: 'test' })).status).toBe(401)
    expect((await get(stranger.token, site.id)).status).toBe(404)
    expect((await post(stranger.token, site.id, { action: 'enable' })).status).toBe(404)
    // Bad input from a stranger still answers 404, not 400 (no existence leak).
    expect((await post(stranger.token, site.id, { action: 'nope' })).status).toBe(404)
  })

  it('validates the body', async () => {
    const owner = await makeUser('mail-valid')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    expect((await post(owner.token, site.id, { action: 'nope' })).status).toBe(400)
    expect((await post(owner.token, site.id, { action: 'test', to: 'x@y.com' })).status).toBe(400)
    expect((await post(owner.token, site.id, { action: 'enable', fromAddress: 'bad' })).status).toBe(400)
    expect((await post(owner.token, site.id, { action: 'enable', fromAddress: 'in fo@shop.test' })).status).toBe(400)
  })

  it('enables, sends a test to the OWNER, rotates and disables', async () => {
    const owner = await makeUser('mail-flow')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    const mailDomain = await hostMailDomain(owner.id)

    const before = await (await get(owner.token, site.id)).json()
    expect(before.supported).toBe(true)
    expect(before.enabled).toBe(false)
    expect(before.needsMailDomain).toBe(false)
    expect(before.suggestedFromAddress).toBe(`noreply@${mailDomain}`)

    const on = await post(owner.token, site.id, { action: 'enable' })
    expect(on.status).toBe(200)
    const onBody = await on.json()
    expect(onBody.status.enabled).toBe(true)
    expect(onBody.status.provisioned).toBe(true)
    expect(onBody.status.fromAddress).toBe(`noreply@${mailDomain}`)
    // The internal login is never shown to the customer.
    expect(onBody.status.address).toBeUndefined()
    expect(onBody.status.admin).toBeUndefined()
    expect(JSON.stringify(onBody)).not.toMatch(/site-[a-z0-9-]+@/)
    expect(JSON.stringify(onBody)).not.toMatch(/password/i)

    const row = await db.siteMail.findUnique({ where: { projectId: site.id } })
    const pw1 = decrypt(row!.passwordEnc)
    expect(pw1).toMatch(/^[A-Za-z0-9]{32}$/)
    expect(row!.passwordEnc).not.toContain(pw1)

    const test = await post(owner.token, site.id, { action: 'test' })
    expect(test.status).toBe(200)
    const t = await test.json()
    expect(t.test.to).toBe(owner.email)
    expect(t.test.via).toBe('simulated')
    expect(t.status.lastTest.ok).toBe(true)
    // Cooldown between tests.
    expect((await post(owner.token, site.id, { action: 'test' })).status).toBe(429)

    expect((await post(owner.token, site.id, { action: 'rotate' })).status).toBe(200)
    const pw2 = decrypt((await db.siteMail.findUnique({ where: { projectId: site.id } }))!.passwordEnc)
    expect(pw2).not.toBe(pw1)

    const off = await post(owner.token, site.id, { action: 'disable' })
    expect(off.status).toBe(200)
    expect((await off.json()).status.enabled).toBe(false)
    expect(await getSiteMailRuntime(site.id)).toBeNull()
    // A deploy must not switch it back on.
    expect(await ensureSiteMail(site.id)).toBeNull()
    expect((await db.siteMail.findUnique({ where: { projectId: site.id } }))!.enabled).toBe(false)
    expect((await post(owner.token, site.id, { action: 'test' })).status).toBe(409)
  })

  it('only allows a From address on a mail domain the owner hosts with us', async () => {
    const owner = await makeUser('mail-from')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    const plan = await makePlan()
    const domain = `${uid('shop')}.test`
    await db.emailService.create({ data: { userId: owner.id, planId: plan.id, domain, status: 'active' } })
    const other = `${uid('other')}.test`
    // Someone else's hosted mail domain is not a valid sender either.
    const theirs = await hostMailDomain((await makeUser('mail-from-stranger')).id)

    expect((await post(owner.token, site.id, { action: 'enable', fromAddress: `info@${other}` })).status).toBe(422)
    expect((await post(owner.token, site.id, { action: 'enable', fromAddress: `info@${theirs}` })).status).toBe(422)
    const ok = await post(owner.token, site.id, { action: 'enable', fromAddress: `info@${domain}`, fromName: 'Shop' })
    expect(ok.status).toBe(200)
    const body = await ok.json()
    expect(body.status.fromAddress).toBe(`info@${domain}`)
    expect(body.status.fromName).toBe('Shop')
    expect(body.status.fromDomains).toEqual([domain])
    const rt = await getSiteMailRuntime(site.id)
    expect(rt!.from).toBe(`info@${domain}`)
    expect(rt!.user).toMatch(/^site-/)

    // Changing only the part before the @ (the ACL allows the whole domain).
    const sales = await post(owner.token, site.id, { action: 'enable', fromAddress: `sales@${domain}` })
    expect((await sales.json()).status.fromAddress).toBe(`sales@${domain}`)
    // null resets to the default sender on the owner's domain, never the platform.
    const reset = await post(owner.token, site.id, { action: 'enable', fromAddress: null })
    expect((await reset.json()).status.fromAddress).toBe(`noreply@${domain}`)
    // Outside the owner's domains after enabling: still 422, nothing saved.
    expect((await post(owner.token, site.id, { action: 'enable', fromAddress: `x@${other}` })).status).toBe(422)
    expect((await getSiteMailRuntime(site.id))!.from).toBe(`noreply@${domain}`)
  })

  it('lists mail domains from Email Hosting AND the site Email tab, and defaults to noreply@ the site domain', async () => {
    const owner = await makeUser('mail-domains')
    const plan = await makePlan()
    const siteDomain = `${uid('qansorobad')}.so`
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress', customDomain: `www.${siteDomain}` })
    // The real-customer shape: mailboxes created through the site
    // (Domain.emailHosted + EmailMailbox), no EmailService row.
    await hostMailDomain(owner.id, siteDomain)
    const hosted = `${uid('aaa')}.test`
    await db.emailService.create({ data: { userId: owner.id, planId: plan.id, domain: hosted, status: 'active' } })
    // Not senders: a pending service, a deleted Domain, another user's domain.
    await db.emailService.create({ data: { userId: owner.id, planId: plan.id, domain: `${uid('pending')}.test`, status: 'pending' } })
    await db.domain.create({ data: { userId: owner.id, name: `${uid('gone')}.test`, status: 'deleted', emailHosted: true } })
    await hostMailDomain((await makeUser('mail-domains-other')).id)

    const st = await (await get(owner.token, site.id)).json()
    expect(st.fromDomains).toEqual([hosted, siteDomain].sort())
    expect(st.needsMailDomain).toBe(false)
    expect(st.suggestedFromAddress).toBe(`noreply@${siteDomain}`)

    const on = await (await post(owner.token, site.id, { action: 'enable' })).json()
    expect(on.status.fromAddress).toBe(`noreply@${siteDomain}`)
    expect((await db.siteMail.findUnique({ where: { projectId: site.id } }))!.fromAddress).toBe(`noreply@${siteDomain}`)
    // What WordPress (apsamo-mail-config.php) and PHP (msmtp) are given.
    const rt = await getSiteMailRuntime(site.id)
    expect(rt!.from).toBe(`noreply@${siteDomain}`)
    expect(rt!.user).toMatch(/^site-/)
  })

  it('without a mail domain: needsMailDomain, enable refused, deploy creates nothing', async () => {
    const owner = await makeUser('mail-none')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    const st = await (await get(owner.token, site.id)).json()
    expect(st.needsMailDomain).toBe(true)
    expect(st.fromDomains).toEqual([])
    expect(st.suggestedFromAddress).toBeNull()
    const res = await post(owner.token, site.id, { action: 'enable' })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('NEEDS_MAIL_DOMAIN')
    expect(await ensureSiteMail(site.id)).toBeNull()
    expect(await db.siteMail.findUnique({ where: { projectId: site.id } })).toBeNull()
  })

  it('a legacy enabled site without a mail domain keeps working, but the login is hidden', async () => {
    const owner = await makeUser('mail-legacy')
    const admin = await makeUser('mail-legacy-admin', 'admin')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    const login = `site-${site.slug}@apsamo.test`.toLowerCase()
    await db.siteMail.create({
      data: {
        projectId: site.id, address: login, passwordEnc: encrypt('Abc123'), enabled: true, mailboxCreated: true,
        lastError: `mailbox ${login} over quota`,
      },
    })
    expect((await getSiteMailRuntime(site.id))!.from).toBe(login)

    const st = await (await get(owner.token, site.id)).json()
    expect(st.enabled).toBe(true)
    expect(st.needsMailDomain).toBe(true)
    expect(st.fromAddress).toBeNull()
    expect(JSON.stringify(st)).not.toContain(login)
    expect(st.lastError).toContain("the website's sending account")

    const asAdmin = await (await get(admin.token, site.id)).json()
    expect(asAdmin.admin.loginMailbox).toBe(login)
  })

  it('an existing site adopts the default sender on the next deploy once a mail domain exists', async () => {
    const owner = await makeUser('mail-adopt')
    const site = await makeProject(owner.id, { deploymentMethod: 'php' })
    await db.siteMail.create({
      data: {
        projectId: site.id, address: `site-${site.slug}@apsamo.test`.toLowerCase(),
        passwordEnc: encrypt('Abc123'), enabled: true, mailboxCreated: true,
      },
    })
    const domain = await hostMailDomain(owner.id)
    const rt = await ensureSiteMail(site.id)
    expect(rt!.from).toBe(`noreply@${domain}`)
  })

  it('applies team roles: developers may view and test, only data roles change credentials', async () => {
    const owner = await makeUser('mail-team-owner')
    const dev = await makeUser('mail-team-dev')
    const team = await db.team.create({ data: { name: 'Crew', slug: uid('crew'), ownerId: owner.id } })
    await db.teamMember.create({ data: { teamId: team.id, userId: dev.id, role: 'developer' } })
    const site = await makeProject(owner.id, { deploymentMethod: 'php', teamId: team.id })
    // The OWNER's mail domains count, not the team member's.
    await hostMailDomain(owner.id)
    expect((await get(dev.token, site.id)).status).toBe(200)
    expect((await post(dev.token, site.id, { action: 'enable' })).status).toBe(403)
    expect((await post(dev.token, site.id, { action: 'rotate' })).status).toBe(403)
    // PHP sites need a redeploy to rebuild msmtp.
    const on = await post(owner.token, site.id, { action: 'enable' })
    expect((await on.json()).apply.requiresRedeploy).toBe(true)
  })

  it('refuses credential changes during support access', async () => {
    const owner = await makeUser('mail-imp')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    const imp = generateToken({ userId: owner.id, email: owner.email, role: 'user', impersonatedBy: 'admin-id' } as never)
    expect((await post(imp, site.id, { action: 'rotate' })).status).toBe(403)
  })

  it('is not offered for other site types', async () => {
    const owner = await makeUser('mail-node')
    const site = await makeProject(owner.id, { deploymentMethod: 'nodejs' })
    expect((await (await get(owner.token, site.id)).json()).supported).toBe(false)
    expect((await post(owner.token, site.id, { action: 'enable' })).status).toBe(422)
    expect(await ensureSiteMail(site.id)).toBeNull()
  })

  it('deploy provisioning is idempotent and project deletion removes the mailbox', async () => {
    const owner = await makeUser('mail-deploy')
    const site = await makeProject(owner.id, { deploymentMethod: 'wordpress' })
    const domain = await hostMailDomain(owner.id)
    const a = await ensureSiteMail(site.id)
    const b = await ensureSiteMail(site.id)
    expect(a).not.toBeNull()
    expect(a!.from).toBe(`noreply@${domain}`)
    expect(b!.user).toBe(a!.user)
    expect(b!.password).toBe(a!.password)
    expect(await db.siteMail.count({ where: { projectId: site.id } })).toBe(1)
    expect(await removeSiteMail(site.id)).toBeNull()
    expect(await db.siteMail.findUnique({ where: { projectId: site.id } })).toBeNull()
  })
})
