import { MODERN_REGIME } from './regime';
import type { BuildingTraits } from '../../structure/tiles/catalog';
import type { WorldDistrictRole } from '../../../project/world/contract';
import type { CivilRegime } from '../contract';
type Site = NonNullable<BuildingTraits['policy']>['site'];
export type YardKit = Site['yard'];
const unzoned: Site = {
  side_yard_m: 1,
  back_yard_m: 2,
  setback_m: 1,
  infill: false,
  party_wall: false,
  plaza_rank: undefined,
  districts: [],
  yard: 'none',
};
export const siteProfile = (building: BuildingTraits | undefined, regime?: CivilRegime): Site => {
  const policy = building?.policy;
  return (regime === MODERN_REGIME ? policy?.urban : undefined) ?? policy?.site ?? unzoned;
};
export const districtPenalty = (
  building: BuildingTraits | undefined,
  district: WorldDistrictRole,
  regime?: CivilRegime,
): number => {
  const { districts } = siteProfile(building, regime);
  const idx = districts.indexOf(district);
  return idx >= 0 ? idx : districts.length + 1;
};

/** Open metres two neighbours keep between their walls; party-wall pairs stand wall to wall. */
export const requiredWallGap = (
  a: { readonly building?: BuildingTraits; readonly facingDeg: number },
  b: { readonly building?: BuildingTraits; readonly facingDeg: number },
  regime?: CivilRegime,
): number => {
  const [pa, pb] = [siteProfile(a.building, regime), siteProfile(b.building, regime)];
  if (pa.party_wall && pb.party_wall && a.facingDeg === b.facingDeg) return 0;
  return Math.max(1, pa.side_yard_m, pb.side_yard_m);
};
