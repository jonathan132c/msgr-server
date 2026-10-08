import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { DiscoveryStore } from './discovery-store.js'

const DB_SUITE = 'discovery store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_discovery_store'
  let pool: Pool
  let store: DiscoveryStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new DiscoveryStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  async function account(discoverable: boolean): Promise<{ aci: string, hash: Buffer }> {
    const aci = randomUUID()
    const hash = randomBytes(32)
    await pool.query('INSERT INTO accounts (aci, number_hash, discoverable_by_number) VALUES ($1, $2, $3)', [aci, hash, discoverable])
    return { aci, hash }
  }

  it('returns only discoverable accounts among the asked-about hashes', async () => {
    const shown = await account(true)
    const hidden = await account(false)
    const unasked = await account(true)
    const matches = await store.lookupDiscoverable([shown.hash, hidden.hash, randomBytes(32)])
    expect(matches).toHaveLength(1)
    expect(matches[0]?.aci).toBe(shown.aci)
    expect(matches[0]?.numberHash.equals(shown.hash)).toBe(true)
    expect(matches.some((m) => m.aci === hidden.aci || m.aci === unasked.aci)).toBe(false)
  })

  it('answers a repeated hash once', async () => {
    const shown = await account(true)
    expect(await store.lookupDiscoverable([shown.hash, shown.hash])).toHaveLength(1)
  })

  it('answers an empty batch without a query', async () => {
    expect(await store.lookupDiscoverable([])).toEqual([])
  })
})
