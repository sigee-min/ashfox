import { packCellKey } from '../../structure/tiles/voxelKey';
import {
  columnAddress,
  columnCoordinate,
  worldLod0ColumnGrid,
  type ColumnGrid,
} from '../columnGrid';
import type { PlacementBox } from '../footprint';
import { isPointInPlacement, placementsOverlap } from '../footprint';
import { distToPolyline2d, landUseAt } from '../landUse';
import { gridCellIndex, isWetCell, type Xz } from './contract';
import { propSpecOf } from './propCatalog';
import { pointBounds } from './clearance';
import { groundY, placeProp, type DressingCtx } from './propSite';
import { createBedTest, pavedSquareM } from './streetWear';

const KERB_HALF: Xz = propSpecOf('kerb_stone').half;
const CLEAR_M = 0.1;

const AROUND: readonly Xz[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

type Ground = 'framed' | 'street' | 'verge' | 'outside';

const centerOf = (grid: ColumnGrid, [x, z]: Xz): Xz => {
  const { step } = worldLod0ColumnGrid(grid);
  return [columnCoordinate(grid, x, step), columnCoordinate(grid, z, step)];
};

const isWithin = (
  [x, z]: Xz,
  path: {
    readonly points: readonly (readonly [number, number, number])[];
    readonly width: number;
  },
): boolean => distToPolyline2d(x, z, path.points) <= path.width * 0.5 + CLEAR_M;

/** Survey of which columns a kerb frames: main streets, the square, and beds cut out of it. */
const createSurvey = (ctx: DressingCtx): ((col: Xz) => Ground) => {
  const { plazaCenter: c, center } = ctx.village;
  const paved = pavedSquareM(ctx.village);
  const inBed = createBedTest(ctx.props);
  const main = ctx.lanes.filter((l) => l.rank === 'avenue' && !l.targetAlias);
  const others = [...ctx.lanes.filter((l) => !main.includes(l)), ...ctx.roads];
  return memoizeGround(ctx, (at: Xz): Ground => {
    const fromCenter = Math.hypot(at[0] - c[0], at[1] - c[1]);
    const onMain = main.some((l) => isWithin(at, l));
    if (center !== 'none' && fromCenter <= paved) {
      const off = [...main, ...others].map((l) => distToPolyline2d(at[0], at[1], l.points));
      return inBed(at, fromCenter, Math.min(...off)) ? 'verge' : 'framed';
    }
    if (onMain) return 'framed';
    if (others.some((l) => isWithin(at, l))) return 'street';
    const reach = worldLod0ColumnGrid(ctx.env).step;
    if (fromCenter < ctx.village.plazaRadius + reach) return 'verge';
    return main.some(
      (l) => distToPolyline2d(at[0], at[1], l.points) < l.width / 2 + reach * 1.5 + CLEAR_M,
    )
      ? 'verge'
      : 'outside';
  });
};

const memoizeGround = (ctx: DressingCtx, classify: (at: Xz) => Ground) => {
  const known = new Map<number, Ground>();
  return (col: Xz) => {
    const key = packCellKey(col[0], col[1]);
    const seen = known.get(key);
    if (seen) return seen;
    const ground = classify(centerOf(ctx.env, col));
    known.set(key, ground);
    return ground;
  };
};

const columnsWithin = (grid: ColumnGrid, [px, pz]: Xz, reach: number): readonly Xz[] => {
  const { step } = worldLod0ColumnGrid(grid);
  const [x0, z0, span] = [
    columnAddress(grid, px - reach, step),
    columnAddress(grid, pz - reach, step),
    Math.ceil((reach * 2) / step) + 1,
  ];
  return Array.from({ length: span * span }, (_, i): Xz => [
    x0 + (i % span),
    z0 + Math.floor(i / span),
  ]);
};

const framedColumns = (ctx: DressingCtx, groundOf: (col: Xz) => Ground): readonly Xz[] => {
  const { plazaCenter, plazaRadius } = ctx.village;
  const near = ctx.lanes
    .filter((l) => l.rank === 'avenue' && !l.targetAlias)
    .flatMap((l) =>
      l.points.flatMap(([x, , z]) => columnsWithin(ctx.env, [x, z], l.width * 0.5 + 1)),
    );
  const framed = new Map<number, Xz>();
  for (const col of [...columnsWithin(ctx.env, plazaCenter, plazaRadius + 2), ...near]) {
    if (groundOf(col) === 'framed') framed.set(packCellKey(col[0], col[1]), col);
  }
  return [...framed.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
};

const isKerbClear = (ctx: DressingCtx, box: PlacementBox): boolean => {
  const at: Xz = [box.position[0], box.position[2]];
  return (
    landUseAt(ctx.landUse, at[0], at[1]) !== 'wild' &&
    !isWetCell(ctx.env, gridCellIndex(ctx.env, at[0], at[1])) &&
    !ctx.clearance
      .buildings(pointBounds(at, 0.25))
      .some((e) => isPointInPlacement(e.placement, at[0], at[1], 0.25)) &&
    !ctx.clearance.protectedBoxes(box).some((k) => placementsOverlap(box, k)) &&
    !ctx.clearance.ground(box).some((b) => placementsOverlap(box, b))
  );
};

/** Sets one kerbstone on the far side of a framed column, unless the ground or a passer-by objects. */
const setKerb = (ctx: DressingCtx, col: Xz, [dx, dz]: Xz): void => {
  const at = centerOf(ctx.env, col);
  const levelY = groundY(ctx.env, at);
  const step = worldLod0ColumnGrid(ctx.env).step;
  for (const side of [-1, 1]) {
    if (
      groundY(ctx.env, [at[0] + (dx * side * step) / 2, at[1] + (dz * side * step) / 2]) !== levelY
    )
      return;
  }
  const facingDeg = dx !== 0 ? 90 : 0;
  const box: PlacementBox = {
    position: [at[0], levelY, at[1]],
    facingDeg,
    footprint: [KERB_HALF[0] * 2, KERB_HALF[1] * 2],
  };
  if (!isKerbClear(ctx, box)) return;
  placeProp(
    ctx,
    {
      id: `kerb_${ctx.props.length}`,
      asset: 'kerb_stone',
      levelY,
      optional: true,
      joins: true,
      zone: 'paved',
    },
    [{ at, facingDeg }],
  );
};

/**
 * Sets raised kerbstones block by block along the edge of every main street and the square, left
 * open wherever another street, a door path or a doorway crosses.
 */
export const layKerbs = (ctx: DressingCtx): void => {
  const groundOf = createSurvey(ctx);
  const framed = framedColumns(ctx, groundOf);
  for (const offset of [1, 2]) {
    for (const col of framed) {
      for (const side of AROUND) {
        const next: Xz = [col[0] + offset * side[0], col[1] + offset * side[1]];
        if (groundOf(next) !== 'verge') continue;
        setKerb(ctx, next, side);
      }
    }
  }
};
