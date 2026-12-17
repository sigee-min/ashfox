import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  bindChunkFloraMeshes,
  floraDepthMaterialCacheSize,
  releaseFloraDepthMaterials,
} from '../../../library/sdk/three/adapters/v185';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  evaluateGlbPerformance,
  parseStructureSource,
} from '../../src';
import { emitCrownClusterMesh } from '../../src/compiler/structure/tree/crownMesh';
import { extractStructureCrownLobes } from '../../src/compiler/structure/tree/crownLobes';
import { getLayerLocal } from '../../src/export/targets/gltf/world/worldChunkVolume';
import {
  buildVoxelRegionMesh,
  coarsePipeline,
} from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { parseGlb } from '../program/blockglb';
import { testStructureCatalog } from '../support/look';
import { compileTestWorld } from '../support/world';

const TREE_SRC = `ashfox 1
structure crown_probe {
  traits { tags = [tree, forest, oak]; }
  size = (11b, 14b, 11b);
  origin_y = -2;
  outputs = [glb, java_structure];
  palette {
    bark = oak_log;
    leaf = oak_leaves;
  }
  limb { from = (5b, -2b, 5b); to = (5b, 8b, 5b); radius = 0.52; end_radius = 0.22; block = bark; }
  canopy { at = (5b, 9b, 5b); radii = (3, 2, 3); block = leaf; density = 86; hollow = 24; }
  canopy { at = (3b, 8b, 5b); radii = (2, 2, 2); block = leaf; density = 82; hollow = 26; }
}`;

// 1. Standalone structure extracts seeded CrownLobe records and exports LOD0/LOD1/LOD2 cluster cards (no cube fallback).
{
  const file = 'crown_probe.ashfox';
  const unit = parseStructureSource(TREE_SRC, file);
  const product = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, unit]]),
    {},
    () => file,
  );
  const lobes = extractStructureCrownLobes(product.grid);
  assert.equal(lobes.length, 2, 'authored canopy ops produce two CrownLobe records');
  for (const lobe of lobes) {
    assert.equal(lobe.species, 'oak_leaves');
    assert.equal(lobe.orientation.length, 4);
    assert.ok(
      lobe.extent.every((v) => v > 0.9),
      'positive lobe extent',
    );
  }
  const glb = buildStructureGlbBytes(product, { includeLods: true });
  const glbRepeat = buildStructureGlbBytes(product, { includeLods: true });
  assert.deepEqual(glb, glbRepeat, 'standalone tree GLB is byte-deterministic');
  const { doc } = parseGlb(glb);
  const leafBatchTris = (batches: readonly { isFoliage?: boolean; indices: readonly number[] }[]) =>
    batches.filter((b) => b.isFoliage).reduce((sum, b) => sum + b.indices.length / 3, 0);
  const leafLod0 = leafBatchTris(product.bakedMesh.batches);
  const leafLod1 = leafBatchTris(product.lodLevels!.lod1.batches);
  const leafLod2 = leafBatchTris(product.lodLevels!.lod2.batches);
  assert.ok(
    leafLod0 > leafLod1 && leafLod1 >= leafLod2 && leafLod2 > 0,
    `standalone leaf LOD reduction (${leafLod0} > ${leafLod1} >= ${leafLod2})`,
  );
  const perf = evaluateGlbPerformance(glb, 'tree');
  assert.equal(perf.metrics.lod2DrawCalls, 1, 'standalone tree LOD2 stays single draw call');
  assert.ok(
    perf.metrics.triangles > perf.metrics.lod1Triangles &&
      perf.metrics.lod1Triangles > perf.metrics.lod2Triangles,
    `standalone tree total LOD reduction (${perf.metrics.triangles} > ${perf.metrics.lod1Triangles} > ${perf.metrics.lod2Triangles})`,
  );
  const rawNodes = doc.nodes as readonly {
    readonly name?: string;
    readonly mesh?: number;
    readonly extras?: { readonly ashfoxRole?: string };
  }[];
  const rawMaterials = (doc.materials ?? []) as readonly {
    readonly name?: string;
    readonly normalTexture?: unknown;
  }[];
  const leafNodes = rawNodes.filter((n) => n.extras?.ashfoxRole === 'leaf_shell');
  assert.equal(leafNodes.length, 3, 'standalone tree emits leaf_shell across LOD0, LOD1, and LOD2');
  for (const n of leafNodes) {
    const prim = doc.meshes[n.mesh!]!.primitives[0]!;
    assert.ok(prim.attributes.TEXCOORD_1 !== undefined, `${n.name} carries wind uv1`);
    assert.ok(prim.attributes.TANGENT !== undefined, `${n.name} carries normal-map tangents`);
    const mat = rawMaterials[prim.material!]!;
    assert.equal(mat.name, 'world_leaf_block');
    assert.ok(mat.normalTexture !== undefined, 'standalone leaf material binds normal map');
  }
}

// 2. Bounded seeded tree & lobe color variation stays coherent and repeatable through emitCrownClusterMesh.
{
  const makeLobe = (treeId: number, lobeIndex: number) => ({
    center: [0, 8, 0] as const,
    extent: [2.4, 2.0, 2.4] as const,
    orientation: [0, 0, 0, 1] as const,
    species: 'oak_leaves',
    treeId,
    lobeIndex,
    baseY: 0,
    density: 0.85,
    droopM: 0,
  });
  const opts = {
    lod: 0 as const,
    colorChannels: 3 as const,
    resolveSpecies: () => ({
      rect: [0, 0, 0.25, 0.25] as const,
      meanLinearRgb: [0.09, 0.24, 0.04] as const,
    }),
  };
  const a0 = emitCrownClusterMesh([makeLobe(1001, 0)], opts)!;
  const a0Repeat = emitCrownClusterMesh([makeLobe(1001, 0)], opts)!;
  const b0 = emitCrownClusterMesh([makeLobe(2002, 0)], opts)!;
  assert.deepEqual(
    Array.from(a0.colors.values),
    Array.from(a0Repeat.colors.values),
    'color tint is seed-repeatable',
  );
  assert.notDeepEqual(
    Array.from(a0.colors.values),
    Array.from(b0.colors.values),
    'different trees derive distinct seeded tints',
  );
  for (const mesh of [a0, b0]) {
    for (let i = 0; i < mesh.colors.values.length; i += 1) {
      const c = mesh.colors.values[i]!;
      assert.ok(c >= 0.2 && c <= 1, `bounded in-range vertex color ${c}`);
    }
  }
}

// 3. Chunk seam ownership: a tree straddling x=0 assigns every lobe to exactly one chunk with zero duplicate vertices.
{
  const worldSrc = `ashfox 1
world seam_ownership_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 90; elevation = 12; climate = temperate; blend = 0; ruggedness = 0; }
  poi straddle_oak { asset = english_oak; at = (-0.5, 0.5); facing = 0; }
}`;
  const world = compileTestWorld(parseWorldSource(worldSrc, 'seam_ownership.ashfox'));
  const quadrants: readonly (readonly [number, number])[] = [
    [-64, -64],
    [0, -64],
    [-64, 0],
    [0, 0],
  ];
  const seenQuadCenters = new Set<string>();
  let totalLeafTris = 0;
  for (const [ox, oz] of quadrants) {
    const lod0 = buildVoxelRegionMesh(world, ox, oz, 64, 1);
    const lod2 = buildVoxelRegionMesh(world, ox, oz, 64, 4, {
      downsample: { mode: 'ceilMax', layerM: 4, baseStepM: 1 },
    });
    if (!lod0.leaves) continue;
    assert.ok(lod2.leaves, `chunk (${ox},${oz}) emits LOD2 clusters with zero cube fallback`);
    assert.ok(lod0.leaves.indices.length > lod2.leaves.indices.length);
    totalLeafTris += lod0.leaves.indices.length / 3;
    const p = lod0.leaves.positions;
    const n = lod0.leaves.normals;
    for (let i = 0; i < n.length; i += 3) {
      const len = Math.hypot(n[i]!, n[i + 1]!, n[i + 2]!);
      assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 1e-4, 'finite unit dome normal');
    }
    const chunkCenters = new Set<string>();
    for (let v = 0; v < p.length; v += 12) {
      const cx = Math.round((p[v]! + p[v + 3]! + p[v + 6]! + p[v + 9]!) * 0.25 * 100);
      const cy = Math.round((p[v + 1]! + p[v + 4]! + p[v + 7]! + p[v + 10]!) * 0.25 * 100);
      const cz = Math.round((p[v + 2]! + p[v + 5]! + p[v + 8]! + p[v + 11]!) * 0.25 * 100);
      const key = `${cx},${cy},${cz}`;
      assert.equal(
        seenQuadCenters.has(key),
        false,
        `quad ${key} must not duplicate across chunk seams`,
      );
      chunkCenters.add(key);
    }
    for (const key of chunkCenters) seenQuadCenters.add(key);
  }
  assert.ok(totalLeafTris > 0, 'straddling tree lobes are owned across adjacent chunks');
}

// 5. Far LOD2 crown coverage over bark seen from outside: coarse 4m bark never protrudes outside
//    or swallows the crown, and LOD2 crown clusters preserve the LOD0 outline and center.
{
  const worldSrc = `ashfox 1
world lod2_crown_coverage_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/trees/silver_birch.ashfox" as silver_birch;
  import "../structures/trees/norway_spruce.ashfox" as norway_spruce;
  terrain { size = 64u; chunk_size = 64u; seed = 17; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 90; elevation = 12; climate = temperate; blend = 0; ruggedness = 0; }
  poi oak_p { asset = english_oak; at = (-10.5, -10.5); facing = 0; }
  poi birch_p { asset = silver_birch; at = (10.5, -10.5); facing = 0; }
  poi spruce_p { asset = norway_spruce; at = (0.5, 10.5); facing = 0; }
}`;
  const world = compileTestWorld(parseWorldSource(worldSrc, 'lod2_crown_coverage.ashfox'));
  const downsample = { mode: 'ceilMax' as const, layerM: 4, baseStepM: 1 };
  const lod0 = buildVoxelRegionMesh(world, -32, -32, 64, 1);
  const lod2 = buildVoxelRegionMesh(world, -32, -32, 64, 4, { downsample });
  assert.ok(lod0.leaves && lod2.leaves, 'both LOD0 and LOD2 emit crown cluster meshes');
  assert.ok(lod0.treeWood && lod2.treeWood, 'both LOD0 and LOD2 emit tapered tree wood');
  assert.ok(
    lod0.treeWood.indices.length > lod2.treeWood.indices.length && lod2.treeWood.indices.length > 0,
    'LOD2 wood simplifies while keeping visible trunks/boughs',
  );

  // Inspect the exact coarse LOD2 voxel volume for any coarse bark voxels sticking out of crowns.
  const coarseVol = coarsePipeline(world, 16, 4, downsample).prepare(-32, -32).vol;
  const barkBoxes: {
    readonly x0: number;
    readonly x1: number;
    readonly y0: number;
    readonly y1: number;
    readonly z0: number;
    readonly z1: number;
  }[] = [];
  for (let cz = 0; cz < coarseVol.n; cz += 1) {
    for (let cx = 0; cx < coarseVol.n; cx += 1) {
      for (let ly = 0; ly < coarseVol.height; ly += 1) {
        const layer = getLayerLocal(coarseVol, cx, ly, cz);
        if (layer >= 0 && coarseVol.surface.bark.has(layer)) {
          barkBoxes.push({
            x0: coarseVol.originX + cx * coarseVol.stepM,
            x1: coarseVol.originX + (cx + 1) * coarseVol.stepM,
            y0: coarseVol.minY + ly * coarseVol.stepY,
            y1: coarseVol.minY + (ly + 1) * coarseVol.stepY,
            z0: coarseVol.originZ + cz * coarseVol.stepM,
            z1: coarseVol.originZ + (cz + 1) * coarseVol.stepM,
          });
        }
      }
    }
  }

  // Verify each tree's LOD2 crown outline matches LOD0 and dominates exterior top-down & angled views.
  const boundsFor = (
    positions: readonly number[],
    tx: number,
    tz: number,
    radius: number,
  ): {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
    sumX: number;
    sumY: number;
    sumZ: number;
    count: number;
  } => {
    const b = {
      minX: Infinity,
      maxX: -Infinity,
      minY: Infinity,
      maxY: -Infinity,
      minZ: Infinity,
      maxZ: -Infinity,
      sumX: 0,
      sumY: 0,
      sumZ: 0,
      count: 0,
    };
    for (let i = 0; i < positions.length; i += 3) {
      const [px, py, pz] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
      if (Math.hypot(px - tx, pz - tz) > radius) continue;
      b.minX = Math.min(b.minX, px);
      b.maxX = Math.max(b.maxX, px);
      b.minY = Math.min(b.minY, py);
      b.maxY = Math.max(b.maxY, py);
      b.minZ = Math.min(b.minZ, pz);
      b.maxZ = Math.max(b.maxZ, pz);
      b.sumX += px;
      b.sumY += py;
      b.sumZ += pz;
      b.count += 1;
    }
    return b;
  };

  for (const poi of world.pois) {
    const [tx, , tz] = poi.position;
    const b0 = boundsFor(lod0.leaves.positions, tx, tz, 9);
    const b2 = boundsFor(lod2.leaves.positions, tx, tz, 9);
    assert.ok(b0.count > 0 && b2.count > 0, `${poi.name} emits crown vertices at LOD0 and LOD2`);
    const span0 = Math.max(b0.maxX - b0.minX, b0.maxZ - b0.minZ);
    const span2 = Math.max(b2.maxX - b2.minX, b2.maxZ - b2.minZ);
    assert.ok(
      span2 >= span0 * 0.72 && span2 <= span0 * 1.4,
      `${poi.name} LOD2 crown span (${span2.toFixed(2)}m) matches LOD0 (${span0.toFixed(2)}m)`,
    );
    const cy0 = b0.sumY / b0.count;
    const cy2 = b2.sumY / b2.count;
    assert.ok(
      Math.abs(cy2 - cy0) <= 1.2,
      `${poi.name} LOD2 crown centroid Y (${cy2.toFixed(2)}) stays aligned with LOD0 (${cy0.toFixed(2)})`,
    );
    const w2 = boundsFor(lod2.treeWood.positions, tx, tz, 9);
    assert.ok(w2.count > 0, `${poi.name} emits visible LOD2 trunk/limb wood`);
    assert.ok(
      w2.maxY >= b2.minY - 0.5,
      `${poi.name} LOD2 trunk/limb (${w2.maxY.toFixed(2)}) reaches its crown (${b2.minY.toFixed(2)})`,
    );
    assert.equal(barkBoxes.length, 0, 'live hierarchy trees stamp zero coarse voxel bark boxes');
  }
}

// 4. Carry-over #2624: FLORA_DEPTH_MATS releases depth materials when chunk textures are disposed across repeated unload/reload.
{
  const timeUniform = { value: 0 };
  let disposedCount = 0;
  const seenDepths = new Set<THREE.Material>();
  for (let cycle = 0; cycle < 10; cycle += 1) {
    const tex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
    const mat = new THREE.MeshStandardMaterial({
      name: 'world_leaf_block',
      map: tex,
      alphaTest: 0.5,
      side: THREE.DoubleSide,
    });
    mat.userData.ashfoxFlora = {
      windSway: true,
      swayAmplitude: 0.045,
      swayFrequency: 1.15,
    };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    mesh.userData.ashfoxRole = 'leaf_shell';
    mesh.userData.ashfoxCastShadow = true;
    const group = new THREE.Group();
    group.add(mesh);
    const clones = new Map<THREE.Material, THREE.Material>();
    bindChunkFloraMeshes(group, timeUniform, clones);

    assert.equal(
      floraDepthMaterialCacheSize(timeUniform),
      1,
      `cycle ${cycle} caches one depth mat`,
    );
    const depth = mesh.customDepthMaterial as THREE.MeshDepthMaterial;
    assert.ok(depth && depth.isMeshDepthMaterial, `cycle ${cycle} attaches depth material`);
    assert.equal(depth.map, tex, `cycle ${cycle} binds live chunk texture`);
    assert.equal(
      seenDepths.has(depth),
      false,
      `cycle ${cycle} creates fresh depth mat for new tex`,
    );
    seenDepths.add(depth);
    const origDispose = depth.dispose.bind(depth);
    depth.dispose = () => {
      disposedCount += 1;
      origDispose();
    };

    // Unload chunk: dispose texture, cloned material, and geometry.
    tex.dispose();
    for (const c of clones.values()) c.dispose();
    mat.dispose();
    mesh.geometry.dispose();

    assert.equal(
      floraDepthMaterialCacheSize(timeUniform),
      0,
      `cycle ${cycle} evicts depth mat when chunk texture disposes`,
    );
    assert.equal(depth.map, null, `cycle ${cycle} clears texture ref on depth mat`);
  }
  assert.equal(disposedCount, 10, 'every replaced depth material was disposed');
  // Also verify explicit world teardown releases still-live shared-texture depth materials.
  const sharedTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  const sharedMat = new THREE.MeshStandardMaterial({
    name: 'world_leaf_block',
    map: sharedTex,
    alphaTest: 0.5,
    side: THREE.DoubleSide,
  });
  sharedMat.userData.ashfoxFlora = {
    windSway: true,
    swayAmplitude: 0.045,
    swayFrequency: 1.15,
  };
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sharedMat);
  mesh.userData.ashfoxRole = 'leaf_shell';
  mesh.userData.ashfoxCastShadow = true;
  const clones = new Map<THREE.Material, THREE.Material>();
  bindChunkFloraMeshes(mesh, timeUniform, clones);
  assert.equal(floraDepthMaterialCacheSize(timeUniform), 1);
  releaseFloraDepthMaterials(timeUniform);
  assert.equal(floraDepthMaterialCacheSize(timeUniform), 0, 'world teardown releases depth mats');
  for (const c of clones.values()) c.dispose();
  sharedMat.dispose();
  sharedTex.dispose();
  mesh.geometry.dispose();
}

console.log(
  'crownclusters: shared lobes, chunk seams, LODs, and FLORA_DEPTH_MATS release verified',
);
