import { afterEach, describe, expect, it, vi } from 'vitest'
import { TEST_ENV } from '../testing/fixtures.js'

// The real entrypoint, imported under a stubbed env: a config it refuses must
// end the process non-zero before any pool, app or listener exists.
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.exitCode = undefined
})

describe('main.ts boot', () => {
  it('exits non-zero naming APNS_KEY_P8 when APNS_TOPIC is set without it (MSGR-1.8 AC5)', async () => {
    for (const [key, value] of Object.entries(TEST_ENV)) vi.stubEnv(key, value ?? '')
    for (const key of ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'APNS_ENV', 'FCM_SERVICE_ACCOUNT_JSON']) vi.stubEnv(key, '')
    vi.stubEnv('APNS_TOPIC', 'app.msgr.ios')
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    vi.resetModules()
    await import('./main.js')
    expect(process.exitCode).toBe(1)
    expect(written.join('')).toContain('APNS_KEY_P8')
  })
})
