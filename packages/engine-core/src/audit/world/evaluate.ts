import { WORLD_HEIGHT_LIMIT } from '../../project/world/limits';
import { gradeForAudit, round2, type AuditQualityGrade } from '@ashfox/internal-contracts';
import {
  WORLD_BIOME_IDS,
  type WorldCompiledPlacement,
  type WorldHeightfield,
  type WorldProduct,
} from '../../compiler/world/contract';
import { findBridgeDeckAt } from '../../compiler/world/bridgeDeck';
import { placementCorners } from '../../compiler/world/footprint';
import { measureRoadTerrainSlope, sampleGridBilinear } from '../../compiler/world/noise';
import { createScatterPolicies } from '../../compiler/world/scatterPolicy';
import { auditVillageSettlements } from '../../compiler/world/village';
import {
  createStreetTreeObstacleIndex,
  scatterStreetObstacle,
} from '../../compiler/world/village/streetTreeObstacles';
import type { WorldGltfBundle } from '../../export/targets/gltf/world/worldGltf';
import { checkChunkDrawBudget } from './drawBudget';
import {
  checkCaveMetadata,
  checkTerrainWatertightness,
  checkWorldChunkByteBudget,
  checkWorldQuantAndDraws,
} from './chunkPerf';
import {
  collectCivilAuditGates,
  createCivilPathQueries,
  type CivilAuditGateId,
} from './civilAudit';
import { checkNavGrounding, checkRoadCrossings } from './navigation';
import { collectSettlementHardGates, type SettlementAuditGateId } from './settlementGates';

import { placementViolations } from '../../compiler/world/placementFacts';
type WorldAuditGateId =
  | 'block_placement'
  | 'pad_clearance'
  | 'road_slope'
  | 'scatter_avoidance'
  | 'height_integrity'
  | 'chunk_draw_budget'
  | 'chunk_vertex_budget'
  | 'chunk_quantization_meshopt'
  | 'chunk_byte_budget'
  | 'cave_metadata'
  | 'terrain_watertightness'
  | 'relief_contrast'
  | 'slope_material_contrast'
  | 'landmark_sightline'
  | 'zone_safety'
  | 'road_crossing'
  | 'nav_grounding'
  | 'village_walkability'
  | SettlementAuditGateId
  | CivilAuditGateId;

interface WorldAuditSuggestedFix {
  readonly target: string;
  readonly field: 'elevation' | 'at';
  readonly delta: number;
}

interface WorldAuditGateResult {
  readonly id: WorldAuditGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
  readonly suggestedFix?: WorldAuditSuggestedFix;
}

const WORLD_AUDIT_SCHEMA_VERSION = 1;

export interface WorldAuditReport {
  readonly schemaVersion: typeof WORLD_AUDIT_SCHEMA_VERSION;
  readonly worldId: string;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hardGates: readonly WorldAuditGateResult[];
  readonly unverifiedGates: readonly {
    readonly id: WorldAuditGateId;
    readonly message: string;
  }[];
  readonly metrics: {
    readonly maxPadClearanceDelta: number;
    readonly maxRoadSlopeRatio: number;
    readonly scatterViolations: number;
    readonly nonFiniteHeights: number;
    readonly spikeCount: number;
    readonly maxChunkDrawCalls: number;
    readonly maxChunkLod0Vertices: number;
    readonly maxChunkGlbBytes: number;
    readonly horizonDrawCalls: number;
    readonly reliefRangeM: number;
    readonly unbridgedCrossings: number;
    readonly landmarkOcclusions: number;
    readonly nightLightCount: number;
    readonly navNodeCount: number;
    readonly zoneSafetyIssues: number;
  };
}

const PAD_TOLERANCE_M = 0.05;
/** Single terrain primitive per chunk LOD (u16 on 64m chunks, u32 on >=128m chunks). */
const MAX_CHUNK_PRIMITIVE_VERTICES = 262144;

const placementClearanceDelta = (p: WorldCompiledPlacement, product: WorldProduct): number => {
  const hf = product.heightfield;
  const corners: readonly (readonly [number, number])[] = [
    [p.position[0], p.position[2]],
    ...placementCorners(p),
  ];
  let maxDelta = 0;
  for (const [sx, sz] of corners) {
    const h = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, sx, sz);
    maxDelta = Math.max(maxDelta, Math.abs(h - p.padElevation));
  }
  return maxDelta;
};

const checkPadClearance = (product: WorldProduct) => {
  let maxDelta = 0;
  const bad: string[] = [];
  for (const s of product.settlements) {
    for (const p of s.placements) {
      const delta = placementClearanceDelta(p, product);
      maxDelta = Math.max(maxDelta, delta);
      if (delta > PAD_TOLERANCE_M) bad.push(`${s.name}.${p.alias}`);
    }
  }
  return {
    maxDelta: round2(maxDelta),
    gate: {
      id: 'pad_clearance' as const,
      passed: bad.length === 0,
      message:
        bad.length === 0
          ? `All placed structures sit within <= ${PAD_TOLERANCE_M}m pad clearance (max ${round2(maxDelta)}m).`
          : `Detected ${bad.length} placement(s) exceeding ${PAD_TOLERANCE_M}m pad clearance.`,
      targets: bad,
    },
  };
};

const checkRoadSlopes = (
  product: WorldProduct,
  sampleTunnel: ReturnType<typeof createCivilPathQueries>['sampleTunnel'],
) => {
  const hf = product.heightfield;
  const bad: string[] = [];
  let maxRatio = 0;
  const skipDeck = (x: number, z: number) => Boolean(findBridgeDeckAt(product.bridges, x, z));
  for (const r of product.roads) {
    if (r.routeKind === 'ferry') continue;
    const slope = measureRoadTerrainSlope(
      r.points,
      r.maxSlopeLimit,
      hf.heights,
      hf.riverMask,
      hf.gridSize,
      hf.size,
      skipDeck,
      sampleTunnel,
    );
    maxRatio = Math.max(maxRatio, slope);
    if (slope > r.maxSlopeLimit + 1e-4) bad.push(r.name);
  }
  return {
    maxRatio: round2(maxRatio),
    gate: {
      id: 'road_slope' as const,
      passed: bad.length === 0,
      message:
        bad.length === 0
          ? `All roads/routes satisfy declared max_slope limits (peak ${round2(maxRatio)}).`
          : `Roads exceeding max_slope: ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

const checkScatterAvoidance = (product: WorldProduct) => {
  let violations = 0;
  const bad = new Set<string>();
  const reasons = new Set<string>();
  const policyFor = createScatterPolicies(product);
  const policies = new Map(product.source.scatters.map((rule) => [rule.name, policyFor(rule)]));
  const streetObstacles = createStreetTreeObstacleIndex(product.fixtures);
  const obstacles = product.scatters.map((inst) => scatterStreetObstacle(inst));
  for (let i = 0; i < obstacles.length; i += 1) {
    streetObstacles.add(obstacles[i]!, i);
  }
  for (let i = 0; i < product.scatters.length; i += 1) {
    const inst = product.scatters[i]!;
    const reason =
      policies.get(inst.scatterName)?.exclusionAt(inst.position[0], inst.position[2], inst.asset) ??
      (streetObstacles.hits(obstacles[i]!, i) ? 'inter-scatter street crown clearance' : null);
    if (reason) {
      violations += 1;
      bad.add(inst.scatterName);
      reasons.add(`${inst.scatterName} (${reason})`);
    }
  }
  return {
    violations,
    gate: {
      id: 'scatter_avoidance' as const,
      passed: violations === 0,
      message:
        violations === 0
          ? 'All scatter instances satisfy mandatory clearance and authored avoidance rules.'
          : `Detected ${violations} scatter overlap violation(s): ${[...reasons].sort().join(', ')}.`,
      targets: [...bad].sort(),
    },
  };
};

const HEIGHT_NEIGHBOR_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

const isHeightSpike = (hf: WorldHeightfield, x: number, z: number, threshold: number): boolean => {
  const { gridSize, heights } = hf;
  const height = heights[z * gridSize + x]!;
  if (!Number.isFinite(height)) return false;
  let sum = 0;
  let count = 0;
  // At boundaries, use only in-bounds cardinal neighbors (one-sided stencil).
  // Exclude non-finite neighbors; without any finite neighbor there is no spike measurement.
  for (const [dx, dz] of HEIGHT_NEIGHBOR_OFFSETS) {
    const nx = x + dx;
    const nz = z + dz;
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const neighbor = heights[nz * gridSize + nx]!;
    if (!Number.isFinite(neighbor)) continue;
    sum += neighbor;
    count += 1;
  }
  return count > 0 && Math.abs(height - sum / count) > threshold;
};

const checkHeightIntegrity = (product: WorldProduct) => {
  const hf = product.heightfield;
  let [nonFinite, spikes] = [0, 0];
  const spikeThreshold = Math.max(45, hf.cellSize * 12);
  for (let i = 0; i < hf.gridSize * hf.gridSize; i += 1) {
    if (!Number.isFinite(hf.heights[i])) nonFinite += 1;
  }
  for (let z = 0; z < hf.gridSize; z += 1) {
    for (let x = 0; x < hf.gridSize; x += 1) {
      if (isHeightSpike(hf, x, z, spikeThreshold)) spikes += 1;
    }
  }
  return {
    nonFinite,
    spikes,
    gate: {
      id: 'height_integrity' as const,
      passed: nonFinite === 0 && spikes === 0,
      message:
        nonFinite === 0 && spikes === 0
          ? 'Heightfield has 0 NaNs/Infinities and 0 extreme needle spikes.'
          : `Detected ${nonFinite} non-finite cell(s) and ${spikes} spike(s).`,
      targets: nonFinite > 0 || spikes > 0 ? ['heightfield'] : [],
    },
  };
};

const checkChunkVertexBudget = (bundle: WorldGltfBundle | undefined) => {
  let maxLod0 = 0;
  const bad: string[] = [];
  for (const c of bundle?.chunks ?? []) {
    maxLod0 = Math.max(maxLod0, c.lodVertices[0]);
    if (c.lodVertices.some((v) => v > MAX_CHUNK_PRIMITIVE_VERTICES)) bad.push(c.glbPath);
  }
  return {
    maxLod0,
    gate: {
      id: 'chunk_vertex_budget' as const,
      passed: bad.length === 0,
      message: !bundle
        ? 'Chunk vertex budget not evaluated (no GLTF bundle supplied).'
        : bad.length === 0
          ? `All chunk terrain primitives within <= ${MAX_CHUNK_PRIMITIVE_VERTICES} vertices (LOD0 peak ${maxLod0}).`
          : `Terrain primitive exceeds ${MAX_CHUNK_PRIMITIVE_VERTICES} vertices on ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

const checkReliefContrast = (product: WorldProduct) => {
  const hf = product.heightfield;
  const range = round2(hf.heightMax - hf.seaLevel);
  let [landCells, gentleCells, steepCells] = [0, 0, 0];
  for (let i = 0; i < hf.heights.length; i += 1) {
    if (hf.heights[i]! <= hf.seaLevel) continue;
    landCells += 1;
    if (hf.normals[i * 3 + 1]! >= 0.7) gentleCells += 1;
    else steepCells += 1;
  }
  const gentleRatio = landCells > 0 ? gentleCells / landCells : 0;
  const steepRatio = landCells > 0 ? steepCells / landCells : 0;
  const passed =
    range >= Math.min(20, hf.size * 0.12) &&
    gentleRatio >= (hf.size <= 128 ? 0.01 : 0.04) &&
    (steepRatio >= 0.02 || range >= 25);
  const message = passed
    ? `Relief contrast balanced (${range}m peak, ${Math.round(gentleRatio * 100)}% gentle / ${Math.round(steepRatio * 100)}% steep).`
    : `Insufficient relief or silhouette contrast (${range}m peak).`;
  return {
    range,
    gate: { id: 'relief_contrast' as const, passed, message, targets: passed ? [] : ['terrain'] },
  };
};

const checkSlopeMaterialContrast = (product: WorldProduct) => {
  const hf = product.heightfield;
  let [rockCount, capCount] = [0, 0];
  for (let i = 0; i < hf.biomes.length; i += 1) {
    if (hf.heights[i]! <= hf.seaLevel) continue;
    const b = WORLD_BIOME_IDS[hf.biomes[i]!];
    const ny = hf.normals[i * 3 + 1]!;
    if ((b === 'alpine_rock' || b === 'volcanic_basalt') && ny < 0.85) rockCount += 1;
    else if (ny >= 0.72) capCount += 1;
  }
  const passed = capCount > 0 && (rockCount > 0 || hf.heightMax - hf.seaLevel < 30);
  return {
    id: 'slope_material_contrast' as const,
    passed,
    message: passed
      ? `Slope-driven material contrast verified (${capCount} cap cells vs ${rockCount} cliff strata cells).`
      : 'Terrain lacks cap vs rock cliff material separation.',
    targets: passed ? [] : ['splatmap'],
  };
};

const landmarkRepair = (sightlines: WorldProduct['landmarks'][number]['sightlines']) => {
  let count = 0;
  let delta: number | null = 0;
  for (const sightline of sightlines) {
    if (sightline.visible) continue;
    count++;
    const required = sightline.requiredElevationDelta;
    delta = delta === null || required === null ? null : Math.max(delta, required);
  }
  return { count, delta };
};

const checkLandmarkSightlines = (product: WorldProduct) => {
  let occlusions = 0;
  const bad: string[] = [];
  let suggestedFix: WorldAuditSuggestedFix | undefined;
  const infeasible: string[] = [];
  for (const lm of product.landmarks) {
    const { count, delta } = landmarkRepair(lm.sightlines);
    occlusions += count;
    if (count === 0) continue;
    bad.push(lm.name);
    if (delta === null) {
      infeasible.push(lm.name);
      continue;
    }
    if (!suggestedFix || delta > suggestedFix.delta)
      suggestedFix = { target: lm.name, field: 'elevation', delta };
  }
  const explanation = infeasible.length
    ? ` Raising elevation to the ${WORLD_HEIGHT_LIMIT} m limit cannot clear ${infeasible.join(', ')}.`
    : '';
  const message =
    occlusions === 0
      ? `All declared landmark sightlines clear (${product.landmarks.length} landmark(s)).`
      : `${occlusions} landmark sightline(s) occluded: ${bad.join(', ')}.${explanation}`;
  return {
    occlusions,
    gate: {
      id: 'landmark_sightline' as const,
      passed: occlusions === 0,
      message,
      targets: bad,
      ...(suggestedFix ? { suggestedFix } : {}),
    },
  };
};

const checkZoneSafety = (product: WorldProduct) => {
  const bad: string[] = [];
  for (const z of product.zones) {
    const emptyEnc = z.encounter && z.encounter.entries.length > 0 && z.spawnPoints.length === 0;
    if (z.safeZoneConflict || z.unwalkablePatrolPoints > 0 || emptyEnc) bad.push(z.name);
  }
  const issues = bad.length;
  const message =
    issues === 0
      ? `All ${product.zones.length} gameplay zone(s) pass safe_zone, patrol, and spawn grounding checks.`
      : `Detected ${issues} zone safety/grounding violation(s): ${bad.join(', ')}.`;
  return {
    issues,
    gate: { id: 'zone_safety' as const, passed: issues === 0, message, targets: bad },
  };
};

const checkVillageWalkability = (product: WorldProduct): WorldAuditGateResult => {
  const res = auditVillageSettlements(product);
  const count = product.settlements.filter((s) => s.village !== undefined).length;
  return {
    id: 'village_walkability',
    passed: res.passed,
    message: res.passed
      ? `All ${count} declarative village(s) pass contour terrace, plinth, dressing, and entrance checks.`
      : `Detected ${res.issues.length} village integrity/walkability issue(s): ${res.issues.join(', ')}.`,
    targets: res.issues,
  };
};

const checkPlacements = (world: WorldProduct): WorldAuditGateResult => {
  const targets = placementViolations(world);
  return {
    id: 'block_placement',
    passed: !targets.length,
    message: targets.length ? targets.join(', ') : 'Placements occupy supported cells.',
    targets,
  };
};
const collectWorldGates = (product: WorldProduct, bundle?: WorldGltfBundle) => {
  const civilQueries = createCivilPathQueries(product);
  const pad = checkPadClearance(product);
  const road = checkRoadSlopes(product, civilQueries.sampleTunnel);
  const scatter = checkScatterAvoidance(product);
  const integrity = checkHeightIntegrity(product);
  const budget = checkChunkDrawBudget(product, bundle);
  const vertexBudget = checkChunkVertexBudget(bundle);
  const quantDraws = checkWorldQuantAndDraws(bundle);
  const byteBudget = checkWorldChunkByteBudget(bundle);
  const relief = checkReliefContrast(product);
  const los = checkLandmarkSightlines(product);
  const zoneSafe = checkZoneSafety(product);
  const crossing = checkRoadCrossings(product);
  const hardGates = [
    checkPlacements(product),
    pad.gate,
    road.gate,
    scatter.gate,
    integrity.gate,
    budget.gate,
    vertexBudget.gate,
    quantDraws.gate,
    byteBudget.gate,
    checkCaveMetadata(product),
    ...(bundle ? [checkTerrainWatertightness(product, bundle)] : []),
    relief.gate,
    checkSlopeMaterialContrast(product),
    los.gate,
    zoneSafe.gate,
    crossing.gate,
    checkNavGrounding(product),
    checkVillageWalkability(product),
    ...collectSettlementHardGates(product),
    ...collectCivilAuditGates(product, civilQueries),
  ];
  const metrics = {
    maxPadClearanceDelta: pad.maxDelta,
    maxRoadSlopeRatio: road.maxRatio,
    scatterViolations: scatter.violations,
    nonFiniteHeights: integrity.nonFinite,
    spikeCount: integrity.spikes,
    maxChunkDrawCalls: budget.maxChunkDrawCalls,
    maxChunkLod0Vertices: vertexBudget.maxLod0,
    maxChunkGlbBytes: byteBudget.maxChunkGlbBytes,
    horizonDrawCalls: budget.horizonDrawCalls,
    reliefRangeM: relief.range,
    unbridgedCrossings: crossing.unbridged,
    landmarkOcclusions: los.occlusions,
    nightLightCount: product.worldState.nightLights.length,
    navNodeCount: product.navGraph.nodes.length,
    zoneSafetyIssues: zoneSafe.issues,
  };
  return { hardGates, metrics };
};

/** Evaluates compiled world geometry, visual craft contrast, landmarks, zones, settlements, and budgets. */
export const evaluateWorldAudit = (
  product: WorldProduct,
  bundle?: WorldGltfBundle,
): WorldAuditReport => {
  const { hardGates, metrics } = collectWorldGates(product, bundle);
  const score = Math.round((hardGates.filter((g) => g.passed).length / hardGates.length) * 100);
  const passed = hardGates.every((g) => g.passed);
  return {
    schemaVersion: WORLD_AUDIT_SCHEMA_VERSION,
    worldId: product.id,
    passed,
    score,
    grade: gradeForAudit(passed, score, passed),
    hardGates,
    unverifiedGates: bundle
      ? []
      : [
          {
            id: 'terrain_watertightness',
            message: 'Terrain mesh topology was not verified because no GLTF bundle was supplied.',
          },
        ],
    metrics,
  };
};
