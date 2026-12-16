import { OPPOSITE, nativeVoxelAt } from '../gridQuery';
import type { StructureOpeningMeta } from '../contract';
import { emitRuns } from '../mesh/greedyMask';
import { OUTWARD, openingSpan, windowMullionSpecs } from '../mesh/subvoxelTrim';
import {
  DIR_BIT,
  emitOutwardBox,
  emitTrimBox,
  trimSolid,
  trimVox,
  type TrimCtx,
  type V3,
} from './trimEaves';
import type { TrimProfile } from './trimProfile';

const emitVerticalMullions = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  tx: number,
  tz: number,
  len: number,
  vS: ReturnType<typeof windowMullionSpecs>[0],
): number => {
  const [y0, yMax] = [op.from[1], Math.min(op.to[1], t.ctx.maxY - 1)];
  let count = 0;
  for (let u = 0; u < len; u += 1) {
    const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
    count += emitRuns(
      y0,
      yMax + 1,
      (y) => {
        const v = nativeVoxelAt(t.ctx.grid, cx, y, cz);
        return v > 0 && t.ctx.descriptors[v]!.shape !== 'pane';
      },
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
  return count;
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
  const endMask = ax ? DIR_BIT.east | DIR_BIT.west : DIR_BIT.north | DIR_BIT.south;
  let count = emitVerticalMullions(t, op, tx, tz, len, vS);
  for (let y = y0; y <= yMax; y += 1) {
    count += emitRuns(
      0,
      len,
      (u) => {
        const v = nativeVoxelAt(t.ctx.grid, op.from[0] + u * tx, y, op.from[2] + u * tz);
        return v > 0 && t.ctx.descriptors[v]!.shape !== 'pane';
      },
      (ua, ub) => {
        const s16 = (ub - ua + 1) * 16;
        const p: V3 = [op.from[0] + ua * tx, y, op.from[2] + ua * tz];
        return emitTrimBox(
          t,
          p,
          p,
          { ...hS!, to: [ax ? s16 : hS!.to[0], hS!.to[1], ax ? hS!.to[2] : s16] },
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
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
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
      const boxTile = o.accentTile;
      if (!boxTile) {
        throw new Error(
          `Trim profile "${prof.arch}" uses flower_box window_accent without opening.accent_tile.`,
        );
      }
      const span = (u1 - u0 + 1) * 16;
      const pos: V3 = [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz];
      return (
        emitOutwardBox(t, pos, op.wall, [
          0,
          o.sillDepth + 3.5,
          1,
          span - 1,
          8,
          13,
          boxTile,
          backSkip,
        ]) +
        emitOutwardBox(t, pos, op.wall, [
          0,
          o.sillDepth + 2.5,
          2,
          span - 2,
          6.5,
          8,
          o.jambTile,
          backSkip | DIR_BIT.up,
        ])
      );
    },
  );
};

const emitUpperBriseLouver = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  tx: number,
  tz: number,
  len: number,
  jambTile: string,
): number => {
  const topY = op.to[1];
  if (topY >= t.ctx.maxY || op.kind !== 'window') return 0;
  const [ox, oz] = OUTWARD[op.wall];
  return emitRuns(
    0,
    len,
    (u) => trimVox(t, op.from[0] + u * tx + ox, topY, op.from[2] + u * tz + oz) <= 0,
    (u0, u1) => {
      const [cx, cz] = [op.from[0] + u0 * tx, op.from[2] + u0 * tz];
      const upSkip = topY + 1 < t.ctx.maxY && trimSolid(t, cx, topY + 1, cz) ? DIR_BIT.up : 0;
      return emitOutwardBox(t, [cx, topY, cz], op.wall, [
        -1.5,
        3.6,
        0,
        (u1 - u0 + 1) * 16,
        14.2,
        16.0,
        jambTile,
        upSkip,
      ]);
    },
  );
};

const emitBriseSoleil = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const lower = emitRuns(
    0,
    len,
    (u) => {
      const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
      return trimSolid(t, cx, sy, cz) && trimVox(t, cx + ox, sy, cz + oz) <= 0;
    },
    (u0, u1) =>
      emitOutwardBox(t, [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz], op.wall, [
        o.sillDepth,
        o.sillDepth + 0.9,
        0,
        (u1 - u0 + 1) * 16,
        13.5,
        15.0,
        o.jambTile,
        backSkip,
      ]),
  );
  return lower + emitUpperBriseLouver(t, op, tx, tz, len, o.jambTile);
};

const emitSillBrackets = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const ends = len > 1 ? [0, len - 1] : [0];
  let count = 0;
  for (const u of ends) {
    const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
    if (!trimSolid(t, cx, sy, cz) || trimVox(t, cx + ox, sy, cz + oz) > 0) continue;
    const d = Math.max(1.0, o.sillDepth - 1.1);
    count += emitOutwardBox(t, [cx, sy, cz], op.wall, [
      0,
      d,
      u === 0 ? 1 : 12,
      u === 0 ? 4 : 15,
      7.5,
      10.5,
      o.keystoneTile,
      backSkip | DIR_BIT.up,
    ]);
  }
  return count;
};

const emitWindowAccentDetail = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  sy: number,
  tx: number,
  tz: number,
  len: number,
  prof: TrimProfile,
): number => {
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  if (o.windowAccent === 'flower_box') return emitWindowFlowerBox(t, op, sy, tx, tz, len, prof);
  if (o.windowAccent === 'brise_soleil') return emitBriseSoleil(t, op, sy, tx, tz, len, prof);
  if (o.windowAccent === 'shutter_bracket') return emitSillBrackets(t, op, sy, tx, tz, len, prof);
  if (o.windowAccent === 'diagnostic_trim' && prof.accentTile) {
    return emitRuns(
      0,
      len,
      (u) => {
        const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
        return trimSolid(t, cx, sy, cz) && trimVox(t, cx + ox, sy, cz + oz) <= 0;
      },
      (u0, u1) =>
        emitOutwardBox(t, [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz], op.wall, [
          o.sillDepth - 1.1,
          o.sillDepth - 0.6,
          0,
          (u1 - u0 + 1) * 16,
          11.2,
          12.5,
          prof.accentTile!,
          DIR_BIT[OPPOSITE[op.wall]],
          prof.accentLayer,
        ]),
    );
  }
  return 0;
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
  const o = prof.slots.opening;
  const [ox, oz] = OUTWARD[op.wall];
  const backSkip = DIR_BIT[OPPOSITE[op.wall]];
  const sillCount = emitRuns(
    0,
    len,
    (u) => {
      const [cx, cz] = [op.from[0] + u * tx, op.from[2] + u * tz];
      return trimSolid(t, cx, sy, cz) && trimVox(t, cx + ox, sy, cz + oz) <= 0;
    },
    (u0, u1) => {
      const span = (u1 - u0 + 1) * 16;
      const pos: V3 = [op.from[0] + u0 * tx, sy, op.from[2] + u0 * tz];
      const lipD = Math.max(1.2, o.sillDepth - 1.1);
      return (
        emitOutwardBox(t, pos, op.wall, [0, o.sillDepth, 0, span, 13, 16, o.sillTile, backSkip]) +
        emitOutwardBox(t, pos, op.wall, [
          0,
          lipD,
          0,
          span,
          10.5,
          13,
          o.sillTile,
          backSkip | DIR_BIT.up,
        ])
      );
    },
  );
  return sillCount + emitWindowAccentDetail(t, op, sy, tx, tz, len, prof);
};

/** Emit stepped drip sills, window accents (flower boxes, louvers, diagnostic strips, brackets), and mullions. */
export const emitWindowExtras = (
  t: TrimCtx,
  op: StructureOpeningMeta,
  prof: TrimProfile,
): number => {
  const { alongX, tx, tz, len } = openingSpan(op);
  const sy = op.from[1] - 1;
  const sill = sy >= 0 && sy < t.ctx.maxY ? emitWindowSillExtras(t, op, sy, tx, tz, len, prof) : 0;
  return sill + emitWindowMullions(t, op, alongX, tx, tz, len, prof.slots.opening.mullionTile);
};
