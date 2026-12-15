import { ground, zoneItems } from './selection';
import { packCellKey } from '../../structure/tiles/voxelKey';
import { columnAddress, columnCoordinate, worldLod0ColumnGrid } from '../columnGrid';
import { isPointInPlacement } from '../footprint';
import { distToPolyline2d } from '../landUse';
import { gridCellIndex, isWetCell, type Xz } from '../village/contract';
import { pointBounds } from '../village/clearance';
import { groundY, type DressingCtx } from '../village/propSite';
import { createBedTest, pavedSquareM } from '../village/streetWear';

type Ground = 'framed' | 'verge' | 'outside';
const survey = (ctx: DressingCtx) => {
  const { env, lanes, village } = ctx;
  const { plazaCenter, plazaRadius, center } = village;
  const { step } = worldLod0ColumnGrid(env);
  const coordinate = (n: number) => columnCoordinate(env, n, step);
  const point = ([x, z]: Xz): Xz => [coordinate(x), coordinate(z)];
  const main = lanes.filter((l) => l.rank === 'avenue' && !l.targetAlias);
  const paths = [...lanes, ...ctx.roads];
  const paved = pavedSquareM(village),
    bed = createBedTest(ctx.props);
  const classify = (at: Xz): Ground => {
    const distance = (l: (typeof paths)[number]) => distToPolyline2d(...at, l.points);
    const radius = Math.hypot(at[0] - plazaCenter[0], at[1] - plazaCenter[1]);
    if (center !== 'none' && radius <= paved)
      return bed(at, radius, Math.min(...paths.map(distance))) ? 'verge' : 'framed';
    const inside = (l: (typeof paths)[number]) => distance(l) <= l.width / 2 + 0.1;
    if (main.some(inside)) return 'framed';
    if (paths.some(inside)) return 'outside';
    if (radius < plazaRadius + step) return 'verge';
    return main.some((l) => distance(l) < l.width / 2 + step * 1.5 + 0.1) ? 'verge' : 'outside';
  };
  return { step, main, point, read: memoize((col) => classify(point(col))) };
};
const memoize = (classify: (col: Xz) => Ground) => {
  const known = new Map<number, Ground>();
  return (col: Xz) => {
    const key = packCellKey(...col);
    if (!known.has(key)) known.set(key, classify(col));
    return known.get(key);
  };
};
const framedColumns = (
  { env, village }: DressingCtx,
  { step, main, read }: ReturnType<typeof survey>,
) => {
  const framed = new Map<number, Xz>();
  const scan = (x: number, z: number, r: number) => {
    const left = columnAddress(env, x - r, step),
      top = columnAddress(env, z - r, step);
    const span = Math.ceil((2 * r) / step);
    for (let j = 0; j <= span; j++)
      for (let i = 0; i <= span; i++) {
        const col: Xz = [left + i, top + j];
        if (read(col) === 'framed') framed.set(packCellKey(...col), col);
      }
  };
  scan(...village.plazaCenter, village.plazaRadius + 2);
  for (const l of main) for (const [x, , z] of l.points) scan(x, z, l.width / 2 + 1);
  return [...framed.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
};
// The shared ground solver checks the entire footprint. Also keep the column centre clear.
const setKerb = (ctx: DressingCtx, at: Xz, [dx, dz]: Xz, place: ReturnType<typeof ground>) => {
  const { env, clearance } = ctx;
  const [x, z] = at;
  if (ctx.landUse.sample(x, z) === 'wild' || isWetCell(env, gridCellIndex(env, x, z))) return;
  if (
    clearance
      .buildings(pointBounds(at, 0.25))
      .some((e) => isPointInPlacement(e.placement, x, z, 0.25))
  )
    return;
  const levelY = groundY(env, at);
  const half = worldLod0ColumnGrid(env).step / 2;
  for (const d of [-half, half]) if (groundY(env, [x + dx * d, z + dz * d]) !== levelY) return;
  place('kerb_' + ctx.props.length, [{ at, facingDeg: dx ? 90 : 0 }], { levelY });
};
export const layKerbs = (ctx: DressingCtx): void => {
  const item = zoneItems(ctx, 'kerb').find((i) => i.at === 'edge');
  if (!item) return;
  const place = ground(ctx, item, { optional: true, joins: true, zone: 'paved' });
  const grid = survey(ctx);
  const { read, point } = grid;
  const columns = framedColumns(ctx, grid);
  for (const offset of [1, 2]) {
    for (const col of columns) {
      for (const side of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const next: Xz = [col[0] + offset * side[0], col[1] + offset * side[1]];
        if (read(next) !== 'verge') continue;
        setKerb(ctx, point(next), side, place);
      }
    }
  }
};
