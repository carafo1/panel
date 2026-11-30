/**
 * A customer never sees the platform's internal names for their website:
 * the internal slug (e.g. `qansorobad-695a`), the internal site key
 * (`<slug>.<brand>`), the Docker container (`deployhub-<slug>`), or the
 * site's folder on the server (`/opt/deployhub/...`). Admin views keep them.
 *
 * Covers every customer API that renders a project or its deploy logs.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { db } from '@/lib/db'
import * as hostingList from '@/app/api/hosting/route'
import * as hostingOne from '@/app/api/hosting/[id]/route'
import * as stages from '@/app/api/hosting/[id]/stages/route'
import * as deploymentsList from '@/app/api/deployments/route'
import * as deploymentLogs from '@/app/api/deployments/[id]/logs/route'
import * as deploymentStatus from '@/app/api/deployments/[id]/status/route'
import * as domainsList from '@/app/api/domains/route'
import * as usage from '@/app/api/usage/route'
import { platformDomain } from '@/lib/site-address'
import { makeUser, makeProject, authed, params, uid } from './helpers'

type U = Awaited<ReturnType<typeof makeUser>>
let customer: U
let admin: U
let projectId: string
let deploymentId: string
let slug: string
let subdomain: string

beforeAll(async () => {
  customer = await makeUser('ci-customer')
  admin = await makeUser('ci-admin', 'admin')
  const domain = `${uid('bakery')}.com`.toLowerCase()
  const p = await makeProject(customer.id, { name: 'Sunrise Bakery', customDomain: domain })
  slug = p.slug
  subdomain = p.subdomain
  const deployPath = `/opt/deployhub/projects/${slug}`
  const containerName = `deployhub-${slug}`
  await db.project.update({
    where: { id: p.id },
    data: { containerName, deployPath, containerId: 'abc123', externalPort: 32801 },
  })
  projectId = p.id
  await db.domain.create({ data: { userId: customer.id, name: domain, projectId: p.id, status: 'active' } })

  // A log as the deployer and Docker Compose really write it.
  const buildLog = [
    `Container: ${containerName} (port 80 → host 32801)`,
    `Deploy path: ${deployPath}`,
    ` Network ${slug}_default  Created`,
    ` Container ${containerName}  Started`,
    ` Container deployhub-db-${slug}-a1b2  Running`,
    `cp: cannot stat '${deployPath}/site/wp-config.php': No such file`,
    `Old address: https://${slug}.${platformDomain()}`,
    `Network deployhub is external`,
  ].join('\n')
  const dep = await db.deployment.create({
    data: {
      projectId: p.id,
      userId: customer.id,
      status: 'failed',
      buildLog,
      // A retired `<slug>.<brand>` address left on an old row.
      deployUrl: `https://${slug}.${platformDomain()}`,
    },
  })
  deploymentId = dep.id
  await db.deploymentStage.create({
    data: {
      deploymentId: dep.id,
      name: 'plan',
      label: 'Planning deployment…',
      status: 'completed',
      message: `Container ${containerName} verified running.`,
      log: `Deploy path: ${deployPath}`,
    },
  })
})

function assertNoInternals(text: string) {
  expect(text).not.toContain('deployhub-')
  expect(text).not.toContain('/opt/')
  expect(text).not.toContain(slug)
  expect(text).not.toContain(subdomain)
}

describe('customer API responses carry no internal names', () => {
  it('website list and website detail', async () => {
    const list = await hostingList.GET(authed(customer.token, '/api/hosting'))
    expect(list.status).toBe(200)
    assertNoInternals(await list.text())

    const one = await hostingOne.GET(authed(customer.token, `/api/hosting/${projectId}`), params({ id: projectId }))
    expect(one.status).toBe(200)
    const text = await one.text()
    assertNoInternals(text)
    expect(JSON.parse(text).project.name).toBe('Sunrise Bakery')
  })

  it('deployments list, logs, status and stages', async () => {
    const list = await deploymentsList.GET(authed(customer.token, '/api/deployments'))
    expect(list.status).toBe(200)
    assertNoInternals(await list.text())

    const logs = await deploymentLogs.GET(
      authed(customer.token, `/api/deployments/${deploymentId}/logs`),
      params({ id: deploymentId })
    )
    expect(logs.status).toBe(200)
    const logText = await logs.text()
    assertNoInternals(logText)
    // Still a useful log: paths are shown as the file manager shows them.
    expect(JSON.parse(logText).logs).toContain("cannot stat '/site/wp-config.php'")

    const status = await deploymentStatus.GET(
      authed(customer.token, `/api/deployments/${deploymentId}/status`),
      params({ id: deploymentId })
    )
    expect(status.status).toBe(200)
    assertNoInternals(await status.text())

    const st = await stages.GET(authed(customer.token, `/api/hosting/${projectId}/stages`), params({ id: projectId }))
    expect(st.status).toBe(200)
    assertNoInternals(await st.text())
  })

  it('domains list and usage', async () => {
    const res = await domainsList.GET(authed(customer.token, '/api/domains'))
    expect(res.status).toBe(200)
    assertNoInternals(await res.text())

    const u = await usage.GET(authed(customer.token, '/api/usage'))
    expect(u.status).toBe(200)
    assertNoInternals(await u.text())
  })

  it('admins still see the internals they debug with', async () => {
    const one = await hostingOne.GET(authed(admin.token, `/api/hosting/${projectId}`), params({ id: projectId }))
    expect(one.status).toBe(200)
    const body = await one.json()
    expect(body.project.slug).toBe(slug)
    expect(body.project.containerName).toBe(`deployhub-${slug}`)

    const logs = await deploymentLogs.GET(
      authed(admin.token, `/api/deployments/${deploymentId}/logs`),
      params({ id: deploymentId })
    )
    expect((await logs.json()).logs).toContain(`/opt/deployhub/projects/${slug}`)
  })
})
