import type { CubeFaceDirection } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import { pushQuad, writeSpecBoxBounds, type MeshCtx, type NonFullScratch } from '../mesh/batch';
import type { BlockRenderLayer } from '../tiles/blocks';
import {
  buildBottomStairMask,
  buildMaskByPredicate,
  emitRuns,
  layerHasMaskMatch,
} from '../mesh/greedyMask';
import { computeFaceShade, SHARED_FACE_SHADE } from '../mesh/lighting';
import { writeSpecBoxUv, type LocalBoxSpec } from '../mesh/shapes';
import * as sv from '../mesh/subvoxel';
import { resolveTrimProfileAt, type TrimProfile } from './trimProfile';

export const DIRS6: readonly CubeFaceDirection[] = ['north', 'south', 'east', 'west', 'up', 'down'];
export const DIR_BIT = {
  north: 1,
  south: 2,
  east: 4,
  west: 8,
  up: 16,
  down: 32,
} as const;

const STRIP_SCRATCH: {
  from: [number, number, number];
  to: [number, number, number];
  tileOverride?: string;
  layer?: BlockRenderLayer;
} = { from: [0, 0, 0], to: [0, 0, 0] };

export type V3 = readonly [number, number, number];
export type StripSpec = readonly [
  number,
  number,
  number,
  number,
  number,
  string,
  number?,
  BlockRenderLayer?,
];

export interface TrimCtx {
  readonly ctx: MeshCtx;
  readonly scratch: NonFullScratch;
  readonly profile: TrimProfile;
}

export const trimSolid = (t: TrimCtx, x: number, y: number, z: number): boolean =>
  sv.isSolidOpaqueAt(t.ctx.grid, t.ctx.descriptors, x, y, z);

export const trimAir = (t: TrimCtx, x: number, y: number, z: number): boolean =>
  sv.isTrueAirAt(t.ctx.grid, t.ctx.descriptors, x, y, z);

export const trimVox = (t: TrimCtx, x: number, y: number, z: number): number =>
  sv.voxelAt(t.ctx.grid, x, y, z);

export const emitTrimBox = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  spec: LocalBoxSpec,
  skipMask = 0,
): number => {
  const { ctx, scratch, profile } = t;
  if (pos[1] < 0 || pos[1] >= ctx.maxY) return 0;
  const [w, _h, d] = ctx.grid.size;
  writeSpecBoxBounds(scratch.from, scratch.to, pos, spec, w / 2, d / 2);
  const layer = spec.layer ?? 'opaque';
  const batch = ctx.batches.get(layer, spec.tileOverride ?? profile.primaryTile);
  const { grid, descriptors, lighting, maxY } = ctx;
  let count = 0;
  for (let i = 0; i < 6; i += 1) {
    if ((skipMask & (1 << i)) !== 0) continue;
    const dir = DIRS6[i]!;
    const shade = computeFaceShade(
      grid,
      descriptors,
      lighting,
      smp[0],
      smp[1],
      smp[2],
      dir,
      layer === 'emissive',
      maxY,
      false,
      scratch.colors,
      SHARED_FACE_SHADE,
    );
    writeSpecBoxUv(dir, spec, scratch.uvs);
    pushQuad(batch, dir, scratch.from, scratch.to, scratch.uvs, shade.colors, shade.flip);
    count += 1;
  }
  return count;
};

export const emitTrimSpecs = (
  t: TrimCtx,
  p: V3,
  specs: readonly LocalBoxSpec[],
  skip = 0,
  smp: V3 = p,
): number =>
  p[1] < 0 || p[1] >= t.ctx.maxY
    ? 0
    : specs.reduce((n, s) => n + emitTrimBox(t, p, smp, s, skip), 0);

export const emitTrimStrip = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  s: StripSpec,
  smp?: V3,
): number => {
  const [ox, oz] = sv.OUTWARD[dir];
  sv.writeStripSpec(STRIP_SCRATCH, dir, s[0], s[1], s[2], s[3], s[4], s[5], s[7] ?? 'opaque');
  const sPos = smp ?? ([pos[0] + ox, pos[1], pos[2] + oz] as const);
  return emitTrimBox(t, pos, sPos, STRIP_SCRATCH, DIR_BIT[sv.OPPOSITE[dir]] | (s[6] ?? 0));
};

export const scanTrimDirRows = (
  w: number,
  d: number,
  fn: (dir: CardinalFacing, ax: boolean, v: number, uMax: number) => number,
): number => {
  let count = 0;
  for (const dir of sv.CARDINALS) {
    const ax = dir === 'north' || dir === 'south';
    for (let v = 0; v < (ax ? d : w); v += 1) count += fn(dir, ax, v, ax ? w : d);
  }
  return count;
};

const isBottomEaveStair = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  eaveDir: CardinalFacing,
): boolean => {
  const v = trimVox(t, x, y, z);
  if (v <= 0 || t.ctx.descriptors[v]!.shape !== 'stair') return false;
  const cached = t.ctx.parsedStates[v]!;
  if (cached.parsed.properties.half === 'top' || sv.OPPOSITE[cached.facing] !== eaveDir)
    return false;
  const [ox, oz] = sv.OUTWARD[eaveDir];
  return trimVox(t, x + ox, y, z + oz) <= 0 && trimVox(t, x + ox, y - 1, z + oz) <= 0;
};

const emitEaveRow = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  y: number,
  fixed: number,
  uMax: number,
  bottomStair: Uint8Array,
): number => {
  const [w, _h, d] = t.ctx.grid.size;
  const voxels = t.ctx.grid.voxels;
  const rowBase = y * w * d + (ax ? fixed * w : fixed);
  const uStep = ax ? 1 : w;
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  return emitRuns(
    0,
    uMax,
    (u) =>
      bottomStair[voxels[rowBase + u * uStep]!] === 1 &&
      isBottomEaveStair(t, ax ? u : fixed, y, ax ? fixed : u, dir),
    (u0, u1) => {
      const mid = at(Math.floor((u0 + u1) / 2));
      const prof = resolveTrimProfileAt(t.ctx.grid, mid[0], y, mid[2], t.profile);
      let sub = emitTrimStrip(t, at(u0), dir, [1.5, 0, (u1 - u0 + 1) * 16, 2, 4, prof.eaveTile]);
      for (let k = u0; k <= u1; k += 3)
        sub += emitTrimStrip(t, at(k), dir, [2.5, 6, 10, 0, 3.5, prof.eaveTile, DIR_BIT.up]);
      return sub;
    },
  );
};

const emitBargeboardCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  if (v <= 0 || t.ctx.descriptors[v]!.shape !== 'stair') return 0;
  const cached = t.ctx.parsedStates[v]!;
  if (cached.parsed.properties.half === 'top') return 0;
  const occSkip =
    (trimVox(t, x, y - 1, z) > 0 ? DIR_BIT.down : 0) |
    (trimVox(t, x, y + 1, z) > 0 ? DIR_BIT.up : 0);
  const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
  let count = 0;
  for (const perp of sv.PERP_DIRS[sv.OPPOSITE[cached.facing]]) {
    const [px, pz] = sv.OUTWARD[perp];
    if (trimVox(t, x + px, y, z + pz) <= 0 && trimVox(t, x - px, y, z - pz) > 0)
      count += emitTrimStrip(t, [x, y, z], perp, [2, 0, 16, 0, 4, prof.eaveTile, occSkip]);
  }
  return count;
};

export const emitRoofEavesAndBargeboards = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  const bottomStair = buildBottomStairMask(t.ctx.descriptors, t.ctx.parsedStates);
  let count = 0;
  for (let y = 1; y < t.ctx.maxY; y += 1) {
    if (!layerHasMaskMatch(t.ctx.grid.voxels, bottomStair, y * w * d, (y + 1) * w * d)) continue;
    count += scanTrimDirRows(w, d, (dir, ax, v, uMax) =>
      emitEaveRow(t, dir, ax, y, v, uMax, bottomStair),
    );
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1)
        if (bottomStair[t.ctx.grid.voxels[(y * d + z) * w + x]!] === 1)
          count += emitBargeboardCell(t, x, y, z);
  }
  return count;
};

const emitChimneyCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const desc = v > 0 ? t.ctx.descriptors[v]! : null;
  if (!desc || desc.shape !== 'full' || !sv.isChimneyBrickTile(desc.top)) return 0;
  if (trimVox(t, x, y - 1, z) !== v || trimVox(t, x, y - 2, z) !== v) return 0;
  let openSides = 0;
  for (const c of sv.CARDINALS)
    if (trimVox(t, x + sv.OUTWARD[c][0], y, z + sv.OUTWARD[c][1]) <= 0) openSides += 1;
  if (openSides < 3) return 0;
  const ab = trimVox(t, x, y + 1, z);
  const onSlab = ab > 0 && t.ctx.descriptors[ab]!.shape === 'slab' && trimVox(t, x, y + 2, z) <= 0;
  if (ab > 0 && !onSlab) return 0;
  const specs = sv.chimneyCapSpecs(desc.top, onSlab);
  return emitTrimSpecs(t, [x, y + 1, z], specs, DIR_BIT.down, [x, onSlab ? y + 2 : y + 1, z]);
};

export const emitChimneyCaps = (t: TrimCtx): number => {
  const [w, h, d] = t.ctx.grid.size;
  const chimneyMask = buildMaskByPredicate(
    t.ctx.descriptors,
    (desc) => desc.shape === 'full' && sv.isChimneyBrickTile(desc.top),
  );
  let count = 0;
  for (let y = 3; y < Math.min(t.ctx.maxY - 1, h - 1); y += 1)
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1)
        if (chimneyMask[t.ctx.grid.voxels[(y * d + z) * w + x]!] === 1)
          count += emitChimneyCell(t, x, y, z);
  return count;
};
