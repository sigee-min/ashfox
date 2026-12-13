import assert from 'node:assert/strict';
import {
  POM_BOUNDS_ATTRIBUTE,
  POM_BOUNDS_LAYOUT,
} from '../../../../../packages/library/sdk/spec/surface';
import { parseGlb, encodeGlb } from '../../../../../packages/asset-build/src/packs/game/glbCodec';
import { packSharedWorldPropAtlas } from '../../../../../packages/asset-build/src/packs/game/worldAtlas';
import { encodePackPng } from '../../../../../packages/asset-build/src/packs/game/raster';
import { makeGlb } from './worldatlas';
import { readVec2Accessor } from './atlasimport';

const png = (red: number) =>
  encodePackPng(4, 4, new Uint8Array(Array(16).fill([red, 32, 64, 255]).flat()));
const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
const chart = [0, 0, 65535, 65535];
const relief = { uvs, chart, mrPng: png(55), basePng: png(100), pomDepthM: 0.02 };
const transformed = (red = 200, scale = -0.5, offset = 0.75) => {
  const { gltf, binChunk } = parseGlb(
    makeGlb([{ ...relief, basePng: png(red), pomDepthM: 0.04, occlusion: false }]),
  )!;
  const pbr = gltf.materials![0]!.pbrMetallicRoughness!;
  for (const info of [pbr.baseColorTexture!, pbr.metallicRoughnessTexture!]) {
    info.extensions = { KHR_texture_transform: { offset: [offset, 0.25], scale: [scale, 0.5] } };
  }
  gltf.extensionsUsed = ['KHR_texture_transform'];
  return encodeGlb(gltf, binChunk);
};

const checkChart = (bytes: Uint8Array, depth: number, index = 0) => {
  const { gltf, binChunk } = parseGlb(bytes)!;
  const prim = gltf.meshes![0]!.primitives[index]!;
  const mat = gltf.materials![prim.material!]!;
  assert.equal(mat.extras?.pomDepthM, depth);
  assert.ok(mat.pbrMetallicRoughness?.metallicRoughnessTexture);
  const attr = prim.attributes;
  const acc = gltf.accessors![attr[POM_BOUNDS_ATTRIBUTE]!]!;
  assert.equal(acc.normalized, true);
  assert.equal(acc.type, POM_BOUNDS_LAYOUT.type);
  assert.equal(acc.componentType, POM_BOUNDS_LAYOUT.componentType);
  assert.equal(acc.count, gltf.accessors![attr.POSITION!]!.count);
  const view = gltf.bufferViews![acc.bufferView!]!;
  const data = new DataView(
    binChunk.buffer,
    binChunk.byteOffset + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0),
  );
  const uv = readVec2Accessor(gltf, binChunk, attr.TEXCOORD_0!)!;
  const bounds = Array.from({ length: 4 }, (_, i) => data.getUint16(2 * i, true) / 65535);
  for (let i = 0; i < 4; i++) {
    for (let k = 0; k < 4; k++)
      assert.equal(data.getUint16(8 * i + 2 * k, true) / 65535, bounds[k]);
    for (let axis = 0; axis < 2; axis++) {
      const value = uv[2 * i + axis]!;
      assert.ok(value >= bounds[axis]! && value <= bounds[axis + 2]!);
      assert.ok(Math.min(value - bounds[axis]!, bounds[axis + 2]! - value) < 1 / 65535);
    }
  }
  return bounds;
};

// A skipped material still references the source lanes, even when both packed
// materials use the same atlas slot and differ only in depth.
const mixed = () => {
  const { gltf, binChunk } = parseGlb(
    makeGlb([relief, { ...relief, pomDepthM: 0.03 }, { ...relief, pomDepthM: 0.06 }]),
  )!;
  const primitives = gltf.meshes![0]!.primitives;
  for (const prim of primitives.slice(1)) {
    for (const key of ['TEXCOORD_0', POM_BOUNDS_ATTRIBUTE]) {
      prim.attributes[key] = primitives[0]!.attributes[key]!;
    }
  }
  return encodeGlb(gltf, binChunk);
};

const checkRoundedEdge = () => {
  const files = [10, 20, 30, 40].map((red) => ({
    path: 'models/edge' + red + '.glb',
    bytes: transformed(red, 0.83333333, 0),
  }));
  const packed = packSharedWorldPropAtlas(files);
  assert.equal(packed.stats.atlasWidth, 16);
  const charts = packed.files.map(({ bytes }) => checkChart(bytes, 0.04));
  assert.ok(charts.some((bounds) => bounds[2] === 21846 / 65535));
};

const mismatched = () => {
  const { gltf, binChunk } = parseGlb(makeGlb([relief, relief]))!;
  const [valid, invalid] = gltf.meshes![0]!.primitives;
  invalid!.attributes.TEXCOORD_0 = valid!.attributes.TEXCOORD_0!;
  const acc = gltf.accessors![invalid!.attributes[POM_BOUNDS_ATTRIBUTE]!]!;
  const start = gltf.bufferViews![acc.bufferView!]!.byteOffset!;
  // Only the second vertex misses its chart. Aggregate bounds still cover the quad.
  new DataView(binChunk.buffer, binChunk.byteOffset + start).setUint16(8 + 4, 32767, true);
  return encodeGlb(gltf, binChunk);
};

export const checkAtlasRelief = () => {
  checkRoundedEdge();
  const standalone = [
    makeGlb([{ ...relief, chart: [0, 0, 32767, 65535] }]),
    makeGlb([{ ...relief, chart: undefined }]),
    makeGlb([{ ...relief, pomDepthM: 0.06 }]),
    makeGlb([{ ...relief, chart: [123, 0, 0, 65535] }]),
    makeGlb([{ ...relief, mrPng: undefined }]),
  ];
  const files = [mixed(), transformed(), makeGlb([{ uvs, basePng: png(45) }]), ...standalone].map(
    (bytes, i) => ({ path: 'models/p' + i + '.glb', bytes }),
  );
  const packed = packSharedWorldPropAtlas(files);
  assert.equal(packed.stats.propsPacked, 3);
  assert.equal(packed.stats.texturesMerged, 3);
  const a = checkChart(packed.files[0]!.bytes, 0.02);
  assert.deepEqual(checkChart(packed.files[0]!.bytes, 0.03, 1), a);
  assert.deepEqual(checkChart(packed.files[0]!.bytes, 0.06, 2), [0, 0, 1, 1]);
  const b = checkChart(packed.files[1]!.bytes, 0.04);
  assert.ok(a[2]! < b[0]! || b[2]! < a[0]! || a[3]! < b[1]! || b[3]! < a[1]!);
  assert.notDeepEqual(packed.files[2]!.bytes, files[2]!.bytes);
  assert.deepEqual(packed.files.slice(3), files.slice(3));
  // Equal UNORM16 endpoints coincide even when 1/3 rounds upward as FLOAT.
  const third = {
    ...relief,
    ushortUv: true,
    uvs: uvs.map((value, i) => (i % 2 ? value : value / 3)),
    chart: [0, 0, 21845, 65535],
  };
  const shared = packSharedWorldPropAtlas([
    { path: 'models/third.glb', bytes: makeGlb([third]) },
    { path: 'models/shared.glb', bytes: mismatched() },
    files[1]!,
  ]);
  assert.equal(shared.stats.propsPacked, 3);
  const bytes = shared.files[1]!.bytes;
  assert.notDeepEqual(checkChart(bytes, 0.02), [0, 0, 1, 1]);
  const { gltf, binChunk } = parseGlb(bytes)!;
  const attr = gltf.meshes![0]!.primitives[1]!.attributes;
  assert.deepEqual(readVec2Accessor(gltf, binChunk, attr.TEXCOORD_0!), new Float32Array(uvs));
};
