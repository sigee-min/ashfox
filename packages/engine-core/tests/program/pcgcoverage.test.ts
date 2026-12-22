import assert from 'node:assert/strict';
import * as C from '../../../../packages/library/sdk/spec/pcgCoverage.ts';
import * as R from '../../../../packages/library/sdk/spec/pcgResidency.ts';
import * as T from '../../../../packages/library/sdk/spec/pcgTile.ts';
import * as V from '../../../../packages/library/sdk/spec/pcgTrajectories.ts';

const scenarios = V.createPcgTrajectoryScenarios();
const traces = new Map(scenarios.map((s) => [s.id, V.runPcgTrajectory(s, 0)]));
for (const s of scenarios) {
  const [t0, t1, b] = [traces.get(s.id)!, V.runPcgTrajectory(s, 1), s.budgets];
  const p = t0.peaks;
  assert.equal(t0.traceDigest, t1.traceDigest, `${s.id} shuffled determinism`);
  assert.ok(
    t0.ticks.every((t) => t.auditOk),
    `${s.id} audit`,
  );
  assert.ok(
    p.maxRequests <= b.maxRequestsPerTick &&
      p.maxUploads <= b.maxUploadsPerTick &&
      p.maxSpawns <= b.maxSpawnsPerTick &&
      p.maxEvictions <= b.maxEvictionsPerTick &&
      p.maxResidentBytes <= b.maxResidentBytes,
    `${s.id} budgets`,
  );
}

const ds = traces.get('delayed_shuffled')!;
const fc = traces.get('failed_cancelled')!;
const rc = traces.get('reverse_crossings')!;
const ma = traces.get('multi_anchor')!;
assert.ok(ds.totalEvicted === 28 && ds.ticks.at(-1)!.residentBytes === 4_044_800);
assert.ok(fc.staleIgnored > 0 && fc.totalCancelled > 0, 'stale/cancelled accounted');
assert.ok(rc.totalEvicted > 0 && rc.ticks.at(-1)!.residentBytes < rc.peaks.maxResidentBytes);
for (const t of ma.ticks) {
  assert.equal(new Set(t.activeCollisionIds).size, t.activeCollisionIds.length);
  assert.equal(new Set(t.activeInteriorKeys).size, t.activeInteriorKeys.length);
}
assert.ok(
  ma.ticks.reduce((n, t) => n + t.activeInteriorKeys.length, 0) === 9 && ma.totalEvicted === 124,
);
assert.ok(ma.ticks.some((t) => t.activeCollisionIds.includes('seam_hall')));
assert.ok(ma.ticks.some((t) => t.activeInteriorKeys.includes('seam_hall::hearth')));
assert.ok(!ma.ticks.at(-1)!.activeInteriorKeys.includes('seam_hall::hearth'));
assert.ok(
  traces
    .get('steady_rest')!
    .ticks.slice(-4)
    .every((t) => t.transitions.length === 0),
);

const parent = { level: 3, tx: 0, tz: 0 };
const pKey = T.pcgTileKey(parent);
const kids = C.pcgChildTileAddrs(parent).map(T.pcgTileKey);
const pinPol = {
  worldBounds: { min: [0, -64, 0] as const, max: [256, 256, 256] as const },
  tileErrorM: (a: { level: number }) => (a.level >= 3 ? 10 : 0),
  rings: [0, 0, 320, 512, 1024, 2048].map((r, level) => ({
    level,
    loadRadiusM: r,
    unloadRadiusM: r ? r + 128 : 0,
  })),
};
const pinA = [
  { id: 'a', position: C.pcgWorldToCellLocal([128, 12, 128]), originCell: [0, 0] as const },
];
const part = new Set([pKey, '5:0,0', '4:0,0', ...kids.slice(0, 15)]);
const cPart = C.selectPcgCoverage(pinA, part, new Set([pKey]), 1, pinPol);
assert.deepEqual(
  cPart.tiles.map((t) => t.key),
  [pKey],
);
assert.ok(cPart.tiles[0]!.pinned && C.auditPcgCoverage(cPart).ok);
const cFull = C.selectPcgCoverage(pinA, new Set([...part, kids[15]!]), new Set([pKey]), 2, pinPol);
const cells16 = Array.from({ length: 16 }, (_, i) => [i & 3, i >> 2] as const);
assert.ok(cFull.tiles.length === 16 && cFull.tiles.every((t) => t.addr.level === 2 && !t.pinned));
assert.ok(C.auditPcgCoverage(cFull, cells16).ok);

const far = {
  id: 'f',
  position: C.pcgWorldToCellLocal([100_000, 12, -100_000]),
  originCell: [0, 0] as const,
};
const polA = {
  worldBounds: { min: [88_000, -64, -112_000] as const, max: [112_000, 256, -88_000] as const },
};
const polB = { worldBounds: { min: [0, -64, -200_000] as const, max: [200_000, 256, 0] as const } };
const [covA, covS, covB] = [
  C.selectPcgCoverage([far], new Set(), new Set(), 1, polA),
  C.selectPcgCoverage([C.shiftPcgAnchorOrigin(far, [1562, -1563])], new Set(), new Set(), 1, polA),
  C.selectPcgCoverage([far], new Set(), new Set(), 1, polB),
];
assert.deepEqual(T.encodePcgCanonicalJson(covA), T.encodePcgCanonicalJson(covS));
assert.equal(covB.nodesVisited, covA.nodesVisited);

const sr = scenarios.find((s) => s.id === 'steady_rest')!;
const maS = scenarios.find((s) => s.id === 'multi_anchor')!;
const srB = { ...sr.budgets, maxResidentBytes: 4096 };
let srcCalls = 0;
const guardSrc: R.PcgResidencySource = {
  tileByteLength: (a) => ((srcCalls += 1), sr.source.tileByteLength(a)),
  placementsForCell: (c) => ((srcCalls += 1), sr.source.placementsForCell!(c)),
};
for (const [field, ev] of [
  ['maxResidentBytes', null],
  ['maxRequestsPerTick', 'request_issued'],
  ['maxUploadsPerTick', 'uploaded'],
  ['maxSpawnsPerTick', 'spawned'],
  ['maxEvictionsPerTick', 'evicted'],
  ['baseRetryBackoffTicks', null],
  ['maxRetryBackoffTicks', null],
  ['evictAfterIdleTicks', null],
] as const) {
  for (const val of [-1, NaN, 0.5, 1.5, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => R.createPcgResidencyState({ ...srB, [field]: val }, sr.policy, guardSrc),
      /must be a finite nonnegative safe integer/,
    );
  }
  const negZero = R.createPcgResidencyState({ ...maS.budgets, [field]: -0 }, maS.policy, guardSrc);
  assert.ok(Object.is(negZero.budgets[field], 0), `${field}=-0 normalized`);
  if (!ev) continue;
  for (const lim of [0, 1]) {
    const tr = V.runPcgTrajectory({ ...maS, budgets: { ...maS.budgets, [field]: lim } }, 0);
    const maxHits: number = Math.max(
      ...tr.ticks.map((t) => t.transitions.filter((x) => x.event === ev).length),
    );
    assert.equal(maxHits, lim, `${field}=${lim} actual ${ev}`);
  }
}
for (const v of [-1, 0, 0.5, 0.99, NaN, Infinity, -Infinity]) {
  assert.throws(
    () => R.createPcgResidencyState({ ...srB, interiorUnloadScale: v }, sr.policy, guardSrc),
    /interiorUnloadScale must be a finite number >= 1/,
  );
}
for (const v of [-1, NaN, Infinity, -Infinity]) {
  assert.throws(
    () => R.createPcgResidencyState(srB, sr.policy, { ...guardSrc, placementMaxDistanceM: v }),
    /placementMaxDistanceM must be a finite number >= 0/,
  );
}
const {
  baseRetryBackoffTicks: _b,
  maxRetryBackoffTicks: _m,
  evictAfterIdleTicks: _e,
  interiorUnloadScale: _i,
  ...reqB
} = srB;
const optDef = R.createPcgResidencyState(reqB, sr.policy, {
  tileByteLength: guardSrc.tileByteLength,
});
assert.deepEqual(
  [
    optDef.budgets.baseRetryBackoffTicks,
    optDef.budgets.maxRetryBackoffTicks,
    optDef.budgets.evictAfterIdleTicks,
    optDef.budgets.interiorUnloadScale,
    optDef.source.placementMaxDistanceM,
  ],
  [1, 16, 2, 1.2, undefined],
);
const optMin = R.createPcgResidencyState({ ...srB, interiorUnloadScale: 1 }, sr.policy, {
  ...guardSrc,
  placementMaxDistanceM: -0,
});
assert.ok(
  optMin.budgets.interiorUnloadScale === 1 && Object.is(optMin.source.placementMaxDistanceM, 0),
);
assert.equal(
  R.createPcgResidencyState(srB, sr.policy, { ...guardSrc, placementMaxDistanceM: 0.5 }).source
    .placementMaxDistanceM,
  0.5,
);
assert.equal(srcCalls, 0);
const fcS = scenarios.find((s) => s.id === 'failed_cancelled')!;
for (const [patch, expTick] of [
  [{}, 3],
  [{ baseRetryBackoffTicks: 0 }, 2],
  [{ maxRetryBackoffTicks: 0 }, 2],
  [{ baseRetryBackoffTicks: 4, maxRetryBackoffTicks: 2 }, 4],
] as const) {
  const tr = V.runPcgTrajectory({ ...fcS, budgets: { ...fcS.budgets, ...patch } }, 0);
  const hit = tr.ticks
    .flatMap((t) => t.transitions)
    .find((x) => x.key === '0:-1,-1' && x.event === 'request_issued' && x.generation === 2);
  assert.equal(hit?.tick, expTick);
}
const maD0 = V.runPcgTrajectory({ ...maS, source: { ...maS.source, placementMaxDistanceM: 0 } }, 0);
assert.equal(
  maD0.ticks.reduce((n, t) => n + t.activeCollisionIds.length, 0),
  0,
);
for (const [b0, b1, ord, expBytes, expPending, expEv] of [
  [-4096, 8192, [0, 1], 0, 0, 'request_failed'],
  [-4096, 8192, [1, 0], 0, 0, 'request_failed'],
  [NaN, 1.5, [0, 1], 0, 0, 'request_failed'],
  [Infinity, 4097, [0, 1], 0, 0, 'request_failed'],
  [4096, 4096, [0, 1], 4096, 1, 'uploaded'],
] as const) {
  const st = R.createPcgResidencyState(srB, sr.policy, sr.source);
  const q = R.stepPcgResidency(st, sr.steps[0]!.anchors).issuedRequests;
  const arr = ord.map((i) => ({
    ...q[i]!,
    outcome: { status: 'ok' as const, byteLength: i ? b1 : b0 },
  }));
  const r2 = R.stepPcgResidency(st, sr.steps[0]!.anchors, [
    { ...arr[0]!, generation: 99, outcome: { status: 'ok', byteLength: NaN } },
    ...arr,
  ]);
  assert.equal(r2.staleIgnoredThisTick, 1);
  assert.equal(r2.residentBytes, expBytes);
  assert.equal(st.pendingUploads.size, expPending);
  assert.ok(r2.transitions.some((t) => t.event === expEv && t.key === q[0]!.key));
  assert.ok(R.auditPcgResidency(st).ok && r2.residentBytes <= 4096);
  const r3 = R.stepPcgResidency(st, sr.steps[0]!.anchors);
  if (expBytes === 0) {
    assert.ok(!r2.transitions.some((t) => t.event === 'uploaded' || t.event === 'spawned'));
    assert.ok(!r3.issuedRequests.some((x) => x.key === q[0]!.key || x.key === q[1]!.key));
  }
}
const stMix = R.createPcgResidencyState(srB, sr.policy, sr.source);
const qMix = R.stepPcgResidency(stMix, sr.steps[0]!.anchors).issuedRequests;
const rMix = R.stepPcgResidency(stMix, sr.steps[0]!.anchors, [
  { ...qMix[0]!, outcome: { status: 'ok', byteLength: -4096 } },
  { ...qMix[1]!, outcome: { status: 'ok', byteLength: 2048 } },
  { ...qMix[2]!, outcome: { status: 'ok', byteLength: 3072 } },
]);
assert.ok(
  rMix.residentBytes === 2048 && stMix.pendingUploads.size === 1 && R.auditPcgResidency(stMix).ok,
);
R.stepPcgResidency(stMix, [
  { id: 'away', position: C.pcgWorldToCellLocal([8192, 12, 8192]), originCell: [0, 0] },
]);
const qRec = R.stepPcgResidency(stMix, sr.steps[0]!.anchors).issuedRequests.find(
  (x) => x.key === qMix[0]!.key,
);
assert.ok(qRec, 'rejected key recovers after leaving needed set');
const rRec = R.stepPcgResidency(stMix, sr.steps[0]!.anchors, [
  { ...qRec, outcome: { status: 'ok', byteLength: 1024 } },
]);
assert.ok(rRec.transitions.some((t) => t.event === 'uploaded' && t.key === qMix[0]!.key));
assert.ok(R.auditPcgResidency(stMix).ok && rRec.residentBytes <= 4096);
for (const [key, byteLength] of [
  [qMix[0]!.key, -4096],
  [qMix[1]!.key, 8192],
] as const) {
  stMix.residentTiles.set(key, {
    key,
    addr: C.parsePcgTileKey(key),
    byteLength,
    generation: 1,
    lastUsedTick: 2,
  });
}
stMix.residentBytes = 4096;
assert.ok(!R.auditPcgResidency(stMix).ok && !R.auditPcgResidency(stMix).byteAccountingOk);
stMix.residentTiles.clear();
stMix.residentBytes = 0;
stMix.pendingUploads.set('tile:0:0,0', {
  kind: 'tile',
  key: '0:0,0',
  generation: 1,
  byteLength: -1,
  priorityDistSq: 0,
});
assert.ok(!R.auditPcgResidency(stMix).ok);
console.log('pcgcoverage: ok');
