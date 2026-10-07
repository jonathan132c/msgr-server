import { afterEach, describe, expect, it, vi } from 'vitest'

// Fresh module instance per case so the env read happens under the case's env.
async function load(): Promise<string> {
  vi.resetModules()
  return (await import('./version.js')).buildSha
}

describe('buildSha', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('reads MSGR_BUILD_SHA from the environment', async () => {
    vi.stubEnv('MSGR_BUILD_SHA', 'abc1234')
    expect(await load()).toBe('abc1234')
  })

  it('falls back to "dev" when MSGR_BUILD_SHA is unset or empty', async () => {
    vi.stubEnv('MSGR_BUILD_SHA', '')
    expect(await load()).toBe('dev')
  })
})
