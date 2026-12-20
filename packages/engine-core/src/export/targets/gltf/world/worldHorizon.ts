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
import { oceanPadding } from './worldOceanBed';
import { appendOceanExtension } from './worldOceanMesh';
import { appendOuterHorizonRings, type HorizonMesh } from './worldLodRing';
import { buildVoxelRegionMesh } from './worldMesh';
import { fbm2d } from '../../../../math/noise';
import {
  ridgedMultifractal2d,
  sampleGridBilinear,
  warpedRidged2d,
} from '../../../../compiler/world/noise';
import { smoothstep } from '@ashfox/internal-contracts';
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

const outerLandlockedSubSteps = (
  cx: number,
  cz: number,
  hf: WorldProduct['heightfield'],
): number => {
  const cs = hf.chunkSize;
  if (cs < 64) return 1;
  const distX = cx < 0 ? -cx : cx >= hf.chunksPerAxis ? cx - hf.chunksPerAxis + 1 : 0;
  const distZ = cz < 0 ? -cz : cz >= hf.chunksPerAxis ? cz - hf.chunksPerAxis + 1 : 0;
  const dist = Math.max(distX, distZ);
  if (dist === 1) return Math.min(8, Math.max(4, Math.floor(cs / 8)));
  if (dist === 2) return 4;
  if (dist <= 4) return 2;
  return 1;
};

const outerLandlockedStepAt = (hf: WorldProduct['heightfield'], wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const cs = hf.chunkSize;
  const cx = Math.floor((wx + half) / cs);
  const cz = Math.floor((wz + half) / cs);
  if (cx >= 0 && cx < hf.chunksPerAxis && cz >= 0 && cz < hf.chunksPerAxis) {
    return cs / 8;
  }
  return cs / outerLandlockedSubSteps(cx, cz, hf);
};

// Smooth, continuous outer ridge height anchored to the playable border elevation so flat
// basins/salt pans never erupt into instant vertical skyscraper walls right past the rim.
const sampleLandlockedHorizonHeight = (product: WorldProduct, wx: number, wz: number): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const cx = Math.max(-half, Math.min(half, wx));
  const cz = Math.max(-half, Math.min(half, wz));
  const borderH = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, cz);
  const edgeDist = Math.hypot(wx - cx, wz - cz);
  if (edgeDist <= 1e-4) return Math.round(borderH);
  const seed = product.source.terrain.seed;
  const baseRelief = Math.max(24, hf.heightMax - hf.seaLevel);
  const nearLift = smoothstep(0, 260, edgeDist);
  const farLift = smoothstep(140, 680, edgeDist);
  const roll = fbm2d(wx * 0.0022, wz * 0.0022, seed + 1601, 3) * 0.5 + 0.5;
  const ridge = warpedRidged2d(wx, wz, 0.002, seed + 1409, 95, 4);
  const spur = ridgedMultifractal2d(wx * 0.0046, wz * 0.0046, seed + 1877, 3);
  const shape = roll * 0.28 + ridge * 0.52 + spur * 0.2;
  // Blend smoothly from the border elevation into gentle foothills then distant peaks.
  const ridgeTarget =
    hf.seaLevel +
    Math.max(6, borderH - hf.seaLevel) * 0.65 +
    shape * baseRelief * (0.45 + 0.95 * farLift);
  const h = borderH * (1 - nearLift) + ridgeTarget * nearLift;
  const quant = edgeDist > 420 ? 4 : edgeDist > 128 ? 2 : 1;
  return Math.round(h / quant) * quant;
};

const pushHorizonQuad = (
  dst: HorizonMesh,
  corners: readonly number[],
  normal: readonly [number, number, number],
  slot: number,
): void => {
  const base = dst.positions.length / 3;
  for (let i = 0; i < 12; i += 1) dst.positions.push(corners[i]!);
  for (let v = 0; v < 4; v += 1) {
    dst.normals.push(normal[0], normal[1], normal[2]);
    dst.entries.push(slot);
  }
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const emitVerticalOuterFace = (
  dst: HorizonMesh,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  seg0: number,
  seg1: number,
  yBottom: number,
  yTop: number,
  slot: number,
): void => {
  if (yTop <= yBottom) return;
  if (axis === 'x') {
    const corners =
      sign > 0
        ? [fixed, yBottom, seg1, fixed, yBottom, seg0, fixed, yTop, seg0, fixed, yTop, seg1]
        : [fixed, yBottom, seg0, fixed, yBottom, seg1, fixed, yTop, seg1, fixed, yTop, seg0];
    pushHorizonQuad(dst, corners, [sign, 0, 0], slot);
    return;
  }
  const corners =
    sign > 0
      ? [seg0, yBottom, fixed, seg1, yBottom, fixed, seg1, yTop, fixed, seg0, yTop, fixed]
      : [seg1, yBottom, fixed, seg0, yBottom, fixed, seg0, yTop, fixed, seg1, yTop, fixed];
  pushHorizonQuad(dst, corners, [0, 0, sign], slot);
};

const emitLandlockedFace = (
  product: WorldProduct,
  dst: HorizonMesh,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  a0: number,
  step: number,
  h: number,
  wallSlot: number,
  edgeFloor: number,
): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const probe = fixed + sign * 0.5;
  const touchesPlayable = Math.abs(probe) < half && Math.abs(a0 + step * 0.5) < half;
  // Mathematically seal every playable-border wall down below the lowest terrain floor (fixes I4).
  if (touchesPlayable) {
    emitVerticalOuterFace(dst, axis, sign, fixed, a0, a0 + step, edgeFloor, h, wallSlot);
    return;
  }
  const nStep = outerLandlockedStepAt(
    hf,
    axis === 'x' ? probe : a0 + 0.5,
    axis === 'x' ? a0 + 0.5 : probe,
  );
  const count = nStep < step ? Math.max(1, Math.round(step / nStep)) : 1;
  const segLen = step / count;
  const nAcross = fixed + sign * nStep * 0.5;
  for (let i = 0; i < count; i += 1) {
    const seg0 = a0 + i * segLen;
    const seg1 = seg0 + segLen;
    const nAlong = Math.floor((seg0 + half + 1e-6) / nStep) * nStep - half + nStep * 0.5;
    const nH = sampleLandlockedHorizonHeight(
      product,
      axis === 'x' ? nAcross : nAlong,
      axis === 'x' ? nAlong : nAcross,
    );
    const bot = nH < h ? nH : h;
    if (h > bot) emitVerticalOuterFace(dst, axis, sign, fixed, seg0, seg1, bot, h, wallSlot);
  }
};

const emitLandlockedColumn = (
  product: WorldProduct,
  dst: HorizonMesh,
  surface: ReturnType<typeof sourceTable>,
  x0: number,
  z0: number,
  step: number,
  edgeFloor: number,
): void => {
  const hf = product.heightfield;
  const [wx, wz] = [x0 + step * 0.5, z0 + step * 0.5];
  const [x1, z1] = [x0 + step, z0 + step];
  const h = sampleLandlockedHorizonHeight(product, wx, wz);
  const idx = columnGridIndex(hf, wx, wz);
  const biomeIdx = hf.biomes[idx]!;
  const biome = hf.biomeProfiles[biomeIdx]!;
  const topSlot = surface.index(biome.base);
  const strata = surface.biomeStrata?.[biomeIdx] ?? surface.strata[topSlot]!;
  const wallSlot = h - hf.seaLevel > 36 ? strata[1] : strata[0];
  pushHorizonQuad(dst, [x0, h, z0, x0, h, z1, x1, h, z1, x1, h, z0], [0, 1, 0], topSlot);
  emitLandlockedFace(product, dst, 'x', 1, x1, z0, step, h, wallSlot, edgeFloor);
  emitLandlockedFace(product, dst, 'x', -1, x0, z0, step, h, wallSlot, edgeFloor);
  emitLandlockedFace(product, dst, 'z', 1, z1, x0, step, h, wallSlot, edgeFloor);
  emitLandlockedFace(product, dst, 'z', -1, z0, x0, step, h, wallSlot, edgeFloor);
};

const appendLandlockedOuterHorizon = (product: WorldProduct, dst: HorizonMesh): void => {
  const hf = product.heightfield;
  const cs = hf.chunkSize;
  const half = hf.size * 0.5;
  const surface = sourceTable(product);
  const padChunks = oceanPadding(hf);
  const minC = -padChunks;
  const maxC = hf.chunksPerAxis - 1 + padChunks;
  const edgeFloor = Math.min(hf.heightMin - 16, hf.seaLevel - 16);
  for (let cz = minC; cz <= maxC; cz += 1) {
    const insideZ = cz >= 0 && cz < hf.chunksPerAxis;
    for (let cx = minC; cx <= maxC; cx += 1) {
      if (insideZ && cx >= 0 && cx < hf.chunksPerAxis) continue;
      const subN = outerLandlockedSubSteps(cx, cz, hf);
      const step = cs / subN;
      const ox = -half + cx * cs;
      const oz = -half + cz * cs;
      for (let lz = 0; lz < subN; lz += 1) {
        for (let lx = 0; lx < subN; lx += 1) {
          emitLandlockedColumn(
            product,
            dst,
            surface,
            ox + lx * step,
            oz + lz * step,
            step,
            edgeFloor,
          );
        }
      }
    }
  }
};

const alignOuterWallQuad = (
  positions: number[],
  normals: number[],
  i0: number,
  half: number,
  edgeFloor: number,
): void => {
  if (Math.abs(normals[i0 + 1]!) > 0.999) return;
  const isConstX = Math.abs(positions[i0]! - positions[i0 + 6]!) < 1e-4;
  const isConstZ = Math.abs(positions[i0 + 2]! - positions[i0 + 8]!) < 1e-4;
  if (!isConstX && !isConstZ) return;
  const nx = isConstX ? (normals[i0]! >= 0 ? 1 : -1) : 0;
  const nz = isConstZ ? (normals[i0 + 2]! >= 0 ? 1 : -1) : 0;
  for (let k = 0; k < 4; k += 1) {
    const o = i0 + k * 3;
    normals[o] = nx;
    normals[o + 1] = 0;
    normals[o + 2] = nz;
  }
  const fixed = isConstX ? positions[i0]! : positions[i0 + 2]!;
  if (Math.abs(Math.abs(fixed) - half) >= 0.05) return;
  const ys = [positions[i0 + 1]!, positions[i0 + 4]!, positions[i0 + 7]!, positions[i0 + 10]!];
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  if (maxY <= minY + 1e-4) return;
  const targetFloor = Math.min(minY, edgeFloor);
  for (let k = 0; k < 4; k += 1) {
    const o = i0 + k * 3;
    if (Math.abs(positions[o + 1]! - minY) < 1e-3) positions[o + 1] = targetFloor;
  }
};

// Repairs ocean-world outer quads emitted by `appendOuterHorizonRings`: restores exact orthogonal
// unit normals on vertical walls and seals playable-border skirts below the lowest terrain floor.
const repairOuterHorizonQuads = (
  product: WorldProduct,
  mesh: HorizonMesh,
  startVertex: number,
): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const edgeFloor = Math.min(hf.heightMin - 16, hf.seaLevel - 16);
  const count = mesh.positions.length / 3;
  for (let v = startVertex; v + 3 < count; v += 4) {
    alignOuterWallQuad(mesh.positions, mesh.normals, v * 3, half, edgeFloor);
  }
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
  const outerStartVertex = out.positions.length / 3;
  if (product.source.terrain.edge === 'ocean') {
    appendOuterHorizonRings(product, out);
    repairOuterHorizonQuads(product, out, outerStartVertex);
  } else {
    appendLandlockedOuterHorizon(product, out);
  }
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

const resolveMountainTone = (
  hf: WorldProduct['heightfield'],
  biomeHorizons: readonly (number | undefined)[],
  frost: number,
  cx: number,
  cy: number,
  cz: number,
  ny: number,
  fallback: number,
): number => {
  const half = hf.size * 0.5;
  const relY = cy - hf.seaLevel;
  if (relY <= 2.5) return fallback;
  if (Math.abs(cx) < half - 0.5 && Math.abs(cz) < half - 0.5 && relY < 32) return fallback;
  if (relY > Math.max(112, hf.heightMax * 1.4) && ny > 0.55) return frost;
  return biomeHorizons[hf.biomes[columnGridIndex(hf, cx, cz)]!] ?? fallback;
};

const applyHorizonMountainTones = (
  product: WorldProduct,
  mesh: HorizonMesh,
  palette: HorizonPalette,
): void => {
  const hf = product.heightfield;
  const table = sourceTable(product);
  const natural = table.horizon;
  const frost = palette.addColor([186, 196, 206]);
  // Preserve each biome's representative color across coarse outer rings (blend subtly with
  // authored horizon hex instead of replacing outer mountains with flat monotone grey).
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
    if (natural.has(entries[a0]!)) {
      const face = quad
        ? [a0, indices[t + 1]!, indices[t + 2]!, a0 + 3]
        : [a0, indices[t + 1]!, indices[t + 2]!];
      const s = 1 / face.length;
      const cx = face.reduce((acc, idx) => acc + positions[idx * 3]!, 0) * s;
      const cy = face.reduce((acc, idx) => acc + positions[idx * 3 + 1]!, 0) * s;
      const cz = face.reduce((acc, idx) => acc + positions[idx * 3 + 2]!, 0) * s;
      const tone = resolveMountainTone(
        hf,
        biomeHorizons,
        frost,
        cx,
        cy,
        cz,
        normals[a0 * 3 + 1]!,
        entries[a0]!,
      );
      for (const idx of face) entries[idx] = tone;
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
