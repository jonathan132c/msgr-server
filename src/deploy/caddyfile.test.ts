import { describe, expect, it } from 'vitest'
import { MESSAGES_BODY_LIMIT } from '../messages/routes.js'
import { parseCaddyfile, readRepoFile } from '../testing/deploy-artifacts.js'
import type { CaddyDirective } from '../testing/deploy-artifacts.js'

// MSGR-1.9: deploy/Caddyfile, the edge service's config, parsed. Certificates
// and the redirect themselves are proven live (docs/manual-tests.md).
const caddyfile = parseCaddyfile(readRepoFile('deploy/Caddyfile'))
const MiB = 1024 * 1024

function find(block: readonly CaddyDirective[] | undefined, name: string): CaddyDirective[] {
  return (block ?? []).filter((d) => d.name === name)
}

function all(block: readonly CaddyDirective[] | undefined): CaddyDirective[] {
  return (block ?? []).flatMap((d) => [d, ...all(d.block)])
}

function site(): CaddyDirective {
  const sites = caddyfile.filter((d) => d.block !== undefined && d.name !== '' && !d.name.startsWith('('))
  expect(sites.map((d) => d.name)).toEqual(['{$MSGR_DOMAIN}'])
  return sites[0] as CaddyDirective
}

function bytes(size: string): number {
  const match = /^(\d+)(MiB|KiB)$/.exec(size)
  if (match === null) throw new Error(`unparseable max_size ${size}`)
  return Number(match[1]) * (match[2] === 'MiB' ? MiB : 1024)
}

function maxSize(handle: CaddyDirective): number {
  const limits = find(handle.block, 'request_body').flatMap((rb) => find(rb.block, 'max_size'))
  expect(limits).toHaveLength(1)
  return bytes(limits[0]?.args[0] ?? '')
}

describe('deploy/Caddyfile', () => {
  it('terminates TLS for {$MSGR_DOMAIN} with automatic certificates and the http->https redirect (MSGR-1.9 AC1)', () => {
    // A bare host address (no http:// prefix, no :80 port) is what turns on Caddy's
    // automatic HTTPS: a managed certificate plus the http:// redirect.
    const address = site().name
    expect(address).not.toMatch(/^http:\/\//)
    expect(address).not.toMatch(/:80$/)
    const everything = all(caddyfile)
    expect(everything.filter((d) => d.name === 'auto_https')).toEqual([])
    expect(everything.filter((d) => d.name === 'tls' && d.args.includes('internal'))).toEqual([])
  })

  it('proxies every request to the server service on 8080 (MSGR-1.9 AC1)', () => {
    const handles = find(site().block, 'handle')
    expect(handles.length).toBeGreaterThan(0)
    expect(find(site().block, 'reverse_proxy')).toEqual([])
    for (const handle of handles) {
      expect(find(handle.block, 'reverse_proxy').map((d) => d.args)).toEqual([['server:8080']])
    }
    expect(handles.some((h) => h.args.length === 0), 'a catch-all handle').toBe(true)
  })

  it('sets all four security headers at site level, so they are on every response (MSGR-1.9 AC4)', () => {
    const header = find(site().block, 'header')
    expect(header).toHaveLength(1)
    expect(header[0]?.args).toEqual([])
    const set = new Map((header[0]?.block ?? []).map((d) => [d.name, d.args.join(' ')]))
    expect(set.get('Strict-Transport-Security')).toMatch(/^max-age=(\d+)/)
    expect(Number(/max-age=(\d+)/.exec(set.get('Strict-Transport-Security') ?? '')?.[1])).toBeGreaterThanOrEqual(31536000)
    expect(set.get('X-Content-Type-Options')).toBe('nosniff')
    expect(set.get('Referrer-Policy')).toBe('no-referrer')
    expect(set.get('Content-Security-Policy')).toBe('default-src \'none\'')
  })

  it('limits request bodies to 1 MiB (MSGR-1.9 AC4)', () => {
    const fallback = find(site().block, 'handle').filter((h) => h.args.length === 0)
    expect(fallback).toHaveLength(1)
    expect(maxSize(fallback[0] as CaddyDirective)).toBe(1 * MiB)
  })

  it('raises the limit only for the message-batch path, and only to just above the server\'s own bound (MSGR-1.6)', () => {
    const scoped = find(site().block, 'handle').filter((h) => h.args.length > 0)
    expect(scoped.map((h) => h.args)).toEqual([['/v1/messages/*']])
    const limit = maxSize(scoped[0] as CaddyDirective)
    expect(limit).toBeGreaterThanOrEqual(MESSAGES_BODY_LIMIT)
    expect(limit).toBeLessThan(MESSAGES_BODY_LIMIT + MiB)
  })
})
