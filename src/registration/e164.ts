/** E.164: a '+', a non-zero country-code digit, then 6 to 14 more digits (15 digits max in total). */
export const E164_PATTERN = /^\+[1-9]\d{6,14}$/

// Visual separators a person types or a contact card carries; none change the number.
const SEPARATORS = /[\s\-.() ]/g

/**
 * Thrown when a number cannot be normalised to E.164. The message never echoes
 * the input: a rejected string is still (probably) somebody's phone number.
 */
export class InvalidNumberError extends Error {
  readonly statusCode = 400
  readonly code = 'INVALID_NUMBER'

  constructor() {
    super('number must be an E.164 phone number')
    this.name = 'InvalidNumberError'
  }
}

/**
 * Normalise a phone number string to canonical E.164 ('+' and digits only),
 * so every spelling of one number hashes to one number_hash. Strips spaces,
 * hyphens, dots and parentheses, and maps the international '00' prefix to
 * '+'. Anything that is still not E.164 afterwards throws InvalidNumberError;
 * no national-format guessing (a bare local number has no country code).
 */
export function normalizeE164(input: string): string {
  let candidate = input.replace(SEPARATORS, '')
  if (candidate.startsWith('00')) candidate = `+${candidate.slice(2)}`
  if (!E164_PATTERN.test(candidate)) throw new InvalidNumberError()
  return candidate
}
