import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { canonicalUsername, usernameHash } from '../crypto/username-hash.js'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { LINK_ID_BYTES, UsernameLinkStore } from './username-link-store.js'

const DB_SUITE = 'username link store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_username_link_store'
  let pool: Pool
  let links: UsernameLinkStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    links = new UsernameLinkStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  let next = 1

  /** An account row written directly (registration is MSGR-1.4's suite), holding a confirmed username unless told not to. */
  async function account(withUsername = true): Promise<string> {
    const aci = randomUUID()
    const username = withUsername ? canonicalUsername('rowan', next++) : null
    await pool.query('INSERT INTO accounts (aci, number_hash, username, username_hash) VALUES ($1, $2, $3, $4)', [
      aci,
      randomBytes(32),
      username,
      username === null ? null : usernameHash(username),
    ])
    return aci
  }

  async function mint(aci: string, ciphertext: Buffer): Promise<string> {
    const result = await links.setLink(aci, ciphertext)
    if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`)
    return result.linkId
  }

  async function resolveHex(linkId: string) {
    return links.resolve(Buffer.from(linkId, 'hex'))
  }

  it('mints a 128-bit link id as 32 lowercase hex chars that resolves to the exact stored bytes', async () => {
    const aci = await account()
    const ciphertext = randomBytes(48)
    const linkId = await mint(aci, ciphertext)
    expect(linkId).toMatch(/^[0-9a-f]{32}$/)
    expect(Buffer.from(linkId, 'hex')).toHaveLength(LINK_ID_BYTES)
    expect(await resolveHex(linkId)).toEqual({ kind: 'found', usernameCiphertext: ciphertext })
  })

  it('a second mint replaces the account\'s link: the previous id no longer resolves', async () => {
    const aci = await account()
    const first = await mint(aci, Buffer.from('first'))
    const second = await mint(aci, Buffer.from('second'))
    expect(second).not.toBe(first)
    expect(await resolveHex(first)).toEqual({ kind: 'not-found' })
    expect(await resolveHex(second)).toEqual({ kind: 'found', usernameCiphertext: Buffer.from('second') })
    const { rows } = await pool.query('SELECT 1 FROM username_links WHERE aci = $1', [aci])
    expect(rows).toHaveLength(1)
  })

  it('deleteLink revokes the link and is idempotent', async () => {
    const aci = await account()
    const linkId = await mint(aci, Buffer.from('c'))
    await links.deleteLink(aci)
    expect(await resolveHex(linkId)).toEqual({ kind: 'not-found' })
    await expect(links.deleteLink(aci)).resolves.toBeUndefined()
  })

  it('keeps each account\'s link separate', async () => {
    const [a, b] = await Promise.all([account(), account()])
    const la = await mint(a, Buffer.from('a'))
    const lb = await mint(b, Buffer.from('b'))
    await links.deleteLink(a)
    expect(await resolveHex(la)).toEqual({ kind: 'not-found' })
    expect(await resolveHex(lb)).toEqual({ kind: 'found', usernameCiphertext: Buffer.from('b') })
  })

  it('refuses to mint for an account without a confirmed username, storing nothing', async () => {
    const aci = await account(false)
    expect(await links.setLink(aci, Buffer.from('c'))).toEqual({ kind: 'no-username' })
    expect((await pool.query('SELECT 1 FROM username_links')).rows).toEqual([])
  })

  it('a never-minted id is not-found', async () => {
    expect(await links.resolve(randomBytes(LINK_ID_BYTES))).toEqual({ kind: 'not-found' })
  })
})
