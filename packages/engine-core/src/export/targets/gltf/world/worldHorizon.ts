import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldHorizonStep } from '../../../../project/world/limits';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import {
  ATLAS_ALBEDO_SLOT_COUNT,
  ATLAS_SLOT_ALBEDO,
  atlasSlotAlbedoSrgb,
  atlasSlotAtUv,
} from './worldAtlas';
import { chunkLodBlockSizes } from './worldBorder';
import type { GreedyMeshBuffers } from './worldBuffer';
import { ensureChunkColumnScratch } from './worldColumns';
import { appendOuterHorizonRings } from './worldLodRing';
import { buildVoxelRegionMesh } from './worldMesh';
import { buildWaterMaterialSlots, compileWaterPrimitive } from './worldWaterLook';

/**
 * Horizon water sits half a water quantum (0.25) below its level, so it never shares a plane with
 * chunk water (0.25 grid) or quantized terrain tops when the backdrop draws beneath loaded chunks.
 */
export const HORIZON_WATER_BIAS = -0.125;

const biasWaterHeight = (water: GreedyMeshBuffers): GreedyMeshBuffers => {
  const positions = water.positions.slice();
  for (let i = 1; i < positions.length; i += 3) positions[i] = positions[i]! + HORIZON_WATER_BIAS;
  return { ...water, positions };
};

type Rgb = readonly [number, number, number];

/**
 * One-row albedo palette: every albedo slot's mean albedo (hashed variants share their albedo slot's
 * mean, so they need no entry of their own), then each distinct water colour. Each
 * horizon vertex samples its entry's texel centre, so the horizon stays one textured draw call and
 * carries no vertex colour (no light can be baked into it).
 */
class HorizonPalette {
  readonly colors: Rgb[] = [];

  constructor() {
    for (let s = 0; s < ATLAS_ALBEDO_SLOT_COUNT; s += 1) this.colors.push(atlasSlotAlbedoSrgb(s));
  }

  get width(): number {
    let w = 1;
    while (w < this.colors.length) w *= 2;
    return w;
  }

  encodePng(): Uint8Array {
    const w = this.width;
    const rgba = new Uint8Array(w * 4);
    this.colors.forEach((c, i) => rgba.set([c[0], c[1], c[2], 255], i * 4));
    return encodeCanonicalPng(createCanonicalTextureRaster(w, 1, rgba));
  }
}

interface HorizonMesh {
  readonly positions: number[];
  readonly normals: number[];
  readonly entries: number[];
  readonly indices: number[];
  readonly water: GreedyMeshBuffers;
}

const appendIndexed = (
  dstPos: number[],
  dstNorm: number[],
  dstIdx: number[],
  srcPos: readonly number[],
  srcNorm: readonly number[],
  srcIdx: readonly number[],
): number => {
  const base = dstPos.length / 3;
  for (const v of srcPos) dstPos.push(v);
  for (const v of srcNorm) dstNorm.push(v);
  for (const i of srcIdx) dstIdx.push(i + base);
  return base;
};

const appendHorizonWater = (
  dst: GreedyMeshBuffers,
  src: GreedyMeshBuffers | null | undefined,
): void => {
  if (!src || src.indices.length === 0) return;
  appendIndexed(dst.positions, dst.normals, dst.indices, src.positions, src.normals, src.indices);
  for (const v of src.uv1 ?? []) dst.uv1!.push(v);
  for (const v of src.depth ?? []) dst.depth!.push(v);
};

const appendHorizonChunk = (
  product: WorldProduct,
  ox: number,
  oz: number,
  chunkSize: number,
  stepM: number,
  downsample: { readonly mode: 'min'; readonly layerM: number; readonly baseStepM: number },
  scratch: ReturnType<typeof ensureChunkColumnScratch>,
  dst: HorizonMesh,
): void => {
  const reg = buildVoxelRegionMesh(product, ox, oz, chunkSize, stepM, { downsample, scratch });
  appendIndexed(
    dst.positions,
    dst.normals,
    dst.indices,
    reg.terrain.positions,
    reg.terrain.normals,
    reg.terrain.indices,
  );
  for (let i = 0; i < reg.terrain.uvs.length; i += 2) {
    dst.entries.push(
      ATLAS_SLOT_ALBEDO[atlasSlotAtUv(reg.terrain.uvs[i]!, reg.terrain.uvs[i + 1]!)]!,
    );
  }
  appendHorizonWater(dst.water, reg.water);
};

/**
 * Meshes the horizon one chunk footprint at a time so no horizon triangle crosses a chunk border
 * (streamed-in chunks drop overlapping horizon footprints cleanly). Water stays separate on its own
 * mesh/material with zero vertex colour.
 */
const buildHorizonMesh = (product: WorldProduct): HorizonMesh => {
  const hf = product.heightfield;
  const stepM = Math.min(hf.chunkSize, worldHorizonStep(hf.size));
  const n = Math.max(1, Math.round(hf.chunkSize / stepM));
  const scratch = ensureChunkColumnScratch(null, n * n);
  const half = -hf.size * 0.5;
  const downsample = {
    mode: 'min' as const,
    layerM: hf.size / Math.max(1, Math.round(hf.size / stepM)),
    baseStepM: chunkLodBlockSizes(hf)[0]!,
  };
  const out: HorizonMesh = {
    positions: [],
    normals: [],
    entries: [],
    indices: [],
    water: { positions: [], normals: [], uvs: [], uv1: [], depth: [], colors: [], indices: [] },
  };
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      appendHorizonChunk(
        product,
        half + cx * hf.chunkSize,
        half + cz * hf.chunkSize,
        hf.chunkSize,
        stepM,
        downsample,
        scratch,
        out,
      );
    }
  }
  appendOuterHorizonRings(product, out);
  return out;
};

const buildHorizonGltfDoc = (
  name: string,
  writer: GltfBinaryWriter,
  prim: ReturnType<typeof compileGltfPrimitive>,
  imgBv: number,
  water: ReturnType<typeof buildWaterMaterialSlots> | null,
  waterPrim: ReturnType<typeof compileWaterPrimitive> | null,
): GltfDocument => ({
  asset: { version: '2.0', generator: 'ashfox engine core' },
  ...(water ? { extensionsUsed: ['KHR_materials_ior' as const] } : {}),
  scene: 0,
  scenes: [{ name, nodes: [0] }],
  nodes: [
    { name, mesh: 0, ...(waterPrim ? { children: [1] } : {}) },
    ...(waterPrim ? [{ name: `${name}_water`, mesh: 1 }] : []),
  ],
  buffers: [{ byteLength: writer.byteLength }],
  bufferViews: writer.state.bufferViews,
  accessors: writer.state.accessors,
  meshes: [
    { name, primitives: [prim] },
    ...(waterPrim ? [{ name: `${name}_water`, primitives: [waterPrim] }] : []),
  ],
  images: [
    { bufferView: imgBv, mimeType: 'image/png', name: 'horizon_albedo' },
    ...(water ? [water.image] : []),
  ],
  samplers: [
    { magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 },
    ...(water ? [water.sampler] : []),
  ],
  textures: [{ sampler: 0, source: 0, name: 'horizon_albedo' }, ...(water ? [water.texture] : [])],
  materials: [
    {
      name: 'world_horizon',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicFactor: 0,
        roughnessFactor: 0.94,
      },
    },
    ...(water ? [water.material] : []),
  ],
});

/**
 * Builds the macro voxel horizon (`world_horizon.glb`): one opaque terrain draw sampling the
 * one-row albedo palette (no `COLOR_0`) and, when the world has water, one separate water node/mesh.
 */
export const buildWorldHorizonGlb = (product: WorldProduct): Uint8Array => {
  const palette = new HorizonPalette();
  const mesh = buildHorizonMesh(product);
  const width = palette.width;
  const uvs: number[] = [];
  for (const e of mesh.entries) uvs.push((e + 0.5) / width, 0.5);
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    mesh.positions,
    mesh.normals,
    uvs,
    undefined,
    0,
    mesh.indices,
  );
  const imgBv = writer.addBufferView(palette.encodePng());
  const hasWater = mesh.water.indices.length > 0;
  const water = hasWater ? buildWaterMaterialSlots(writer, 1, 1, 1) : null;
  const waterPrim = water ? compileWaterPrimitive(writer, biasWaterHeight(mesh.water), 1) : null;
  const bin = writer.toUint8Array();
  return buildGlb(
    buildHorizonGltfDoc(`${product.id}_horizon`, writer, prim, imgBv, water, waterPrim),
    bin,
  );
};
