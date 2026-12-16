import { villageFiles } from '../support/sealvillages';
import { testGrowth } from '../support/fixtures';
import { fullLandUse } from '../../src/compiler/world/landUseView';
import { district } from '../support/district';
import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import {
  isFloraHardExcludedLandUse,
  isVillageOrBuildingLandUse,
  scatterPropRadius,
} from '../../src/compiler/world/landUse';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  worldLod0ColumnGrid,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildChunkFloraMesh } from '../../src/export/targets/gltf/world/worldFlora';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { decodePrimitive, parseGlb } from './blockglb';

const assertZoningClean = (prod: WorldProduct, label: string): void => {
  assert.ok(prod.landUse, `${label} emits WorldLandUseMask`);
  const landUse = fullLandUse(prod.landUse);
  for (const inst of prod.scatters) {
    const [wx, , wz] = inst.position;
    const rad = scatterPropRadius(testGrowth, inst.asset);
    const lu = landUse.sample(wx, wz);
    assert.equal(isVillageOrBuildingLandUse(lu), false, `${label} ${inst.asset} in ${lu}`);
    for (const s of prod.settlements) {
      for (const p of s.placements) {
        assert.ok(
          distToPlacementBox(p, wx, wz) >= rad + 0.5,
          `${label} ${inst.asset} near ${p.alias}`,
        );
      }
    }
  }
};

const assertHorizonContained = (glb: Uint8Array, prod: WorldProduct, label: string): void => {
  const { doc, bin } = parseGlb(glb);
  const node = doc.nodes.find((n) => n.mesh === 0) ?? { mesh: 0 };
  const mesh = decodePrimitive(doc, bin, node, 0);
  const { size, chunkSize: cs } = prod.heightfield;
  const origin = -size * 0.5;
  const eps = Math.max(1e-3 * cs, 0.1);
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const pts = [0, 1, 2].map((k) => {
      const vi = mesh.indices[t + k]!;
      return [mesh.positions[vi * 3]!, mesh.positions[vi * 3 + 2]!] as const;
    });
    const cx = Math.floor(((pts[0]![0] + pts[1]![0] + pts[2]![0]) / 3 - origin) / cs);
    const cz = Math.floor(((pts[0]![1] + pts[1]![1] + pts[2]![1]) / 3 - origin) / cs);
    assert.ok(
      pts.every(
        ([x, z]) =>
          x >= origin + cx * cs - eps &&
          x <= origin + (cx + 1) * cs + eps &&
          z >= origin + cz * cs - eps &&
          z <= origin + (cz + 1) * cs + eps,
      ),
      `${label} horizon tri ${t / 3} crosses chunk ${cx}_${cz}`,
    );
  }
};

for (const file of ['plaza_ring', 'crossroads', 'main_street']) {
  const prod = district(file);
  const landUse = fullLandUse(prod.landUse);
  assertZoningClean(prod, file);
  const { step, n } = worldLod0ColumnGrid(prod.heightfield);
  const scratch = ensureChunkColumnScratch(null, n * n);
  const { size, chunkSize: cs, chunksPerAxis } = prod.heightfield;
  const half = size * 0.5;
  let yardFloraCount = 0;
  for (let cz = 0; cz < chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < chunksPerAxis; cx += 1) {
      const [ox, oz] = [-half + cx * cs, -half + cz * cs];
      if (
        !prod.settlements.some(
          (s) =>
            Math.hypot(s.at[0] - (ox + cs * 0.5), s.at[1] - (oz + cs * 0.5)) <= s.safeZone + cs,
        )
      ) {
        continue;
      }
      fillChunkColumnScratch(prod, ox, oz, step, n, scratch);
      const flora = buildChunkFloraMesh(prod, scratch, ox, oz, step, n, 1);
      if (!flora) continue;
      for (let i = 0; i < flora.positions.length; i += 3) {
        const fx = flora.positions[i]!;
        const fz = flora.positions[i + 2]!;
        const lu = landUse.sample(fx, fz);
        assert.equal(isFloraHardExcludedLandUse(lu), false, `${file} flora in hard-excluded ${lu}`);
        if (lu === 'village_yard') yardFloraCount += 1;
        for (const s of prod.settlements) {
          for (const pl of s.placements) {
            if (!pl.doorThreshold) continue;
            assert.ok(
              Math.hypot(fx - pl.doorThreshold[0], fz - pl.doorThreshold[1]) >= 1.25,
              `${file} flora on door approach of ${pl.alias}`,
            );
          }
        }
      }
    }
  }
  assert.ok(yardFloraCount > 0, `${file} expected lush village_yard flora tufts`);
  assertHorizonContained(buildWorldHorizonGlb(prod), prod, file);
}

const noAvoidSrc = `ashfox 1
world zoning_noavoid {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region slope_hills { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; blend = 12; ruggedness = 0.25; }
  settlement test_hamlet { at = (0, 0); plan = plaza_ring; center = well; buildings { tavern as inn; } }
  scatter unguarded { asset = orchard_tree; biome = any; density = 0.8; min_spacing = 4; avoid = [water]; }
}`;
const noAvoidUnit = parseWorldSource(noAvoidSrc, 'noavoid.ashfox');
assertZoningClean(compileTestWorld(noAvoidUnit, villageFiles), 'noavoid');

console.log('worldzoning tests ok');
