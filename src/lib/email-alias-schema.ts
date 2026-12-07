/**
 * Request schemas for alias / forwarder / catch-all destinations, shared by
 * the project mail routes (/api/hosting/[id]/email/**). The address rules
 * themselves live in email-mailbox-policy, the same ones the email-hosting
 * routes use, so both products accept exactly the same addresses.
 */
import { z } from 'zod'
import {
  MAIL_ADDRESS_RE,
  MAIL_ALIAS_ADDRESS_RE,
  MAX_MAIL_ADDRESS_LENGTH,
} from '@/lib/email-mailbox-policy'

export { MAIL_ADDRESS_RE, MAIL_ALIAS_ADDRESS_RE }

/** Most destinations one alias may have (a distribution list). */
export const MAX_ALIAS_DESTINATIONS = 50

/**
 * One destination: a real address, with no whitespace, newline or comma
 * (Mailcow joins destinations with ',' — one of those inside an entry would
 * add a destination the validation never saw).
 */
export const mailDestinationSchema = z
  .string()
  .trim()
  .min(3)
  .max(MAX_MAIL_ADDRESS_LENGTH)
  .regex(MAIL_ADDRESS_RE, 'Each destination must be a single email address')

/** 1..MAX_ALIAS_DESTINATIONS destinations, lower-cased and de-duplicated. */
export const aliasDestinationsSchema = z
  .array(mailDestinationSchema)
  .min(1, 'Add at least one destination')
  .max(MAX_ALIAS_DESTINATIONS, `An alias can have at most ${MAX_ALIAS_DESTINATIONS} destinations`)
  .transform((list) => Array.from(new Set(list.map((d) => d.toLowerCase()))))
