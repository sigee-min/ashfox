import type { CameraOverrides } from '../../../../../library/sdk/spec/camera';
import { SourceInputError, type SourceInputDetail } from '../source/failure';
import type { RawDeclaredOutput } from '../directory/declarations';
import type { RawDeclaredPreview } from '../directory/previewDecl';
import type { SourceSpan } from '../source/contract';
import type { LookPresetId } from '../../../../../library/sdk/spec/look';
import type { WaterFoamStyle, WaterPresetId } from '../../../../../library/sdk/spec/water';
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

export const WORLD_CLIMATES = ['tundra', 'temperate', 'arid', 'tropical', 'volcanic'] as const;
export type WorldClimate = (typeof WORLD_CLIMATES)[number];

export const WORLD_ROAD_SURFACES = [
  'cobble',
  'dirt',
  'stone',
  'gravel',
  'sand',
  'asphalt',
  'concrete',
] as const;
export type WorldRoadSurface = (typeof WORLD_ROAD_SURFACES)[number];

export const WORLD_ROUTE_KINDS = ['trade', 'patrol', 'ferry', 'trail', 'caravan'] as const;
export type WorldRouteKind = (typeof WORLD_ROUTE_KINDS)[number];

/** Closed terrain biome ids; scatter `biome` names one of these (or `any`) exactly. */
export const WORLD_BIOME_IDS = [
  'ocean_floor',
  'beach_sand',
  'temperate_grass',
  'temperate_forest',
  'alpine_rock',
  'snow_peak',
  'tundra',
  'desert_sand',
  'savanna',
  'tropical_rainforest',
  'volcanic_basalt',
  'riverbed',
] as const;
export type WorldBiomeId = (typeof WORLD_BIOME_IDS)[number];

/**
 * Closed catalog tree species family ids (`TreeSpeciesMeta` rows in `compiler/world/treeCatalog`).
 * A world structure import aliased with one of these imports that species for tree stamping.
 */
export const TREE_SPECIES_IDS = [
  'english_oak',
  'norway_spruce',
  'scots_pine',
  'silver_birch',
  'weeping_willow',
  'alpine_snag',
  'orchard_tree',
  'blossom_maple',
  'savanna_cypress',
  'urban_street_tree',
] as const;
export type TreeSpeciesId = (typeof TREE_SPECIES_IDS)[number];

/**
 * Closed natural block-prop family ids (`NaturalPropMeta` rows in `compiler/world/naturalCatalog`).
 * A world structure import aliased with one of these imports that `role = prop` family.
 */
export const NATURAL_PROP_FAMILIES = ['natural_boulder', 'deadfall', 'shrub_hedge'] as const;
export type NaturalPropFamily = (typeof NATURAL_PROP_FAMILIES)[number];

/** Fortification structures world forts stamp (bastion towers and road gatehouses). */
export const WORLD_FORT_KITS = ['fort_bastion_tower', 'fort_gatehouse'] as const;

/** Modular bridge kit structure alias of a bridge style (`bridge_<style>`). */
export const bridgeKitAlias = (style: WorldBridgeStyle): `bridge_${WorldBridgeStyle}` =>
  `bridge_${style}`;

/**
 * Import aliases world stamping consumes directly (tree species, natural families, fort and
 * bridge kits); every other structure import must be consumed by a building or streetwall.
 */
export const isWorldStampKitAlias = (alias: string): boolean =>
  (TREE_SPECIES_IDS as readonly string[]).includes(alias) ||
  (NATURAL_PROP_FAMILIES as readonly string[]).includes(alias) ||
  (WORLD_FORT_KITS as readonly string[]).includes(alias) ||
  WORLD_BRIDGE_STYLES.some((style) => bridgeKitAlias(style) === alias);
export const WORLD_SCATTER_BIOMES = ['any', ...WORLD_BIOME_IDS] as const;
export type WorldScatterBiome = (typeof WORLD_SCATTER_BIOMES)[number];

export const WORLD_SCATTER_AVOIDS = ['settlements', 'roads', 'routes', 'water', 'cliffs'] as const;
export type WorldScatterAvoid = (typeof WORLD_SCATTER_AVOIDS)[number];

export const WORLD_CAVE_PROFILES = [
  'karst_cavern',
  'timbered_mine',
  'masonry_vault',
  'bored_tunnel',
] as const;
export type WorldCaveProfile = (typeof WORLD_CAVE_PROFILES)[number];

export const WORLD_CAVE_LIGHTINGS = ['torch', 'lantern', 'crystal', 'strip', 'none'] as const;
export type WorldCaveLighting = (typeof WORLD_CAVE_LIGHTINGS)[number];

export const WORLD_CHAMBER_PILLARS = ['natural', 'timber', 'masonry', 'concrete', 'none'] as const;
export type WorldChamberPillars = (typeof WORLD_CHAMBER_PILLARS)[number];

export const WORLD_BRIDGE_STYLES = ['arch', 'timber', 'girder', 'ford'] as const;
export type WorldBridgeStyle = (typeof WORLD_BRIDGE_STYLES)[number];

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

export const WORLD_VILLAGE_CENTERS = [
  'well',
  'fountain',
  'hearth',
  'market_square',
  'none',
] as const;
export type WorldVillageCenter = (typeof WORLD_VILLAGE_CENTERS)[number];

export const WORLD_VILLAGE_DRESSINGS = ['low', 'medium', 'high'] as const;
export type WorldVillageDressing = (typeof WORLD_VILLAGE_DRESSINGS)[number];

export const WORLD_SETTLEMENT_TIERS = [
  'hamlet',
  'village',
  'town',
  'walled_city',
  'metropolis',
] as const;
export type WorldSettlementTier = (typeof WORLD_SETTLEMENT_TIERS)[number];

export const WORLD_DISTRICT_ROLES = [
  'citadel_acropolis',
  'civic_plaza',
  'market_ward',
  'artisan_residential',
  'harbor_quay',
  'rural_homestead',
  'outskirts_farmland',
] as const;
export type WorldDistrictRole = (typeof WORLD_DISTRICT_ROLES)[number];

export const WORLD_SETTLEMENT_PALETTES = [
  'timber_stone',
  'masonry_slate',
  'stucco_tile',
  'concrete_glass',
  'modular_alloy',
] as const;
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

export interface WorldTerrainSpec {
  readonly size: number;
  readonly chunkSize: number;
  readonly streaming: boolean;
  readonly seaLevel: number;
  readonly oceanFloor: number;
  readonly seed: number;
  readonly chunkQuads: number;
  readonly edge: WorldTerrainEdge;
  readonly erosion: WorldErosionSpec;
  readonly hydrology: WorldHydrologySpec;
}

export interface WorldCloudsSpec {
  readonly altitude: number;
  readonly coverage: number;
}

export interface WorldValleyMistSpec {
  readonly altitude: number;
  readonly density: number;
}

/** `look { preset = ... }` target: a std `presets` design id or an imported user design. */
export type WorldLookPresetRef =
  | { readonly kind: 'std'; readonly id: LookPresetId }
  | {
      readonly kind: 'design';
      readonly alias: string;
      readonly design: string;
      /** Import specifier of the module that exports `design`. */
      readonly path: string;
    };

/** Authored `look` block: one preset plus the world's overrides (absent = preset value). */
export interface WorldLookSpec {
  readonly preset: WorldLookPresetRef;
  /** `preset` value span (world header when `look` is omitted), for resolution diagnostics. */
  readonly span: SourceSpan;
  readonly sunElevationDeg?: number;
  readonly sunAzimuthDeg?: number;
  readonly fogColor?: string;
  readonly fogDensity?: number;
  readonly clouds?: WorldCloudsSpec;
  readonly valleyMist?: WorldValleyMistSpec;
}

export interface WorldRegionSpec {
  readonly name: string;
  readonly landform: WorldLandform;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly elevation: number;
  readonly climate: WorldClimate;
  readonly blend: number;
  readonly coastalPlain: number;
  readonly coastWarp: number;
  readonly ruggedness: number;
}

/**
 * A world `import "<relative path>" as <alias>;`. `structure` imports feed settlement `buildings`,
 * streetwalls and stamp kits; `model` imports (only from `assets/models/`) provide the humanoid
 * archetypes residents need, matched by the imported model's unit id.
 */
export interface WorldEntryImport {
  readonly kind: 'structure' | 'model';
  readonly alias: string;
  readonly path: string;
  readonly span: SourceSpan;
}

interface WorldFlattenSpec {
  readonly blend: number;
  readonly elevation?: number;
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

export interface WorldVillageBuildingSpec {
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
  readonly districts?: readonly WorldDistrictRole[];
  readonly infill?: boolean;
  readonly vistaTarget?: WorldWaypointRef;
}

export interface WorldSettlementSpec {
  readonly name: string;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
  readonly flatten: WorldFlattenSpec;
  readonly buildings: readonly WorldVillageBuildingSpec[];
  readonly village?: WorldVillageSpec;
  readonly span: SourceSpan;
}

export type WorldWaypointRef =
  | { readonly kind: 'anchor'; readonly name: string }
  | { readonly kind: 'point'; readonly at: readonly [number, number] };

export interface WorldRoadSpec {
  readonly name: string;
  readonly from: WorldWaypointRef;
  readonly through: readonly WorldWaypointRef[];
  readonly to: WorldWaypointRef;
  readonly width: number;
  readonly maxSlope: number;
  readonly surface: WorldRoadSurface;
  readonly span: SourceSpan;
}

export interface WorldRouteSpec {
  readonly name: string;
  readonly kind: WorldRouteKind;
  readonly from: WorldWaypointRef;
  readonly through: readonly WorldWaypointRef[];
  readonly to: WorldWaypointRef;
  readonly width: number;
  readonly maxSlope: number;
  readonly surface: WorldRoadSurface;
  readonly span: SourceSpan;
}

export interface WorldScatterClusterSpec {
  readonly radius: number;
  readonly count: number;
  readonly spacing: number;
}

export interface WorldScatterSpec {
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
  readonly span: SourceSpan;
}

interface WorldCaveCoordSpec {
  readonly pos: readonly [number, number, number];
  readonly hasY: boolean;
}

export interface WorldCaveChamberSpec {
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
  readonly profile: WorldCaveProfile;
  readonly entrance: readonly [number, number, number];
  readonly hasExplicitY: boolean;
  readonly exit?: readonly [number, number, number];
  readonly exitHasY: boolean;
  readonly path: readonly WorldCaveCoordSpec[];
  readonly radius: number;
  readonly height?: number;
  readonly connectRoads: boolean;
  readonly waterLevel?: number;
  readonly lighting: WorldCaveLighting;
  readonly chambers: readonly WorldCaveChamberSpec[];
  readonly branches: readonly WorldCaveBranchSpec[];
}

export interface WorldBridgeSpec {
  readonly name: string;
  readonly onRoad: string;
  readonly at: readonly [number, number];
  readonly span: number;
  readonly width?: number;
  readonly style: WorldBridgeStyle;
}

export interface WorldPoiSpec {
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
  readonly visibilityFrom: readonly (readonly [number, number, number])[];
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
  readonly entryImports: readonly WorldEntryImport[];
  readonly terrain: WorldTerrainSpec;
  readonly look: WorldLookSpec;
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
}
