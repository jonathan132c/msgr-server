import { loadConfigOrReport } from '../config.js'
import { MigrationError, runMigrations } from './migrate.js'
import { createPool } from './pool.js'

// Fail closed before touching the database: a bad config names its key on
// stderr. exitCode rather than process.exit() so stderr is flushed, not cut.
const config = loadConfigOrReport(process.env, (line) => process.stderr.write(line))

if (config === undefined) {
  process.exitCode = 1
} else {
  const pool = createPool(config)
  try {
    const result = await runMigrations(pool)
    for (const file of result.applied) process.stdout.write(`applied ${file}\n`)
    process.stdout.write(`migrate: ${result.applied.length} applied, ${result.skipped} already applied\n`)
  } catch (err) {
    // A MigrationError names the file; anything else is printed by message only
    // so a driver error can never dump the connection string.
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`migrate: ${err instanceof MigrationError ? '' : 'error: '}${message}\n`)
    process.exitCode = 1
  } finally {
    await pool.end()
  }
}
