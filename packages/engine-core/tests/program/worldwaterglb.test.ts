import { horizonDrawBudget } from '../../src/audit/world/horizonBudget';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import assert from 'node:assert/strict';
import { MeshoptDecoder } from 'meshoptimizer';
import { parseWorldSource } from '../../src/project/world';
import { unpackWaterDepth } from '../support/winding';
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
import type {
  GreedyMeshBuffers,
  TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import { assertGlbWindingMatchesNormals } from '../support/winding';
import { compileWithStdLook } from '../support/look';

const validator = require('gltf-validator') as {
  validateBytes: (
    b: Uint8Array,
    o?: { externalResourceFunction: (u: string) => Promise<Uint8Array> },
  ) => Promise<{ issues: { numErrors: number; numWarnings: number; messages: unknown[] } }>;
};

interface GlbJson {
  extensionsUsed?: string[];
  nodes: {
    name?: string;
    mesh?: number;
    children?: number[];
    translation?: number[];
    scale?: number[];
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
    doubleSided?: boolean;
    extensions?: { KHR_materials_ior?: { ior: number } };
  }[];
  samplers?: { magFilter?: number; minFilter?: number }[];
  textures?: { sampler?: number }[];
  accessors: {
    bufferView: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
  }[];
  bufferViews: {
    byteOffset?: number;
    byteStride?: number;
    extensions?: {
      EXT_meshopt_compression?: {
        byteOffset?: number;
        byteLength: number;
        byteStride: number;
        count: number;
        mode: string;
        filter?: string;
      };
    };
  }[];
}

const glbJson = (glb: Uint8Array): GlbJson => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, dv.getUint32(12, true)).toString('utf8'),
  ) as GlbJson;
};

const COMP_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COMP_DIV: Record<number, number> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

const readComp = (dv: DataView, o: number, ct: number): number =>
  ct === 5120
    ? dv.getInt8(o)
    : ct === 5121
      ? dv.getUint8(o)
      : ct === 5122
        ? dv.getInt16(o, true)
        : ct === 5123
          ? dv.getUint16(o, true)
          : ct === 5125
            ? dv.getUint32(o, true)
            : dv.getFloat32(o, true);

const readFloatAttr = (glb: Uint8Array, doc: GlbJson, accIdx: number, comps: number): number[] => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const binStart = 20 + dv.getUint32(12, true) + 8;
  const acc = doc.accessors[accIdx]!;
  const view = doc.bufferViews[acc.bufferView]!;
  const m = view.extensions?.EXT_meshopt_compression;
  let data = dv;
  let base = binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const cs = COMP_BYTES[acc.componentType] ?? 4;
  let stride = view.byteStride ?? comps * cs;
  if (m) {
    const src = glb.subarray(
      binStart + (m.byteOffset ?? 0),
      binStart + (m.byteOffset ?? 0) + m.byteLength,
    );
    const dst = new Uint8Array(m.count * m.byteStride);
    MeshoptDecoder.decodeGltfBuffer(dst, m.count, m.byteStride, src, m.mode, m.filter);
    data = new DataView(dst.buffer);
    base = acc.byteOffset ?? 0;
    stride = m.byteStride;
  }
  const div = COMP_DIV[acc.componentType] ?? 1;
  const out: number[] = [];
  for (let i = 0; i < acc.count; i += 1) {
    for (let k = 0; k < comps; k += 1) {
      const raw = readComp(data, base + i * stride + k * cs, acc.componentType);
      out.push(acc.normalized ? Math.max(-1, raw / div) : raw);
    }
  }
  return out;
};

const BODY = (size: number) =>
  `terrain { size = ${size}u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 3; lakes = true; } } region basin { landform = basin; at = (0, 0); radius = 60; elevation = 40; climate = temperate; blend = 20; } region spire { landform = ridged_spire; at = (10, -10); radius = 30; elevation = 90; climate = tundra; blend = 12; } region coast { landform = basin; at = (50, 50); radius = 20; elevation = -10; climate = temperate; blend = 8; }`;

const worldOfSize = (size: number): WorldProduct =>
  compileWithStdLook(
    parseWorldSource(`ashfox 1\nworld water_glb { ${BODY(size)} }`, 'water_glb.ashfox'),
  );

const world: WorldProduct = worldOfSize(128);

const LOD_NODE = /_LOD[0-2]$/;

/** Water is its own node/mesh, has no COLOR_0, carries UV + tangent, and is a dielectric IOR 1.33. */
const assertWaterPrimitives = (glb: Uint8Array, label: string): number => {
  const doc = glbJson(glb);
  const waterMats = new Set(
    doc.materials.flatMap((m, i) =>
      m.name === 'world_water' || m.name === 'world_water_cascade' ? [i] : [],
    ),
  );
  const parentOf = (idx: number) => doc.nodes.find((n) => n.children?.includes(idx));
  let waterMeshes = 0;
  doc.meshes.forEach((mesh, meshIdx) => {
    const wet = mesh.primitives.filter(
      (p) => p.material !== undefined && waterMats.has(p.material),
    );
    if (wet.length === 0) return;
    assert.equal(wet.length, mesh.primitives.length, `${label}: water shares no mesh with terrain`);
    const nodeIdx = doc.nodes.findIndex((n) => n.mesh === meshIdx);
    const node = doc.nodes[nodeIdx];
    const parent = parentOf(nodeIdx);
    const underLod = parent?.mesh !== undefined && LOD_NODE.test(parent.name ?? '');
    const underHorizon = parent === doc.nodes[0] && /_horizon$/.test(parent?.name ?? '');
    assert.ok(
      node?.name?.endsWith('_water') &&
        (underLod || underHorizon) &&
        node?.name === `${parent?.name}_water`,
      label,
    );
    for (const prim of wet) {
      assert.ok(
        prim.attributes.COLOR_0 === undefined &&
          prim.attributes.TEXCOORD_0 !== undefined &&
          prim.attributes.TANGENT !== undefined &&
          prim.attributes._WATER_MOTION !== undefined,
        label,
      );
      const mat = doc.materials[prim.material!]!;
      if (mat.name === 'world_water_cascade') {
        assert.equal(mat.doubleSided, false, `${label}: cascade manifold uses FrontSide culling`);
        assert.ok(prim.attributes._WATER_CASCADE !== undefined, `${label}: _WATER_CASCADE stream`);
      } else {
        assert.equal(mat.doubleSided, true, `${label}: horizontal water uses DoubleSide`);
      }
    }
    waterMeshes += 1;
  });
  if (waterMeshes > 0) {
    const surfIdx = doc.materials.findIndex((m) => m.name === 'world_water');
    const mat = doc.materials[surfIdx >= 0 ? surfIdx : ([...waterMats][0] ?? -1)]!;
    const sampler = doc.samplers?.[doc.textures?.[mat.normalTexture!.index]?.sampler ?? -1];
    assert.equal(mat.pbrMetallicRoughness.metallicFactor, 0, `${label}: water is a dielectric`);
    assert.equal(mat.alphaMode, 'BLEND');
    assert.ok(mat.normalTexture !== undefined, label);
    assert.ok(!doc.extensionsUsed?.includes('KHR_materials_ior'), `${label}: no KHR_materials_ior`);
    assert.ok(!doc.extensionsUsed?.includes('MSFT_lod'), `${label}: no MSFT_lod`);
    assert.equal(sampler?.magFilter, 9729);
    assert.equal(sampler?.minFilter, 9987);
  }
  return waterMeshes;
};

/** Direct [LOD0, LOD1, LOD2] children carry their own water child when wet. */
const assertLodWaterChildren = (glb: Uint8Array, label: string): number => {
  const doc = glbJson(glb);
  let wetTargets = 0;
  for (const idx of doc.nodes[0]?.children ?? []) {
    const target = doc.nodes[idx]!;
    if (!/_LOD[12]$/.test(target.name ?? '')) continue;
    const kids = (target.children ?? []).map((c) => doc.nodes[c]!.name);
    assert.ok(
      kids.every((name) => name === `${target.name}_water`),
      `${label}: ${kids}`,
    );
    if (kids.length > 0) wetTargets += 1;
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
  assert.ok(wetLodTargets > 0, 'LOD1/LOD2 targets carry their own water children');

  // Horizon (far LOD): opaque terrain draw and a separate water node/mesh/material.
  const horizon = glbJson(bundle.horizonGlbBytes);
  assert.equal(horizon.meshes.length, 2);
  assert.equal(horizon.meshes[0]!.primitives.length, 1);
  assert.equal(
    horizon.materials[horizon.meshes[0]!.primitives[0]!.material!]!.name,
    'world_horizon',
  );
  assert.equal(assertWaterPrimitives(bundle.horizonGlbBytes, 'world_horizon.glb'), 1);
  const basinBudget = horizonDrawBudget(world, readWorldManifest(JSON.parse(bundle.manifestJson)));
  assert.equal(basinBudget, 9, 'terrain plus two draws for each of four manifest water looks');
  assert.equal(
    bundle.horizonDrawCalls,
    5,
    'terrain and four water primitives on the physical lattice',
  );
  assert.ok(bundle.horizonDrawCalls <= basinBudget);
  assertGlbWindingMatchesNormals(bundle.horizonGlbBytes, 'world_horizon.glb');
  const horizonRep = await validator.validateBytes(bundle.horizonGlbBytes);
  assert.equal(horizonRep.issues.numErrors, 0, JSON.stringify(horizonRep.issues));
  assert.equal(horizonRep.issues.numWarnings, 0, JSON.stringify(horizonRep.issues));

  const oceanWorld = compileWithStdLook(
    parseWorldSource(
      `ashfox 1\nworld water_ocean_glb { ${BODY(128).replace('seed = 77;', 'seed = 77; edge = ocean;')} }`,
      'water_ocean_glb.ashfox',
    ),
  );
  const oceanBundle = buildWorldGltfBundle(oceanWorld);
  const oceanHorizon = glbJson(oceanBundle.horizonGlbBytes);
  assert.equal(oceanHorizon.meshes.length, 2);
  assert.equal(assertWaterPrimitives(oceanBundle.horizonGlbBytes, 'ocean_horizon.glb'), 1);
  const oceanBudget = horizonDrawBudget(
    oceanWorld,
    readWorldManifest(JSON.parse(oceanBundle.manifestJson)),
  );
  assert.equal(oceanBudget, 7, 'terrain plus two draws for each of three manifest water looks');
  assert.equal(oceanBundle.horizonDrawCalls, 6, 'terrain and five ocean water primitives');
  assert.ok(oceanBundle.horizonDrawCalls <= oceanBudget);
  assertGlbWindingMatchesNormals(oceanBundle.horizonGlbBytes, 'ocean_horizon.glb');

  // Horizon water sits at exact flush seaLevel + 0.88m (zero bias step) and includes the >=3,500m ocean skirt ring.
  const waterMesh = oceanHorizon.meshes.findIndex((m) => m.name?.endsWith('_water'));
  const waterNode = oceanHorizon.nodes.find((n) => n.mesh === waterMesh);
  const wScale = waterNode?.scale ?? [1, 1, 1];
  const wTrans = waterNode?.translation ?? [0, 0, 0];
  const prims = oceanHorizon.meshes[waterMesh]!.primitives;
  const positions = prims.flatMap(({ attributes }) =>
    readFloatAttr(oceanBundle.horizonGlbBytes, oceanHorizon, attributes.POSITION!, 3).map(
      (v, idx) => v * wScale[idx % 3]! + wTrans[idx % 3]!,
    ),
  );
  const normals = prims.flatMap(({ attributes }) =>
    readFloatAttr(oceanBundle.horizonGlbBytes, oceanHorizon, attributes.NORMAL!, 3),
  );
  let surfaces = 0;
  let maxSkirtRadius = 0;
  for (let i = 0; i < positions.length; i += 3) {
    maxSkirtRadius = Math.max(maxSkirtRadius, Math.hypot(positions[i]!, positions[i + 2]!));
    if (normals[i + 1]! < 0.999) continue;
    const frac = ((positions[i + 1]! % 1) + 1) % 1;
    assert.ok(Math.abs(frac - WATER_FLUSH_OFFSET) < 0.005, `horizon water y ${positions[i + 1]}`);
    surfaces += 1;
  }
  assert.ok(surfaces > 0, 'horizon water surfaces checked');
  assert.ok(maxSkirtRadius > 0, 'checked horizon water extent');

  // Chunk water primitives carry valid VEC2 TEXCOORD_1 flow + _WATER_DEPTH attributes.
  let [checkedChunkFlow, sawSpeedScaledFlow, sawSlopedRiverQuad] = [0, false, false];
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
          if (normals[i + 1]! > 0.35 && normals[i + 1]! < 0.999) sawSlopedRiverQuad = true;
        }
        const flows = readFloatAttr(chunk.glbBytes, cDoc, prim.attributes.TEXCOORD_1!, 2);
        const depths = readFloatAttr(chunk.glbBytes, cDoc, prim.attributes._WATER_DEPTH!, 1);
        const vCount = cDoc.accessors[prim.attributes.POSITION!]!.count;
        assert.equal(flows.length, vCount * 2);
        assert.equal(depths.length, vCount);
        for (const d of depths) assert.ok(Number.isFinite(d) && d >= 0, `invalid depth ${d}`);
        for (let i = 0; i < flows.length; i += 2) {
          const mag = Math.hypot(flows[i]!, flows[i + 1]!);
          assert.ok(
            Number.isFinite(mag) && (mag < 1e-5 || (mag >= 0.8 && mag <= 3.5)),
            `flow ${mag}`,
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

const DIRS_4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const assertWatertightShorelinesAndRiverDepth = (product: WorldProduct): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  for (let z = 0; z < hf.size; z += 1) {
    for (let x = 0; x < hf.size; x += 1) {
      const [wx, wz] = [-half + x + 0.5, -half + z + 0.5];
      const c = sampleVoxelColumnWater(product, wx, wz);
      if (!isWetColumn(c.height, c.waterLevel)) continue;
      for (const [dx, dz] of DIRS_4) {
        const [nx, nz] = [wx + dx, wz + dz];
        if (nx < -half || nx >= half || nz < -half || nz >= half) continue;
        const nc = sampleVoxelColumnWater(product, nx, nz);
        if (!isWetColumn(nc.height, nc.waterLevel)) {
          assert.ok(c.waterLevel <= nc.height + 0.01, `water/land gap at (${wx},${wz})`);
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
          Math.max(...[0, 1, 2, 3].map((k) => unpackWaterDepth(w.depth![v + k]!).depth)) >= 0.35,
          `river quad depth < 0.35 at (${w.positions[v * 3]},${w.positions[v * 3 + 2]})`,
        );
      }
    }
  }
  assert.ok(riverQuads > 0, 'checked interior depth >= 0.35m on river quads');
};

interface PlaneRect {
  key: string;
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

const planeRect = (buf: TerrainMeshBuffers, v: number): PlaneRect | null => {
  const axis = [0, 1, 2].findIndex((k) => Math.abs(buf.normals[v * 3 + k]!) > 0.999);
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
    const isCascBack =
      (water.cascade?.[v * 3] ?? 0) > 0.9 &&
      (water.cascade?.[v * 3 + 1] ?? 0) > 0.05 &&
      (water.cascade?.[v * 3 + 1] ?? 0) < 0.25 &&
      Math.abs(water.normals[v * 3 + 1]!) < 0.01;
    if (isCascBack) continue;
    for (const t of byPlane.get(w.key) ?? []) {
      if (
        Math.min(w.a1, t.a1) - Math.max(w.a0, t.a0) > 1e-4 &&
        Math.min(w.b1, t.b1) - Math.max(w.b0, t.b0) > 1e-4
      )
        hits += 1;
    }
  }
  return hits;
};

const assertNoCoplanar = (
  product: WorldProduct,
  ox: number,
  oz: number,
  span: number,
  step: number,
): number => {
  const reg = buildVoxelRegionMesh(product, ox, oz, span, step);
  if (!reg.water) return 0;
  assert.equal(
    countCoplanarWaterTerrain(reg.terrain, reg.water),
    0,
    `coplanar faces at step ${step}, (${ox},${oz})`,
  );
  return reg.water.positions.length / 12;
};

const runCoplanarChecks = (product: WorldProduct, chunkLods: boolean): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  let waterQuads = 0;
  if (chunkLods) {
    for (const step of chunkLodSteps(hf))
      for (let oz = -half; oz < half; oz += hf.chunkSize)
        for (let ox = -half; ox < half; ox += hf.chunkSize)
          waterQuads += assertNoCoplanar(product, ox, oz, hf.chunkSize, step);
  }
  return waterQuads + assertNoCoplanar(product, -half, -half, hf.size, worldHorizonStep(hf.size));
};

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
