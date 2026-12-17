import { createHash } from 'node:crypto';
import { measureGridAllocations } from '../support/gridallocations';
import assert from 'node:assert/strict';
import { applyProtectedCragFracture } from '../../src/compiler/world/cragFracture';
import {
  buildCragProtection,
  type SettlementProtection,
  type ZoneProtection,
} from '../../src/compiler/world/cragProtection';
import { WORLD_GRID_MAX_SAMPLES } from '../../src/project/world/limits';

const zone = (minX: number, minZ: number, maxX: number, maxZ: number): ZoneProtection => ({
  bounds: { minX, minZ, maxX, maxZ },
});

// Direct sample-by-sample evaluation of the previous predicates is the reference.
const referenceMask = (
  size: number,
  cellSize: number,
  settlements: readonly SettlementProtection[],
  zones: readonly ZoneProtection[],
): Uint8Array => {
  const halfWorld = (size - 1) * cellSize * 0.5;
  const mask = new Uint8Array(size * size);
  const discs = settlements.map(({ at: [cx, cz], radius, safeZone }) => {
    const r = Math.max(radius, safeZone) + 4;
    return { cx, cz, rSq: r * r };
  });
  for (let z = 1; z < size - 1; z += 1) {
    const wz = z * cellSize - halfWorld;
    for (let x = 1; x < size - 1; x += 1) {
      const wx = x * cellSize - halfWorld;
      const inDisc = discs.some(({ cx, cz, rSq }) => {
        const [dx, dz] = [wx - cx, wz - cz];
        return dx * dx + dz * dz <= rSq;
      });
      const inBox = zones.some(
        ({ bounds: { minX, minZ, maxX, maxZ } }) =>
          wx >= minX - 2 && wx <= maxX + 2 && wz >= minZ - 2 && wz <= maxZ + 2,
      );
      mask[z * size + x] = inDisc || inBox ? 1 : 0;
    }
  }
  return mask;
};

const boundarySettlements: readonly SettlementProtection[] = [
  { at: [0, 0], radius: 1, safeZone: 0 },
  { at: [-19.55, 2.375], radius: 2.5, safeZone: 2.7 },
  { at: [5.75, -7.5], radius: 1, safeZone: 5.75 },
  { at: [97.5, 100], radius: 2, safeZone: 0 },
];
const boundaryZones = [zone(8, 4, 11, 8), zone(-9, 1, -2, 4), zone(14, -99, 99, -7)];

// Integer samples include a 3-4-5 disc boundary, box corners, and disc/box overlap.
// Fractional samples exercise rounding, clipped spans, and centers outside the grid.
for (const cellSize of [1, 0.3, 1.125]) {
  assert.deepEqual(
    buildCragProtection(65, cellSize, boundarySettlements, boundaryZones),
    referenceMask(65, cellSize, boundarySettlements, boundaryZones),
  );
}

const verifyHeightOutput = (): void => {
  const size = WORLD_GRID_MAX_SAMPLES;
  const index = (x: number, z: number) => z * size + x;
  const settlements = [...boundarySettlements];
  const zones = [...boundaryZones];
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 12; col += 1) {
      const [x, z] = [col * 71 - 460, row * 119 - 440];
      settlements.push({ at: [x + 0.25, z - 0.125], radius: 8 + col, safeZone: 16 });
      zones.push(zone(x + 9, z + 3, x + 18 + col, z + 10 + row));
    }
  }
  const n = size * size;
  const initial = Float32Array.from({ length: n }, (_, i) => 64 + (i % 4) * 8);
  const hydro = { riverMask: new Float32Array(n), waterLevel: new Float32Array(n).fill(-1e6) };
  const roadMask = new Float32Array(n);
  const lockedPads = new Uint8Array(n);
  const dry = Float32Array.from(initial);
  const fracture = (
    target: Float32Array,
    areas: readonly ZoneProtection[],
    sites: readonly SettlementProtection[],
    pads: Uint8Array,
  ): void =>
    applyProtectedCragFracture(target, size, 1, 71, 61, areas, hydro, {
      settlements: sites,
      lockedPads: pads,
      roadMask,
    });
  fracture(dry, [], [], lockedPads);

  const pad = index(42, 28);
  const road = index(59, 46);
  const river = index(75, 66);
  const lake = index(91, 82);
  lockedPads[pad] = 1;
  roadMask[road] = 0.06;
  hydro.riverMask[river] = 0.06;
  hydro.waterLevel[lake] = 62;

  const expected = Float32Array.from(initial);
  const referencePads = referenceMask(size, 1, settlements, zones);
  referencePads[pad] = 1;
  fracture(expected, [], [], referencePads);

  const actual = Float32Array.from(initial);
  fracture(actual, zones, settlements, lockedPads);
  assert.equal(
    createHash('sha256').update(actual).digest('hex'),
    'ba5cbf327efba3bcde00f4b88d7bb630104cff39abdc2dfcc5ec13c7cd007bfe',
    'original snapshot including final rows and protected cells',
  );
  const flat = new Float32Array(n).fill(100);
  const { lengths } = measureGridAllocations(() => fracture(flat, [], [], lockedPads));
  assert.ok(flat.every((h) => h === 100));
  // One protection mask and at most three pending rows.
  assert.equal(lengths.filter((length) => length === n).length, 1);
  assert.ok(lengths.reduce((a, b) => a + b, 0) <= n + 3 * size);
  assert.deepEqual(actual, expected);
  for (const cell of [pad, road, river + 2 * size + 2, lake - 2 * size - 2]) {
    assert.notEqual(dry[cell], initial[cell], `unprotected probe ${cell} fractures`);
    assert.equal(actual[cell], initial[cell], `excluded probe ${cell} retains its height`);
  }
  const beyondRiver = river + 3 * size + 2;
  assert.notEqual(dry[beyondRiver], initial[beyondRiver]);
  assert.equal(actual[beyondRiver], dry[beyondRiver]);
  assert.equal(actual[index(40, 28)], 64, 'sea-level floor is inclusive');

  const reordered = Float32Array.from(initial);
  fracture(reordered, [...zones].reverse(), [...settlements].reverse(), lockedPads);
  assert.deepEqual(reordered, actual);
};

verifyHeightOutput();
