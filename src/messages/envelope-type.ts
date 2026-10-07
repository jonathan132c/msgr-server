// The envelope `type` vocabulary (MSGR spec wire contract: prekey, ciphertext,
// receipt, typing, sync, call) and its smallint encoding in messages.type. The
// server never looks inside an envelope; the tag only feeds push decisions.
// Codes are persisted, so an existing one must never be renumbered.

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

/** Every wire envelope type, in schema-enum order. */
export const ENVELOPE_TYPES = [
  ENVELOPE_PREKEY,
  ENVELOPE_CIPHERTEXT,
  ENVELOPE_RECEIPT,
  ENVELOPE_TYPING,
  ENVELOPE_SYNC,
  ENVELOPE_CALL,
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
}

/** messages.type code -> wire type, or undefined for a code this build does not know. */
export function envelopeTypeOf(code: number): EnvelopeType | undefined {
  return ENVELOPE_TYPES.find((type) => ENVELOPE_TYPE_CODES[type] === code)
}
