import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { ATTACHMENT_EXPIRY_DAYS, AttachmentStore, attachmentObjectKey } from './attachment-store.js'

const DB_SUITE = 'attachment store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe('attachmentObjectKey', () => {
  it('derives the object key from the id under the attachments/ prefix', () => {
    expect(attachmentObjectKey('3d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f')).toBe('attachments/3d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_attachment_store'
  let pool: Pool
  let store: AttachmentStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new AttachmentStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE attachments, accounts CASCADE')
  })

  async function account(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    return aci
  }

  async function age(id: string, days: number): Promise<void> {
    await pool.query('UPDATE attachments SET created_at = now() - make_interval(days => $2) WHERE id = $1', [id, days])
  }

  it('issue records exactly (id, size, created_at, uploader_aci)', async () => {
    const aci = await account()
    const id = randomUUID()
    expect(await store.issue(aci, id, 1234)).toEqual({ kind: 'issued' })
    const { rows } = await pool.query<{ id: string, size: number, uploader_aci: string, fresh: boolean }>(
      "SELECT id, size, uploader_aci, created_at > now() - interval '1 minute' AS fresh FROM attachments",
    )
    expect(rows).toEqual([{ id, size: 1234, uploader_aci: aci, fresh: true }])
  })

  it('issue for an account that does not exist is not-found and writes nothing', async () => {
    expect(await store.issue(randomUUID(), randomUUID(), 1)).toEqual({ kind: 'not-found' })
    const { rows } = await pool.query('SELECT 1 FROM attachments')
    expect(rows).toEqual([])
  })

  it('the table refuses a size of 0 or above 100 MiB', async () => {
    const aci = await account()
    await expect(store.issue(aci, randomUUID(), 0)).rejects.toThrow(/attachments_size_check/)
    await expect(store.issue(aci, randomUUID(), 104_857_601)).rejects.toThrow(/attachments_size_check/)
    expect(await store.issue(aci, randomUUID(), 104_857_600)).toEqual({ kind: 'issued' })
  })

  it('exists is true for a 44-day-old attachment and false at 46 days, before any sweep', async () => {
    const aci = await account()
    const young = randomUUID()
    const old = randomUUID()
    await store.issue(aci, young, 1)
    await store.issue(aci, old, 1)
    await age(young, ATTACHMENT_EXPIRY_DAYS - 1)
    await age(old, ATTACHMENT_EXPIRY_DAYS + 1)
    expect(await store.exists(young)).toBe(true)
    expect(await store.exists(old)).toBe(false)
    expect(await store.exists(randomUUID())).toBe(false)
  })

  it('expiredIds lists only rows at or past 45 days, oldest first and bounded; remove deletes exactly those', async () => {
    const aci = await account()
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
    for (const id of ids) await store.issue(aci, id, 1)
    await age(ids[0] ?? '', 60)
    await age(ids[1] ?? '', 50)
    await age(ids[2] ?? '', 46)
    await age(ids[3] ?? '', 44)
    expect(await store.expiredIds(10)).toEqual([ids[0], ids[1], ids[2]])
    expect(await store.expiredIds(2)).toEqual([ids[0], ids[1]])
    expect(await store.remove([ids[0] ?? '', ids[1] ?? ''])).toBe(2)
    expect(await store.remove([])).toBe(0)
    expect(await store.expiredIds(10)).toEqual([ids[2]])
    expect(await store.exists(ids[3] ?? '')).toBe(true)
  })
})
