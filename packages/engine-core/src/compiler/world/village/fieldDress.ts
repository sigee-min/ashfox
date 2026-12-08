import type { WorldCompiledFarmPlot } from '../contract';
import type { Xz } from './contract';
import { encloseField } from './enclosure';
import { plantHedgerow } from './greenery';
import { propSpecOf } from './propCatalog';
import { placeProp, placeTree, type DressingCtx } from './propSite';

const plotPoint = (plot: WorldCompiledFarmPlot, x: number, z: number): Xz => {
  const rad = (plot.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  return [plot.center[0] + c * x + s * z, plot.center[1] - s * x + c * z];
};

const gridOffsets = (span: number, pitch: number): readonly number[] => {
  const n = Math.max(1, Math.floor(span / pitch));
  return Array.from({ length: n }, (_, i) => (i - (n - 1) * 0.5) * pitch);
};

const CROP_TILE_M = 2.2;
const ORCHARD_PITCH_M = 4.2;
const FRUIT_TREES = ['apple_tree', 'apple_tree', 'pear_tree'] as const;

const sowCrop = (
  ctx: DressingCtx,
  plot: WorldCompiledFarmPlot,
  asset: 'crop_grain' | 'crop_greens',
): void => {
  for (const z of gridOffsets(plot.size[1], CROP_TILE_M)) {
    for (const x of gridOffsets(plot.size[0], CROP_TILE_M)) {
      placeProp(ctx, { id: `crop_${plot.id}_${x}_${z}`, asset, levelY: plot.elevation }, [
        { at: plotPoint(plot, x, z), facingDeg: plot.facingDeg },
      ]);
    }
  }
};

const plantOrchard = (ctx: DressingCtx, plot: WorldCompiledFarmPlot): void => {
  for (const [row, z] of gridOffsets(plot.size[1], ORCHARD_PITCH_M).entries()) {
    for (const [col, x] of gridOffsets(plot.size[0], ORCHARD_PITCH_M).entries()) {
      const asset = FRUIT_TREES[(row + col) % FRUIT_TREES.length]!;
      placeTree(ctx, { id: `orchard_${plot.id}_${x}_${z}`, asset }, [plotPoint(plot, x, z)]);
    }
  }
};

const stockPasture = (ctx: DressingCtx, plot: WorldCompiledFarmPlot): void => {
  const [hx, hz] = [plot.size[0] * 0.25, plot.size[1] * 0.25];
  const spots = [
    ['village_hay', -hx, -hz],
    ['village_trough', hx, hz],
    ['village_hay', hx, -hz],
  ] as const;
  spots.forEach(([asset, x, z], i) => {
    const { kind } = propSpecOf(asset);
    placeProp(ctx, { id: `${kind}_${plot.id}_${i + 1}`, asset, levelY: plot.elevation }, [
      { at: plotPoint(plot, x, z), facingDeg: plot.facingDeg },
    ]);
  });
};

/** Grows what each farm plot says it grows, inside its own boundary. */
export const dressFields = (ctx: DressingCtx): void => {
  for (const plot of ctx.village.farmPlots) {
    if (plot.cropKind === 'grain') sowCrop(ctx, plot, 'crop_grain');
    else if (plot.cropKind === 'greens') sowCrop(ctx, plot, 'crop_greens');
    else if (plot.cropKind === 'orchard') plantOrchard(ctx, plot);
    else stockPasture(ctx, plot);
    if (ctx.village.dressing === 'low') continue;
    encloseField(ctx, plot);
    plantHedgerow(ctx, plot);
  }
};
