import assert from 'node:assert/strict';
import { collectGableChains } from '../../src/compiler/structure/trim/gableChains';

for (const n of [128, 256]) {
  let reads = 0;
  const lower = Array.from({ length: n }, (_, i) => ({ y: 1, u0: i * 8, u1: i * 8 + 6 }));
  const upper = lower.map(({ u0, u1 }) => ({
    y: 2,
    get u0() {
      reads++;
      return u0 + 1;
    },
    get u1() {
      reads++;
      return u1 - 1;
    },
  }));
  const chains = collectGableChains(
    new Map([
      [1, lower],
      [2, upper],
    ]),
    4,
  );
  assert.ok(reads <= n * (Math.ceil(Math.log2(n)) + 8), `${reads} endpoint reads for ${n} runs`);
  assert.deepEqual(
    chains,
    lower.map((row) => [row, { y: 2, u0: row.u0 + 1, u1: row.u1 - 1 }]),
  );
}

// The left chain consumes the shared run. The right chain skips it and
// continues at the first remaining overlap, including a one-cell contact.
const a = { y: 1, u0: 0, u1: 5 };
const b = { y: 1, u0: 7, u1: 12 };
const c = { y: 2, u0: 5, u1: 7 };
const d = { y: 2, u0: 12, u1: 14 };
assert.deepEqual(
  collectGableChains(
    new Map([
      [1, [a, b]],
      [2, [c, d]],
    ]),
    4,
  ),
  [
    [a, c],
    [b, d],
  ],
);

const widening = [
  { y: 1, u0: 0, u1: 2 },
  { y: 2, u0: 0, u1: 3 },
  { y: 3, u0: 0, u1: 3 },
];
assert.deepEqual(collectGableChains(new Map(widening.map((row) => [row.y, [row]])), 5), [
  widening.slice(1),
]);

for (const n of [40, 80]) {
  let probes = 0;
  const rows = Array.from({ length: n }, (_, i) => ({
    y: i + 1,
    u0: 0,
    get u1() {
      probes++;
      return i + 2;
    },
  }));
  assert.deepEqual(collectGableChains(new Map(rows.map((row) => [row.y, [row]])), n + 2), []);
  assert.ok(probes <= 8 * n, `Rechecking rejected suffixes took ${probes} reads`);
}

// A rejected start caches the left path. A later start takes its apex,
// so the upper left row must stop before that run.
const left = { y: 1, u0: 0, u1: 2 };
const right = { y: 1, u0: 6, u1: 10 };
const middleLeft = { y: 2, u0: 2, u1: 5 };
const middleRight = { y: 2, u0: 8, u1: 11 };
const shared = { y: 3, u0: 5, u1: 8 };
assert.deepEqual(
  collectGableChains(
    new Map([
      [1, [left, right]],
      [2, [middleLeft, middleRight]],
      [3, [shared]],
    ]),
    5,
  ),
  [[right, middleRight, shared]],
);
