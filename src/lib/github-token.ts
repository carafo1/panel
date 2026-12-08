/**
 * GitHub access tokens at rest.
 *
 * GithubIntegration.accessToken used to hold the raw token. New writes go
 * through {@link sealGithubToken}, which stores `enc:v1:<AES-256-GCM blob>`.
 * Reads go through {@link openGithubToken}, which still accepts a legacy
 * plaintext value, and {@link readIntegrationToken}, which also re-encrypts
 * such a row in place so the plaintext disappears the first time it is used.
 *
 * Nothing in this module returns a token to a browser: API responses use
 * {@link toSafeIntegration}, which reports only `hasToken`.
 */
import { db } from './db'
import { encrypt, decrypt } from './encryption'

export const GITHUB_TOKEN_PREFIX = 'enc:v1:'

export function isSealedGithubToken(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && stored.startsWith(GITHUB_TOKEN_PREFIX)
}

/** Encrypt a token for storage. An empty token stays empty. */
export function sealGithubToken(plain: string): string {
  if (!plain) return ''
  return GITHUB_TOKEN_PREFIX + encrypt(plain)
}

/**
 * Decrypt a stored token. Legacy plaintext rows are returned unchanged.
 * Returns '' when the value is empty or cannot be decrypted (wrong key).
 */
export function openGithubToken(stored: string | null | undefined): string {
  if (!stored) return ''
  if (!isSealedGithubToken(stored)) return stored
  try {
    return decrypt(stored.slice(GITHUB_TOKEN_PREFIX.length))
  } catch {
    return ''
  }
}

export type GithubTokenKind = 'none' | 'demo' | 'simulated' | 'real'

/** Classify a plaintext token. Demo tokens are only minted outside production. */
export function githubTokenKind(plain: string): GithubTokenKind {
  if (!plain) return 'none'
  if (plain.startsWith('ghp_demo_')) return 'demo'
  if (plain.startsWith('ghp_sim_')) return 'simulated'
  return 'real'
}

/**
 * Plaintext token of an integration row. A legacy plaintext row is sealed in
 * the database on the way through (best effort: a failed write is ignored,
 * the next read tries again).
 */
export async function readIntegrationToken(integration: {
  id: string
  accessToken: string | null
}): Promise<string> {
  const stored = integration.accessToken || ''
  const plain = openGithubToken(stored)
  if (plain && !isSealedGithubToken(stored)) {
    await db.githubIntegration
      .update({ where: { id: integration.id }, data: { accessToken: sealGithubToken(plain) } })
      .catch(() => {})
  }
  return plain
}

interface IntegrationRow {
  id: string
  userId: string
  projectId: string | null
  githubId: string
  accessToken: string | null
  username: string
  repoFullName: string | null
  repoUrl: string | null
  branch: string
  autoDeploy: boolean
  webhookId: string | null
  createdAt: Date
  updatedAt: Date
}

/** The fields a browser may see. Never includes the token itself. */
export function toSafeIntegration(row: IntegrationRow) {
  const kind = githubTokenKind(openGithubToken(row.accessToken))
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    githubId: row.githubId,
    username: row.username,
    repoFullName: row.repoFullName,
    repoUrl: row.repoUrl,
    branch: row.branch,
    autoDeploy: row.autoDeploy,
    webhookId: row.webhookId,
    hasToken: kind !== 'none',
    hasRealToken: kind === 'real',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** Merge `gitTokenEnc` into a project's installSettings JSON (read by the deployer and auto-deploy). */
export function withGitTokenSetting(installSettings: string | null, plainToken: string | null): string {
  let settings: Record<string, unknown> = {}
  if (installSettings) {
    try {
      const parsed = JSON.parse(installSettings)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed
    } catch {
      settings = {}
    }
  }
  if (plainToken) settings.gitTokenEnc = encrypt(plainToken)
  else delete settings.gitTokenEnc
  return JSON.stringify(settings)
}
