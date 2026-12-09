/**
 * Alerts to every super admin, in-app and by email.
 *
 * For changes where a single compromised or careless operator account could
 * redirect money: payout and payment-method details. Every super admin hears
 * about it, so a change nobody expected is noticed the same day. Never throws.
 */
import { db } from '@/lib/db'
import { createNotification } from '@/lib/notifications'
import { sendSecurityNoticeEmail } from '@/lib/security-notices'

export async function notifySuperAdmins(opts: {
  title: string
  message: string
  link?: string
}): Promise<number> {
  try {
    const admins = await db.user.findMany({
      where: { role: 'super_admin', status: 'active' },
      select: { id: true, email: true, name: true },
      take: 50,
    })
    for (const a of admins) {
      await createNotification({
        userId: a.id,
        title: opts.title,
        message: opts.message,
        type: 'warning',
        link: opts.link,
        category: 'security',
      }).catch(() => {})
      if (a.email) await sendSecurityNoticeEmail(a.email, a.name, opts.title, opts.message)
    }
    return admins.length
  } catch (err) {
    console.error('[admin-alerts] notifySuperAdmins failed:', err instanceof Error ? err.message : err)
    return 0
  }
}
