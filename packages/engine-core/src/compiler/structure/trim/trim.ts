import type { CardinalFacing } from '../../../project/structure/contract';
import type { MeshCtx, NonFullScratch } from '../mesh/batch';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { emitRuns } from '../mesh/greedyMask';
import { isInteriorRoomAirCell } from '../interior/shell';
import type { LocalBoxSpec } from '../mesh/subvoxelBox';
import { CARDINALS, OPPOSITE, voxelAt } from '../gridQuery';
import {
  OUTWARD,
  collectBeltCourseLevels,
  corbelStepSpecs,
  isTimberRoom,
  openingSpan,
  pilasterSpecs,
  windowMullionSpecs,
} from '../mesh/subvoxelTrim';
import {
  DIR_BIT,
  emitChimneyCaps,
  emitRoofEavesAndBargeboards,
  emitTrimBox,
  emitTrimSpecs,
  emitTrimStrip,
  scanTrimDirRows,
  trimAir,
  trimSolid,
  trimVox,
  type TrimCtx,
  type V3,
} from './trimEaves';
import {
  resolveRoomTrimProfile,
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
  type TrimProfile,
} from './trimProfile';
import { packVoxelKey } from '../tiles/voxelKey';

const emitPilasterAccent = (
  t: TrimCtx,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  ox: -1 | 1,
  oz: -1 | 1,
  prof: TrimProfile,
  smp: V3,
): number => {
  if (!prof.accentTile) return 0;
  const h16 = (y1 - y0 + 1) * 16;
  const d = prof.pilasterDepth;
  if (prof.family === 'scifi') {
    const px = ox < 0 ? -d - 0.3 : 16;
    const pz = oz < 0 ? -d - 0.3 : 16;
    const spec: LocalBoxSpec = {
      from: [px, 0, pz],
      to: [px + 0.6, h16, pz + 0.6],
      layer: prof.accentLayer,
      tileOverride: prof.accentTile,
    };
    return emitTrimBox(t, [cx, y0, cz], smp, spec, DIR_BIT.up | DIR_BIT.down);
  }
  if (prof.bracketTile !== prof.primaryTile) {
    const collar: LocalBoxSpec = {
      from: [ox < 0 ? -d : 15, h16 - 3, oz < 0 ? -d : 15],
      to: [ox < 0 ? 1 : 16 + d, h16, oz < 0 ? 1 : 16 + d],
      layer: 'opaque',
      tileOverride: prof.bracketTile,
    };
    return emitTrimBox(t, [cx, y0, cz], smp, collar, DIR_BIT.up);
  }
  return 0;
};

const emitPilasterCol = (
  t: TrimCtx,
  room: StructureRoomMeta,
  cx: number,
  cz: number,
  ox: -1 | 1,
  oz: -1 | 1,
  seen: Set<number>,
  prof: TrimProfile,
): number => {
  const yEnd = Math.min(room.to[1], t.ctx.maxY - 1);
  const specs = pilasterSpecs(ox, oz, prof.primaryTile, prof.pilasterDepth);
  const skips = [
    DIR_BIT[ox < 0 ? 'east' : 'west'],
    DIR_BIT[oz < 0 ? 'south' : 'north'] | DIR_BIT[ox < 0 ? 'west' : 'east'],
  ];
  const ok = (y: number) =>
    !seen.has(packVoxelKey(cx, y, cz)) &&
    trimSolid(t, cx, y, cz) &&
    trimAir(t, cx + ox, y, cz) &&
    trimAir(t, cx, y, cz + oz);
  return emitRuns(room.from[1], yEnd + 1, ok, (y0, y1) => {
    for (let k = y0; k <= y1; k += 1) seen.add(packVoxelKey(cx, k, cz));
    const h16 = (y1 - y0 + 1) * 16;
    const cap =
      (y0 === 0 || trimSolid(t, cx, y0 - 1, cz) ? DIR_BIT.down : 0) |
      (y1 + 1 >= t.ctx.maxY || trimSolid(t, cx, y1 + 1, cz) ? DIR_BIT.up : 0);
    const smp: V3 = [cx + ox, Math.floor((y0 + y1) / 2), cz + oz];
    const base = specs.reduce(
      (n, s, i) =>
        n +
        emitTrimBox(t, [cx, y0, cz], smp, { ...s, to: [s.to[0], h16, s.to[2]] }, skips[i]! | cap),
      0,
    );
    return base + emitPilasterAccent(t, cx, cz, y0, y1, ox, oz, prof, smp);
  });
};

const emitCornerPilasters = (t: TrimCtx): number => {
  let count = 0;
  const seen = new Set<number>();
  for (const r of t.ctx.grid.rooms) {
    if (!r.enclosed) continue;
    const prof = resolveRoomTrimProfile(t.ctx.grid, r.name, t.profile);
    if (!prof.alwaysCornerPilasters && !isTimberRoom(t.ctx.grid, t.ctx.descriptors, r)) continue;
    const xs: readonly [number, -1 | 1][] = [
      [r.from[0], -1],
      [r.to[0], 1],
    ];
    const zs: readonly [number, -1 | 1][] = [
      [r.from[2], -1],
      [r.to[2], 1],
    ];
    for (const [cx, ox] of xs)
      for (const [cz, oz] of zs) count += emitPilasterCol(t, r, cx, cz, ox, oz, seen, prof);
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
  prof: TrimProfile,
) => {
  const [ox, oz] = OUTWARD[dir];
  const at = (u: number): V3 => [ax ? u : fixed, y, ax ? fixed : u];
  return emitRuns(
    0,
    uMax,
    (u) => trimSolid(t, at(u)[0], y, at(u)[2]) && trimAir(t, at(u)[0] + ox, y, at(u)[2] + oz),
    (u0, u1) => {
      const m = at(Math.floor((u0 + u1) / 2));
      const smp: V3 = [m[0] + ox, y, m[2] + oz];
      const main = emitTrimStrip(
        t,
        at(u0),
        dir,
        [prof.beltDepth, 0, (u1 - u0 + 1) * 16, 0, prof.beltHeight, prof.beltTile],
        smp,
      );
      if (prof.family === 'scifi' && prof.accentTile) {
        return (
          main +
          emitTrimStrip(
            t,
            at(u0),
            dir,
            [
              prof.beltDepth + 0.3,
              0,
              (u1 - u0 + 1) * 16,
              1.2,
              2.2,
              prof.accentTile,
              0,
              prof.accentLayer,
            ],
            smp,
          )
        );
      }
      return main;
    },
  );
};

const emitFloorBeltCourses = (t: TrimCtx): number => {
  const [w, _h, d] = t.ctx.grid.size;
  let count = 0;
  for (const y of collectBeltCourseLevels(t.ctx.grid)) {
    if (y <= 0 || y >= t.ctx.maxY) continue;
    const prof = resolveTrimProfileAt(
      t.ctx.grid,
      Math.floor(w / 2),
      y,
      Math.floor(d / 2),
      t.profile,
    );
    count += scanTrimDirRows(w, d, (dir, ax, v, uMax) => emitBeltRun(t, dir, ax, y, v, uMax, prof));
  }
  return count;
};

const emitCorbelCell = (t: TrimCtx, x: number, y: number, z: number): number => {
  const vy = y - 1;
  if ((x + z) % 3 !== 0 || !trimSolid(t, x, y, z) || trimVox(t, x, vy, z) > 0) return 0;
  if (isInteriorRoomAirCell(t.ctx.grid.rooms, x, vy, z)) return 0;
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

const emitOpeningJambs = (t: TrimCtx, op: StructureOpeningMeta, tileId: string): number => {
  const { tx, tz } = openingSpan(op);
  const yMax = Math.min(op.to[1], t.ctx.maxY - 1);
  const jamb = (x: number, z: number, u0: number, u1: number) =>
    emitRuns(
      op.from[1],
      yMax + 1,
      (y) => trimSolid(t, x, y, z),
      (y0, y1) => {
        const cap =
          (y0 === 0 || trimSolid(t, x, y0 - 1, z) ? DIR_BIT.down : 0) |
          (y1 + 1 >= t.ctx.maxY || trimSolid(t, x, y1 + 1, z) ? DIR_BIT.up : 0);
        return emitTrimStrip(t, [x, y0, z], op.wall, [
          2,
          u0,
          u1,
          0,
          (y1 - y0 + 1) * 16,
          tileId,
          cap,
        ]);
      },
    );
  return jamb(op.from[0] - tx, op.from[2] - tz, 12, 16) + jamb(op.to[0] + tx, op.to[2] + tz, 0, 4);
};

const emitOpeningHeader = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  tileId: string,
  cornice: boolean,
): number => {
  const hy = op.to[1] + 1;
  if (hy >= t.ctx.maxY) return 0;
  const { tx, tz, len } = openingSpan(op);
  const ok = (u: number) => trimSolid(t, op.from[0] + u * tx, hy, op.from[2] + u * tz);
  return emitRuns(-1, len + 1, ok, (u0, u1) => {
    const pos: V3 = [op.from[0] + u0 * tx, hy, op.from[2] + u0 * tz];
    const [rx0, rx1] = [u0 === -1 ? 12 : 0, (u1 - u0) * 16 + (u1 === len ? 4 : 16)];
    const b = emitTrimStrip(t, pos, op.wall, [
      2.5,
      rx0,
      rx1,
      0,
      cornice ? 5 : 4,
      tileId,
      cornice ? DIR_BIT.up : 0,
    ]);
    return (
      b +
      (cornice ? emitTrimStrip(t, pos, op.wall, [3.5, rx0, rx1, 5, 7, tileId, DIR_BIT.down]) : 0)
    );
  });
};

const emitWindowMullions = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  ax: boolean,
  tx: number,
  tz: number,
  len: number,
  mullionTile: string,
): number => {
  const [vS, hS] = windowMullionSpecs(ax, mullionTile);
  const [y0, yMax] = [op.from[1], Math.min(op.to[1], t.ctx.maxY - 1)];
  const isM = (cx: number, y: number, cz: number) => {
    const v = voxelAt(t.ctx.grid, cx, y, cz);
    return v > 0 && t.ctx.descriptors[v]!.shape !== 'pane';
  };
  let count = 0;
  for (let u = 0; u < len; u += 1) {
    const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
    count += emitRuns(
      y0,
      yMax + 1,
      (y) => isM(cx, y, cz),
      (ya, yb) =>
        emitTrimBox(
          t,
          [cx, ya, cz],
          [cx, ya, cz],
          { ...vS!, to: [vS!.to[0], (yb - ya + 1) * 16, vS!.to[2]] },
          DIR_BIT.up | DIR_BIT.down,
        ),
    );
  }
  const endMask = ax ? DIR_BIT.east | DIR_BIT.west : DIR_BIT.north | DIR_BIT.south;
  for (let y = y0; y <= yMax; y += 1) {
    count += emitRuns(
      0,
      len,
      (u) => isM(op.from[0] + u * tx, y, op.from[2] + u * tz),
      (ua, ub) => {
        const s16 = (ub - ua + 1) * 16;
        const p: V3 = [op.from[0] + ua * tx, y, op.from[2] + ua * tz];
        return emitTrimBox(
          t,
          p,
          p,
          {
            ...hS!,
            to: [ax ? s16 : hS!.to[0], hS!.to[1], ax ? hS!.to[2] : s16],
          },
          endMask,
        );
      },
    );
  }
  return count;
};

const emitWindowFlowerBox = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  primaryTile: string,
): number => {
  const [ox, oz] = OUTWARD[op.wall];
  return emitRuns(
    0,
    len,
    (u) => {
      const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
      return (
        trimSolid(t, cx, sy, cz) &&
        trimVox(t, cx + ox, sy, cz + oz) <= 0 &&
        trimVox(t, cx + ox, sy + 1, cz + oz) <= 0
      );
    },
    (u0, u1) => {
      const span = (u1 - u0 + 1) * 16;
      const pos: V3 = [op.from[0] + u0 * tx + ox, sy, op.from[2] + u0 * tz + oz];
      return (
        emitTrimStrip(t, pos, op.wall, [5, 1, span - 1, 10, 16, 'flower_box', DIR_BIT.down]) +
        emitTrimStrip(t, pos, op.wall, [4, 2, span - 2, 8.5, 10, primaryTile, DIR_BIT.up])
      );
    },
  );
};

const emitWindowSillExtras = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const sillTile = prof.family === 'modern' ? prof.eaveTile : prof.primaryTile;
  let count = emitRuns(
    0,
    len,
    (u) => trimSolid(t, op.from[0] + u * tx, sy, op.from[2] + u * tz),
    (u0, u1) =>
      emitTrimStrip(t, [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz], op.wall, [
        2.5,
        0,
        (u1 - u0 + 1) * 16,
        12,
        16,
        sillTile,
      ]),
  );
  if (prof.showFlowerBox) {
    return count + emitWindowFlowerBox(t, op, sy, tx, tz, len, prof.primaryTile);
  }
  if (prof.family === 'scifi' && prof.accentTile) {
    count += emitRuns(
      0,
      len,
      (u) => trimSolid(t, op.from[0] + u * tx, sy, op.from[2] + u * tz),
      (u0, u1) =>
        emitTrimStrip(t, [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz], op.wall, [
          2.8,
          0,
          (u1 - u0 + 1) * 16,
          13,
          14.5,
          prof.accentTile!,
          0,
          prof.accentLayer,
        ]),
    );
  }
  return count;
};

const emitWindowExtras = (t: TrimCtx, op: StructureOpeningMeta, prof: TrimProfile): number => {
  const { alongX, tx, tz, len } = openingSpan(op);
  const sy = op.from[1] - 1;
  const sill = sy >= 0 && sy < t.ctx.maxY ? emitWindowSillExtras(t, op, sy, tx, tz, len, prof) : 0;
  return sill + emitWindowMullions(t, op, alongX, tx, tz, len, prof.mullionTile);
};

const emitWindowAndDoorTrims = (t: TrimCtx): number => {
  let count = 0;
  for (const op of t.ctx.grid.openings) {
    const prof = resolveRoomTrimProfile(t.ctx.grid, op.room, t.profile);
    if (op.kind === 'window' || op.kind === 'bay_window') {
      const headerTile = prof.family === 'modern' ? prof.eaveTile : prof.primaryTile;
      count +=
        emitOpeningJambs(t, op, prof.primaryTile) +
        emitOpeningHeader(t, op, headerTile, false) +
        emitWindowExtras(t, op, prof);
    } else if (op.kind === 'door' || op.kind === 'arch' || op.kind === 'arcade') {
      const tile = op.kind === 'door' ? prof.primaryTile : prof.archTile;
      count += emitOpeningJambs(t, op, tile) + emitOpeningHeader(t, op, tile, true);
    }
  }
  return count;
};

export const emitArchitecturalTrims = (
  ctx: MeshCtx,
  scratch: NonFullScratch,
  profile: TrimProfile = resolveStructureTrimProfile(ctx.grid),
): number => {
  const t: TrimCtx = { ctx, scratch, profile };
  return (
    emitCornerPilasters(t) +
    emitFloorBeltCourses(t) +
    emitJettyCorbels(t) +
    emitWindowAndDoorTrims(t) +
    emitRoofEavesAndBargeboards(t) +
    emitChimneyCaps(t)
  );
};
