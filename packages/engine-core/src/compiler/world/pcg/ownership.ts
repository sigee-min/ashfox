import { compareText, fnv1a32 } from '@ashfox/internal-contracts';
import {
  pcgComparePlacement,
  pcgComparePlacementRef,
  pcgFootprintCells,
  type PcgPlacement,
  type PcgPlacementRef,
} from '../../../../../library/sdk/spec/pcgPlacement';
import {
  type PcgBoundsXz,
  type PcgQuat,
  pcgNormZero,
  pcgSha256Hex,
} from '../../../../../library/sdk/spec/pcgTile';
import { type PcgFieldTileCoord, type PcgTileConfig, tileContains } from './graph';
import {
  type ArchetypeCandidate,
  type BridgeSpan,
  type FoundationPlan,
  type PcgCaveRegion,
  type PcgRegionPlan,
  type ResolvedParcel,
  type SkirtDescriptor,
  archetypeSupportDigest,
  collectOneRingIds,
  digestCanonical,
  digestText,
} from './plan';

export const PCG_OCCUPANCY_FLAGS = Object.freeze({
  WATER: 1,
  ROAD: 2,
  BRIDGE: 4,
  PARCEL: 8,
  CLEARANCE: 16,
  CAVE_PORTAL: 32,
  VEGETATION: 64,
} as const);

export type PcgSeamSide = 'north' | 'south' | 'east' | 'west';
const SEAM_SIDES: readonly PcgSeamSide[] = ['north', 'south', 'east', 'west'];

export interface PcgNavPortal {
  readonly side: PcgSeamSide;
  readonly startIdx: number;
  readonly endIdx: number;
  readonly startCoord: number;
  readonly endCoord: number;
  readonly minY: number;
  readonly maxY: number;
  readonly waterLevel: number;
  readonly onBridge: boolean;
  readonly caveId: string | null;
}

export interface PcgCollisionSeam {
  readonly side: PcgSeamSide;
  readonly heights: Float32Array;
  readonly waterLevels: Float32Array;
  readonly occupancy: Uint8Array;
  readonly digest: string;
}

export interface PcgCaveEmission {
  readonly id: string;
  readonly ownerCell: readonly [number, number];
  readonly entrance: readonly [number, number, number];
  readonly exit: readonly [number, number, number] | null;
  readonly radius: number;
  readonly height: number;
  readonly waterLevel: number;
  readonly lighting: string;
  readonly portalCells: readonly (readonly [number, number])[];
  readonly chambers: number;
  readonly branches: number;
}

export interface PcgHabitatSummary {
  readonly dominantBiome: number;
  readonly meanTemp: number;
  readonly meanMoisture: number;
  readonly meanSoil: number;
  readonly meanSun: number;
  readonly meanTreeShade: number;
  readonly vegetationCount: number;
  readonly speciesCounts: Readonly<Record<string, number>>;
  readonly clusteringR: number;
}

export interface PcgSupportDigest {
  readonly config: string;
  readonly macroPad: string;
  readonly macroInputs: string;
  readonly summary: string;
  readonly routes: string;
  readonly parcels: string;
  readonly caves: string;
  readonly ecology: string;
  readonly archetypes: string;
  readonly water: string;
  readonly combined: string;
}

export interface PcgHeightField {
  readonly heights: Float32Array;
  readonly normals: Float32Array;
  readonly sedimentDelta: Float32Array;
}

export interface PcgParcelField {
  readonly heights: Float32Array;
}

export interface PcgOccupancyField {
  readonly flags: Uint8Array;
  readonly cavePortalMask: Uint8Array;
  readonly ownerX: number;
  readonly ownerZ: number;
}

export interface PcgWaterTile {
  readonly waterLevel: Float32Array;
  readonly waterDepth: Float32Array;
  readonly flowMag: Float32Array;
  readonly riverMask: Float32Array;
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
}

export interface PcgClimateTile {
  readonly moisture: Float32Array;
  readonly sunExposure: Float32Array;
  readonly biomeWeights: Float32Array;
}

export interface PcgRegionTile {
  readonly coord: PcgFieldTileCoord;
  readonly tileSize: number;
  readonly tileVerts: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightField: PcgHeightField;
  readonly parcelField: PcgParcelField;
  readonly occupancyField: PcgOccupancyField;
  readonly water: PcgWaterTile;
  readonly climate: PcgClimateTile;
  readonly treeShade: Float32Array;
  readonly placements: readonly PcgPlacement[];
  readonly placementRefs: readonly PcgPlacementRef[];
  readonly skirts: readonly SkirtDescriptor[];
  readonly candidates: readonly ArchetypeCandidate[];
  readonly caves: readonly PcgCaveEmission[];
  readonly portals: readonly PcgNavPortal[];
  readonly seams: Readonly<Record<PcgSeamSide, PcgCollisionSeam>>;
  readonly habitat: PcgHabitatSummary;
  readonly supportDigest: PcgSupportDigest;
  readonly outputDigest: string;
}

const UTF8_DIGEST = new TextEncoder();

const digestIdEntries = (ids: readonly string[], digests: ReadonlyMap<string, string>): string =>
  digestCanonical(ids.map((id) => [id, digests.get(id) ?? '']));

/** Computes the one-ring support digests shared by tile evaluation and cache validation. */
export const computeOneRingSupportDigests = (
  plan: PcgRegionPlan,
  ids: ReturnType<typeof collectOneRingIds>,
): Pick<PcgSupportDigest, 'routes' | 'parcels' | 'caves' | 'archetypes'> => ({
  routes: digestIdEntries(ids.routeIds, plan.inputDigests.routes),
  parcels: digestIdEntries(ids.parcelIds, plan.inputDigests.parcels),
  caves: digestIdEntries(ids.caveIds, plan.inputDigests.caves),
  archetypes: archetypeSupportDigest(plan, ids.parcelIds.length),
});

/** Combines individual support digests into the canonical per-tile combined provenance hash. */
export const combineSupportDigest = (
  coord: PcgFieldTileCoord,
  config: string,
  macroPad: string,
  summary: string,
  oneRing: Pick<PcgSupportDigest, 'routes' | 'parcels' | 'caves' | 'archetypes'>,
  ecology: string,
  water: string,
): string =>
  pcgSha256Hex(
    UTF8_DIGEST.encode(
      [
        coord.tx,
        coord.tz,
        config,
        macroPad,
        summary,
        oneRing.routes,
        oneRing.parcels,
        oneRing.caves,
        ecology,
        oneRing.archetypes,
        water,
      ].join('|'),
    ),
  );

interface PcgTileOwnershipResult {
  readonly placements: readonly PcgPlacement[];
  readonly placementRefs: readonly PcgPlacementRef[];
  readonly ownedParcels: readonly ResolvedParcel[];
  readonly ownedBridges: readonly BridgeSpan[];
  readonly skirts: readonly SkirtDescriptor[];
  readonly candidates: readonly ArchetypeCandidate[];
  readonly caves: readonly PcgCaveEmission[];
}

const yawQuat = (facingDeg: number): PcgQuat => {
  const half = (facingDeg * Math.PI) / 360;
  return [0, pcgNormZero(Math.sin(half)), 0, pcgNormZero(Math.cos(half))];
};

const localPos = (
  wx: number,
  wy: number,
  wz: number,
  tx: number,
  tz: number,
  tileSize: number,
): readonly [number, number, number] => [
  pcgNormZero(Math.min(tileSize - 1e-6, Math.max(0, wx - tx * tileSize))),
  pcgNormZero(wy),
  pcgNormZero(Math.min(tileSize - 1e-6, Math.max(0, wz - tz * tileSize))),
];

const rotatedFootprint = (
  wx: number,
  wz: number,
  w: number,
  d: number,
  facingDeg: number,
): PcgBoundsXz => {
  const rad = (facingDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const hw = (c * w + s * d) * 0.5;
  const hd = (s * w + c * d) * 0.5;
  return {
    minX: pcgNormZero(wx - hw),
    minZ: pcgNormZero(wz - hd),
    maxX: pcgNormZero(wx + hw),
    maxZ: pcgNormZero(wz + hd),
  };
};

const toParcelPlacement = (
  p: ResolvedParcel,
  cand: ArchetypeCandidate | undefined,
  skirt: SkirtDescriptor | undefined,
  tx: number,
  tz: number,
  tileSize: number,
  worldSeed: number,
): PcgPlacement => {
  const [wx, wy, wz] = p.position;
  const [w, d] = p.footprint;
  const skirtDepth = skirt ? Math.max(0, skirt.baseY - skirt.skirtBottomY) : 0;
  const archetypeId = cand?.archetypeId ?? p.archetypeHint;
  const hw = w * 0.5;
  const hd = d * 0.5;
  return {
    id: p.id,
    ownerCell: [p.ownerCell[0], p.ownerCell[1]],
    archetypeHash: digestText(archetypeId),
    localTransform: { position: localPos(wx, wy, wz, tx, tz, tileSize), scale: [1, 1, 1] },
    rotation: yawQuat(p.facingDeg),
    seed: fnv1a32(`${worldSeed}|${p.id}`) >>> 0,
    variantId: (cand?.variantSeed ?? 0) >>> 0,
    footprint: rotatedFootprint(wx, wz, w, d, p.facingDeg),
    skirt: pcgNormZero(skirtDepth),
    collision: {
      mode: 'aabb',
      boundsMin: [pcgNormZero(-hw), pcgNormZero(-skirtDepth), pcgNormZero(-hd)],
      boundsMax: [pcgNormZero(hw), pcgNormZero(Math.max(2, Math.min(w, d))), pcgNormZero(hd)],
    },
    interiorPropsRefs: [],
  };
};

const toBridgePlacement = (
  b: BridgeSpan,
  skirt: SkirtDescriptor | undefined,
  tx: number,
  tz: number,
  tileSize: number,
  worldSeed: number,
): PcgPlacement => {
  const dx = b.end[0] - b.start[0];
  const dz = b.end[2] - b.start[2];
  const length = Math.max(1, Math.hypot(dx, dz));
  const facingDeg = (Math.atan2(dz, dx) * 180) / Math.PI;
  const skirtDepth = skirt ? Math.max(0, skirt.baseY - skirt.skirtBottomY) : 0;
  return {
    id: b.id,
    ownerCell: [b.ownerCell[0], b.ownerCell[1]],
    archetypeHash: digestText('pcg_bridge'),
    localTransform: {
      position: localPos(b.mid[0], b.mid[1], b.mid[2], tx, tz, tileSize),
      scale: [1, 1, 1],
    },
    rotation: yawQuat(facingDeg),
    seed: fnv1a32(`${worldSeed}|${b.id}`) >>> 0,
    variantId: 0,
    footprint: {
      minX: pcgNormZero(Math.min(b.start[0], b.end[0]) - b.width * 0.5),
      minZ: pcgNormZero(Math.min(b.start[2], b.end[2]) - b.width * 0.5),
      maxX: pcgNormZero(Math.max(b.start[0], b.end[0]) + b.width * 0.5),
      maxZ: pcgNormZero(Math.max(b.start[2], b.end[2]) + b.width * 0.5),
    },
    skirt: pcgNormZero(skirtDepth),
    collision: {
      mode: 'mesh',
      boundsMin: [
        pcgNormZero(-length * 0.5),
        pcgNormZero(-skirtDepth),
        pcgNormZero(-b.width * 0.5),
      ],
      boundsMax: [pcgNormZero(length * 0.5), 1, pcgNormZero(b.width * 0.5)],
    },
    interiorPropsRefs: [],
  };
};

const toCaveEmission = (c: PcgCaveRegion, tileSize: number): PcgCaveEmission => {
  const portalCells = pcgFootprintCells(
    { minX: c.minX, minZ: c.minZ, maxX: c.maxX, maxZ: c.maxZ },
    tileSize,
  );
  return {
    id: c.id,
    ownerCell: c.ownerCell,
    entrance: c.entrance,
    exit: c.exit,
    radius: c.radius,
    height: c.height,
    waterLevel: c.waterLevel,
    lighting: c.lighting,
    portalCells,
    chambers: c.chambers,
    branches: c.branches,
  };
};

const overlapsTile = (footprint: PcgBoundsXz, tx: number, tz: number, tileSize: number): boolean =>
  pcgFootprintCells(footprint, tileSize).some(([cx, cz]) => cx === tx && cz === tz);

/** Emits PCG C placements, cross-cell owner refs, skirts and cave records for one tile. */
export const emitTileOwnership = (
  coord: PcgFieldTileCoord,
  tileSize: number,
  worldSeed: number,
  nearParcels: readonly ResolvedParcel[],
  nearBridges: readonly BridgeSpan[],
  nearCaves: readonly PcgCaveRegion[],
  foundations: FoundationPlan,
): PcgTileOwnershipResult => {
  const addr = { tx: coord.tx, tz: coord.tz, tileSize };
  const owned = {
    parcels: nearParcels.filter((p) => tileContains(addr, p.position[0], p.position[2])),
    bridges: nearBridges.filter((b) => tileContains(addr, b.mid[0], b.mid[2])),
  };
  const skirtById = new Map(
    [...foundations.skirts, ...foundations.bridgeSkirts].map((s) => [s.id, s]),
  );
  const candByParcel = new Map<string, ArchetypeCandidate>();
  for (const c of foundations.candidates) {
    if (!candByParcel.has(c.parcelId)) candByParcel.set(c.parcelId, c);
  }
  const placements: PcgPlacement[] = [];
  const placementRefs: PcgPlacementRef[] = [];
  for (const p of nearParcels) {
    const fp = rotatedFootprint(
      p.position[0],
      p.position[2],
      p.footprint[0],
      p.footprint[1],
      p.facingDeg,
    );
    if (tileContains(addr, p.position[0], p.position[2])) {
      placements.push(
        toParcelPlacement(
          p,
          candByParcel.get(p.id),
          skirtById.get(p.id),
          coord.tx,
          coord.tz,
          tileSize,
          worldSeed,
        ),
      );
    } else if (overlapsTile(fp, coord.tx, coord.tz, tileSize)) {
      placementRefs.push({ id: p.id, ownerCell: [p.ownerCell[0], p.ownerCell[1]] });
    }
  }
  for (const b of nearBridges) {
    const fp: PcgBoundsXz = {
      minX: Math.min(b.start[0], b.end[0]) - b.width * 0.5,
      minZ: Math.min(b.start[2], b.end[2]) - b.width * 0.5,
      maxX: Math.max(b.start[0], b.end[0]) + b.width * 0.5,
      maxZ: Math.max(b.start[2], b.end[2]) + b.width * 0.5,
    };
    if (tileContains(addr, b.mid[0], b.mid[2])) {
      placements.push(
        toBridgePlacement(b, skirtById.get(b.id), coord.tx, coord.tz, tileSize, worldSeed),
      );
    } else if (overlapsTile(fp, coord.tx, coord.tz, tileSize)) {
      placementRefs.push({ id: b.id, ownerCell: [b.ownerCell[0], b.ownerCell[1]] });
    }
  }
  placements.sort(pcgComparePlacement);
  placementRefs.sort(pcgComparePlacementRef);
  const ownedIds = new Set([...owned.parcels.map((p) => p.id), ...owned.bridges.map((b) => b.id)]);
  const skirts = [...foundations.skirts, ...foundations.bridgeSkirts]
    .filter((s) => ownedIds.has(s.id))
    .sort((a, b) => compareText(a.id, b.id));
  const candidates = foundations.candidates
    .filter((c) => ownedIds.has(c.parcelId))
    .sort(
      (a, b) => compareText(a.parcelId, b.parcelId) || compareText(a.archetypeId, b.archetypeId),
    );
  const caves = nearCaves
    .filter((c) =>
      overlapsTile(
        { minX: c.minX, minZ: c.minZ, maxX: c.maxX, maxZ: c.maxZ },
        coord.tx,
        coord.tz,
        tileSize,
      ),
    )
    .map((c) => toCaveEmission(c, tileSize))
    .sort((a, b) => compareText(a.id, b.id));
  return {
    placements,
    placementRefs,
    ownedParcels: owned.parcels,
    ownedBridges: owned.bridges,
    skirts,
    candidates,
    caves,
  };
};

const edgeSampleIndex = (side: PcgSeamSide, i: number, tileVerts: number): number => {
  if (side === 'north') return i;
  if (side === 'south') return (tileVerts - 1) * tileVerts + i;
  if (side === 'west') return i * tileVerts;
  return i * tileVerts + (tileVerts - 1);
};

const edgeWorldCoord = (
  side: PcgSeamSide,
  i: number,
  coord: PcgFieldTileCoord,
  cfg: PcgTileConfig,
): number => {
  const base = side === 'north' || side === 'south' ? coord.tx : coord.tz;
  return pcgNormZero((base * cfg.tileCells + i) * cfg.cellSize);
};

const cavePortalAtEdge = (
  caves: readonly PcgCaveEmission[],
  wx: number,
  wz: number,
): string | null => {
  for (const c of caves) {
    const dEnt = Math.hypot(wx - c.entrance[0], wz - c.entrance[2]);
    if (dEnt <= c.radius + 1e-4) return c.id;
    if (c.exit && Math.hypot(wx - c.exit[0], wz - c.exit[2]) <= c.radius + 1e-4) return c.id;
  }
  return null;
};

const seamWorldPoint = (
  side: PcgSeamSide,
  i: number,
  coord: PcgFieldTileCoord,
  cfg: PcgTileConfig,
): readonly [number, number] => {
  const span = cfg.tileCells * cfg.cellSize;
  const edge = edgeWorldCoord(side, i, coord, cfg);
  if (side === 'west') return [coord.tx * span, edge];
  if (side === 'east') return [(coord.tx + 1) * span, edge];
  if (side === 'north') return [edge, coord.tz * span];
  return [edge, (coord.tz + 1) * span];
};

const isNavigableEdge = (occ: number): boolean =>
  ((occ & PCG_OCCUPANCY_FLAGS.WATER) === 0 || (occ & PCG_OCCUPANCY_FLAGS.BRIDGE) !== 0) &&
  (occ & PCG_OCCUPANCY_FLAGS.PARCEL) === 0;

const buildSeamSide = (
  side: PcgSeamSide,
  coord: PcgFieldTileCoord,
  cfg: PcgTileConfig,
  heights: Float32Array,
  waterLevels: Float32Array,
  occupancy: Uint8Array,
  caves: readonly PcgCaveEmission[],
): { readonly seam: PcgCollisionSeam; readonly portals: PcgNavPortal[] } => {
  const tileVerts = cfg.tileCells + 1;
  const edgeH = new Float32Array(tileVerts);
  const edgeW = new Float32Array(tileVerts);
  const edgeO = new Uint8Array(tileVerts);
  const portals: PcgNavPortal[] = [];
  let start = -1;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxWater = -Infinity;
  let bridge = false;
  let caveId: string | null = null;
  const flush = (end: number): void => {
    portals.push({
      side,
      startIdx: start,
      endIdx: end,
      startCoord: edgeWorldCoord(side, start, coord, cfg),
      endCoord: edgeWorldCoord(side, end, coord, cfg),
      minY,
      maxY,
      waterLevel: maxWater,
      onBridge: bridge,
      caveId,
    });
    start = -1;
    minY = Infinity;
    maxY = -Infinity;
    maxWater = -Infinity;
    bridge = false;
    caveId = null;
  };
  for (let i = 0; i < tileVerts; i += 1) {
    const idx = edgeSampleIndex(side, i, tileVerts);
    const h = heights[idx]!;
    const w = waterLevels[idx]!;
    // Strip tile-owned vegetation markers so collision seams compare shared surface state identically.
    const occ = occupancy[idx]! & ~PCG_OCCUPANCY_FLAGS.VEGETATION;
    edgeH[i] = h;
    edgeW[i] = w;
    edgeO[i] = occ;
    if (!isNavigableEdge(occ)) {
      if (start >= 0) flush(i - 1);
      continue;
    }
    const [wx, wz] = seamWorldPoint(side, i, coord, cfg);
    const hasCave = (occ & PCG_OCCUPANCY_FLAGS.CAVE_PORTAL) !== 0;
    if (start < 0) start = i;
    minY = Math.min(minY, h);
    maxY = Math.max(maxY, h);
    maxWater = Math.max(maxWater, w);
    bridge = bridge || (occ & PCG_OCCUPANCY_FLAGS.BRIDGE) !== 0;
    if (hasCave && !caveId) caveId = cavePortalAtEdge(caves, wx, wz);
  }
  if (start >= 0) flush(tileVerts - 1);
  const digest = pcgSha256Hex(
    new TextEncoder().encode(
      `${digestCanonical([...edgeH])}|${digestCanonical([...edgeW])}|${digestCanonical([...edgeO])}`,
    ),
  );
  return {
    seam: { side, heights: edgeH, waterLevels: edgeW, occupancy: edgeO, digest },
    portals,
  };
};

/** Derives exact seam-matching collision profiles and navigable portals for all 4 tile edges. */
export const buildNavPortalsAndSeams = (
  coord: PcgFieldTileCoord,
  cfg: PcgTileConfig,
  heights: Float32Array,
  waterLevels: Float32Array,
  occupancy: Uint8Array,
  caves: readonly PcgCaveEmission[],
): {
  readonly portals: readonly PcgNavPortal[];
  readonly seams: Readonly<Record<PcgSeamSide, PcgCollisionSeam>>;
} => {
  const portals: PcgNavPortal[] = [];
  const seams = {} as Record<PcgSeamSide, PcgCollisionSeam>;
  for (const side of SEAM_SIDES) {
    const built = buildSeamSide(side, coord, cfg, heights, waterLevels, occupancy, caves);
    seams[side] = built.seam;
    portals.push(...built.portals);
  }
  return { portals, seams };
};
