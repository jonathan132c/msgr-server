import type { BackupTier } from './backup-store.js'

/** A provider's answer to PUT /v1/backups/tier. */
export type Entitlement = { readonly kind: 'granted', readonly tier: BackupTier } | { readonly kind: 'denied' }

/**
 * Where a backup's tier entitlement comes from (ticket MSGR-9.1-SERVER: "Tier
 * entitlement comes from a PUT /backups/tier behind a subscriptions provider
 * interface"). A real provider checks `receipt` (a store purchase token) for
 * the requested tier; it never learns anything about the backup but its id.
 */
export interface SubscriptionProvider {
  entitlement(backupId: Buffer, requested: BackupTier, receipt: string | undefined): Promise<Entitlement>
}

/**
 * The P2 placeholder: grants whichever tier is asked for, receipt or not.
 * Billing (store receipts, renewal, downgrade on lapse) is a later spike; until
 * then the paid tier is a client-selected setting, bounded only by the 5 GiB
 * archive cap and the per-IP rate limit.
 */
export class StubSubscriptionProvider implements SubscriptionProvider {
  async entitlement(_backupId: Buffer, requested: BackupTier): Promise<Entitlement> {
    return { kind: 'granted', tier: requested }
  }
}
