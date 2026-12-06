import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldHorizonOuterHalf } from '../../../../project/world/limits';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileGltfPrimitive } from '../mesh/primitive';
import { quantizeGltfDocument } from '../mesh/quantize';
import { ATLAS_ALBEDO_SLOT_COUNT, atlasSlotAlbedoSrgb } from './worldAtlas';
import type { GreedyMeshBuffers } from './worldBuffer';
import { WATER_FLUSH_OFFSET } from './worldColumns';
import { appendOuterHorizonRings } from './worldLodRing';
import { buildWaterMaterialSlots, compileWaterPrimitive } from './worldWaterLook';

const OCEAN_SKIRT_OUTER_M = 4200;
const OCEAN_SKIRT_SEGMENTS = 8;

const hasPerimeterOceanWater = (product: WorldProduct): boolean => {
  if (product.source.terrain.edge === 'ocean') return true;
  const hf = product.heightfield;
  const n = hf.gridSize;
  for (let i = 0; i < n; i += 1) {
    for (const idx of [i, (n - 1) * n + i, i * n, i * n + (n - 1)]) {
      if (hf.heights[idx]! <= hf.seaLevel && hf.waterLevel[idx]! > hf.seaLevel) return true;
    }
  }
  return false;
};

const alignOuterWaterY = (water: GreedyMeshBuffers, fromVert: number, seaY: number): void => {
  for (let v = fromVert; v < water.positions.length / 3; v += 1) {
    const ny = water.normals[v * 3 + 1]!;
    if (ny > 0.5) water.positions[v * 3 + 1] = seaY;
  }
};

const appendInfiniteOceanSkirt = (product: WorldProduct, water: GreedyMeshBuffers): void => {
  if (!hasPerimeterOceanWater(product)) return;
  const hf = product.heightfield;
  const innerHalf = worldHorizonOuterHalf(hf.size, hf.chunkSize);
  const outerR = Math.max(OCEAN_SKIRT_OUTER_M, innerHalf + 2048);
  const y = hf.seaLevel + WATER_FLUSH_OFFSET;
  const innerRing: readonly (readonly [number, number])[] = [
    [0, -innerHalf],
    [-innerHalf, -innerHalf],
    [-innerHalf, 0],
    [-innerHalf, innerHalf],
    [0, innerHalf],
    [innerHalf, innerHalf],
    [innerHalf, 0],
    [innerHalf, -innerHalf],
  ];
  const base = water.positions.length / 3;
  for (let i = 0; i < OCEAN_SKIRT_SEGMENTS; i += 1) {
    const [ix, iz] = innerRing[i]!;
    const ang = (i / OCEAN_SKIRT_SEGMENTS) * Math.PI * 2;
    const ox = -Math.sin(ang) * outerR;
    const oz = -Math.cos(ang) * outerR;
    water.positions.push(ix, y, iz, ox, y, oz);
    water.uvs.push(ix / 8, iz / 8, ox / 8, oz / 8);
    for (let k = 0; k < 2; k += 1) {
      water.normals.push(0, 1, 0);
      water.uv1!.push(0, 0);
      water.depth!.push(12);
    }
  }
  for (let i = 0; i < OCEAN_SKIRT_SEGMENTS; i += 1) {
    const next = (i + 1) % OCEAN_SKIRT_SEGMENTS;
    const [i0, o0, i1, o1] = [base + i * 2, base + i * 2 + 1, base + next * 2, base + next * 2 + 1];
    water.indices.push(i0, o0, o1, i0, o1, i1);
  }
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

/**
 * Meshes only the outer horizon perimeter beyond `[-half, +half]^2` (filtering out interior
 * chunk-overlapping triangles at compile time) aligned inside virtual `chunkSize` tiles.
 */
const buildHorizonMesh = (product: WorldProduct): HorizonMesh => {
  const hf = product.heightfield;
  const out: HorizonMesh = {
    positions: [],
    normals: [],
    entries: [],
    indices: [],
    water: { positions: [], normals: [], uvs: [], uv1: [], depth: [], colors: [], indices: [] },
  };
  appendOuterHorizonRings(product, out);
  if (product.source.terrain.edge === 'ocean') {
    alignOuterWaterY(out.water, 0, hf.seaLevel + WATER_FLUSH_OFFSET);
  }
  appendInfiniteOceanSkirt(product, out.water);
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
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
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
  const waterPrim = water ? compileWaterPrimitive(writer, mesh.water, 1) : null;
  const bin = writer.toUint8Array();
  const compressed = compressGltfWithMeshoptSync(
    quantizeGltfDocument({
      document: buildHorizonGltfDoc(`${product.id}_horizon`, writer, prim, imgBv, water, waterPrim),
      binary: bin,
    }),
  );
  return buildGlb(compressed.document, compressed.binary);
};
