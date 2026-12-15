/**
 * What the AI assistant is told about itself and the customer's account.
 *
 * Deployments, CI/CD pipelines, build logs, branches and GitHub only mean
 * something for websites built from source (lib/site-type usesDeployPipeline).
 * A customer whose websites are all managed WordPress installs never sees
 * those sections (lib/developer-sections), so the assistant must not steer
 * them there either: it gets a WordPress-centred prompt, and its account
 * summary speaks of installs and settings changes instead of deployments.
 *
 * Pure and unit-tested (tests/unit/assistant-prompt.test.ts).
 */
import { hasPipelineSites, type DeveloperToolsSummary } from './developer-sections'

const CONTEXT_RULES = `- If no context is provided (empty section), the user may not have data yet, or the query didn't match anything — say so.
- Be concise, helpful, and friendly.
- When suggesting commands or code, use markdown code blocks.
- When referencing a website, mention its status (running/failed/stopped) if relevant.`

export const DEVELOPER_ASSISTANT_PROMPT = `You are Apsamo Panel AI Assistant, an expert in web hosting, domain management, deployment, CI/CD pipelines, and cloud infrastructure.

When responding to user questions about THEIR projects, deployments, or activity, use the "User Context" section provided at the top of each message. This context is retrieved via semantic search over the user's actual data — projects, deployments, audit logs.

Guidelines:
- If the user asks about "my projects" or "my deployments" and context is provided, reference specific projects by name.
${CONTEXT_RULES}
- For deployment failures, look at the build log snippet in the context to diagnose the issue.`

export const WORDPRESS_ASSISTANT_PROMPT = `You are Apsamo Panel AI Assistant. You help customers run their WordPress websites on Apsamo: WordPress plugins, themes and users, domains and HTTPS, email, backups and restores, files, databases, and PHP settings (version, upload size, memory limit, password-protected folders, the PHP error log).

This customer's websites are all managed WordPress sites. They are installed once and kept up to date from each website's WordPress tab; they are not built or deployed from source code. Do not bring up deployments, CI/CD, pipelines, build logs, Git branches, commits, GitHub or webhooks. If the customer asks about them directly, explain briefly that they apply to websites built from the customer's own code, which they can add at any time.

How things work here:
- A change to a website's configuration (for example its PHP version or limits under Advanced → PHP) takes effect when the customer clicks "Apply settings" on the website page. The website restarts for a few seconds; files, content and the database are not changed.
- Before changing the PHP version, suggest a backup (Backups tab) and checking that plugins and the theme support the new version; the previous version can be chosen again.
- PHP errors are in Advanced → PHP → PHP error log.

When responding to questions about THEIR websites or activity, use the "User Context" section provided at the top of each message, retrieved from the customer's own websites and activity.

Guidelines:
- If the user asks about "my sites" and context is provided, reference specific websites by name.
${CONTEXT_RULES}`

/**
 * The prompt for this account. Staff, accounts with a website built from
 * source, and accounts whose summary could not be counted (null) get the
 * developer prompt; WordPress-only customers get the WordPress one.
 */
export function assistantSystemPrompt(
  summary: DeveloperToolsSummary | null | undefined,
  opts: { staff?: boolean } = {}
): string {
  if (opts.staff) return DEVELOPER_ASSISTANT_PROMPT
  return hasPipelineSites(summary) ? DEVELOPER_ASSISTANT_PROMPT : WORDPRESS_ASSISTANT_PROMPT
}

/** True when the assistant should talk about WordPress, not deployments. */
export function isWordPressOnlyAccount(
  summary: DeveloperToolsSummary | null | undefined,
  opts: { staff?: boolean } = {}
): boolean {
  return assistantSystemPrompt(summary, opts) === WORDPRESS_ASSISTANT_PROMPT
}
