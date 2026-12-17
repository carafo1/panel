/**
 * The version number out of a tool's own `--version` line, for small badges.
 *
 *   "Docker version 29.10.0, build fdd4b8e" → "29.10.0"
 *   "v2.11.9 h1:bhZt…"                       → "v2.11.9"
 *
 * Falls back to the first word when the line holds no version number.
 */
export function shortVersion(raw: string): string {
  const m = raw.match(/v?\d+(?:\.\d+){1,3}/)
  return m ? m[0] : raw.trim().split(/\s+/)[0] ?? ''
}
