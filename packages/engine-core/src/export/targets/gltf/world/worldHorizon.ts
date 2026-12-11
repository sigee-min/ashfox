import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldHorizonOuterHalf, worldHorizonStep } from '../../../../project/world/limits';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument, GltfMaterial } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileGltfPrimitive } from '../mesh/primitive';
import { quantizeGltfDocument } from '../mesh/quantize';
import { ATLAS_SLOT_COUNT, atlasSlotAlbedoSrgb } from './worldAtlas';
import { chunkLodBlockSizes } from './worldBorder';
import { packWaterDepth, type GreedyMeshBuffers } from './worldBuffer';
import { WATER_FLUSH_OFFSET } from './worldColumns';
import { applyHorizonMountainTones } from './worldHorizonTone';
import { appendOuterHorizonRings } from './worldLodRing';
import { buildVoxelRegionMesh } from './worldMesh';
import { buildTowerProxyMesh, compileTowerProxy, type TowerProxyGltf } from './worldTowerProxy';
import { worldWindowNight } from './worldWindowLod';
import {
  appendWaterMaterialIndices,
  buildWaterMaterialSlots,
  collectWaterBodyMaterialPlans,
  compileWaterBodyPrimitives,
  splitWaterBuffersByBody,
} from './worldWaterLook';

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
      water.depth!.push(packWaterDepth(12, 1));
      water.cascade?.push(0, 0, 0);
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
    for (let s = 0; s < ATLAS_SLOT_COUNT; s += 1) this.colors.push(atlasSlotAlbedoSrgb(s));
  }

  addColor(rgb: Rgb): number {
    this.colors.push(rgb);
    return this.colors.length - 1;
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
  for (const v of src.uvs ?? []) dst.uvs.push(v);
  for (const v of src.uv1 ?? []) dst.uv1!.push(v);
  for (const v of src.depth ?? []) dst.depth!.push(v);
  if (src.cascade && src.cascade.length === src.positions.length) {
    for (const v of src.cascade) dst.cascade!.push(v);
  } else {
    for (let i = 0; i < src.positions.length; i += 1) dst.cascade!.push(0);
  }
};

const appendHorizonChunk = (
  product: WorldProduct,
  ox: number,
  oz: number,
  chunkSize: number,
  stepM: number,
  downsample: {
    readonly mode: 'min';
    readonly layerM: number;
    readonly baseStepM: number;
  },
  dst: HorizonMesh,
): void => {
  const reg = buildVoxelRegionMesh(product, ox, oz, chunkSize, stepM, {
    downsample,
  });
  appendIndexed(
    dst.positions,
    dst.normals,
    dst.indices,
    reg.terrain.positions,
    reg.terrain.normals,
    reg.terrain.indices,
  );
  for (let i = 0; i < reg.terrain.positions.length / 3; i += 1) {
    const layer = Math.round((reg.terrain.uv1?.[i * 2 + 1] ?? 0) * 255);
    dst.entries.push(Math.max(0, Math.min(ATLAS_SLOT_COUNT - 1, layer)));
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
    water: {
      positions: [],
      normals: [],
      uvs: [],
      uv1: [],
      depth: [],
      cascade: [],
      colors: [],
      skipColors: true,
      indices: [],
    },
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
        out,
      );
    }
  }
  const preOuterVerts = out.water.positions.length / 3;
  appendOuterHorizonRings(product, out);
  if (product.source.terrain.edge === 'ocean') {
    alignOuterWaterY(out.water, preOuterVerts, hf.seaLevel + WATER_FLUSH_OFFSET);
  }
  appendInfiniteOceanSkirt(product, out.water);
  return out;
};

const proxyMeshEntry = (name: string, proxy: TowerProxyGltf | null, mesh: number) =>
  proxy
    ? {
        node: {
          name: `${name}_tower_proxy`,
          mesh,
          extras: { ashfoxRole: 'horizon' as const, ashfoxCastShadow: false },
        },
        mesh: {
          name: `${name}_tower_proxy`,
          primitives: [proxy.prim],
          extras: { ashfoxRole: 'horizon' as const, ashfoxCastShadow: false },
        },
      }
    : null;

const buildHorizonSceneEntries = (
  name: string,
  prim: ReturnType<typeof compileGltfPrimitive>,
  waterPrims: readonly ReturnType<typeof compileGltfPrimitive>[],
  proxy: TowerProxyGltf | null,
) => {
  const hasWater = waterPrims.length > 0;
  const proxyEntry = proxyMeshEntry(name, proxy, hasWater ? 2 : 1);
  const children = [...(hasWater ? [1] : []), ...(proxyEntry ? [hasWater ? 2 : 1] : [])];
  const base = buildHorizonBaseEntries(name, prim, waterPrims, children);
  return {
    nodes: [...base.nodes, ...(proxyEntry ? [proxyEntry.node] : [])],
    meshes: [...base.meshes, ...(proxyEntry ? [proxyEntry.mesh] : [])],
  };
};

const buildHorizonBaseEntries = (
  name: string,
  prim: ReturnType<typeof compileGltfPrimitive>,
  waterPrims: readonly ReturnType<typeof compileGltfPrimitive>[],
  children: readonly number[],
) => ({
  nodes: [
    {
      name,
      mesh: 0,
      extras: { ashfoxRole: 'horizon' as const, ashfoxCastShadow: false },
      ...(children.length > 0 ? { children: [...children] } : {}),
    },
    ...(waterPrims.length > 0
      ? [
          {
            name: `${name}_water`,
            mesh: 1,
            extras: { ashfoxRole: 'water' as const, ashfoxCastShadow: false },
          },
        ]
      : []),
  ],
  meshes: [
    {
      name,
      primitives: [prim],
      extras: { ashfoxRole: 'horizon' as const, ashfoxCastShadow: false },
    },
    ...(waterPrims.length > 0
      ? [
          {
            name: `${name}_water`,
            primitives: [...waterPrims],
            extras: { ashfoxRole: 'water' as const, ashfoxCastShadow: false },
          },
        ]
      : []),
  ],
});

const buildHorizonGltfDoc = (
  name: string,
  writer: GltfBinaryWriter,
  prim: ReturnType<typeof compileGltfPrimitive>,
  imgBv: number,
  water: ReturnType<typeof buildWaterMaterialSlots> | null,
  materials: readonly GltfMaterial[],
  waterPrims: readonly ReturnType<typeof compileGltfPrimitive>[],
  proxy: TowerProxyGltf | null,
): GltfDocument => {
  const { nodes, meshes } = buildHorizonSceneEntries(name, prim, waterPrims, proxy);
  const proxyTex = water ? 2 : 1;
  return {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    scene: 0,
    scenes: [{ name, nodes: [0] }],
    nodes,
    buffers: [{ byteLength: writer.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes,
    images: [
      { bufferView: imgBv, mimeType: 'image/png', name: 'horizon_albedo' },
      ...(water ? [water.image] : []),
      ...(proxy
        ? [
            {
              bufferView: proxy.imageBufferView,
              mimeType: 'image/png' as const,
              name: 'tower_proxy_bands',
            },
          ]
        : []),
    ],
    samplers: [
      { magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 },
      ...(water ? [water.sampler] : []),
    ],
    textures: [
      { sampler: 0, source: 0, name: 'horizon_albedo' },
      ...(water ? [water.texture] : []),
      ...(proxy ? [{ sampler: 0, source: proxyTex, name: 'tower_proxy_bands' }] : []),
    ],
    materials: [...materials, ...(proxy ? [proxy.material] : [])],
  };
};

const compileHorizonWater = (
  writer: GltfBinaryWriter,
  mesh: HorizonMesh,
  product: WorldProduct,
) => {
  const slices = splitWaterBuffersByBody(mesh.water, product, 'horizon');
  const water = slices.length
    ? buildWaterMaterialSlots(writer, 1, 1, 1, undefined, collectWaterBodyMaterialPlans([slices]))
    : null;
  const materials: GltfMaterial[] = [
    {
      name: 'world_horizon',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicFactor: 0,
        roughnessFactor: 0.94,
      },
    },
  ];
  const indices = appendWaterMaterialIndices(materials, water);
  return { water, materials, primitives: compileWaterBodyPrimitives(writer, slices, indices) };
};

/**
 * Builds the macro voxel horizon (`world_horizon.glb`): one opaque terrain draw sampling the
 * one-row albedo palette (no `COLOR_0`) and, when the world has water, one separate water node/mesh.
 */
export const buildWorldHorizonGlb = (product: WorldProduct): Uint8Array => {
  const palette = new HorizonPalette();
  const mesh = buildHorizonMesh(product);
  applyHorizonMountainTones(product, mesh, palette);
  const width = palette.width;
  const uvs: number[] = [];
  for (const e of mesh.entries) uvs.push((e + 0.5) / width, 0.5);
  const writer = new GltfBinaryWriter({
    deferVertexCache: isMeshoptEncoderReady(),
  });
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
  const { water, materials, primitives } = compileHorizonWater(writer, mesh, product);
  const proxyMesh = buildTowerProxyMesh(product);
  const proxyTexture = water ? 2 : 1;
  const proxy = proxyMesh
    ? compileTowerProxy(
        writer,
        proxyMesh,
        proxyTexture,
        materials.length,
        worldWindowNight(product),
      )
    : null;
  const bin = writer.toUint8Array();
  const compressed = compressGltfWithMeshoptSync(
    quantizeGltfDocument({
      document: buildHorizonGltfDoc(
        `${product.id}_horizon`,
        writer,
        prim,
        imgBv,
        water,
        materials,
        primitives,
        proxy,
      ),
      binary: bin,
    }),
  );
  return buildGlb(compressed.document, compressed.binary);
};
