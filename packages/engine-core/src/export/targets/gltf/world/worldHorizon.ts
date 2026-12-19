import type { WorldProduct } from '../../../../compiler/world/contract';
import { resolveProductWater } from '../../../../compiler/world/waterLook';
import type { AshfoxSettingsOverride } from '../../../../settings';
import { worldHorizonStep } from '../../../../project/world/limits';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import {
  computeCanonicalWaterBounds,
  computePositionsBounds,
  GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import type { GltfMaterial, GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import { finalizeGlbSync } from '../mesh/glb';
import { isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { decodeDraftSurface } from './worldTerrainAo';
import { columnGridIndex } from '../../../../compiler/world/columnTop';
import { parseHexRgbBytes } from '../../../../textures/color';
import { sourceTable } from './surfaceRegistry';

import { chunkLodBlockSizes } from './worldBorder';
import { type GreedyMeshBuffers } from './worldBuffer';
import { appendOceanExtension } from './worldOceanMesh';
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

type Rgb = readonly [number, number, number];

/**
 * One-row albedo palette: every albedo slot's mean albedo (hashed variants share their albedo slot's
 * mean, so they need no entry of their own), then each distinct water colour. Each
 * horizon vertex samples its entry's texel centre, so the horizon stays one textured draw call and
 * carries no vertex colour (no light can be baked into it).
 */
class HorizonPalette {
  readonly colors: Rgb[] = [];

  constructor(product: WorldProduct) {
    this.colors.push(...sourceTable(product).albedo);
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
  for (const v of src.cascade!) dst.cascade!.push(v);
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
    const layer = decodeDraftSurface(reg.terrain.uv1?.[i * 2 + 1] ?? 0);
    dst.entries.push(layer);
  }
  appendHorizonWater(dst.water, reg.water);
};

/**
 * Meshes the horizon one chunk footprint at a time so no horizon triangle crosses a chunk border
 * (streamed-in chunks drop overlapping horizon footprints cleanly). Water stays separate on its own
 * mesh with zero vertex colour.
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
  appendOuterHorizonRings(product, out);
  appendOceanExtension(product, out.water);
  return out;
};

const buildHorizonScene = (
  name: string,
  prim: GltfPrimitive,
  terrainBounds: PositionBounds,
  waterPrims: readonly GltfPrimitive[],
  waterBounds: PositionBounds | null,
  proxy: TowerProxyGltf | null,
): { readonly nodes: GltfNode[]; readonly meshes: GltfMesh[] } => {
  const meshes: GltfMesh[] = [
    { name, primitives: [prim], extras: { ashfoxRole: 'horizon', ashfoxCastShadow: false } },
  ];
  const root: GltfNode = {
    name,
    extras: { ashfoxRole: 'horizon', ashfoxCastShadow: false },
  };
  const nodes: GltfNode[] = [root];
  const children: number[] = [];
  if (waterPrims.length > 0 && waterBounds) {
    const mesh =
      meshes.push({
        name: `${name}_water`,
        primitives: [...waterPrims],
        extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
      }) - 1;
    children.push(
      nodes.push({
        name: `${name}_water`,
        mesh,
        translation: [...waterBounds.center],
        scale: [...waterBounds.halfExtent],
        extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
      }) - 1,
    );
  }
  if (proxy) {
    const mesh =
      meshes.push({
        name: `${name}_tower_proxy`,
        primitives: [proxy.prim],
        extras: { ashfoxRole: 'horizon', ashfoxCastShadow: false },
      }) - 1;
    children.push(
      nodes.push({
        name: `${name}_tower_proxy`,
        mesh,
        translation: [...proxy.bounds.center],
        scale: [...proxy.bounds.halfExtent],
        extras: { ashfoxRole: 'horizon', ashfoxCastShadow: false },
      }) - 1,
    );
  }
  if (children.length > 0) {
    const meshNode =
      nodes.push({
        name: `${name}_mesh`,
        mesh: 0,
        translation: [...terrainBounds.center],
        scale: [...terrainBounds.halfExtent],
      }) - 1;
    root.children = [meshNode, ...children];
  } else {
    root.mesh = 0;
    root.translation = [...terrainBounds.center];
    root.scale = [...terrainBounds.halfExtent];
  }
  return { nodes, meshes };
};

const compileHorizonWater = (
  writer: GltfBinaryWriter,
  mesh: HorizonMesh,
  product: WorldProduct,
  waterOverride?: AshfoxSettingsOverride['water'],
) => {
  const slices = splitWaterBuffersByBody(mesh.water, product);
  const water = slices.length
    ? buildWaterMaterialSlots(
        writer,
        1,
        1,
        1,
        waterOverride?.flowSpeed,
        waterOverride?.clarity !== undefined,
        product.water,
        collectWaterBodyMaterialPlans([slices]),
      )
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
  const waterBounds = slices.length
    ? computeCanonicalWaterBounds(slices.map((s) => s.buf.positions))
    : null;
  const primitives = waterBounds
    ? compileWaterBodyPrimitives(writer, slices, indices, waterBounds, materials, new Map())
    : [];
  return { water, waterBounds, materials, primitives };
};

const applyHorizonMountainTones = (
  product: WorldProduct,
  mesh: HorizonMesh,
  palette: HorizonPalette,
): void => {
  const hf = product.heightfield;
  const { size, seaLevel } = hf;
  const half = size * 0.5;
  const natural = sourceTable(product).horizon;
  const rock = palette.addColor([94, 103, 112]);
  const frost = palette.addColor([159, 171, 182]);
  const horizon = hf.biomeProfiles.map((b) =>
    b.climate ? palette.addColor(parseHexRgbBytes(b.horizon)!) : undefined,
  );
  const { positions, normals, entries, indices } = mesh;
  const origIndexCount = indices.length;
  for (let t = 0; t + 2 < origIndexCount; t += 3) {
    const a0 = indices[t]!;
    const quad =
      t + 5 < origIndexCount &&
      indices[t + 1] === a0 + 1 &&
      indices[t + 2] === a0 + 2 &&
      indices[t + 3] === a0 &&
      indices[t + 4] === a0 + 2 &&
      indices[t + 5] === a0 + 3;
    const face = quad
      ? [a0, indices[t + 1]!, indices[t + 2]!, a0 + 3]
      : [a0, indices[t + 1]!, indices[t + 2]!];
    if (natural.has(entries[a0]!)) {
      const s = 1 / face.length;
      const cx = face.reduce((acc, idx) => acc + positions[idx * 3]!, 0) * s;
      const cy = face.reduce((acc, idx) => acc + positions[idx * 3 + 1]!, 0) * s;
      const cz = face.reduce((acc, idx) => acc + positions[idx * 3 + 2]!, 0) * s;
      if (
        (Math.abs(cx) >= half - 0.5 || Math.abs(cz) >= half - 0.5 || cy - seaLevel >= 32) &&
        cy - seaLevel > 2.5
      ) {
        const tone =
          horizon[hf.biomes[columnGridIndex(hf, cx, cz)]!] ??
          (cy - seaLevel > 76 && normals[a0 * 3 + 1]! > 0.55 ? frost : rock);
        for (const idx of face) entries[idx] = tone;
      }
    }
    if (quad) t += 3;
  }
};

/**
 * Builds the macro voxel horizon (`world_horizon.glb`): one opaque terrain draw sampling the
 * one-row albedo palette (no `COLOR_0`) and, when the world has water, one separate water node/mesh.
 */
export const buildWorldHorizonGlb = (
  product: WorldProduct,
  settings?: AshfoxSettingsOverride,
): Uint8Array => {
  const resolvedProduct = resolveProductWater(product, settings);
  const palette = new HorizonPalette(resolvedProduct);
  const mesh = buildHorizonMesh(resolvedProduct);
  applyHorizonMountainTones(resolvedProduct, mesh, palette);
  const width = palette.width;
  const uvs: number[] = [];
  for (const e of mesh.entries) uvs.push((e + 0.5) / width, 0.5);
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
  const terrainBounds = computePositionsBounds([mesh.positions]);
  const prim = compileQuantizedGltfPrimitive(
    writer,
    mesh.positions,
    mesh.normals,
    uvs,
    mesh.indices,
    terrainBounds,
    () => 0,
  );
  const imgBv = writer.addBufferView(palette.encodePng());
  const { water, waterBounds, materials, primitives } = compileHorizonWater(
    writer,
    mesh,
    resolvedProduct,
    settings?.water,
  );
  const proxyMesh = buildTowerProxyMesh(product);
  const proxyTex = water ? 2 : 1;
  const proxy = proxyMesh
    ? compileTowerProxy(writer, proxyMesh, proxyTex, materials.length, worldWindowNight(product))
    : null;
  const name = `${product.id}_horizon`;
  const { nodes, meshes } = buildHorizonScene(
    name,
    prim,
    terrainBounds,
    primitives,
    waterBounds,
    proxy,
  );
  return finalizeGlbSync(
    writer.assembleDocument({
      name,
      nodes,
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
    }),
  );
};
