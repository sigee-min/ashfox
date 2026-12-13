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

const panelBox = (at: Xz, facingDeg: number): PlacementBox => ({
  position: [at[0], 0, at[1]],
  facingDeg,
  footprint: [PANEL_M, 0.8],
});

/** Neighbours share one boundary, and a retaining wall already is one. */
const isBoundaryShared = (ctx: DressingCtx, at: Xz, facingDeg: number): boolean => {
  const box = panelBox(at, facingDeg);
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
        b.footprint[0] === PANEL_M &&
        Math.abs(b.facingDeg - facingDeg) % 180 < 1 &&
        placementsOverlap(box, b),
    );
};

/** Panels from `a` to `b`, stretched by nothing: the odd remainder is split between both ends. */
const panelRun = (a: Xz, b: Xz): readonly Xz[] => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.floor(len / PANEL_M + 1e-6);
  if (n < 1) return [];
  const pad = (len - n * PANEL_M) * 0.5;
  return Array.from({ length: n }, (_, i): Xz => {
    const t = (pad + (i + 0.5) * PANEL_M) / len;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  });
};

const boundaryFacing = (a: Xz, b: Xz): number =>
  ((((Math.atan2(-(b[1] - a[1]), b[0] - a[0]) * 180) / Math.PI) % 360) + 360) % 360;

const placeBoundary = (
  ctx: DressingCtx,
  prefix: string,
  a: Xz,
  b: Xz,
  gateAt: number | null,
  plotId?: string,
): void => {
  const facingDeg = boundaryFacing(a, b);
  panelRun(a, b).forEach((at, i) => {
    const { step } = worldLod0ColumnGrid(ctx.env);
    const theta = (facingDeg * Math.PI) / 180;
    const poses = [0, 1, -1, 2].flatMap((offset) => {
      const point: Xz = [
        at[0] + offset * step * Math.sin(theta),
        at[1] + offset * step * Math.cos(theta),
      ];
      return isBoundaryShared(ctx, point, facingDeg) ? [] : [{ at: point, facingDeg }];
    });
    const asset = i === gateAt ? 'village_gate' : boundaryAsset(ctx);
    const { kind } = propSpecOf(asset);
    placeProp(
      ctx,
      {
        id: `${kind}_${prefix}_${i + 1}`,
        asset,
        joins: true,
        ...(plotId === undefined ? {} : { farmDressing: { plotId, role: 'boundary' } }),
      },
      poses,
    );
  });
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
    const middle = Math.floor(panelRun(side.a, side.b).length / 2);
    placeBoundary(
      ctx,
      `${plot.id}_${i + 1}`,
      side.a,
      side.b,
      side === gateSide ? middle : null,
      plot.id,
    );
  });
};
