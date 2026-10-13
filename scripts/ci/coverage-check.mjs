import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const metrics = ['lines', 'branches', 'functions', 'statements'];
function verify(report, floors) {
  if (!report || !report.total || Object.keys(report).length < 2) throw Error('Missing per-file coverage');
  const files = Object.entries(report).filter(([name]) => name !== 'total');
  for (const [name, file] of files) {
    if (!/\.[cm]?[jt]sx?$/.test(name)) throw Error('Invalid production filename');
    for (const metric of metrics) {
      const row = file?.[metric];
      if (!row || !Number.isInteger(row.total) || row.total < 0 || !Number.isInteger(row.covered)
        || row.covered < 0 || row.covered > row.total) throw Error('Invalid per-file counts');
    }
  }
  if (Object.keys(floors).sort().join() !== [...metrics].sort().join()) throw Error('Unknown or missing coverage floor');
  for (const metric of metrics) {
    const floor = floors[metric];
    const row = report.total[metric];
    if (!Number.isFinite(floor) || floor <= 0 || floor > 100) throw Error(`Invalid ${metric} floor`);
    if (!row || !Number.isInteger(row.total) || row.total <= 0 || !Number.isInteger(row.covered)
      || row.covered < 0 || row.covered > row.total) throw Error(`Invalid ${metric} counts`);
    for (const field of ['total', 'covered']) {
      if (files.reduce((sum, [, file]) => sum + file[metric][field], 0) !== row[field]) throw Error('Summary differs from file counts');
    }
    const percent = 100 * row.covered / row.total;
    if (percent < floor) throw Error(`${metric}: ${percent.toFixed(2)}% < ${floor}%`);
  }
}

try {
  if (process.argv[2] === '--self-test') {
    const floors = Object.fromEntries(metrics.map(m => [m, 70]));
    const counts = Object.fromEntries(metrics.map(m => [m, {total: 100, covered: 80}]));
    const report = {total: counts, 'src/a.ts': counts};
    verify(report, floors);
    for (const bad of [null, {}, {total: {}}, {total: report.total, metadata: {}}, {total: report.total, 'src/a.ts': {}}, {...report, total: {...report.total, lines: {total: 0, covered: 0}}},
      {...report, total: {...report.total, lines: {total: 10, covered: 11}}}]) assert.throws(() => verify(bad, floors));
    assert.throws(() => verify(report, {...floors, lines: 81}));
    for (const value of [0, -1, NaN, Infinity, 101, '70']) assert.throws(() => verify(report, {...floors, lines: value}));
    assert.throws(() => verify(report, {...floors, typo: 80}));
    console.log('Coverage rejection proofs passed');
  } else {
    const report = JSON.parse(readFileSync(process.argv[2] || 'coverage/coverage-summary.json', 'utf8'));
    const baseline = JSON.parse(readFileSync(process.argv[3] || 'coverage-baseline.json', 'utf8'));
    verify(report, baseline.floors);
    console.log('Coverage meets the committed baseline');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
