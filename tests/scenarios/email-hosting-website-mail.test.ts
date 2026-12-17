/**
 * Email Hosting shows the mailboxes that come with the hosting plan
 * (lib/vps/website-mailbox websiteMailSummary): the plan's allowance, how many
 * are in use, and each website that can have mailboxes, so a customer with a
 * hosting plan no longer sees only "buy an email plan".
 */
import { describe, it, expect } from 'bun:test'
import { db } from '@/lib/db'
import * as emailHosting from '@/app/api/email-hosting/route'
import { makeUser, makeProject, makePlan, authed, uid, DAY } from './helpers'

describe('GET /api/email-hosting → websiteMail', () => {
  it('shows the hosting plan allowance, mailboxes in use and each website with a mail domain', async () => {
    const u = await makeUser('wm-owner')
    const plan = await makePlan({ name: 'Starter', maxEmailAccounts: 10 })
    await db.subscription.create({
      data: {
        userId: u.id,
        planId: plan.id,
        status: 'active',
        currentPeriodStart: new Date(Date.now() - DAY),
        currentPeriodEnd: new Date(Date.now() + 29 * DAY),
      },
    })
    const site = await makeProject(u.id, { name: 'Shop' })
    const zone = `${uid('shop')}.test`
    await db.websiteDomain.create({ data: { projectId: site.id, domain: zone, verified: true } })
    const domain = await db.domain.create({ data: { userId: u.id, name: zone, status: 'active', projectId: site.id } })
    await db.emailMailbox.create({ data: { domainId: domain.id, address: `info@${zone}`, localPart: 'info', password: 'enc' } })
    // A website with no verified domain cannot have mailboxes yet, so it is not listed.
    await makeProject(u.id, { name: 'Draft' })

    const res = await emailHosting.GET(authed(u.token, '/api/email-hosting'))
    expect(res.status).toBe(200)
    const { websiteMail } = await res.json()
    expect(websiteMail.plan).toEqual({ name: 'Starter', maxEmailAccounts: 10 })
    expect(websiteMail.used).toBe(1)
    expect(websiteMail.sites).toEqual([{ projectId: site.id, name: 'Shop', domains: [zone], mailboxes: 1 }])
  })

  it('without a hosting plan there is nothing to show', async () => {
    const u = await makeUser('wm-none')
    const res = await emailHosting.GET(authed(u.token, '/api/email-hosting'))
    const { websiteMail } = await res.json()
    expect(websiteMail.plan).toBeNull()
  })
})
