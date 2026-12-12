import type { CardinalFacing } from '../../../project/structure/contract';
import { CARDINALS } from '../gridQuery';
import { isInteriorRoomAirCell } from '../interior/roomMask';
import { emitRuns } from '../mesh/greedyMask';
import type { LocalBoxSpec } from '../mesh/subvoxelBox';
import { OUTWARD, isChimneyBrickTile } from '../mesh/subvoxelTrim';
import { packVoxelKey } from '../tiles/voxelKey';
import { DIR_BIT, emitTrimBox, trimSolid, trimVox, type TrimCtx, type V3 } from './trimEaves';
import { resolveTrimProfileAt, type TrimProfile } from './trimProfile';

const isEmissiveCrownTile = (tileId: string): boolean =>
  tileId === 'scifi_led_cyan' ||
  tileId === 'scifi_led_amber' ||
  tileId === 'emissive_glass' ||
  tileId === 'lantern' ||
  tileId === 'soul_lantern';

const isSlopedStair = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
): boolean => {
  const v = trimVox(t, x, y, z);
  if (v <= 0 || t.ctx.descriptors[v]!.shape !== 'stair') return false;
  const cached = t.ctx.parsedStates[v]!;
  return cached.parsed.properties.half !== 'top' && cached.facing === facing;
};

const isRidgeCell = (t: TrimCtx, x: number, y: number, z: number, axisX: boolean): boolean => {
  const v = trimVox(t, x, y, z);
  if (v <= 0 || trimVox(t, x, y + 1, z) > 0) return false;
  const desc = t.ctx.descriptors[v]!;
  const isSlab = desc.shape === 'slab' && t.ctx.parsedStates[v]!.parsed.properties.type !== 'top';
  if (!isSlab && desc.shape !== 'full') return false;
  if (axisX) {
    return (
      (isSlopedStair(t, x, y - 1, z - 1, 'south') || isSlopedStair(t, x, y, z - 1, 'south')) &&
      (isSlopedStair(t, x, y - 1, z + 1, 'north') || isSlopedStair(t, x, y, z + 1, 'north'))
    );
  }
  return (
    (isSlopedStair(t, x - 1, y - 1, z, 'east') || isSlopedStair(t, x - 1, y, z, 'east')) &&
    (isSlopedStair(t, x + 1, y - 1, z, 'west') || isSlopedStair(t, x + 1, y, z, 'west'))
  );
};

const emitRidgeFinial = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  axisX: boolean,
  atStart: boolean,
  baseY: number,
  tileId: string,
): number => {
  const [a0, a1] = atStart ? [1, 5] : [11, 15];
  const spec: LocalBoxSpec = {
    from: [axisX ? a0 : 6, baseY, axisX ? 6 : a0],
    to: [axisX ? a1 : 10, baseY + 4.2, axisX ? 10 : a1],
    layer: isEmissiveCrownTile(tileId) ? 'emissive' : 'opaque',
    tileOverride: tileId,
  };
  return emitTrimBox(t, pos, smp, spec, DIR_BIT.down);
};

const emitRidgeFinials = (
  t: TrimCtx,
  p0: V3,
  p1: V3,
  y: number,
  emitY: number,
  yBase: number,
  axisX: boolean,
  hasEnd: boolean,
  finialTile: string,
): number => {
  const [dx, dz] = [axisX ? 1 : 0, axisX ? 0 : 1];
  let count = 0;
  if (trimVox(t, p0[0] - dx, y, p0[2] - dz) <= 0) {
    count += emitRidgeFinial(
      t,
      [p0[0], emitY, p0[2]],
      [p0[0], emitY, p0[2]],
      axisX,
      true,
      yBase + 3.2,
      finialTile,
    );
  }
  if (hasEnd && trimVox(t, p1[0] + dx, y, p1[2] + dz) <= 0) {
    count += emitRidgeFinial(
      t,
      [p1[0], emitY, p1[2]],
      [p1[0], emitY, p1[2]],
      axisX,
      false,
      yBase + 3.2,
      finialTile,
    );
  }
  return count;
};

const emitRidgeRun = (
  t: TrimCtx,
  axisX: boolean,
  y: number,
  fixed: number,
  u0: number,
  u1: number,
  isSlab: boolean,
  hasEnd: boolean,
): number => {
  const at = (u: number): V3 => [axisX ? u : fixed, y, axisX ? fixed : u];
  const [p0, p1] = [at(u0), at(u1)];
  if (!isSlab && y + 1 >= t.ctx.maxY) return 0;
  const [emitY, yBase] = isSlab ? [y, 8] : [y + 1, 0];
  const mid = at(Math.floor((u0 + u1) / 2));
  const crown = resolveTrimProfileAt(t.ctx.grid, mid[0], y, mid[2], t.profile).slots.crown;
  const span = (u1 - u0 + 1) * 16;
  const beamSpec: LocalBoxSpec = {
    from: [axisX ? 0 : 4.5, yBase, axisX ? 4.5 : 0],
    to: [axisX ? span : 11.5, yBase + 3.2, axisX ? 11.5 : span],
    layer: 'opaque',
    tileOverride: crown.ridgeBeamTile,
  };
  return (
    emitTrimBox(t, [p0[0], emitY, p0[2]], [mid[0], emitY, mid[2]], beamSpec, DIR_BIT.down) +
    emitRidgeFinials(t, p0, p1, y, emitY, yBase, axisX, hasEnd, crown.finialTile)
  );
};

const emitSupportedRidge = (
  t: TrimCtx,
  axisX: boolean,
  y: number,
  v: number,
  start: number,
  end: number,
  seen: Set<number>,
) => {
  let count = 0;
  let first = start;
  let slab = false;
  for (let u = start; u <= end; u++) {
    const x = axisX ? u : v,
      z = axisX ? v : u;
    seen.add(packVoxelKey(x, y, z));
    const next = t.ctx.descriptors[trimVox(t, x, y, z)]!.shape === 'slab';
    if (u > start && next !== slab) {
      count += emitRidgeRun(t, axisX, y, v, first, u - 1, slab, false);
      first = u;
    }
    slab = next;
  }
  return count + emitRidgeRun(t, axisX, y, v, first, end, slab, end > start);
};

const emitRidgeAxisAtY = (
  t: TrimCtx,
  y: number,
  axisX: boolean,
  w: number,
  d: number,
  seen: Set<number>,
): number => {
  const vMax = axisX ? d : w;
  const uMax = axisX ? w : d;
  let count = 0;
  for (let v = 0; v < vMax; v += 1) {
    count += emitRuns(
      0,
      uMax,
      (u) => {
        const [cx, cz] = axisX ? [u, v] : [v, u];
        return !seen.has(packVoxelKey(cx, y, cz)) && isRidgeCell(t, cx, y, cz, axisX);
      },
      (u0, u1) => emitSupportedRidge(t, axisX, y, v, u0, u1, seen),
    );
  }
  return count;
};

const emitRidgeCrests = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  const seen = new Set<number>();
  let count = 0;
  for (let y = 2; y < t.ctx.maxY; y += 1) {
    count += emitRidgeAxisAtY(t, y, true, w, d, seen);
    count += emitRidgeAxisAtY(t, y, false, w, d, seen);
  }
  return count;
};

const isParapetCandidate = (t: TrimCtx, x: number, y: number, z: number): TrimProfile | null => {
  if (y < 1 || y + 1 >= t.ctx.maxY) return null;
  if (!trimSolid(t, x, y, z) || trimVox(t, x, y + 1, z) > 0 || !trimSolid(t, x, y - 1, z))
    return null;
  const desc = t.ctx.descriptors[trimVox(t, x, y, z)]!;
  if (isChimneyBrickTile(desc.top)) return null;
  const aboveRoom = t.ctx.grid.rooms.some(
    (r) =>
      r.enclosed &&
      x >= r.from[0] - 1 &&
      x <= r.to[0] + 1 &&
      z >= r.from[2] - 1 &&
      z <= r.to[2] + 1 &&
      y >= r.to[1],
  );
  if (!aboveRoom) return null;
  for (const dir of CARDINALS) {
    const nv = trimVox(t, x + OUTWARD[dir][0], y, z + OUTWARD[dir][1]);
    if (nv > 0 && t.ctx.descriptors[nv]!.shape === 'stair') return null;
  }
  const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
  return prof.slots.crown.parapetStyle === 'none' ? null : prof;
};

const exposedMask = (t: TrimCtx, x: number, y: number, z: number): number => {
  let mask = 0;
  for (const dir of CARDINALS) {
    const [ox, oz] = OUTWARD[dir];
    if (
      trimVox(t, x + ox, y, z + oz) <= 0 &&
      !isInteriorRoomAirCell(t.ctx.grid, x + ox, y, z + oz)
    ) {
      mask |= DIR_BIT[dir];
    }
  }
  return mask;
};

const cornerAxisSpan = (neg: boolean, pos: boolean): readonly [number, number] =>
  neg ? [-1.5, 5.5] : pos ? [10.5, 17.5] : [5, 11];

const emitParapetCornerAccent = (t: TrimCtx, pos: V3, exp: number, tileId: string): number => {
  const n = (exp & DIR_BIT.north) !== 0;
  const s = (exp & DIR_BIT.south) !== 0;
  const e = (exp & DIR_BIT.east) !== 0;
  const w = (exp & DIR_BIT.west) !== 0;
  if (!(w || e) || !(n || s)) return 0;
  const [x0, x1] = cornerAxisSpan(w, e);
  const [z0, z1] = cornerAxisSpan(n, s);
  const cornerSpec: LocalBoxSpec = {
    from: [x0, 2.2, z0],
    to: [x1, 4.4, z1],
    layer: isEmissiveCrownTile(tileId) ? 'emissive' : 'opaque',
    tileOverride: tileId,
  };
  return emitTrimBox(t, pos, pos, cornerSpec, DIR_BIT.down);
};

const emitParapetCell = (
  t: TrimCtx,
  x: number,
  y: number,
  z: number,
  prof: TrimProfile,
): number => {
  const exp = exposedMask(t, x, y, z);
  if (exp === 0) return 0;
  const crown = prof.slots.crown;
  const pos: V3 = [x, y + 1, z];
  const capSpec: LocalBoxSpec = {
    from: [(exp & DIR_BIT.west) !== 0 ? -1.2 : 0, 0, (exp & DIR_BIT.north) !== 0 ? -1.2 : 0],
    to: [(exp & DIR_BIT.east) !== 0 ? 17.2 : 16, 2.2, (exp & DIR_BIT.south) !== 0 ? 17.2 : 16],
    layer: 'opaque',
    tileOverride: crown.copingTile,
  };
  let skip = DIR_BIT.down;
  for (const dir of CARDINALS) {
    if ((exp & DIR_BIT[dir]) !== 0) continue;
    const [ox, oz] = OUTWARD[dir];
    if (isParapetCandidate(t, x + ox, y, z + oz) && exposedMask(t, x + ox, y, z + oz) !== 0) {
      skip |= DIR_BIT[dir];
    }
  }
  return (
    emitTrimBox(t, pos, pos, capSpec, skip) +
    emitParapetCornerAccent(t, pos, exp, crown.copingAccentTile)
  );
};

const emitParapetLayer = (t: TrimCtx, y: number, w: number, d: number): number => {
  let count = 0;
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      const prof = isParapetCandidate(t, x, y, z);
      if (prof) count += emitParapetCell(t, x, y, z, prof);
    }
  }
  return count;
};

const emitParapetCopings = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  let count = 0;
  for (let y = 2; y < t.ctx.maxY - 1; y += 1) {
    count += emitParapetLayer(t, y, w, d);
  }
  return count;
};

/** Emit continuous roof ridge-cap beams, gable apex finials, and parapet coping caps. */
export const emitRoofCrowns = (t: TrimCtx): number => emitRidgeCrests(t) + emitParapetCopings(t);
