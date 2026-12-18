import assert from 'node:assert/strict';
import { attachBridgeKits } from '../../src/compiler/world/bridgeKit';
import type { WorldCompiledBridge } from '../../src/compiler/world/contract';
import { chunkLodBlockSizes } from '../../src/export/targets/gltf/world/worldBorder';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_TIERS, type WorldSettlementTier } from '../../src/project/world/contract';
import {
  WORLD_BRIDGE_MAX_DIMENSION,
  WORLD_BRIDGE_MAX_STAMPS,
  WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS,
  WORLD_TERRAIN_SIZE_MAX,
  worldHorizonOuterHalf,
  worldHorizonStep,
} from '../../src/project/world/limits';
import { decodePrimitive, parseGlb } from '../support/glb';
import { compileWithStdLook, testBridgeProfiles } from '../support/look';

// World budgets are owned by project/world/limits.ts: a source beyond them fails at parse
// time with a world.syntax diagnostic naming the field, instead of exhausting the build worker.
const world = (terrain: string, extra = ''): string =>
  `ashfox 1\nworld probe {\n  outputs = [glb];\n  terrain {\n${terrain}\n  }\n${extra}\n}\n`;

const rejects = (source: string, expected: RegExp): void => {
  assert.throws(
    () => parseWorldSource(source, 'probe.ashfox'),
    (error: unknown) =>
      error instanceof WorldInputError &&
      error.detail.code === 'world.syntax' &&
      expected.test(error.detail.expected),
    expected.source,
  );
};

assert.equal(WORLD_TERRAIN_SIZE_MAX, 2048);
rejects(world('size = 4096u; chunk_size = 256u;'), /terrain size in \[64, 2048\]/);
parseWorldSource(world('size = 2048u; chunk_size = 256u;'), 'probe.ashfox');
rejects(world('size = 1024u; chunk_size = 64u; chunk_quads = 128;'), /at most 1025 samples/);
rejects(world('size = 2048u; chunk_size = 64u;'), /at most 1024 columns per axis/);
parseWorldSource(world('size = 1024u; chunk_size = 64u;'), 'probe.ashfox');

const region = (elevation: string): string =>
  `region peak { landform = ridged_spire; at = (0, 0); radius = 80; elevation = ${elevation}; }`;
rejects(world('size = 256u;', region('5000')), /region elevation in \[-512, 512\]/);
rejects(world('size = 256u; sea_level = 9000;'), /sea_level in \[-512, 512\]/);
rejects(world('size = 256u; ocean_floor = -9000;'), /ocean_floor in \[-512, 512\]/);
rejects(
  world('size = 256u;', 'settlement hold { at = (0, 0); flatten { elevation = 800; } }'),
  /settlement elevation in \[-512, 512\]/,
);
rejects(
  world('size = 256u;', 'landmark spire { kind = monolith; at = (0, 0); elevation = 600; }'),
  /landmark elevation in \[-512, 512\]/,
);

// The horizon downsamples with `layerM = step`, so tall worlds cut risers at the horizon step.
const tall = compileWithStdLook(
  parseWorldSource(world('size = 256u;', region('512')), 'tall.ashfox'),
);
const step = worldHorizonStep(tall.heightfield.size);
const cols = tall.heightfield.size / step;
const half = -tall.heightfield.size * 0.5;
const horizon = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step, {
  downsample: {
    mode: 'min',
    layerM: tall.heightfield.size / cols,
    baseStepM: chunkLodBlockSizes(tall.heightfield)[0]!,
  },
});
const fullDetail = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step);
const quads = (mesh: typeof horizon): number => mesh.terrain.indices.length / 6;
assert.ok(quads(horizon) <= cols * cols * 9, `horizon quads ${quads(horizon)} exceed column bound`);
assert.ok(quads(horizon) <= quads(fullDetail));

// Outer horizon perimeter rings extend to >= 2,000 m while staying chunk-aligned and <= 2 draws.
assert.equal(worldHorizonOuterHalf(256, 64), 2048);
assert.equal(worldHorizonOuterHalf(384, 64), 2048);
const tallParsed = parseGlb(buildWorldHorizonGlb(tall));
const tallMesh = decodePrimitive(
  tallParsed.doc,
  tallParsed.bin,
  tallParsed.doc.nodes.find((n) => n.mesh === 0)!,
  0,
);
assert.ok(tallParsed.doc.meshes.length <= 2);
let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
for (let i = 0; i < tallMesh.positions.length; i += 3) {
  minX = Math.min(minX, tallMesh.positions[i]!);
  maxX = Math.max(maxX, tallMesh.positions[i]!);
  minZ = Math.min(minZ, tallMesh.positions[i + 2]!);
  maxZ = Math.max(maxZ, tallMesh.positions[i + 2]!);
}
assert.ok(minX <= -2000 && maxX >= 2000 && minZ <= -2000 && maxZ >= 2000);

// Outer horizon ring boundaries (16->32m and 32->64m) stitch every vertical step without holes.
const alpine = compileWithStdLook(
  parseWorldSource(world('size = 384u; chunk_size = 64u;', region('210')), 'alpine.ashfox'),
);
const alpineParsed = parseGlb(buildWorldHorizonGlb(alpine));
const alpineMesh = decodePrimitive(
  alpineParsed.doc,
  alpineParsed.bin,
  alpineParsed.doc.nodes.find((n) => n.mesh === 0)!,
  0,
);
const hPos = alpineMesh.positions;
const hIdx = alpineMesh.indices;
const topCols: { x0: number; x1: number; z0: number; z1: number; y: number }[] = [];
const wallsAtX: { x: number; z0: number; z1: number; y0: number; y1: number }[] = [];
for (let i = 0; i < hIdx.length; i += 3) {
  const [a, b, c] = [hIdx[i]! * 3, hIdx[i + 1]! * 3, hIdx[i + 2]! * 3];
  const tMinX = Math.min(hPos[a]!, hPos[b]!, hPos[c]!);
  const tMaxX = Math.max(hPos[a]!, hPos[b]!, hPos[c]!);
  const tMinY = Math.min(hPos[a + 1]!, hPos[b + 1]!, hPos[c + 1]!);
  const tMaxY = Math.max(hPos[a + 1]!, hPos[b + 1]!, hPos[c + 1]!);
  const tMinZ = Math.min(hPos[a + 2]!, hPos[b + 2]!, hPos[c + 2]!);
  const tMaxZ = Math.max(hPos[a + 2]!, hPos[b + 2]!, hPos[c + 2]!);
  if (Math.abs(tMaxY - tMinY) < 1e-2 && tMaxX - tMinX >= 15) {
    topCols.push({ x0: tMinX, x1: tMaxX, z0: tMinZ, z1: tMaxZ, y: tMinY });
  } else if (Math.abs(tMaxX - tMinX) < 1e-2 && tMaxY - tMinY > 1e-2 && tMaxZ - tMinZ >= 15) {
    wallsAtX.push({ x: tMinX, z0: tMinZ, z1: tMaxZ, y0: tMinY, y1: tMaxY });
  }
}
for (const seamX of [256, 320]) {
  const left = topCols.filter((c) => Math.abs(c.x1 - seamX) < 0.15 && c.z0 >= -193 && c.z1 <= 193);
  const right = topCols.filter((c) => Math.abs(c.x0 - seamX) < 0.15 && c.z0 >= -193 && c.z1 <= 193);
  const seamWalls = wallsAtX.filter((w) => Math.abs(w.x - seamX) < 0.15);
  assert.ok(left.length > 0 && right.length > 0);
  for (const lc of left) {
    const rc = right.find((r) => r.z0 <= lc.z0 + 0.15 && r.z1 >= lc.z1 - 0.15)!;
    assert.ok(rc);
    if (Math.abs(lc.y - rc.y) > 0.15) {
      const yLo = Math.min(lc.y, rc.y);
      const yHi = Math.max(lc.y, rc.y);
      assert.ok(
        seamWalls.some(
          (w) =>
            w.z0 <= lc.z0 + 0.15 &&
            w.z1 >= lc.z1 - 0.15 &&
            w.y0 <= yLo + 0.15 &&
            w.y1 >= yHi - 0.15,
        ),
      );
    }
  }
}

// Settlement tier default radii and bridge dimension/stamp budgets.
const EXPECTED_TIER_RADII: Readonly<Record<WorldSettlementTier, number>> = {
  hamlet: 28,
  village: 38,
  town: 54,
  walled_city: 72,
  metropolis: 92,
};
for (const tier of WORLD_SETTLEMENT_TIERS) {
  assert.equal(WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS[tier], EXPECTED_TIER_RADII[tier]);
  const parsed = parseWorldSource(
    world('size = 512u; chunk_size = 64u;', `settlement probe { at = (0, 0); tier = ${tier}; }`),
    'tier.ashfox',
  );
  assert.equal(parsed.settlements[0]!.radius, EXPECTED_TIER_RADII[tier]);
}
const deck: WorldCompiledBridge = {
  name: 'crossing',
  roadName: 'lane',
  position: [0, 0, 0],
  deckEnds: [0, 0],
  direction: [1, 0],
  span: 12,
  width: 4,
  profile: testBridgeProfiles.authored('test.ashfox', 'ford'),
};
for (const field of ['width', 'span']) {
  rejects(
    world(
      'size = 128u;',
      `bridge span_a {on = lane; at = (0,0); ${field} = ${WORLD_BRIDGE_MAX_DIMENSION + 1};}`,
    ),
    new RegExp('bridge ' + field),
  );
}
const flat = { ...tall.heightfield, heights: new Float32Array(tall.heightfield.heights.length) };
const boundary = { ...deck, span: 254, width: WORLD_BRIDGE_MAX_STAMPS / 256 };
const checkBudget = (bridges: readonly WorldCompiledBridge[]) =>
  attachBridgeKits(
    bridges,
    tall.stampKits,
    flat,
    () => {
      throw new Error('kit requested');
    },
    (_name, expected) => {
      throw new Error(expected);
    },
  );
assert.throws(() => checkBudget([boundary]), /kit requested/);
for (const oversized of [
  [{ ...deck, width: 1_000_000 }],
  [{ ...deck, span: WORLD_BRIDGE_MAX_DIMENSION + 2 }],
  [{ ...boundary, width: boundary.width + 1 }],
  [{ ...deck, deckY: Infinity }],
])
  assert.throws(() => checkBudget(oversized), /bridge (coordinates|kit stamps)/);
console.log('world limits: size/grid/column/height budgets and per-run horizon risers ok');
