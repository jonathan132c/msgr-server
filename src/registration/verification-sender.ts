import type { FastifyBaseLogger } from 'fastify'
import type { Config, TwilioConfig } from '../config.js'

/**
 * Delivers a raw verification code to the phone number it proves. The only
 * place the raw code and raw number ever meet after the request body; the
 * database only ever sees number_hash and the code's Argon2id hash.
 */
export interface VerificationSenderPort {
  send(e164: string, code: string): Promise<void>
}

/** The log line message the log sender writes; tests and operators grep for it. */
export const LOG_SENDER_MESSAGE = 'registration verification code (log sender, dev only)'

/**
 * Dev-only sender: writes the code to the structured log at warn level so a
 * developer can register without an SMS provider.
 *
 * WHY the code is logged at all: this is the one sanctioned exception to
 * REDACTED_FIELDS. It uses the distinct field name `verificationCode`, so the
 * redacted `code` field stays redacted everywhere else, and the line carries
 * no phone number (raw or hashed) — the code alone identifies nobody. Never
 * select VERIFICATION_SENDER=log in a deployment real users can reach.
 */
export class LogVerificationSender implements VerificationSenderPort {
  constructor(private readonly logger: FastifyBaseLogger) {}

  async send(_e164: string, code: string): Promise<void> {
    this.logger.warn({ verificationCode: code }, LOG_SENDER_MESSAGE)
  }
}

/** The fetch signature the Twilio sender depends on; injected so tests never hit the network. */
export type FetchLike = (url: string, init: { method: string, headers: Record<string, string>, body: string }) => Promise<{ ok: boolean, status: number }>

/** Thrown when the SMS provider refuses a send; carries the HTTP status only, never the number or code. */
export class VerificationSendError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`verification sender failed with HTTP ${status}`)
    this.name = 'VerificationSendError'
    this.status = status
  }
}

/** Base URL of the Twilio REST API; the Messages resource hangs off the account. */
export const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01'

/**
 * Sends the code by SMS through the Twilio Messages REST API. Plain fetch
 * rather than the twilio SDK: one form POST does not earn a large dependency.
 */
export class TwilioVerificationSender implements VerificationSenderPort {
  constructor(
    private readonly twilio: TwilioConfig,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async send(e164: string, code: string): Promise<void> {
    const url = `${TWILIO_API_BASE}/Accounts/${encodeURIComponent(this.twilio.accountSid)}/Messages.json`
    const auth = Buffer.from(`${this.twilio.accountSid}:${this.twilio.authToken}`).toString('base64')
    const body = new URLSearchParams({ To: e164, From: this.twilio.from, Body: `Your msgr code is ${code}` })
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    if (!res.ok) throw new VerificationSendError(res.status)
  }
}

/** Select the sender named by config.verificationSender. */
export function createVerificationSender(
  config: Pick<Config, 'verificationSender' | 'twilio'>,
  logger: FastifyBaseLogger,
  fetchImpl?: FetchLike,
): VerificationSenderPort {
  if (config.verificationSender === 'log') return new LogVerificationSender(logger)
  // loadConfig guarantees twilio is present for this sender; refuse loudly if a caller bypassed it.
  if (config.twilio === undefined) throw new Error('twilio verification sender selected without TWILIO_* config')
  return new TwilioVerificationSender(config.twilio, fetchImpl)
}
