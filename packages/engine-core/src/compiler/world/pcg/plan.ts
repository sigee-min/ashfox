import type { Vec2, Vec3 } from '../../../model/identity';
import { pcgNormZero, pcgSha256Hex } from '../../../../../library/sdk/spec/pcgTile';
import {
  type Bounds2,
  type PcgFieldTileCoord,
  type PcgGraph,
  type PcgSourceSpan,
  type PcgTileConfig,
  PcgConstraintError,
  createBufferLayout,
  createPcgDag,
} from './graph';

const UTF8_ENCODER = new TextEncoder();
const DEFAULT_SUPPORT_RADIUS = 1;

export type PcgLandformKind =
  'ravine' | 'tributary' | 'basin' | 'delta' | 'stratified_cliff' | 'sea_cliff';

export interface PcgFeatureSpec {
  readonly kind: PcgLandformKind;
  readonly cx: number;
  readonly cz: number;
  readonly radius: number;
  readonly relief: number;
  readonly azimuth?: number;
  readonly strataStep?: number;
}

export interface PcgMacroSpec {
  readonly seed: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly baseElevation: number;
  readonly noiseAmp: number;
  readonly extentMinX: number;
  readonly extentMinZ: number;
  readonly extentMaxX: number;
  readonly extentMaxZ: number;
  readonly coarseStep: number;
  readonly features: readonly PcgFeatureSpec[];
}

export interface PcgMacroSummary {
  readonly digest: string;
  readonly minX: number;
  readonly minZ: number;
  readonly step: number;
  readonly width: number;
  readonly height: number;
  readonly elevation: Float32Array;
  readonly spillLevel: Float32Array;
  readonly flux: Float32Array;
  readonly outletIdx: Int32Array;
  readonly divideMask: Uint8Array;
  readonly horizonMaxSlope: Float32Array;
  readonly sampleCount: number;
}

export interface RouteIntent {
  readonly id: string;
  readonly priority: number;
  readonly waypoints: readonly Vec2[];
  readonly width: number;
  readonly shoulder?: number;
  readonly maxGrade?: number;
  readonly maxCut?: number;
  readonly maxFill?: number;
  readonly bridgeClearance?: number;
  readonly ditchDepth?: number;
  readonly sampleStep?: number;
  readonly allowBridge?: boolean;
  readonly source: PcgSourceSpan;
}

export interface BridgeSpan {
  readonly id: string;
  readonly routeId: string;
  readonly startS: number;
  readonly endS: number;
  readonly start: Vec3;
  readonly end: Vec3;
  readonly mid: Vec3;
  readonly width: number;
  readonly clearance: number;
  readonly waterLevel: number;
  readonly ownerCell: readonly [number, number];
  readonly priority: number;
  readonly source: PcgSourceSpan;
}

export type AccessMode = 'road' | 'water' | 'both' | 'any';
export type ElevationPolicy = 'dry' | 'shore' | 'water_surface';

export interface ParcelIntent {
  readonly id: string;
  readonly role: string;
  readonly priority: number;
  readonly position: Vec2;
  readonly footprint: readonly [number, number];
  readonly facingDeg: number;
  readonly setback?: number;
  readonly padFalloff?: number;
  readonly maxSlope?: number;
  readonly access: AccessMode;
  readonly maxRoadDist?: number;
  readonly maxWaterDist?: number;
  readonly minWaterDepth?: number;
  readonly dryMargin?: number;
  readonly elevationPolicy: ElevationPolicy;
  readonly entryLocal?: Vec2;
  readonly archetypeHint: string;
  readonly source: PcgSourceSpan;
}

export interface ResolvedParcel {
  readonly id: string;
  readonly role: string;
  readonly priority: number;
  readonly position: Vec3;
  readonly footprint: readonly [number, number];
  readonly facingDeg: number;
  readonly setback: number;
  readonly padFalloff: number;
  readonly padElevation: number;
  readonly entryWorld: Vec3;
  readonly entryDryMargin: number;
  readonly roadDist: number;
  readonly roadStation: Vec3 | null;
  readonly waterDist: number;
  readonly waterDepth: number;
  readonly waterLevel: number;
  readonly slope: number;
  readonly isMacro: boolean;
  readonly ownerCell: readonly [number, number];
  readonly archetypeHint: string;
  readonly source: PcgSourceSpan;
}

export type SkirtKind = 'none' | 'plinth' | 'retaining' | 'pilings' | 'keel';

export interface CornerSupport {
  readonly x: number;
  readonly z: number;
  readonly groundY: number;
  readonly waterLevel: number;
  readonly delta: number;
}

export interface SkirtDescriptor {
  readonly id: string;
  readonly ownerCell: readonly [number, number];
  readonly kind: SkirtKind;
  readonly baseY: number;
  readonly skirtBottomY: number;
  readonly embedDepth: number;
  readonly maxDrop: number;
  readonly maxCut: number;
  readonly perimeterDepths: readonly CornerSupport[];
  readonly supportsWater: boolean;
}

export interface ArchetypeRule {
  readonly archetypeId: string;
  readonly roles: readonly string[];
  readonly footprintRange: readonly [number, number, number, number];
  readonly maxSlope: number;
  readonly allowedSkirts: readonly SkirtKind[];
  readonly waterAdjacent?: boolean;
  readonly priority: number;
}

export interface ArchetypeCandidate {
  readonly parcelId: string;
  readonly ownerCell: readonly [number, number];
  readonly archetypeId: string;
  readonly role: string;
  readonly variantSeed: number;
  readonly footprint: readonly [number, number];
  readonly position: Vec3;
  readonly facingDeg: number;
  readonly score: number;
  readonly skirtKind: SkirtKind;
}

export interface FoundationPlan {
  readonly skirts: readonly SkirtDescriptor[];
  readonly bridgeSkirts: readonly SkirtDescriptor[];
  readonly candidates: readonly ArchetypeCandidate[];
}

export interface SpeciesRule {
  readonly speciesId: string;
  readonly layer: number;
  readonly minSlope?: number;
  readonly maxSlope?: number;
  readonly minMoisture?: number;
  readonly maxMoisture?: number;
  readonly minSun?: number;
  readonly maxSun?: number;
  readonly minVergeDist: number;
  readonly spacing: number;
  readonly canopyRadius: number;
  readonly clusterFreq?: number;
  readonly clusterWeight?: number;
  readonly threshold?: number;
  readonly source: PcgSourceSpan;
}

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

export interface PcgRouteExtent {
  readonly id: string;
  readonly width: number;
  readonly shoulder: number;
  readonly bounds: Bounds2;
}

export interface PcgParcelExtent {
  readonly id: string;
  readonly position: Vec2;
  readonly footprint: readonly [number, number];
  readonly setback: number;
  readonly padFalloff: number;
}

export interface PcgRegionSpec {
  readonly worldId: string;
  readonly macroSpec: PcgMacroSpec;
  readonly macroSummary?: PcgMacroSummary;
  readonly tileConfig: PcgTileConfig;
  readonly routes: readonly RouteIntent[];
  readonly bridges?: readonly BridgeSpan[];
  readonly parcels: readonly ParcelIntent[];
  readonly caves: readonly PcgCaveRegion[];
  readonly species: readonly SpeciesRule[];
  readonly archetypes: readonly ArchetypeRule[];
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
  readonly macroSummary?: PcgMacroSummary;
  readonly routeIntents: readonly RouteIntent[];
  readonly parcelIntents: readonly ParcelIntent[];
  readonly routesById: ReadonlyMap<string, PcgRouteExtent>;
  readonly parcelsById: ReadonlyMap<string, PcgParcelExtent>;
  readonly bridgesById: ReadonlyMap<string, BridgeSpan>;
  readonly cavesById: ReadonlyMap<string, PcgCaveRegion>;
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

const routeExtentOf = (intent: RouteIntent): PcgRouteExtent => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of intent.waypoints) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return {
    id: intent.id,
    width: intent.width,
    shoulder: intent.shoulder ?? 0,
    bounds: Number.isFinite(minX)
      ? { minX, maxX, minZ, maxZ }
      : { minX: 0, maxX: 0, minZ: 0, maxZ: 0 },
  };
};

const parcelExtentOf = (intent: ParcelIntent): PcgParcelExtent => ({
  id: intent.id,
  position: intent.position,
  footprint: intent.footprint,
  setback: intent.setback ?? 2,
  padFalloff: intent.padFalloff ?? 3,
});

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
  routes: readonly PcgRouteExtent[],
  bridges: readonly BridgeSpan[],
  parcels: readonly PcgParcelExtent[],
  caves: readonly PcgCaveRegion[],
): PcgSpatialPartition => {
  const raw = new Map<
    string,
    { route: Set<string>; parcel: Set<string>; bridge: Set<string>; cave: Set<string> }
  >();
  for (const c of routes) {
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
  for (const b of bridges) {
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
  for (const p of parcels) {
    const pad = Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 + p.setback + p.padFalloff;
    addToBucketSet(
      raw,
      p.position[0] - pad,
      p.position[0] + pad,
      p.position[1] - pad,
      p.position[1] + pad,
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

/** Compiles an immutable `PcgRegionPlan` (partitioning and digests only, zero solver execution). */
export const createPcgRegionPlan = (
  spec: PcgRegionSpec,
  options?: { readonly supportRadius?: number },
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
  const routes = spec.routes.map(routeExtentOf);
  const parcels = spec.parcels.map(parcelExtentOf);
  const bridges = spec.bridges ?? [];
  const spatialPartition = buildSpatialPartition(
    tileSize,
    spec.tileConfig,
    spec.macroSpec.features,
    routes,
    bridges,
    parcels,
    spec.caves,
  );
  const routesById = new Map(routes.map((c) => [c.id, c]));
  const parcelsById = new Map(parcels.map((p) => [p.id, p]));
  const bridgesById = new Map(bridges.map((b) => [b.id, b]));
  const cavesById = new Map(spec.caves.map((c) => [c.id, c]));

  const macroSummaryDigest = spec.macroSummary?.digest ?? EMPTY_SUPPORT_DIGEST;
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
    macroSummary: macroSummaryDigest,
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
    ...(spec.macroSummary ? { macroSummary: spec.macroSummary } : {}),
    routeIntents: spec.routes,
    parcelIntents: spec.parcels,
    routesById,
    parcelsById,
    bridgesById,
    cavesById,
    caves: spec.caves,
    species: spec.species,
    archetypes: spec.archetypes,
    spatialPartition,
    inputDigests: {
      config: configDigest,
      macroSummary: macroSummaryDigest,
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
