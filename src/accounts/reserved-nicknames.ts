/**
 * Nicknames no account may reserve, compared after case-folding (ticket
 * MSGR-2.1-SERVER: "reject reserved nicknames from a committed list"). They
 * name the service or its staff, so a holder could impersonate either.
 */
export const RESERVED_NICKNAMES: ReadonlySet<string> = new Set([
  'abuse',
  'admin',
  'administrator',
  'help',
  'helpdesk',
  'info',
  'mod',
  'moderator',
  'msgr',
  'official',
  'postmaster',
  'privacy',
  'root',
  'security',
  'staff',
  'support',
  'sysadmin',
  'system',
  'team',
  'webmaster',
])

/** A valid nickname AFTER case-folding (MSGR spec wire contract, ticket MSGR-2.1-SERVER). */
export const NICKNAME_PATTERN = /^[a-z_][a-z0-9_]{2,31}$/

/** The outcome of checking a submitted nickname; `nickname` is the case-folded form to reserve. */
export type NicknameCheck =
  | { readonly kind: 'ok', readonly nickname: string }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'reserved' }

/**
 * Case-fold, then validate: folding comes first so "Admin" is judged as
 * "admin" (reserved) rather than refused for its capital letter.
 */
export function checkNickname(submitted: string): NicknameCheck {
  const nickname = submitted.toLowerCase()
  if (!NICKNAME_PATTERN.test(nickname)) return { kind: 'invalid' }
  if (RESERVED_NICKNAMES.has(nickname)) return { kind: 'reserved' }
  return { kind: 'ok', nickname }
}
