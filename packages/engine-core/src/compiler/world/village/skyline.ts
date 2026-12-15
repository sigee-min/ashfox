import { districtRoles } from '../../../../../library/sdk/language/world';
import type { WorldCompiledPlacement, WorldCompiledParcel, WorldStructureRef } from '../contract';
import { placementHeight } from './towerStack';
import type { WorldDistrictRole } from '../../../project/world/contract';

/** One building's contribution to the skyline: the district its lot lies in and its height. */
export interface SkylineBuilding {
  readonly districtRole: WorldDistrictRole;
  readonly heightM: number;
}

/** Only parcel-assigned placements participate in district means. */
export const standingSkyline = (
  placements: readonly WorldCompiledPlacement[],
  parcels: readonly WorldCompiledParcel[],
  structures: Readonly<Record<string, WorldStructureRef>>,
): SkylineBuilding[] => {
  const lots = new Map(parcels.map((p) => [p.id, p]));
  return placements.flatMap((p) => {
    const lot = p.parcelId ? lots.get(p.parcelId) : undefined;
    return lot
      ? [
          {
            districtRole: lot.districtRole,
            heightM: placementHeight(p, structures),
          },
        ]
      : [];
  });
};

const SKYLINE_TIERS: readonly (readonly [string, ReadonlySet<WorldDistrictRole>])[] = [
  ['core', new Set([districtRoles.high, districtRoles.plaza])],
  ['ward', new Set([districtRoles.market, districtRoles.residential])],
  ['outer', new Set([districtRoles.homestead, districtRoles.fields])],
];

const SLACK_M = 0.1;

interface SkylineInversion {
  readonly label: string;
  readonly excessM: number;
}

/** Where a district's mean roofline rises above the one it should sit below, centre outwards. */
export const skylineInversions = (
  buildings: readonly SkylineBuilding[],
): readonly SkylineInversion[] => {
  const means = SKYLINE_TIERS.map(([name, roles]) => {
    const tier = buildings.filter((b) => roles.has(b.districtRole));
    return {
      name,
      count: tier.length,
      sum: tier.reduce((total, b) => total + b.heightM, 0),
    };
  });
  return means.slice(1).flatMap((lower, i) => {
    const upper = means[i]!;
    if (upper.count === 0 || lower.count === 0) return [];
    const [hi, lo] = [upper.sum / upper.count, lower.sum / lower.count];
    if (hi + SLACK_M >= lo) return [];
    return [
      {
        label: `${upper.name}(${hi.toFixed(1)}m)<${lower.name}(${lo.toFixed(1)}m)`,
        excessM: lo - hi,
      },
    ];
  });
};

const totalExcess = (buildings: readonly SkylineBuilding[]): number =>
  skylineInversions(buildings).reduce((sum, i) => sum + i.excessM, 0);

/** True when adding `next` leaves the skyline no more inverted than it already is. */
export const keepsSkyline = (
  standing: readonly SkylineBuilding[],
  next: SkylineBuilding,
): boolean => totalExcess([...standing, next]) <= totalExcess(standing) + 1e-9;
