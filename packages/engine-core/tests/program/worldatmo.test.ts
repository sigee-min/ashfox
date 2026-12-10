import * as fs from 'node:fs';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { WORLD_LIGHT_PRESETS } from '../../src/compiler/world/atmoLook';
import { WORLD_ATMO_TUNING } from '../../src/settings';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { isBlockStampedAsset } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { sampleVoxelColumnWater } from '../../src/export/targets/gltf/world/worldColumns';

const worldSource = (atmosphere: string, climate = 'temperate'): string => `ashfox 1
world atmo_probe {
  terrain {
    size = 128u;
    chunk_size = 64u;
    sea_level = 0;
    ocean_floor = -12;
    seed = 9;
    hydrology { rivers = 2; lakes = true; }
  }
  ${atmosphere}
  region core {
    landform = basin;
    at = (0, 0);
    radius = 60;
    elevation = 30;
    climate = ${climate};
    blend = 16;
  }
}`;

const compile = (atmosphere: string, climate?: string) =>
  compileTestWorld(parseWorldSource(worldSource(atmosphere, climate), 'atmo_probe.ashfox'));

const anchorOf = (prod: ReturnType<typeof compile>) =>
  prod.worldState.timeStages.find((s) => s.stage === prod.worldState.defaultStage)!;

// Authored atmosphere is the authority the runtime time stages derive from.
const golden = compile('atmosphere { preset = golden_hour; }');
const twilight = compile('atmosphere { preset = twilight; }');
const tuned = compile(
  'atmosphere { preset = clear_day; sun_elevation = 40deg; sun_azimuth = 180deg; fog_color = #112233; fog_density = 0.004; }',
);
const implicit = compile('');

assert.equal(golden.worldState.defaultStage, 'golden_hour');
assert.equal(tuned.worldState.defaultStage, 'noon');
assert.equal(implicit.worldState.defaultStage, WORLD_LIGHT_PRESETS.clear_day.anchorStage);
assert.notDeepEqual(golden.worldState.timeStages, twilight.worldState.timeStages);
for (const prod of [golden, twilight, tuned, implicit]) {
  const anchor = anchorOf(prod);
  const atmo = prod.source.atmosphere;
  assert.equal(anchor.sunElevationDeg, atmo.sunElevationDeg);
  assert.equal(anchor.fogColor, atmo.fogColor);
  assert.equal(anchor.fogDensity, atmo.fogDensity);
  assert.deepEqual(anchor.ambientRgb, WORLD_LIGHT_PRESETS[atmo.preset].ambientRgb);
}
assert.equal(anchorOf(tuned).fogColor, '#112233');
assert.equal(anchorOf(tuned).sunAzimuthDeg, 180);
// Non-anchor stages follow the authored sun azimuth and fog density.
const dawnOf = (prod: ReturnType<typeof compile>) =>
  prod.worldState.timeStages.find((s) => s.stage === 'dawn')!;
assert.notEqual(dawnOf(tuned).sunAzimuthDeg, dawnOf(implicit).sunAzimuthDeg);
assert.ok(dawnOf(tuned).fogDensity > dawnOf(implicit).fogDensity);
// A stage name has one look: a clear_day world's golden_hour is the golden_hour preset's anchor,
// and a golden_hour world's noon is the clear_day preset's anchor (default azimuth and fog).
const stageOf = (prod: ReturnType<typeof compile>, stage: string) =>
  prod.worldState.timeStages.find((s) => s.stage === stage)!;
assert.deepEqual(stageOf(implicit, 'golden_hour'), anchorOf(golden));
assert.deepEqual(stageOf(golden, 'noon'), anchorOf(implicit));
const rotated = compile('atmosphere { preset = golden_hour; sun_azimuth = 255deg; }');
assert.equal(stageOf(rotated, 'noon').sunAzimuthDeg, stageOf(golden, 'noon').sunAzimuthDeg + 20);
assert.equal(stageOf(rotated, 'noon').skyColor, stageOf(implicit, 'noon').skyColor);

// The manifest carries the same descriptor the runtimes read.
const manifest = JSON.parse(buildWorldGltfBundle(golden).manifestJson) as {
  atmosphere: { alpenglow: number; mieHalo: number };
  worldState: typeof golden.worldState;
};
assert.deepEqual(manifest.worldState, JSON.parse(JSON.stringify(golden.worldState)));
assert.equal(manifest.atmosphere.alpenglow, WORLD_LIGHT_PRESETS.golden_hour.alpenglow);
assert.equal(manifest.atmosphere.mieHalo, WORLD_LIGHT_PRESETS.golden_hour.mieHalo);

// Weather presets ship only for climates the world contains.
assert.deepEqual(
  golden.worldState.weatherPresets.map((w) => w.preset),
  ['clear', 'rain'],
);
assert.deepEqual(
  compile('', 'tundra').worldState.weatherPresets.map((w) => w.preset),
  ['clear', 'snowstorm'],
);

// Water: one column rule decides wetness for the GLB and the QA map; every GLB water quad (chunk
// edges included) covers exactly the cells the QA map draws as water. The GLB water carries no
// band colour (engines shade depth); the bands live only in the QA renders.
const hf = golden.heightfield;
// The QA map shades a column from the same sampler (band -1 = dry).
const bandOfCell = (wx: number, wz: number): number => sampleVoxelColumnWater(golden, wx, wz).band;
const dryProduct = { ...golden, waterfalls: [] };
let wetColumns = 0;
let edgeColumns = 0;
for (const step of [hf.cellSize * 2, hf.cellSize * 4]) {
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const ox = -hf.size * 0.5 + cx * hf.chunkSize;
      const oz = -hf.size * 0.5 + cz * hf.chunkSize;
      const water = buildVoxelRegionMesh(dryProduct, ox, oz, hf.chunkSize, step).water;
      const n = Math.round(hf.chunkSize / step);
      const covered = new Int8Array(n * n).fill(-1);
      for (let t = 0; water && t + 2 < water.indices.length; t += 3) {
        const tri = [water.indices[t]!, water.indices[t + 1]!, water.indices[t + 2]!] as const;
        if (tri.some((v) => water.normals[v * 3 + 1]! < 0.5)) continue;
        for (const v of tri) {
          assert.ok(
            water.colors.slice(v * 4, v * 4 + 4).every((c) => c === 1),
            'water carries no baked band colour',
          );
        }
        const [ax, az] = [water.positions[tri[0] * 3]!, water.positions[tri[0] * 3 + 2]!];
        const [bx, bz] = [water.positions[tri[1] * 3]!, water.positions[tri[1] * 3 + 2]!];
        const [cx, cz] = [water.positions[tri[2] * 3]!, water.positions[tri[2] * 3 + 2]!];
        const lx0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - ox) / step));
        const lx1 = Math.min(n - 1, Math.floor((Math.max(ax, bx, cx) - ox) / step));
        const lz0 = Math.max(0, Math.floor((Math.min(az, bz, cz) - oz) / step));
        const lz1 = Math.min(n - 1, Math.floor((Math.max(az, bz, cz) - oz) / step));
        for (let lz = lz0; lz <= lz1; lz += 1) {
          const pz = oz + (lz + 0.5) * step;
          for (let lx = lx0; lx <= lx1; lx += 1) {
            const px = ox + (lx + 0.5) * step;
            const d0 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
            const d1 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
            const d2 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
            if (!(
              (d0 < -1e-4 || d1 < -1e-4 || d2 < -1e-4) &&
              (d0 > 1e-4 || d1 > 1e-4 || d2 > 1e-4)
            )) {
              covered[lz * n + lx] = 1;
            }
          }
        }
      }
      for (let lz = 0; lz < n; lz += 1) {
        for (let lx = 0; lx < n; lx += 1) {
          const qaBand = bandOfCell(ox + (lx + 0.5) * step, oz + (lz + 0.5) * step);
          assert.equal(covered[lz * n + lx] >= 0, qaBand >= 0, `GLB/QA water at chunk ${cx},${cz}`);
          if (qaBand >= 0) {
            wetColumns += 1;
            if (lx === 0 || lz === 0 || lx === n - 1 || lz === n - 1) edgeColumns += 1;
          }
        }
      }
    }
  }
}
assert.ok(wetColumns > 0 && edgeColumns > 0, 'probe world has water at chunk edges');

// Block-stamped assets resolve only through the tree species and natural family registries.
assert.equal(isBlockStampedAsset('std/wild_bush'), false, 'no regex shrub fallback');
assert.equal(
  isBlockStampedAsset('std/beach_palm'),
  false,
  'trees resolve only via TreeSpeciesMeta',
);
assert.equal(isBlockStampedAsset('std/silver_birch'), true);
assert.equal(isBlockStampedAsset('english_oak'), true);
assert.equal(isBlockStampedAsset('wild_tree'), true);
assert.equal(isBlockStampedAsset('std/granite_boulder'), true);
assert.equal(isBlockStampedAsset('berry_bush'), true);
assert.equal(isBlockStampedAsset('std/sign_post'), false);

// Canonical edge + cameraSpawn metadata are emitted into .world.json without legacy vista wrapper.
{
  const vistaProd = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world vista_probe {
  preview vista { camera = perspective; azimuth = 215; elevation = 18; zoom = 0.85; width = 640; height = 400; }
  terrain { size = 128u; chunk_size = 64u; edge = ocean; seed = 3; }
  region core { landform = continent; at = (0, 0); radius = 50; elevation = 32; climate = temperate; }
}`,
      'vista_probe.ashfox',
    ),
  );
  const vistaManifest = JSON.parse(buildWorldGltfBundle(vistaProd).manifestJson) as {
    edge?: string;
    cameraSpawn?: { position: number[]; target: number[]; fovDeg: number };
    vista?: unknown;
  };
  assert.equal(vistaManifest.edge, 'ocean');
  assert.equal(vistaManifest.vista, undefined);
  assert.ok(Array.isArray(vistaManifest.cameraSpawn?.position));
  assert.ok(Array.isArray(vistaManifest.cameraSpawn?.target));
  assert.equal(vistaProd.source.previews[0]?.name, 'vista');
}

// world_leaf_block MUST be matched by SHADOW_EXCLUDE (0 discard in shadows), while world_scatter casts CSM shadows.
const renderAtmoSrc = fs.readFileSync(
  path.resolve(__dirname, '../../../../library/sdk/three/core/worldAtmo.ts'),
  'utf8',
);
const shadowReMatch = /const SHADOW_EXCLUDE\s*=\s*(\/[^;]+\/i?);/.exec(renderAtmoSrc);
assert.ok(shadowReMatch, 'library/sdk/three/core/worldAtmo.ts defines SHADOW_EXCLUDE');
const shadowExclude = new RegExp(
  shadowReMatch[1]!.slice(1, shadowReMatch[1]!.lastIndexOf('/')),
  'i',
);
assert.equal(shadowExclude.test('scatter_oak_tree world_leaf_block'), true);
assert.equal(shadowExclude.test('scatter_oak_tree world_scatter'), false);
assert.equal(shadowExclude.test('c_0_0_LOD0_flora world_flora_mask'), true);

// Balanced real-time CSM defaults
assert.equal(WORLD_ATMO_TUNING.csmCascades, 2);
assert.equal(WORLD_ATMO_TUNING.csmMaxFar, 145);
assert.equal(WORLD_ATMO_TUNING.csmShadowMapSize, 1024);

console.log('world atmosphere authority tests ok');
