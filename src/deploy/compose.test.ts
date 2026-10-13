import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { KNOWN_MSGR_KEYS, OBJECT_STORE_KEYS, loadConfig } from '../config.js'
import { TEST_ENV } from '../testing/fixtures.js'
import { parseYaml, readRepoFile, repoPath, yamlAt, yamlListValues } from '../testing/deploy-artifacts.js'
import type { YamlNode } from '../testing/deploy-artifacts.js'

// MSGR-1.9: deploy/compose.yml, parsed (no docker needed). The live behaviour
// these shapes produce is the manual steps in docs/manual-tests.md.
const compose = parseYaml(readRepoFile('deploy/compose.yml'))

function service(name: string): YamlNode {
  const node = yamlAt(compose, 'services', name)
  if (node === undefined) throw new Error(`deploy/compose.yml has no services.${name}`)
  return node
}

// ${VAR}, ${VAR:-} or ${VAR:?message}: an interpolation, never a literal.
const INTERPOLATION = /^\$\{[A-Za-z_][A-Za-z0-9_]*(:-|:\?[^}]*)?\}$/

// Every way a compose file can hand a service a literal value through its
// environment (MSGR-1.9, widened by MSGR-11.3). List-form environment is
// refused at ANY indent rather than parsed: written deeper than the key, each
// `-` item's value is '' and fails INTERPOLATION; written at the key's own
// indent (legal YAML), parseYaml closes `environment` and the `-` items land
// directly under the service, which is a mapping and never has a bare `-`
// child, so that shape is reported here instead of passing as an empty map.
function environmentProblems(nodes: readonly YamlNode[]): string[] {
  const problems: string[] = []
  for (const svc of yamlAt(nodes, 'services')?.children ?? []) {
    if (yamlAt(svc.children, 'env_file') !== undefined) problems.push(`${svc.key} uses env_file`)
    for (const stray of svc.children.filter((child) => child.key === '-')) {
      problems.push(`${svc.key} has a list item at line ${stray.line} outside any key (a same-indent list-form environment?)`)
    }
    const environment = yamlAt(svc.children, 'environment')
    if (environment === undefined) continue
    if (environment.children.length === 0) problems.push(`${svc.key}.environment is empty or not a block map`)
    for (const entry of environment.children) {
      if (!INTERPOLATION.test(entry.value)) problems.push(`${svc.key}.environment.${entry.key} (line ${entry.line}) is not a \${VAR} interpolation`)
    }
  }
  return problems
}

describe('deploy/compose.yml', () => {
  it('runs postgres:16 on a named volume with a pg_isready healthcheck (MSGR-1.9 AC3)', () => {
    const postgres = service('postgres')
    expect(yamlAt(postgres.children, 'image')?.value).toBe('postgres:16')
    const volumes = yamlListValues(yamlAt(postgres.children, 'volumes'))
    expect(volumes).toContain('pgdata:/var/lib/postgresql/data')
    expect(yamlAt(compose, 'volumes', 'pgdata')).toBeDefined()
    expect(yamlAt(postgres.children, 'healthcheck', 'test')?.value).toContain('pg_isready')
  })

  it('creates a least-privilege app role on first boot and keeps every Postgres credential away from the server (MSGR-11.3)', () => {
    const postgres = service('postgres')
    expect(yamlListValues(yamlAt(postgres.children, 'volumes'))).toContain('./initdb:/docker-entrypoint-initdb.d:ro')
    expect(yamlAt(postgres.children, 'environment', 'APP_DB_USER')?.value).toMatch(/^\$\{APP_DB_USER:\?/)
    expect(yamlAt(postgres.children, 'environment', 'APP_DB_PASSWORD')?.value).toMatch(/^\$\{APP_DB_PASSWORD:\?/)
    const serverKeys = (yamlAt(service('server').children, 'environment')?.children ?? []).map((entry) => entry.key)
    expect(serverKeys.filter((key) => key.startsWith('APP_DB_') || key.startsWith('POSTGRES_'))).toEqual([])
  })

  it('starts the server only once postgres is healthy (MSGR-1.9 AC3)', () => {
    expect(yamlAt(service('server').children, 'depends_on', 'postgres', 'condition')?.value).toBe('service_healthy')
  })

  it('publishes no host port for the server: 8080 is reachable only inside the compose network (MSGR-1.9 AC2)', () => {
    const server = service('server')
    expect(yamlAt(server.children, 'ports')).toBeUndefined()
    expect(yamlListValues(yamlAt(server.children, 'expose'))).toEqual(['8080'])
    expect(yamlAt(server.children, 'network_mode')).toBeUndefined()
  })

  it('runs the server on a read-only root filesystem built from the repo Dockerfile', () => {
    const server = service('server')
    expect(yamlAt(server.children, 'read_only')?.value).toBe('true')
    expect(yamlAt(server.children, 'build', 'context')?.value).toBe('..')
    expect(yamlAt(server.children, 'build', 'dockerfile')?.value).toBe('Dockerfile')
  })

  // MSGR-8.1-SERVER added coturn as the one other published service: TURN has
  // to be reachable directly (UDP relay ports cannot go through an HTTP proxy).
  // Its exact ports are pinned against deploy/README.md by coturn.test.ts.
  it('publishes only the caddy edge, on 80 and 443, and the coturn relay, and hands caddy MSGR_DOMAIN (MSGR-1.9 AC1, MSGR-8.1)', () => {
    const caddy = service('caddy')
    expect(yamlAt(caddy.children, 'image')?.value).toMatch(/^caddy:2/)
    const ports = yamlListValues(yamlAt(caddy.children, 'ports'))
    expect(ports).toContain('80:80')
    expect(ports).toContain('443:443')
    expect(yamlAt(caddy.children, 'environment', 'MSGR_DOMAIN')?.value).toMatch(/^\$\{MSGR_DOMAIN[:}]/)
    expect(yamlListValues(yamlAt(caddy.children, 'volumes'))).toContain('./Caddyfile:/etc/caddy/Caddyfile:ro')
    const published = (yamlAt(compose, 'services')?.children ?? []).filter((s) => yamlAt(s.children, 'ports') !== undefined)
    expect(published.map((s) => s.key)).toEqual(['caddy', 'coturn'])
  })

  it('carries no literal secret: every environment value is a ${VAR} interpolation, and no env_file', () => {
    expect((yamlAt(compose, 'services')?.children ?? []).length).toBeGreaterThan(0)
    expect(environmentProblems(compose)).toEqual([])
  })

  it('refuses a list-form environment written at the key\'s own indent instead of reading it as empty (MSGR-11.3)', () => {
    const problems = environmentProblems(parseYaml('services:\n  s:\n    environment:\n    - POSTGRES_PASSWORD=literal\n'))
    expect(problems).not.toEqual([])
    expect(problems.join('\n')).toContain('line 4')
  })

  it('still refuses a deeper-indented list-form environment and env_file (MSGR-11.3)', () => {
    expect(environmentProblems(parseYaml('services:\n  s:\n    environment:\n      - A=${A}\n'))).not.toEqual([])
    expect(environmentProblems(parseYaml('services:\n  s:\n    env_file: .env\n'))).not.toEqual([])
    expect(environmentProblems(parseYaml('services:\n  s:\n    environment:\n      A: ${A}\n'))).toEqual([])
  })

  it('treats only an empty :- default as an interpolation, never ${VAR:-literal}', () => {
    for (const ok of ['${A}', '${A:-}', '${A:?set A in deploy/.env}']) expect(ok).toMatch(INTERPOLATION)
    for (const bad of ['${A:-literal}', '${DATABASE_URL:-postgres://u:pw@db/x}', 'literal']) expect(bad).not.toMatch(INTERPOLATION)
  })

  it('passes the server only keys src/config.ts knows, so a deploy never fails boot on an unknown MSGR_* key', () => {
    const keys = (yamlAt(service('server').children, 'environment')?.children ?? []).map((entry) => entry.key)
    expect(keys).toContain('DATABASE_URL')
    expect(keys).toContain('NUMBER_HASH_PEPPER')
    for (const key of keys.filter((k) => k.startsWith('MSGR_'))) expect(KNOWN_MSGR_KEYS).toContain(key)
    expect(keys).not.toContain('MSGR_DOMAIN')
  })

  it('passes the server every key src/config.ts requires, so the stack boots: a valid env cut down to the keys this map carries still loads', () => {
    const keys = new Set((yamlAt(service('server').children, 'environment')?.children ?? []).map((entry) => entry.key))
    const passed = Object.fromEntries(Object.entries(TEST_ENV).filter(([key]) => keys.has(key)))
    expect(() => loadConfig(passed)).not.toThrow()
    // And every optional tuning key is passed too, or setting it in deploy/.env silently does nothing.
    for (const key of Object.keys(TEST_ENV)) expect(keys, `server.environment lacks ${key}`).toContain(key)
  })

  it('passes object-store settings so attachments, avatars and backups can reach storage', () => {
    const keys = (yamlAt(service('server').children, 'environment')?.children ?? []).map((entry) => entry.key)
    for (const key of OBJECT_STORE_KEYS) expect(keys, `server.environment lacks ${key}`).toContain(key)
  })

  it('lists every interpolated key in deploy/.env.example, each with a one-line meaning', () => {
    const example = readRepoFile('deploy/.env.example').split('\n')
    const uncommented = readRepoFile('deploy/compose.yml').split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
    const referenced = new Set([...uncommented.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1] ?? ''))
    for (const key of referenced) {
      const at = example.findIndex((line) => line.startsWith(`${key}=`))
      expect(at, `${key} missing from deploy/.env.example`).toBeGreaterThan(0)
      expect(example[at]).toBe(`${key}=`)
      expect(example[at - 1] ?? '', `${key} has no meaning comment`).toMatch(/^# \S/)
    }
  })
})

describe('scripts/ci/compose-no-literal-secrets.sh (the CI secret grep)', () => {
  const script = repoPath('scripts/ci/compose-no-literal-secrets.sh')

  function run(file: string): { status: number, stderr: string } {
    try {
      execFileSync('bash', [script, file], { stdio: ['ignore', 'pipe', 'pipe'] })
      return { status: 0, stderr: '' }
    } catch (err) {
      const e = err as { status: number, stderr: Buffer }
      return { status: e.status, stderr: String(e.stderr) }
    }
  }

  function withCompose(text: string, fn: (file: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'msgr-compose-'))
    try {
      const file = join(dir, 'compose.yml')
      writeFileSync(file, text)
      fn(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('passes the committed deploy/compose.yml', () => {
    expect(run(repoPath('deploy/compose.yml')).status).toBe(0)
  })

  it('fails, naming the line, when an environment value is a literal', () => {
    withCompose('services:\n  s:\n    environment:\n      OK: ${OK}\n      DATABASE_URL: postgres://u:pw@db/x\n', (file) => {
      const result = run(file)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(':5:')
    })
  })

  it('fails when a secret hides in a :- interpolation default', () => {
    withCompose('services:\n  s:\n    environment:\n      OK: ${OK:-}\n      NUMBER_HASH_PEPPER: ${NUMBER_HASH_PEPPER:-literal}\n', (file) => {
      const result = run(file)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(':5:')
    })
  })

  it('still accepts ${VAR}, ${VAR:-} and ${VAR:?message}', () => {
    withCompose('services:\n  s:\n    environment:\n      A: ${A}\n      B: ${B:-}\n      C: ${C:?set C in deploy/.env}\n', (file) => {
      expect(run(file).status).toBe(0)
    })
  })

  // MSGR-11.3: YAML allows a block sequence at its parent key's own indent, so
  // `environment:` followed by `- KEY=...` at the same column is still its value.
  it('fails on a literal in a list-form environment written at the key\'s own indent', () => {
    withCompose('services:\n  s:\n    environment:\n    - POSTGRES_PASSWORD=literal\n', (file) => {
      const result = run(file)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(':4:')
    })
  })

  it('accepts a same-indent list-form environment of interpolations', () => {
    withCompose('services:\n  s:\n    environment:\n    - A=${A}\n    - B=${B:?set B}\n', (file) => {
      expect(run(file).status).toBe(0)
    })
  })

  it('ends the environment block at the next sibling key, so a later same-indent list is not swept in', () => {
    withCompose('services:\n  s:\n    environment:\n    - A=${A}\n    volumes:\n    - pgdata:/data\n', (file) => {
      expect(run(file).status).toBe(0)
    })
  })

  it('fails on env_file:', () => {
    withCompose('services:\n  s:\n    env_file: .env\n', (file) => {
      expect(run(file).status).toBe(1)
    })
  })
})
