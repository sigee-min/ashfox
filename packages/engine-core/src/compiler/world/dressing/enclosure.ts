import { ground, zoneItems } from './selection';
import { worldLod0ColumnGrid } from '../columnGrid';
import type { PlotPoint } from '../village/plotTransform';
import { placementsOverlap, type PlacementBox } from '../footprint';
import type { WorldCompiledFarmPlot as Plot } from '../contractCivil';
import { pointBounds } from '../village/clearance';
import { distToSegment2d, type Xz } from '../village/contract';
import { type DressingCtx } from '../village/propSite';
import { yardPoint, type BuildingYard } from '../village/yardAnchors';

const shared = (ctx: DressingCtx, at: Xz, facingDeg: number, width: number, reach: number) => {
  const walls = ctx.clearance.retaining(pointBounds(at, reach));
  if (walls.some((w) => distToSegment2d(at, w.start, w.end) < reach)) return true;
  const box: PlacementBox = { position: [at[0], 0, at[1]], facingDeg, footprint: [width, 0.8] };
  return ctx.clearance
    .ground(box)
    .some(
      (b) =>
        b.footprint[0] === width &&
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

const placeBoundary = (
  ctx: DressingCtx,
  prefix: string,
  a: Xz,
  b: Xz,
  gateAt: 0 | 'middle' | null,
  plotId?: string,
): void => {
  const items = zoneItems(ctx, 'enclosure', [], a);
  const panel = items.find((i) => i.at === 'boundary');
  const gate = items.find((i) => i.at === 'gate');
  if (!panel || !gate) return;
  const pitch = panel.spacing ?? ctx.clearance.fixtures[panel.asset]!.half[0] * 2;
  const facingDeg = ((Math.atan2(-(b[1] - a[1]), b[0] - a[0]) * 180) / Math.PI + 360) % 360;
  const { step } = worldLod0ColumnGrid(ctx.env);
  const stride = Math.max(1, Math.floor(pitch / step)) * step;
  let row: number | undefined;
  const farmDressing = plotId === undefined ? undefined : { plotId, role: 'boundary' };
  const options = { joins: true, scale: stride / pitch, farmDressing } as const;
  const bind = (item: NonNullable<typeof panel>) => ({
    kind: ctx.clearance.fixtures[item.asset]!.kind,
    place: ground(ctx, item, options),
  });
  const panels = bind({ ...panel, spacing: undefined }),
    opening = bind(gate);
  const run = panelRun(a, b, stride);
  const order = Array.from(run.keys());
  const middle = Math.floor(run.length / 2);
  if (gateAt === 'middle') order.sort((i, j) => Math.abs(i - middle) - Math.abs(j - middle));
  const theta = (facingDeg * Math.PI) / 180;
  const dx = Math.sin(theta),
    dz = Math.cos(theta);
  for (const i of order) {
    const [x, z] = run[i]!;
    const rows = row === undefined ? [0, 1, -1, 2] : [row];
    const points = rows.map((r): Xz => [x + r * step * dx, z + r * step * dz]);
    const poses = points
      .filter((p) => !shared(ctx, p, facingDeg, stride, pitch / 2 + 0.3))
      .map((at) => ({ at, facingDeg }));
    const { kind, place } = gateAt !== null && row === undefined ? opening : panels;
    const placed = place(`${kind}_${prefix}_${i + 1}`, poses);
    if (placed && row === undefined) {
      row = ((placed.at[0] - x) * dx + (placed.at[1] - z) * dz) / step;
    }
  }
};

/** Fences a back yard in from the rear wall line, with a gate in the side that has an alley. */
export const encloseYard = (ctx: DressingCtx, yard: BuildingYard): void => {
  const { lot, wall, entry } = yard;
  const inset = 0.15;
  const back = lot.backZ + inset;
  if (-wall.z - back < 2) return;
  const [x0, x1] = [lot.minX + inset, lot.maxX - inset];
  const at = (x: number, z: number) => yardPoint(yard, x, z);
  const { alias } = entry.placement;
  const front = -wall.z;
  placeBoundary(ctx, `${alias}_back`, at(x0, back), at(x1, back), null);
  placeBoundary(ctx, `${alias}_left`, at(x0, front), at(x0, back), 0);
  placeBoundary(ctx, `${alias}_right`, at(x1, front), at(x1, back), null);
};

/** Rings a field with the same boundary, its gate toward the village. */
export const encloseField = (ctx: DressingCtx, plot: Plot, corner: PlotPoint): void => {
  const [hw, hd] = [plot.size[0] * 0.5 + 0.5, plot.size[1] * 0.5 + 0.5];
  const ring = [corner(-hw, -hd), corner(hw, -hd), corner(hw, hd), corner(-hw, hd)];
  const sides = ring.map((a, i) => ({ a, b: ring[(i + 1) % 4]! }));
  const [x, z] = ctx.village.plazaCenter;
  const toPlaza = ({ a, b }: (typeof sides)[number]) =>
    Math.hypot((a[0] + b[0]) * 0.5 - x, (a[1] + b[1]) * 0.5 - z);
  const gateSide = sides.reduce((best, side) => (toPlaza(side) < toPlaza(best) ? side : best));
  const { id } = plot;
  sides.forEach((s, i) =>
    placeBoundary(ctx, id + '_' + (i + 1), s.a, s.b, s === gateSide ? 'middle' : null, id),
  );
};
