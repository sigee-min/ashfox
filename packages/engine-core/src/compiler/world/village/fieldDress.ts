import type { WorldCompiledFarmPlot } from '../contractCivil';
import { encloseField } from './enclosure';
import { plantHedgerow } from './greenery';
import { plotTransform, type PlotPoint } from './plotTransform';
import { propSpecOf } from './propCatalog';
import { placeProp, placeTree, type DressingCtx } from './propSite';

const gridOffsets = (span: number, pitch: number): readonly number[] => {
  const n = Math.max(1, Math.floor(span / pitch));
  return Array.from({ length: n }, (_, i) => (i - (n - 1) * 0.5) * pitch);
};

const CROP_TILE_M = 2.2;
const ORCHARD_PITCH_M = 4.2;

const sowCrop = (
  ctx: DressingCtx,
  plot: WorldCompiledFarmPlot,
  at: PlotPoint,
  crop: 'grain' | 'greens',
): void => {
  for (const z of gridOffsets(plot.size[1], CROP_TILE_M)) {
    for (const x of gridOffsets(plot.size[0], CROP_TILE_M)) {
      placeProp(
        ctx,
        {
          id: `crop_${plot.id}_${x}_${z}`,
          asset: `crop_${crop}`,
          levelY: plot.elevation,
          farmDressing: { plotId: plot.id, role: crop },
        },
        [{ at: at(x, z), facingDeg: plot.facingDeg }],
      );
    }
  }
};

const plantOrchard = (ctx: DressingCtx, plot: WorldCompiledFarmPlot, at: PlotPoint): void => {
  for (const z of gridOffsets(plot.size[1], ORCHARD_PITCH_M)) {
    for (const x of gridOffsets(plot.size[0], ORCHARD_PITCH_M)) {
      const id = `orchard_${plot.id}_${x}_${z}`;
      placeTree(
        ctx,
        { id, asset: 'orchard_tree', farmDressing: { plotId: plot.id, role: 'orchard' } },
        [at(x, z)],
      );
    }
  }
};

const stockPasture = (ctx: DressingCtx, plot: WorldCompiledFarmPlot, at: PlotPoint): void => {
  const [hx, hz] = [plot.size[0] * 0.25, plot.size[1] * 0.25];
  const spots = [
    ['village_hay', -hx, -hz],
    ['village_trough', hx, hz],
    ['village_hay', hx, -hz],
  ] as const;
  spots.forEach(([asset, x, z], i) => {
    const { kind } = propSpecOf(asset);
    placeProp(
      ctx,
      {
        id: `${kind}_${plot.id}_${i + 1}`,
        asset,
        levelY: plot.elevation,
        farmDressing: { plotId: plot.id, role: 'pasture' },
      },
      [{ at: at(x, z), facingDeg: plot.facingDeg }],
    );
  });
};

/** Grows what each farm plot says it grows, inside its own boundary. */
export const dressFields = (ctx: DressingCtx): void => {
  for (const plot of ctx.village.farmPlots) {
    const at = plotTransform(plot);
    const { cropKind } = plot;
    switch (cropKind) {
      case 'grain':
      case 'greens':
        sowCrop(ctx, plot, at, cropKind);
        break;
      case 'orchard':
        plantOrchard(ctx, plot, at);
        break;
      case 'pasture':
        stockPasture(ctx, plot, at);
        break;
    }
    if (ctx.village.dressing === 'low') continue;
    encloseField(ctx, plot, at);
    plantHedgerow(ctx, plot, at);
  }
};
