import assert from 'node:assert/strict';
import { boulevardProbe } from './highrise';

import { checkWorldChunkByteBudget } from '../../src/audit/world/chunkPerf';
import type { WorldCompiledSettlement, WorldProduct } from '../../src/compiler/world/contract';
import { placementBounds } from '../../src/compiler/world/footprint';
import type { BoulevardSection } from '../../src/compiler/world/village/boulevard/contract';
import { planStreetwall, type StreetwallLot } from '../../src/compiler/world/village/streetwall';

import { prepareSingleChunkGlb } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { buildTestChunk } from './chunk';

import { compileWithStdLook } from './look';

const wallOf = (product: WorldProduct): WorldCompiledSettlement =>
  product.settlements.find((s) => s.name.endsWith('_streetwall'))!;

const modulesOf = (product: WorldProduct) => ({
  podiumWidths: [32, 16],
  shaftWidth: 16,
  depth: product.structures!.foyer!.size[2],
});

const crossesZebra = (section: BoulevardSection, a: number, b: number): boolean =>
  section.crossings.some((c) => c.station > a && c.station < b);

const assertSideCadence = (section: BoulevardSection, lots: readonly StreetwallLot[]): void => {
  for (let i = 1; i < lots.length; i += 1) {
    const [prev, lot] = [lots[i - 1]!, lots[i]!];
    const gap = lot.station[0] - prev.station[1];
    if (!crossesZebra(section, prev.station[1], lot.station[0])) {
      assert.ok(gap >= 4 && gap <= 8, `podium gap ${gap} m in 4..8 (${lot.side} ${i})`);
    }
    assert.notEqual(lot.floors, prev.floors, 'no adjacent towers of equal height');
    assert.notEqual(lot.variant, prev.variant, 'adjacent shaft designs differ');
    assert.ok(lot.floors >= 20 && lot.floors <= 40, `floors ${lot.floors} in 20..40`);
  }
};

const assertClearOfSection = (section: BoulevardSection, wall: WorldCompiledSettlement): void => {
  const sidewalkEdge = Math.max(...section.sidewalks.map((s) => Math.abs(s.outerOffset)));
  const points = [
    ...section.treePits.map((t) => [t.position[0], t.position[2]] as const),
    ...section.furnitureSlots.map((f) => [f.position[0], f.position[2]] as const),
  ];
  for (const p of wall.placements) {
    const b = placementBounds(p);
    assert.ok(Math.min(Math.abs(b.minX), Math.abs(b.maxX)) >= sidewalkEdge, `${p.alias} sidewalk`);
    for (const [x, z] of points) {
      const inside = x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
      assert.ok(!inside, `${p.alias} clears tree pits and furniture slots`);
    }
  }
};

export const testCompiledStreetwall = (extent: number): WorldProduct => {
  const { unit, options } = boulevardProbe(extent);
  const product = compileWithStdLook(unit, options);
  const again = compileWithStdLook(unit, options);
  assert.equal(JSON.stringify(wallOf(product)), JSON.stringify(wallOf(again)), 'deterministic');
  const section = product.boulevards[0]!;
  assert.equal(section.length, 2 * extent);
  const plan = planStreetwall(section, unit.boulevards[0]!.streetwall!, modulesOf(product), 5010);
  for (const [i, continuity] of plan.continuity.entries()) {
    assert.ok(
      continuity >= 0.85 && continuity <= 1,
      `side ${i} podium continuity ${continuity.toFixed(3)} in [0.85, 1]`,
    );
  }
  for (const side of ['left', 'right'] as const) {
    assertSideCadence(
      section,
      plan.lots.filter((l) => l.side === side),
    );
  }
  const wall = wallOf(product);
  assert.equal(wall.theme?.tag, 'modern_urban', 'streetwall renders modern mullions and glow');
  assert.equal(wall.placements.length, plan.lots.length, 'one tower per planned lot');
  assert.ok(
    wall.placements.every((p) => p.stack && p.stack.levels.length > 0),
    'every lot is a tower',
  );
  assertClearOfSection(section, wall);
  return product;
};

const towerChunks = (product: WorldProduct): readonly (readonly [number, number])[] => {
  const hf = product.heightfield;
  const origin = -hf.size / 2;
  const keys = new Set<string>();
  for (const p of wallOf(product).placements) {
    const b = placementBounds(p);
    for (const x of [b.minX, b.maxX - 1e-3]) {
      for (const z of [b.minZ, b.maxZ - 1e-3]) {
        keys.add(
          `${Math.floor((x - origin) / hf.chunkSize)},${Math.floor((z - origin) / hf.chunkSize)}`,
        );
      }
    }
  }
  return [...keys].sort().map((k) => k.split(',').map(Number) as unknown as [number, number]);
};

export const testChunkBudget = (product: WorldProduct): void => {
  const hf = product.heightfield;
  const origin = -hf.size / 2;
  const baseline: WorldProduct = {
    ...product,
    settlements: product.settlements.map((s) => ({
      ...s,
      placements: s.placements.map(({ stack: _s, ...rest }) => rest),
    })),
  };
  let largest = { bytes: 0, key: '', draws: 0 };
  for (const [cx, cz] of towerChunks(product)) {
    const [ox, oz] = [origin + cx * hf.chunkSize, origin + cz * hf.chunkSize];
    const chunk = buildTestChunk(product, cx, cz, ox, oz, 0, 260, []);
    // Draw counts are final before surface packing. Only the tower GLB has a byte budget.
    const base = prepareSingleChunkGlb(baseline, cx, cz, ox, oz, 0, 260, []);
    const bytes = chunk.glbBytes.byteLength;
    assert.ok(
      checkWorldChunkByteBudget({
        chunkSize: 64,
        chunks: [{ ...chunk, glbPath: 'streetwall.glb' }],
      }).gate.passed,
      `chunk ${cx},${cz} GLB ${bytes} bytes exceeds byte budget`,
    );
    assert.ok(
      chunk.drawCallsLod0 <= base.drawCallsLod0,
      `chunk ${cx},${cz} 0 extra draw calls (${chunk.drawCallsLod0} vs ${base.drawCallsLod0})`,
    );
    if (bytes > largest.bytes) largest = { bytes, key: `${cx},${cz}`, draws: chunk.drawCallsLod0 };
  }
  const kb = (largest.bytes / 1024).toFixed(1);
  console.log(`streetwall largest chunk ${largest.key}: ${kb} KB, ${largest.draws} LOD0 draws`);
};
