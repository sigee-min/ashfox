import { fnv1a32 } from '@ashfox/internal-contracts';
import type { Vec2, Vec3 } from '../../../model/identity';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorldLandform,
  WorldSourceUnit,
  WorldWaypointRef,
} from '../../../project/world/contract';
import { pcgNormZero, pcgSha256Hex } from '../../../../../library/sdk/spec/pcgTile';
import { type ArchetypeRule } from './foundations';
import { type SpeciesRule } from './ecology';
import {
  type PcgFieldTileCoord,
  type PcgGraph,
  type PcgTileConfig,
  createBufferLayout,
  createPcgDag,
} from './graph';
import {
  type PcgFeatureSpec,
  type PcgLandformKind,
  type PcgMacroSpec,
  type PcgMacroSummary,
  buildMacroSummary,
  sampleMacroSummaryBilinear,
} from './macro';
import { type ParcelField, type ParcelIntent, solveParcelField } from './parcels';
import {
  type BridgeSpan,
  type CompiledCorridor,
  type RouteField,
  type RouteIntent,
  type TerrainField,
  type TerrainSample,
  PcgConstraintError,
  ownerCell,
  solveRouteField,
} from './routes';

const UTF8_ENCODER = new TextEncoder();
const DEFAULT_MAX_COARSE_CELLS = 64;
const DEFAULT_SUPPORT_RADIUS = 1;
const MIN_TILE_CELLS = 4;

export interface PcgCaveRegion {
  readonly id: string;
  readonly ownerCell: readonly [number, number];
  readonly entrance: Vec3;
  readonly exit: Vec3 | null;
  readonly radius: number;
  readonly height: number;
  readonly waterLevel: number;
  readonly lighting: string;
  readonly chambers: number;
  readonly branches: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface PcgRegionSpec {
  readonly worldId: string;
  readonly macroSpec: PcgMacroSpec;
  readonly tileConfig: PcgTileConfig;
  readonly routes: readonly RouteIntent[];
  readonly parcels: readonly ParcelIntent[];
  readonly caves: readonly PcgCaveRegion[];
  readonly species: readonly SpeciesRule[];
  readonly archetypes: readonly ArchetypeRule[];
}

export interface PcgRegionPlanOptions {
  readonly tileCells?: number;
  readonly cellSize?: number;
  readonly maxCoarseCells?: number;
  readonly supportRadius?: number;
  readonly species?: readonly SpeciesRule[];
  readonly archetypes?: readonly ArchetypeRule[];
}

export interface PcgTileBucket {
  readonly routeIds: readonly string[];
  readonly parcelIds: readonly string[];
  readonly bridgeIds: readonly string[];
  readonly caveIds: readonly string[];
}

export interface PcgSpatialPartition {
  readonly tileSize: number;
  readonly buckets: ReadonlyMap<string, PcgTileBucket>;
  readonly macroFeatureBuckets: ReadonlyMap<string, readonly number[]>;
  readonly macroRouteIds: readonly string[];
  readonly macroParcelIds: readonly string[];
}

export interface PcgInputDigests {
  readonly config: string;
  readonly macroSummary: string;
  readonly features: readonly string[];
  readonly routes: ReadonlyMap<string, string>;
  readonly parcels: ReadonlyMap<string, string>;
  readonly caves: ReadonlyMap<string, string>;
  readonly species: string;
  readonly archetypes: string;
}

export interface PcgRegionPlan {
  readonly worldId: string;
  readonly graph: PcgGraph;
  readonly supportRadius: 1;
  readonly tileSize: number;
  readonly tileConfig: PcgTileConfig;
  readonly macroSpec: PcgMacroSpec;
  readonly macroSummary: PcgMacroSummary;
  readonly routeIntents: readonly RouteIntent[];
  readonly parcelIntents: readonly ParcelIntent[];
  readonly routesById: ReadonlyMap<string, CompiledCorridor>;
  readonly parcelsById: ReadonlyMap<string, ParcelField['parcels'][number]>;
  readonly bridgesById: ReadonlyMap<string, BridgeSpan>;
  readonly cavesById: ReadonlyMap<string, PcgCaveRegion>;
  readonly routeField: RouteField;
  readonly parcelField: ParcelField;
  readonly caves: readonly PcgCaveRegion[];
  readonly species: readonly SpeciesRule[];
  readonly archetypes: readonly ArchetypeRule[];
  readonly spatialPartition: PcgSpatialPartition;
  readonly inputDigests: PcgInputDigests;
  readonly digest: string;
}

export const tileKey = (tx: number, tz: number): string => `${pcgNormZero(tx)},${pcgNormZero(tz)}`;

/** Strictly enforces the one-ring regional support budget. */
export const assertSupportedRadius = (radius: number, subject = 'region'): 1 => {
  if (!Number.isInteger(radius) || radius !== DEFAULT_SUPPORT_RADIUS) {
    throw new PcgConstraintError(
      'unsupported_support_radius',
      subject,
      { file: subject, line: 1, column: 1 },
      `support radius ${radius} is unsupported; regional evaluator requires exactly 1 ring`,
    );
  }
  return 1;
};

export const digestCanonical = (value: unknown): string =>
  pcgSha256Hex(UTF8_ENCODER.encode(JSON.stringify(value)));

const EMPTY_SUPPORT_DIGEST = digestCanonical([]);

/** Computes the archetypes provenance digest scoped to tiles with one-ring parcel dependencies. */
export const archetypeSupportDigest = (plan: PcgRegionPlan, parcelCount: number): string =>
  parcelCount > 0 ? plan.inputDigests.archetypes : EMPTY_SUPPORT_DIGEST;

/** Computes the ordered local macro-feature input digest overlapping a tile's padded bounds. */
export const macroFeatureSupportDigest = (
  plan: PcgRegionPlan,
  coord: PcgFieldTileCoord,
): string => {
  const indices = plan.spatialPartition.macroFeatureBuckets.get(tileKey(coord.tx, coord.tz));
  if (!indices || indices.length === 0) return EMPTY_SUPPORT_DIGEST;
  return digestCanonical(indices.map((i) => plan.inputDigests.features[i] ?? ''));
};

export const digestText = (text: string): string => pcgSha256Hex(UTF8_ENCODER.encode(text));

const hashMacroSpecLite = (spec: PcgMacroSpec): string =>
  digestCanonical({
    seed: spec.seed,
    cellSize: spec.cellSize,
    seaLevel: spec.seaLevel,
    baseElevation: spec.baseElevation,
    noiseAmp: spec.noiseAmp,
    extent: [spec.extentMinX, spec.extentMinZ, spec.extentMaxX, spec.extentMaxZ],
    coarseStep: spec.coarseStep,
  });

const LANDFORM_MAP: Readonly<Record<WorldLandform, PcgLandformKind>> = {
  continent: 'delta',
  island: 'delta',
  archipelago: 'delta',
  basin: 'basin',
  alpine_valley: 'tributary',
  canyon: 'ravine',
  caldera: 'basin',
  ridged_spire: 'stratified_cliff',
};

const DEFAULT_ARCHETYPES: readonly ArchetypeRule[] = [
  {
    archetypeId: 'generic_building',
    roles: ['building', 'landmark', 'poi'],
    footprintRange: [0.5, 64, 0.5, 64],
    maxSlope: 1.8,
    allowedSkirts: ['none', 'plinth', 'retaining', 'pilings', 'keel'],
    priority: 1,
  },
];

const resolveTileConfig = (
  source: WorldSourceUnit,
  options: PcgRegionPlanOptions,
): PcgTileConfig => {
  const cellSize = options.cellSize ?? Math.max(1, source.terrain.chunkSize / 8);
  const tileCells =
    options.tileCells ?? Math.max(MIN_TILE_CELLS, Math.round(source.terrain.chunkSize / cellSize));
  const halo = assertSupportedRadius(options.supportRadius ?? DEFAULT_SUPPORT_RADIUS, source.id);
  return {
    seed: source.terrain.seed,
    cellSize,
    tileCells,
    halo,
    seaLevel: source.terrain.seaLevel,
  };
};

const computeCoarseStep = (extent: number, cellSize: number, maxCoarseCells: number): number => {
  const minStep = Math.max(cellSize, 8);
  return Math.max(minStep, Math.ceil(extent / Math.max(8, maxCoarseCells)));
};

const buildAnchorMap = (
  source: WorldSourceUnit,
): Map<string, { readonly at: Vec2; readonly radius: number }> => {
  const anchors = new Map<string, { readonly at: Vec2; readonly radius: number }>();
  for (const s of source.settlements)
    anchors.set(s.name, { at: [s.at[0], s.at[1]], radius: s.radius });
  for (const l of source.landmarks) anchors.set(l.name, { at: [l.at[0], l.at[2]], radius: 0 });
  for (const p of source.pois) anchors.set(p.name, { at: [p.at[0], p.at[2]], radius: 0 });
  return anchors;
};

const resolveWaypointAnchor = (
  ref: WorldWaypointRef,
  anchors: ReadonlyMap<string, { readonly at: Vec2; readonly radius: number }>,
): { readonly at: Vec2; readonly radius: number } | null => {
  if (ref.kind === 'point') return { at: [ref.at[0], ref.at[1]], radius: 0 };
  return anchors.get(ref.name) ?? null;
};

const lowerFeatures = (source: WorldSourceUnit): readonly PcgFeatureSpec[] => {
  const features: PcgFeatureSpec[] = source.regions.map((r) => ({
    kind: LANDFORM_MAP[r.landform],
    cx: r.at[0],
    cz: r.at[1],
    radius: Math.max(8, r.radius),
    relief: Math.max(2, r.elevation),
    azimuth: ((fnv1a32(r.name) & 0xff) / 255) * Math.PI * 2,
    ...(r.landform === 'ridged_spire' ? { strataStep: 4 } : {}),
  }));
  const half = source.terrain.size * 0.5;
  for (let i = 0; i < source.terrain.hydrology.rivers; i += 1) {
    features.push({
      kind: i % 2 === 0 ? 'ravine' : 'tributary',
      cx: -half * 0.25 + i * 24,
      cz: -half * 0.2,
      radius: Math.max(16, half * 0.4),
      relief: 12,
    });
  }
  for (let i = 0; i < source.terrain.hydrology.lakes; i += 1) {
    features.push({
      kind: 'basin',
      cx: half * 0.2 - i * 20,
      cz: half * 0.15,
      radius: Math.max(14, half * 0.25),
      relief: 14,
    });
  }
  return features;
};

const toPcgSpan = (file: string, span?: SourceSpan) => ({
  file,
  line: span?.start.line ?? 1,
  column: span?.start.column ?? 1,
});

const trimEndpointToPerimeter = (
  pt: { readonly at: Vec2; readonly radius: number },
  toward: Vec2,
): Vec2 => {
  if (pt.radius <= 0) return pt.at;
  const dx = toward[0] - pt.at[0];
  const dz = toward[1] - pt.at[1];
  const dist = Math.hypot(dx, dz);
  if (dist <= 1e-4) return pt.at;
  const push = Math.min(pt.radius, dist * 0.9);
  return [pt.at[0] + (dx / dist) * push, pt.at[1] + (dz / dist) * push];
};

const lowerRoutes = (
  source: WorldSourceUnit,
  anchors: ReadonlyMap<string, { readonly at: Vec2; readonly radius: number }>,
  tileSize: number,
): readonly RouteIntent[] => {
  const out: RouteIntent[] = [];
  const all = [...source.roads, ...source.routes];
  for (let i = 0; i < all.length; i += 1) {
    const r = all[i]!;
    const raw: { readonly at: Vec2; readonly radius: number }[] = [];
    const fromPt = resolveWaypointAnchor(r.from, anchors);
    if (fromPt) raw.push(fromPt);
    for (const mid of r.through) {
      const p = resolveWaypointAnchor(mid, anchors);
      if (p) raw.push(p);
    }
    const toPt = resolveWaypointAnchor(r.to, anchors);
    if (toPt) raw.push(toPt);
    if (raw.length < 2) continue;
    // Macro roads terminate at settlement perimeters so straight chords do not cut interior lots.
    const pts: Vec2[] = raw.map((p, idx) => {
      if (idx === 0) return trimEndpointToPerimeter(p, raw[1]!.at);
      if (idx === raw.length - 1) return trimEndpointToPerimeter(p, raw[idx - 1]!.at);
      return p.at;
    });
    const span = Math.hypot(
      pts[pts.length - 1]![0] - pts[0]![0],
      pts[pts.length - 1]![1] - pts[0]![1],
    );
    if (span < 1) continue;
    out.push({
      id: r.name,
      priority: 10 + (all.length - i),
      waypoints: pts,
      width: Math.max(1, r.width),
      shoulder: Math.min(tileSize * 0.25, 2.5),
      maxGrade: Math.max(0.25, r.maxSlope),
      maxCut: 48,
      maxFill: 48,
      bridgeClearance: 2,
      allowBridge: true,
      source: toPcgSpan(source.id, r.span),
    });
  }
  return out;
};

const lowerBuildingParcels = (
  source: WorldSourceUnit,
  isSubmerged: (x: number, z: number) => boolean,
  tileSize: number,
): ParcelIntent[] => {
  const out: ParcelIntent[] = [];
  for (const s of source.settlements) {
    for (const b of s.buildings) {
      const pos: Vec2 = b.at
        ? [b.at[0], b.at[1]]
        : [s.at[0] + (b.offset?.[0] ?? 0), s.at[1] + (b.offset?.[2] ?? 0)];
      out.push({
        id: `${s.name}:${b.alias}`,
        role: 'building',
        priority: 20,
        position: pos,
        footprint: [4, 4],
        facingDeg: b.facingDeg ?? 0,
        setback: 0.25,
        padFalloff: 2,
        maxSlope: 1.5,
        access: 'any',
        maxRoadDist: tileSize,
        maxWaterDist: tileSize,
        dryMargin: 0.2,
        elevationPolicy: isSubmerged(pos[0], pos[1]) ? 'shore' : 'dry',
        archetypeHint: 'generic_building',
        source: toPcgSpan(source.id, b.span),
      });
    }
  }
  return out;
};

const lowerLandmarkParcels = (
  source: WorldSourceUnit,
  existing: readonly ParcelIntent[],
  isSubmerged: (x: number, z: number) => boolean,
  tileSize: number,
): ParcelIntent[] => {
  const out: ParcelIntent[] = [];
  for (const l of source.landmarks) {
    const pos: Vec2 = [l.at[0], l.at[2]];
    // DSL landmarks can annotate an existing settlement structure at the same site.
    if (existing.some((p) => Math.hypot(p.position[0] - pos[0], p.position[1] - pos[1]) < 4)) {
      continue;
    }
    out.push({
      id: `landmark:${l.name}`,
      role: 'landmark',
      priority: 30,
      position: pos,
      footprint: [4, 4],
      facingDeg: 0,
      setback: 0.5,
      padFalloff: 2,
      maxSlope: 1.5,
      access: 'any',
      maxRoadDist: tileSize,
      maxWaterDist: tileSize,
      dryMargin: 0.2,
      elevationPolicy: isSubmerged(pos[0], pos[1]) ? 'shore' : 'dry',
      archetypeHint: 'generic_building',
      source: toPcgSpan(source.id),
    });
  }
  return out;
};

const lowerPoiParcels = (
  source: WorldSourceUnit,
  seaLevel: number,
  isSubmerged: (x: number, z: number) => boolean,
  tileSize: number,
): ParcelIntent[] =>
  source.pois.map((p) => {
    const pos: Vec2 = [p.at[0], p.at[2]];
    const submerged = isSubmerged(pos[0], pos[1]);
    const isWaterTarget = p.hasExplicitY && p.at[1] < seaLevel && submerged;
    return {
      id: `poi:${p.name}`,
      role: 'poi',
      priority: 5,
      position: pos,
      footprint: isWaterTarget ? [2, 4] : [1, 1],
      facingDeg: p.facingDeg,
      setback: 0,
      padFalloff: 1,
      maxSlope: 1.8,
      access: isWaterTarget ? 'water' : 'any',
      maxRoadDist: tileSize,
      maxWaterDist: tileSize,
      minWaterDepth: 0,
      dryMargin: 0,
      elevationPolicy: isWaterTarget ? 'water_surface' : submerged ? 'shore' : 'dry',
      archetypeHint: 'generic_building',
      source: toPcgSpan(source.id, p.span),
    };
  });

const lowerParcels = (
  source: WorldSourceUnit,
  summary: PcgMacroSummary,
  seaLevel: number,
  tileSize: number,
): readonly ParcelIntent[] => {
  const isSubmerged = (x: number, z: number): boolean =>
    sampleMacroSummaryBilinear(summary, x, z).elevation < seaLevel;
  const buildings = lowerBuildingParcels(source, isSubmerged, tileSize);
  return [
    ...buildings,
    ...lowerLandmarkParcels(source, buildings, isSubmerged, tileSize),
    ...lowerPoiParcels(source, seaLevel, isSubmerged, tileSize),
  ];
};

const lowerCaves = (source: WorldSourceUnit, tileSize: number): readonly PcgCaveRegion[] =>
  source.caves.map((c) => {
    const pts: Vec3[] = [c.entrance, ...c.path.map((p) => p.pos)];
    if (c.exit) pts.push(c.exit);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, , z] of pts) {
      minX = Math.min(minX, x - c.radius);
      maxX = Math.max(maxX, x + c.radius);
      minZ = Math.min(minZ, z - c.radius);
      maxZ = Math.max(maxZ, z + c.radius);
    }
    return {
      id: c.name,
      ownerCell: ownerCell(c.entrance[0], c.entrance[2], tileSize),
      entrance: c.entrance,
      exit: c.exit ?? null,
      radius: c.radius,
      height: c.height ?? Math.max(3, c.radius * 1.5),
      waterLevel: c.waterLevel ?? source.terrain.seaLevel - 10,
      lighting: c.lighting ?? 'none',
      chambers: c.chambers.length,
      branches: c.branches.length,
      minX,
      maxX,
      minZ,
      maxZ,
    };
  });

const lowerSpecies = (source: WorldSourceUnit, tileSize: number): readonly SpeciesRule[] =>
  source.scatters.slice(0, 4).map((sc, i) => ({
    speciesId: sc.name,
    layer: i + 1,
    minSlope: sc.slopeRange?.[0] ?? 0,
    maxSlope: sc.slopeRange?.[1] ?? 0.65,
    minMoisture: 0.15,
    maxMoisture: 1,
    minSun: 0.2,
    maxSun: 1,
    minVergeDist: 1.5,
    spacing: Math.min(tileSize * 0.5, Math.max(2, sc.minSpacing)),
    canopyRadius: Math.max(1.5, Math.min(6, sc.minSpacing * 0.55)),
    clusterFreq: 0.08,
    clusterWeight: 0.72,
    threshold: 0.54,
    source: toPcgSpan(source.id, sc.span),
  }));

const lowerWorldWithSummary = (
  source: WorldSourceUnit,
  options: PcgRegionPlanOptions = {},
): { readonly spec: PcgRegionSpec; readonly macroSummary: PcgMacroSummary } => {
  const tileConfig = resolveTileConfig(source, options);
  const tileSize = tileConfig.tileCells * tileConfig.cellSize;
  const half = source.terrain.size * 0.5;
  const coarseStep = computeCoarseStep(
    source.terrain.size,
    tileConfig.cellSize,
    options.maxCoarseCells ?? DEFAULT_MAX_COARSE_CELLS,
  );
  const baseElevation =
    source.terrain.edge === 'ocean' ? Math.max(-4, source.terrain.oceanFloor * 0.25) : 4;
  const macroSpec: PcgMacroSpec = {
    seed: source.terrain.seed,
    cellSize: tileConfig.cellSize,
    seaLevel: source.terrain.seaLevel,
    baseElevation,
    noiseAmp: 3,
    extentMinX: -half,
    extentMinZ: -half,
    extentMaxX: half,
    extentMaxZ: half,
    coarseStep,
    features: lowerFeatures(source),
  };
  const macroSummary = buildMacroSummary(macroSpec);
  const anchors = buildAnchorMap(source);
  return {
    spec: {
      worldId: source.id,
      macroSpec,
      tileConfig,
      routes: lowerRoutes(source, anchors, tileSize),
      parcels: lowerParcels(source, macroSummary, source.terrain.seaLevel, tileSize),
      caves: lowerCaves(source, tileSize),
      species: options.species ?? lowerSpecies(source, tileSize),
      archetypes: options.archetypes ?? DEFAULT_ARCHETYPES,
    },
    macroSummary,
  };
};

/** Lowers an immutable authored `WorldSourceUnit` into a domain-neutral `PcgRegionSpec`. */
export const lowerWorldToRegionSpec = (
  source: WorldSourceUnit,
  options: PcgRegionPlanOptions = {},
): PcgRegionSpec => lowerWorldWithSummary(source, options).spec;

const createSummaryTerrainField = (spec: PcgMacroSpec, summary: PcgMacroSummary): TerrainField => {
  const eps = Math.max(1, summary.step * 0.25);
  return {
    seed: spec.seed,
    seaLevel: spec.seaLevel,
    sample: (wx: number, wz: number): TerrainSample => {
      const c = sampleMacroSummaryBilinear(summary, wx, wz);
      const sx = sampleMacroSummaryBilinear(summary, wx + eps, wz).elevation - c.elevation;
      const sz = sampleMacroSummaryBilinear(summary, wx, wz + eps).elevation - c.elevation;
      const isWet = c.elevation <= spec.seaLevel || c.spillLevel > c.elevation + 0.25;
      const waterLevel = isWet ? Math.max(spec.seaLevel, c.spillLevel) : spec.seaLevel - 10;
      return {
        elevation: c.elevation,
        waterLevel,
        flowFlux: c.flux,
        moisture: isWet ? 0.9 : 0.55,
        sun: Math.max(0.1, 1 - Math.atan(Math.max(0, c.horizonSlope)) / (Math.PI * 0.5)),
        slopeX: sx / eps,
        slopeZ: sz / eps,
        soilDepth: 0.8,
      };
    },
  };
};

const addToBucketSet = (
  map: Map<
    string,
    { route: Set<string>; parcel: Set<string>; bridge: Set<string>; cave: Set<string> }
  >,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  tileSize: number,
  kind: 'route' | 'parcel' | 'bridge' | 'cave',
  id: string,
): void => {
  const tx0 = Math.floor(minX / tileSize);
  const tx1 = Math.floor(maxX / tileSize);
  const tz0 = Math.floor(minZ / tileSize);
  const tz1 = Math.floor(maxZ / tileSize);
  for (let tz = tz0; tz <= tz1; tz += 1) {
    for (let tx = tx0; tx <= tx1; tx += 1) {
      const key = tileKey(tx, tz);
      let entry = map.get(key);
      if (!entry) {
        entry = { route: new Set(), parcel: new Set(), bridge: new Set(), cave: new Set() };
        map.set(key, entry);
      }
      entry[kind].add(id);
    }
  }
};

const macroTilePadBounds = (coord: PcgFieldTileCoord, cfg: PcgTileConfig) => {
  const { originX, originZ, padSize } = createBufferLayout(coord, cfg, cfg.halo);
  const last = padSize - 1;
  return {
    minX: originX * cfg.cellSize,
    maxX: (originX + last) * cfg.cellSize,
    minZ: originZ * cfg.cellSize,
    maxZ: (originZ + last) * cfg.cellSize,
  };
};

const featureOverlapsBounds = (
  feat: PcgFeatureSpec,
  b: { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number },
): boolean => {
  const dx = feat.cx < b.minX ? b.minX - feat.cx : feat.cx > b.maxX ? feat.cx - b.maxX : 0;
  const dz = feat.cz < b.minZ ? b.minZ - feat.cz : feat.cz > b.maxZ ? feat.cz - b.maxZ : 0;
  return dx * dx + dz * dz <= feat.radius * feat.radius * 2.25;
};

const indexMacroFeatures = (
  features: readonly PcgFeatureSpec[],
  cfg: PcgTileConfig,
  tileSize: number,
): ReadonlyMap<string, readonly number[]> => {
  const pad = cfg.halo * cfg.cellSize;
  const map = new Map<string, number[]>();
  for (let i = 0; i < features.length; i += 1) {
    const feat = features[i]!;
    const r = Math.abs(feat.radius) * 1.5;
    const tx0 = Math.floor((feat.cx - r - pad) / tileSize) - 1;
    const tx1 = Math.floor((feat.cx + r + pad) / tileSize) + 1;
    const tz0 = Math.floor((feat.cz - r - pad) / tileSize) - 1;
    const tz1 = Math.floor((feat.cz + r + pad) / tileSize) + 1;
    for (let tz = tz0; tz <= tz1; tz += 1) {
      for (let tx = tx0; tx <= tx1; tx += 1) {
        if (!featureOverlapsBounds(feat, macroTilePadBounds({ tx, tz }, cfg))) continue;
        const key = tileKey(tx, tz);
        const list = map.get(key);
        if (list) list.push(i);
        else map.set(key, [i]);
      }
    }
  }
  return map;
};

const buildSpatialPartition = (
  tileSize: number,
  tileConfig: PcgTileConfig,
  macroFeatures: readonly PcgFeatureSpec[],
  routeField: RouteField,
  parcelField: ParcelField,
  caves: readonly PcgCaveRegion[],
): PcgSpatialPartition => {
  const raw = new Map<
    string,
    { route: Set<string>; parcel: Set<string>; bridge: Set<string>; cave: Set<string> }
  >();
  for (const c of routeField.corridors) {
    const pad = c.width * 0.5 + c.shoulder;
    addToBucketSet(
      raw,
      c.bounds.minX - pad,
      c.bounds.maxX + pad,
      c.bounds.minZ - pad,
      c.bounds.maxZ + pad,
      tileSize,
      'route',
      c.id,
    );
  }
  for (const b of routeField.bridges) {
    const pad = b.width * 0.5 + 1;
    addToBucketSet(
      raw,
      Math.min(b.start[0], b.end[0]) - pad,
      Math.max(b.start[0], b.end[0]) + pad,
      Math.min(b.start[2], b.end[2]) - pad,
      Math.max(b.start[2], b.end[2]) + pad,
      tileSize,
      'bridge',
      b.id,
    );
  }
  for (const p of parcelField.parcels) {
    const pad = Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 + p.setback + p.padFalloff;
    addToBucketSet(
      raw,
      p.position[0] - pad,
      p.position[0] + pad,
      p.position[2] - pad,
      p.position[2] + pad,
      tileSize,
      'parcel',
      p.id,
    );
  }
  for (const cv of caves) {
    addToBucketSet(raw, cv.minX, cv.maxX, cv.minZ, cv.maxZ, tileSize, 'cave', cv.id);
  }
  const buckets = new Map<string, PcgTileBucket>();
  for (const [k, v] of raw) {
    buckets.set(k, {
      routeIds: [...v.route].sort(),
      parcelIds: [...v.parcel].sort(),
      bridgeIds: [...v.bridge].sort(),
      caveIds: [...v.cave].sort(),
    });
  }
  return {
    tileSize,
    buckets,
    macroFeatureBuckets: indexMacroFeatures(macroFeatures, tileConfig, tileSize),
    macroRouteIds: routeField.macroCorridors.map((c) => c.id).sort(),
    macroParcelIds: parcelField.macroParcels.map((p) => p.id).sort(),
  };
};

/** Collects deduplicated sorted intent IDs visible inside a tile's strict 1-ring window. */
export const collectOneRingIds = (
  partition: PcgSpatialPartition,
  coord: PcgFieldTileCoord,
): PcgTileBucket => {
  const routes = new Set<string>();
  const parcels = new Set<string>();
  const bridges = new Set<string>();
  const caves = new Set<string>();
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const b = partition.buckets.get(tileKey(coord.tx + dx, coord.tz + dz));
      if (!b) continue;
      for (const id of b.routeIds) routes.add(id);
      for (const id of b.parcelIds) parcels.add(id);
      for (const id of b.bridgeIds) bridges.add(id);
      for (const id of b.caveIds) caves.add(id);
    }
  }
  return {
    routeIds: [...routes].sort(),
    parcelIds: [...parcels].sort(),
    bridgeIds: [...bridges].sort(),
    caveIds: [...caves].sort(),
  };
};

const compilePcgRegionPlan = (
  spec: PcgRegionSpec,
  options?: { readonly supportRadius?: number },
  precomputedSummary?: PcgMacroSummary,
): PcgRegionPlan => {
  const supportRadius = assertSupportedRadius(
    options?.supportRadius ?? spec.tileConfig.halo,
    spec.worldId,
  );
  if (spec.tileConfig.halo !== supportRadius) {
    assertSupportedRadius(spec.tileConfig.halo, `${spec.worldId}.tileConfig.halo`);
  }
  const tileSize = spec.tileConfig.tileCells * spec.tileConfig.cellSize;
  const graph = createPcgDag(spec.tileConfig.seed, spec.tileConfig.cellSize, 0);
  const macroSummary = precomputedSummary ?? buildMacroSummary(spec.macroSpec);
  const summaryField = createSummaryTerrainField(spec.macroSpec, macroSummary);
  const routeField = solveRouteField(summaryField, spec.routes, { tileSize });
  const parcelField = solveParcelField(routeField, spec.parcels);
  const spatialPartition = buildSpatialPartition(
    tileSize,
    spec.tileConfig,
    spec.macroSpec.features,
    routeField,
    parcelField,
    spec.caves,
  );
  const routesById = new Map(routeField.corridors.map((c) => [c.id, c]));
  const parcelsById = new Map(parcelField.parcels.map((p) => [p.id, p]));
  const bridgesById = new Map(routeField.bridges.map((b) => [b.id, b]));
  const cavesById = new Map(spec.caves.map((c) => [c.id, c]));

  const featureDigests = spec.macroSpec.features.map((f) => digestCanonical(f));

  const routeDigests = new Map(spec.routes.map((r) => [r.id, digestCanonical(r)]));
  const parcelDigests = new Map(spec.parcels.map((p) => [p.id, digestCanonical(p)]));
  const caveDigests = new Map(spec.caves.map((c) => [c.id, digestCanonical(c)]));
  const configDigest = digestCanonical({
    worldId: spec.worldId,
    tileConfig: spec.tileConfig,
    macroLite: hashMacroSpecLite(spec.macroSpec),
  });
  const speciesDigest = digestCanonical(spec.species);
  const archetypesDigest = digestCanonical(spec.archetypes);
  const digest = digestCanonical({
    config: configDigest,
    macroSummary: macroSummary.digest,
    features: digestCanonical(spec.macroSpec.features),
    routes: [...routeDigests.entries()].sort(),
    parcels: [...parcelDigests.entries()].sort(),
    caves: [...caveDigests.entries()].sort(),
    species: speciesDigest,
    archetypes: archetypesDigest,
  });

  return {
    worldId: spec.worldId,
    graph,
    supportRadius,
    tileSize,
    tileConfig: spec.tileConfig,
    macroSpec: spec.macroSpec,
    macroSummary,
    routeIntents: spec.routes,
    parcelIntents: spec.parcels,
    routesById,
    parcelsById,
    bridgesById,
    cavesById,
    routeField,
    parcelField,
    caves: spec.caves,
    species: spec.species,
    archetypes: spec.archetypes,
    spatialPartition,
    inputDigests: {
      config: configDigest,
      macroSummary: macroSummary.digest,
      features: featureDigests,
      routes: routeDigests,
      parcels: parcelDigests,
      caves: caveDigests,
      species: speciesDigest,
      archetypes: archetypesDigest,
    },
    digest,
  };
};

/** Compiles an immutable `PcgRegionPlan` with compact Macro summary and sparse spatial index. */
export const createPcgRegionPlan = (
  spec: PcgRegionSpec,
  options?: { readonly supportRadius?: number },
): PcgRegionPlan => compilePcgRegionPlan(spec, options);

/** Lowers a `WorldSourceUnit` and compiles its immutable `PcgRegionPlan` in one step. */
export const planWorldRegion = (
  source: WorldSourceUnit,
  options: PcgRegionPlanOptions = {},
): PcgRegionPlan => {
  const { spec, macroSummary } = lowerWorldWithSummary(source, options);
  return compilePcgRegionPlan(spec, undefined, macroSummary);
};
