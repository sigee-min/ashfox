import { assertBridgeAlignmentAndClearance } from '../support/bridgeclearance';
import assert from 'node:assert/strict';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildChunkBoxColliders } from '../../src/export/targets/gltf/world/worldColliders';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { isWorldPropAsset, propSpecOf } from '../../src/compiler/world/village/propCatalog';
import { VILLAGE_TREE_IMPORTS } from '../support/world';
import { compileAndAudit } from '../support/worldcivil';

// Split from worldcivil.test.ts: the modern urban grid units compile their own metro world.
const MODERN_SRC = `ashfox 1
world metro_grid {
${VILLAGE_TREE_IMPORTS}
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 384u; chunk_size = 96u; sea_level = 0; seed = 88; hydrology { rivers = 1; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  region backdrop { landform = ridged_spire; at = (-116, -116); radius = 44; elevation = 88; climate = temperate; blend = 18; }
  settlement downtown { at = (-52, 8); radius = 64; tier = metropolis; plan = grid; palette = concrete_glass; fortified = false; buildings { timber_house as metro_hall; } }
  settlement harbor_yard { at = (72, 22); radius = 34; tier = village; plan = grid; palette = concrete_glass; }
  road central_ave { from = downtown; to = harbor_yard; width = 8; max_slope = 0.18; surface = asphalt; }
  bridge metro_viaduct { on = central_ave; at = (14, 15); span = 16; width = 8; style = girder; }
}`;

const testModernUrban = (): void => {
  const prod = compileAndAudit(MODERN_SRC, 'metro_grid.ashfox');
  assertBridgeAlignmentAndClearance(prod);
  const s = prod.settlements.find((it) => it.name === 'downtown')!;
  assert.equal(s.regime, 'modern_urban');
  const v = s.village!;
  assert.equal(v.farmPlots?.length ?? 0, 0, 'modern city has zero farmland');
  assert.equal(v.fortification, undefined, 'modern city has zero medieval walls');
  assert.ok(s.placements.length >= 4, 'modern city fills parcels with real Structure placements');
  assert.ok(
    v.lanes.some((l) => (l.curbHeightM ?? 0) >= 0.15),
    'modern grid lanes have curbs',
  );
  for (const prop of v.props) {
    const modern =
      /^(fountain|tree)$/.test(prop.kind) ||
      (isWorldPropAsset(prop.asset) && propSpecOf(prop.asset).modernUrban === true);
    assert.ok(modern, `unexpected medieval prop: ${prop.asset}`);
  }
  const viaduct = prod.bridges.find((b) => b.name === 'metro_viaduct')!;
  assert.equal(viaduct.style, 'girder');
  assert.ok(
    Math.abs(viaduct.position[1] - (viaduct.deckEnds[0] + viaduct.deckEnds[1]) * 0.5) <= 0.05,
    'girder deck flat zero-hump',
  );
  const bundle = buildWorldGltfBundle(prod);
  assert.ok(bundle.chunks.length === 16, 'modern world exports chunk GLBs');
};

const testLodColliders = (): void => {
  const prod = compileAndAudit(MODERN_SRC, 'lod_probe.ashfox');
  const viaduct = prod.bridges[0]!;
  const half = prod.source.terrain.size * 0.5;
  const cs = prod.source.terrain.chunkSize;
  const ox = Math.floor((viaduct.position[0] + half) / cs) * cs - half;
  const oz = Math.floor((viaduct.position[2] + half) / cs) * cs - half;
  const boxes = buildChunkBoxColliders(prod, ox, oz, [], []);
  const bridgeBoxes = boxes.filter((b) => b.kind === 'bridge');
  assert.ok(bridgeBoxes.length >= 1, 'cardinal flat bridge collider emits merged deck box(es)');
  const spanCovered = bridgeBoxes.reduce(
    (sum, b) => sum + Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]),
    0,
  );
  assert.ok(spanCovered >= viaduct.span * 0.4, 'bridge collider spans deck within chunk');
  const lod1 = buildVoxelRegionMesh(prod, ox, oz, cs, 2);
  assert.ok(
    lod1.terrain.positions.length > 0,
    'LOD1 chunk mesh builds with road-preserving downsample',
  );
};

testModernUrban();
testLodColliders();
console.log('worldcivil modern urban tests ok');
