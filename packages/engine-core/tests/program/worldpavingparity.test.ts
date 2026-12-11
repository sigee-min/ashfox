import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gridCellIndex, type VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { buildRoadCoreLock } from '../../src/compiler/world/village/curbing';
import { reassertVillagePlazaSurface } from '../../src/compiler/world/village/lanes';
import {
  ASPHALT_SURFACE,
  COBBLE_SURFACE,
  STONE_SURFACE,
} from '../../src/compiler/world/village/paving';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { cloneEnv, makeEnv, makeFixtureVillage, paintRoadLine } from '../support/worldpaving';

const bytesOf = (view: ArrayBufferView): Uint8Array =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

const sha256Of = (view: ArrayBufferView): string =>
  createHash('sha256').update(bytesOf(view)).digest('hex');

interface GoldenBufferDigests {
  readonly roadMaskSha256: string;
  readonly roadSurfaceSha256: string;
}

const assertGoldenBuffers = (
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  golden: GoldenBufferDigests,
  label: string,
): void => {
  assert.equal(
    sha256Of(roadMask),
    golden.roadMaskSha256,
    `${label}: roadMask must be byte-identical to pre-change full-grid output`,
  );
  assert.equal(
    sha256Of(roadSurface),
    golden.roadSurfaceSha256,
    `${label}: roadSurface must be byte-identical to pre-change full-grid output`,
  );
};

const forbidSlice = (env: VillageTerrainEnv): void => {
  const fail = (): never => {
    throw new Error('Unexpected full-grid slice() on world pavement buffer');
  };
  Object.defineProperty(env.roadMask, 'slice', { value: fail, configurable: true });
  Object.defineProperty(env.roadSurface, 'slice', { value: fail, configurable: true });
};

// Frozen pre-change full-grid golden digests captured from origin/main before bounded keepRoadway.
const PRE_CHANGE_REPAVE_GOLDENS: Readonly<Record<string, GoldenBufferDigests>> = {
  'medieval-center': {
    roadMaskSha256: '544fb7b37e98d89f5811df72c3b995455b992b8a1af3d3894fbd5638c9d0e912',
    roadSurfaceSha256: '73ffe8e171b2a7e188b8c2a3c8b1d836f1c2d7008f89ec13e8b75dcf6d17c7e9',
  },
  'modern-center': {
    roadMaskSha256: '631a4f6e45e5075219fafa2ab3c78381182e62550d52659ef1d6268107d4612a',
    roadSurfaceSha256: 'dc2a5f16f258df413264616a75f3c3f31e262eb5a4192e290c202207e5c28732',
  },
  'medieval-corner-clipped': {
    roadMaskSha256: 'fd1cdae875d3573ba821658141564085413188c8eb0a2bcf8ccca04a30ca7698',
    roadSurfaceSha256: '2206d4689e3c153e02aed26eb6c4b6d819a8055b99d1ffea390306857f28b5bd',
  },
  'modern-corner-clipped': {
    roadMaskSha256: 'c58ff65dfe09f3e567aabb42a86106b629b3c5f09a0df3013e8fcdd94250eb6a',
    roadSurfaceSha256: 'ec5388db263a356e436012b22ce8d43f700cb2e90c1bd3f9584593b52cbc602f',
  },
};

const PRE_CHANGE_MULTI_VILLAGE_GOLDEN: GoldenBufferDigests = {
  // Reseeded for #1164: generated street-tree grates now elevate roadMask to 0.82 atomically.
  roadMaskSha256: '7d89405711cdb5d1a6ee043cec8f68a5e1d2c4cc29bbc2c3f7e84a551b82222d',
  roadSurfaceSha256: 'e4204a563bc5d035f4db9b65599e8f113c4ef94fbefac976248f59018db8870b',
};

// Byte-identical parity through the real reassertVillagePlazaSurface entry point against
// frozen pre-change full-grid golden buffers across medieval, modern_urban, and edge-clipped
// fixtures, including a diagonal lane intersecting a locked external road with original masks
// in [0.85, 0.94) near the capture boundary.
for (const [label, regime, cx, cz] of [
  ['medieval-center', 'medieval_town', 0, 0],
  ['modern-center', 'modern_urban', 0, 0],
  ['medieval-corner-clipped', 'medieval_town', 124, 124],
  ['modern-corner-clipped', 'modern_urban', -124, -124],
] as const) {
  const baseEnv = makeEnv(257, 256);
  const roadSurf = regime === 'modern_urban' ? ASPHALT_SURFACE : COBBLE_SURFACE;
  paintRoadLine(baseEnv, cx - 6, cz - 14, cx + 6, cz + 14, 1, 0.92, STONE_SURFACE);
  paintRoadLine(baseEnv, cx - 20, cz + 2, cx + 20, cz + 2, 2, 0.96, roadSurf);
  paintRoadLine(baseEnv, cx + 12, cz - 20, cx + 20, cz - 12, 2, 0.89, COBBLE_SURFACE);
  const { village, lanes, roads } = makeFixtureVillage(regime, cx, cz);

  const direct = cloneEnv(baseEnv);
  forbidSlice(direct);
  reassertVillagePlazaSurface(village, lanes, direct, roads);
  assertGoldenBuffers(
    direct.roadMask,
    direct.roadSurface,
    PRE_CHANGE_REPAVE_GOLDENS[label]!,
    label,
  );

  // Verify the diagonal-lane / locked-road intersection near the capture boundary (original mask
  // 0.89 in [0.85, 0.94), where paintStripIdx raises mask to 0.94 before restoration).
  if (cx === 0 && cz === 0) {
    const lock = buildRoadCoreLock(roads, baseEnv);
    const diagIdx = gridCellIndex(direct, cx + 17, cz - 15);
    assert.equal(lock[diagIdx], 1, `${label}: diagonal boundary cell must be road-core locked`);
    assert.equal(
      baseEnv.roadMask[diagIdx],
      Math.fround(0.89),
      `${label}: diagonal boundary cell starts in [0.85, 0.94)`,
    );
    assert.equal(
      direct.roadSurface[diagIdx],
      COBBLE_SURFACE,
      `${label}: diagonal boundary road surface restored`,
    );
    assert.equal(
      direct.roadMask[diagIdx],
      Math.fround(regime === 'modern_urban' ? 0.94 : 0.89),
      regime === 'modern_urban'
        ? `${label}: modern_urban strip stamp raises [0.85, 0.94) mask to 0.94`
        : `${label}: non-modern locked restore reverts [0.85, 0.94) mask from 0.94 back to 0.89`,
    );
  }
}

// End-to-end multi-village compilation parity (medieval + modern_urban with external highways).
{
  const src = `ashfox 1
world paving_parity {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 256u; chunk_size = 64u; seed = 31; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 40; climate = temperate; blend = 16; }
  settlement old_town {
    at = (-48, -24);
    plan = crossroads;
    center = well;
    dressing = low;
    buildings { tavern as inn; timber_house; }
  }
  settlement metro_hub {
    at = (48, 24);
    radius = 44;
    tier = village;
    plan = grid;
    palette = concrete_glass;
    dressing = low;
    buildings { timber_house as tower; }
  }
  road trade_link { from = old_town; to = metro_hub; width = 6; max_slope = 0.3; surface = cobble; }
}`;
  const unit = parseWorldSource(src, 'paving_parity.ashfox');
  const sizes = { tavern: [12, 14, 10] as const, timber_house: [10, 12, 10] as const };
  const first = compileTestWorld(unit, sizes);
  const second = compileTestWorld(unit, sizes);
  assertGoldenBuffers(
    first.heightfield.roadMask,
    first.heightfield.roadSurface,
    PRE_CHANGE_MULTI_VILLAGE_GOLDEN,
    'multi-village compileTestWorld',
  );
  assert.equal(
    Buffer.compare(bytesOf(first.heightfield.roadMask), bytesOf(second.heightfield.roadMask)),
    0,
    'multi-village roadMask must be deterministic',
  );
  assert.equal(
    Buffer.compare(bytesOf(first.heightfield.roadSurface), bytesOf(second.heightfield.roadSurface)),
    0,
    'multi-village roadSurface must be deterministic',
  );
  assert.ok(
    first.heightfield.roadMask.some((v) => v >= 0.9),
    'multi-village world has paved roadways',
  );
}

console.log('worldpavingparity: ok');
