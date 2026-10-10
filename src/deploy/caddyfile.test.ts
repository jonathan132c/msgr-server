import { describe, expect, it } from 'vitest'
import { GROUP_MESSAGES_BODY_LIMIT } from '../groups/routes.js'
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

  // The header block lives in the (security_headers) snippet so the error routes can
  // import it too: a response Caddy generates itself (its request_body 413, a 502)
  // is written by handle_errors, which does not inherit the site-level header.
  function securityHeaders(): CaddyDirective {
    const snippet = caddyfile.filter((d) => d.name === '(security_headers)')
    expect(snippet).toHaveLength(1)
    const header = find(snippet[0]?.block, 'header')
    expect(header).toHaveLength(1)
    expect(header[0]?.args).toEqual([])
    return header[0] as CaddyDirective
  }

  function importsHeaders(block: readonly CaddyDirective[] | undefined): boolean {
    return find(block, 'import').some((d) => d.args[0] === 'security_headers')
  }

  it('defines all four security headers once, in the (security_headers) snippet (MSGR-1.9 AC4)', () => {
    const set = new Map((securityHeaders().block ?? []).map((d) => [d.name, d.args.join(' ')]))
    expect(set.get('Strict-Transport-Security')).toMatch(/^max-age=(\d+)/)
    expect(Number(/max-age=(\d+)/.exec(set.get('Strict-Transport-Security') ?? '')?.[1])).toBeGreaterThanOrEqual(31536000)
    expect(set.get('X-Content-Type-Options')).toBe('nosniff')
    expect(set.get('Referrer-Policy')).toBe('no-referrer')
    expect(set.get('Content-Security-Policy')).toBe('default-src \'none\'')
  })

  it('applies them at site level and in handle_errors, so edge-generated 413/502 carry them too (MSGR-1.9 AC4)', () => {
    expect(importsHeaders(site().block), 'site-level import').toBe(true)
    expect(find(site().block, 'header'), 'no second, divergent header block').toEqual([])
    const errors = find(site().block, 'handle_errors')
    expect(errors).toHaveLength(1)
    expect(importsHeaders(errors[0]?.block), 'handle_errors import').toBe(true)
    expect(find(errors[0]?.block, 'respond').map((d) => d.args)).toEqual([['{err.status_code}']])
  })

  it('limits request bodies to 1 MiB (MSGR-1.9 AC4)', () => {
    const fallback = find(site().block, 'handle').filter((h) => h.args.length === 0)
    expect(fallback).toHaveLength(1)
    expect(maxSize(fallback[0] as CaddyDirective)).toBe(1 * MiB)
  })

  it('raises the limit only for the two batch paths, and only to just above each server bound (MSGR-1.6, MSGR-6.1)', () => {
    const scoped = find(site().block, 'handle').filter((h) => h.args.length > 0)
    expect(scoped.map((h) => h.args)).toEqual([['/v1/messages/*'], ['/v1/groups/*']])
    const bounds = [MESSAGES_BODY_LIMIT, GROUP_MESSAGES_BODY_LIMIT]
    scoped.forEach((handle, i) => {
      const bound = bounds[i] ?? 0
      const limit = maxSize(handle)
      expect(limit).toBeGreaterThanOrEqual(bound)
      expect(limit).toBeLessThan(bound + MiB)
    })
  })
})
