import { nativeVoxelAt } from '../gridQuery';
import { CUBE_FACE_FRAMES, mapCubeFaces } from '../../../model/scene';
import { MAX_STRUCTURE_DIM, type CardinalFacing } from '../../../project/structure/contract';
import { CARDINALS, DIRS6, OPPOSITE, voxelAt } from '../gridQuery';
import { pushQuad, writeSpecBoxBounds, type MeshCtx, type NonFullScratch } from '../mesh/batch';
import type { BlockRenderLayer } from '../tiles/blocks';
import { orderedRows, type RoofCandidates } from './trimCandidates';
import { computeFaceShade, SHARED_FACE_SHADE } from '../mesh/lighting';
import { writeSpecBoxUv } from '../mesh/faceTexture';
import type { LocalBoxSpec } from '../mesh/subvoxelBox';
import {
  OUTWARD,
  PERP_DIRS,
  chimneyCapSpecs,
  isSolidOpaqueAt,
  isTrueAirAt,
  writeOutwardBoxSpec,
  writeStripSpec,
} from '../mesh/subvoxelTrim';
import { EAVE_BOARDS } from './trimSlotPresets';
import { type TrimProfile } from './trimProfile';
import { resolveTrimProfileAt } from './roomTrim';
import type { TrimCtx, V3 } from './context';

export type { TrimBoxEmitter, TrimCtx, TrimOrientedQuad, TrimStrutEmitter, V3 } from './context';

export const DIR_BIT = mapCubeFaces((dir) => CUBE_FACE_FRAMES[dir].bit);

const STRIP_SCRATCH: {
  from: [number, number, number];
  to: [number, number, number];
  tileOverride?: string;
  layer?: BlockRenderLayer;
} = { from: [0, 0, 0], to: [0, 0, 0] };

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
  a: 0 | 1 | 2,
  b: 0 | 1 | 2,
  fa0: number,
  fa1: number,
  fb0: number,
  fb1: number,
): void => {
  const tbl = CUBE_FACE_FRAMES[dir].corners;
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

// A belt can wrap around both ends of a full-width wall.
const MAX_TRIM_SEGMENTS = MAX_STRUCTURE_DIM + 2;

const splitTrimAxis = (min16: number, max16: number): readonly (readonly [number, number])[] => {
  const span = max16 - min16;
  if (!Number.isFinite(span) || span <= 0 || span > MAX_TRIM_SEGMENTS * 16 + 1e-6)
    throw new RangeError('Invalid trim subdivision span');
  if (span <= 16 + 1e-6) return [[min16, max16]];
  const out: [number, number][] = [];
  let cur = min16;
  while (cur < max16 - 1e-6) {
    const next = Math.min(max16, (Math.floor((cur + 1e-6) / 16) + 1) * 16);
    if (next <= cur) throw new RangeError('Trim subdivision failed to advance');
    if (out.length >= MAX_TRIM_SEGMENTS) throw new RangeError('Trim subdivision budget exceeded');
    if (next - cur > 1e-6) out.push([cur, next]);
    cur = next;
  }
  return out;
};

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
  const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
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
    : t.emitBox(
        pos,
        smp,
        spec,
        spec.tileOverride ?? t.profile.primaryTile,
        skipMask | (spec.skipMask ?? 0),
      );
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
  for (const dir of DIRS6) {
    if ((skipMask & CUBE_FACE_FRAMES[dir].bit) !== 0) continue;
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
    const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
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
    const ax = CUBE_FACE_FRAMES[dir].axes[0] === 2;
    for (let v = 0; v < (ax ? d : w); v += 1) count += fn(dir, ax, v, ax ? w : d);
  }
  return count;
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
  const { depth, bottom, top } = EAVE_BOARDS[c.eaveStyle];
  const fascia: StripSpec = [depth, 0, span, bottom, top, c.eaveTile];
  if (c.eaveStyle === 'sleek_fascia') {
    return (
      emitTrimStrip(t, at(u0), dir, [1.2, 0, span, 1.5, bottom, c.bracketTile]) +
      emitTrimStrip(t, at(u0), dir, fascia)
    );
  }
  let sub = emitTrimStrip(t, at(u0), dir, fascia);
  if (c.eaveStyle === 'dentil_course') {
    for (let k = u0; k <= u1; k += 1) {
      sub +=
        emitTrimStrip(t, at(k), dir, [1.6, 2, 6, 0, bottom, c.bracketTile, DIR_BIT.up]) +
        emitTrimStrip(t, at(k), dir, [1.6, 10, 14, 0, bottom, c.bracketTile, DIR_BIT.up]);
    }
    return sub;
  }
  const step = c.eaveStyle === 'armored_eave' ? 3 : 2;
  const [dTail, uA, uB] = c.eaveStyle === 'armored_eave' ? [2.5, 5, 11] : [3.2, 6, 10];
  for (let k = u0; k <= u1; k += step) {
    sub += emitTrimStrip(t, at(k), dir, [dTail, uA, uB, 0, bottom, c.bracketTile, DIR_BIT.up]);
  }
  return sub;
};

export const splitTrimRun = (
  t: TrimCtx,
  at: (u: number) => V3,
  start: number,
  end: number,
  slot: 'frame' | 'crown',
  emit: (lo: number, hi: number, prof: TrimProfile) => number,
): number => {
  const profileAt = (u: number) => resolveTrimProfileAt(t.ctx.grid, ...at(u), t.profile);
  let count = 0,
    lo = start,
    profile = profileAt(start);
  for (let u = start + 1; u <= end; u++) {
    const next = profileAt(u);
    const current = profile.slots[slot];
    const candidate = next.slots[slot];
    if (
      current === candidate ||
      Object.keys(current).every((key) => Reflect.get(current, key) === Reflect.get(candidate, key))
    )
      continue;
    count += emit(lo, u - 1, profile);
    profile = next;
    lo = u;
  }
  return count + emit(lo, end, profile);
};

const emitEaveRow = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  y: number,
  fixed: number,
  offsets: readonly number[],
): number => {
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  const [ox, oz] = OUTWARD[dir];
  const exposed = (u: number) => {
    const [x, , z] = at(u);
    return trimVox(t, x + ox, y, z + oz) <= 0 && trimVox(t, x + ox, y - 1, z + oz) <= 0;
  };
  let count = 0;
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]!;
    if (!exposed(start)) continue;
    let end = start;
    while (offsets[i + 1] === end + 1 && exposed(end + 1)) {
      i++;
      end++;
    }
    count += splitTrimRun(t, at, start, end, 'crown', (lo, hi, prof) =>
      emitEaveRunDetail(t, dir, at, lo, hi, prof),
    );
  }
  return count;
};

const emitBargeboardCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const cached = t.ctx.parsedStates[v]!;
  const occSkip =
    (trimVox(t, x, y - 1, z) > 0 ? DIR_BIT.down : 0) |
    (trimVox(t, x, y + 1, z) > 0 ? DIR_BIT.up : 0);
  const crown = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile).slots.crown;
  const { depth, bottom, top } = EAVE_BOARDS[crown.eaveStyle];
  let count = 0;
  for (const perp of PERP_DIRS[OPPOSITE[cached.facing]]) {
    const [px, pz] = OUTWARD[perp];
    if (trimVox(t, x + px, y, z + pz) <= 0 && trimVox(t, x - px, y, z - pz) > 0) {
      count += emitTrimStrip(t, [x, y, z], perp, [
        depth,
        0,
        16,
        0,
        top - bottom,
        crown.eaveTile,
        occSkip,
      ]);
      if (trimVox(t, x, y - 1, z) <= 0) {
        count += emitTrimStrip(t, [x, y, z], perp, [2.8, 5.5, 10.5, 0, 2.6, crown.bracketTile]);
      }
    }
  }
  return count;
};

export const emitRoofEavesAndBargeboards = (
  t: TrimCtx,
  stairs: RoofCandidates['stairs'],
): number => {
  let count = 0;
  for (const [y, layer] of stairs) {
    for (const dir of CARDINALS) {
      const rows = layer.rows.get(dir);
      if (!rows) continue;
      for (const [v, offsets] of orderedRows(rows))
        count += emitEaveRow(t, dir, OUTWARD[dir][1] !== 0, y, v, offsets);
    }
    for (const [x, , z] of layer.cells) count += emitBargeboardCell(t, x, y, z);
  }
  return count;
};

const emitChimneyCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const v = trimVox(t, x, y, z);
  const desc = t.ctx.descriptors[v]!;
  if (nativeVoxelAt(t.ctx.grid, x, y - 1, z) !== v || nativeVoxelAt(t.ctx.grid, x, y - 2, z) !== v)
    return 0;
  let openSides = 0;
  for (const c of CARDINALS)
    if (trimVox(t, x + OUTWARD[c][0], y, z + OUTWARD[c][1]) <= 0) openSides += 1;
  if (openSides < 3) return 0;
  const ab = trimVox(t, x, y + 1, z);
  const onSlab =
    nativeVoxelAt(t.ctx.grid, x, y + 1, z) > 0 &&
    t.ctx.descriptors[ab]!.shape === 'slab' &&
    trimVox(t, x, y + 2, z) <= 0;
  if (ab > 0 && !onSlab) return 0;
  const specs = chimneyCapSpecs(desc.top, t.profile.slots.details.pipeTile, onSlab);
  return emitTrimSpecs(t, [x, y + 1, z], specs, DIR_BIT.down, [x, onSlab ? y + 2 : y + 1, z]);
};

export const emitChimneyCaps = (t: TrimCtx, bricks: RoofCandidates['bricks']): number => {
  let count = 0;
  for (const [x, y, z] of bricks) count += emitChimneyCell(t, x, y, z);
  return count;
};
