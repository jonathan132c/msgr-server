// Prove the configured producer counts an unimported production file and fails a raised floor.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const output = mkdtempSync(path.join(tmpdir(), 'coverage-signal-'));
const stem = `__ci_coverage_probe_${process.pid}`;
const source = path.resolve('src', `${stem}.ts`);
const test = path.resolve('src', `${stem}.test.ts`);
try {
  writeFileSync(source, 'export function neverCalled(value: boolean) { return value ? 1 : 2; }\n', { flag: 'wx' });
  writeFileSync(test, "import { it, expect } from 'vitest'; it('coverage signal', () => expect(true).toBe(true));\n", { flag: 'wx' });
  const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', test,
    '--coverage', '--coverage.reportsDirectory', output,
    ...['lines', 'branches', 'functions', 'statements'].map(metric => `--coverage.thresholds.${metric}=100`)],
  { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  assert.ifError(result.error);
  const report = JSON.parse(readFileSync(path.join(output, 'coverage-summary.json'), 'utf8'));
  const entry = Object.entries(report).find(([filename]) => path.resolve(filename) === source)?.[1];
  assert.ok(entry?.lines.total > 0, 'Unimported production source disappeared from coverage');
  assert.equal(entry.lines.covered, 0, 'Unimported probe unexpectedly covered');
  assert.equal(result.status, 1, 'Raised coverage floors did not fail the producer');
  assert.match(result.stdout + result.stderr, /does not meet.*threshold/i);
  console.log('Producer includes untested source and rejects raised floors');
} finally {
  rmSync(test, { force: true });
  rmSync(source, { force: true });
  rmSync(output, { recursive: true, force: true });
}
