import { loadConfigOrReport } from '../config.js'
import type { Config } from '../config.js'
import { MigrationError, runMigrations } from '../db/migrate.js'
import { createPool } from '../db/pool.js'

// Container entrypoint (MSGR-1.9): config check -> migrations -> server.
//
// This runs the `npm run migrate` step in-process rather than shelling out:
// the distroless runtime image has no shell and no npm, and `npm run migrate`
// rebuilds with tsc, a devDependency the image does not carry. It is the same
// logic as src/db/migrate-cli.ts against the compiled dist/.
//
// Fail closed at every step: a bad config names its key on stderr, a failed
// migration names its file, and either leaves a non-zero exit code WITHOUT the
// server ever being imported, so the container exits instead of serving an
// unmigrated schema. exitCode rather than process.exit() so stderr is flushed.

async function migrate(config: Config): Promise<boolean> {
  const pool = createPool(config)
  try {
    const result = await runMigrations(pool)
    for (const file of result.applied) process.stdout.write(`applied ${file}\n`)
    process.stdout.write(`migrate: ${result.applied.length} applied, ${result.skipped} already applied\n`)
    return true
  } catch (err) {
    // A MigrationError names the file; anything else is printed by message only
    // so a driver error can never dump the connection string.
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`migrate: ${err instanceof MigrationError ? '' : 'error: '}${message}\n`)
    return false
  } finally {
    await pool.end()
  }
}

const config = loadConfigOrReport(process.env, (line) => process.stderr.write(line))

if (config === undefined) {
  process.exitCode = 1
} else if (await migrate(config)) {
  // main.ts parses the same env again; it cannot disagree with the check above.
  await import('./main.js')
} else {
  process.exitCode = 1
}
