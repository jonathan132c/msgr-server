import { loadConfigOrReport } from '../config.js'
import { createPool } from '../db/pool.js'
import { MESSAGE_SWEEP_INTERVAL_MS, startMessageSweep } from '../messages/sweep.js'
import { MailboxNotifier } from '../messages/notifier.js'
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
  // One notifier for the process: delivery (MSGR-1.7) and push (MSGR-1.8) subscribe to this instance.
  const mailbox = new MailboxNotifier()
  const app = buildApp(config, { registration: { pool }, accounts: { pool }, mailbox })
  const sweep = startSessionSweep(pool, SESSION_SWEEP_INTERVAL_MS, app.log)
  const messageSweep = startMessageSweep(pool, MESSAGE_SWEEP_INTERVAL_MS, app.log)
  app.addHook('onClose', async () => {
    sweep.stop()
    messageSweep.stop()
    await pool.end()
  })
  await app.listen({ port: config.port, host: '0.0.0.0' })
}
