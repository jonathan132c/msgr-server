import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { KNOWN_MSGR_KEYS, loadConfig } from '../config.js'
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

describe('deploy/compose.yml', () => {
  it('runs postgres:16 on a named volume with a pg_isready healthcheck (MSGR-1.9 AC3)', () => {
    const postgres = service('postgres')
    expect(yamlAt(postgres.children, 'image')?.value).toBe('postgres:16')
    const volumes = yamlListValues(yamlAt(postgres.children, 'volumes'))
    expect(volumes).toContain('pgdata:/var/lib/postgresql/data')
    expect(yamlAt(compose, 'volumes', 'pgdata')).toBeDefined()
    expect(yamlAt(postgres.children, 'healthcheck', 'test')?.value).toContain('pg_isready')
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

  it('exposes only the caddy edge, on 80 and 443, and hands it MSGR_DOMAIN (MSGR-1.9 AC1)', () => {
    const caddy = service('caddy')
    expect(yamlAt(caddy.children, 'image')?.value).toMatch(/^caddy:2/)
    const ports = yamlListValues(yamlAt(caddy.children, 'ports'))
    expect(ports).toContain('80:80')
    expect(ports).toContain('443:443')
    expect(yamlAt(caddy.children, 'environment', 'MSGR_DOMAIN')?.value).toMatch(/^\$\{MSGR_DOMAIN[:}]/)
    expect(yamlListValues(yamlAt(caddy.children, 'volumes'))).toContain('./Caddyfile:/etc/caddy/Caddyfile:ro')
    const published = (yamlAt(compose, 'services')?.children ?? []).filter((s) => yamlAt(s.children, 'ports') !== undefined)
    expect(published.map((s) => s.key)).toEqual(['caddy'])
  })

  it('carries no literal secret: every environment value is a ${VAR} interpolation, and no env_file', () => {
    const services = yamlAt(compose, 'services')?.children ?? []
    expect(services.length).toBeGreaterThan(0)
    for (const svc of services) {
      expect(yamlAt(svc.children, 'env_file'), `${svc.key} uses env_file`).toBeUndefined()
      for (const entry of yamlAt(svc.children, 'environment')?.children ?? []) {
        expect(entry.value, `${svc.key}.environment.${entry.key}`).toMatch(INTERPOLATION)
      }
    }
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

  it('fails on env_file:', () => {
    withCompose('services:\n  s:\n    env_file: .env\n', (file) => {
      expect(run(file).status).toBe(1)
    })
  })
})
