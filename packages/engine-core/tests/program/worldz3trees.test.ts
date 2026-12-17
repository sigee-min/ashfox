import { testLayer } from '../support/atlas';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as THREE from 'three';
import type { WorldProduct, WorldScatterInstance } from '../../src/compiler/world/contract';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { barkBlocks as TREE_BARK_BLOCKS } from '../support/blocks';

import {
  clearVoxelLocal,
  getLayerWorld,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { attenuateSkyLightUnderLeaves } from '../../src/export/targets/gltf/world/worldLeafBlocks';

import { planTreeStamp } from '../../src/compiler/world/treeStamp';
import { stampWorldTrees } from '../../src/export/targets/gltf/world/worldTreeStamp';
import { propagateVolumeSkyLight } from '../../src/export/targets/gltf/world/worldVolPyramid';
import { parseWorldSource } from '../../src/project/world';
import { compileWorldBundleParallel } from '../../../asset-build/src/node/worldChunkPool';
import { disposeGlbTree } from '../../../render-core/src/glbLoad';
import { ALL_TREE_IMPORTS, NATURAL_PROP_IMPORTS, compileTestWorld } from '../support/world';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const parseGlbJson = (glb: Uint8Array) => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const len = dv.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len))) as {
    nodes: {
      name?: string;
      extras?: { ashfoxRole?: string; ashfoxTier?: number };
    }[];
    meshes: { name?: string }[];
    materials: { name?: string }[];
    images: { uri?: string }[];
  };
};

// 1. Verify strict Z^3 integer block-center snapping, cardinal 90° rotation, and scale === 1.
const SNAP_SRC = `ashfox 1
world z3_snap_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/trees/silver_birch.ashfox" as silver_birch;
${NATURAL_PROP_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 31; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 90; elevation = 16; climate = temperate; blend = 0; }
  scatter oaks { asset = english_oak; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
  scatter pines { asset = scots_pine; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
  scatter birches { asset = silver_birch; biome = any; density = 0.2; min_spacing = 8; avoid = [settlements]; }
  scatter rocks { asset = granite_boulder; biome = any; density = 0.2; min_spacing = 8; avoid = []; }
  scatter logs { asset = oak_log; biome = any; density = 0.2; min_spacing = 8; avoid = []; }
}`;

const snapProd = compileTestWorld(parseWorldSource(SNAP_SRC, 'z3_snap_probe.ashfox'));
assert.ok(snapProd.scatters.length >= 20, 'expected >= 20 snapped scatter placements');
const rotSeen = new Set<number>();
for (const sc of snapProd.scatters) {
  const [x, y, z] = sc.position;
  assert.equal(x - Math.floor(x), 0.5, `x=${x} must snap to block center`);
  assert.equal(z - Math.floor(z), 0.5, `z=${z} must snap to block center`);
  assert.equal(Number.isInteger(y), true, `y=${y} must be integer ground elevation`);
  assert.equal(sc.scale, 1, `${sc.asset} must lock scale = 1`);
  const step = Math.round(sc.rotationY / (Math.PI * 0.5));
  assert.ok(
    Math.abs(sc.rotationY - step * Math.PI * 0.5) < 1e-6 && step >= 0 && step < 4,
    `rotationY=${sc.rotationY} must be cardinal 90 deg`,
  );
  rotSeen.add(step);
}
assert.equal(rotSeen.size, 4, 'all 4 cardinal rotations (0, 90, 180, 270 deg) observed');

// 2. K=4 (2x2) multi-chunk boundary-straddling test (128x128, chunkSize=64, borders at x=0, z=0).
const BASE_2X2_SRC = `ashfox 1
world z3_boundary_2x2 {
${ALL_TREE_IMPORTS}
${NATURAL_PROP_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 128; elevation = 16; climate = temperate; blend = 0; }
}`;

const base2x2 = compileTestWorld(parseWorldSource(BASE_2X2_SRC, 'z3_boundary_2x2.ashfox'));
const groundAt = (wx: number, wz: number): number =>
  sampleVoxelColumnElevation(
    base2x2.heightfield.heights,
    base2x2.heightfield.gridSize,
    base2x2.heightfield.size,
    base2x2.heightfield.chunkSize,
    wx,
    wz,
  );
const oak0Y = groundAt(-0.5, -24.5);
const pine90Y = groundAt(0.5, -12.5);
const birch180Y = groundAt(-20.5, -0.5);
const boundaryScatters: readonly WorldScatterInstance[] = [
  // Straddling X=0 seam (between c_0_0 & c_1_0) across all 4 cardinal rotations:
  {
    scatterName: 'oak0',
    asset: 'english_oak',
    position: [-0.5, oak0Y, -24.5],
    rotationY: 0,
    scale: 1,
    biome: 'temperate_grass',
  },
  {
    scatterName: 'pine90',
    asset: 'scots_pine',
    position: [0.5, pine90Y, -12.5],
    rotationY: Math.PI * 0.5,
    scale: 1,
    biome: 'temperate_grass',
  },
  // Straddling Z=0 seam (between c_0_0 & c_0_1):
  {
    scatterName: 'birch180',
    asset: 'silver_birch',
    position: [-20.5, birch180Y, -0.5],
    rotationY: Math.PI,
    scale: 1,
    biome: 'temperate_grass',
  },
  {
    scatterName: 'oak270',
    asset: 'english_oak',
    position: [20.5, groundAt(20.5, 0.5), 0.5],
    rotationY: Math.PI * 1.5,
    scale: 1,
    biome: 'temperate_grass',
  },
  // Straddling (0, 0) 4-chunk corner:
  {
    scatterName: 'corner_oak',
    asset: 'english_oak',
    position: [-0.5, groundAt(-0.5, -0.5), -0.5],
    rotationY: 0,
    scale: 1,
    biome: 'temperate_grass',
  },
  // Boundary-straddling rock & fallen log:
  {
    scatterName: 'seam_rock',
    asset: 'granite_boulder',
    position: [-0.5, groundAt(-0.5, 20.5), 20.5],
    rotationY: Math.PI * 0.5,
    scale: 1,
    biome: 'temperate_grass',
  },
  {
    scatterName: 'seam_log',
    asset: 'oak_log',
    position: [0.5, groundAt(0.5, 30.5), 30.5],
    rotationY: 0,
    scale: 1,
    biome: 'temperate_grass',
  },
];
const boundaryProd: WorldProduct = { ...base2x2, scatters: boundaryScatters };

// Verify terrain root fusion (dirt under trunk), cross-chunk stamping, and canopy sky attenuation.
const buildStampedVol = (ox: number, oz: number) => {
  const scratch = ensureChunkColumnScratch(null, 66 * 66);
  fillChunkColumnScratch(boundaryProd, ox, oz, 1, 64, scratch);
  const vol = buildChunkVoxelVolume(boundaryProd, scratch, ox, oz, 64, 1);
  const lv = stampWorldTrees(vol, boundaryProd, scratch);
  propagateVolumeSkyLight(vol, boundaryProd);
  attenuateSkyLightUnderLeaves(vol, lv);
  return { vol, lv };
};

const c00 = buildStampedVol(-64, -64);
const c10 = buildStampedVol(0, -64);
const c01 = buildStampedVol(-64, 0);
const c11 = buildStampedVol(0, 0);

// Catalog trees emit continuous tapered wood meshes (no live bark voxels stamped into ChunkVoxelVolume).
const CATALOG_BARK = new Set(TREE_BARK_BLOCKS.map((b) => testLayer(b.side)));
const trunkChecks = [
  [c00, 'english_oak', -1, oak0Y, -25],
  [c10, 'scots_pine', 0, pine90Y, -13],
  [c00, 'silver_birch', -21, birch180Y, -1],
] as const;
for (const [chunk, asset, wx, wy, wz] of trunkChecks) {
  const plan = planTreeStamp(boundaryProd, asset, wx, wz);
  assert.ok(plan && plan.variant.hierarchy, `${asset} resolves to a hierarchy tree plan`);
  const got = getLayerWorld(chunk.vol, wx, wy, wz);
  assert.equal(
    CATALOG_BARK.has(got),
    false,
    `${asset} must not stamp live bark voxel into terrain`,
  );
}

// Canopy shade projects across chunk boundaries into all 4 chunks for dappled terrain skylight.
assert.ok(c00.lv.count > 20, 'c_0_0 receives boundary oak/birch/corner shade');
assert.ok(c10.lv.count > 20, 'c_1_0 receives boundary oak/pine/corner shade across x=0');
assert.ok(c01.lv.count > 10, 'c_0_1 receives boundary birch/corner shade across z=0');
assert.ok(c11.lv.count > 10, 'c_1_1 receives boundary oak/corner shade across x=0,z=0');

// Canopy skylight attenuation: ground under oak0 canopy is darker than open sunlit meadow at (-40, -40).
const skyAt = (v: typeof c00.vol, wx: number, wy: number, wz: number): number => {
  const px = wx - v.originX + 1;
  const pz = wz - v.originZ + 1;
  const ly = wy - v.minY;
  return v.skyLight[(pz * v.stride + px) * v.height + ly]!;
};
const openSky = skyAt(c00.vol, -40, groundAt(-39.5, -39.5), -40);
const shadeSky = skyAt(c00.vol, -2, groundAt(-1.5, -24.5), -25);
assert.ok(
  shadeSky < openSky - 20,
  `canopy shade (${shadeSky}) must darken vs open sky (${openSky})`,
);

// P2 regression: underground cave cells (< 96 or below solid ground) must NEVER be brightened by canopy shade.
const caveVol = buildChunkVoxelVolume(
  boundaryProd,
  (() => {
    const s = ensureChunkColumnScratch(null, 66 * 66);
    fillChunkColumnScratch(boundaryProd, -64, -64, 1, 64, s);
    return s;
  })(),
  -64,
  -64,
  64,
  1,
);
const caveLv = stampWorldTrees(caveVol, boundaryProd);
propagateVolumeSkyLight(caveVol, boundaryProd);
// Probe the first column under oak0's canopy that holds leaves but no catalog bark at all.
const shadedOpenColumn = (): readonly [number, number] => {
  for (let r = 2; r <= 8; r += 1) {
    for (const [dx, dz] of [
      [-r, 0],
      [r, 0],
      [0, -r],
      [0, r],
    ] as const) {
      const [wx, wz] = [-1 + dx, -25 + dz];
      const px = wx - caveVol.originX + 1;
      const pz = wz - caveVol.originZ + 1;
      const base = (pz * caveVol.stride + px) * caveVol.height;
      let [leaf, bark] = [false, false];
      for (let ly = 0; ly < caveVol.height; ly += 1) {
        leaf ||= caveLv.cells[base + ly]! > 0;
        bark ||= CATALOG_BARK.has(caveVol.layers[base + ly]! - 1);
      }
      if (leaf && !bark) return [wx, wz];
    }
  }
  throw new Error('oak0 canopy shades no bark-free column');
};
const [caveX, caveZ] = shadedOpenColumn();
const surfY = groundAt(caveX + 0.5, caveZ + 0.5);
const caveLowY = surfY - 3;
const caveHighY = surfY - 2;
clearVoxelLocal(caveVol, caveX - caveVol.originX, caveLowY - caveVol.minY, caveZ - caveVol.originZ);
clearVoxelLocal(
  caveVol,
  caveX - caveVol.originX,
  caveHighY - caveVol.minY,
  caveZ - caveVol.originZ,
);
const skyIdx = (wx: number, wy: number, wz: number): number =>
  ((wz - caveVol.originZ + 1) * caveVol.stride + (wx - caveVol.originX + 1)) * caveVol.height +
  (wy - caveVol.minY);
caveVol.skyLight[skyIdx(caveX, caveLowY, caveZ)] = 56;
caveVol.skyLight[skyIdx(caveX, caveHighY, caveZ)] = 120;
// Also seed an open-air dark overhang cell directly beneath canopy leaves (no solid terrain above it).
caveVol.skyLight[skyIdx(caveX, surfY, caveZ)] = 56;
attenuateSkyLightUnderLeaves(caveVol, caveLv);
assert.equal(
  caveVol.skyLight[skyIdx(caveX, caveLowY, caveZ)],
  56,
  'underground cave cell (56) beneath solid terrain must never brighten',
);
assert.equal(
  caveVol.skyLight[skyIdx(caveX, caveHighY, caveZ)],
  120,
  'underground cave cell (120) beneath solid terrain must not be attenuated through solid rock',
);
assert.equal(
  caveVol.skyLight[skyIdx(caveX, surfY, caveZ)],
  56,
  'dark open-air cell (56 < 96) directly beneath leaves must never brighten to 96',
);

// P1 regression: nature POIs (e.g. english_oak, granite_boulder) and field_hedge props stamp into ChunkVoxelVolume & leaves.
const poiWorldSrc = `ashfox 1
world z3_nature_poi {
  import "../structures/trees/english_oak.ashfox" as english_oak;
${NATURAL_PROP_IMPORTS}
  terrain { size = 64u; chunk_size = 64u; seed = 11; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 64; elevation = 14; climate = temperate; blend = 0; }
  poi sacred_oak { asset = english_oak; at = (7.5, 11.5); facing = east; scale = 1; }
  poi moss_rock { asset = granite_boulder; at = (-9.5, 11.5); facing = north; scale = 1; }
}`;
const poiProdBase = compileTestWorld(parseWorldSource(poiWorldSrc, 'z3_nature_poi.ashfox'));
const hedgeGroundY = sampleVoxelColumnElevation(
  poiProdBase.heightfield.heights,
  poiProdBase.heightfield.gridSize,
  poiProdBase.heightfield.size,
  poiProdBase.heightfield.chunkSize,
  -14.5,
  -14.5,
);
const poiProd: WorldProduct = {
  ...poiProdBase,
  settlements: [
    ...poiProdBase.settlements,
    {
      name: 'hedge_hamlet',
      at: [-14, -14],
      radius: 8,
      safeZone: 10,
      padElevation: hedgeGroundY,
      placements: [],
      village: {
        plan: 'main_street',
        center: 'none',
        dressing: 'low',
        plazaCenter: [-14, -14],
        plazaRadius: 3,
        plazaElevation: hedgeGroundY,
        lanes: [],
        plinths: [],
        exclusionMasks: [],
        props: [
          {
            id: 'hedge_0',
            kind: 'hedge',
            asset: 'field_hedge',
            position: [-14.5, hedgeGroundY, -14.5],
            facingDeg: 0,
            scale: 1,
          },
        ],
      },
    },
  ],
};
const poiScratch = ensureChunkColumnScratch(null, 66 * 66);
fillChunkColumnScratch(poiProd, -32, -32, 1, 64, poiScratch);
const poiVol = buildChunkVoxelVolume(poiProd, poiScratch, -32, -32, 64, 1);
const poiLv = stampWorldTrees(poiVol, poiProd, poiScratch);
const oakPoi = poiProd.pois.find((p) => p.asset === 'english_oak')!;
const oakPoiY = Math.round(oakPoi.position[1]);
assert.equal(
  CATALOG_BARK.has(
    getLayerWorld(poiVol, Math.floor(oakPoi.position[0]), oakPoiY, Math.floor(oakPoi.position[2])),
  ),
  false,
  'nature POI english_oak does not stamp live bark voxels into ChunkVoxelVolume',
);
assert.ok(
  poiLv.count >= 20,
  `nature POI english_oak shade + field_hedge populate ChunkLeafVolume (got ${poiLv.count})`,
);
const hedgeIdx =
  ((-15 - poiLv.originZ + 1) * poiLv.stride + (-15 - poiLv.originX + 1)) * poiLv.height +
  (hedgeGroundY - poiLv.minY);
assert.ok(poiLv.cells[hedgeIdx]! > 0, 'field_hedge prop must stamp into ChunkLeafVolume');
const poiBundle = buildWorldGltfBundle(poiProd);
const poiDoc = parseGlbJson(poiBundle.chunks[0]!.glbBytes);
assert.ok(
  poiDoc.materials.some((m) => m.name === 'world_leaf_block'),
  'nature POI english_oak chunk GLB must emit world_leaf_block material',
);
assert.equal(
  poiDoc.materials.some((m) => m.name === 'world_scatter'),
  false,
  'nature-only POI chunk must not emit legacy world_scatter material',
);

// 3. Full K=4 bundle + parallel cold vs warm determinism + 0 world_scatter/shoot_* leftovers + disposal.
const runAsyncChecks = async (): Promise<void> => {
  const serial = buildWorldGltfBundle(boundaryProd);
  const coldParallel = await compileWorldBundleParallel(boundaryProd, {
    maxWorkers: 2,
  });
  const warmParallel = await compileWorldBundleParallel(boundaryProd, {
    maxWorkers: 2,
  });

  assert.equal(serial.chunks.length, 4);
  assert.equal(
    coldParallel.manifestJson,
    serial.manifestJson,
    'cold parallel manifest matches serial',
  );
  assert.equal(
    warmParallel.manifestJson,
    serial.manifestJson,
    'warm parallel manifest matches serial',
  );
  const manifest = JSON.parse(serial.manifestJson) as {
    textureFiles: string[];
  };
  assert.ok(!manifest.textureFiles.includes('chunks/textures/leaf_base.png'));
  assert.equal(
    manifest.textureFiles.some((f) => f.includes('shoot')),
    false,
    'zero shoot_* entries in .world.json textureFiles',
  );

  for (let i = 0; i < 4; i += 1) {
    const sHash = sha256(serial.chunks[i]!.glbBytes);
    assert.equal(
      sha256(coldParallel.chunks[i]!.glbBytes),
      sHash,
      `chunk ${i} cold parallel parity`,
    );
    assert.equal(
      sha256(warmParallel.chunks[i]!.glbBytes),
      sHash,
      `chunk ${i} warm parallel parity`,
    );
    const doc = parseGlbJson(serial.chunks[i]!.glbBytes);
    assert.equal(
      doc.materials.some((m) => m.name === 'world_scatter'),
      false,
      `chunk ${i} must have 0 world_scatter materials`,
    );
    assert.equal(
      doc.images.some((im) => im.uri?.includes('shoot')),
      false,
      `chunk ${i} must have 0 shoot_* image URIs`,
    );
    // Chunks 0 (-64,-64), 1 (0,-64), and 3 (0,0) own tree trunks; chunk 2 (-64,0) holds only a rock
    // so trunk-chunk atomic ownership emits zero split-crown duplicates into chunk 2.
    if (i !== 2) {
      assert.ok(
        doc.materials.some((m) => m.name === 'world_leaf_block'),
        `chunk ${i} must emit world_leaf_block material`,
      );
      const leafTiers = new Set(
        doc.nodes
          .filter((n) => n.extras?.ashfoxRole === 'leaf_shell')
          .map((n) => n.extras?.ashfoxTier),
      );
      assert.ok(
        leafTiers.has(0) && leafTiers.has(1) && leafTiers.has(2),
        `chunk ${i} must emit LOD0, LOD1, and LOD2 leaf shells`,
      );
      const woodNodes = doc.nodes.filter((n) => n.name?.endsWith('_wood'));
      assert.ok(
        woodNodes.length >= 3,
        `chunk ${i} must emit tapered tree wood across LOD0, LOD1, and LOD2`,
      );
    } else {
      assert.equal(
        doc.nodes.filter((n) => n.extras?.ashfoxRole === 'leaf_shell').length,
        0,
        'trunkless chunk 2 emits zero split-crown duplicates',
      );
    }
  }

  // 4. Leak-free disposeGlbTree verification on Three scene containing terrain + world_leaf_block.
  const root = new THREE.Group();
  let [geoDisposed, matDisposed, texDisposed] = [0, 0, 0];
  const makeTracked = (name: string) => {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const origGeo = geo.dispose.bind(geo);
    geo.dispose = () => {
      geoDisposed += 1;
      origGeo();
    };
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const origTex = tex.dispose.bind(tex);
    tex.dispose = () => {
      texDisposed += 1;
      origTex();
    };
    const mat = new THREE.MeshStandardMaterial({ name, map: tex });
    const origMat = mat.dispose.bind(mat);
    mat.dispose = () => {
      matDisposed += 1;
      origMat();
    };
    return new THREE.Mesh(geo, mat);
  };
  root.add(makeTracked('world_voxel_terrain_pbr'), makeTracked('world_leaf_block'));
  disposeGlbTree(root);
  assert.equal(geoDisposed, 2, 'all geometries disposed');
  assert.equal(matDisposed, 2, 'all materials disposed');
  assert.equal(texDisposed, 2, 'all textures disposed');

  console.log(
    'worldz3trees: K=4 multi-chunk Z3 trees, root fusion, parallel determinism, and disposal verified',
  );
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runAsyncChecks();
if (Array.isArray(bucket)) bucket.push(pending);
else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
