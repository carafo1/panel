/**
 * Password-protected folders: database rows → files on the website
 * =================================================================
 *
 * The rules and file formats live in lib/folder-protection (pure, tested);
 * this module keeps the FolderProtection rows and writes the matching
 * .htaccess block and .htpasswd file into the site:
 *
 *   WordPress  <deployPath>/site is the web root (mounted at /var/www/html),
 *              so a change is live on the next request.
 *   PHP        <deployPath> is the image's build context (copied to the
 *              document root), so a change goes live with the next deploy;
 *              the deployer calls reapplyFolderProtectionsOnHost before it
 *              builds, which also repairs a .htaccess a Git pull reset.
 *
 * Every write goes through the same symlink-aware confinement guard the file
 * manager uses (path-confine): the panel runs as root and the site folder is
 * the customer's, so a planted link must never redirect a write.
 *
 * A row is only kept when its files were written: an add whose files fail is
 * rolled back, and so is a removal.
 *
 * Demo mode (no real server) works on the in-memory demo file tree, so the
 * whole flow — folder must exist, files appear in the file manager — behaves
 * as it does on a server.
 */
import path from 'path'
import { db } from '@/lib/db'
import { safeDocumentRoot } from '@/lib/safe-values'
import { phpSiteKind, type PhpSiteKind } from '@/lib/php-settings'
import {
  AUTH_DIR,
  AUTH_DIR_HTACCESS,
  BLOCK_BEGIN,
  MAX_PROTECTED_FOLDERS,
  MAX_USERS_PER_FOLDER,
  authFileName,
  folderLabel,
  folderProtectionSupport,
  htpasswdFile,
  needsAdminAjaxException,
  normalizeProtectedPath,
  onlyOurBlock,
  protectionWarning,
  renderProtectionBlock,
  stripProtectionBlock,
  validateProtectionPassword,
  validateProtectionUsername,
  withProtectionBlock,
  type ProtectionSupport,
} from '@/lib/folder-protection'
import { htpasswdHash } from '@/lib/htpasswd'
import { exec, putFile, withConnection, isServerInDemoMode } from './ssh'
import { getServerCredentials } from './provisioner'
import { confinementGuardScript, guardFailureMessage, type ConfineMode } from './path-confine'
import { DemoFsError, demoRead, demoRemove, demoStat, demoWrite } from './demo-files'

type AnyClient = Parameters<typeof exec>[0]

/** Largest .htaccess this tool rewrites (it reads the whole file first). */
const MAX_HTACCESS_BYTES = 262144

/** A refusal with an HTTP status and a message for the customer. */
export class FolderProtectionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** For CONFIRM_REQUIRED: the warning to show before trying again. */
    readonly warning?: string
  ) {
    super(message)
    this.name = 'FolderProtectionError'
  }
}

export interface ProtectedFolderUser {
  id: string
  username: string
  createdAt: string
}

export interface ProtectedFolder {
  path: string
  label: string
  users: ProtectedFolderUser[]
  /** The warning protecting this folder carries (shown next to it), or null. */
  warning: string | null
}

export interface FolderProtectionList {
  support: ProtectionSupport
  folders: ProtectedFolder[]
  limits: { folders: number; usersPerFolder: number }
}

interface SiteCtx {
  projectId: string
  kind: PhpSiteKind
  support: ProtectionSupport
  isDemo: boolean
  serverId: string | null
  /** Host path of the web root (unused in demo mode). */
  webRootAbs: string
  /** Web root relative to the deploy folder ("site" or ""), for the demo tree. */
  webRootRel: string
  /** The same folder as Apache inside the container sees it. */
  containerRoot: string
}

async function loadSite(projectId: string): Promise<SiteCtx> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      deploymentMethod: true,
      stack: true,
      framework: true,
      deploymentSource: true,
      sourceProvider: true,
      repoUrl: true,
      documentRoot: true,
      deployPath: true,
      serverId: true,
      server: { select: { sshHost: true, sshPrivateKey: true, sshPassword: true } },
    },
  })
  if (!project) throw new FolderProtectionError('Website not found.', 404)
  const kind = phpSiteKind(project)
  const support = folderProtectionSupport(kind, project.documentRoot)
  if (!kind || !support.supported) {
    throw new FolderProtectionError(support.reason || 'Password-protected folders are not available for this website.', 409, 'UNSUPPORTED')
  }
  const isDemo = isServerInDemoMode(project.server)
  const deployPath = (project.deployPath || '').replace(/\/+$/, '')
  if (!isDemo && (!project.serverId || !deployPath)) {
    throw new FolderProtectionError(
      'This website has not been installed on a server yet. Folders can be protected once it is running.',
      409,
      'NOT_DEPLOYED'
    )
  }
  const webRootRel = kind === 'wordpress' ? 'site' : ''
  return {
    projectId,
    kind,
    support,
    isDemo,
    serverId: project.serverId,
    webRootAbs: webRootRel ? `${deployPath}/${webRootRel}` : deployPath,
    webRootRel,
    containerRoot: kind === 'wordpress' ? '/var/www/html' : safeDocumentRoot(project.documentRoot, '/var/www/html'),
  }
}

function q(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

/** Run `command` only if every guarded path still resolves inside the web root. */
async function guarded(
  client: AnyClient,
  base: string,
  guards: Array<[string, ConfineMode]>,
  command: string,
  timeoutMs = 20000
) {
  const prelude = guards.map(([t, m]) => confinementGuardScript(base, t, m)).join('\n')
  const r = await exec(client, `${prelude}\n${command}`, { timeoutMs })
  const refused = guardFailureMessage(r.exitCode)
  if (refused) throw new FolderProtectionError(refused, 400, 'PATH_REFUSED')
  return r
}

const join = (...parts: string[]) => parts.filter(Boolean).join('/')

// ── Files on a real server ─────────────────────────────────────────────────

async function folderExistsOnHost(client: AnyClient, webRootAbs: string, rel: string): Promise<boolean> {
  const dir = rel ? `${webRootAbs}/${rel}` : webRootAbs
  const r = await guarded(
    client,
    webRootAbs,
    [[dir, 'list']],
    `if [ -d ${q(dir)} ] && [ ! -L ${q(dir)} ]; then echo APSAMO_DIR; else echo APSAMO_MISSING; fi`
  )
  return r.stdout.includes('APSAMO_DIR')
}

interface FolderEntries {
  username: string
  passwordHash: string
}

/**
 * Write (entries non-empty) or remove (empty) one folder's protection on the
 * host. Idempotent.
 */
async function syncFolderOnHost(
  client: AnyClient,
  ctx: Pick<SiteCtx, 'webRootAbs' | 'containerRoot' | 'kind'>,
  rel: string,
  entries: FolderEntries[]
): Promise<void> {
  const base = ctx.webRootAbs
  const dir = rel ? `${base}/${rel}` : base
  const htaccess = `${dir}/.htaccess`
  const authDir = `${base}/${AUTH_DIR}`
  const authFile = `${authDir}/${authFileName(rel)}`

  const read = await guarded(
    client,
    base,
    [[dir, 'list'], [htaccess, 'read']],
    `if [ ! -d ${q(dir)} ] || [ -L ${q(dir)} ]; then echo APSAMO_NODIR; exit 0; fi; ` +
      `if [ -f ${q(htaccess)} ]; then echo "APSAMO_EXISTS $(wc -c < ${q(htaccess)})"; head -c ${MAX_HTACCESS_BYTES} ${q(htaccess)}; else echo APSAMO_NONE; fi`
  )
  const out = read.stdout
  if (out.startsWith('APSAMO_NODIR')) {
    if (entries.length === 0) {
      // The folder is gone already: only the password file can be left.
      await guarded(client, base, [[authFile, 'remove']], `rm -f -- ${q(authFile)}`)
      return
    }
    throw new FolderProtectionError(`The folder ${folderLabel(rel)} does not exist on the website.`, 404, 'FOLDER_MISSING')
  }
  const existed = out.startsWith('APSAMO_EXISTS')
  const existing = existed ? out.slice(out.indexOf('\n') + 1) : ''
  if (existed && Number(out.slice('APSAMO_EXISTS'.length, out.indexOf('\n')).trim()) > MAX_HTACCESS_BYTES) {
    // Rewriting a file we only read part of would cut it short.
    throw new FolderProtectionError(
      `The .htaccess file in ${folderLabel(rel)} is unusually large (over 256 KB), so it is not changed automatically. Edit it in Files.`,
      409,
      'HTACCESS_TOO_LARGE'
    )
  }

  if (entries.length > 0) {
    await guarded(
      client,
      base,
      [[authDir, 'write'], [`${authDir}/.htaccess`, 'write'], [authFile, 'write']],
      `mkdir -p -- ${q(authDir)} && chmod 0755 ${q(authDir)}`
    )
    await putFile(client, `${authDir}/.htaccess`, AUTH_DIR_HTACCESS, { mode: 0o644 })
    await putFile(client, authFile, htpasswdFile(entries), { mode: 0o644 })
    const block = renderProtectionBlock({
      authUserFile: `${ctx.containerRoot}/${AUTH_DIR}/${authFileName(rel)}`,
      adminAjaxOpen: needsAdminAjaxException(ctx.kind, rel),
    })
    await guarded(client, base, [[htaccess, 'write']], 'true')
    await putFile(client, htaccess, withProtectionBlock(existing, block), { mode: 0o644 })
    if (!existed) {
      // A new .htaccess belongs to whoever owns the folder (www-data on
      // WordPress), so WordPress can still update its own rules in it.
      await guarded(client, base, [[htaccess, 'write']], `chown -h --reference=${q(dir)} -- ${q(htaccess)} 2>/dev/null; true`)
    }
    return
  }

  if (existed && existing.includes(BLOCK_BEGIN)) {
    if (onlyOurBlock(existing)) {
      await guarded(client, base, [[htaccess, 'remove']], `rm -f -- ${q(htaccess)}`)
    } else {
      await guarded(client, base, [[htaccess, 'write']], 'true')
      await putFile(client, htaccess, stripProtectionBlock(existing), { mode: 0o644 })
    }
  }
  await guarded(client, base, [[authFile, 'remove']], `rm -f -- ${q(authFile)}`)
}

// ── Files in demo mode ─────────────────────────────────────────────────────

function demoFolderExists(ctx: SiteCtx, rel: string): boolean {
  const s = demoStat(ctx.projectId, join(ctx.webRootRel, rel))
  return s?.type === 'dir'
}

function syncFolderDemo(ctx: SiteCtx, rel: string, entries: FolderEntries[]): void {
  try {
    const dirRel = join(ctx.webRootRel, rel)
    const htRel = join(dirRel, '.htaccess')
    const authRel = join(ctx.webRootRel, AUTH_DIR, authFileName(rel))
    const ht = demoStat(ctx.projectId, htRel)
    const existing = ht?.type === 'file' ? (demoRead(ctx.projectId, htRel)?.toString('utf8') ?? '') : ''
    if (entries.length > 0) {
      if (!demoFolderExists(ctx, rel)) {
        throw new FolderProtectionError(`The folder ${folderLabel(rel)} does not exist on the website.`, 404, 'FOLDER_MISSING')
      }
      demoWrite(ctx.projectId, join(ctx.webRootRel, AUTH_DIR, '.htaccess'), AUTH_DIR_HTACCESS)
      demoWrite(ctx.projectId, authRel, htpasswdFile(entries))
      const block = renderProtectionBlock({
        authUserFile: `${ctx.containerRoot}/${AUTH_DIR}/${authFileName(rel)}`,
        adminAjaxOpen: needsAdminAjaxException(ctx.kind, rel),
      })
      demoWrite(ctx.projectId, htRel, withProtectionBlock(existing, block))
      return
    }
    if (ht?.type === 'file' && existing.includes(BLOCK_BEGIN)) {
      if (onlyOurBlock(existing)) demoRemove(ctx.projectId, htRel)
      else demoWrite(ctx.projectId, htRel, stripProtectionBlock(existing))
    }
    if (demoStat(ctx.projectId, authRel)) demoRemove(ctx.projectId, authRel)
  } catch (err) {
    if (err instanceof DemoFsError) throw new FolderProtectionError(err.message, 400)
    throw err
  }
}

// ── One place that touches the site ────────────────────────────────────────

async function onSite<T>(ctx: SiteCtx, fn: (client: AnyClient) => Promise<T>): Promise<T> {
  const creds = await getServerCredentials(ctx.serverId!)
  return withConnection(creds, fn)
}

async function folderExists(ctx: SiteCtx, rel: string): Promise<boolean> {
  if (ctx.isDemo) return demoFolderExists(ctx, rel)
  return onSite(ctx, (client) => folderExistsOnHost(client, ctx.webRootAbs, rel))
}

async function entriesFor(projectId: string, rel: string): Promise<FolderEntries[]> {
  return db.folderProtection.findMany({
    where: { projectId, path: rel },
    orderBy: { createdAt: 'asc' },
    select: { username: true, passwordHash: true },
  })
}

async function syncFolder(ctx: SiteCtx, rel: string): Promise<void> {
  const entries = await entriesFor(ctx.projectId, rel)
  if (ctx.isDemo) return syncFolderDemo(ctx, rel, entries)
  await onSite(ctx, (client) => syncFolderOnHost(client, ctx, rel, entries))
}

function failureMessage(err: unknown): string {
  if (err instanceof FolderProtectionError) return err.message
  return 'The website’s files could not be updated. Nothing was changed; try again in a minute.'
}

/** What the customer is told after a change, by when it takes effect. */
function appliedMessage(ctx: SiteCtx, what: string): string {
  if (ctx.support.live) return `${what} It works right away.`
  return `${what} It takes effect with the next deploy of this website.`
}

// ── Public API ─────────────────────────────────────────────────────────────

export async function listFolderProtections(projectId: string): Promise<FolderProtectionList> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { deploymentMethod: true, stack: true, framework: true, documentRoot: true },
  })
  if (!project) throw new FolderProtectionError('Website not found.', 404)
  const kind = phpSiteKind(project)
  const support = folderProtectionSupport(kind, project.documentRoot)
  const rows = support.supported
    ? await db.folderProtection.findMany({
        where: { projectId },
        orderBy: [{ path: 'asc' }, { createdAt: 'asc' }],
        // Never the hash.
        select: { id: true, path: true, username: true, createdAt: true },
      })
    : []
  const byPath = new Map<string, ProtectedFolder>()
  for (const r of rows) {
    let f = byPath.get(r.path)
    if (!f) {
      f = { path: r.path, label: folderLabel(r.path), users: [], warning: kind ? protectionWarning(kind, r.path) : null }
      byPath.set(r.path, f)
    }
    f.users.push({ id: r.id, username: r.username, createdAt: r.createdAt.toISOString() })
  }
  return {
    support,
    folders: [...byPath.values()],
    limits: { folders: MAX_PROTECTED_FOLDERS, usersPerFolder: MAX_USERS_PER_FOLDER },
  }
}

export interface AddProtectionInput {
  path?: unknown
  username?: unknown
  password?: unknown
  acknowledgeWarning?: unknown
}

export interface ProtectionChange {
  path: string
  username: string
  /** True when the user already existed and only the password changed. */
  updated: boolean
  live: boolean
  message: string
}

/**
 * Protect a folder for one username (or change that user's password).
 * Refusals: invalid input (400), a warning not yet confirmed (409
 * CONFIRM_REQUIRED), a folder that does not exist (404), limits (409).
 */
export async function addFolderProtection(projectId: string, input: AddProtectionInput): Promise<ProtectionChange> {
  const p = normalizeProtectedPath(input.path)
  if (!p.ok) throw new FolderProtectionError(p.error, 400, 'INVALID_PATH')
  const u = validateProtectionUsername(input.username)
  if (!u.ok) throw new FolderProtectionError(u.error, 400, 'INVALID_USERNAME')
  const pw = validateProtectionPassword(input.password)
  if (!pw.ok) throw new FolderProtectionError(pw.error, 400, 'INVALID_PASSWORD')
  const rel = p.value
  const username = u.value

  const ctx = await loadSite(projectId)

  const existing = await db.folderProtection.findUnique({
    where: { projectId_path_username: { projectId, path: rel, username } },
  })
  const pathRows = await db.folderProtection.count({ where: { projectId, path: rel } })
  // A new folder (or a new user on one) needs the warning confirmed; a
  // password change on an existing entry does not ask again.
  if (!existing && pathRows === 0) {
    const warning = protectionWarning(ctx.kind, rel)
    if (warning && input.acknowledgeWarning !== true) {
      throw new FolderProtectionError(
        `Confirm before protecting ${folderLabel(rel)}.`,
        409,
        'CONFIRM_REQUIRED',
        warning
      )
    }
    const folders = await db.folderProtection.findMany({ where: { projectId }, distinct: ['path'], select: { path: true } })
    if (folders.length >= MAX_PROTECTED_FOLDERS) {
      throw new FolderProtectionError(`A website can have up to ${MAX_PROTECTED_FOLDERS} protected folders.`, 409, 'LIMIT')
    }
  }
  if (!existing && pathRows >= MAX_USERS_PER_FOLDER) {
    throw new FolderProtectionError(`A folder can have up to ${MAX_USERS_PER_FOLDER} users.`, 409, 'LIMIT')
  }

  if (!(await folderExists(ctx, rel).catch((err) => {
    if (err instanceof FolderProtectionError) throw err
    throw new FolderProtectionError('The website’s files could not be checked. Try again in a minute.', 502, 'SERVER_UNREACHABLE')
  }))) {
    throw new FolderProtectionError(
      `The folder ${folderLabel(rel)} does not exist on the website. Create it in Files first, or check the spelling.`,
      404,
      'FOLDER_MISSING'
    )
  }

  const passwordHash = await htpasswdHash(pw.value)
  let rowId: string
  try {
    if (existing) {
      await db.folderProtection.update({ where: { id: existing.id }, data: { passwordHash } })
      rowId = existing.id
    } else {
      rowId = (await db.folderProtection.create({ data: { projectId, path: rel, username, passwordHash } })).id
    }
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') {
      throw new FolderProtectionError('That user was just added to this folder. Refresh the list.', 409, 'DUPLICATE')
    }
    throw err
  }

  try {
    await syncFolder(ctx, rel)
  } catch (err) {
    // Keep the database in step with the files: undo the row change.
    if (existing) {
      await db.folderProtection.update({ where: { id: existing.id }, data: { passwordHash: existing.passwordHash } }).catch(() => {})
    } else {
      await db.folderProtection.delete({ where: { id: rowId } }).catch(() => {})
    }
    console.error(`[folder-protection ${projectId.slice(0, 8)}] add failed:`, err instanceof Error ? err.message : err)
    throw new FolderProtectionError(failureMessage(err), err instanceof FolderProtectionError ? err.status : 502, 'APPLY_FAILED')
  }

  return {
    path: rel,
    username,
    updated: !!existing,
    live: ctx.support.live,
    message: appliedMessage(
      ctx,
      existing ? `Password changed for ${username} on ${folderLabel(rel)}.` : `${folderLabel(rel).replace(/^t/, 'T')} is now password-protected for ${username}.`
    ),
  }
}

/** Remove one user; the folder's protection goes when its last user does. */
export async function removeFolderProtection(projectId: string, protectionId: string): Promise<ProtectionChange> {
  // Scoped to the project: another site's id is "not found", never removed.
  const row = await db.folderProtection.findFirst({ where: { id: protectionId, projectId } })
  if (!row) throw new FolderProtectionError('That protection was not found.', 404)
  const ctx = await loadSite(projectId)

  await db.folderProtection.delete({ where: { id: row.id } })
  try {
    await syncFolder(ctx, row.path)
  } catch (err) {
    await db.folderProtection
      .create({
        data: { id: row.id, projectId, path: row.path, username: row.username, passwordHash: row.passwordHash, createdAt: row.createdAt },
      })
      .catch(() => {})
    console.error(`[folder-protection ${projectId.slice(0, 8)}] remove failed:`, err instanceof Error ? err.message : err)
    throw new FolderProtectionError(failureMessage(err), err instanceof FolderProtectionError ? err.status : 502, 'APPLY_FAILED')
  }
  const left = await db.folderProtection.count({ where: { projectId, path: row.path } })
  return {
    path: row.path,
    username: row.username,
    updated: false,
    live: ctx.support.live,
    message: appliedMessage(
      ctx,
      left === 0
        ? `${folderLabel(row.path).replace(/^t/, 'T')} is no longer password-protected.`
        : `${row.username} can no longer open ${folderLabel(row.path)}.`
    ),
  }
}

/**
 * For the deployer (PHP sites, before the image is built): write every
 * protected folder of the project into `deployPath`. A folder that no longer
 * exists in the source is skipped with a note in the build log.
 */
export async function reapplyFolderProtectionsOnHost(
  client: AnyClient,
  projectId: string,
  deployPath: string,
  log: (m: string) => void
): Promise<void> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { deploymentMethod: true, stack: true, framework: true, documentRoot: true },
  })
  if (!project) return
  const kind = phpSiteKind(project)
  if (kind !== 'php' || !folderProtectionSupport(kind, project.documentRoot).supported) return
  const rows = await db.folderProtection.findMany({
    where: { projectId },
    orderBy: { createdAt: 'asc' },
    select: { path: true, username: true, passwordHash: true },
  })
  if (rows.length === 0) return
  const byPath = new Map<string, FolderEntries[]>()
  for (const r of rows) byPath.set(r.path, [...(byPath.get(r.path) || []), r])
  const ctx = {
    webRootAbs: path.posix.normalize(deployPath).replace(/\/+$/, ''),
    containerRoot: safeDocumentRoot(project.documentRoot, '/var/www/html'),
    kind,
  }
  let written = 0
  for (const [rel, entries] of byPath) {
    try {
      await syncFolderOnHost(client, ctx, rel, entries)
      written++
    } catch (err) {
      log(`Protected folder ${folderLabel(rel)} skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (written) log(`Password protection written for ${written} folder${written === 1 ? '' : 's'}.`)
}
