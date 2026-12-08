/**
 * staleServiceContainerCleanup runs on the server before `docker compose up`.
 * It is exercised here in a real shell against a stub `docker` that records
 * calls, so the quoting and the keep/remove decision are both tested.
 */
import { describe, it, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { staleServiceContainerCleanup } from '../../src/lib/vps/deploy-safety'

function run(runningService: string | null, services: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'stale-svc-'))
  const log = path.join(dir, 'calls.log')
  // Stub docker: `compose ... config` prints a container_name, `config
  // --services` lists the file's services, `inspect` reports the running
  // container's service (or fails when there is none), `rm` is recorded.
  const stub = `#!/bin/sh
echo "$*" >> "${log.replace(/\\/g, '/')}"
case "$*" in
  *"config --services"*) printf '%s\\n' ${services.map((s) => `'${s}'`).join(' ')} ;;
  *"compose"*"config"*) printf 'services:\\n  x:\\n    container_name: deployhub-site-1\\n' ;;
  inspect*) ${runningService === null ? 'exit 1' : `echo '${runningService}'`} ;;
esac
`
  writeFileSync(path.join(dir, 'docker'), stub)
  chmodSync(path.join(dir, 'docker'), 0o755)
  const r = spawnSync('bash', ['-c', staleServiceContainerCleanup("-p 'site-1' ")], {
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8') : ''
  return { status: r.status, calls }
}

const hasBash = spawnSync('bash', ['-c', 'true']).status === 0

describe.if(hasBash)('staleServiceContainerCleanup', () => {
  it('removes a container that holds our name under another service (imported "web")', () => {
    const { status, calls } = run('web', ['wordpress'])
    expect(status).toBe(0)
    expect(calls).toContain('rm -f deployhub-site-1')
  })

  it('leaves a container that already belongs to this compose file', () => {
    const { status, calls } = run('wordpress', ['wordpress'])
    expect(status).toBe(0)
    expect(calls).not.toContain('rm -f')
  })

  it('does nothing when no such container exists', () => {
    const { status, calls } = run(null, ['wordpress'])
    expect(status).toBe(0)
    expect(calls).not.toContain('rm -f')
  })

  it('pins the compose project flag', () => {
    expect(staleServiceContainerCleanup("-p 'site-1' ")).toContain("docker compose -p 'site-1' config")
  })
})
