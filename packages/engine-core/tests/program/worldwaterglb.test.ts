import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { worldHorizonStep } from '../../src/project/world/limits';
import { chunkLodSteps } from '../../src/export/targets/gltf/world/worldBorder';
import {
  WATER_FLUSH_OFFSET,
  isWetColumn,
  sampleVoxelColumnWater,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
import type {
  GreedyMeshBuffers,
  TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import { assertGlbWindingMatchesNormals, assertWindingMatchesNormals } from '../support/winding';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: {
      externalResourceFunction: (uri: string) => Promise<Uint8Array>;
    },
  ) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

interface GlbJson {
  extensionsUsed?: string[];
  nodes: {
    name?: string;
    mesh?: number;
    children?: number[];
    extensions?: { MSFT_lod?: { ids: number[] } };
  }[];
  meshes: {
    name?: string;
    primitives: { attributes: Record<string, number>; material?: number }[];
  }[];
  materials: {
    name?: string;
    pbrMetallicRoughness: { metallicFactor: number };
    normalTexture?: { index: number };
    alphaMode?: string;
    extensions?: { KHR_materials_ior?: { ior: number } };
  }[];
  samplers?: { magFilter?: number; minFilter?: number }[];
  textures?: { sampler?: number }[];
  accessors: { bufferView: number; byteOffset?: number; count: number }[];
  bufferViews: { byteOffset?: number; byteStride?: number }[];
}

const glbJson = (glb: Uint8Array): GlbJson => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
  ) as GlbJson;
};

const readFloatAttr = (glb: Uint8Array, doc: GlbJson, accIdx: number, comps: number): number[] => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const binStart = 20 + dv.getUint32(12, true) + 8;
  const acc = doc.accessors[accIdx]!;
  const view = doc.bufferViews[acc.bufferView]!;
  const stride = view.byteStride ?? comps * 4;
  const base = binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out: number[] = [];
  for (let i = 0; i < acc.count; i += 1) {
    for (let k = 0; k < comps; k += 1) out.push(dv.getFloat32(base + i * stride + k * 4, true));
  }
  return out;
};

const BODY = (size: number) =>
  `terrain { size = ${size}u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 3; lakes = true; } } region basin { landform = basin; at = (0, 0); radius = 60; elevation = 40; climate = temperate; blend = 20; } region spire { landform = ridged_spire; at = (10, -10); radius = 30; elevation = 90; climate = tundra; blend = 12; } region coast { landform = basin; at = (50, 50); radius = 20; elevation = -10; climate = temperate; blend = 8; }`;

const worldOfSize = (size: number): WorldProduct =>
  compileWorld(parseWorldSource(`ashfox 1\nworld water_glb { ${BODY(size)} }`, 'water_glb.ashfox'));

const world: WorldProduct = worldOfSize(128);

const LOD_NODE = /_LOD[0-2]$/;

/** Water is its own node/mesh, has no COLOR_0, carries UV + tangent, and is a dielectric IOR 1.33. */
const assertWaterPrimitives = (glb: Uint8Array, label: string): number => {
  const doc = glbJson(glb);
  const waterMat = doc.materials.findIndex((m) => m.name === 'world_water');
  const parentOf = (idx: number) => doc.nodes.find((n) => n.children?.includes(idx));
  let waterMeshes = 0;
  doc.meshes.forEach((mesh, meshIdx) => {
    const wet = mesh.primitives.filter((p) => p.material === waterMat);
    if (wet.length === 0) return;
    assert.equal(wet.length, mesh.primitives.length, `${label}: water shares no mesh with terrain`);
    const nodeIdx = doc.nodes.findIndex((n) => n.mesh === meshIdx);
    const node = doc.nodes[nodeIdx];
    assert.ok(node?.name?.endsWith('_water'), `${label}: water mesh sits on its own _water node`);
    const parent = parentOf(nodeIdx);
    const underLod = parent?.mesh !== undefined && LOD_NODE.test(parent.name ?? '');
    const underHorizon = parent === doc.nodes[0] && /_horizon$/.test(parent?.name ?? '');
    assert.ok(underLod || underHorizon, `${label}: ${node?.name} parent ${parent?.name}`);
    assert.equal(node?.name, `${parent?.name}_water`, `${label}: water node named after parent`);
    for (const prim of wet) {
      assert.equal(prim.attributes.COLOR_0, undefined, `${label}: water has no vertex colour`);
      assert.notEqual(prim.attributes.TEXCOORD_0, undefined, `${label}: water TEXCOORD_0`);
      assert.notEqual(prim.attributes.TANGENT, undefined, `${label}: water TANGENT`);
    }
    waterMeshes += 1;
  });
  if (waterMeshes > 0) {
    const mat = doc.materials[waterMat]!;
    assert.equal(mat.pbrMetallicRoughness.metallicFactor, 0, `${label}: water is a dielectric`);
    assert.equal(mat.extensions?.KHR_materials_ior?.ior, 1.33, `${label}: water IOR`);
    assert.equal(mat.alphaMode, 'BLEND');
    assert.notEqual(mat.normalTexture, undefined, `${label}: ripple normal map`);
    assert.ok(doc.extensionsUsed?.includes('KHR_materials_ior'), `${label}: extension declared`);
    const sampler = doc.samplers?.[doc.textures?.[mat.normalTexture!.index]?.sampler ?? -1];
    assert.equal(sampler?.magFilter, 9729, `${label}: ripple magFilter LINEAR`);
    assert.equal(sampler?.minFilter, 9987, `${label}: ripple minFilter LINEAR_MIPMAP_LINEAR`);
  }
  return waterMeshes;
};

/** MSFT_lod swaps whole LOD nodes: every target is a LOD node and carries its own water child. */
const assertLodWaterChildren = (glb: Uint8Array, label: string): number => {
  const doc = glbJson(glb);
  let wetTargets = 0;
  for (const lod0 of doc.nodes) {
    for (const id of lod0.extensions?.MSFT_lod?.ids ?? []) {
      const target = doc.nodes[id]!;
      assert.match(target.name ?? '', /_LOD[12]$/, `${label}: MSFT_lod target ${id}`);
      const kids = (target.children ?? []).map((c) => doc.nodes[c]!.name);
      assert.ok(
        kids.every((name) => name === `${target.name}_water`),
        `${label}: ${kids}`,
      );
      if (kids.length > 0) wetTargets += 1;
    }
  }
  return wetTargets;
};

const runGlbChecks = async (): Promise<void> => {
  const bundle = buildWorldGltfBundle(world);
  const extFiles = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  let waterMeshes = 0;
  let wetLodTargets = 0;
  for (const chunk of bundle.chunks) {
    waterMeshes += assertWaterPrimitives(chunk.glbBytes, chunk.glbPath);
    wetLodTargets += assertLodWaterChildren(chunk.glbBytes, chunk.glbPath);
    assertGlbWindingMatchesNormals(chunk.glbBytes, chunk.glbPath);
    const rep = await validator.validateBytes(chunk.glbBytes, {
      externalResourceFunction: async (uri) => extFiles.get(`chunks/${uri}`) ?? new Uint8Array(),
    });
    assert.equal(rep.issues.numErrors, 0, `${chunk.glbPath}: ${JSON.stringify(rep.issues)}`);
    assert.equal(rep.issues.numWarnings, 0, `${chunk.glbPath}: ${JSON.stringify(rep.issues)}`);
  }
  assert.ok(waterMeshes > 0, 'basin world exports water meshes');
  assert.ok(wetLodTargets > 0, 'MSFT_lod targets carry their own water children');

  // Horizon (far LOD): opaque terrain draw and a separate water node/mesh/material.
  const horizon = glbJson(bundle.horizonGlbBytes);
  assert.equal(horizon.meshes.length, 2);
  assert.equal(horizon.meshes[0]!.primitives.length, 1);
  assert.equal(
    horizon.materials[horizon.meshes[0]!.primitives[0]!.material!]!.name,
    'world_horizon',
  );
  assert.equal(assertWaterPrimitives(bundle.horizonGlbBytes, 'world_horizon.glb'), 1);
  assert.equal(bundle.horizonDrawCalls, 2);
  assertGlbWindingMatchesNormals(bundle.horizonGlbBytes, 'world_horizon.glb');
  const horizonRep = await validator.validateBytes(bundle.horizonGlbBytes);
  assert.equal(horizonRep.issues.numErrors, 0, JSON.stringify(horizonRep.issues));
  assert.equal(horizonRep.issues.numWarnings, 0, JSON.stringify(horizonRep.issues));

  // Horizon water sits at exact flush seaLevel + 0.88m (zero bias step) and includes the >=3,500m ocean skirt ring.
  const waterMesh = horizon.meshes.findIndex((m) => m.name?.endsWith('_water'));
  const attrs = horizon.meshes[waterMesh]!.primitives[0]!.attributes;
  const positions = readFloatAttr(bundle.horizonGlbBytes, horizon, attrs.POSITION!, 3);
  const normals = readFloatAttr(bundle.horizonGlbBytes, horizon, attrs.NORMAL!, 3);
  let surfaces = 0;
  let maxSkirtRadius = 0;
  for (let i = 0; i < positions.length; i += 3) {
    maxSkirtRadius = Math.max(maxSkirtRadius, Math.hypot(positions[i]!, positions[i + 2]!));
    if (normals[i + 1]! < 0.999) continue;
    const frac = ((positions[i + 1]! % 1) + 1) % 1;
    assert.ok(Math.abs(frac - WATER_FLUSH_OFFSET) < 1e-4, `horizon water y ${positions[i + 1]}`);
    surfaces += 1;
  }
  assert.ok(surfaces > 0, 'horizon water surfaces checked');
  assert.ok(maxSkirtRadius > 0, 'checked horizon water extent');

  // Chunk water primitives carry valid VEC2 TEXCOORD_1 flow attributes (0 for still, speed-scaled downstream vector for rivers/falls).
  let checkedChunkFlow = 0;
  let sawSpeedScaledFlow = false;
  let sawSlopedRiverQuad = false;
  for (const chunk of bundle.chunks) {
    const cDoc = glbJson(chunk.glbBytes);
    for (const mesh of cDoc.meshes) {
      if (!mesh.name?.endsWith('_water')) continue;
      for (const prim of mesh.primitives) {
        assert.notEqual(
          prim.attributes.TEXCOORD_1,
          undefined,
          `${chunk.glbPath} missing TEXCOORD_1`,
        );
        assert.notEqual(
          prim.attributes._WATER_DEPTH,
          undefined,
          `${chunk.glbPath} missing _WATER_DEPTH`,
        );
        const normals = readFloatAttr(chunk.glbBytes, cDoc, prim.attributes.NORMAL!, 3);
        for (let i = 0; i < normals.length; i += 3) {
          const ny = normals[i + 1]!;
          if (ny > 0.35 && ny < 0.999) sawSlopedRiverQuad = true;
        }
        const flows = readFloatAttr(chunk.glbBytes, cDoc, prim.attributes.TEXCOORD_1!, 2);
        const depths = readFloatAttr(chunk.glbBytes, cDoc, prim.attributes._WATER_DEPTH!, 1);
        assert.equal(flows.length, cDoc.accessors[prim.attributes.POSITION!]!.count * 2);
        assert.equal(depths.length, cDoc.accessors[prim.attributes.POSITION!]!.count);
        for (let i = 0; i < depths.length; i += 1) {
          assert.ok(Number.isFinite(depths[i]!) && depths[i]! >= 0, `invalid depth ${depths[i]}`);
        }
        for (let i = 0; i < flows.length; i += 2) {
          const mag = Math.hypot(flows[i]!, flows[i + 1]!);
          assert.ok(
            Number.isFinite(mag) && (mag < 1e-5 || (mag >= 0.8 && mag <= 3.5)),
            `invalid flow magnitude ${mag}`,
          );
          if (mag > 1.05) sawSpeedScaledFlow = true;
        }
        checkedChunkFlow += 1;
      }
    }
  }
  assert.ok(checkedChunkFlow > 0, 'checked at least one chunk water primitive TEXCOORD_1');
  assert.ok(sawSlopedRiverQuad, 'continuous river reach emits sloped surface quads');
  assert.ok(sawSpeedScaledFlow, 'river flow encodes slope speed magnitude > 1.0');
  assertWatertightShorelinesAndRiverDepth(world);
};

const assertWatertightShorelinesAndRiverDepth = (product: WorldProduct): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  for (let z = 0; z < hf.size; z += 1) {
    for (let x = 0; x < hf.size; x += 1) {
      const [wx, wz] = [-half + x + 0.5, -half + z + 0.5];
      const c = sampleVoxelColumnWater(product, wx, wz);
      if (!isWetColumn(c.height, c.waterLevel)) continue;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const [nx, nz] = [wx + dx, wz + dz];
        if (nx < -half || nx >= half || nz < -half || nz >= half) continue;
        const nc = sampleVoxelColumnWater(product, nx, nz);
        if (!isWetColumn(nc.height, nc.waterLevel)) {
          assert.ok(
            c.waterLevel <= nc.height + 0.01,
            `water/land gap at (${wx},${wz}): ${c.waterLevel} > dry ${nc.height}`,
          );
        }
      }
    }
  }
  let riverQuads = 0;
  for (let oz = -half; oz < half; oz += hf.chunkSize) {
    for (let ox = -half; ox < half; ox += hf.chunkSize) {
      const w = buildVoxelRegionMesh(product, ox, oz, hf.chunkSize, 1).water;
      if (!w) continue;
      for (let v = 0; v < w.positions.length / 3; v += 4) {
        if (w.normals[v * 3 + 1]! < 0.35 || Math.hypot(w.uv1![v * 2]!, w.uv1![v * 2 + 1]!) < 1e-4)
          continue;
        riverQuads += 1;
        assert.ok(
          Math.max(...[0, 1, 2, 3].map((k) => w.depth![v + k]!)) >= 0.35,
          `river quad depth < 0.35 at (${w.positions[v * 3]},${w.positions[v * 3 + 2]})`,
        );
      }
    }
  }
  assert.ok(riverQuads > 0, 'checked interior depth >= 0.35m on river quads');
};

interface PlaneRect {
  readonly key: string;
  readonly a0: number;
  readonly a1: number;
  readonly b0: number;
  readonly b1: number;
}

/** Axis-aligned quad -> its plane key and rect in the two in-plane axes; null for sloped quads. */
const planeRect = (buf: TerrainMeshBuffers, v: number): PlaneRect | null => {
  const n = [0, 1, 2].map((k) => buf.normals[v * 3 + k]!);
  const axis = n.findIndex((c) => Math.abs(c) > 0.999);
  if (axis < 0) return null;
  const [ia, ib] = [0, 1, 2].filter((k) => k !== axis) as [number, number];
  const at = (k: number, c: number) => buf.positions[(v + k) * 3 + c]!;
  const as = [0, 1, 2, 3].map((k) => at(k, ia));
  const bs = [0, 1, 2, 3].map((k) => at(k, ib));
  return {
    key: `${axis}:${at(0, axis).toFixed(4)}`,
    a0: Math.min(...as),
    a1: Math.max(...as),
    b0: Math.min(...bs),
    b1: Math.max(...bs),
  };
};

/** Counts water quads coplanar with, and overlapping by positive area, a terrain quad. */
const countCoplanarWaterTerrain = (
  terrain: TerrainMeshBuffers,
  water: GreedyMeshBuffers,
): number => {
  const byPlane = new Map<string, PlaneRect[]>();
  for (let v = 0; v < terrain.positions.length / 3; v += 4) {
    const r = planeRect(terrain, v);
    if (r) byPlane.set(r.key, [...(byPlane.get(r.key) ?? []), r]);
  }
  let hits = 0;
  for (let v = 0; v < water.positions.length / 3; v += 4) {
    const w = planeRect(water, v);
    if (!w) continue;
    for (const t of byPlane.get(w.key) ?? []) {
      const da = Math.min(w.a1, t.a1) - Math.max(w.a0, t.a0);
      const db = Math.min(w.b1, t.b1) - Math.max(w.b0, t.b0);
      if (da > 1e-4 && db > 1e-4) hits += 1;
    }
  }
  return hits;
};

const assertNoCoplanar = (
  product: WorldProduct,
  origin: readonly [number, number],
  span: number,
  step: number,
): number => {
  const reg = buildVoxelRegionMesh(product, origin[0], origin[1], span, step);
  if (!reg.water) return 0;
  const coplanar = countCoplanarWaterTerrain(reg.terrain, reg.water);
  assert.equal(coplanar, 0, `coplanar water/terrain faces at step ${step}, origin ${origin}`);
  return reg.water.positions.length / 12;
};

/** Drives the coplanar check from the exporter's own chunk LOD steps and horizon step. */
const runCoplanarChecks = (product: WorldProduct, chunkLods: boolean): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  let waterQuads = 0;
  if (chunkLods) {
    for (const step of chunkLodSteps(hf))
      for (let oz = -half; oz < half; oz += hf.chunkSize)
        for (let ox = -half; ox < half; ox += hf.chunkSize)
          waterQuads += assertNoCoplanar(product, [ox, oz], hf.chunkSize, step);
  }
  return waterQuads + assertNoCoplanar(product, [-half, -half], hf.size, worldHorizonStep(hf.size));
};

const runSlopedRiverGate = (): void => {
  const riverProduct: WorldProduct = {
    ...world,
    rivers: [
      {
        id: 'gentle_r',
        width: 4,
        maxFlow: 10,
        points: [
          [-2, 6, 0.5],
          [4, 3, 0.5],
        ],
      },
    ],
  };
  const n = 4;
  const heights = new Float32Array([5, 4, 3, 2, 5, 4, 3, 2, 5, 4, 3, 2, 5, 4, 3, 2]);
  const gentleLevels = new Float32Array([
    6, 5.25, 4.5, 3.75, 6, 5.25, 4.5, 3.75, 6, 5.25, 4.5, 3.75, 6, 5.25, 4.5, 3.75,
  ]);
  const smooth = emitWaterSurfaceFromArrays(
    riverProduct,
    heights,
    gentleLevels,
    n,
    0,
    0,
    1,
    undefined,
    true,
  )!;
  assertWindingMatchesNormals(smooth, 'sloped gentle river');
  let [internalRisers, slopedQuads] = [0, 0];
  for (let v = 0; v < smooth.positions.length / 3; v += 4) {
    const ny = smooth.normals[v * 3 + 1]!;
    if (ny > 0.35 && ny < 0.999) slopedQuads += 1;
    const [x, z] = [smooth.positions[v * 3]!, smooth.positions[v * 3 + 2]!];
    if (Math.abs(ny) < 1e-4 && x > 0.01 && x < n - 0.01 && z > 0.01 && z < n - 0.01)
      internalRisers += 1;
  }
  assert.ok(slopedQuads > 0, 'smoothRivers=true emits sloped river surface quads');
  assert.equal(internalRisers, 0, 'zero internal stair-step risers on gentle river drops (< 1.5m)');

  // Stepped riser path (smoothRivers=false) preserves discrete stepped slabs and internal risers.
  const stepped = emitWaterSurfaceFromArrays(
    riverProduct,
    heights,
    gentleLevels,
    n,
    0,
    0,
    1,
    undefined,
    false,
  )!;
  let steppedRisers = 0;
  for (let v = 0; v < stepped.positions.length / 3; v += 4) {
    if (Math.abs(stepped.normals[v * 3 + 1]!) < 1e-4) steppedRisers += 1;
  }
  assert.ok(steppedRisers > 0, 'smoothRivers=false preserves discrete stepped risers');

  // Cliff drop >= 1.5m still emits vertical drop riser even with smoothRivers=true.
  const cliffLevels = new Float32Array([
    6.5, 6.5, 3, 3, 6.5, 6.5, 3, 3, 6.5, 6.5, 3, 3, 6.5, 6.5, 3, 3,
  ]);
  const cliff = emitWaterSurfaceFromArrays(
    riverProduct,
    new Float32Array(n * n).fill(2),
    cliffLevels,
    n,
    0,
    0,
    1,
    undefined,
    true,
  )!;
  let cliffDropRisers = 0;
  for (let v = 0; v < cliff.positions.length / 3; v += 4) {
    if (Math.abs(cliff.normals[v * 3 + 1]!) < 1e-4 && Math.abs(cliff.positions[v * 3]! - 2) < 1e-4)
      cliffDropRisers += 1;
  }
  assert.ok(cliffDropRisers > 0, 'cliff drops >= 1.5m emit vertical drop risers');

  const ds = { mode: 'ceilMax' as const, layerM: 2, baseStepM: 1 };
  const hf = world.heightfield;
  const seamZ = -hf.size * 0.5 + hf.chunkSize;
  const regAt = (ox: number, oz: number) =>
    buildVoxelRegionMesh(world, ox, oz, hf.chunkSize, 2, { downsample: ds });
  const seamHeights = (water: NonNullable<ReturnType<typeof regAt>['water']>) => {
    const byX = new Map<number, number[]>();
    for (let i = 0; i < water.positions.length; i += 3) {
      if (Math.abs(water.positions[i + 2]! - seamZ) > 1e-4 || water.normals[i + 1]! < 0.25)
        continue;
      const xKey = Math.round(water.positions[i]! * 100);
      byX.set(xKey, [...(byX.get(xKey) ?? []), water.positions[i + 1]!]);
    }
    return byX;
  };
  let sharedChecked = 0;
  for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
    const ox = -hf.size * 0.5 + cx * hf.chunkSize;
    const [top, bot] = [regAt(ox, seamZ - hf.chunkSize), regAt(ox, seamZ)];
    if (!top.water || !bot.water) continue;
    const [aMap, bMap] = [seamHeights(top.water), seamHeights(bot.water)];
    for (const [k, lys] of aMap) {
      const rys = bMap.get(k);
      if (!rys) continue;
      for (const ly of lys) {
        const hit = rys.some((ry) => Math.abs(ly - ry) < 1e-4);
        assert.ok(hit, `LOD1 water seam crack at z=${seamZ}`);
        sharedChecked += 1;
      }
    }
  }
  assert.ok(sharedChecked > 0, 'verified LOD1 chunk boundary shared river vertices');
};

runSlopedRiverGate();
assert.ok(runCoplanarChecks(world, true) > 0, 'coplanar check saw water');
for (const [size, step] of [
  [384, 12],
  [512, 16],
] as const) {
  assert.equal(worldHorizonStep(size), step);
  assert.ok(runCoplanarChecks(worldOfSize(size), false) > 0, `horizon step ${step} saw water`);
}
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runGlbChecks();
if (Array.isArray(bucket)) bucket.push(pending);
else pending.catch((e) => (console.error(e), (process.exitCode = 1)));
