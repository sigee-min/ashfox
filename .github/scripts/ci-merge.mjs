import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const root = process.env.RUNNER_TEMP;
import { isDeepStrictEqual } from 'node:util';
const dir = path.join(root, 'telemetry');
const out = path.join(root, 'ashfox-ci-timings');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const base = read(path.join(out, 'ci-test-timings.json'));
const combined = structuredClone(base);
const mergeDelta = (target, previous, delta) => {
  for (const [suite, units] of Object.entries(delta)) {
    target[suite] ??= {};
    for (const [unit, value] of Object.entries(units)) {
      const before = previous[suite]?.[unit];
      if (isDeepStrictEqual(value, before)) continue;
      if (!isDeepStrictEqual(target[suite][unit], before)) {
        throw new Error('Overlapping shard telemetry: ' + unit);
      }
      target[suite][unit] = value;
    }
  }
};
const newest = new Map();
for (const name of readdirSync(dir)) {
  const match = /^telemetry-tests-(\d+)-a(\d+)$/.exec(name);
  if (!match) throw new Error('Invalid shard artifact: ' + name);
  const [, shard, attempt] = match;
  if (!newest.has(shard) || newest.get(shard).attempt < Number(attempt)) {
    newest.set(shard, { name, attempt: Number(attempt) });
  }
}
const count = Number(process.env.SHARD_COUNT);
if (!Number.isInteger(count) || count < 1 || newest.size !== count) {
  throw new Error('Missing shard telemetry');
}
for (let shard = 1; shard <= count; shard++) {
  const partial = read(path.join(dir, newest.get(String(shard)).name, 'telemetry.json'));
  if (partial.version !== base.version) throw new Error('Invalid telemetry version');
  if (partial.profile !== base.profile) throw new Error('Incomparable timing profile');
  // A new observation can leave the percentile unchanged.
  if (!isDeepStrictEqual(Object.keys(base).sort(), Object.keys(partial).sort())) {
    throw new Error('Unexpected telemetry fields');
  }
  const { version, profile, ...tables } = partial;
  for (const [field, delta] of Object.entries(tables)) {
    mergeDelta(combined[field], base[field], delta);
  }
}
for (const [suite, units] of Object.entries(combined.suites)) {
  combined.suites[suite] = Object.fromEntries(
    Object.entries(units).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}
writeFileSync(path.join(out, 'telemetry.json'), JSON.stringify(combined, null, 2) + '\n');
