import { smoothstep } from '@ashfox/internal-contracts';
import { hash2d } from '../../../math/noise';
import { fract, periodicFbm2 } from '../../procedural/noise';
import {
  edgeDist,
  physicalCyclesPerTile,
  signedHash,
  tileNoiseInt,
  wrapIdx,
  type MaterialContext,
} from './shared';
import { compose, masonry, type Geometry } from './compose';
interface WoodParams {
  readonly rows: number;
  readonly stagger: number;
  readonly widthPx: number;
  readonly jointDepth: number;
  readonly nails: boolean;
}

const sampleKnot = (
  ux: number,
  vy: number,
  knotU: number,
  knotV: number,
  rx: number,
  ry: number,
): { readonly mask: number; readonly warp: number; readonly rings: number } => {
  const dx = (ux - knotU) / rx;
  const dy = (vy - knotV) / ry;
  const d = Math.hypot(dx, dy);
  if (d > 2.6) return { mask: 0, warp: 0, rings: 0 };
  const warp = Math.exp(-d * d * 0.65) * Math.sign(dy || 1) * 0.28;
  const mask = 1 - smoothstep(0.62, 1.05, d);
  const rings = 0.5 + 0.5 * Math.cos(d * Math.PI * 5.2);
  return { mask, warp, rings };
};

const sampleFasteners = (
  ux: number,
  vy: number,
  rows: number,
): {
  readonly mask: number;
  readonly recess: number;
  readonly head: number;
} => {
  const dxNail = Math.min(Math.abs(ux - 0.048), Math.abs(ux - 0.952));
  if (dxNail > 0.04) return { mask: 0, recess: 0, head: 0 };
  let mask = 0;
  let recess = 0;
  let head = 0;

  for (const ny of [0.26, 0.74] as const) {
    const d = Math.hypot(dxNail * rows * 1.15, (vy - ny) * 1.15);
    const r = 1 - smoothstep(0.055, 0.115, d);
    const h = 1 - smoothstep(0.025, 0.068, d);
    const dome = h * Math.sqrt(Math.max(0, 1 - Math.min(1, d / 0.068) ** 2));
    mask = Math.max(mask, h);
    recess = Math.max(recess, r);
    head = Math.max(head, dome);
  }
  return { mask, recess, head };
};

export const buildWoodPlanks = (p: WoodParams, ctx: MaterialContext) => {
  const { seed, size, noiseScale } = ctx;
  const rows = Math.max(1, Math.round(p.rows));
  const boards = Array.from({ length: rows }, (_, row) => ({
    seed: seed + row * 97,
    offset: (row % 2) * p.stagger + hash2d(0, row, seed + 13) * 0.42,
    unit: signedHash(0, row, seed + 59),
    grain: signedHash(0, row, seed + 127),
    knot: hash2d(0, row, seed + 211) > 0.34,
    u: 0.24 + hash2d(0, row, seed + 223) * 0.52,
    v: 0.3 + hash2d(0, row, seed + 239) * 0.4,
    rx: 0.055 + hash2d(0, row, seed + 251) * 0.025,
    ry: 0.14 + hash2d(1, row, seed + 257) * 0.05,
    frequency: 4.8 + hash2d(0, row, seed + 53) * 2.6,
  }));
  const sampleWoodPlanks = (u: number, v: number): Geometry => {
    const y = v * rows;
    const board = boards[wrapIdx(Math.floor(y), rows)]!;
    const x = u + board.offset;
    const ux = fract(x),
      vy = fract(y);
    const plankSeed = board.seed;
    const edge = Math.min(edgeDist(y) / rows, edgeDist(x)) * size - p.widthPx * 0.5;
    const cup = 1 - Math.abs(vy - 0.5) * 2;
    const knot = board.knot
      ? sampleKnot(ux, vy, board.u, board.v, board.rx, board.ry)
      : { mask: 0, warp: 0, rings: 0 };
    // Subtle cathedral growth rings + crisp parallel fibrous wood grain & split checks (ref1).
    const ringWarp = (periodicFbm2(u, v, 2, rows * 2, 2, plankSeed + 19) - 0.5) * 0.18 + knot.warp;
    const ringCoord = (vy + ringWarp) * board.frequency;
    const ringSin = 0.5 + 0.5 * Math.sin(ringCoord * Math.PI * 2);
    const latewood = smoothstep(0.28, 0.8, ringSin);
    const fineFiber = tileNoiseInt(
      u,
      v + knot.warp * 0.12,
      physicalCyclesPerTile(8, size),
      physicalCyclesPerTile(32, size),
      plankSeed + 71,
    );
    const streak = tileNoiseInt(
      u,
      v + knot.warp * 0.06,
      physicalCyclesPerTile(4, size),
      physicalCyclesPerTile(64, size),
      plankSeed + 89,
    );
    const splitCheck =
      smoothstep(
        0.83,
        0.95,
        tileNoiseInt(
          u,
          v,
          physicalCyclesPerTile(3, size),
          physicalCyclesPerTile(28, size),
          plankSeed + 157,
        ),
      ) * noiseScale;
    const fibers =
      (latewood - 0.5) * 0.08 +
      (fineFiber - 0.5) * 0.06 +
      (streak - 0.5) * 0.04 -
      splitCheck * 0.16 +
      knot.mask * (-0.12 + knot.rings * 0.065);
    const nail = p.nails && edge > 0 ? sampleFasteners(ux, vy, rows) : undefined;
    const elevation = 0.44 + cup * 0.05 + fibers + ((nail?.head ?? 0) - (nail?.recess ?? 0)) * 0.18;
    return {
      unit: board.unit,
      grain: board.grain,
      edge,
      bevel: (size * 0.085) / rows,
      elevation,
      floor: elevation * (1 - p.jointDepth) + 0.02 * p.jointDepth,
      detail: fibers,
      metal: nail?.mask,
    };
  };
  return compose(
    ctx,
    false,
    { ...masonry, aggregate: 0, wear: 0.45, rise: 0.27, variation: 0, detailGain: 2 },
    sampleWoodPlanks,
  );
};
