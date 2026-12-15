/**
 * Where a customer's website is hosted, in words a customer understands.
 *
 * Servers carry internal names ("local", "E2E Server", "netcup-2") and a
 * region code. Customers only ever see a friendly region for a known code,
 * and otherwise "Apsamo cloud": never a server name, "localhost", an IP or
 * an SSH host. Pure; unit-tested in tests/unit/developer-sections.test.ts.
 */

const REGIONS: Record<string, string> = {
  'eu-central': 'Europe (Central)',
  'eu-west': 'Europe (West)',
  'eu-north': 'Europe (North)',
  'us-east': 'United States (East)',
  'us-west': 'United States (West)',
  'af-east': 'Africa (East)',
}

export const DEFAULT_HOSTING_LOCATION = 'Apsamo cloud'

export function hostingLocationLabel(server: { region?: string | null } | null | undefined): string {
  const code = (server?.region || '').trim().toLowerCase()
  return REGIONS[code] ?? DEFAULT_HOSTING_LOCATION
}
