import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import {
  isFloraHardExcludedLandUse,
  isVillageOrBuildingLandUse,
  landUseAt,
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
import { compileTestWorld } from '../support/world';

const SHOWCASE_STRUCTS: Readonly<Record<string, readonly [number, number, number]>> = {
  tavern: [19, 22, 17],
  blacksmith: [16, 19, 15],
  timber_house: [14, 25, 13],
  thatch_cottage: [12, 18, 11],
  dungeon_gate: [18, 18, 18],
  storybook_cottage: [22, 22, 22],
  stone_chapel: [18, 34, 11],
  hay_barn: [16, 18, 12],
  watchtower: [11, 25, 11],
  mercenary_camp: [28, 12, 24],
};

const assertZoningClean = (prod: WorldProduct, label: string): void => {
  assert.ok(prod.landUse, `${label} emits WorldLandUseMask`);
  for (const inst of prod.scatters) {
    const [wx, , wz] = inst.position;
    const rad = scatterPropRadius(inst.asset);
    const lu = landUseAt(prod.landUse, wx, wz);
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
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const doc = JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, jsonLen).toString('utf8'),
  ) as {
    meshes: { primitives: { attributes: Record<string, number>; indices: number }[] }[];
    accessors: { bufferView: number; byteOffset?: number; componentType: number; count: number }[];
    bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  };
  const bin = new DataView(glb.buffer, glb.byteOffset + 20 + jsonLen + 8);
  const prim = doc.meshes[0]!.primitives[0]!;
  const pAcc = doc.accessors[prim.attributes.POSITION!]!;
  const pBv = doc.bufferViews[pAcc.bufferView]!;
  const pBase = (pBv.byteOffset ?? 0) + (pAcc.byteOffset ?? 0);
  const pStride = pBv.byteStride ?? 12;
  const iAcc = doc.accessors[prim.indices]!;
  const iBv = doc.bufferViews[iAcc.bufferView]!;
  const iBase = (iBv.byteOffset ?? 0) + (iAcc.byteOffset ?? 0);
  const { size, chunkSize: cs } = prod.heightfield;
  const origin = -size * 0.5;
  const eps = 1e-3 * cs;
  const xzOf = (vi: number) =>
    [
      bin.getFloat32(pBase + vi * pStride, true),
      bin.getFloat32(pBase + vi * pStride + 8, true),
    ] as const;
  for (let t = 0; t < iAcc.count; t += 3) {
    const pts = [0, 1, 2].map((k) => {
      const bytePos = iBase + (t + k) * (iAcc.componentType === 5123 ? 2 : 4);
      return xzOf(
        iAcc.componentType === 5123 ? bin.getUint16(bytePos, true) : bin.getUint32(bytePos, true),
      );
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

const showcaseWorldDir = path.resolve(__dirname, '../../../../showcase/assets/worlds');
for (const file of [
  'aethelgard_openworld.ashfox',
  'frostspire_basin.ashfox',
  'thornhold_basin.ashfox',
]) {
  const unit = parseWorldSource(fs.readFileSync(path.join(showcaseWorldDir, file), 'utf8'), file);
  const prod = compileTestWorld(unit, SHOWCASE_STRUCTS);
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
        const lu = landUseAt(prod.landUse!, fx, fz);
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
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region slope_hills { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; blend = 12; ruggedness = 0.25; }
  settlement test_hamlet { at = (0, 0); plan = plaza_ring; center = well; buildings { tavern as inn; } }
  scatter unguarded { asset = oak_tree; biome = any; density = 0.8; min_spacing = 4; avoid = [water]; }
}`;
const noAvoidUnit = parseWorldSource(noAvoidSrc, 'noavoid.ashfox');
assertZoningClean(compileTestWorld(noAvoidUnit, { tavern: [14, 16, 12] }), 'noavoid');

console.log('worldzoning tests ok');
