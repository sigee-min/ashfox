import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { CARDINALS, DIRS6, OPPOSITE, voxelAt } from '../gridQuery';
import { pushQuad, writeSpecBoxBounds, type MeshCtx, type NonFullScratch } from '../mesh/batch';
import type { BlockRenderLayer } from '../tiles/blocks';
import {
  buildBottomStairMask,
  buildMaskByPredicate,
  emitRuns,
  layerHasMaskMatch,
} from '../mesh/greedyMask';
import { computeFaceShade, FACE_CORNER_TABLE, SHARED_FACE_SHADE } from '../mesh/lighting';
import { writeSpecBoxUv } from '../mesh/faceTexture';
import type { LocalBoxSpec } from '../mesh/subvoxelBox';
import {
  OUTWARD,
  PERP_DIRS,
  chimneyCapSpecs,
  isChimneyBrickTile,
  isSolidOpaqueAt,
  isTrueAirAt,
  writeOutwardBoxSpec,
  writeStripSpec,
} from '../mesh/subvoxelTrim';
import { resolveTrimProfileAt, type TrimProfile } from './trimProfile';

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
type StripSpec = readonly [
  number,
  number,
  number,
  number,
  number,
  string,
  number?,
  BlockRenderLayer?,
];

export type TrimBoxEmitter = (
  pos: V3,
  sample: V3,
  spec: LocalBoxSpec,
  tile: string,
  skipMask: number,
) => number;

export interface TrimOrientedQuad {
  readonly v0: Vec3;
  readonly v1: Vec3;
  readonly v2: Vec3;
  readonly v3: Vec3;
  readonly normal: Vec3;
  readonly uvs: readonly number[];
}

export type TrimStrutEmitter = (
  tile: string,
  quads: readonly TrimOrientedQuad[],
  sample: V3,
  direction: CardinalFacing,
) => number;

export interface TrimCtx {
  readonly ctx: Pick<MeshCtx, 'grid' | 'descriptors' | 'maxY' | 'parsedStates'>;
  readonly emitStrut: TrimStrutEmitter;
  readonly emitBox: TrimBoxEmitter;
  readonly profile: TrimProfile;
}

export const trimSolid = (t: TrimCtx, x: number, y: number, z: number): boolean =>
  isSolidOpaqueAt(t.ctx.grid, t.ctx.descriptors, x, y, z);

export const trimAir = (t: TrimCtx, x: number, y: number, z: number): boolean =>
  isTrueAirAt(t.ctx.grid, t.ctx.descriptors, x, y, z);

export const trimVox = (t: TrimCtx, x: number, y: number, z: number): number =>
  voxelAt(t.ctx.grid, x, y, z);

const SUB_BOX_SCRATCH: {
  from: [number, number, number];
  to: [number, number, number];
} = { from: [0, 0, 0], to: [0, 0, 0] };
const SUB_FROM: [number, number, number] = [0, 0, 0];
const SUB_TO: [number, number, number] = [0, 0, 0];
const SUB_COLORS: number[] = new Array<number>(12).fill(1);

const bilerpCornerColor = (src: readonly number[], u: number, v: number, ch: number): number =>
  (src[ch]! * (1 - u) + src[3 + ch]! * u) * (1 - v) +
  (src[9 + ch]! * (1 - u) + src[6 + ch]! * u) * v;

const writeSubQuadColors = (
  src: readonly number[],
  dir: (typeof DIRS6)[number],
  a: 0 | 2,
  b: 1 | 2,
  fa0: number,
  fa1: number,
  fb0: number,
  fb1: number,
): void => {
  const tbl = FACE_CORNER_TABLE[dir];
  const flipA = tbl[a]! === 1;
  const flipB = tbl[b]! === 1;
  for (let c = 0; c < 4; c += 1) {
    const pa = tbl[c * 3 + a] ? fa1 : fa0;
    const pb = tbl[c * 3 + b] ? fb1 : fb0;
    const u = flipA ? 1 - pa : pa;
    const v = flipB ? 1 - pb : pb;
    const base = c * 3;
    SUB_COLORS[base] = bilerpCornerColor(src, u, v, 0);
    SUB_COLORS[base + 1] = bilerpCornerColor(src, u, v, 1);
    SUB_COLORS[base + 2] = bilerpCornerColor(src, u, v, 2);
  }
};

const splitTrimAxis = (min16: number, max16: number): readonly (readonly [number, number])[] => {
  if (max16 - min16 <= 16 + 1e-6) return [[min16, max16]];
  const out: [number, number][] = [];
  let cur = min16;
  while (cur < max16 - 1e-6) {
    const next = Math.min(max16, (Math.floor((cur + 1e-6) / 16) + 1) * 16);
    if (next - cur > 1e-6) out.push([cur, next]);
    cur = next;
  }
  return out;
};

const faceAxes = (dir: (typeof DIRS6)[number]): readonly [0 | 2, 1 | 2] => [
  dir === 'east' || dir === 'west' ? 2 : 0,
  dir === 'up' || dir === 'down' ? 2 : 1,
];

const emitSubdividedTrimFace = (
  batch: ReturnType<MeshCtx['batches']['get']>,
  dir: (typeof DIRS6)[number],
  pos: V3,
  spec: LocalBoxSpec,
  hw: number,
  hd: number,
  uvs: number[],
  colors: readonly number[],
  flip: boolean,
): number => {
  const [a, b] = faceAxes(dir);
  const [minA, spanA] = [spec.from[a], spec.to[a] - spec.from[a]];
  const [minB, spanB] = [spec.from[b], spec.to[b] - spec.from[b]];
  const uSegs = splitTrimAxis(minA, spec.to[a]);
  const vSegs = splitTrimAxis(minB, spec.to[b]);
  SUB_BOX_SCRATCH.from[0] = spec.from[0];
  SUB_BOX_SCRATCH.from[1] = spec.from[1];
  SUB_BOX_SCRATCH.from[2] = spec.from[2];
  SUB_BOX_SCRATCH.to[0] = spec.to[0];
  SUB_BOX_SCRATCH.to[1] = spec.to[1];
  SUB_BOX_SCRATCH.to[2] = spec.to[2];
  let count = 0;
  for (const [a0, a1] of uSegs) {
    SUB_BOX_SCRATCH.from[a] = a0;
    SUB_BOX_SCRATCH.to[a] = a1;
    const [fa0, fa1] = spanA > 1e-6 ? [(a0 - minA) / spanA, (a1 - minA) / spanA] : [0, 1];
    for (const [b0, b1] of vSegs) {
      SUB_BOX_SCRATCH.from[b] = b0;
      SUB_BOX_SCRATCH.to[b] = b1;
      const [fb0, fb1] = spanB > 1e-6 ? [(b0 - minB) / spanB, (b1 - minB) / spanB] : [0, 1];
      writeSpecBoxBounds(SUB_FROM, SUB_TO, pos, SUB_BOX_SCRATCH, hw, hd);
      writeSpecBoxUv(dir, SUB_BOX_SCRATCH, uvs);
      writeSubQuadColors(colors, dir, a, b, fa0, fa1, fb0, fb1);
      pushQuad(batch, dir, SUB_FROM, SUB_TO, uvs, SUB_COLORS, flip);
      count += 1;
    }
  }
  return count;
};

export const emitTrimBox = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  spec: LocalBoxSpec,
  skipMask = 0,
): number => {
  return pos[1] < 0 || pos[1] >= t.ctx.maxY
    ? 0
    : t.emitBox(pos, smp, spec, spec.tileOverride ?? t.profile.primaryTile, skipMask);
};

export const emitStructureTrimBox = (
  ctx: MeshCtx,
  scratch: NonFullScratch,
  pos: V3,
  smp: V3,
  spec: LocalBoxSpec,
  tile: string,
  skipMask: number,
): number => {
  const [w, _h, d] = ctx.grid.size;
  const [hw, hd] = [w / 2, d / 2];
  writeSpecBoxBounds(scratch.from, scratch.to, pos, spec, hw, hd);
  const layer = spec.layer ?? 'opaque';
  const batch = ctx.batches.get(layer, tile);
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
    const [a, b] = faceAxes(dir);
    if (spec.to[a] - spec.from[a] > 16 + 1e-6 || spec.to[b] - spec.from[b] > 16 + 1e-6) {
      count += emitSubdividedTrimFace(
        batch,
        dir,
        pos,
        spec,
        hw,
        hd,
        scratch.uvs,
        shade.colors,
        shade.flip,
      );
      continue;
    }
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

type OutBoxSpec = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  string,
  number?,
  BlockRenderLayer?,
];

export const emitOutwardBox = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  s: OutBoxSpec,
  smp?: V3,
): number => {
  const [ox, oz] = OUTWARD[dir];
  writeOutwardBoxSpec(
    STRIP_SCRATCH,
    dir,
    s[0],
    s[1],
    s[2],
    s[3],
    s[4],
    s[5],
    s[6],
    s[8] ?? 'opaque',
  );
  const sPos = smp ?? ([pos[0] + ox, pos[1], pos[2] + oz] as const);
  return emitTrimBox(t, pos, sPos, STRIP_SCRATCH, s[7] ?? 0);
};

export const emitTrimStrip = (
  t: TrimCtx,
  pos: V3,
  dir: CardinalFacing,
  s: StripSpec,
  smp?: V3,
): number => {
  const [ox, oz] = OUTWARD[dir];
  writeStripSpec(STRIP_SCRATCH, dir, s[0], s[1], s[2], s[3], s[4], s[5], s[7] ?? 'opaque');
  const sPos = smp ?? ([pos[0] + ox, pos[1], pos[2] + oz] as const);
  return emitTrimBox(t, pos, sPos, STRIP_SCRATCH, DIR_BIT[OPPOSITE[dir]] | (s[6] ?? 0));
};

export const scanTrimDirRows = (
  w: number,
  d: number,
  fn: (dir: CardinalFacing, ax: boolean, v: number, uMax: number) => number,
): number => {
  let count = 0;
  for (const dir of CARDINALS) {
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
  if (cached.parsed.properties.half === 'top' || OPPOSITE[cached.facing] !== eaveDir) return false;
  const [ox, oz] = OUTWARD[eaveDir];
  return trimVox(t, x + ox, y, z + oz) <= 0 && trimVox(t, x + ox, y - 1, z + oz) <= 0;
};

const emitEaveRunDetail = (
  t: TrimCtx,
  dir: CardinalFacing,
  at: (u: number) => V3,
  u0: number,
  u1: number,
  prof: TrimProfile,
): number => {
  const c = prof.slots.crown;
  const span = (u1 - u0 + 1) * 16;
  if (c.eaveStyle === 'sleek_fascia') {
    return (
      emitTrimStrip(t, at(u0), dir, [1.2, 0, span, 1.5, 3.0, c.bracketTile]) +
      emitTrimStrip(t, at(u0), dir, [2.2, 0, span, 3.0, 5.8, c.eaveTile])
    );
  }
  if (c.eaveStyle === 'dentil_course') {
    let sub = emitTrimStrip(t, at(u0), dir, [2.0, 0, span, 3.5, 6.0, c.eaveTile]);
    for (let k = u0; k <= u1; k += 1) {
      sub +=
        emitTrimStrip(t, at(k), dir, [1.6, 2, 6, 0, 3.5, c.bracketTile, DIR_BIT.up]) +
        emitTrimStrip(t, at(k), dir, [1.6, 10, 14, 0, 3.5, c.bracketTile, DIR_BIT.up]);
    }
    return sub;
  }
  const step = c.eaveStyle === 'armored_eave' ? 3 : 2;
  const [yLo, yHi, dTail, uA, uB] =
    c.eaveStyle === 'armored_eave' ? [2.8, 5.5, 2.5, 5, 11] : [3.5, 5.5, 3.2, 6, 10];
  let sub = emitTrimStrip(t, at(u0), dir, [
    c.eaveStyle === 'armored_eave' ? 2.0 : 1.8,
    0,
    span,
    yLo,
    yHi,
    c.eaveTile,
  ]);
  for (let k = u0; k <= u1; k += step) {
    sub += emitTrimStrip(t, at(k), dir, [dTail, uA, uB, 0, yLo, c.bracketTile, DIR_BIT.up]);
  }
  return sub;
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
      return emitEaveRunDetail(t, dir, at, u0, u1, prof);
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
  for (const perp of PERP_DIRS[OPPOSITE[cached.facing]]) {
    const [px, pz] = OUTWARD[perp];
    if (trimVox(t, x + px, y, z + pz) <= 0 && trimVox(t, x - px, y, z - pz) > 0) {
      count += emitTrimStrip(t, [x, y, z], perp, [2.2, 0, 16, 0, 4.4, prof.eaveTile, occSkip]);
      if (trimVox(t, x, y - 1, z) <= 0) {
        count += emitTrimStrip(t, [x, y, z], perp, [
          2.8,
          5.5,
          10.5,
          0,
          2.6,
          prof.slots.crown.bracketTile,
          DIR_BIT.up,
        ]);
      }
    }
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
  if (!desc || desc.shape !== 'full' || !isChimneyBrickTile(desc.top)) return 0;
  if (trimVox(t, x, y - 1, z) !== v || trimVox(t, x, y - 2, z) !== v) return 0;
  let openSides = 0;
  for (const c of CARDINALS)
    if (trimVox(t, x + OUTWARD[c][0], y, z + OUTWARD[c][1]) <= 0) openSides += 1;
  if (openSides < 3) return 0;
  const ab = trimVox(t, x, y + 1, z);
  const onSlab = ab > 0 && t.ctx.descriptors[ab]!.shape === 'slab' && trimVox(t, x, y + 2, z) <= 0;
  if (ab > 0 && !onSlab) return 0;
  const specs = chimneyCapSpecs(desc.top, onSlab);
  return emitTrimSpecs(t, [x, y + 1, z], specs, DIR_BIT.down, [x, onSlab ? y + 2 : y + 1, z]);
};

export const emitChimneyCaps = (t: TrimCtx): number => {
  const [w, h, d] = t.ctx.grid.size;
  const chimneyMask = buildMaskByPredicate(
    t.ctx.descriptors,
    (desc) => desc.shape === 'full' && isChimneyBrickTile(desc.top),
  );
  let count = 0;
  for (let y = 3; y < Math.min(t.ctx.maxY - 1, h - 1); y += 1)
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1)
        if (chimneyMask[t.ctx.grid.voxels[(y * d + z) * w + x]!] === 1)
          count += emitChimneyCell(t, x, y, z);
  return count;
};
