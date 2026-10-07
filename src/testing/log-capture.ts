import { Writable } from 'node:stream'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite).

/** One parsed JSON log line. */
export type LogLine = Record<string, unknown>

// Collects the app's JSON log lines and lets a test await the line it needs,
// rather than asserting right after inject() (onResponse logging can trail it).
export class LogCapture extends Writable {
  readonly raw: string[] = []
  private waiters: Array<{ match: (line: LogLine) => boolean, resolve: (line: LogLine) => void }> = []

  override _write(chunk: Buffer | string, _enc: BufferEncoding, done: (err?: Error | null) => void): void {
    for (const text of chunk.toString().split('\n')) {
      if (text.trim() === '') continue
      this.raw.push(text)
      const line = JSON.parse(text) as LogLine
      this.waiters = this.waiters.filter((w) => {
        if (!w.match(line)) return true
        w.resolve(line)
        return false
      })
    }
    done()
  }

  lines(): LogLine[] {
    return this.raw.map((text) => JSON.parse(text) as LogLine)
  }

  /** Resolve with the first line (already seen or future) matching; reject after a bounded wait. */
  waitFor(what: string, match: (line: LogLine) => boolean, timeoutMs = 5000): Promise<LogLine> {
    const seen = this.lines().find(match)
    if (seen !== undefined) return Promise.resolve(seen)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`log line never appeared: ${what}`)), timeoutMs)
      this.waiters.push({
        match,
        resolve: (line) => {
          clearTimeout(timer)
          resolve(line)
        },
      })
    })
  }
}
