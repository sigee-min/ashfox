import { testGrowth } from '../support/fixtures';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { createAshfoxWorldAtmosphere } from '../../../../packages/library/sdk/three/adapters/v185';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { isBlockStampedAsset } from '../../src/export/targets/gltf/world/worldTreeIndex';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { sampleVoxelColumnWater } from '../../src/export/targets/gltf/world/worldColumns';

const worldSource = (look: string, climate = 'temperate'): string => `ashfox 1
world atmo_probe {
  terrain {
    size = 128u;
    chunk_size = 64u;
    sea_level = 0;
    ocean_floor = -12;
    seed = 9;
    hydrology { rivers = 2; lakes = true; }
  }
  ${look}
  region core {
    landform = basin;
    at = (0, 0);
    radius = 60;
    elevation = 30;
    climate = ${climate};
    blend = 16;
  }
}`;

const compile = (look: string, climate?: string) =>
  compileTestWorld(parseWorldSource(worldSource(look, climate), 'atmo_probe.ashfox'));

const anchorOf = (prod: ReturnType<typeof compile>) =>
  prod.worldState.timeStages.find((s) => s.stage === prod.worldState.defaultStage)!;

// The resolved look is the authority the runtime time stages derive from.
const golden = compile('look { preset = golden_hour; }');
const moonlit = compile('look { preset = moonlit_lantern; }');
const tuned = compile(
  'look { preset = sunlit_voxel; sun_elevation = 40deg; sun_azimuth = 180deg; fog_color = #112233; fog_density = 0.004; }',
);
const implicit = compile('');

assert.equal(golden.worldState.defaultStage, 'golden_hour');
assert.equal(moonlit.worldState.defaultStage, 'night');
assert.equal(tuned.worldState.defaultStage, 'noon');
assert.equal(implicit.look.preset, 'sunlit_voxel');
assert.equal(implicit.worldState.defaultStage, implicit.look.anchorStage);
assert.notDeepEqual(anchorOf(golden), anchorOf(moonlit));
for (const prod of [golden, moonlit, tuned, implicit]) {
  const anchor = anchorOf(prod);
  const { look } = prod;
  assert.equal(anchor.sunElevationDeg, look.sun.elevationDeg);
  assert.equal(anchor.fogColor, look.fog.color);
  assert.equal(anchor.fogDensity, look.fog.density);
  assert.deepEqual(anchor.ambientRgb, look.bounce.ambientRgb);
}
assert.equal(anchorOf(tuned).fogColor, '#112233');
assert.equal(anchorOf(tuned).sunAzimuthDeg, 180);
// Non-anchor stages follow the authored sun azimuth and fog density.
const dawnOf = (prod: ReturnType<typeof compile>) =>
  prod.worldState.timeStages.find((s) => s.stage === 'dawn')!;
assert.notEqual(dawnOf(tuned).sunAzimuthDeg, dawnOf(implicit).sunAzimuthDeg);
assert.ok(dawnOf(tuned).fogDensity > dawnOf(implicit).fogDensity);
// A stage name has one canonical look: a noon-anchored world's golden_hour is the default
// golden_hour preset's anchor, and a golden_hour world's noon is the canonical noon stage.
const stageOf = (prod: ReturnType<typeof compile>, stage: string) =>
  prod.worldState.timeStages.find((s) => s.stage === stage)!;
assert.deepEqual(stageOf(implicit, 'golden_hour'), anchorOf(golden));
assert.deepEqual(stageOf(golden, 'noon'), {
  stage: 'noon',
  sunElevationDeg: 52,
  sunAzimuthDeg: 210,
  skyColor: '#4880ca',
  horizonColor: '#cfe4f7',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.88, 0.91, 0.96],
});
const rotated = compile('look { preset = golden_hour; sun_azimuth = 255deg; }');
assert.equal(stageOf(rotated, 'noon').sunAzimuthDeg, stageOf(golden, 'noon').sunAzimuthDeg + 20);
assert.equal(stageOf(rotated, 'noon').skyColor, stageOf(golden, 'noon').skyColor);

// The manifest carries the same descriptor the runtimes read.
const manifest = JSON.parse(buildWorldGltfBundle(golden).manifestJson) as {
  atmosphere: { alpenglow: number; mieHalo: number };
  worldState: typeof golden.worldState;
};
assert.deepEqual(manifest.worldState, JSON.parse(JSON.stringify(golden.worldState)));
assert.equal(manifest.atmosphere.alpenglow, 0.85);
assert.equal(manifest.atmosphere.mieHalo, 0.72);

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
assert.equal(isBlockStampedAsset(testGrowth, 'std/wild_bush'), false, 'no regex shrub fallback');
assert.equal(
  isBlockStampedAsset(testGrowth, 'std/beach_palm'),
  false,
  'trees resolve only via TreeSpeciesMeta',
);
assert.equal(isBlockStampedAsset(testGrowth, 'std/silver_birch'), true);
assert.equal(isBlockStampedAsset(testGrowth, 'english_oak'), true);
assert.equal(isBlockStampedAsset(testGrowth, 'wild_tree'), true);
assert.equal(isBlockStampedAsset(testGrowth, 'std/granite_boulder'), true);
assert.equal(isBlockStampedAsset(testGrowth, 'berry_bush'), true);
assert.equal(isBlockStampedAsset(testGrowth, 'std/sign_post'), false);

// Canonical edge + cameraSpawn metadata are emitted into .world.json without legacy vista wrapper.
{
  const vistaProd = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world vista_probe {
  preview vista { camera = perspective; azimuth = 215; elevation = 18; zoom = 0.85; size = (640, 400); }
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

// Runtime shadow casting: LOD0/LOD1 tree canopies and solid scatter cast shadows; water, ground
// flora, VFX, sky, canopy mist, horizon impostors, and LOD2 remain excluded.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  scene.add(root);
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mkMesh = (
    name: string,
    mat: THREE.Material,
    userData: Record<string, unknown> = {},
    parent: THREE.Object3D = root,
  ) => {
    const m = new THREE.Mesh(geo, mat);
    m.name = name;
    Object.assign(m.userData, userData);
    parent.add(m);
    return m;
  };
  const leafMat = new THREE.MeshStandardMaterial({ name: 'world_leaf_block', alphaTest: 0.5 });
  const leafLod0 = mkMesh('c_0_0_LOD0_leaves', leafMat, {
    ashfoxTier: 0,
    ashfoxRole: 'leaf_shell',
    ashfoxCastShadow: true,
  });
  const leafLod1 = mkMesh('c_0_0_LOD1_leaves', leafMat, {
    ashfoxTier: 1,
    ashfoxRole: 'leaf_shell',
    ashfoxCastShadow: true,
  });
  const leafLod2 = mkMesh('c_0_0_LOD2_leaves', leafMat, {
    ashfoxTier: 2,
    ashfoxRole: 'leaf_shell',
    ashfoxCastShadow: false,
  });
  const leafRoleOnlyLod0 = mkMesh('c_0_0_role_leaves', leafMat, {
    ashfoxTier: 0,
    ashfoxRole: 'leaf_shell',
  });
  const scatter = mkMesh('scatter_oak', new THREE.MeshStandardMaterial({ name: 'world_scatter' }), {
    ashfoxRole: 'scatter_solid',
  });
  const groundFlora = mkMesh(
    'c_0_0_LOD0_flora',
    new THREE.MeshStandardMaterial({ name: 'world_flora_mask', alphaTest: 0.5 }),
    { ashfoxRole: 'flora_ground', ashfoxCastShadow: false },
  );
  const water = mkMesh(
    'c_0_0_LOD0_water',
    new THREE.MeshStandardMaterial({ name: 'world_water' }),
    {
      ashfoxRole: 'water',
      ashfoxCastShadow: false,
    },
  );
  const vfxAdd = mkMesh(
    'firefly_vfx',
    new THREE.MeshBasicMaterial({ blending: THREE.AdditiveBlending }),
  );
  const vfxTrans = mkMesh(
    'smoke_vfx',
    new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, opacity: 1 }),
  );
  const horizonGroup = new THREE.Group();
  horizonGroup.name = 'world_horizon';
  horizonGroup.userData.ashfoxRole = 'horizon';
  root.add(horizonGroup);
  const horizonMesh = mkMesh('horizon_ring', new THREE.MeshStandardMaterial(), {}, horizonGroup);
  const mistGroup = new THREE.Group();
  mistGroup.name = 'world_canopy';
  mistGroup.userData.ashfoxRole = 'canopy_mist';
  mistGroup.userData.ashfoxCastShadow = false;
  root.add(mistGroup);
  const mistMesh = mkMesh('valley_mist', new THREE.MeshStandardMaterial(), {}, mistGroup);
  const skyMesh = mkMesh('sky_dome', new THREE.MeshBasicMaterial({ name: 'world_sky' }));

  const atmo = createAshfoxWorldAtmosphere(scene);
  atmo.attach(root);

  assert.equal(leafLod0.castShadow, true, 'LOD0 leaf_shell casts shadows');
  assert.equal(leafLod1.castShadow, true, 'LOD1 leaf_shell casts shadows');
  assert.equal(leafRoleOnlyLod0.castShadow, true, 'LOD0 leaf_shell role casts shadows');
  assert.equal(scatter.castShadow, true, 'solid scatter casts shadows');
  assert.equal(leafLod2.castShadow, false, 'LOD2 leaf_shell excluded from shadows');
  assert.equal(groundFlora.castShadow, false, 'ground flora excluded from shadows');
  assert.equal(water.castShadow, false, 'water excluded from shadows');
  assert.equal(vfxAdd.castShadow, false, 'additive VFX excluded from shadows');
  assert.equal(
    vfxTrans.castShadow,
    false,
    'transparent depthWrite=false VFX excluded from shadows',
  );
  assert.equal(horizonMesh.castShadow, false, 'distant horizon impostor excluded from shadows');
  assert.equal(mistMesh.castShadow, false, 'canopy valley mist excluded from shadows');
  assert.equal(skyMesh.castShadow, false, 'sky excluded from shadows');
  atmo.dispose();
  geo.dispose();
}

// Balanced real-time CSM defaults (owned by LOOK_QUALITY_TIERS)
assert.equal(LOOK_QUALITY_TIERS.balanced.csmCascades, 2);
assert.equal(LOOK_QUALITY_TIERS.balanced.csmMaxFar, 145);
assert.equal(LOOK_QUALITY_TIERS.balanced.csmMapSize, 1024);

console.log('world atmosphere authority tests ok');
