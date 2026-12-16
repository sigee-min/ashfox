import { zoneRules } from './kits';
import { boxHitsStreet } from '../village/siteClearance';
import { parcelBox } from '../village/localSites';
import { growPlacementBox } from '../siteGeometry';
import { allowsDistrict, districtName, type DistrictZoning } from '../village/districts';
import { hitsGameplayAnchor } from '../village/reservations';
import type { WorldCompiledParcel } from '../contract';
import type { WorldCompiledFarmPlot as Plot } from '../contractCivil';
import { placementCorners, placementsOverlap, type PlacementBox } from '../footprint';
import { hash2d } from '../../../math/noise';
import { clampAboveNeighborWater, gridCellIndex, measureSiteTerrain } from '../village/contract';
import { FIELD_DISTRICT } from '../village/profiles';

import type { SitePlanCtx as Plan } from '../village/siteCheck';

const isFieldFree = (ctx: Plan, box: PlacementBox, outfield: readonly PlacementBox[]) => {
  const wide = growPlacementBox(box, 1.5);
  return !(
    outfield.some((o) => placementsOverlap(wide, o)) ||
    ctx.local.hitsParcel(box) ||
    ctx.local.some(wide, (p) => placementsOverlap(wide, p)) ||
    ctx.prior.some(wide, (p) => placementsOverlap(wide, p)) ||
    hitsGameplayAnchor(ctx.anchors, box) ||
    boxHitsStreet(box, ctx.edges, 1) ||
    ctx.world.corridors.hits(box) ||
    ctx.world.keepouts.hits(box, ctx.spec.name)
  );
};

function* fieldCandidates(ctx: Plan, fortified: boolean): Iterable<PlacementBox> {
  const outer = ctx.spec.radius + (fortified ? -8 : 14);

  const [cx, cz] = ctx.plazaCenter;
  const phase = hash2d(Math.round(cx * 10), Math.round(cz * 10), 313);
  for (let rad = ctx.spec.radius * 0.5; rad <= outer; rad += 3) {
    for (let a = 0; a < 32; a += 1) {
      const ang = ((a + phase) / 32) * Math.PI * 2;
      const x = Math.round(cx + Math.sin(ang) * rad),
        z = Math.round(cz + Math.cos(ang) * rad);
      const h = hash2d(x, z, 317);
      const size = [8 + Math.floor(h * 3) * 2, 8 + (Math.floor(h * 7) % 3)] as const;
      const facingDeg = Math.abs(Math.sin(ang)) > 0.7 ? 90 : 0;
      yield { position: [x, 0, z], facingDeg, footprint: size };
    }
  }
}

/** Works the open ground between and behind the outer lots as crop, orchard and pasture plots. */
export const planFarmPlots = (ctx: Plan, fortified: boolean): readonly Plot[] => {
  if (!allowsDistrict(ctx.zoning, FIELD_DISTRICT)) return [];
  const tier = ctx.theme.scale[ctx.zoning.tier];
  if (!ctx.theme.features.farmland || !tier.fields) return [];
  const roles = zoneRules(ctx.env.kits, ctx.theme.dressing, 'field').flatMap(
    (rule) => rule.crop ?? [],
  );
  if (!roles.length) return [];
  const taken: PlacementBox[] = [];
  const plots: Plot[] = [];
  const first = Math.floor(
    hash2d(Math.round(ctx.plazaCenter[0] * 10), Math.round(ctx.plazaCenter[1] * 10), 331) *
      roles.length,
  );
  for (const box of fieldCandidates(ctx, fortified)) {
    if (plots.length >= tier.fields) break;
    if (!isFieldFree(ctx, box, taken)) continue;
    const [x, , z] = box.position;
    const ground = measureSiteTerrain(ctx.env, x, z, box.facingDeg, box.footprint);
    if (ground.outOfBounds || ground.wet || ground.relief > 3.5) continue;
    taken.push(box);
    const id = `farm_${plots.length + 1}`;
    const { env } = ctx;
    const index = gridCellIndex(env, x, z);
    const elevation = clampAboveNeighborWater(env, index, Math.round(ground.meanH));
    const cropKind = roles[(first + plots.length) % roles.length]!;
    const { facingDeg, footprint: size } = box;
    plots.push({ id, parcelId: id, center: [x, z], facingDeg, size, elevation, cropKind });
  }
  return plots;
};

/** The parcel record behind a farm plot, so masks and audits see fields like any other lot. */
export const farmPlotParcel = (plot: Plot, zoning: DistrictZoning): WorldCompiledParcel => {
  const [width, depth] = plot.size;
  const shape = { center: plot.center, streetFacingDeg: plot.facingDeg, width, depth };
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
