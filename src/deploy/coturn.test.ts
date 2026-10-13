import { describe, expect, it } from 'vitest'
import { parseYaml, readRepoFile, yamlAt, yamlListValues } from '../testing/deploy-artifacts.js'
import type { YamlNode } from '../testing/deploy-artifacts.js'

// MSGR-8.1-SERVER AC3: deploy/compose.yml, deploy/turnserver.conf and
// deploy/README.md, read together. The coturn service must publish exactly the
// ports the README documents, and the shared TURN secret may appear in none of
// the three except as an environment reference. Each checker is a pure
// function of the file texts, so the negative cases below feed it broken
// copies and prove it goes red.

const COMPOSE = readRepoFile('deploy/compose.yml')
const CONF = readRepoFile('deploy/turnserver.conf')
const README = readRepoFile('deploy/README.md')

/** The README section that lists coturn's published ports. */
const TURN_PORTS_HEADING = '## TURN (coturn) ports'

const PORT = '[0-9]{1,5}(?:-[0-9]{1,5})?'
const COMPOSE_PORT = new RegExp(`^(${PORT}):(${PORT})(?:/(tcp|udp))?$`)
const README_PORT = new RegExp(`\`(${PORT}/(?:tcp|udp))\``, 'g')

/** coturn's published ports as `container/proto` (tcp when unstated), or problems when one is not host == container. */
function composePorts(composeText: string): { ports: string[], problems: string[] } {
  const coturn = yamlAt(parseYaml(composeText), 'services', 'coturn')
  const ports: string[] = []
  const problems: string[] = []
  for (const entry of yamlListValues(yamlAt(coturn?.children ?? [], 'ports'))) {
    const match = COMPOSE_PORT.exec(entry)
    if (match === null) {
      problems.push(`unparsed coturn port ${entry}`)
      continue
    }
    if (match[1] !== match[2]) problems.push(`coturn port ${entry} publishes a different host port than the container's`)
    ports.push(`${match[2] ?? ''}/${match[3] ?? 'tcp'}`)
  }
  return { ports, problems }
}

/** The backticked `port/proto` list items of the README's TURN ports section. */
function readmePorts(readmeText: string): string[] {
  const at = readmeText.indexOf(`\n${TURN_PORTS_HEADING}\n`)
  if (at < 0) return []
  const section = readmeText.slice(at + 1).split(/\n## /)[0] ?? ''
  return section
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .flatMap((line) => [...line.matchAll(README_PORT)].map((m) => m[1] ?? ''))
}

/** Problems with coturn's published ports versus the README list; empty when they match exactly. */
function portProblems(composeText: string, readmeText: string): string[] {
  const { ports, problems } = composePorts(composeText)
  const documented = readmePorts(readmeText)
  // Both sides must be non-empty, or two missing lists would "match".
  if (ports.length === 0) problems.push('deploy/compose.yml: services.coturn publishes no ports')
  if (documented.length === 0) problems.push(`deploy/README.md: no port list under "${TURN_PORTS_HEADING}"`)
  for (const port of ports.filter((p) => !documented.includes(p))) problems.push(`published but undocumented: ${port}`)
  for (const port of documented.filter((p) => !ports.includes(p))) problems.push(`documented but not published: ${port}`)
  if (new Set(ports).size !== ports.length) problems.push('deploy/compose.yml: coturn publishes a port twice')
  return problems
}

// ${TURN_SECRET}, ${TURN_SECRET:-} or ${TURN_SECRET:?message}: the compose interpolation of the env key.
const SECRET_INTERPOLATION = /^\$\{TURN_SECRET(:-|:\?[^}]*)?\}$/
// Every form of the secret that is a reference to the environment, not a value.
const SECRET_REFERENCES = /\$\$\{TURN_SECRET\}|\$\$TURN_SECRET\b|\$\{TURN_SECRET(?::-|:\?[^}]*)?\}|\$TURN_SECRET\b/g

// Text after `static-auth-secret=` or `TURN_SECRET=` / `TURN_SECRET:` must be an env reference (or nothing).
function assignmentProblems(file: string, text: string): string[] {
  const problems: string[] = []
  for (const match of text.matchAll(/(static-auth-secret|TURN_SECRET)[ \t]*[=:][ \t]*([^\s`]*)/g)) {
    const value = (match[2] ?? '').replace(/^['"]|['"]$/g, '')
    if (value !== '' && !value.startsWith('$')) problems.push(`${file}: ${match[1] ?? ''} is given a literal value`)
  }
  return problems
}

function services(composeText: string): YamlNode[] {
  return yamlAt(parseYaml(composeText), 'services')?.children ?? []
}

/** Problems with how the shared TURN secret appears in the three files; empty when only env references do. */
function secretProblems(composeText: string, confText: string, readmeText: string): string[] {
  const problems: string[] = []

  // compose: coturn and the server each take it as a ${TURN_SECRET} interpolation...
  for (const name of ['coturn', 'server']) {
    const svc = services(composeText).find((s) => s.key === name)
    const value = yamlAt(svc?.children ?? [], 'environment', 'TURN_SECRET')?.value
    if (value === undefined || !SECRET_INTERPOLATION.test(value)) {
      problems.push(`deploy/compose.yml: services.${name}.environment.TURN_SECRET is not \${TURN_SECRET}`)
    }
  }
  // ...and every other mention is a reference too ($$TURN_SECRET in coturn's entrypoint).
  for (const [i, line] of composeText.split('\n').entries()) {
    if (line.trim().startsWith('#')) continue
    const rest = line.replace(SECRET_REFERENCES, '').replace(/^\s*TURN_SECRET:\s*$/, '')
    if (/TURN_SECRET/.test(rest)) problems.push(`deploy/compose.yml:${i + 1}: TURN_SECRET appears outside an env reference`)
  }
  problems.push(...assignmentProblems('deploy/compose.yml', composeText.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')))

  // turnserver.conf: use-auth-secret, and no static-auth-secret line at all (it is appended at start from the env).
  const confLines = confText.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
  if (!confLines.includes('use-auth-secret')) problems.push('deploy/turnserver.conf: use-auth-secret is not set')
  if (confLines.some((l) => /^static-auth-secret\s*=/.test(l))) problems.push('deploy/turnserver.conf: carries a static-auth-secret line')
  if (confLines.some((l) => /TURN_SECRET/.test(l))) problems.push('deploy/turnserver.conf: mentions TURN_SECRET outside a comment')

  // README: the key by name or ${TURN_SECRET}, never a value.
  problems.push(...assignmentProblems('deploy/README.md', readmeText))
  return problems
}

// MSGR-11.19-SERVER (the MSGR-8.1 review nits): coturn's container hardening,
// its allocation quotas and the retention of its logs. Pure checkers again, so
// the negative cases below can feed them broken copies.

/** The only capabilities coturn keeps: SETUID/SETGID for its drop to nobody, NET_BIND_SERVICE for the image's file-capability turnserver binary. */
const COTURN_CAPS = ['NET_BIND_SERVICE', 'SETGID', 'SETUID']

/** The README section stating what coturn logs and how long it is kept. */
const LOG_RETENTION_HEADING = '## coturn logs and retention'

/** Every key and value under a node, depth first, so a block-scalar entrypoint can be searched as text. */
function descendantText(node: YamlNode | undefined): string[] {
  if (node === undefined) return []
  return node.children.flatMap((child) => [child.key, child.value, ...descendantText(child)])
}

function coturnService(composeText: string): YamlNode[] {
  return services(composeText).find((s) => s.key === 'coturn')?.children ?? []
}

/** Problems with coturn's container hardening and log cap; empty when every option is in place. */
function hardeningProblems(composeText: string): string[] {
  const coturn = coturnService(composeText)
  const problems: string[] = []
  if (coturn.length === 0) return ['deploy/compose.yml: no services.coturn']
  if (!yamlListValues(yamlAt(coturn, 'cap_drop')).includes('ALL')) problems.push('coturn: cap_drop does not drop ALL')
  const added = yamlListValues(yamlAt(coturn, 'cap_add'))
  for (const cap of added.filter((c) => !COTURN_CAPS.includes(c))) problems.push(`coturn: cap_add grants ${cap}`)
  if (!yamlListValues(yamlAt(coturn, 'security_opt')).includes('no-new-privileges:true')) problems.push('coturn: security_opt lacks no-new-privileges:true')
  if (yamlAt(coturn, 'read_only')?.value !== 'true') problems.push('coturn: root filesystem is not read_only')
  if (!descendantText(yamlAt(coturn, 'entrypoint')).some((t) => /--proc-user=nobody(\s|$)/.test(t))) problems.push('coturn: entrypoint does not drop to --proc-user=nobody')
  if (yamlAt(coturn, 'logging', 'driver')?.value !== 'json-file') problems.push('coturn: logging.driver is not json-file')
  for (const option of ['max-size', 'max-file']) {
    if ((yamlAt(coturn, 'logging', 'options', option)?.value ?? '') === '') problems.push(`coturn: logging.options.${option} is not set`)
  }
  return problems
}

/** A line-anchored `key=value` of turnserver.conf, or undefined. */
function confValue(confText: string, key: string): string | undefined {
  return new RegExp(`^${key}=(.*)$`, 'm').exec(confText)?.[1]?.trim()
}

/** Problems with the allocation quotas: positive integers, user-quota < total-quota <= the relay port count. */
function quotaProblems(confText: string): string[] {
  const problems: string[] = []
  const int = (key: string): number | undefined => {
    const raw = confValue(confText, key)
    if (raw === undefined || !/^[0-9]+$/.test(raw) || Number(raw) <= 0) {
      problems.push(`deploy/turnserver.conf: ${key} is not a positive integer`)
      return undefined
    }
    return Number(raw)
  }
  const [minPort, maxPort, user, total] = [int('min-port'), int('max-port'), int('user-quota'), int('total-quota')]
  if (minPort === undefined || maxPort === undefined || user === undefined || total === undefined) return problems
  const relayPorts = maxPort - minPort + 1
  if (user >= total) problems.push(`deploy/turnserver.conf: user-quota ${user} is not below total-quota ${total}`)
  if (total > relayPorts) problems.push(`deploy/turnserver.conf: total-quota ${total} exceeds the ${relayPorts} relay ports`)
  return problems
}

/**
 * denied-peer-ip entries that would refuse every peer: coturn 4.6 matches a bare
 * IPv6 unspecified address (`::`) against all peers, so listing it turns the
 * relay off for public peers too (seen live: "A peer IP 8.8.8.8 denied in the range: ::").
 */
function deniesEveryPeer(confText: string): string[] {
  return [...confText.matchAll(/^denied-peer-ip=(.*)$/gm)]
    .map((m) => (m[1] ?? '').trim())
    .filter((range) => ['::', '0::0', '::/0', '0.0.0.0-255.255.255.255', '::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'].includes(range))
    .map((range) => `deploy/turnserver.conf: denied-peer-ip=${range} refuses every peer`)
}

/** Problems with the README's log-retention section versus coturn's compose log cap; empty when it quotes both values. */
function logRetentionProblems(composeText: string, readmeText: string): string[] {
  const options = yamlAt(coturnService(composeText), 'logging', 'options')
  const size = yamlAt(options?.children ?? [], 'max-size')?.value
  const files = yamlAt(options?.children ?? [], 'max-file')?.value
  const at = readmeText.indexOf(`\n${LOG_RETENTION_HEADING}\n`)
  if (at < 0) return [`deploy/README.md: no "${LOG_RETENTION_HEADING}" section`]
  const section = readmeText.slice(at + 1).split(/\n## /)[0] ?? ''
  const problems: string[] = []
  if (size === undefined || files === undefined) problems.push('deploy/compose.yml: coturn has no logging max-size/max-file')
  if (size !== undefined && !section.includes(`\`max-size: '${size}'\``)) problems.push(`deploy/README.md: retention section does not state max-size '${size}'`)
  if (files !== undefined && !section.includes(`\`max-file: '${files}'\``)) problems.push(`deploy/README.md: retention section does not state max-file '${files}'`)
  return problems
}

describe('the coturn deploy artifacts (MSGR-8.1-SERVER AC3)', () => {
  it('publishes exactly the ports deploy/README.md documents under "TURN (coturn) ports"', () => {
    expect(composePorts(COMPOSE).ports.sort()).toEqual(['3478/tcp', '3478/udp', '49160-49200/udp', '5349/tcp'])
    expect(readmePorts(README).sort()).toEqual(['3478/tcp', '3478/udp', '49160-49200/udp', '5349/tcp'])
    expect(portProblems(COMPOSE, README)).toEqual([])
  })

  it('matches the relay range to turnserver.conf\'s min-port/max-port and the listeners to its ports', () => {
    expect(CONF).toMatch(/^min-port=49160$/m)
    expect(CONF).toMatch(/^max-port=49200$/m)
    expect(CONF).toMatch(/^listening-port=3478$/m)
    expect(CONF).toMatch(/^tls-listening-port=5349$/m)
  })

  it('carries the shared secret in none of the three files except as an environment reference', () => {
    expect(COMPOSE).toContain('$$TURN_SECRET')
    expect(secretProblems(COMPOSE, CONF, README)).toEqual([])
  })

  it('mounts deploy/turnserver.conf read-only into a pinned coturn image', () => {
    const coturn = services(COMPOSE).find((s) => s.key === 'coturn')
    expect(yamlAt(coturn?.children ?? [], 'image')?.value).toMatch(/^coturn\/coturn:\d/)
    expect(yamlListValues(yamlAt(coturn?.children ?? [], 'volumes'))).toContain('./turnserver.conf:/etc/coturn/turnserver.conf:ro')
  })

  it('denies relaying to the private ranges, so a credential cannot reach postgres or the server on the compose network', () => {
    for (const range of [
      '10.0.0.0-10.255.255.255', '127.0.0.0-127.255.255.255', '172.16.0.0-172.31.255.255', '192.168.0.0-192.168.255.255',
      // MSGR-11.19-SERVER: CGNAT, IETF protocol assignments, the TEST-NETs, benchmarking, class E,
      // IPv4-mapped and NAT64 IPv6 (both reach IPv4 private space), and IPv6 documentation.
      '100.64.0.0-100.127.255.255', '192.0.0.0-192.0.0.255', '192.0.2.0-192.0.2.255', '198.18.0.0-198.19.255.255',
      '198.51.100.0-198.51.100.255', '203.0.113.0-203.0.113.255', '240.0.0.0-255.255.255.255',
      '::ffff:0.0.0.0-::ffff:255.255.255.255', '64:ff9b::-64:ff9b::ffff:ffff', '2001:db8::-2001:db8:ffff:ffff:ffff:ffff:ffff:ffff',
    ]) {
      expect(CONF).toContain(`denied-peer-ip=${range}`)
    }
  })

  it('allows only its own discovered relay address through the private-peer ban for hairpin calls', () => {
    expect(COMPOSE).toContain('relay_ip=$$(hostname -i)')
    expect(COMPOSE).toContain('echo "relay-ip=$$relay_ip"')
    expect(COMPOSE).toContain('echo "external-ip=$$TURN_EXTERNAL_IP/$$relay_ip"')
    expect(COMPOSE).toContain('echo "allowed-peer-ip=$$relay_ip"')
    expect(CONF).not.toMatch(/^allowed-peer-ip=/m)
  })

  it('denies no range that would refuse every peer, so public peers still relay (MSGR-11.19-SERVER)', () => {
    expect(deniesEveryPeer(CONF)).toEqual([])
  })

  it('runs coturn hardened: all capabilities dropped but its three, no-new-privileges, read-only root, capped logs (MSGR-11.19-SERVER)', () => {
    expect(hardeningProblems(COMPOSE)).toEqual([])
    expect(yamlListValues(yamlAt(coturnService(COMPOSE), 'cap_add')).sort()).toEqual(COTURN_CAPS)
  })

  it('caps allocations per user and in total within the relay port range (MSGR-11.19-SERVER)', () => {
    expect(quotaProblems(CONF)).toEqual([])
  })

  it('states coturn\'s log retention in deploy/README.md with the compose cap\'s own values (MSGR-11.19-SERVER)', () => {
    expect(logRetentionProblems(COMPOSE, README)).toEqual([])
  })
})

describe('the coturn checkers go red on broken artifacts (MSGR-8.1 AC3 negative cases)', () => {
  it('flags a README port list missing 5349/tcp', () => {
    const broken = README.replace(/^- `5349\/tcp`.*$/m, '')
    expect(portProblems(COMPOSE, broken)).toEqual(['published but undocumented: 5349/tcp'])
  })

  it('flags a published port the README does not list, and a host port that differs from the container port', () => {
    const extra = COMPOSE.replace(`      - '5349:5349'\n`, `      - '5349:5349'\n      - '8443:8443'\n`)
    expect(portProblems(extra, README)).toEqual(['published but undocumented: 8443/tcp'])
    const remapped = COMPOSE.replace(`'5349:5349'`, `'443:5349'`)
    expect(portProblems(remapped, README)[0]).toMatch(/different host port/)
  })

  it('flags a missing README section and a coturn service with no ports instead of passing vacuously', () => {
    expect(portProblems(COMPOSE, README.replace(TURN_PORTS_HEADING, '## Somewhere else'))).toContain(
      `deploy/README.md: no port list under "${TURN_PORTS_HEADING}"`,
    )
    expect(portProblems('services:\n  coturn:\n    image: coturn/coturn:4.6\n', README)).toContain('deploy/compose.yml: services.coturn publishes no ports')
  })

  it('flags a literal static-auth-secret in turnserver.conf', () => {
    expect(secretProblems(COMPOSE, `${CONF}\nstatic-auth-secret=abc123\n`, README)).toContain('deploy/turnserver.conf: carries a static-auth-secret line')
  })

  it('flags turnserver.conf without use-auth-secret', () => {
    expect(secretProblems(COMPOSE, CONF.replace(/^use-auth-secret$/m, ''), README)).toContain('deploy/turnserver.conf: use-auth-secret is not set')
  })

  it('flags a literal TURN_SECRET in a compose environment map', () => {
    const literal = COMPOSE.replace(/(coturn:[\s\S]*?TURN_SECRET: )\$\{TURN_SECRET:\?[^}]*\}/, '$1literal-secret-value')
    expect(literal).not.toBe(COMPOSE)
    const problems = secretProblems(literal, CONF, README)
    expect(problems).toContain('deploy/compose.yml: services.coturn.environment.TURN_SECRET is not ${TURN_SECRET}')
    expect(problems).toContain('deploy/compose.yml: TURN_SECRET is given a literal value')
  })

  it('flags a literal static-auth-secret baked into coturn\'s entrypoint', () => {
    const baked = COMPOSE.replace('static-auth-secret=$$TURN_SECRET', 'static-auth-secret=deadbeefcafe')
    expect(baked).not.toBe(COMPOSE)
    expect(secretProblems(baked, CONF, README)).toContain('deploy/compose.yml: static-auth-secret is given a literal value')
  })

  it('flags a README that shows a TURN_SECRET value, but not one that names the key', () => {
    expect(secretProblems(COMPOSE, CONF, `${README}\nTURN_SECRET=0123456789abcdef\n`)).toContain('deploy/README.md: TURN_SECRET is given a literal value')
    expect(secretProblems(COMPOSE, CONF, `${README}\nSet \`TURN_SECRET=\` in deploy/.env, read as \`\${TURN_SECRET}\`.\n`)).toEqual([])
  })
  it('flags coturn keeping all capabilities, gaining an extra one, or skipping the drop to nobody (MSGR-11.19-SERVER)', () => {
    const keepsAll = COMPOSE.replace(/(cap_drop:\n)\s*- ALL\n/, '$1')
    expect(keepsAll).not.toBe(COMPOSE)
    expect(hardeningProblems(keepsAll)).toContain('coturn: cap_drop does not drop ALL')
    const extra = COMPOSE.replace(/(cap_add:\n)/, '$1      - SYS_ADMIN\n')
    expect(extra).not.toBe(COMPOSE)
    expect(hardeningProblems(extra)).toEqual(['coturn: cap_add grants SYS_ADMIN'])
    const noDrop = COMPOSE.replace(' --proc-user=nobody', '')
    expect(noDrop).not.toBe(COMPOSE)
    expect(hardeningProblems(noDrop)).toEqual(['coturn: entrypoint does not drop to --proc-user=nobody'])
  })

  it('flags coturn without no-new-privileges, a read-only root or a log cap (MSGR-11.19-SERVER)', () => {
    const noNnp = COMPOSE.replace('- no-new-privileges:true', '- seccomp=unconfined')
    expect(noNnp).not.toBe(COMPOSE)
    expect(hardeningProblems(noNnp)).toEqual(['coturn: security_opt lacks no-new-privileges:true'])
    const writable = COMPOSE.replace(/(coturn:[\s\S]*?read_only: )true/, '$1false')
    expect(writable).not.toBe(COMPOSE)
    expect(hardeningProblems(writable)).toEqual(['coturn: root filesystem is not read_only'])
    const unlogged = COMPOSE.replace(/\n    logging:\n(      .*\n|        .*\n)*/, '\n')
    expect(unlogged).not.toBe(COMPOSE)
    expect(hardeningProblems(unlogged)).toEqual([
      'coturn: logging.driver is not json-file',
      'coturn: logging.options.max-size is not set',
      'coturn: logging.options.max-file is not set',
    ])
  })

  it('flags a denied-peer-ip of the IPv6 unspecified address, which coturn matches against every peer (MSGR-11.19-SERVER)', () => {
    expect(deniesEveryPeer(`${CONF}\ndenied-peer-ip=::\n`)).toEqual(['deploy/turnserver.conf: denied-peer-ip=:: refuses every peer'])
    expect(deniesEveryPeer('denied-peer-ip=::1\ndenied-peer-ip=::ffff:0.0.0.0-::ffff:255.255.255.255\n')).toEqual([])
  })

  it('flags a missing user-quota and a total-quota beyond the relay ports (MSGR-11.19-SERVER)', () => {
    const noUser = CONF.replace(/^user-quota=.*$/m, '')
    expect(noUser).not.toBe(CONF)
    expect(quotaProblems(noUser)).toEqual(['deploy/turnserver.conf: user-quota is not a positive integer'])
    const tooMany = CONF.replace(/^total-quota=.*$/m, 'total-quota=1000')
    expect(tooMany).not.toBe(CONF)
    expect(quotaProblems(tooMany)).toEqual(['deploy/turnserver.conf: total-quota 1000 exceeds the 41 relay ports'])
  })

  it('flags a README retention statement that no longer matches the compose log cap, or is missing (MSGR-11.19-SERVER)', () => {
    const moreFiles = COMPOSE.replace(/max-file: '([0-9]+)'/, 'max-file: \'9\'')
    expect(moreFiles).not.toBe(COMPOSE)
    expect(logRetentionProblems(moreFiles, README)).toEqual(['deploy/README.md: retention section does not state max-file \'9\''])
    expect(logRetentionProblems(COMPOSE, README.replace(LOG_RETENTION_HEADING, '## Logs'))).toEqual([
      `deploy/README.md: no "${LOG_RETENTION_HEADING}" section`,
    ])
  })
})
