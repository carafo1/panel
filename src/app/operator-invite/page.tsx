import type { Metadata } from 'next'
import { AcceptOperatorInvite } from '@/components/operator/invite/accept-invite'

export const metadata: Metadata = {
  title: 'Operator invitation · Apsamo',
  // A one-time link: never index it, never leak it as a referrer.
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default async function OperatorInvitePage({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const raw = (await searchParams).token
  const token = typeof raw === 'string' ? raw : ''
  return <AcceptOperatorInvite token={token} />
}
