import { hangingEmissions } from '../../../../../../library/sdk/language/interior';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../../model/scene';
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { CardinalFacing } from '../../../../project/structure/contract';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { getLayerLocal, type ChunkVoxelVolume, type SubVoxelEntry } from './worldChunkVolume';
import { faceSource } from './worldGreedyFace';
import { airCellSkyExposure, SKY_EXPOSURE_MAX, type SkyExposureField } from './worldSkyExposure';
import { computePointSkyAccess } from './worldSkyLight';
import { aoQuadUv1 } from './worldTerrainAo';

interface SubVoxelSkyContext {
  readonly product: WorldProduct;
  readonly field: SkyExposureField;
}

interface SubVoxelExposure {
  readonly up: number;
  readonly down: number;
}

interface SubVoxelSky {
  readonly access: number;
  readonly exposure: SubVoxelExposure;
}

const subVoxelExposure = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
): SubVoxelExposure => {
  const up = airCellSkyExposure(vol, ctx.field, sv.x, sv.y + 1, sv.z);
  const belowY = sv.half === 'top' ? sv.y : sv.y - 1;
  return {
    up,
    down:
      sv.half === 'bottom' && getLayerLocal(vol, sv.x, belowY, sv.z) >= 0
        ? up
        : airCellSkyExposure(vol, ctx.field, sv.x, belowY, sv.z),
  };
};

const sameExposure = (a: SubVoxelExposure, b: SubVoxelExposure): boolean =>
  a.up === b.up && a.down === b.down;

const subSkyAndAo = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
): readonly [number, SubVoxelSky] => {
  const v = vol.skyLight[((sv.z + 1) * vol.stride + (sv.x + 1)) * vol.height + sv.y] ?? 255;
  const sky =
    ctx.product.caves.length > 0
      ? computePointSkyAccess(
          ctx.product,
          vol.originX + (sv.x + 0.5) * vol.stepM,
          vol.minY + (sv.y + 0.5) * vol.stepY,
          vol.originZ + (sv.z + 0.5) * vol.stepM,
        )
      : 1;
  return [0.65 + (v / 255) * 0.35, { access: sky, exposure: subVoxelExposure(vol, ctx, sv) }];
};
const pushBoxMeters = (
  vol: ChunkVoxelVolume,
  buf: TerrainMeshBuffers,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  layer: number,
  ao: number,
  sky: SubVoxelSky,
  skipMask = 0,
  fitTile = false,
): void => {
  const [dx, dy, dz] = [x1 - x0, y1 - y0, z1 - z0];
  const sa = [sky.access, sky.access, sky.access, sky.access] as const;
  const faces: readonly [
    readonly number[],
    readonly [number, number, number],
    number,
    number,
    number,
  ][] = [
    [[x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0], [0, 1, 0], dx, dz, 16],
    [[x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1], [0, -1, 0], dx, dz, 32],
    [[x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1], [0, 0, 1], dx, dy, 4],
    [[x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0], [0, 0, -1], dx, dy, 8],
    [[x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1], [1, 0, 0], dz, dy, 1],
    [[x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0], [-1, 0, 0], dz, dy, 2],
  ];
  const up = sky.exposure.up / SKY_EXPOSURE_MAX;
  const down = sky.exposure.down / SKY_EXPOSURE_MAX;
  for (let faceIdx = 0; faceIdx < faces.length; faceIdx += 1) {
    const [c, n, uSpan, vSpan, bit] = faces[faceIdx]!;
    if ((skipMask & bit) !== 0) continue;
    const faceLayer = fitTile ? layer : faceSource(vol, layer, faceIdx);
    const traits = vol.surface.traits[faceLayer];
    const directional = (traits?.symmetry ?? 'directional') === 'directional';
    const flipV = directional && (traits?.flipV ?? false);
    const [wm, hm] = fitTile || traits?.local ? [1, 1] : [uSpan, vSpan];
    const uv = flipV ? [0, hm, wm, hm, wm, 0, 0, 0] : [0, 0, wm, 0, wm, hm, 0, hm];
    pushTerrainQuad(
      buf,
      c,
      n,
      uv,
      aoQuadUv1(ao, ao, ao, ao, faceLayer),
      false,
      sa,
      n[1] < 0 ? down : up,
    );
  }
};
const slabSolidMask = (vol: ChunkVoxelVolume, sv: SubVoxelEntry): number =>
  (sv.x === vol.n - 1 && getLayerLocal(vol, vol.n, sv.y, sv.z) >= 0 ? 1 : 0) |
  (sv.x === 0 && getLayerLocal(vol, -1, sv.y, sv.z) >= 0 ? 2 : 0) |
  (sv.z === vol.n - 1 && getLayerLocal(vol, sv.x, sv.y, vol.n) >= 0 ? 4 : 0) |
  (sv.z === 0 && getLayerLocal(vol, sv.x, sv.y, -1) >= 0 ? 8 : 0);
/** Slab skip-face bits `0..3` plus top `4..6` and underside `7..9` exposure, so dry and wet never merge. */
const slabMergeMask = (vol: ChunkVoxelVolume, ctx: SubVoxelSkyContext, sv: SubVoxelEntry) => {
  const { up, down } = subVoxelExposure(vol, ctx, sv);
  return slabSolidMask(vol, sv) | (up << 4) | (down << 7);
};
const slabRowMatches = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  grid: Map<number, SubVoxelEntry>,
  done: Uint8Array,
  n: number,
  x0: number,
  z: number,
  w: number,
  layer: number,
  mask: number,
): boolean => {
  for (let k = 0; k < w; k += 1) {
    const idx = z * n + x0 + k;
    const nb = grid.get(idx);
    if (!nb || done[idx] || nb.layer !== layer || slabMergeMask(vol, ctx, nb) !== mask)
      return false;
  }
  return true;
};
const emitSlabRect = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  grid: Map<number, SubVoxelEntry>,
  done: Uint8Array,
  sv: SubVoxelEntry,
  buf: TerrainMeshBuffers,
): void => {
  const mask = slabMergeMask(vol, ctx, sv);
  let w = 1;
  while (
    sv.x + w < vol.n &&
    w < 64 &&
    slabRowMatches(vol, ctx, grid, done, vol.n, sv.x + w, sv.z, 1, sv.layer, mask)
  ) {
    w += 1;
  }
  let d = 1;
  while (
    sv.z + d < vol.n &&
    d < 64 &&
    slabRowMatches(vol, ctx, grid, done, vol.n, sv.x, sv.z + d, w, sv.layer, mask)
  ) {
    d += 1;
  }
  for (let dz = 0; dz < d; dz += 1) {
    for (let dx = 0; dx < w; dx += 1) done[(sv.z + dz) * vol.n + (sv.x + dx)] = 1;
  }
  const x0 = vol.originX + sv.x * vol.stepM;
  const z0 = vol.originZ + sv.z * vol.stepM;
  const y0 = vol.minY + sv.y * vol.stepY + (sv.half === 'top' ? 0.5 : 0);
  const [ao, sky] = subSkyAndAo(vol, ctx, sv);
  pushBoxMeters(
    vol,
    buf,
    x0,
    y0,
    z0,
    x0 + w * vol.stepM,
    y0 + 0.5,
    z0 + d * vol.stepM,
    sv.layer,
    ao,
    sky,
    mask & 15,
  );
};
const emitGreedySlabs = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  slabs: readonly SubVoxelEntry[],
  buf: TerrainMeshBuffers,
): void => {
  if (slabs.length === 0) return;
  const bySlice = new Map<number, Map<number, SubVoxelEntry>>();
  for (const s of slabs) {
    const sk = (s.y << 1) | (s.half === 'top' ? 1 : 0);
    let m = bySlice.get(sk);
    if (!m) {
      m = new Map<number, SubVoxelEntry>();
      bySlice.set(sk, m);
    }
    m.set(s.z * vol.n + s.x, s);
  }
  const done = new Uint8Array(vol.n * vol.n);
  for (const [, grid] of bySlice) {
    done.fill(0);
    for (const [cellIdx, sv] of grid) {
      if (!done[cellIdx]) emitSlabRect(vol, ctx, grid, done, sv, buf);
    }
  }
};
const emitMergedStairRun = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
  len: number,
  alongX: boolean,
  buf: TerrainMeshBuffers,
): void => {
  const x0 = vol.originX + sv.x * vol.stepM;
  const z0 = vol.originZ + sv.z * vol.stepM;
  const y0 = vol.minY + sv.y * vol.stepY;
  const spanX = (alongX ? len : 1) * vol.stepM;
  const spanZ = (alongX ? 1 : len) * vol.stepM;
  const [ao, sky] = subSkyAndAo(vol, ctx, sv);
  const baseY0 = sv.half === 'top' ? y0 + 0.5 : y0;
  const stepY0 = sv.half === 'top' ? y0 : y0 + 0.5;
  pushBoxMeters(vol, buf, x0, baseY0, z0, x0 + spanX, baseY0 + 0.5, z0 + spanZ, sv.layer, ao, sky);
  if (sv.facing === 0)
    pushBoxMeters(vol, buf, x0, stepY0, z0, x0 + spanX, stepY0 + 0.5, z0 + 0.5, sv.layer, ao, sky);
  else if (sv.facing === 180)
    pushBoxMeters(
      vol,
      buf,
      x0,
      stepY0,
      z0 + spanZ - 0.5,
      x0 + spanX,
      stepY0 + 0.5,
      z0 + spanZ,
      sv.layer,
      ao,
      sky,
    );
  else if (sv.facing === 90)
    pushBoxMeters(
      vol,
      buf,
      x0 + spanX - 0.5,
      stepY0,
      z0,
      x0 + spanX,
      stepY0 + 0.5,
      z0 + spanZ,
      sv.layer,
      ao,
      sky,
    );
  else
    pushBoxMeters(vol, buf, x0, stepY0, z0, x0 + 0.5, stepY0 + 0.5, z0 + spanZ, sv.layer, ao, sky);
};
const stairMergeLen = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  s: SubVoxelEntry,
  alongX: boolean,
  lookup: Map<number, SubVoxelEntry>,
  visited: Set<number>,
): number => {
  const exposure = subVoxelExposure(vol, ctx, s);
  let len = 1;
  while (len < 64) {
    const nx = alongX ? s.x + len : s.x;
    const nz = alongX ? s.z : s.z + len;
    if (nx >= vol.n || nz >= vol.n) break;
    const nk = (nz * vol.n + nx) * vol.height + s.y;
    const nb = lookup.get(nk);
    if (
      !nb ||
      visited.has(nk) ||
      nb.layer !== s.layer ||
      nb.facing !== s.facing ||
      nb.half !== s.half ||
      !sameExposure(subVoxelExposure(vol, ctx, nb), exposure)
    )
      break;
    visited.add(nk);
    len += 1;
  }
  return len;
};
const emitGreedyStairs = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  stairs: readonly SubVoxelEntry[],
  buf: TerrainMeshBuffers,
): void => {
  if (stairs.length === 0) return;
  const lookup = new Map<number, SubVoxelEntry>();
  for (const s of stairs) lookup.set((s.z * vol.n + s.x) * vol.height + s.y, s);
  const visited = new Set<number>();
  for (const s of stairs) {
    const k = (s.z * vol.n + s.x) * vol.height + s.y;
    if (visited.has(k)) continue;
    visited.add(k);
    const alongX = s.facing === 0 || s.facing === 180;
    const len = stairMergeLen(vol, ctx, s, alongX, lookup, visited);
    emitMergedStairRun(vol, ctx, s, len, alongX, buf);
  }
};
const hasSubNeighbor = (
  vol: ChunkVoxelVolume,
  subLookup: Map<number, SubVoxelEntry>,
  x: number,
  y: number,
  z: number,
): boolean => {
  if (getLayerLocal(vol, x, y, z) >= 0) return true;
  if (x < 0 || x >= vol.n || z < 0 || z >= vol.n) return false;
  const nb = subLookup.get((z * vol.n + x) * vol.height + y);
  return nb !== undefined && (nb.kind === 'wall' || nb.kind === 'fence' || nb.kind === 'pane');
};
const WALL_ARMS: readonly [number, number, number, number][] = [
  [0.75, 0.3125, 1, 0.6875],
  [0, 0.3125, 0.25, 0.6875],
  [0.3125, 0.75, 0.6875, 1],
  [0.3125, 0, 0.6875, 0.25],
];
const FENCE_ARMS: readonly [number, number, number, number][] = [
  [0.625, 0.4375, 1, 0.5625],
  [0, 0.4375, 0.375, 0.5625],
  [0.4375, 0.625, 0.5625, 1],
  [0.4375, 0, 0.5625, 0.375],
];

const emitPostArms = (
  vol: ChunkVoxelVolume,
  x0: number,
  y0: number,
  y1: number,
  z0: number,
  c: readonly [boolean, boolean, boolean, boolean],
  arms: readonly [number, number, number, number][],
  layer: number,
  ao: number,
  sky: SubVoxelSky,
  buf: TerrainMeshBuffers,
): void => {
  for (let i = 0; i < 4; i += 1) {
    if (!c[i]) continue;
    const [dx0, dz0, dx1, dz1] = arms[i]!;
    pushBoxMeters(vol, buf, x0 + dx0, y0, z0 + dz0, x0 + dx1, y1, z0 + dz1, layer, ao, sky);
  }
};

const emitConnectingMicroBlock = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
  subLookup: Map<number, SubVoxelEntry>,
  buf: TerrainMeshBuffers,
): void => {
  const x0 = vol.originX + sv.x * vol.stepM;
  const y0 = vol.minY + sv.y * vol.stepY;
  const z0 = vol.originZ + sv.z * vol.stepM;
  const [ao, sky] = subSkyAndAo(vol, ctx, sv);
  const c: readonly [boolean, boolean, boolean, boolean] = [
    hasSubNeighbor(vol, subLookup, sv.x + 1, sv.y, sv.z),
    hasSubNeighbor(vol, subLookup, sv.x - 1, sv.y, sv.z),
    hasSubNeighbor(vol, subLookup, sv.x, sv.y, sv.z + 1),
    hasSubNeighbor(vol, subLookup, sv.x, sv.y, sv.z - 1),
  ];
  if (sv.kind === 'wall') {
    pushBoxMeters(
      vol,
      buf,
      x0 + 0.25,
      y0,
      z0 + 0.25,
      x0 + 0.75,
      y0 + 1,
      z0 + 0.75,
      sv.layer,
      ao,
      sky,
    );
    return emitPostArms(vol, x0, y0, y0 + 0.875, z0, c, WALL_ARMS, sv.layer, ao, sky, buf);
  }
  if (sv.kind === 'fence') {
    pushBoxMeters(
      vol,
      buf,
      x0 + 0.375,
      y0,
      z0 + 0.375,
      x0 + 0.625,
      y0 + 1,
      z0 + 0.625,
      sv.layer,
      ao,
      sky,
    );
    emitPostArms(vol, x0, y0 + 0.375, y0 + 0.5, z0, c, FENCE_ARMS, sv.layer, ao, sky, buf);
    return emitPostArms(vol, x0, y0 + 0.75, y0 + 0.875, z0, c, FENCE_ARMS, sv.layer, ao, sky, buf);
  }
  const ax = sv.facing === 90 || sv.facing === 270;
  if (c[0] || c[1] || (!c[2] && !c[3] && !ax)) {
    pushBoxMeters(vol, buf, x0, y0, z0 + 0.4375, x0 + 1, y0 + 1, z0 + 0.5625, sv.layer, ao, sky);
  } else {
    pushBoxMeters(vol, buf, x0 + 0.4375, y0, z0, x0 + 0.5625, y0 + 1, z0 + 1, sv.layer, ao, sky);
  }
};

import { rotateBox } from '../../../../compiler/structure/mesh/shapes';
const PUSH_FACE_BITS: Readonly<Record<CubeFaceDirection, number>> = {
  east: 1,
  west: 2,
  south: 4,
  north: 8,
  up: 16,
  down: 32,
};

const CW_FACES: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];

const rotateSkipMask = (skipMask: number | undefined, rotSteps: number): number => {
  if (!skipMask) return 0;
  let out = 0;
  for (const dir of CW_FACES) {
    if ((skipMask & CUBE_FACE_FRAMES[dir].bit) !== 0) {
      out |= PUSH_FACE_BITS[CW_FACES[(CW_FACES.indexOf(dir) + rotSteps) & 3]!];
    }
  }
  if ((skipMask & CUBE_FACE_FRAMES.up.bit) !== 0) out |= PUSH_FACE_BITS.up;
  if ((skipMask & CUBE_FACE_FRAMES.down.bit) !== 0) out |= PUSH_FACE_BITS.down;
  return out;
};

import { getWindowToneBuffer, type WindowToneBufferMap } from './worldWindowLod';

const emitCenteredGlassQuad = (
  target: TerrainMeshBuffers,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  layer: number,
  ao: number,
  sky: SubVoxelSky,
): void => {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const up = sky.exposure.up / SKY_EXPOSURE_MAX;
  const sa = [sky.access, sky.access, sky.access, sky.access] as const;
  if (dx >= dz) {
    const zMid = (z0 + z1) * 0.5;
    pushTerrainQuad(
      target,
      [x0, y0, zMid, x1, y0, zMid, x1, y1, zMid, x0, y1, zMid],
      [0, 0, 1],
      [0, 0, dx, 0, dx, y1 - y0, 0, y1 - y0],
      aoQuadUv1(ao, ao, ao, ao, layer),
      false,
      sa,
      up,
    );
    return;
  }
  const xMid = (x0 + x1) * 0.5;
  pushTerrainQuad(
    target,
    [xMid, y0, z1, xMid, y0, z0, xMid, y1, z0, xMid, y1, z1],
    [1, 0, 0],
    [0, 0, dz, 0, dz, y1 - y0, 0, y1 - y0],
    aoQuadUv1(ao, ao, ao, ao, layer),
    false,
    sa,
    up,
  );
};

const emitDeclaredBoxes = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
  buf: TerrainMeshBuffers,
  windows?: TerrainMeshBuffers,
  windowTones?: WindowToneBufferMap,
) => {
  const x = vol.originX + sv.x * vol.stepM,
    y = vol.minY + sv.y * vol.stepY,
    z = vol.originZ + sv.z * vol.stepM;
  const [ao, sky] = subSkyAndAo(vol, ctx, sv);
  const rotSteps = sv.facing / 90;
  const dir = CW_FACES[rotSteps]!;
  for (const box of sv.boxes ?? []) {
    const { from: a, to: b } = rotateBox(box, dir);
    const layer = box.surface ? vol.surface.index(box.surface) : sv.layer;
    if (box.layer === 'cutout' && windows && vol.surface.traits[layer]?.paneLod !== undefined) {
      const tone = sv.windowTone ?? 'amber';
      const target =
        tone !== 'amber' && windowTones ? getWindowToneBuffer(windowTones, tone) : windows;
      emitCenteredGlassQuad(
        target,
        x + a[0] / 16,
        y + a[1] / 16,
        z + a[2] / 16,
        x + b[0] / 16,
        y + b[1] / 16,
        z + b[2] / 16,
        layer,
        ao,
        sky,
      );
      continue;
    }
    pushBoxMeters(
      vol,
      buf,
      x + a[0] / 16,
      y + a[1] / 16,
      z + a[2] / 16,
      x + b[0] / 16,
      y + b[1] / 16,
      z + b[2] / 16,
      layer,
      ao,
      sky,
      rotateSkipMask(box.skip_mask, rotSteps),
      box.layer === 'emissive',
    );
  }
};
const emitSimpleSubVoxel = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
  buf: TerrainMeshBuffers,
  windows?: TerrainMeshBuffers,
  windowTones?: WindowToneBufferMap,
): void => {
  const x0 = vol.originX + sv.x * vol.stepM;
  const y0 = vol.minY + sv.y * vol.stepY;
  const z0 = vol.originZ + sv.z * vol.stepM;
  const [ao, sky] = subSkyAndAo(vol, ctx, sv);
  if (sv.kind === 'boxes' || sv.kind === hangingEmissions.lantern)
    return emitDeclaredBoxes(vol, ctx, sv, buf, windows, windowTones);
  if (sv.kind === 'trapdoor') {
    const ty = sv.half === 'top' ? y0 + 0.8125 : y0;
    pushBoxMeters(vol, buf, x0, ty, z0, x0 + 1, ty + 0.1875, z0 + 1, sv.layer, ao, sky);
    return;
  }
  if (sv.kind === 'curb') {
    const h = sv.curbHeightM!;
    pushBoxMeters(vol, buf, x0, y0, z0, x0 + 1, y0 + h, z0 + 1, sv.layer, ao, sky);
    return;
  }
  if (sv.kind === 'drain') {
    pushBoxMeters(vol, buf, x0, y0, z0, x0 + 1, y0 + 0.94, z0 + 1, sv.layer, ao, sky);
    return;
  }
  if (sv.kind === 'carpet')
    pushBoxMeters(vol, buf, x0, y0, z0, x0 + 1, y0 + 0.0625, z0 + 1, sv.layer, ao, sky);
  else pushBoxMeters(vol, buf, x0, y0, z0 + 0.4375, x0 + 1, y0 + 1, z0 + 0.5625, sv.layer, ao, sky);
};

/** Emits greedy-merged slabs, collinear stairs, fences/walls/panes, box assemblies, and lanterns into `buf`. */
export const emitChunkSubVoxels = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  field: SkyExposureField,
  windows?: TerrainMeshBuffers,
  windowTones?: WindowToneBufferMap,
): void => {
  if (vol.subVoxels.length === 0) return;
  const ctx: SubVoxelSkyContext = { product, field };
  const slabs: SubVoxelEntry[] = [];
  const stairs: SubVoxelEntry[] = [];
  const microLookup = new Map<number, SubVoxelEntry>();
  for (const s of vol.subVoxels) {
    if (s.kind === 'slab') slabs.push(s);
    else if (s.kind === 'stair') stairs.push(s);
    else if (s.kind === 'wall' || s.kind === 'fence' || s.kind === 'pane') {
      microLookup.set((s.z * vol.n + s.x) * vol.height + s.y, s);
    }
  }
  emitGreedySlabs(vol, ctx, slabs, buf);
  emitGreedyStairs(vol, ctx, stairs, buf);
  for (const s of vol.subVoxels) {
    if (s.kind === 'wall' || s.kind === 'fence' || s.kind === 'pane') {
      emitConnectingMicroBlock(vol, ctx, s, microLookup, buf);
    } else if (s.kind !== 'slab' && s.kind !== 'stair') {
      emitSimpleSubVoxel(vol, ctx, s, buf, windows, windowTones);
    }
  }
};
