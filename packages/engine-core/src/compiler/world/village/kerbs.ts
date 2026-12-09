import { packCellKey } from '../../structure/tiles/voxelKey';
import type { WorldVillageProp } from '../contract';
import type { PlacementBox } from '../footprint';
import { isPointInPlacement, placementsOverlap } from '../footprint';
import { distToPolyline2d, landUseAt } from '../landUse';
import { gridCellIndex, hash2d, isWetCell, type Xz } from './contract';
import { propSpecOf } from './propCatalog';
import { pointBounds } from './clearance';
import { groundY, mountProp, type DressingCtx } from './propSite';
import { createBedTest, pavedSquareM } from './streetWear';

const KERB_HALF: Xz = propSpecOf('kerb_stone').half;
/** Kerbs sunk, stolen or carted off over the years. */
const LOST_SHARE = 0.1;
const CLEAR_M = 0.1;

const AROUND: readonly Xz[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

type Ground = 'framed' | 'street' | 'verge';

/** One-metre column; its surface comes from the grid node half a block past its centre. */
const nodeOf = ([x, z]: Xz): Xz => [x + 1, z + 1];
const centerOf = ([x, z]: Xz): Xz => [x + 0.5, z + 0.5];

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
  const known = new Map<number, Ground>();
  const classify = (at: Xz): Ground => {
    const fromCenter = Math.hypot(at[0] - c[0], at[1] - c[1]);
    const onMain = main.some((l) => isWithin(at, l));
    if (center !== 'none' && fromCenter <= paved) {
      const off = [...main, ...others].map((l) => distToPolyline2d(at[0], at[1], l.points));
      return inBed(at, fromCenter, Math.min(...off)) ? 'verge' : 'framed';
    }
    if (onMain) return 'framed';
    return others.some((l) => isWithin(at, l)) ? 'street' : 'verge';
  };
  return (col) => {
    const key = packCellKey(col[0], col[1]);
    const seen = known.get(key);
    if (seen) return seen;
    const ground = classify(nodeOf(col));
    known.set(key, ground);
    return ground;
  };
};

const columnsWithin = ([px, pz]: Xz, reach: number): readonly Xz[] => {
  const [x0, z0, span] = [Math.floor(px - reach), Math.floor(pz - reach), Math.ceil(reach * 2) + 1];
  return Array.from({ length: span * span }, (_, i): Xz => [
    x0 + (i % span),
    z0 + Math.floor(i / span),
  ]);
};

const framedColumns = (ctx: DressingCtx, groundOf: (col: Xz) => Ground): readonly Xz[] => {
  const { plazaCenter, plazaRadius } = ctx.village;
  const near = ctx.lanes
    .filter((l) => l.rank === 'avenue' && !l.targetAlias)
    .flatMap((l) => l.points.flatMap(([x, , z]) => columnsWithin([x, z], l.width * 0.5 + 1)));
  const framed = new Map<number, Xz>();
  for (const col of [...columnsWithin(plazaCenter, plazaRadius + 2), ...near]) {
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
const setKerb = (ctx: DressingCtx, here: Xz, [dx, dz]: Xz): void => {
  const off = 0.5 + KERB_HALF[1];
  const at: Xz = [here[0] + dx * off, here[1] + dz * off];
  if (groundY(ctx.env, here) !== groundY(ctx.env, [here[0] + dx, here[1] + dz])) return;
  if (hash2d(at[0], at[1], 751) < LOST_SHARE) return;
  const facingDeg = dx !== 0 ? 90 : 0;
  const box: PlacementBox = {
    position: [at[0], 0, at[1]],
    facingDeg,
    footprint: [KERB_HALF[0] * 2 - 0.1, KERB_HALF[1] * 2],
  };
  if (!isKerbClear(ctx, box)) return;
  const levelY = groundY(ctx.env, here);
  mountProp(
    ctx,
    { id: `kerb_${ctx.props.length}`, asset: 'kerb_stone', levelY },
    { at, facingDeg },
  );
};

/** Whether the ground either side of a laid kerb still meets it, once the terrain is final. */
export const isKerbSeated = (
  { position: [x, , z], facingDeg }: Pick<WorldVillageProp, 'position' | 'facingDeg'>,
  levelAt: (x: number, z: number) => number,
): boolean => {
  const [dx, dz] = facingDeg === 90 ? [0.5, 0] : [0, 0.5];
  return levelAt(x - dx, z - dz) === levelAt(x + dx, z + dz);
};

/**
 * Sets raised kerbstones block by block along the edge of every main street and the square, left
 * open wherever another street, a door path or a doorway crosses.
 */
export const layKerbs = (ctx: DressingCtx): void => {
  const groundOf = createSurvey(ctx);
  for (const col of framedColumns(ctx, groundOf)) {
    for (const side of AROUND) {
      if (groundOf([col[0] + side[0], col[1] + side[1]]) !== 'verge') continue;
      setKerb(ctx, centerOf(col), side);
    }
  }
};
