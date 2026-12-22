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
import { createWaterMeshBuffers } from './worldSkyExposure';
import { WATER_UV_METRES } from './waterUv';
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

const clearBuf = (b: GreedyMeshBuffers): void => {
  for (const a of [b.positions, b.normals, b.uvs, b.uv1, b.depth, b.cascade, b.colors, b.indices]) {
    if (a) a.length = 0;
  }
};

interface WaterBucket {
  readonly bodyIndex: number;
  readonly isCascade: boolean;
  readonly buf: GreedyMeshBuffers;
  flatTable: Int32Array;
  flatCount: number;
}

const mixHash = (h: number, v: number): number => Math.imul(h ^ ((v * 1024) | 0), 16777619);

const hashWaterVert = (b: GreedyMeshBuffers, i: number): number => {
  const [p, uv1, d, c, i3, i2] = [b.positions, b.uv1!, b.depth!, b.cascade!, i * 3, i * 2];
  let h = mixHash(2166136261, p[i3]!);
  h = mixHash(h, p[i3 + 1]!);
  h = mixHash(h, p[i3 + 2]!);
  h = mixHash(h, uv1[i2]!);
  h = mixHash(h, uv1[i2 + 1]!);
  h = mixHash(h, d[i]!);
  h = mixHash(h, c[i3]!);
  h = mixHash(h, c[i3 + 1]!);
  return mixHash(h, c[i3 + 2]!) >>> 0;
};

const sameWaterVert = (
  dst: GreedyMeshBuffers,
  di: number,
  src: GreedyMeshBuffers,
  si: number,
): boolean => {
  const [d3, d2, s3, s2] = [di * 3, di * 2, si * 3, si * 2];
  return (
    dst.positions[d3] === src.positions[s3] &&
    dst.positions[d3 + 1] === src.positions[s3 + 1] &&
    dst.positions[d3 + 2] === src.positions[s3 + 2] &&
    dst.uv1![d2] === src.uv1![s2] &&
    dst.uv1![d2 + 1] === src.uv1![s2 + 1] &&
    dst.depth![di] === src.depth![si] &&
    dst.cascade![d3] === src.cascade![s3] &&
    dst.cascade![d3 + 1] === src.cascade![s3 + 1] &&
    dst.cascade![d3 + 2] === src.cascade![s3 + 2]
  );
};

const growFlatTable = (bucket: WaterBucket): void => {
  const next = new Int32Array(bucket.flatTable.length * 2).fill(-1);
  const mask = next.length - 1;
  for (const vi of bucket.flatTable) {
    if (vi < 0) continue;
    let slot = hashWaterVert(bucket.buf, vi) & mask;
    while (next[slot] !== -1) slot = (slot + 1) & mask;
    next[slot] = vi;
  }
  bucket.flatTable = next;
};

const flatFlags = (src: GreedyMeshBuffers, vc: number): Uint8Array => {
  const { positions: p, normals: n, uvs: u, indices } = src;
  const flags = new Uint8Array(vc);
  const minArea = 1e-10 * WATER_UV_METRES * WATER_UV_METRES;
  const okUv = (i: number): boolean =>
    n[i * 3] === 0 &&
    n[i * 3 + 1] === 1 &&
    n[i * 3 + 2] === 0 &&
    u[i * 2] === p[i * 3]! / WATER_UV_METRES &&
    u[i * 2 + 1] === p[i * 3 + 2]! / WATER_UV_METRES;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const [a, b, e] = [indices[t]!, indices[t + 1]!, indices[t + 2]!];
    const [ax, ay, az] = [p[a * 3]!, p[a * 3 + 1]!, p[a * 3 + 2]!];
    const area = Math.abs(
      (p[b * 3]! - ax) * (p[e * 3 + 2]! - az) - (p[e * 3]! - ax) * (p[b * 3 + 2]! - az),
    );
    const bit =
      ay === p[b * 3 + 1] && ay === p[e * 3 + 1] && area > minArea && okUv(a) && okUv(b) && okUv(e)
        ? 1
        : 2;
    flags[a] |= bit;
    flags[b] |= bit;
    flags[e] |= bit;
  }
  return flags;
};

const resolveWaterVert = (
  bucket: WaterBucket,
  src: GreedyMeshBuffers,
  i: number,
  isFlat: boolean,
): number => {
  const dst = bucket.buf;
  let slot = -1;
  if (isFlat) {
    if (bucket.flatCount * 2 >= bucket.flatTable.length) growFlatTable(bucket);
    const mask = bucket.flatTable.length - 1;
    slot = hashWaterVert(src, i) & mask;
    while (bucket.flatTable[slot] !== -1) {
      const cand = bucket.flatTable[slot]!;
      if (sameWaterVert(dst, cand, src, i)) return cand;
      slot = (slot + 1) & mask;
    }
  }
  const [i3, i2] = [i * 3, i * 2];
  const out = dst.positions.length / 3;
  dst.positions.push(src.positions[i3]!, src.positions[i3 + 1]!, src.positions[i3 + 2]!);
  dst.normals.push(src.normals[i3]!, src.normals[i3 + 1]!, src.normals[i3 + 2]!);
  dst.uvs.push(src.uvs[i2]!, src.uvs[i2 + 1]!);
  dst.uv1!.push(src.uv1![i2]!, src.uv1![i2 + 1]!);
  dst.depth!.push(src.depth![i]!);
  dst.cascade!.push(src.cascade![i3]!, src.cascade![i3 + 1]!, src.cascade![i3 + 2]!);
  if (slot >= 0) {
    bucket.flatTable[slot] = out;
    bucket.flatCount += 1;
  }
  return out;
};

const drainWater = (buckets: Map<number, WaterBucket>, p: WorldProduct, w: GreedyMeshBuffers) => {
  for (const s of splitWaterBuffersByBody(w, p)) {
    const key = s.bodyIndex * 2 + Number(s.isCascade);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        bodyIndex: s.bodyIndex,
        isCascade: s.isCascade,
        buf: createWaterMeshBuffers(false),
        flatTable: new Int32Array(256).fill(-1),
        flatCount: 0,
      };
      buckets.set(key, bucket);
    }
    const { positions: pos, uvs: uv, uv1, depth: d, cascade: c, indices } = s.buf;
    const vc = pos.length / 3;
    const flags =
      uv.length === vc * 2 && uv1?.length === vc * 2 && d?.length === vc && c?.length === vc * 3
        ? flatFlags(s.buf, vc)
        : null;
    const map = new Int32Array(vc).fill(-1);
    for (const i of indices) {
      if (map[i] === -1) map[i] = resolveWaterVert(bucket, s.buf, i, flags?.[i] === 1);
      bucket.buf.indices.push(map[i]!);
    }
  }
  clearBuf(w);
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
  buckets: Map<number, WaterBucket>,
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
  if (reg.water && reg.water.indices.length > 0) drainWater(buckets, product, reg.water);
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
const buildHorizonMesh = (product: WorldProduct, palette: HorizonPalette) => {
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
    water: createWaterMeshBuffers(false),
  };
  const buckets = new Map<number, WaterBucket>();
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
        buckets,
      );
    }
  }
  const innerIndexCount = out.indices.length;
  appendContinuousOuterHorizon(product, out, palette);
  drainWater(buckets, product, out.water);
  appendOceanExtension(product, out.water);
  drainWater(buckets, product, out.water);
  const waterSlices = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => {
      v.flatTable = new Int32Array(0);
      return { product, bodyIndex: v.bodyIndex, isCascade: v.isCascade, buf: v.buf };
    });
  return { mesh: out, innerIndexCount, waterSlices };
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
  slices: ReturnType<typeof buildHorizonMesh>['waterSlices'],
  product: WorldProduct,
  waterOverride?: AshfoxSettingsOverride['water'],
) => {
  const water = slices.length
    ? buildWaterMaterialSlots(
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
  const matCache = new Map<string, number>();
  const primitives: GltfPrimitive[] = [];
  if (waterBounds) {
    for (const slice of slices) {
      primitives.push(
        ...compileWaterBodyPrimitives(writer, [slice], indices, waterBounds, materials, matCache),
      );
      clearBuf(slice.buf);
    }
  }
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
  const { mesh, innerIndexCount, waterSlices } = buildHorizonMesh(resolvedProduct, palette);
  applyInnerHorizonTones(resolvedProduct, mesh, innerIndexCount, palette);
  const vCoords = mesh.vCoords!;
  const uvs: number[] = [];
  for (let i = 0; i < mesh.entries.length; i += 1) {
    // Flip V into PNG top-down UV convention with texel-center clamping.
    const uvY = 1 - (0.5 + vCoords[i]! * (HORIZON_RAMP_ROWS - 1)) / HORIZON_RAMP_ROWS;
    uvs.push(palette.uFor(mesh.entries[i]!), uvY);
  }
  const writer = new GltfBinaryWriter({ deferVertexCache: true });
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
  for (const a of [mesh.positions, mesh.normals, mesh.entries, mesh.vCoords!, mesh.indices, uvs])
    a.length = 0;
  const imgBv = writer.addBufferView(palette.encodePng());
  const { waterBounds, materials, primitives } = compileHorizonWater(
    writer,
    waterSlices,
    resolvedProduct,
    settings?.water,
  );
  const proxyMesh = buildTowerProxyMesh(product);
  const proxyTex = 1;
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
      samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
      textures: [
        { sampler: 0, source: 0, name: 'horizon_albedo' },
        ...(proxy ? [{ sampler: 0, source: proxyTex, name: 'tower_proxy_bands' }] : []),
      ],
      materials: [...materials, ...(proxy ? [proxy.material] : [])],
    }),
  );
};
