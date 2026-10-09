import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Test-only readers for the deploy artifacts (MSGR-1.9): compose.yml, the
// Caddyfile, the Dockerfile and the CI workflow. Deliberately narrow,
// hand-written parsers (the src/db/schema.test.ts model) so the tests need no
// yaml dependency: they understand exactly the subset these files use, and a
// construct they do not understand fails an assertion rather than passing.

/** Absolute path of a file relative to the repo root (src/testing/ sits two levels below it). */
export function repoPath(relative: string): string {
  return fileURLToPath(new URL(`../../${relative}`, import.meta.url))
}

/** A repo file's text. */
export function readRepoFile(relative: string): string {
  return readFileSync(repoPath(relative), 'utf8')
}

// ---------------------------------------------------------------- YAML subset

/** One `key: value` (or `-` list item) line with the lines nested under it. */
export interface YamlNode {
  readonly key: string
  /** The inline scalar after the colon, unquoted; a block scalar's (| or >) joined text. */
  readonly value: string
  readonly children: YamlNode[]
  readonly line: number
}

// Strip a trailing ` # comment`, but never a # inside quotes.
function stripComment(line: string): string {
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote !== '') {
      if (ch === quote) quote = ''
    } else if (ch === '\'' || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function unquote(value: string): string {
  const v = value.trim()
  if (v.length >= 2 && ((v.startsWith('\'') && v.endsWith('\'')) || (v.startsWith('"') && v.endsWith('"')))) {
    return v.slice(1, -1)
  }
  return v
}

interface RawLine {
  readonly indent: number
  readonly text: string
  readonly line: number
}

/**
 * Parse the block-style YAML subset the deploy files use: nested mappings,
 * `- ` list items (a `- key: v` item becomes a `-` node whose first child is
 * `key: v`), inline scalars and flow sequences kept as raw text, and | / >
 * block scalars collected verbatim.
 */
export function parseYaml(text: string): YamlNode[] {
  const source = text.split('\n')
  const lines: RawLine[] = []
  for (let i = 0; i < source.length; i += 1) {
    const raw = source[i] ?? ''
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    let text = raw.trim()
    let at = indent
    // Split `- key: v` into a `-` line and a nested `key: v` line.
    while (text.startsWith('- ') || text === '-') {
      lines.push({ indent: at, text: '-', line: i + 1 })
      at += 2
      text = text.slice(1).trimStart()
      if (text === '') break
    }
    if (text === '') continue
    // A block scalar swallows every following line indented deeper than its key.
    const header = /^([^:]+):\s*([|>][-+]?)\s*$/.exec(stripComment(text))
    if (header !== null) {
      const body: string[] = []
      while (i + 1 < source.length) {
        const next = source[i + 1] ?? ''
        const nextIndent = next.length - next.trimStart().length
        if (next.trim() !== '' && nextIndent <= at) break
        body.push(next.trim())
        i += 1
      }
      lines.push({ indent: at, text: `${header[1] ?? ''}:\u0000${body.join('\n').trim()}`, line: i + 1 })
      continue
    }
    lines.push({ indent: at, text: stripComment(text), line: i + 1 })
  }

  const root: YamlNode[] = []
  const stack: { indent: number, children: YamlNode[] }[] = [{ indent: -1, children: root }]
  for (const { indent, text, line } of lines) {
    while ((stack[stack.length - 1]?.indent ?? -1) >= indent) stack.pop()
    const parent = stack[stack.length - 1] ?? { indent: -1, children: root }
    let node: YamlNode
    const block = text.indexOf(':\u0000')
    if (text === '-') {
      node = { key: '-', value: '', children: [], line }
    } else if (block >= 0) {
      node = { key: text.slice(0, block).trim(), value: text.slice(block + 2), children: [], line }
    } else {
      const colon = /^("[^"]*"|'[^']*'|[^:'"]+):(\s|$)/.exec(text)
      node = colon === null
        ? { key: '', value: unquote(text), children: [], line }
        : { key: unquote(colon[1] ?? ''), value: unquote(text.slice(colon[0].length)), children: [], line }
    }
    parent.children.push(node)
    stack.push({ indent, children: node.children })
  }
  return root
}

/** The node at a key path (e.g. ['services', 'server', 'ports']), or undefined. */
export function yamlAt(nodes: readonly YamlNode[], ...path: string[]): YamlNode | undefined {
  let current: YamlNode | undefined
  let level = nodes
  for (const key of path) {
    current = level.find((node) => node.key === key)
    if (current === undefined) return undefined
    level = current.children
  }
  return current
}

/** Every value of a list (`- item` children), each item's text being its inline scalar. */
export function yamlListValues(node: YamlNode | undefined): string[] {
  if (node === undefined) return []
  return node.children.flatMap((item) => item.children.length > 0 ? item.children.map((c) => c.key === '' ? c.value : `${c.key}: ${c.value}`) : [item.value])
}

// ----------------------------------------------------------------- Caddyfile

/** One Caddyfile directive: its tokens and, when it opens `{ ... }`, its nested block. */
export interface CaddyDirective {
  readonly name: string
  readonly args: readonly string[]
  readonly block: CaddyDirective[] | undefined
}

function caddyTokens(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quoted = false
  let wasQuoted = false
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted
      wasQuoted = true
    } else if (!quoted && /\s/.test(ch)) {
      if (current !== '' || wasQuoted) tokens.push(current)
      current = ''
      wasQuoted = false
    } else if (!quoted && ch === '#' && current === '') {
      break
    } else {
      current += ch
    }
  }
  if (current !== '' || wasQuoted) tokens.push(current)
  return tokens
}

/** Parse a Caddyfile into its top-level directives (site blocks, global options) with nested blocks. */
export function parseCaddyfile(text: string): CaddyDirective[] {
  const root: CaddyDirective[] = []
  const stack: CaddyDirective[][] = [root]
  for (const raw of text.split('\n')) {
    const tokens = caddyTokens(raw.trim())
    if (tokens.length === 0) continue
    const level = stack[stack.length - 1] ?? root
    if (tokens.length === 1 && tokens[0] === '}') {
      if (stack.length === 1) throw new Error('Caddyfile: unbalanced }')
      stack.pop()
      continue
    }
    const opens = tokens[tokens.length - 1] === '{'
    const words = opens ? tokens.slice(0, -1) : tokens
    const directive: CaddyDirective = {
      name: words[0] ?? '',
      args: words.slice(1),
      block: opens ? [] : undefined,
    }
    level.push(directive)
    if (directive.block !== undefined) stack.push(directive.block)
  }
  if (stack.length !== 1) throw new Error('Caddyfile: unclosed {')
  return root
}

// ---------------------------------------------------------------- Dockerfile

/** One Dockerfile instruction (continuation lines joined), upper-cased. */
export interface DockerInstruction {
  readonly instruction: string
  readonly args: string
}

/** The Dockerfile's instructions, grouped into stages by FROM. */
export function dockerStages(text: string): DockerInstruction[][] {
  const joined = text.replace(/\\\r?\n/g, ' ')
  const stages: DockerInstruction[][] = []
  for (const raw of joined.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(\S+)\s*(.*)$/.exec(line)
    if (match === null) continue
    const instruction = (match[1] ?? '').toUpperCase()
    const args = (match[2] ?? '').replace(/\s+/g, ' ').trim()
    if (instruction === 'FROM') stages.push([])
    stages[stages.length - 1]?.push({ instruction, args })
  }
  return stages
}
