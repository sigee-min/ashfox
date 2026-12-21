import type { TerrainDimensions, SettlementSite } from '../../../../library/sdk/language/world';
import {
  type WORLD_CAVE_LIGHTINGS,
  type WORLD_DISTRICTS,
  WORLD_SETTLEMENT_PALETTES,
  WORLD_VILLAGE_CENTERS,
} from '../../../../library/sdk/language/world';
import type { VillageDressingLevel as WorldVillageDressing } from '../../settings/contract';
import type { WorldRoadSurface } from '../../../../library/sdk/spec/roadSurfaces';
import type { CameraOverrides } from '../../../../../packages/library/sdk/spec/camera';
import { SourceInputError, type SourceInputDetail } from '../source/failure';
import type { RawDeclaredOutput } from '../directory/declarations';
import type { LookBlockSpec } from '../directory/lookDecl';
import type { RawDeclaredPreview } from '../directory/previewDecl';
import type { SourceSpan } from '../source/contract';
import type { WaterFoamStyle, WaterPresetId } from '../../../../../packages/library/sdk/spec/water';
import type { WorldBoulevardSpec } from './boulevard/contract';
import type { WorldZoneSpec } from './zone/contract';

export const WORLD_LANDFORMS = [
  'continent',
  'island',
  'archipelago',
  'basin',
  'alpine_valley',
  'canyon',
  'caldera',
  'ridged_spire',
] as const;
export type WorldLandform = (typeof WORLD_LANDFORMS)[number];

export const WORLD_TERRAIN_EDGES = ['landlocked', 'ocean'] as const;
export type WorldTerrainEdge = (typeof WORLD_TERRAIN_EDGES)[number];

export type WorldClimate = string;
export {
  WORLD_ROAD_SURFACES,
  type WorldRoadSurface,
} from '../../../../library/sdk/spec/roadSurfaces';

export const WORLD_ROUTE_KINDS = ['trade', 'patrol', 'ferry', 'trail', 'caravan'] as const;
export type WorldRouteKind = (typeof WORLD_ROUTE_KINDS)[number];

export type WorldBiomeId = string;

export type TreeSpeciesId = string;
export type NaturalPropFamily = string;

export type WorldScatterBiome = WorldBiomeId;

export const WORLD_SCATTER_AVOIDS = ['settlements', 'roads', 'routes', 'water', 'cliffs'] as const;
export type WorldScatterAvoid = (typeof WORLD_SCATTER_AVOIDS)[number];

export const WORLD_SCATTER_EXCLUDE_TAGS = [
  'corridor',
  'road',
  'paved',
  'deck',
  'bridge',
  'flora',
  'vegetation',
  'water',
  'wet',
  'shore',
  'coast',
  'cliff',
  'steep',
  'cave',
  'portal',
  'building',
  'plaza',
  'settlement',
  'village',
] as const;
export type WorldScatterExcludeTag = (typeof WORLD_SCATTER_EXCLUDE_TAGS)[number];

export type WorldCaveLighting = (typeof WORLD_CAVE_LIGHTINGS)[number];

export const WORLD_CHAMBER_PILLARS = ['natural', 'timber', 'masonry', 'concrete', 'none'] as const;
export type WorldChamberPillars = (typeof WORLD_CHAMBER_PILLARS)[number];

export const WORLD_LANDMARK_KINDS = [
  'spire_ruin',
  'citadel',
  'ancient_tree',
  'monolith',
  'lighthouse',
] as const;
export type WorldLandmarkKind = (typeof WORLD_LANDMARK_KINDS)[number];

export const WORLD_VILLAGE_PLANS = [
  'plaza_ring',
  'crossroads',
  'main_street',
  'hillside',
  'grid',
  'citadel',
] as const;
export type WorldVillagePlan = (typeof WORLD_VILLAGE_PLANS)[number];

export { WORLD_VILLAGE_CENTERS };
export type WorldVillageCenter = (typeof WORLD_VILLAGE_CENTERS)[number];

export { WORLD_VILLAGE_DRESSINGS } from '../../settings/contract';
export type { WorldVillageDressing };

export const WORLD_SETTLEMENT_TIERS = [
  'hamlet',
  'village',
  'town',
  'walled_city',
  'metropolis',
] as const;
export type WorldSettlementTier = (typeof WORLD_SETTLEMENT_TIERS)[number];

export type WorldDistrictRole = (typeof WORLD_DISTRICTS)[number]['role'];
export type WorldDistrictNames = Readonly<Partial<Record<WorldDistrictRole, string>>>;

export { WORLD_SETTLEMENT_PALETTES } from '../../../../library/sdk/language/world';
export type WorldSettlementPalette = (typeof WORLD_SETTLEMENT_PALETTES)[number];

export class WorldInputError extends SourceInputError {
  constructor(detail: SourceInputDetail) {
    super(detail);
    this.name = 'WorldInputError';
  }
}

export interface WorldErosionSpec {
  readonly hydraulic: number;
  readonly thermal: number;
}

export interface WorldHydrologySpec {
  readonly rivers: number;
  readonly lakes: number;
}

export interface WorldTerrainSpec extends TerrainDimensions {
  readonly streaming: boolean;
  readonly seed: number;
  readonly edge: WorldTerrainEdge;
  readonly erosion: WorldErosionSpec;
  readonly hydrology: WorldHydrologySpec;
}

export interface WorldRegionSpec {
  readonly name: string;
  readonly landform: WorldLandform;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly elevation: number;
  readonly climate?: WorldClimate;
  readonly blend: number;
  readonly coastalPlain: number;
  readonly coastWarp: number;
  readonly ruggedness: number;
}

export interface FloraQuery {
  readonly query?: import('../program/syntax/tagQuery').TagQuery;
  readonly asset: string;
  readonly density: number;
  readonly habitat: string;
}
export const growthPath = (kind: GrowthQuery['kind'], id: string) =>
  '../structures/' + (kind === 'trees' ? 'trees' : 'nature') + '/' + id + '.ashfox';
export interface GrowthQuery {
  readonly kind: 'trees' | 'natural';
  readonly query: import('../program/syntax/tagQuery').TagQuery;
  readonly span: SourceSpan;
}
/**
 * A world `import "<relative path>" as <alias>;`. `structure` imports feed settlement `buildings`,
 * streetwalls and stamp kits; `model` imports (including standard assets and files from `assets/models/`) provide the humanoid
 * archetypes residents need, matched by the imported model's unit id.
 */
export interface WorldEntryImport {
  readonly kind: 'structure' | 'model' | 'asset';
  readonly alias: string;
  readonly path: string;
  readonly span: SourceSpan;
}

export const WORLD_EDGE_BLENDS = ['linear', 'smoothstep', 'quintic'] as const;
export type WorldEdgeBlend = (typeof WORLD_EDGE_BLENDS)[number];

export const WORLD_GRADE_MODES = ['cut', 'fill', 'retaining', 'stairs', 'bridge'] as const;
export type WorldGradeMode = (typeof WORLD_GRADE_MODES)[number];

export const WORLD_FOUNDATION_RULES = ['plinth', 'terrace', 'slope'] as const;
export type WorldFoundationRule = (typeof WORLD_FOUNDATION_RULES)[number];

export const WORLD_SUBDIVISION_MODES = ['obb', 'grid', 'voronoi'] as const;
export type WorldSubdivisionMode = (typeof WORLD_SUBDIVISION_MODES)[number];

export interface WorldPendingConstraint {
  readonly owner: string;
  readonly field: string;
  readonly track: 'S1' | 'S3' | 'S4';
  readonly span: SourceSpan;
}

export interface WorldFlattenSpec {
  readonly elevation?: number;
  readonly noiseDamp: number;
  readonly smoothRadius: number;
  readonly falloffRadius: number;
  readonly retainingThreshold: number;
  readonly edgeBlend: WorldEdgeBlend;
  readonly span?: SourceSpan;
}

export interface WorldCorridorControls {
  readonly contourBias?: number;
  readonly gradeMode?: WorldGradeMode;
  readonly edgeBlend?: WorldEdgeBlend;
  readonly clearanceMask?: readonly string[];
  readonly noiseDamp?: number;
  readonly smoothRadius?: number;
  readonly falloffRadius?: number;
  readonly retainingThreshold?: number;
}

export interface WorldPlacementControls {
  readonly foundationRule?: WorldFoundationRule;
  readonly entryAnchor?: readonly [number, number, number];
  readonly clearance?: number;
}

export interface WorldSettlementRecipeSpec {
  readonly subdivision?: WorldSubdivisionMode;
  readonly axisWeights?: readonly [number, number];
  readonly spacing?: number;
  readonly setbacks?: readonly [number, number, number];
  readonly parcelArea?: readonly [number, number];
  readonly frontageBounds?: readonly [number, number];
  readonly uses?: readonly string[];
  readonly contourBias?: number;
}

/**
 * Stacked high-rise modules of a `tower <id> { ... }` building: the entry's `structure` is the
 * podium; `floors` repeats of `shaft` rise on it and `crown` caps the stack. Module names are
 * structure import aliases, optionally `<alias>.<design>` for an `export design` variant.
 */
export interface WorldTowerStackSpec {
  readonly shaft: string;
  readonly floors: number;
  readonly crown: string;
  /**
   * Shaft offset in blocks from the podium's local min-x edge. Required when the podium is wider
   * than the shaft along its width axis; omitted (0) when both share one footprint.
   */
  readonly anchor?: number;
  readonly span: SourceSpan;
}

export interface WorldVillageBuildingSpec extends WorldPlacementControls {
  readonly selection?: {
    readonly query: import('../program/syntax/tagQuery').TagQuery;
    readonly alternatives: readonly string[];
  };
  readonly structure: string;
  readonly alias: string;
  readonly tower?: WorldTowerStackSpec;
  readonly at?: readonly [number, number];
  readonly offset?: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly span: SourceSpan;
}

export interface WorldVillageSpec {
  readonly plan: WorldVillagePlan;
  readonly center: WorldVillageCenter;
  readonly dressing?: WorldVillageDressing;
  readonly tier?: WorldSettlementTier;
  readonly fortified?: boolean;
  readonly palette?: WorldSettlementPalette;
  readonly districts?: WorldDistrictNames;
  readonly infill?: boolean;
  readonly vistaTarget?: WorldWaypointRef;
}

export interface WorldSettlementSpec extends SettlementSite {
  readonly themeRef?: string;
  readonly theme?: import('../program/syntax/schemas').SettlementTheme;
  readonly flatten: WorldFlattenSpec;
  readonly recipe?: WorldSettlementRecipeSpec;
  readonly buildings: readonly WorldVillageBuildingSpec[];
  readonly village?: WorldVillageSpec;
  readonly span: SourceSpan;
}

export type WorldWaypointRef =
  | { readonly kind: 'anchor'; readonly name: string }
  | { readonly kind: 'point'; readonly at: readonly [number, number] };

export interface WorldRoadProfileRef {
  readonly ref: string;
  readonly span: SourceSpan;
}

export interface WorldRoadSpec extends WorldCorridorControls {
  readonly name: string;
  readonly from: WorldWaypointRef;
  readonly through: readonly WorldWaypointRef[];
  readonly to: WorldWaypointRef;
  readonly width: number;
  readonly widthSpan?: SourceSpan;
  readonly maxSlope: number;
  readonly surface: WorldRoadSurface | WorldRoadProfileRef;
  readonly span: SourceSpan;
}

export interface WorldRouteSpec extends WorldRoadSpec {
  readonly kind: WorldRouteKind;
  readonly surface: WorldRoadSurface;
}

export interface WorldScatterClusterSpec {
  readonly radius: number;
  readonly count: number;
  readonly spacing: number;
}

export interface WorldScatterSpec {
  readonly query?: import('../program/syntax/tagQuery').TagQuery;
  readonly along?: 'road';
  readonly name: string;
  readonly asset: string;
  readonly biomes: readonly WorldScatterBiome[];
  readonly climates: readonly WorldClimate[];
  readonly density: number;
  readonly minSpacing: number;
  readonly avoid: readonly WorldScatterAvoid[];
  readonly hasExplicitAvoid: boolean;
  readonly scaleRange: readonly [number, number];
  readonly seedOffset: number;
  readonly cluster?: WorldScatterClusterSpec;
  readonly corridorBand?: readonly [number, number];
  readonly coastBand?: readonly [number, number];
  readonly slopeRange?: readonly [number, number];
  readonly elevationRange?: readonly [number, number];
  readonly alongEdge?: readonly [number, number];
  readonly inset?: number;
  readonly poissonSpacing?: number;
  readonly excludeMask?: readonly WorldScatterExcludeTag[];
  readonly span: SourceSpan;
}

interface WorldCaveCoordSpec {
  readonly pos: readonly [number, number, number];
  readonly hasY: boolean;
}

export interface WorldCaveChamberSpec {
  readonly span: SourceSpan;
  readonly id: string;
  readonly at: readonly [number, number, number];
  readonly hasExplicitY: boolean;
  readonly size: readonly [number, number, number];
  readonly skylight: number;
  readonly pillars: WorldChamberPillars;
}

export interface WorldCaveBranchSpec {
  readonly id: string;
  readonly span: SourceSpan;
  readonly from: readonly [number, number, number];
  readonly fromHasY: boolean;
  readonly exit?: readonly [number, number, number];
  readonly exitHasY: boolean;
  readonly path: readonly WorldCaveCoordSpec[];
  readonly radius?: number;
  readonly height?: number;
}

export interface WorldCaveSpec {
  readonly name: string;
  readonly file: string;
  readonly span: SourceSpan;
  readonly profile?: string;
  readonly entrance: readonly [number, number, number];
  readonly hasExplicitY: boolean;
  readonly exit?: readonly [number, number, number];
  readonly exitHasY: boolean;
  readonly path: readonly WorldCaveCoordSpec[];
  readonly radius: number;
  readonly height?: number;
  readonly connectRoads: boolean;
  readonly waterLevel?: number;
  readonly lighting?: WorldCaveLighting;
  readonly chambers: readonly WorldCaveChamberSpec[];
  readonly branches: readonly WorldCaveBranchSpec[];
}

export interface WorldBridgeSpec {
  readonly name: string;
  readonly onRoad: string;
  readonly at: readonly [number, number];
  readonly span: number;
  readonly width?: number;
  readonly style?: string;
}

export interface WorldPoiSpec extends WorldPlacementControls {
  readonly name: string;
  readonly asset: string;
  readonly at: readonly [number, number, number];
  readonly hasExplicitY: boolean;
  readonly facingDeg: number;
  readonly scale: number;
  readonly span: SourceSpan;
}

export interface WorldLandmarkSpec {
  readonly name: string;
  readonly kind: WorldLandmarkKind;
  readonly at: readonly [number, number, number];
  readonly hasExplicitY: boolean;
  readonly elevation: number;
  readonly visibilityFrom: readonly {
    readonly pos: readonly [number, number, number];
    readonly hasY: boolean;
  }[];
}

export interface WorldWaterOverrideSpec {
  readonly preset?: WaterPresetId;
  readonly clarity?: number;
  readonly refractionStrength?: number;
  readonly causticStrength?: number;
  readonly foamStyle?: WaterFoamStyle;
  readonly foamStrength?: number;
  readonly foamBandWidthM?: number;
  readonly foamPersistenceS?: number;
  readonly waveScale?: number;
  readonly choppiness?: number;
  readonly flowSpeedScale?: number;
  readonly ggxRoughness?: number;
  readonly minSurfaceAlpha?: number;
  readonly span: SourceSpan;
}

export interface WorldWaterBodyOverrideSpec extends WorldWaterOverrideSpec {
  readonly bodyId: string;
}

export interface WorldSourceUnit {
  readonly kind: 'world';
  readonly id: string;
  readonly outputs: readonly RawDeclaredOutput[];
  readonly previews: readonly RawDeclaredPreview[];
  readonly floraQueries?: readonly FloraQuery[];
  readonly growthQueries?: readonly GrowthQuery[];
  readonly entryImports: readonly WorldEntryImport[];
  readonly ambienceRules?: string;
  readonly presetImports?: readonly WorldEntryImport[];
  readonly terrain: WorldTerrainSpec;
  readonly look: LookBlockSpec;
  readonly camera?: CameraOverrides;
  readonly water?: WorldWaterOverrideSpec;
  readonly waterBodies?: readonly WorldWaterBodyOverrideSpec[];
  readonly regions: readonly WorldRegionSpec[];
  readonly settlements: readonly WorldSettlementSpec[];
  readonly roads: readonly WorldRoadSpec[];
  readonly routes: readonly WorldRouteSpec[];
  readonly boulevards: readonly WorldBoulevardSpec[];
  readonly scatters: readonly WorldScatterSpec[];
  readonly caves: readonly WorldCaveSpec[];
  readonly bridges: readonly WorldBridgeSpec[];
  readonly pois: readonly WorldPoiSpec[];
  readonly landmarks: readonly WorldLandmarkSpec[];
  readonly zones: readonly WorldZoneSpec[];
  readonly pendingConstraints?: readonly WorldPendingConstraint[];
}
