import { WORLD_CROPS } from '../../../../../../packages/library/sdk/content/worldCrops';
import type { WorldCompiledFarmPlot } from '../contractCivil';
import type { StreetOrCourtyardSpeciesId } from '../treeCatalog';
import { encloseField } from './enclosure';
import { plantHedgerow } from './greenery';
import { plotTransform, type PlotPoint } from './plotTransform';
import { propSpecOf, type WorldPropAsset } from './propCatalog';
import { placeProp, placeTree, type DressingCtx } from './propSite';

type CropRole = WorldCompiledFarmPlot['cropKind'];
type CropPlacement = { readonly role: CropRole } & (
  | { readonly strategy: 'tiles'; readonly asset: WorldPropAsset }
  | { readonly strategy: 'trees'; readonly asset: StreetOrCourtyardSpeciesId }
  | {
      readonly strategy: 'stock';
      readonly assets: readonly [WorldPropAsset, WorldPropAsset, WorldPropAsset];
    }
);

const cropsByRole: ReadonlyMap<CropRole, CropPlacement> = new Map(
  WORLD_CROPS.map((crop) => [crop.role, crop] as const),
);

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
  { asset, role }: Extract<CropPlacement, { strategy: 'tiles' }>,
): void => {
  for (const z of gridOffsets(plot.size[1], CROP_TILE_M)) {
    for (const x of gridOffsets(plot.size[0], CROP_TILE_M)) {
      placeProp(
        ctx,
        {
          joins: true,
          id: `crop_${plot.id}_${x}_${z}`,
          asset,
          levelY: plot.elevation,
          farmDressing: { plotId: plot.id, role },
        },
        [{ at: at(x, z), facingDeg: plot.facingDeg }],
      );
    }
  }
};

const plantOrchard = (
  ctx: DressingCtx,
  plot: WorldCompiledFarmPlot,
  at: PlotPoint,
  { asset, role }: Extract<CropPlacement, { strategy: 'trees' }>,
): void => {
  for (const z of gridOffsets(plot.size[1], ORCHARD_PITCH_M)) {
    for (const x of gridOffsets(plot.size[0], ORCHARD_PITCH_M)) {
      const id = `orchard_${plot.id}_${x}_${z}`;
      placeTree(ctx, { id, asset, farmDressing: { plotId: plot.id, role } }, [at(x, z)]);
    }
  }
};

const stockPasture = (
  ctx: DressingCtx,
  plot: WorldCompiledFarmPlot,
  at: PlotPoint,
  { assets, role }: Extract<CropPlacement, { strategy: 'stock' }>,
): void => {
  const [hx, hz] = [plot.size[0] * 0.25, plot.size[1] * 0.25];
  const spots = [
    [assets[0], -hx, -hz],
    [assets[1], hx, hz],
    [assets[2], hx, -hz],
  ] as const;
  spots.forEach(([asset, x, z], i) => {
    const { kind } = propSpecOf(asset);
    placeProp(
      ctx,
      {
        id: `${kind}_${plot.id}_${i + 1}`,
        asset,
        levelY: plot.elevation,
        farmDressing: { plotId: plot.id, role },
      },
      [{ at: at(x, z), facingDeg: plot.facingDeg }],
    );
  });
};

/** Grows what each farm plot says it grows, inside its own boundary. */
export const dressFields = (ctx: DressingCtx, crops = cropsByRole): void => {
  for (const plot of ctx.village.farmPlots) {
    const crop = crops.get(plot.cropKind);
    const at = plotTransform(plot);
    switch (crop?.strategy) {
      case 'tiles':
        sowCrop(ctx, plot, at, crop);
        break;
      case 'trees':
        plantOrchard(ctx, plot, at, crop);
        break;
      case 'stock':
        stockPasture(ctx, plot, at, crop);
        break;
      default:
        continue;
    }
    if (ctx.village.dressing === 'low') continue;
    encloseField(ctx, plot, at);
    plantHedgerow(ctx, plot, at);
  }
};
