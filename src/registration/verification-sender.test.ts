import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import {
  LOG_SENDER_MESSAGE,
  LogVerificationSender,
  TwilioVerificationSender,
  VerificationSendError,
  createVerificationSender,
} from './verification-sender.js'
import type { FetchLike } from './verification-sender.js'

const twilioEnv = {
  VERIFICATION_SENDER: 'twilio',
  TWILIO_ACCOUNT_SID: 'AC123',
  TWILIO_AUTH_TOKEN: 'tok-not-real',
  TWILIO_FROM: '+15550109999',
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('LogVerificationSender', () => {
  it('writes exactly one warn line carrying the code (through the redacting logger) and no number', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    await new LogVerificationSender(app.log).send('+15550100000', '042137')
    const line = await capture.waitFor('log sender line', (l) => l['msg'] === LOG_SENDER_MESSAGE)
    expect(line['level']).toBe(40)
    expect(line['verificationCode']).toBe('042137')
    expect(capture.lines().filter((l) => l['msg'] === LOG_SENDER_MESSAGE)).toHaveLength(1)
    expect(capture.raw.join('\n')).not.toContain('5550100000')
  })
})

describe('TwilioVerificationSender', () => {
  function recordingFetch(status: number): { fetch: FetchLike, calls: Array<{ url: string, init: Parameters<FetchLike>[1] }> } {
    const calls: Array<{ url: string, init: Parameters<FetchLike>[1] }> = []
    return {
      calls,
      fetch: async (url, init) => {
        calls.push({ url, init })
        return { ok: status >= 200 && status < 300, status }
      },
    }
  }

  it('POSTs the number and code to the Messages API with Basic auth', async () => {
    const rec = recordingFetch(201)
    const twilio = testConfig(twilioEnv).twilio
    if (twilio === undefined) throw new Error('twilio config missing')
    await new TwilioVerificationSender(twilio, rec.fetch).send('+15550100000', '042137')
    expect(rec.calls).toHaveLength(1)
    const call = rec.calls[0]
    expect(call?.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json')
    expect(call?.init.method).toBe('POST')
    expect(call?.init.headers['authorization']).toBe(`Basic ${Buffer.from('AC123:tok-not-real').toString('base64')}`)
    const form = new URLSearchParams(call?.init.body)
    expect(form.get('To')).toBe('+15550100000')
    expect(form.get('From')).toBe('+15550109999')
    expect(form.get('Body')).toContain('042137')
  })

  it('throws a status-only error on a non-2xx response', async () => {
    const twilio = testConfig(twilioEnv).twilio
    if (twilio === undefined) throw new Error('twilio config missing')
    const sending = new TwilioVerificationSender(twilio, recordingFetch(400).fetch).send('+15550100000', '042137')
    await expect(sending).rejects.toBeInstanceOf(VerificationSendError)
    await expect(sending).rejects.not.toThrow(/5550100000|042137/)
  })
})

describe('createVerificationSender', () => {
  it('selects the log sender for VERIFICATION_SENDER=log', () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect(createVerificationSender(testConfig(), app.log)).toBeInstanceOf(LogVerificationSender)
  })

  it('selects the twilio sender for VERIFICATION_SENDER=twilio', () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect(createVerificationSender(testConfig(twilioEnv), app.log)).toBeInstanceOf(TwilioVerificationSender)
  })
})
