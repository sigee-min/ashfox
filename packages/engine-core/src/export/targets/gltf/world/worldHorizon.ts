import type { WorldProduct } from '../../../../compiler/world/contract';
import { columnGridIndex } from '../../../../compiler/world/columnTop';
import { resolveProductWater } from '../../../../compiler/world/waterLook';
import { worldHorizonStep } from '../../../../project/world/limits';
import type { AshfoxSettingsOverride } from '../../../../settings';
import { parseHexRgbBytes } from '../../../../textures/color';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfMaterial, GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import {
  computeCanonicalWaterBounds,
  computePositionsBounds,
  GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { finalizeGlbSync } from '../mesh/glb';
import { isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import {
  appendContinuousOuterHorizon,
  HORIZON_RAMP_ROWS,
  type HorizonRampAllocator,
} from './horizonProxy';
import { sourceTable } from './surfaceRegistry';
import { chunkLodBlockSizes } from './worldBorder';
import { type GreedyMeshBuffers } from './worldBuffer';
import { type HorizonMesh } from './worldLodRing';
import { buildVoxelRegionMesh } from './worldMesh';
import { appendOceanExtension } from './worldOceanMesh';
import { decodeDraftSurface } from './worldTerrainAo';
import { buildTowerProxyMesh, compileTowerProxy, type TowerProxyGltf } from './worldTowerProxy';
import {
  appendWaterMaterialIndices,
  buildWaterMaterialSlots,
  collectWaterBodyMaterialPlans,
  compileWaterBodyPrimitives,
  splitWaterBuffersByBody,
} from './worldWaterLook';
import { worldWindowNight } from './worldWindowLod';

type Rgb = readonly [number, number, number];

/**
 * Biome-derived 2D horizon albedo texture: each slot occupies a 2-pixel-wide vertical column of
 * `HORIZON_RAMP_ROWS` elevation/slope stops. Sampling the column midpoint with linear filtering
 * eliminates horizontal cross-biome bleeding while producing smooth vertical relief gradients in
 * a single draw call with no `COLOR_0` vertex colors.
 */
class HorizonPalette implements HorizonRampAllocator {
  readonly columns: (readonly Rgb[])[] = [];

  constructor(product: WorldProduct) {
    for (const rgb of sourceTable(product).albedo) {
      this.columns.push(Array.from({ length: HORIZON_RAMP_ROWS }, () => rgb));
    }
  }

  addColor(rgb: Rgb): number {
    this.columns.push(Array.from({ length: HORIZON_RAMP_ROWS }, () => rgb));
    return this.columns.length - 1;
  }

  addRamp(stops: readonly Rgb[]): number {
    if (stops.length !== HORIZON_RAMP_ROWS) {
      throw new Error(`Horizon ramp requires ${HORIZON_RAMP_ROWS} stops, got ${stops.length}`);
    }
    this.columns.push(stops);
    return this.columns.length - 1;
  }

  get width(): number {
    let w = 2;
    while (w < this.columns.length * 2) w *= 2;
    return w;
  }

  uFor(slot: number): number {
    return (slot * 2 + 1) / this.width;
  }

  encodePng(): Uint8Array {
    const w = this.width;
    const h = HORIZON_RAMP_ROWS;
    const rgba = new Uint8Array(w * h * 4);
    for (let slot = 0; slot < this.columns.length; slot += 1) {
      const stops = this.columns[slot]!;
      const x0 = slot * 2;
      for (let row = 0; row < h; row += 1) {
        // Flip Y for PNG row 0 = top (`v = 1` in glTF UV space).
        const rgb = stops[h - 1 - row]!;
        const off = (row * w + x0) * 4;
        rgba.set([rgb[0], rgb[1], rgb[2], 255, rgb[0], rgb[1], rgb[2], 255], off);
      }
    }
    return encodeCanonicalPng(createCanonicalTextureRaster(w, h, rgba));
  }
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
    dst.vCoords!.push(0.5);
  }
  appendHorizonWater(dst.water, reg.water);
};

/**
 * Harmonizes playable-chunk horizon natural faces with each biome's authored albedo/horizon blend
 * (no flat gray proxy overrides), leaving outer continuous terrain ramps untouched.
 */
const applyInnerHorizonTones = (
  product: WorldProduct,
  mesh: HorizonMesh,
  innerIndexCount: number,
  palette: HorizonPalette,
): void => {
  const hf = product.heightfield;
  const table = sourceTable(product);
  const natural = table.horizon;
  const biomeHorizons = hf.biomeProfiles.map((b) => {
    const parsed = parseHexRgbBytes(b.horizon);
    if (!parsed) return undefined;
    const baseRgb = table.albedo[table.index(b.base)] ?? parsed;
    return palette.addColor([
      Math.round(baseRgb[0] * 0.72 + parsed[0] * 0.28),
      Math.round(baseRgb[1] * 0.72 + parsed[1] * 0.28),
      Math.round(baseRgb[2] * 0.72 + parsed[2] * 0.28),
    ]);
  });
  const { positions, entries, indices } = mesh;
  for (let t = 0; t + 2 < innerIndexCount; t += 3) {
    const a0 = indices[t]!;
    const quad =
      t + 5 < innerIndexCount &&
      indices[t + 1] === a0 + 1 &&
      indices[t + 2] === a0 + 2 &&
      indices[t + 3] === a0 &&
      indices[t + 4] === a0 + 2 &&
      indices[t + 5] === a0 + 3;
    if (natural.has(entries[a0]!)) {
      const face = quad
        ? [a0, indices[t + 1]!, indices[t + 2]!, a0 + 3]
        : [a0, indices[t + 1]!, indices[t + 2]!];
      const s = 1 / face.length;
      const cx = face.reduce((acc, idx) => acc + positions[idx * 3]!, 0) * s;
      const cy = face.reduce((acc, idx) => acc + positions[idx * 3 + 1]!, 0) * s;
      const cz = face.reduce((acc, idx) => acc + positions[idx * 3 + 2]!, 0) * s;
      if (cy - hf.seaLevel >= 32) {
        const tone = biomeHorizons[hf.biomes[columnGridIndex(hf, cx, cz)]!];
        if (tone !== undefined) for (const idx of face) entries[idx] = tone;
      }
    }
    if (quad) t += 3;
  }
};

/**
 * Meshes the horizon one chunk footprint at a time so no playable-region triangle crosses a chunk
 * border, then appends continuous biome-colored outer terrain rings with analytic normals and a
 * sealed border skirt. Water stays separate on its own mesh with zero vertex colour (`skipColors`).
 */
const buildHorizonMesh = (
  product: WorldProduct,
  palette: HorizonPalette,
): { readonly mesh: HorizonMesh; readonly innerIndexCount: number } => {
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
    vCoords: [],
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
  const innerIndexCount = out.indices.length;
  appendContinuousOuterHorizon(product, out, palette);
  appendOceanExtension(product, out.water);
  return { mesh: out, innerIndexCount };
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

/**
 * Builds the macro voxel horizon (`world_horizon.glb`): one opaque terrain draw sampling the
 * biome-derived ramp texture (no `COLOR_0`) and, when the world has water, one separate water
 * node/mesh.
 */
export const buildWorldHorizonGlb = (
  product: WorldProduct,
  settings?: AshfoxSettingsOverride,
): Uint8Array => {
  const resolvedProduct = resolveProductWater(product, settings);
  const palette = new HorizonPalette(resolvedProduct);
  const { mesh, innerIndexCount } = buildHorizonMesh(resolvedProduct, palette);
  applyInnerHorizonTones(resolvedProduct, mesh, innerIndexCount, palette);
  const vCoords = mesh.vCoords!;
  const uvs: number[] = [];
  for (let i = 0; i < mesh.entries.length; i += 1) {
    // Flip V into PNG top-down UV convention with texel-center clamping.
    const uvY = 1 - (0.5 + vCoords[i]! * (HORIZON_RAMP_ROWS - 1)) / HORIZON_RAMP_ROWS;
    uvs.push(palette.uFor(mesh.entries[i]!), uvY);
  }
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
        { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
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
