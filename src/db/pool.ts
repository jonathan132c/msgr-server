import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import type { Config } from '../config.js'

/**
 * The process-wide Postgres pool, built from the secret DATABASE_URL. The URL
 * is handed straight to pg and never logged; callers own pool.end().
 */
export function createPool(config: Pick<Config, 'databaseUrl'>): Pool {
  return new pg.Pool({ connectionString: config.databaseUrl })
}

/**
 * Run fn inside BEGIN/COMMIT on a client that is already checked out. Any
 * throw rolls the transaction back and is rethrown unchanged, so a caller
 * never mistakes a half-applied unit of work for a committed one.
 */
export async function inTransaction<T>(client: PoolClient, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try {
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    // A failed ROLLBACK (e.g. a dropped connection) must not mask the original cause.
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  }
}

/**
 * Check a client out of the pool, run fn in one transaction, and always
 * release the client — committed on success, rolled back and rethrown on error.
 */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    return await inTransaction(client, fn)
  } finally {
    client.release()
  }
}
