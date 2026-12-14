/**
 * WebsiteBackup.sizeBytes is a BigInt: archives of 2 GB and more used to
 * overflow the 32-bit Int column. Sizes round-trip exactly, APIs return plain
 * JSON numbers, and sorting / sums still work in the database.
 */
import { describe, it, expect, setDefaultTimeout } from 'bun:test'
import { db } from '@/lib/db'
import { listBackups } from '@/lib/vps/backups'
import { websiteDetail } from '@/lib/operator-websites'
import * as backupsRoute from '@/app/api/hosting/[id]/backups/route'
import * as adminWebsite from '@/app/api/admin/websites/[id]/route'
import { makeUser, makeProject, authed, params, uid } from './helpers'

setDefaultTimeout(30_000)

const GB = 1024 ** 3
const SIZES = [5 * GB, 2 * GB, 2 ** 31 - 1, 1024] // 5 GB, exactly 2 GB, the old Int max, 1 KB

async function seed() {
  const owner = await makeUser('bigint-owner')
  const project = await makeProject(owner.id)
  for (const [i, size] of SIZES.entries()) {
    await db.websiteBackup.create({
      data: { projectId: project.id, filename: `${uid('b')}.tar.gz`, sizeBytes: size, createdAt: new Date(Date.now() - i * 60_000) },
    })
  }
  return { owner, project }
}

describe('backup sizes above 2 GB', () => {
  it('stores and reads back sizes over 2^31 exactly', async () => {
    const { project } = await seed()
    const rows = await db.websiteBackup.findMany({ where: { projectId: project.id }, orderBy: { createdAt: 'desc' } })
    expect(rows.map((r) => typeof r.sizeBytes)).toEqual(['bigint', 'bigint', 'bigint', 'bigint'])
    expect(rows.map((r) => Number(r.sizeBytes))).toEqual(SIZES)
  })

  it('sorts and sums in the database', async () => {
    const { project } = await seed()
    const sorted = await db.websiteBackup.findMany({ where: { projectId: project.id }, orderBy: { sizeBytes: 'desc' }, select: { sizeBytes: true } })
    expect(sorted.map((r) => Number(r.sizeBytes))).toEqual([...SIZES].sort((a, b) => b - a))
    const agg = await db.websiteBackup.aggregate({ where: { projectId: project.id }, _sum: { sizeBytes: true } })
    expect(Number(agg._sum.sizeBytes)).toBe(SIZES.reduce((a, b) => a + b, 0))
    // 5 GB and exactly 2 GB (= 2^31, one past the old Int maximum).
    const big = await db.websiteBackup.count({ where: { projectId: project.id, sizeBytes: { gte: 2 ** 31 } } })
    expect(big).toBe(2)
  })

  it('listBackups returns plain numbers', async () => {
    const { project } = await seed()
    const list = await listBackups(project.id)
    expect(list.map((b) => b.sizeBytes)).toEqual(SIZES)
    expect(list.every((b) => typeof b.sizeBytes === 'number')).toBe(true)
    expect(() => JSON.stringify(list)).not.toThrow()
  })

  it('the customer backups API returns JSON numbers', async () => {
    const { owner, project } = await seed()
    const res = await backupsRoute.GET(authed(owner.token, `/api/hosting/${project.id}/backups`), params({ id: project.id }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.backups.map((b: { sizeBytes: number }) => b.sizeBytes)).toEqual(SIZES)
  })

  it('the operator website detail serialises (no BigInt in JSON)', async () => {
    const { project } = await seed()
    const detail = await websiteDetail(project.id)
    expect(detail).not.toBeNull()
    expect(() => JSON.stringify(detail)).not.toThrow()
    const sizes = detail!.backups.map((b) => b.sizeBytes)
    expect(sizes).toEqual(SIZES)
    expect(sizes.every((s) => typeof s === 'number')).toBe(true)

    const admin = await makeUser('bigint-admin', 'admin')
    const res = await adminWebsite.GET(authed(admin.token, `/api/admin/websites/${project.id}`), params({ id: project.id }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.backups.map((b: { sizeBytes: number }) => b.sizeBytes)).toEqual(SIZES)
  })
})
