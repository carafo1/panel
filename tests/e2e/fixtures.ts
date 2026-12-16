/**
 * Test data shared by the e2e seed (tests/e2e/seed.ts) and the specs.
 *
 * The password below is a throwaway value that exists only in the isolated
 * e2e database this suite builds in a temp directory. It is not, and must
 * never become, a password for any real account.
 */
export const E2E_PORT = Number(process.env.E2E_PORT || 3100)
export const BASE_URL = `http://localhost:${E2E_PORT}`

export const CUSTOMER = {
  id: 'e2e-customer',
  name: 'Erin Example',
  email: 'e2e-customer@example.test',
  password: 'E2e-Only-Pass-7391!',
} as const

/** A second tenant whose data the customer must never see. */
export const OTHER_TENANT = {
  id: 'e2e-other-tenant',
  name: 'Olly Other',
  email: 'e2e-other@example.test',
  password: 'E2e-Other-Pass-2468!',
  projectId: 'e2e-other-project',
  projectName: 'Other Tenant Shop',
} as const

/**
 * The operator account for the console specs (signs in per spec, not shared).
 * A SUPER admin, so the console is tested with full rights; PLAIN_ADMIN
 * checks what an ordinary admin is refused.
 */
export const ADMIN = {
  id: 'e2e-admin',
  name: 'Ada Admin',
  email: 'e2e-admin@example.test',
  password: 'E2e-Admin-Pass-8642!',
  role: 'super_admin',
  /** Throwaway 160-bit TOTP secret (base32). Production builds give admins
   *  their admin role only after a 2FA sign-in, as on the live panel. */
  totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
} as const

/** An ordinary admin (not super admin), for the "refused" checks. */
export const PLAIN_ADMIN = {
  id: 'e2e-plain-admin',
  name: 'Pat Plainadmin',
  email: 'e2e-plain-admin@example.test',
  password: 'E2e-Plain-Admin-Pass-1357!',
  role: 'admin',
  /** Throwaway TOTP secret (base32), different from ADMIN's. */
  totpSecret: 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU',
} as const

/**
 * A customer whose only website is WordPress but who already has a webhook:
 * the Webhooks section must stay in their menu (existing data is never
 * hidden), while Deployments, GitHub and Pipelines do not appear.
 */
export const WEBHOOK_CUSTOMER = {
  id: 'e2e-webhook-customer',
  name: 'Wanda Webhook',
  email: 'e2e-webhook@example.test',
  password: 'E2e-Webhook-Pass-5173!',
  projectId: 'e2e-webhook-wp-site',
} as const

export const PLAN = { id: 'e2e-plan', name: 'E2E Starter', slug: 'e2e-starter' } as const

/**
 * The customer's WordPress website. It has no server, so every server-side
 * operation (files, WordPress, terminal, backups...) runs in the panel's
 * simulated demo mode (VPS_DEMO_MODE=1) and nothing needs Docker or SSH.
 */
export const SITE = {
  id: 'e2e-wp-site',
  name: 'Erin Garden Shop',
  slug: 'erin-garden-shop',
  subdomain: 'erin-garden-shop.apsamo.test',
  deployPath: '/opt/apsamo/sites/erin-garden-shop',
  // Stored both as the legacy project.customDomain AND as a WebsiteDomain
  // row: the case that once listed the domain twice on the website page.
  customDomain: 'erin-garden-shop.example.com',
} as const

/** Session file written by auth.setup.ts and reused by signed-in specs. */
export const CUSTOMER_STATE = 'tests/e2e/.auth/customer.json'

/**
 * A customer whose website is built from a Git repository, with one replaced
 * and one live deployment: the rollback spec returns to the replaced commit.
 * Its server has no SSH, so VPS_DEMO_MODE simulates the build.
 */
export const GIT_CUSTOMER = {
  id: 'e2e-git-customer',
  name: 'Gary Gitson',
  email: 'e2e-git@example.test',
  password: 'E2e-Git-Pass-9024!',
  projectId: 'e2e-git-site',
  projectName: 'Gary Docs Site',
  oldCommit: '1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c',
  liveCommit: '9a8b7c6d5e4f30219a8b7c6d5e4f30219a8b7c6d',
} as const
