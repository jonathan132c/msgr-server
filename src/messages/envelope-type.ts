// The envelope `type` vocabulary (MSGR spec wire contract: prekey, ciphertext,
// receipt, typing, sync, call; MSGR-23.1-SERVER story) and its smallint
// encoding in messages.type. The server never looks inside an envelope; the
// tag only feeds push and retention decisions. Codes are persisted, so an
// existing one must never be renumbered, and a new type is appended at the end.

/** A PreKeySignalMessage: the first message of a new session (MSGR spec envelope types). */
export const ENVELOPE_PREKEY = 'prekey'
/** A SignalMessage on an established session (MSGR spec envelope types). */
export const ENVELOPE_CIPHERTEXT = 'ciphertext'
/** An encrypted delivery/read receipt (MSGR spec envelope types). */
export const ENVELOPE_RECEIPT = 'receipt'
/** An encrypted typing indicator (MSGR spec envelope types). */
export const ENVELOPE_TYPING = 'typing'
/** An encrypted own-device sync message (MSGR spec envelope types). */
export const ENVELOPE_SYNC = 'sync'
/** An encrypted call-signalling message (MSGR spec envelope types). */
export const ENVELOPE_CALL = 'call'
/** An encrypted story post: kept STORY_TTL_HOURS and only ever a background wake (MSGR-23.1-SERVER). */
export const ENVELOPE_STORY = 'story'

/** Every wire envelope type, in schema-enum order (new types are appended, never inserted). */
export const ENVELOPE_TYPES = [
  ENVELOPE_PREKEY,
  ENVELOPE_CIPHERTEXT,
  ENVELOPE_RECEIPT,
  ENVELOPE_TYPING,
  ENVELOPE_SYNC,
  ENVELOPE_CALL,
  ENVELOPE_STORY,
] as const

export type EnvelopeType = (typeof ENVELOPE_TYPES)[number]

/** Wire type -> messages.type code. ciphertext is 1, the code rows written before MSGR-1.6 already use. */
export const ENVELOPE_TYPE_CODES: Readonly<Record<EnvelopeType, number>> = {
  ciphertext: 1,
  prekey: 2,
  receipt: 3,
  typing: 4,
  sync: 5,
  call: 6,
  story: 7,
}

/** messages.type code -> wire type, or undefined for a code this build does not know. */
export function envelopeTypeOf(code: number): EnvelopeType | undefined {
  return ENVELOPE_TYPES.find((type) => ENVELOPE_TYPE_CODES[type] === code)
}
