import { isOpeningCell } from '../openingIndex';
import type { CardinalFacing } from '../../../project/structure/contract';
import { pushOrientedQuad, type MeshCtx, type NonFullScratch } from '../mesh/batch';
import { computeFaceShade, SHARED_FACE_SHADE } from '../mesh/lighting';
import type { StructureRoomMeta } from '../contract';
import { emitRuns } from '../mesh/greedyMask';
import { isInteriorRoomAirCell } from '../interior/roomMask';
import type { LocalBoxSpec } from '../mesh/subvoxelBox';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import {
  OUTWARD,
  collectBeltCourseLevels,
  corbelStepSpecs,
  isTimberRoom,
  pilasterSpecs,
} from '../mesh/subvoxelTrim';
import {
  DIR_BIT,
  emitChimneyCaps,
  emitRoofEavesAndBargeboards,
  emitTrimBox,
  emitStructureTrimBox,
  type TrimBoxEmitter,
  type TrimStrutEmitter,
  emitTrimSpecs,
  emitTrimStrip,
  scanTrimDirRows,
  splitTrimRun,
  trimAir,
  trimSolid,
  trimVox,
  type TrimCtx,
  type V3,
} from './trimEaves';
import { type TrimProfile } from './trimProfile';
import {
  resolveRoomTrimProfile,
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
} from './roomTrim';
import { emitPlinthCourses } from './trimPlinth';
import { emitWindowAndDoorTrims } from './trimOpenings';
import { emitEntryCanopies } from './trimCanopy';
import { emitRoofCrowns } from './trimRoofCrown';
import { emitFacadeAccents } from './trimAccents';
import { emitCornerQuoins, emitTimberBayFraming } from './trimFraming';
import { indexTrimCandidates } from './trimCandidates';
import { emitGableWindows } from './trimGable';
import { packVoxelKey } from '../tiles/voxelKey';

const emitPilasterRunBoxes = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  ox: -1 | 1,
  oz: -1 | 1,
  yLo: number,
  yHi: number,
  depth: number,
  tileId: string,
  capMask: number,
): number => {
  if (yHi <= yLo) return 0;
  const specs = pilasterSpecs(ox, oz, tileId, depth);
  const skips = [
    DIR_BIT[ox < 0 ? 'east' : 'west'] | capMask,
    DIR_BIT[oz < 0 ? 'south' : 'north'] | DIR_BIT[ox < 0 ? 'west' : 'east'] | capMask,
  ];
  return specs.reduce(
    (n, s, i) =>
      n +
      emitTrimBox(
        t,
        pos,
        smp,
        {
          ...s,
          from: [s.from[0], yLo, s.from[2]],
          to: [s.to[0], yHi, s.to[2]],
        },
        skips[i]!,
      ),
    0,
  );
};

const emitPilasterVerticalFin = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  ox: -1 | 1,
  oz: -1 | 1,
  shaftLo: number,
  shaftHi: number,
  prof: TrimProfile,
): number => {
  const f = prof.slots.frame;
  if (!f.accentTile || shaftHi <= shaftLo) return 0;
  const d = f.pilasterDepth;
  const isConduit = f.accentStyle === 'conduit_seam';
  const [px, pz] = isConduit
    ? [ox < 0 ? -d - 0.45 : 16, oz < 0 ? -d - 0.45 : 16]
    : [ox < 0 ? -d - 0.35 : 15.2, oz < 0 ? -d - 0.35 : 15.2];
  const size = isConduit ? 0.45 : 0.8 + d * 0.2;
  const spec: LocalBoxSpec = {
    from: [px, shaftLo, pz],
    to: [px + size, shaftHi, pz + size],
    layer: f.accentLayer,
    tileOverride: f.accentTile,
  };
  return emitTrimBox(t, pos, smp, spec, DIR_BIT.up | DIR_BIT.down);
};

const emitPilasterStyleDetail = (
  t: TrimCtx,
  pos: V3,
  smp: V3,
  ox: -1 | 1,
  oz: -1 | 1,
  shaftLo: number,
  shaftHi: number,
  isTop: boolean,
  prof: TrimProfile,
): number => {
  const f = prof.slots.frame;
  if (f.accentStyle === 'conduit_seam' || f.accentStyle === 'anodized_reveal') {
    return emitPilasterVerticalFin(t, pos, smp, ox, oz, shaftLo, shaftHi, prof);
  }
  if (!isTop || shaftHi - shaftLo < 4) return 0;
  const extra = f.accentStyle === 'tie_beam_cap' ? 0.8 : 0.35;
  const h = f.accentStyle === 'tie_beam_cap' ? 2.6 : 2.2;
  return emitPilasterRunBoxes(
    t,
    pos,
    smp,
    ox,
    oz,
    shaftHi - h,
    shaftHi,
    f.pilasterDepth + extra,
    f.capitalTile,
    DIR_BIT.up,
  );
};

const emitPilasterSegment = (
  t: TrimCtx,
  room: StructureRoomMeta,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  ox: -1 | 1,
  oz: -1 | 1,
  beltSet: ReadonlySet<number>,
  prof: TrimProfile,
): number => {
  const f = prof.slots.frame;
  const p = prof.slots.plinth;
  const h16 = (y1 - y0 + 1) * 16;
  const pos: V3 = [cx, y0, cz];
  const smp: V3 = [cx + ox, Math.floor((y0 + y1) / 2), cz + oz];
  const downCap = y0 === 0 || trimSolid(t, cx, y0 - 1, cz) ? DIR_BIT.down : 0;
  const upCap = y1 + 1 >= t.ctx.maxY || trimSolid(t, cx, y1 + 1, cz) ? DIR_BIT.up : 0;
  const isBase = y0 === room.from[1];
  const isTop = y1 === Math.min(room.to[1], t.ctx.maxY - 1);
  const shoeH = isBase
    ? Math.min(13, p.height + p.capHeight + 1.5)
    : beltSet.has(y0)
      ? f.beltHeight
      : 0;
  const shoeD = Math.max(f.pilasterDepth + 0.7, p.depth + 0.7);
  const capLo = isTop ? Math.max(shoeH, h16 - 4) : h16;
  let count = 0;
  if (isBase && shoeH > 0) {
    count += emitPilasterRunBoxes(t, pos, smp, ox, oz, 0, shoeH, shoeD, f.shoeTile, downCap);
  }
  count += emitPilasterRunBoxes(
    t,
    pos,
    smp,
    ox,
    oz,
    shoeH,
    capLo,
    f.pilasterDepth,
    f.primaryTile,
    (shoeH > 0 ? DIR_BIT.down : downCap) | (isTop ? DIR_BIT.up : upCap),
  );
  if (isTop && capLo < h16) {
    count += emitPilasterRunBoxes(
      t,
      pos,
      smp,
      ox,
      oz,
      capLo,
      h16,
      f.pilasterDepth + 0.6,
      f.capitalTile,
      upCap,
    );
  }
  return count + emitPilasterStyleDetail(t, pos, smp, ox, oz, shoeH, capLo, isTop, prof);
};

const emitPilasterCol = (
  t: TrimCtx,
  room: StructureRoomMeta,
  cx: number,
  cz: number,
  ox: -1 | 1,
  oz: -1 | 1,
  seen: Set<number>,
  beltSet: ReadonlySet<number>,
  prof: TrimProfile,
): number => {
  const yEnd = Math.min(room.to[1], t.ctx.maxY - 1);
  const ok = (y: number) =>
    !seen.has(packVoxelKey(cx, y, cz)) &&
    trimSolid(t, cx, y, cz) &&
    trimAir(t, cx + ox, y, cz) &&
    trimAir(t, cx, y, cz + oz);
  return emitRuns(room.from[1], yEnd + 1, ok, (y0, y1) => {
    for (let k = y0; k <= y1; k += 1) seen.add(packVoxelKey(cx, k, cz));
    return emitPilasterSegment(t, room, cx, cz, y0, y1, ox, oz, beltSet, prof);
  });
};

const emitCornerPilasters = (t: TrimCtx, beltSet: ReadonlySet<number>): number => {
  let count = 0;
  const seen = new Set<number>();
  for (const r of t.ctx.grid.rooms) {
    // The paired strips require two perpendicular walls meeting at a box corner.
    if (!r.enclosed || r.shape === 'octagon') continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    if (!prof.slots.frame.alwaysCornerPilasters && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r))
      continue;
    const xs: readonly [number, -1 | 1][] = [
      [r.from[0], -1],
      [r.to[0], 1],
    ];
    const zs: readonly [number, -1 | 1][] = [
      [r.from[2], -1],
      [r.to[2], 1],
    ];
    for (const [cx, ox] of xs)
      for (const [cz, oz] of zs)
        count += emitPilasterCol(t, r, cx, cz, ox, oz, seen, beltSet, prof);
  }
  return count;
};

const emitBeltRun = (
  t: TrimCtx,
  dir: CardinalFacing,
  ax: boolean,
  y: number,
  fixed: number,
  uMax: number,
) => {
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  const section = (u0: number, u1: number, prof: TrimProfile) => {
    const m = at(Math.floor((u0 + u1) / 2));

    const f = prof.slots.frame;
    const smp: V3 = [m[0] + ox, y, m[2] + oz];
    const wrapStart = ax && trimAir(t, u0 - 1, y, fixed) && trimAir(t, u0 - 1, y, fixed + oz);
    const wrapEnd = ax && trimAir(t, u1 + 1, y, fixed) && trimAir(t, u1 + 1, y, fixed + oz);
    const uStart = wrapStart ? -f.beltDepth : 0;
    const uEnd = (u1 - u0 + 1) * 16 + (wrapEnd ? f.beltDepth : 0);
    const main = emitTrimStrip(
      t,
      at(u0),
      dir,
      [f.beltDepth, uStart, uEnd, 0, f.beltHeight, f.beltTile],
      smp,
    );
    if (f.accentStyle === 'conduit_seam' && f.accentTile) {
      return (
        main +
        emitTrimStrip(
          t,
          at(u0),
          dir,
          [f.beltDepth + 0.3, uStart, uEnd, 1.2, 2.2, f.accentTile, 0, f.accentLayer],
          smp,
        )
      );
    }
    return main;
  };
  return emitRuns(
    0,
    uMax,
    (u) => trimSolid(t, at(u)[0], y, at(u)[2]) && trimAir(t, at(u)[0] + ox, y, at(u)[2] + oz),
    (start, end) => splitTrimRun(t, at, start, end, 'frame', section),
  );
};

const emitFloorBeltCourses = (t: TrimCtx, beltLevels: readonly number[]): number => {
  const [w, _h, d] = t.ctx.grid.size;
  let count = 0;
  for (const y of beltLevels) {
    if (y <= 0 || y >= t.ctx.maxY) continue;
    count += scanTrimDirRows(w, d, (dir, ax, v, uMax) => emitBeltRun(t, dir, ax, y, v, uMax));
  }
  return count;
};

const emitCorbelCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const vy = y - 1;
  if ((x + z) % 3 !== 0 || !trimSolid(t, x, y, z) || trimVox(t, x, vy, z) > 0) return 0;
  if (isInteriorRoomAirCell(t.ctx.grid, x, vy, z) || isOpeningCell(t.ctx.grid.openings, x, vy, z))
    return 0;
  const dir = CARDINALS.find((c) => trimSolid(t, x - OUTWARD[c][0], vy, z - OUTWARD[c][1]));
  if (!dir) return 0;
  const prof = resolveTrimProfileAt(t.ctx.grid, x, y, z, t.profile);
  const specs = corbelStepSpecs(dir, prof.corbelTile, prof.bracketTile);
  return emitTrimSpecs(t, [x, vy, z], specs, DIR_BIT[OPPOSITE[dir]] | DIR_BIT.up);
};

const emitJettyCorbels = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  const ySet = new Set<number>();
  for (const f of t.ctx.grid.floors) if (f.y > 0) ySet.add(f.y);
  for (const r of t.ctx.grid.rooms) if (r.from[1] > 0) ySet.add(r.from[1]);
  let count = 0;
  for (const y of ySet) {
    if (y - 1 < 0 || y - 1 >= t.ctx.maxY) continue;
    for (let z = 0; z < d; z += 1)
      for (let x = 0; x < w; x += 1) count += emitCorbelCell(t, x, y, z);
  }
  return count;
};

const structureStrutEmitter =
  (ctx: MeshCtx, scratch: NonFullScratch): TrimStrutEmitter =>
  (tile, quads, [x, y, z], dir) => {
    const shade = computeFaceShade(
      ctx.grid,
      ctx.descriptors,
      ctx.lighting,
      x,
      y,
      z,
      dir,
      false,
      ctx.maxY,
      false,
      scratch.colors,
      SHARED_FACE_SHADE,
    );
    const batch = ctx.batches.get('opaque', tile);
    for (const q of quads) {
      pushOrientedQuad(batch, q.v0, q.v1, q.v2, q.v3, q.normal, q.uvs, shade.colors);
    }
    return quads.length;
  };

/** Emit all data-driven facade craft trim layers plus framing, quoins, gable windows, eaves, and crowns. */
export const emitArchitecturalTrims = (
  ctx: MeshCtx,
  scratch: NonFullScratch,
  profile: TrimProfile = resolveStructureTrimProfile(ctx.grid),
  articulatedGables?: Set<string>,
): number => {
  return emitTrimBoxes(
    ctx,
    (pos, sample, spec, tile, skip) =>
      emitStructureTrimBox(ctx, scratch, pos, sample, spec, tile, skip),
    structureStrutEmitter(ctx, scratch),
    profile,
    articulatedGables,
  );
};

/** Visits the same architectural boxes before target-specific tessellation. */
export const emitTrimBoxes = (
  ctx: TrimCtx['ctx'],
  emitBox: TrimBoxEmitter,
  emitStrut: TrimStrutEmitter,
  profile: TrimProfile = resolveStructureTrimProfile(ctx.grid),
  articulatedGables?: Set<string>,
): number => {
  const t: TrimCtx = { ctx, emitBox, emitStrut, profile };
  const roof = indexTrimCandidates(ctx);
  const beltLevels = collectBeltCourseLevels(ctx.grid);
  const beltSet = new Set<number>(beltLevels);
  return (
    emitPlinthCourses(t, roof.plinth) +
    emitCornerPilasters(t, beltSet) +
    emitCornerQuoins(t) +
    emitTimberBayFraming(t) +
    emitFloorBeltCourses(t, beltLevels) +
    emitJettyCorbels(t) +
    emitWindowAndDoorTrims(t) +
    emitGableWindows(t, roof.slopes, articulatedGables) +
    emitEntryCanopies(t) +
    emitRoofEavesAndBargeboards(t, roof.stairs) +
    emitRoofCrowns(t, roof.stairs) +
    emitChimneyCaps(t, roof.bricks) +
    emitFacadeAccents(t)
  );
};
