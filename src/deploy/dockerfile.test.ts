import { describe, expect, it } from 'vitest'
import { dockerStages, readRepoFile } from '../testing/deploy-artifacts.js'
import type { DockerInstruction } from '../testing/deploy-artifacts.js'

// MSGR-1.9: the repo-root Dockerfile, parsed. The CI workflow also builds it.
const stages = dockerStages(readRepoFile('Dockerfile'))
const build = stages[0] ?? []
const runtime = stages[stages.length - 1] ?? []

function args(stage: readonly DockerInstruction[], instruction: string): string[] {
  return stage.filter((i) => i.instruction === instruction).map((i) => i.args)
}

describe('Dockerfile', () => {
  it('builds with node:22 and runs on distroless nodejs22-debian12', () => {
    expect(stages.length).toBeGreaterThanOrEqual(2)
    expect(args(build, 'FROM')[0]).toMatch(/^node:22(\b|-)/)
    expect(args(runtime, 'FROM')[0]).toMatch(/^gcr\.io\/distroless\/nodejs22-debian12(:|$)/)
  })

  it('sets a non-root USER in the final stage (MSGR-1.9 AC2)', () => {
    const users = args(runtime, 'USER')
    expect(users.length).toBeGreaterThan(0)
    const last = users[users.length - 1] ?? ''
    expect(last).not.toMatch(/^(root|0)(:|$)/)
    expect(last).toBe('nonroot')
  })

  it('enables source maps and starts via the migrating entry script', () => {
    expect(args(runtime, 'ENV').join(' ')).toMatch(/NODE_OPTIONS=--enable-source-maps\b/)
    expect(args(runtime, 'CMD')).toEqual(['["dist/server/entry.js"]'])
    expect(args(runtime, 'ENTRYPOINT')).toEqual([])
  })

  it('ships dist/ with migrations/ beside it (defaultMigrationsDir resolves dist/db/../../migrations)', () => {
    const copies = args(runtime, 'COPY')
    expect(copies).toContain('--from=build /app/dist ./dist')
    expect(copies).toContain('migrations ./migrations')
    expect(args(runtime, 'WORKDIR')).toEqual(['/app'])
  })

  it('installs dependencies without running their install scripts', () => {
    for (const run of args(build, 'RUN').filter((r) => /\bnpm (ci|install|prune)\b/.test(r))) {
      expect(run).toContain('--ignore-scripts')
    }
  })
})
