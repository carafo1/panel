/**
 * Tiny window-event bridge between the cards on a website's Email area.
 *
 * The "Website email" card and the "Email Accounts" card load separately. When
 * a mailbox is created, deleted or toggled, the website-email card has to
 * re-read its status (creating the first mailbox is what gives the owner a
 * mail domain to send from), and its "Set up email" button has to open the
 * mailbox form on the same page. Both directions go through here so neither
 * card imports the other.
 */

export const MAILBOXES_CHANGED = 'apsamo:site-mailboxes-changed'
export const OPEN_MAILBOX_CREATE = 'apsamo:site-open-mailbox-create'

export interface MailboxesChangedDetail {
  projectId: string
  /** Domains the Email Accounts card can create mailboxes on. */
  domains: string[]
  count: number
}

export function announceMailboxes(detail: MailboxesChangedDetail) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<MailboxesChangedDetail>(MAILBOXES_CHANGED, { detail }))
}

export function requestMailboxCreate(projectId: string) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<{ projectId: string }>(OPEN_MAILBOX_CREATE, { detail: { projectId } }))
}
