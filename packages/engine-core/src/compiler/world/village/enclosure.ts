import { worldLod0ColumnGrid } from '../columnGrid';
import type { PlotPoint } from './plotTransform';
import { placementsOverlap, type PlacementBox } from '../footprint';
import type { WorldCompiledFarmPlot } from '../contractCivil';
import { pointBounds } from './clearance';
import { distToSegment2d, type Xz } from './contract';
import { propSpecOf, type WorldPropAsset } from './propCatalog';
import { placeProp, type DressingCtx } from './propSite';
import { yardPoint, type BuildingYard } from './yardAnchors';

const PANEL_M = 1.5;
const MIN_YARD_M = 2;

/** Settlement palette picks its boundary: timber towns fence, masonry and stucco towns wall. */
const boundaryAsset = (ctx: DressingCtx): WorldPropAsset =>
  ctx.village.palette === 'timber_stone' ? 'village_fence' : 'village_wall';

const panelBox = (at: Xz, facingDeg: number, stride: number): PlacementBox => ({
  position: [at[0], 0, at[1]],
  facingDeg,
  footprint: [stride, 0.8],
});

/** Neighbours share one boundary, and a retaining wall already is one. */
const isBoundaryShared = (ctx: DressingCtx, at: Xz, facingDeg: number, stride: number): boolean => {
  const box = panelBox(at, facingDeg, stride);
  const reach = PANEL_M * 0.5 + 0.3;
  if (
    ctx.clearance
      .retaining(pointBounds(at, reach))
      .some((w) => distToSegment2d(at, w.start, w.end) < reach)
  ) {
    return true;
  }
  return ctx.clearance
    .ground(box)
    .some(
      (b) =>
        b.footprint[0] === stride &&
        Math.abs(b.facingDeg - facingDeg) % 180 < 1 &&
        placementsOverlap(box, b),
    );
};

/** Fit whole-cell panels between endpoints and split the remainder evenly. */
const panelRun = (a: Xz, b: Xz, stride: number): readonly Xz[] => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.floor(len / stride + 1e-6);
  if (n < 1) return [];
  const pad = (len - n * stride) * 0.5;
  return Array.from({ length: n }, (_, i): Xz => {
    const t = (pad + (i + 0.5) * stride) / len;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  });
};

const boundaryFacing = (a: Xz, b: Xz): number =>
  ((((Math.atan2(-(b[1] - a[1]), b[0] - a[0]) * 180) / Math.PI) % 360) + 360) % 360;

const boundaryPoses = (
  ctx: DressingCtx,
  at: Xz,
  facingDeg: number,
  stride: number,
  row: number | undefined,
) => {
  const { step } = worldLod0ColumnGrid(ctx.env);
  const theta = (facingDeg * Math.PI) / 180;
  return (row === undefined ? [0, 1, -1, 2] : [row]).flatMap((offset) => {
    const point: Xz = [
      at[0] + offset * step * Math.sin(theta),
      at[1] + offset * step * Math.cos(theta),
    ];
    return isBoundaryShared(ctx, point, facingDeg, stride) ? [] : [{ at: point, facingDeg }];
  });
};
const placeBoundary = (
  ctx: DressingCtx,
  prefix: string,
  a: Xz,
  b: Xz,
  gateAt: 0 | 'middle' | null,
  plotId?: string,
): void => {
  const facingDeg = boundaryFacing(a, b);
  const { step } = worldLod0ColumnGrid(ctx.env);
  const stride = Math.max(1, Math.floor(PANEL_M / step)) * step;
  let row: number | undefined;
  const run = panelRun(a, b, stride);
  let needsGate = gateAt !== null;
  const order = Array.from(run.keys());
  if (gateAt === 'middle')
    order.sort(
      (i, j) => Math.abs(i - Math.floor(run.length / 2)) - Math.abs(j - Math.floor(run.length / 2)),
    );
  const theta = (facingDeg * Math.PI) / 180;
  for (const i of order) {
    const at = run[i]!;
    const poses = boundaryPoses(ctx, at, facingDeg, stride, row);
    const asset = needsGate ? 'village_gate' : boundaryAsset(ctx);
    const { kind } = propSpecOf(asset);
    const placed = placeProp(
      ctx,
      {
        id: `${kind}_${prefix}_${i + 1}`,
        asset,
        joins: true,
        scale: stride / PANEL_M,
        ...(plotId === undefined ? {} : { farmDressing: { plotId, role: 'boundary' } }),
      },
      poses,
    );
    if (placed && row === undefined) {
      needsGate = false;
      const [x, z] = placed.at;
      row = ((x - at[0]) * Math.sin(theta) + (z - at[1]) * Math.cos(theta)) / step;
    }
  }
};

/** Fences a back yard in from the rear wall line, with a gate in the side that has an alley. */
export const encloseYard = (ctx: DressingCtx, yard: BuildingYard): void => {
  const { lot, wall, entry } = yard;
  const inset = 0.15;
  const back = lot.backZ + inset;
  if (-wall.z - back < MIN_YARD_M) return;
  const [x0, x1] = [lot.minX + inset, lot.maxX - inset];
  const at = (x: number, z: number) => yardPoint(yard, x, z);
  const { alias } = entry.placement;
  const front = -wall.z;
  placeBoundary(ctx, `${alias}_back`, at(x0, back), at(x1, back), null);
  placeBoundary(ctx, `${alias}_left`, at(x0, front), at(x0, back), 0);
  placeBoundary(ctx, `${alias}_right`, at(x1, front), at(x1, back), null);
};

/** Rings a field with the same boundary, its gate toward the village. */
export const encloseField = (
  ctx: DressingCtx,
  plot: WorldCompiledFarmPlot,
  corner: PlotPoint,
): void => {
  const [hw, hd] = [plot.size[0] * 0.5 + 0.5, plot.size[1] * 0.5 + 0.5];
  const ring = [corner(-hw, -hd), corner(hw, -hd), corner(hw, hd), corner(-hw, hd)];
  const sides = ring.map((a, i) => ({ a, b: ring[(i + 1) % 4]! }));
  const toPlaza = ({ a, b }: { readonly a: Xz; readonly b: Xz }) =>
    Math.hypot(
      (a[0] + b[0]) * 0.5 - ctx.village.plazaCenter[0],
      (a[1] + b[1]) * 0.5 - ctx.village.plazaCenter[1],
    );
  const gateSide = sides.reduce((best, side) => (toPlaza(side) < toPlaza(best) ? side : best));
  sides.forEach((side, i) => {
    placeBoundary(
      ctx,
      `${plot.id}_${i + 1}`,
      side.a,
      side.b,
      side === gateSide ? 'middle' : null,
      plot.id,
    );
  });
};
