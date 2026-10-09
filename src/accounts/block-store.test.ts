import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { BlockStore, MAX_BLOCKS } from './block-store.js'

const DB_SUITE = 'block store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_block_store'
  let pool: Pool
  let blocks: BlockStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    blocks = new BlockStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /** An account row written directly (registration is MSGR-1.4's suite). */
  async function account(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    return aci
  }

  async function rows(blocker: string): Promise<number> {
    const { rows: r } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM blocks WHERE blocker_aci = $1', [blocker])
    return r[0]?.n ?? -1
  }

  it('block stores the pair once, and blocking again is still blocked', async () => {
    const me = await account()
    const them = randomUUID()
    expect(await blocks.block(me, them)).toEqual({ kind: 'blocked' })
    expect(await blocks.block(me, them)).toEqual({ kind: 'blocked' })
    expect(await rows(me)).toBe(1)
    expect(await blocks.list(me)).toEqual([them])
  })

  it('unblock removes only that pair, and unblocking an absent pair is not an error', async () => {
    const me = await account()
    const [x, y] = [randomUUID(), randomUUID()]
    await blocks.block(me, x)
    await blocks.block(me, y)
    await blocks.unblock(me, x)
    await blocks.unblock(me, x)
    await blocks.unblock(me, randomUUID())
    expect(await blocks.list(me)).toEqual([y])
  })

  it('list is scoped to the blocker and ordered oldest block first', async () => {
    const me = await account()
    const other = await account()
    const ordered = [randomUUID(), randomUUID(), randomUUID()]
    for (const [i, aci] of ordered.entries()) {
      await pool.query(
        `INSERT INTO blocks (blocker_aci, blocked_aci, created_at) VALUES ($1, $2, now() - make_interval(secs => $3))`,
        [me, aci, 10 - i],
      )
    }
    await blocks.block(other, randomUUID())
    expect(await blocks.list(me)).toEqual(ordered)
    expect(await blocks.list(other)).toHaveLength(1)
    expect(await blocks.list(randomUUID())).toEqual([])
  })

  it(`refuses a new pair at ${MAX_BLOCKS} blocks, but an existing pair is still blocked`, async () => {
    const me = await account()
    await pool.query(
      'INSERT INTO blocks (blocker_aci, blocked_aci) SELECT $1, gen_random_uuid() FROM generate_series(1, $2)',
      [me, MAX_BLOCKS],
    )
    const { rows: one } = await pool.query<{ blocked_aci: string }>('SELECT blocked_aci FROM blocks WHERE blocker_aci = $1 LIMIT 1', [me])
    const existing = one[0]?.blocked_aci ?? ''
    expect(await blocks.block(me, randomUUID())).toEqual({ kind: 'limit-reached' })
    expect(await blocks.block(me, existing)).toEqual({ kind: 'blocked' })
    expect(await rows(me)).toBe(MAX_BLOCKS)
    expect(await blocks.list(me)).toHaveLength(MAX_BLOCKS)
    // Unblocking one frees a slot.
    await blocks.unblock(me, existing)
    expect(await blocks.block(me, randomUUID())).toEqual({ kind: 'blocked' })
  })

  it('the blocks_not_self CHECK refuses a self-block even if a caller skips the route check', async () => {
    const me = await account()
    await expect(blocks.block(me, me)).rejects.toThrow(/blocks_not_self/)
  })
})
