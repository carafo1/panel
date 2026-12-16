/**
 * Dates as customers read them in invoices, emails and notifications:
 * "Dec 1, 2026", and periods as "Dec 1 – Dec 31, 2026".
 *
 * Replaces Date#toDateString ("Tue Dec 01 2026"), which leaked into invoice
 * descriptions. Same calendar day as before: the server's local time zone.
 */
const DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
const DAY_NO_YEAR = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })

const toDate = (d: Date | string | number) => (d instanceof Date ? d : new Date(d))

/** "Dec 1, 2026". */
export function formatDay(d: Date | string | number): string {
  return DAY.format(toDate(d))
}

/** "Dec 1 – Dec 31, 2026"; with both years when the period crosses one: "Dec 18, 2026 – Jan 17, 2027". */
export function formatPeriod(start: Date | string | number, end: Date | string | number): string {
  const s = toDate(start)
  const e = toDate(end)
  return s.getFullYear() === e.getFullYear() ? `${DAY_NO_YEAR.format(s)} – ${DAY.format(e)}` : `${DAY.format(s)} – ${DAY.format(e)}`
}
