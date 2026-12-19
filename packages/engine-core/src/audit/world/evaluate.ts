import { WORLD_HEIGHT_LIMIT } from '../../project/world/limits';
import { gradeForAudit, round2, type AuditQualityGrade } from '@ashfox/internal-contracts';
import { type WorldProduct } from '../../compiler/world/contract';
import { findBridgeDeckAt } from '../../compiler/world/bridgeDeck';
import { padClearanceDelta } from '../../compiler/world/placement';
import { measureRoadTerrainSlope } from '../../compiler/world/noise';
import { createScatterPolicies } from '../../compiler/world/scatterPolicy';
import {
  auditGatehouseRoadContinuity,
  auditRetainingWallWalkability,
  auditSkylineHierarchy,
  auditStreetFrontageAlignment,
  auditVillageSettlements,
  auditZeroParcelOverlap,
  type SettlementGateAuditResult,
} from '../../compiler/world/village';
import {
  createStreetTreeObstacleIndex,
  scatterStreetObstacle,
} from '../../compiler/world/village/streetTreeObstacles';
import { isTerrainWalkable, navSurfaceY } from '../../compiler/world/walkability';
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
import { collectVillageLifeGates, type VillageLifeGateId } from './villageLife';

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
  | 'street_frontage_alignment'
  | 'zero_parcel_overlap'
  | 'gatehouse_road_continuity'
  | 'retaining_wall_step_walkability'
  | 'skyline_hierarchy'
  | VillageLifeGateId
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

const PAD_TOLERANCE_M = 0;
/** Single terrain primitive per chunk LOD (u16 on 64m chunks, u32 on >=128m chunks). */
const MAX_CHUNK_PRIMITIVE_VERTICES = 262144;

const worldGate = (
  id: WorldAuditGateId,
  passed: boolean,
  message: string,
  targets: readonly string[] = [],
  suggestedFix?: WorldAuditSuggestedFix,
): WorldAuditGateResult => ({
  id,
  passed,
  message,
  targets,
  ...(suggestedFix ? { suggestedFix } : {}),
});

const checkPadClearance = (product: WorldProduct) => {
  let maxDelta = 0;
  const bad: string[] = [];
  for (const s of product.settlements) {
    for (const p of s.placements) {
      const delta = padClearanceDelta(product.heightfield, p);
      maxDelta = Math.max(maxDelta, delta);
      if (delta > PAD_TOLERANCE_M) bad.push(`${s.name}.${p.alias}`);
    }
  }
  return {
    maxDelta: round2(maxDelta),
    gate: worldGate(
      'pad_clearance',
      bad.length === 0,
      bad.length === 0
        ? `All placed structures sit within <= ${PAD_TOLERANCE_M}m pad clearance (max ${round2(maxDelta)}m).`
        : `Detected ${bad.length} placement(s) exceeding ${PAD_TOLERANCE_M}m pad clearance.`,
      bad,
    ),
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
    gate: worldGate(
      'road_slope',
      bad.length === 0,
      bad.length === 0
        ? `All roads/routes satisfy declared max_slope limits (peak ${round2(maxRatio)}).`
        : `Roads exceeding max_slope: ${bad.join(', ')}.`,
      bad,
    ),
  };
};

const checkScatterAvoidance = (product: WorldProduct) => {
  let violations = 0;
  const bad = new Set<string>();
  const reasons = new Set<string>();
  const policyFor = createScatterPolicies({
    ...product,
    treeSpecies: Object.keys(product.trees ?? {}),
  });
  const policies = new Map(product.source.scatters.map((rule) => [rule.name, policyFor(rule)]));
  const streetObstacles = createStreetTreeObstacleIndex(product.fixtures, product.growth);
  const obstacles = product.scatters.map((inst) => scatterStreetObstacle(inst));
  for (let i = 0; i < obstacles.length; i += 1) streetObstacles.add(obstacles[i]!, i);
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
    gate: worldGate(
      'scatter_avoidance',
      violations === 0,
      violations === 0
        ? 'All scatter instances satisfy mandatory clearance and authored avoidance rules.'
        : `Detected ${violations} scatter overlap violation(s): ${[...reasons].sort().join(', ')}.`,
      [...bad].sort(),
    ),
  };
};

const HEIGHT_NEIGHBOR_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

const checkHeightIntegrity = (product: WorldProduct) => {
  const { gridSize, heights, cellSize } = product.heightfield;
  let [nonFinite, spikes] = [0, 0];
  const spikeThreshold = Math.max(45, cellSize * 12);
  for (let z = 0; z < gridSize; z += 1) {
    for (let x = 0; x < gridSize; x += 1) {
      const h = heights[z * gridSize + x]!;
      if (!Number.isFinite(h)) {
        nonFinite += 1;
        continue;
      }
      let [sum, count] = [0, 0];
      for (const [dx, dz] of HEIGHT_NEIGHBOR_OFFSETS) {
        const [nx, nz] = [x + dx, z + dz];
        if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
        const neighbor = heights[nz * gridSize + nx]!;
        if (Number.isFinite(neighbor)) {
          sum += neighbor;
          count += 1;
        }
      }
      if (count > 0 && Math.abs(h - sum / count) > spikeThreshold) spikes += 1;
    }
  }
  const passed = nonFinite === 0 && spikes === 0;
  return {
    nonFinite,
    spikes,
    gate: worldGate(
      'height_integrity',
      passed,
      passed
        ? 'Heightfield has 0 NaNs/Infinities and 0 extreme needle spikes.'
        : `Detected ${nonFinite} non-finite cell(s) and ${spikes} spike(s).`,
      passed ? [] : ['heightfield'],
    ),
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
    gate: worldGate(
      'chunk_vertex_budget',
      bad.length === 0,
      !bundle
        ? 'Chunk vertex budget not evaluated (no GLTF bundle supplied).'
        : bad.length === 0
          ? `All chunk terrain primitives within <= ${MAX_CHUNK_PRIMITIVE_VERTICES} vertices (LOD0 peak ${maxLod0}).`
          : `Terrain primitive exceeds ${MAX_CHUNK_PRIMITIVE_VERTICES} vertices on ${bad.join(', ')}.`,
      bad,
    ),
  };
};

const checkTerrainContrast = (product: WorldProduct) => {
  const hf = product.heightfield;
  const range = round2(hf.heightMax - hf.seaLevel);
  let [landCells, gentleCells, steepCells, rockCount, capCount] = [0, 0, 0, 0, 0];
  for (let i = 0; i < hf.heights.length; i += 1) {
    if (hf.heights[i]! <= hf.seaLevel) continue;
    landCells += 1;
    const ny = hf.normals[i * 3 + 1]!;
    if (ny >= 0.7) gentleCells += 1;
    else steepCells += 1;
    if (i >= hf.biomes.length) continue;
    const splat = hf.biomeProfiles[hf.biomes[i]!]!.splat;
    if (splat === 'rock' && ny < 0.85) rockCount += 1;
    else if (ny >= 0.72) capCount += 1;
  }
  const gentleRatio = landCells > 0 ? gentleCells / landCells : 0;
  const steepRatio = landCells > 0 ? steepCells / landCells : 0;
  const reliefOk =
    range >= Math.min(20, hf.size * 0.12) &&
    gentleRatio >= (hf.size <= 128 ? 0.01 : 0.04) &&
    (steepRatio >= 0.02 || range >= 25);
  const slopeOk = capCount > 0 && (rockCount > 0 || hf.heightMax - hf.seaLevel < 30);
  return {
    range,
    reliefGate: worldGate(
      'relief_contrast',
      reliefOk,
      reliefOk
        ? `Relief contrast balanced (${range}m peak, ${Math.round(gentleRatio * 100)}% gentle / ${Math.round(steepRatio * 100)}% steep).`
        : `Insufficient relief or silhouette contrast (${range}m peak).`,
      reliefOk ? [] : ['terrain'],
    ),
    slopeGate: worldGate(
      'slope_material_contrast',
      slopeOk,
      slopeOk
        ? `Slope-driven material contrast verified (${capCount} cap cells vs ${rockCount} cliff strata cells).`
        : 'Terrain lacks cap vs rock cliff material separation.',
      slopeOk ? [] : ['splatmap'],
    ),
  };
};

const checkLandmarkSightlines = (product: WorldProduct) => {
  let occlusions = 0;
  const bad: string[] = [];
  let suggestedFix: WorldAuditSuggestedFix | undefined;
  const infeasible: string[] = [];
  for (const lm of product.landmarks) {
    let count = 0;
    let delta: number | null = 0;
    for (const sightline of lm.sightlines) {
      if (sightline.visible) continue;
      count += 1;
      const required = sightline.requiredElevationDelta;
      delta = delta === null || required === null ? null : Math.max(delta, required);
    }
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
    gate: worldGate('landmark_sightline', occlusions === 0, message, bad, suggestedFix),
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

const checkNavGrounding = (product: WorldProduct): WorldAuditGateResult => {
  const ids = new Set(product.navGraph.nodes.map((n) => n.id));
  const ferries = new Set(product.roads.filter((r) => r.routeKind === 'ferry').map((r) => r.name));
  const bad = [
    ...product.landmarks.map((lm) => `landmark:${lm.name}`).filter((id) => !ids.has(id)),
    ...product.zones.map((z) => `zone:${z.name}`).filter((id) => !ids.has(id)),
    ...product.navGraph.nodes
      .filter((n) => {
        if (n.kind === 'cave') return false;
        if (n.kind === 'junction' && ferries.has(n.id.split(':')[1] ?? '')) return false;
        const [x, y, z] = n.position;
        return !isTerrainWalkable(product, x, z) || Math.abs(y - navSurfaceY(product, x, z)) > 0.05;
      })
      .map((n) => n.id),
  ];
  return worldGate(
    'nav_grounding',
    bad.length === 0,
    bad.length === 0
      ? `All ${product.navGraph.nodes.length} nav node(s) are grounded on walkable surface.`
      : `Detected ${bad.length} unreachable or ungrounded nav target(s): ${bad.join(', ')}.`,
    bad,
  );
};

const SETTLEMENT_GATES: ReadonlyArray<
  readonly [WorldAuditGateId, (p: WorldProduct) => SettlementGateAuditResult, string, string]
> = [
  [
    'street_frontage_alignment',
    auditStreetFrontageAlignment,
    'All synthesized settlement buildings align cleanly with street frontages.',
    'Street frontage alignment violation(s)',
  ],
  [
    'zero_parcel_overlap',
    auditZeroParcelOverlap,
    'Zero parcel or building footprint overlaps detected.',
    'Parcel/building overlap violation(s)',
  ],
  [
    'gatehouse_road_continuity',
    auditGatehouseRoadContinuity,
    'All fortified gatehouses straddle incoming roads with zero wall collisions.',
    'Gatehouse road continuity issue(s)',
  ],
  [
    'retaining_wall_step_walkability',
    auditRetainingWallWalkability,
    'All stepped streets and masonry retaining walls satisfy walkability checks.',
    'Retaining wall/stepped street issue(s)',
  ],
  [
    'skyline_hierarchy',
    auditSkylineHierarchy,
    'Settlement vertical massing maintains rising skyline pyramid hierarchy.',
    'Skyline hierarchy issue(s)',
  ],
];

/** Evaluates compiled world geometry, visual craft contrast, landmarks, zones, settlements, and budgets. */
export const evaluateWorldAudit = (
  product: WorldProduct,
  bundle?: WorldGltfBundle,
): WorldAuditReport => {
  const civilQueries = createCivilPathQueries(product);
  const pad = checkPadClearance(product);
  const road = checkRoadSlopes(product, civilQueries.sampleTunnel);
  const scatter = checkScatterAvoidance(product);
  const integrity = checkHeightIntegrity(product);
  const budget = checkChunkDrawBudget(product, bundle);
  const vertexBudget = checkChunkVertexBudget(bundle);
  const quantDraws = checkWorldQuantAndDraws(bundle);
  const byteBudget = checkWorldChunkByteBudget(bundle);
  const contrast = checkTerrainContrast(product);
  const los = checkLandmarkSightlines(product);
  const zoneSafe = checkZoneSafety(product);
  const badCrossings = product.crossings.filter((c) => !c.bridged);
  const crossingGate = worldGate(
    'road_crossing',
    badCrossings.length === 0,
    badCrossings.length === 0
      ? `All ${product.crossings.length} road/water crossing(s) are spanned by a bridge deck.`
      : `Detected ${badCrossings.length} unbridged road/water crossing(s): ${badCrossings
          .map((c) => `${c.roadName} over ${c.riverId}`)
          .join(', ')}. Declare a bridge on the road or reroute it.`,
    badCrossings.map((c) => c.id),
  );
  const placementTargets = placementViolations(product);
  const villageAudit = auditVillageSettlements(product);
  const villageCount = product.settlements.filter((s) => s.village !== undefined).length;
  const hardGates: WorldAuditGateResult[] = [
    worldGate(
      'block_placement',
      !placementTargets.length,
      placementTargets.length ? placementTargets.join(', ') : 'Placements occupy supported cells.',
      placementTargets,
    ),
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
    contrast.reliefGate,
    contrast.slopeGate,
    los.gate,
    zoneSafe.gate,
    crossingGate,
    checkNavGrounding(product),
    worldGate(
      'village_walkability',
      villageAudit.passed,
      villageAudit.passed
        ? `All ${villageCount} declarative village(s) pass contour terrace, plinth, dressing, and entrance checks.`
        : `Detected ${villageAudit.issues.length} village integrity/walkability issue(s): ${villageAudit.issues.join(', ')}.`,
      villageAudit.issues,
    ),
    ...SETTLEMENT_GATES.map(([id, run, okMsg, failLabel]) => {
      const res = run(product);
      return worldGate(
        id,
        res.passed,
        res.passed ? okMsg : `${failLabel}: ${res.issues.join(', ')}.`,
        res.issues,
      );
    }),
    ...collectVillageLifeGates(product),
    ...collectCivilAuditGates(product, civilQueries),
  ];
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
    metrics: {
      maxPadClearanceDelta: pad.maxDelta,
      maxRoadSlopeRatio: road.maxRatio,
      scatterViolations: scatter.violations,
      nonFiniteHeights: integrity.nonFinite,
      spikeCount: integrity.spikes,
      maxChunkDrawCalls: budget.maxChunkDrawCalls,
      maxChunkLod0Vertices: vertexBudget.maxLod0,
      maxChunkGlbBytes: byteBudget.maxChunkGlbBytes,
      horizonDrawCalls: budget.horizonDrawCalls,
      reliefRangeM: contrast.range,
      unbridgedCrossings: badCrossings.length,
      landmarkOcclusions: los.occlusions,
      nightLightCount: product.worldState.nightLights.length,
      navNodeCount: product.navGraph.nodes.length,
      zoneSafetyIssues: zoneSafe.issues,
    },
  };
};
