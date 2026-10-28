import type { Pool } from 'pg'

/**
 * The push providers a device may register a token for (PUT /v1/accounts/push
 * `platform`). 'apns-voip' (MSGR-8.1-SERVER) is an iOS PushKit token, stored
 * beside the device's regular token and used only to wake it for a call offer.
 */
export const PUSH_PLATFORMS = ['apns', 'fcm', 'apns-voip'] as const

/** A push provider. */
export type PushPlatform = (typeof PUSH_PLATFORMS)[number]

/** Which of a device's two token slots (MSGR-8.1): the regular apns/fcm one, or the PushKit one. */
export type PushChannel = 'regular' | 'voip'

/** The slot a platform's token lives in. */
export function channelOf(platform: PushPlatform): PushChannel {
  return platform === 'apns-voip' ? 'voip' : 'regular'
}

/** One device's registered push token. */
export interface PushToken {
  readonly platform: PushPlatform
  /** New clients can let iOS show a generic alert without running the app. Legacy clients omit this. */
  readonly alertNotifications?: boolean
  /** The provider's device token. Opaque and never logged: it addresses a phone. */
  readonly token: string
}

/** The reads and deletes push wake needs; PushTokenStore is the Postgres one, tests may fake it. */
export interface PushTokenLookup {
  get(aci: string, deviceId: number, channel?: PushChannel): Promise<PushToken | undefined>
  delete(aci: string, deviceId: number, onlyToken?: string): Promise<boolean>
}

/**
 * push_tokens (migrations 0008, 0016): per device, one regular token (apns or
 * fcm, replaced on change) and, since MSGR-8.1, at most one apns-voip token
 * beside it.
 */
export class PushTokenStore implements PushTokenLookup {
  constructor(private readonly pool: Pool) {}

  /**
   * Store the device's token in its slot, replacing any earlier one there (the
   * provider rotates it, the client re-registers it). A regular token replaces
   * the regular one whatever its provider and never touches the VoIP token; a
   * VoIP token replaces only the VoIP one.
   */
  async upsert(aci: string, deviceId: number, token: PushToken): Promise<void> {
    // The regular conflict target names push_tokens_one_regular (0016): Postgres
    // infers a partial unique index only when the WHERE predicate is spelled out.
    const conflict = channelOf(token.platform) === 'voip'
      ? 'ON CONFLICT (aci, device_id, platform) DO UPDATE SET token = EXCLUDED.token, alert_notifications = EXCLUDED.alert_notifications, updated_at = now()'
      : `ON CONFLICT (aci, device_id) WHERE platform <> 'apns-voip'
         DO UPDATE SET platform = EXCLUDED.platform, token = EXCLUDED.token,
           alert_notifications = EXCLUDED.alert_notifications, updated_at = now()`
    await this.pool.query(
      `INSERT INTO push_tokens (aci, device_id, platform, token, alert_notifications) VALUES ($1, $2, $3, $4, $5) ${conflict}`,
      [aci, deviceId, token.platform, token.token, token.platform === 'apns' && token.alertNotifications === true],
    )
  }

  /** The device's token in one slot (the regular one by default), or undefined when it registered none there. */
  async get(aci: string, deviceId: number, channel: PushChannel = 'regular'): Promise<PushToken | undefined> {
    const filter = channel === 'voip' ? `platform = 'apns-voip'` : `platform <> 'apns-voip'`
    const { rows } = await this.pool.query<{ platform: PushPlatform, token: string, alert_notifications: boolean }>(
      `SELECT platform, token, alert_notifications FROM push_tokens WHERE aci = $1 AND device_id = $2 AND ${filter}`,
      [aci, deviceId],
    )
    const row = rows[0]
    return row === undefined ? undefined : {
      platform: row.platform, token: row.token, ...(row.alert_notifications ? { alertNotifications: true } : {}),
    }
  }

  /**
   * Remove the device's tokens; true when a row went. With no onlyToken every
   * token of the device goes, regular and VoIP alike (DELETE /v1/accounts/push:
   * a device that opts out of push opts out of both). With onlyToken, only that
   * token is removed: a provider's "unregistered" answer about an old token
   * must not delete the fresh one the client registered meanwhile, nor the
   * device's other slot.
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
