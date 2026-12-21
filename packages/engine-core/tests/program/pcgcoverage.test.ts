import assert from 'node:assert/strict';
import * as C from '../../../../packages/library/sdk/spec/pcgCoverage.ts';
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

const fc = traces.get('failed_cancelled')!;
const rc = traces.get('reverse_crossings')!;
const ma = traces.get('multi_anchor')!;
assert.ok(fc.staleIgnored > 0 && fc.totalCancelled > 0, 'stale/cancelled accounted');
assert.ok(rc.totalEvicted > 0 && rc.ticks.at(-1)!.residentBytes < rc.peaks.maxResidentBytes);
for (const t of ma.ticks) {
  assert.equal(new Set(t.activeCollisionIds).size, t.activeCollisionIds.length);
  assert.equal(new Set(t.activeInteriorKeys).size, t.activeInteriorKeys.length);
}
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
console.log('pcgcoverage: ok');
