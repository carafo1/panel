/**
 * One password policy for register, change and reset — and the browser.
 *
 * Pure module (no server imports) so the auth forms can show the same rule the
 * server enforces. Length is what matters most; letters + numbers keeps the
 * existing rule; a short list of the most common passwords (and trivial
 * variants of them) is refused outright, because they are the first thing
 * every credential-stuffing list tries.
 */

export const PASSWORD_MIN_LENGTH = 8
/** bcrypt only reads the first 72 bytes; refuse longer so nothing is silently ignored. */
export const PASSWORD_MAX_LENGTH = 72

export const PASSWORD_RULE_TEXT = `At least ${PASSWORD_MIN_LENGTH} characters, with letters and numbers. Very common passwords are not allowed.`

/** Lower-cased. Mostly from public breach top-lists that also satisfy "letters + numbers". */
const COMMON_PASSWORDS = new Set([
  'password1', 'password12', 'password123', 'password1234', 'passw0rd', 'p@ssw0rd', 'p@ssword1',
  'qwerty123', 'qwerty1234', 'qwertyuiop1', 'qwerty12', '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx', 'zaq12wsx',
  'abc12345', 'abcd1234', 'abc123456', 'a1b2c3d4', 'aa123456', 'asdf1234', 'asdfgh123', 'iloveyou1',
  'welcome1', 'welcome123', 'letmein1', 'letmein123', 'admin123', 'admin1234', 'administrator1',
  'changeme1', 'changeme123', 'football1', 'baseball1', 'monkey123', 'dragon123', 'sunshine1',
  'princess1', 'trustno1', 'master123', 'superman1', 'michael1', 'charlie1', 'shadow123', 'hello123',
  'test1234', 'test12345', 'testing123', 'secret123', 'login123', 'user1234', 'computer1', 'internet1',
  '12345678a', '123456789a', 'a12345678', '1234qwer', 'qwer1234', 'pass1234', 'pass12345', 'apsamo123',
  'apsamo2025', 'apsamo2026', 'summer2024', 'summer2025', 'winter2024', 'winter2025', 'spring2025',
  'autumn2025', 'football123', 'starwars1', 'whatever1', 'freedom1', 'mustang1', 'jordan23',
])

/** Patterns like "password2026", "qwerty!1", "Welcome123!" — a common base plus digits/symbols. */
const COMMON_BASES = [
  'password', 'passw0rd', 'qwerty', 'welcome', 'letmein', 'admin', 'changeme', 'iloveyou', 'abc', 'abcd',
  'asdf', 'test', 'login', 'apsamo', 'monkey', 'dragon', 'football', 'baseball', 'summer', 'winter',
]

export function isCommonPassword(password: string): boolean {
  const p = password.toLowerCase()
  if (COMMON_PASSWORDS.has(p)) return true
  // Strip trailing digits and symbols: "Password2026!" -> "password".
  const base = p.replace(/[^a-z]+$/g, '').replace(/^[^a-z]+/g, '')
  if (COMMON_BASES.includes(base)) return true
  // Only one distinct character, or a plain keyboard/number run.
  if (new Set(p).size <= 2) return true
  return false
}

/** null when acceptable, otherwise a message to show the user. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string' || password.length === 0) return 'A password is required.'
  if (password.length < PASSWORD_MIN_LENGTH) return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`
  if (password.length > PASSWORD_MAX_LENGTH) return `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) return 'Password must contain both letters and numbers.'
  if (isCommonPassword(password)) return 'This password is too common. Choose something harder to guess.'
  return null
}

/* ── Email addresses ─────────────────────────────────────────────────── */

export const EMAIL_MAX_LENGTH = 254

/** The canonical form stored and looked up: trimmed and lower-cased. */
export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function isValidEmail(email: string): boolean {
  return email.length > 0 && email.length <= EMAIL_MAX_LENGTH && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

/* ── Short text fields (names) ───────────────────────────────────────── */

export const NAME_MAX_LENGTH = 100

/**
 * Validate a short human-entered name (profile name, team name). Returns the
 * trimmed value, or an error. Non-strings (arrays, objects, numbers) are
 * rejected instead of crashing the handler.
 */
export function cleanName(value: unknown, label = 'Name'): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') return { ok: false, error: `${label} must be text.` }
  // Control characters have no place in a display name.
  const v = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!v) return { ok: false, error: `${label} is required.` }
  if (v.length > NAME_MAX_LENGTH) return { ok: false, error: `${label} must be at most ${NAME_MAX_LENGTH} characters.` }
  return { ok: true, value: v }
}
