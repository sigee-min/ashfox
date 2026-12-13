import { growPlacementBox } from '../siteGeometry';
import { allowsDistrict, districtName, type DistrictZoning } from './districts';
import { hitsGameplayAnchor } from './reservations';
import { WORLD_CROPS } from '../../../../../../packages/library/sdk/content/worldCrops';
import type { WorldCompiledParcel } from '../contract';
import type { WorldCompiledFarmPlot } from '../contractCivil';
import { placementCorners, placementsOverlap, type PlacementBox } from '../footprint';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  hash2d,
  measureSiteTerrain,
  type Xz,
} from './contract';
import { SETTLEMENT_TIER_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES } from './regime';
import {
  boxHitsCorridor,
  boxHitsStreet,
  hitsKeepout,
  parcelBox,
  type SitePlanCtx,
} from './siteCheck';

const FIELD_DISTRICT = 'outskirts_farmland';
const MAX_FIELD_RELIEF = 3.5;
const OUTFIELD_M = 14;

const isFieldFree = (ctx: SitePlanCtx, box: PlacementBox, outfield: readonly PlacementBox[]) => {
  const wide = growPlacementBox(box, 1.5);
  return !(
    outfield.some((o) => placementsOverlap(wide, o)) ||
    ctx.parcels.some((p) => placementsOverlap(box, parcelBox(p))) ||
    ctx.entries.some((e) => placementsOverlap(wide, e.placement)) ||
    ctx.prior.some(wide, (p) => placementsOverlap(wide, p)) ||
    hitsGameplayAnchor(ctx.anchors, box) ||
    boxHitsStreet(box, ctx.edges, 1) ||
    boxHitsCorridor(box, ctx.corridors.all) ||
    hitsKeepout(box, ctx.keepouts)
  );
};

function* fieldCandidates(ctx: SitePlanCtx, fortified: boolean): Iterable<PlacementBox> {
  const outer = ctx.spec.radius + (fortified ? -8 : OUTFIELD_M);

  for (let rad = ctx.spec.radius * 0.5; rad <= outer; rad += 3) {
    for (let a = 0; a < 32; a += 1) {
      const ang = ((a + hash2d(ctx.plazaCenter[0], ctx.plazaCenter[1], 313)) / 32) * Math.PI * 2;
      const at: Xz = [
        Math.round(ctx.plazaCenter[0] + Math.sin(ang) * rad),
        Math.round(ctx.plazaCenter[1] + Math.cos(ang) * rad),
      ];
      const h = hash2d(at[0], at[1], 317);
      const size = [8 + Math.floor(h * 3) * 2, 8 + (Math.floor(h * 7) % 3)] as const;
      yield {
        position: [at[0], 0, at[1]],
        facingDeg: Math.abs(Math.sin(ang)) > 0.7 ? 90 : 0,
        footprint: size,
      };
    }
  }
}

/** Works the open ground between and behind the outer lots as crop, orchard and pasture plots. */
export const planFarmPlots = (
  ctx: SitePlanCtx,
  fortified: boolean,
): readonly WorldCompiledFarmPlot[] => {
  if (!allowsDistrict(ctx.zoning, FIELD_DISTRICT)) return [];
  const tier = SETTLEMENT_TIER_PROFILES[ctx.zoning.tier];
  if (!CIVIL_REGIME_PROFILES[ctx.regime].hasFarmland || !tier.hasFarmland) return [];
  const taken: PlacementBox[] = [];
  const plots: WorldCompiledFarmPlot[] = [];
  const first = Math.floor(
    hash2d(ctx.plazaCenter[0], ctx.plazaCenter[1], 331) * WORLD_CROPS.length,
  );
  for (const box of fieldCandidates(ctx, fortified)) {
    if (plots.length >= tier.farmPlots) break;
    if (!isFieldFree(ctx, box, taken)) continue;
    const [x, , z] = box.position;
    const ground = measureSiteTerrain(ctx.env, x, z, box.facingDeg, box.footprint);
    if (ground.outOfBounds || ground.wet || ground.relief > MAX_FIELD_RELIEF) continue;
    taken.push(box);
    const id = `farm_${plots.length + 1}`;
    plots.push({
      id,
      parcelId: id,
      center: [x, z],
      facingDeg: box.facingDeg,
      size: box.footprint,
      elevation: clampAboveNeighborWater(
        ctx.env,
        gridCellIndex(ctx.env, x, z),
        Math.round(ground.meanH),
      ),
      cropKind: WORLD_CROPS[(first + plots.length) % WORLD_CROPS.length]!.role,
    });
  }
  return plots;
};

/** The parcel record behind a farm plot, so masks and audits see fields like any other lot. */
export const farmPlotParcel = (
  plot: WorldCompiledFarmPlot,
  zoning: DistrictZoning,
): WorldCompiledParcel => {
  const shape = {
    center: plot.center,
    streetFacingDeg: plot.facingDeg,
    width: plot.size[0],
    depth: plot.size[1],
  };
  const boundary = placementCorners(parcelBox(shape));
  return {
    ...shape,
    id: plot.parcelId,
    streetId: 'field',
    boundary,
    frontageEdge: [boundary[3]!, boundary[2]!],
    elevation: plot.elevation,
    districtRole: FIELD_DISTRICT,
    districtName: districtName(zoning, FIELD_DISTRICT),
    parcelKind: 'farmland_plot',
  };
};
