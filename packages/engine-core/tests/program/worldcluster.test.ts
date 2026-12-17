import { PlacementResolver } from '../../src/compiler/world/placement';
import { columnLevel } from '../../src/compiler/world/footprint';
import { planBlockStamp } from '../../src/compiler/world/placement';
import { emitCrownClusterMesh } from '../../src/compiler/tree/crownClusterMesh';
import { emitTreeWoodQuads } from '../../src/compiler/tree/treeWoodMesh';
import { resolveWorldTreeHierarchy } from '../../src/export/targets/gltf/world/worldTreeResolve';
import assert from 'node:assert/strict';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const makeClusterSource = (clusterBody: string, minSpacing = 36, seed = 17): string =>
  `ashfox 1
world cluster_bounds {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 192u; chunk_size = 64u; seed = ${seed}; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 192; elevation = 12; climate = temperate; blend = 0; }
  scatter grove {
    asset = english_oak;
    biome = any;
    density = 0.4;
    min_spacing = ${minSpacing};
    avoid = [settlements];
    cluster { ${clusterBody} }
  }
}`;

const expectClusterSyntaxError = (clusterBody: string): void => {
  assert.throws(
    () => parseWorldSource(makeClusterSource(clusterBody), 'bad_cluster.ashfox'),
    (error: unknown) =>
      error instanceof WorldInputError &&
      error.detail.code === 'world.syntax' &&
      /cluster\.spacing <= cluster\.radius/.test(error.detail.expected),
    `expected cluster spacing/radius diagnostic for: ${clusterBody}`,
  );
};

const assertClusterBounds = (
  scatters: readonly { readonly position: readonly [number, number, number] }[],
  minSeedSpacing: number,
  clusterSpacing: number,
  clusterRadius: number,
): { readonly seeds: number; readonly members: number } => {
  let currentSeed: readonly [number, number, number] | null = null;
  let seeds = 0;
  let members = 0;
  for (let i = 0; i < scatters.length; i += 1) {
    const pos = scatters[i]!.position;
    const distToCurrent = currentSeed
      ? Math.hypot(pos[0] - currentSeed[0], pos[2] - currentSeed[2])
      : Infinity;
    if (distToCurrent < minSeedSpacing - 1e-6) {
      assert.ok(
        distToCurrent >= clusterSpacing - 1e-6 && distToCurrent <= clusterRadius + 1e-6,
        `cluster member distance ${distToCurrent}m outside [${clusterSpacing}, ${clusterRadius}]`,
      );
      members += 1;
    } else {
      for (let j = 0; j < i; j += 1) {
        const prev = scatters[j]!.position;
        const d = Math.hypot(pos[0] - prev[0], pos[2] - prev[2]);
        assert.ok(d >= minSeedSpacing - 1e-6, `seed spacing violated: ${d}m < ${minSeedSpacing}m`);
      }
      currentSeed = pos;
      seeds += 1;
    }
  }
  for (let i = 0; i < scatters.length; i += 1) {
    for (let j = i + 1; j < scatters.length; j += 1) {
      const a = scatters[i]!.position;
      const b = scatters[j]!.position;
      const d = Math.hypot(a[0] - b[0], a[2] - b[2]);
      assert.ok(d >= clusterSpacing - 1e-6, `cluster spacing violated: ${d}m < ${clusterSpacing}m`);
    }
  }
  return { seeds, members };
};

// Authoring boundary: reject impossible cluster spacing > radius (explicit and default combinations).
expectClusterSyntaxError('radius = 2; count = 5; spacing = 5;');
expectClusterSyntaxError('radius = 2; count = 4;');
expectClusterSyntaxError('spacing = 20; count = 4;');

// Valid interval [spacing, radius] across multi-chunk terrain (3x3 chunks).
const validSource = makeClusterSource('radius = 12; count = 6; spacing = 5;', 36, 17);
const firstRun = compileTestWorld(parseWorldSource(validSource, 'valid_cluster.ashfox'));
const secondRun = compileTestWorld(parseWorldSource(validSource, 'valid_cluster.ashfox'));
assert.deepEqual(firstRun.scatters, secondRun.scatters);
const validStats = assertClusterBounds(firstRun.scatters, 36, 5, 12);
assert.ok(validStats.seeds >= 2, `expected >= 2 cluster seeds, got ${validStats.seeds}`);
assert.ok(validStats.members >= 4, `expected >= 4 cluster members, got ${validStats.members}`);

// Boundary case: spacing == radius must be accepted and stay on the exact ring.
// Five metres is inside the mature oak canopy. Keep that collision case and exercise
// the very same lattice and density with compact street crowns that actually fit.
const oakRing = makeClusterSource('radius = 5; count = 6; spacing = 5;', 30, 23);
const crowded = compileTestWorld(parseWorldSource(oakRing, 'oak_ring.ashfox'));
const tight = assertClusterBounds(crowded.scatters, 30, 5, 5);
assert.ok(tight.seeds >= 2);
assert.equal(tight.members, 0, 'overlapping mature crowns cannot share space');
// Independently intersect emitted tree wood and crown geometry, without the reservation index.
const ringGrid = new PlacementResolver(crowded.heightfield);
const crownSpecies = () => ({
  rect: [0, 0, 1, 1] as const,
  meanLinearRgb: [0.2, 0.4, 0.2] as const,
});
const oakGeometryCells = (position: readonly [number, number, number]) => {
  const planned = planBlockStamp(crowded, 'english_oak', position, 0, crowded.heightfield)!;
  const hierarchy = resolveWorldTreeHierarchy(crowded, planned)!;
  const occupied = new Set<string>();
  const addPoint = (x: number, y: number, z: number) => {
    if (y >= position[1]) occupied.add(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`);
  };
  emitTreeWoodQuads(hierarchy, { lod: 0, unitSquareUv: false, groundY: position[1] }, (_l, q) => {
    addPoint(q.p0[0], q.p0[1], q.p0[2]);
    addPoint(q.p1[0], q.p1[1], q.p1[2]);
    addPoint(q.p2[0], q.p2[1], q.p2[2]);
    addPoint(q.p3[0], q.p3[1], q.p3[2]);
  });
  const crown = emitCrownClusterMesh(hierarchy.lobes, {
    lod: 0,
    colorChannels: 4,
    resolveSpecies: crownSpecies,
  });
  assert.ok(crown && crown.positions.length > 0, 'emitted oak crown has geometry');
  for (let i = 0; i < crown.positions.length; i += 3) {
    addPoint(crown.positions[i]!, crown.positions[i + 1]!, crown.positions[i + 2]!);
  }
  assert.ok(occupied.size > 0, 'emitted oak geometry occupies above-ground space');
  return occupied;
};
for (const seed of crowded.scatters) {
  const seedCells = oakGeometryCells(seed.position);
  for (const [dx, dz] of ringGrid.ringOffsets(5)) {
    const x = seed.position[0] + dx,
      z = seed.position[2] + dz;
    const candidate = oakGeometryCells([x, columnLevel(crowded.heightfield, x, z), z]);
    assert.ok(
      [...candidate].some((key) => seedCells.has(key)),
      'every five-metre candidate must physically intersect its seed',
    );
  }
}
const roomy = makeClusterSource('radius = 10; count = 6; spacing = 10;', 30, 23);
const oakFirst = compileTestWorld(parseWorldSource(roomy, 'roomy.ashfox'));
const oakSecond = compileTestWorld(parseWorldSource(roomy, 'roomy.ashfox'));
assert.deepEqual(oakFirst.scatters, oakSecond.scatters);
const oakStats = assertClusterBounds(oakFirst.scatters, 30, 10, 10);
assert.ok(oakStats.seeds >= 2 && oakStats.members >= 1);
const exactRingSource = oakRing.replaceAll('english_oak', 'urban_street_tree');
const ringFirst = compileTestWorld(parseWorldSource(exactRingSource, 'ring_cluster.ashfox'));
const ringSecond = compileTestWorld(parseWorldSource(exactRingSource, 'ring_cluster.ashfox'));
assert.deepEqual(ringFirst.scatters, ringSecond.scatters);
const ringStats = assertClusterBounds(ringFirst.scatters, 30, 5, 5);
assert.ok(ringStats.seeds >= 2, `expected >= 2 ring seeds, got ${ringStats.seeds}`);
assert.ok(ringStats.members >= 1, `expected >= 1 ring member, got ${ringStats.members}`);

import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
{
  const product = (asset: string) =>
    compileTestWorld(
      parseWorldSource(
        validSource.replace('asset = english_oak;', 'asset = ' + asset + ';'),
        'fixture_cluster.ashfox',
      ),
    );
  const ground = product('modern_bollard');
  assert.ok(ground.scatters.length);
  assert.equal(product('eave_lantern').scatters.length, 0);
  const detached = { ...ground.scatters[0]!, asset: 'eave_lantern' };
  const audit = evaluateWorldAudit({ ...ground, scatters: [detached] });
  const gate = audit.hardGates.find((g) => g.id === 'block_placement')!;
  assert.equal(gate.passed, false);
  assert.match(gate.message, /grove cell .*freestanding asset/);
}
