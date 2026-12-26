import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  spawnRing,
  observeEntry,
  nextDemand,
} from '../../../../library/sdk/spec/streaming/index.ts';

function replay<I, O>(decide: (input: I) => O, name: string) {
  const file = new URL(`../../../../library/sdk/spec/streaming/${name}.json`, import.meta.url);
  const cases: { name: string; input: I; expected: O }[] = JSON.parse(readFileSync(file, 'utf8'));
  for (const row of cases) assert.deepEqual(decide(row.input), row.expected, row.name);
}

replay(spawnRing, 'ring');
replay(observeEntry, 'entry');
replay(nextDemand, 'demand');
