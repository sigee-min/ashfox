import type { WorldDistrictRole } from '../../../project/world/contract';
import type { StructureRole } from '../../../project/structure/contract';
import type { CivilRegime } from '../contract';

/** Yard dressing set a role asks for; `none` leaves the ground around it clear. */
export type YardKit = 'cottage' | 'shopfront' | 'forge' | 'inn' | 'farm' | 'civic' | 'none';

interface BuildingRoleProfile {
  /** Districts in order of preference. */
  readonly districts: readonly WorldDistrictRole[];
  /** May be repeated on vacant lots; every other role stands only where authored. */
  readonly infill: boolean;
  /** Seeks a site looking onto the plaza, lower first. */
  readonly plazaRank?: number;
  /** Shares side walls with another party-wall building facing the same way. */
  readonly partyWall: boolean;
  /** Open ground kept on each side, behind, and in front of the building. */
  readonly sideYardM: number;
  readonly backYardM: number;
  readonly setbackM: number;
  readonly yard: YardKit;
}

const CIVIC_YARD = {
  infill: false,
  partyWall: false,
  sideYardM: 2,
  backYardM: 2,
  setbackM: 1,
} as const;
const DEFENCE = {
  infill: false,
  partyWall: false,
  sideYardM: 1,
  backYardM: 1,
  setbackM: 1,
  yard: 'none',
} as const;

/** The one table settlements read for zoning, uniqueness, lot size and yard dressing. */
const BUILDING_ROLE_PROFILES: Readonly<Record<StructureRole, BuildingRoleProfile>> = {
  dwelling: {
    districts: ['artisan_residential', 'rural_homestead', 'market_ward', 'harbor_quay'],
    infill: true,
    partyWall: false,
    sideYardM: 1,
    backYardM: 4,
    setbackM: 1,
    yard: 'cottage',
  },
  row_house: {
    districts: ['market_ward', 'artisan_residential', 'civic_plaza', 'harbor_quay'],
    infill: true,
    partyWall: true,
    sideYardM: 0,
    backYardM: 3,
    setbackM: 0,
    yard: 'cottage',
  },
  farmhouse: {
    districts: ['rural_homestead', 'outskirts_farmland', 'artisan_residential'],
    infill: true,
    partyWall: false,
    sideYardM: 2,
    backYardM: 6,
    setbackM: 2,
    yard: 'farm',
  },
  shop: {
    districts: ['market_ward', 'civic_plaza', 'harbor_quay', 'artisan_residential'],
    infill: true,
    partyWall: true,
    sideYardM: 0,
    backYardM: 3,
    setbackM: 0,
    yard: 'shopfront',
  },
  inn: {
    ...CIVIC_YARD,
    districts: ['civic_plaza', 'market_ward'],
    plazaRank: 0,
    yard: 'inn',
  },
  chapel: {
    ...CIVIC_YARD,
    districts: ['civic_plaza', 'citadel_acropolis'],
    plazaRank: 1,
    yard: 'civic',
  },
  hall: {
    ...CIVIC_YARD,
    districts: ['civic_plaza', 'citadel_acropolis', 'market_ward'],
    plazaRank: 2,
    yard: 'civic',
  },
  keep: {
    ...CIVIC_YARD,
    districts: ['citadel_acropolis', 'civic_plaza'],
    plazaRank: 3,
    yard: 'civic',
  },
  forge: {
    ...CIVIC_YARD,
    districts: ['market_ward', 'artisan_residential', 'civic_plaza'],
    yard: 'forge',
  },
  barn: {
    ...CIVIC_YARD,
    districts: ['rural_homestead', 'outskirts_farmland', 'artisan_residential'],
    yard: 'farm',
  },
  mill: {
    ...CIVIC_YARD,
    districts: ['rural_homestead', 'outskirts_farmland', 'harbor_quay'],
    yard: 'farm',
  },
  watchtower: {
    ...DEFENCE,
    districts: ['outskirts_farmland', 'rural_homestead'],
  },
  gate: { ...DEFENCE, districts: ['outskirts_farmland', 'rural_homestead'] },
  camp: { ...DEFENCE, districts: ['outskirts_farmland', 'rural_homestead'] },
  /** Natural block prop (boulder, log, shrub): stamped by world scatter, never zoned. */
  prop: { ...DEFENCE, districts: [] },
  /** Authored landmark tree: stands only where placed, never zoned as a building lot. */
  tree: {
    districts: ['outskirts_farmland', 'rural_homestead', 'civic_plaza'],
    infill: false,
    partyWall: false,
    sideYardM: 1,
    backYardM: 1,
    setbackM: 0,
    yard: 'none',
  },
};

const UNDECLARED: BuildingRoleProfile = {
  ...CIVIC_YARD,
  sideYardM: 1,
  districts: ['artisan_residential', 'rural_homestead', 'market_ward'],
  yard: 'cottage',
};

/** Modern urban overrides for stepped skyline composition and tight party-wall blocks. */
const MODERN_URBAN_ROLE_OVERRIDES: Readonly<Partial<Record<StructureRole, BuildingRoleProfile>>> = {
  hall: {
    districts: ['citadel_acropolis', 'civic_plaza', 'market_ward'],
    infill: false,
    plazaRank: 0,
    partyWall: false,
    sideYardM: 1,
    backYardM: 1,
    setbackM: 0,
    yard: 'civic',
  },
  keep: {
    districts: ['citadel_acropolis', 'civic_plaza', 'market_ward'],
    infill: false,
    plazaRank: 1,
    partyWall: false,
    sideYardM: 1,
    backYardM: 1,
    setbackM: 0,
    yard: 'civic',
  },
  row_house: {
    districts: ['artisan_residential', 'market_ward', 'citadel_acropolis', 'civic_plaza'],
    infill: true,
    partyWall: true,
    sideYardM: 0,
    backYardM: 2,
    setbackM: 0,
    yard: 'none',
  },
  shop: {
    districts: ['market_ward', 'civic_plaza', 'artisan_residential'],
    infill: true,
    partyWall: true,
    sideYardM: 0,
    backYardM: 2,
    setbackM: 0,
    yard: 'shopfront',
  },
  inn: {
    districts: ['market_ward', 'civic_plaza', 'artisan_residential'],
    infill: false,
    plazaRank: 2,
    partyWall: true,
    sideYardM: 0,
    backYardM: 2,
    setbackM: 0,
    yard: 'shopfront',
  },
};

export const buildingRoleProfile = (
  role: StructureRole | undefined,
  regime?: CivilRegime,
): BuildingRoleProfile => {
  if (!role) return UNDECLARED;
  if (regime === 'modern_urban') {
    return MODERN_URBAN_ROLE_OVERRIDES[role] ?? BUILDING_ROLE_PROFILES[role];
  }
  return BUILDING_ROLE_PROFILES[role];
};

/** Zoning penalty of a role in a district: its place in the preference list, or past the end. */
export const districtPenalty = (
  role: StructureRole | undefined,
  district: WorldDistrictRole,
  regime?: CivilRegime,
): number => {
  const { districts } = buildingRoleProfile(role, regime);
  const idx = districts.indexOf(district);
  return idx >= 0 ? idx : districts.length + 1;
};

export const MAX_WALL_GAP = Math.max(
  1,
  ...[
    UNDECLARED,
    ...Object.values(BUILDING_ROLE_PROFILES),
    ...Object.values(MODERN_URBAN_ROLE_OVERRIDES),
  ].map((profile) => profile.sideYardM),
);

/** Open metres two neighbours keep between their walls; party-wall pairs stand wall to wall. */
export const requiredWallGap = (
  a: { readonly role?: StructureRole; readonly facingDeg: number },
  b: { readonly role?: StructureRole; readonly facingDeg: number },
  regime?: CivilRegime,
): number => {
  const [pa, pb] = [buildingRoleProfile(a.role, regime), buildingRoleProfile(b.role, regime)];
  if (pa.partyWall && pb.partyWall && a.facingDeg === b.facingDeg) return 0;
  return Math.max(1, pa.sideYardM, pb.sideYardM);
};
