import { ATTACHMENT_SWEEP_INTERVAL_MS, startAttachmentSweep } from '../attachments/sweep.js'
import { BACKUP_SWEEP_INTERVAL_MS, startBackupSweep } from '../backups/sweep.js'
import { loadConfigOrReport } from '../config.js'
import { createPool } from '../db/pool.js'
import { ConnectionRegistry } from '../delivery/websocket.js'
import { IDLE_DEVICE_SWEEP_INTERVAL_MS, startIdleDeviceSweep } from '../devices/sweep.js'
import { MESSAGE_SWEEP_INTERVAL_MS, startMessageSweep } from '../messages/sweep.js'
import { MailboxNotifier } from '../messages/notifier.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { createObjectStore } from '../profiles/object-store.js'
import { SESSION_SWEEP_INTERVAL_MS, startSessionSweep } from '../registration/sweep.js'
import { buildApp } from './app.js'

// Fail closed: a bad config is reported on stderr (naming the key) and the
// process ends non-zero before any app is built or port is bound. exitCode
// rather than process.exit() so the stderr line is flushed, not truncated.
const config = loadConfigOrReport(process.env, (line) => process.stderr.write(line))

if (config === undefined) {
  process.exitCode = 1
} else {
  const pool = createPool(config)
  // Always wire registration and accounts in production; only unit tests build the healthz-only app.
  // One notifier for the process: delivery (MSGR-1.7) and push wake (MSGR-1.8) subscribe to this instance.
  // buildApp builds the push senders from config (APNS_*, FCM_SERVICE_ACCOUNT_JSON) itself.
  const mailbox = new MailboxNotifier()
  // Held here, like the mailbox: push wake (MSGR-1.8) asks it about live sockets and adds its counters to metrics.
  const connections = new ConnectionRegistry()
  const metrics = new MetricsRegistry()
  // One object store for the process: the avatar/attachment/backup routes mint URLs on it and the attachment (MSGR-5.1) and backup (MSGR-9.1) sweeps delete through it.
  const objects = createObjectStore(config)
  const app = buildApp(config, { registration: { pool }, accounts: { pool }, mailbox, connections, metrics, objectStore: objects })
  const sweep = startSessionSweep(pool, SESSION_SWEEP_INTERVAL_MS, app.log)
  const messageSweep = startMessageSweep(pool, MESSAGE_SWEEP_INTERVAL_MS, app.log)
  // The sweep closes each unlinked device's live socket, as DELETE /v1/devices/:id does.
  const deviceSweep = startIdleDeviceSweep(pool, IDLE_DEVICE_SWEEP_INTERVAL_MS, app.log, (aci, deviceId, code, reason) => {
    connections.closeDevice(aci, deviceId, code, reason)
  })
  const attachmentSweep = startAttachmentSweep(pool, objects, ATTACHMENT_SWEEP_INTERVAL_MS, app.log)
  const backupSweep = startBackupSweep(pool, objects, BACKUP_SWEEP_INTERVAL_MS, app.log)
  app.addHook('onClose', async () => {
    sweep.stop()
    messageSweep.stop()
    deviceSweep.stop()
    attachmentSweep.stop()
    backupSweep.stop()
    await pool.end()
  })
  await app.listen({ port: config.port, host: '0.0.0.0' })
}
