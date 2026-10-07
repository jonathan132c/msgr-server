import type { Pool } from 'pg'

/** The push providers a device may register a token for (PUT /v1/accounts/push `platform`). */
export const PUSH_PLATFORMS = ['apns', 'fcm'] as const

/** A push provider. */
export type PushPlatform = (typeof PUSH_PLATFORMS)[number]

/** One device's registered push token. */
export interface PushToken {
  readonly platform: PushPlatform
  /** The provider's device token. Opaque and never logged: it addresses a phone. */
  readonly token: string
}

/** The reads and deletes push wake needs; PushTokenStore is the Postgres one, tests may fake it. */
export interface PushTokenLookup {
  get(aci: string, deviceId: number): Promise<PushToken | undefined>
  delete(aci: string, deviceId: number, onlyToken?: string): Promise<boolean>
}

/** push_tokens (migration 0008): one token per device, replaced on change. */
export class PushTokenStore implements PushTokenLookup {
  constructor(private readonly pool: Pool) {}

  /**
   * Store the device's token, replacing any earlier one (a device has one
   * token: the provider rotates it, the client re-registers it).
   */
  async upsert(aci: string, deviceId: number, token: PushToken): Promise<void> {
    await this.pool.query(
      `INSERT INTO push_tokens (aci, device_id, platform, token) VALUES ($1, $2, $3, $4)
       ON CONFLICT (aci, device_id) DO UPDATE SET platform = EXCLUDED.platform, token = EXCLUDED.token, updated_at = now()`,
      [aci, deviceId, token.platform, token.token],
    )
  }

  /** The device's token, or undefined when it registered none. */
  async get(aci: string, deviceId: number): Promise<PushToken | undefined> {
    const { rows } = await this.pool.query<{ platform: PushPlatform, token: string }>(
      'SELECT platform, token FROM push_tokens WHERE aci = $1 AND device_id = $2',
      [aci, deviceId],
    )
    const row = rows[0]
    return row === undefined ? undefined : { platform: row.platform, token: row.token }
  }

  /**
   * Remove the device's token; true when a row went. With onlyToken, only
   * that token is removed: a provider's "unregistered" answer about an old
   * token must not delete the fresh one the client registered meanwhile.
   */
  async delete(aci: string, deviceId: number, onlyToken?: string): Promise<boolean> {
    const result = onlyToken === undefined
      ? await this.pool.query('DELETE FROM push_tokens WHERE aci = $1 AND device_id = $2', [aci, deviceId])
      : await this.pool.query('DELETE FROM push_tokens WHERE aci = $1 AND device_id = $2 AND token = $3', [
        aci,
        deviceId,
        onlyToken,
      ])
    return (result.rowCount ?? 0) > 0
  }
}
