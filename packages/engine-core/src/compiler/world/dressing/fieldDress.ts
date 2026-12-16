import { ground, zoneItems } from './selection';
import type { Request } from './kits';
import type { WorldCompiledFarmPlot as Plot } from '../contractCivil';
import { encloseField } from './enclosure';
import { type Xz } from '../village/contract';
import { plotTransform, type PlotPoint } from '../village/plotTransform';
import { type DressingCtx } from '../village/propSite';

const gridOffsets = (span: number, pitch: number): readonly number[] => {
  const n = Math.max(1, Math.floor(span / pitch));
  return Array.from({ length: n }, (_, i) => (i - (n - 1) * 0.5) * pitch);
};

const fillPlot = (ctx: DressingCtx, plot: Plot, at: PlotPoint, role: string, items: Request[]) => {
  const {
    id,
    size: [w, h],
    facingDeg,
    elevation: levelY,
  } = plot;
  const options = { levelY, farmDressing: { plotId: id, role } };
  const cell = (x: number, z: number) => [{ at: at(x, z), facingDeg }];
  const item = items[0]!;
  if (item.at === 'stock') {
    const xs = [-1, 1, 1, -1],
      zs = [-1, 1, -1, 1];
    items.forEach((it, i) => {
      const name = ctx.clearance.fixtures[it.asset]!.kind;
      ground(ctx, it, options)(`${name}_${id}_${i + 1}`, cell((xs[i]! * w) / 4, (zs[i]! * h) / 4));
    });
    return;
  }
  const { spacing, ...row } = item;
  if (!spacing) return;
  const place = ground(ctx, { ...row, spacing: undefined }, { ...options, joins: true });
  const name = row.at === 'grove' ? role : 'crop';
  const xs = gridOffsets(w, spacing);
  for (const z of gridOffsets(h, spacing))
    for (const x of xs) place(`${name}_${id}_${x}_${z}`, cell(x, z));
};
/** Grows what each farm plot says it grows, inside its own boundary. */
export const dressFields = (ctx: DressingCtx): void => {
  for (const plot of ctx.village.farmPlots) {
    const role = plot.cropKind;
    const at = plotTransform(plot);
    const items = zoneItems(ctx, 'field', [role], at(0, 0)).filter(
      (item) => item.at !== 'hedgerow',
    );
    if (!items.length) continue;
    fillPlot(ctx, plot, at, role, items);
    if (ctx.village.dressing === 'low') continue;
    encloseField(ctx, plot, at);
    plantHedgerow(ctx, plot, at);
  }
};

/** Grows a hedgerow along the outer side of a field, away from the village, and turns its corners. */
const plantHedgerow = (ctx: DressingCtx, plot: Plot, at: PlotPoint): void => {
  if (!ctx.trees.shrubs) return;
  const hedge = zoneItems(ctx, 'field').find((item) => item.at === 'hedgerow');
  if (!hedge?.spacing) return;
  const [hw, hd] = [plot.size[0] * 0.5 + 2, plot.size[1] * 0.5 + 2];
  const { plazaCenter } = ctx.village;
  const away = (p: Xz): number => Math.hypot(p[0] - plazaCenter[0], p[1] - plazaCenter[1]);
  const far = away(at(0, hd)) > away(at(0, -hd)) ? hd : -hd;
  const place = ground(
    ctx,
    { ...hedge, spacing: undefined },
    { farmDressing: { plotId: plot.id, role: hedge.role! } },
  );
  let placed = 0;
  gridOffsets(hw * 2, hedge.spacing).forEach((x, i) => {
    if (place(`hedge_${plot.id}_${i + 1}`, [{ at: at(x, far), facingDeg: plot.facingDeg }]))
      placed += 1;
  });
  if (placed > 0) return;
  const side = away(at(hw, 0)) < away(at(-hw, 0)) ? hw : -hw;
  gridOffsets(hd * 2, hedge.spacing).forEach((z, i) =>
    place(`hedge_${plot.id}_s_${i + 1}`, [{ at: at(side, z), facingDeg: plot.facingDeg + 90 }]),
  );
};
