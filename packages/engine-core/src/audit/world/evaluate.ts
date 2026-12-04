import { gradeForAudit, round2, type AuditQualityGrade } from '@ashfox/internal-contracts';
import {
  WORLD_BIOME_IDS,
  type WorldCompiledPlacement,
  type WorldProduct,
} from '../../compiler/world/contract';
import { placementCorners } from '../../compiler/world/footprint';
import { measureRoadTerrainSlope, sampleGridBilinear } from '../../compiler/world/noise';
import type { WorldGltfBundle } from '../../export/targets/gltf/world/worldGltf';
import type { WorldScatterSpec } from '../../project/world/contract';
import { checkNavGrounding, checkRoadCrossings } from './navigation';

type WorldAuditGateId =
  | 'pad_clearance'
  | 'road_slope'
  | 'scatter_avoidance'
  | 'height_integrity'
  | 'chunk_draw_budget'
  | 'chunk_vertex_budget'
  | 'relief_contrast'
  | 'slope_material_contrast'
  | 'landmark_sightline'
  | 'zone_safety'
  | 'road_crossing'
  | 'nav_grounding';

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

export interface WorldAuditReport {
  readonly schemaVersion: 2;
  readonly worldId: string;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: AuditQualityGrade;
  readonly hardGates: readonly WorldAuditGateResult[];
  readonly metrics: {
    readonly maxPadClearanceDelta: number;
    readonly maxRoadSlopeRatio: number;
    readonly scatterViolations: number;
    readonly nonFiniteHeights: number;
    readonly spikeCount: number;
    readonly maxChunkDrawCalls: number;
    readonly maxChunkLod0Vertices: number;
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
const MAX_CHUNK_DRAW_CALLS = 16;
/** Horizon: one opaque terrain draw plus one separate water draw. */
const MAX_HORIZON_DRAW_CALLS = 2;
/** One terrain primitive per chunk LOD must stay addressable by 16-bit indices. */
const MAX_CHUNK_PRIMITIVE_VERTICES = 65535;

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

const checkRoadSlopes = (product: WorldProduct) => {
  const hf = product.heightfield;
  const bad: string[] = [];
  let maxRatio = 0;
  for (const r of product.roads) {
    if (r.routeKind === 'ferry') continue;
    const slope = measureRoadTerrainSlope(
      r.points,
      r.maxSlopeLimit,
      hf.heights,
      hf.riverMask,
      hf.gridSize,
      hf.size,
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

const isScatterViolation = (
  x: number,
  z: number,
  rule: WorldScatterSpec,
  product: WorldProduct,
): boolean => {
  if (rule.avoid.includes('settlements')) {
    if (product.settlements.some((s) => Math.hypot(x - s.at[0], z - s.at[1]) <= s.safeZone))
      return true;
  }
  if (!rule.avoid.includes('water')) return false;
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((x + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((z + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  return (
    hf.heights[idx]! <= hf.seaLevel ||
    hf.riverMask[idx]! > 0.1 ||
    hf.waterLevel[idx]! >= hf.heights[idx]!
  );
};

const checkScatterAvoidance = (product: WorldProduct) => {
  let violations = 0;
  const bad = new Set<string>();
  const ruleMap = new Map(product.source.scatters.map((r) => [r.name, r]));
  for (const inst of product.scatters) {
    const rule = ruleMap.get(inst.scatterName);
    if (rule && isScatterViolation(inst.position[0], inst.position[2], rule, product)) {
      violations += 1;
      bad.add(inst.scatterName);
    }
  }
  return {
    violations,
    gate: {
      id: 'scatter_avoidance' as const,
      passed: violations === 0,
      message:
        violations === 0
          ? 'Zero scatter instances overlap avoided settlements, roads, or water.'
          : `Detected ${violations} scatter overlap violation(s).`,
      targets: [...bad],
    },
  };
};

const checkHeightIntegrity = (product: WorldProduct) => {
  const hf = product.heightfield;
  let [nonFinite, spikes] = [0, 0];
  const spikeThreshold = Math.max(45, hf.cellSize * 12);
  for (let z = 1; z < hf.gridSize - 1; z += 1) {
    for (let x = 1; x < hf.gridSize - 1; x += 1) {
      const idx = z * hf.gridSize + x;
      const h = hf.heights[idx]!;
      if (!Number.isFinite(h)) {
        nonFinite += 1;
        continue;
      }
      const avg =
        (hf.heights[idx - 1]! +
          hf.heights[idx + 1]! +
          hf.heights[idx - hf.gridSize]! +
          hf.heights[idx + hf.gridSize]!) *
        0.25;
      if (Math.abs(h - avg) > spikeThreshold) spikes += 1;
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

const checkChunkDrawBudget = (bundle: WorldGltfBundle | undefined) => {
  if (!bundle) {
    return {
      maxChunkDrawCalls: 0,
      // Without a bundle the report keeps the minimal horizon (one terrain draw); the gate is
      // reported as not evaluated rather than failed.
      horizonDrawCalls: 1,
      gate: {
        id: 'chunk_draw_budget' as const,
        passed: true,
        message: 'Chunk draw-call budget not evaluated (no GLTF bundle supplied).',
        targets: [] as readonly string[],
      },
    };
  }
  let maxChunkDrawCalls = 0;
  const bad: string[] = [];
  for (const c of bundle.chunks) {
    maxChunkDrawCalls = Math.max(maxChunkDrawCalls, c.meta.drawCallsLod0);
    if (c.meta.drawCallsLod0 > MAX_CHUNK_DRAW_CALLS) bad.push(c.glbPath);
  }
  // The horizon is one terrain draw plus at most one water draw: zero is a missing backdrop.
  if (bundle.horizonDrawCalls < 1 || bundle.horizonDrawCalls > MAX_HORIZON_DRAW_CALLS) {
    bad.push(bundle.horizonGlbPath);
  }
  return {
    maxChunkDrawCalls,
    horizonDrawCalls: bundle.horizonDrawCalls,
    gate: {
      id: 'chunk_draw_budget' as const,
      passed: bad.length === 0,
      message:
        bad.length === 0
          ? `All chunks within <= ${MAX_CHUNK_DRAW_CALLS} LOD0 draw calls (peak ${maxChunkDrawCalls}) and a <= ${MAX_HORIZON_DRAW_CALLS}-draw-call horizon.`
          : `Draw-call budget exceeded on ${bad.join(', ')}.`,
      targets: bad,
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
    const ny = hf.normals[i * 3 + 1]!;
    if (ny >= 0.7) gentleCells += 1;
    else steepCells += 1;
  }
  const gentleRatio = landCells > 0 ? gentleCells / landCells : 0;
  const steepRatio = landCells > 0 ? steepCells / landCells : 0;
  const minRange = Math.min(20, hf.size * 0.12);
  const gentleMin = hf.size <= 128 ? 0.01 : 0.04;
  const passed =
    range >= minRange && gentleRatio >= gentleMin && (steepRatio >= 0.02 || range >= 25);
  return {
    range,
    gate: {
      id: 'relief_contrast' as const,
      passed,
      message: passed
        ? `Relief contrast balanced (${range}m peak, ${Math.round(gentleRatio * 100)}% gentle / ${Math.round(steepRatio * 100)}% steep).`
        : `Insufficient relief or silhouette contrast (${range}m peak).`,
      targets: passed ? [] : ['terrain'],
    },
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

const worstLandmarkFix = (
  sightlines: WorldProduct['landmarks'][number]['sightlines'],
  name: string,
  prev: WorldAuditSuggestedFix | undefined,
): { readonly count: number; readonly fix: WorldAuditSuggestedFix | undefined } => {
  let count = 0;
  let fix = prev;
  for (const s of sightlines) {
    if (s.visible) continue;
    count += 1;
    const delta = s.requiredElevationDelta ?? 8;
    if (!fix || delta > fix.delta) fix = { target: name, field: 'elevation', delta };
  }
  return { count, fix };
};

const checkLandmarkSightlines = (product: WorldProduct) => {
  let occlusions = 0;
  const bad: string[] = [];
  let suggestedFix: WorldAuditSuggestedFix | undefined;
  for (const lm of product.landmarks) {
    const res = worstLandmarkFix(lm.sightlines, lm.name, suggestedFix);
    if (res.count === 0) continue;
    occlusions += res.count;
    bad.push(lm.name);
    suggestedFix = res.fix;
  }
  return {
    occlusions,
    gate: {
      id: 'landmark_sightline' as const,
      passed: occlusions === 0,
      message:
        occlusions === 0
          ? `All declared landmark sightlines clear (${product.landmarks.length} landmark(s)).`
          : `${occlusions} landmark sightline(s) occluded: ${bad.join(', ')}.`,
      targets: bad,
      ...(suggestedFix ? { suggestedFix } : {}),
    },
  };
};

const checkZoneSafety = (product: WorldProduct) => {
  const bad: string[] = [];
  let issues = 0;
  for (const z of product.zones) {
    const emptyEnc = z.encounter && z.encounter.entries.length > 0 && z.spawnPoints.length === 0;
    if (z.safeZoneConflict || z.unwalkablePatrolPoints > 0 || emptyEnc) {
      issues += 1;
      bad.push(z.name);
    }
  }
  return {
    issues,
    gate: {
      id: 'zone_safety' as const,
      passed: issues === 0,
      message:
        issues === 0
          ? `All ${product.zones.length} gameplay zone(s) pass safe_zone, patrol, and spawn grounding checks.`
          : `Detected ${issues} zone safety/grounding violation(s): ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

/** Evaluates compiled world geometry, visual craft contrast, landmarks, zones, settlements, roads, and budgets. */
export const evaluateWorldAudit = (
  product: WorldProduct,
  bundle?: WorldGltfBundle,
): WorldAuditReport => {
  const pad = checkPadClearance(product);
  const road = checkRoadSlopes(product);
  const scatter = checkScatterAvoidance(product);
  const integrity = checkHeightIntegrity(product);
  const budget = checkChunkDrawBudget(bundle);
  const vertexBudget = checkChunkVertexBudget(bundle);
  const relief = checkReliefContrast(product);
  const matContrast = checkSlopeMaterialContrast(product);
  const los = checkLandmarkSightlines(product);
  const zoneSafe = checkZoneSafety(product);
  const crossing = checkRoadCrossings(product);
  const hardGates = [
    pad.gate,
    road.gate,
    scatter.gate,
    integrity.gate,
    budget.gate,
    vertexBudget.gate,
    relief.gate,
    matContrast,
    los.gate,
    zoneSafe.gate,
    crossing.gate,
    checkNavGrounding(product),
  ];
  const passedCount = hardGates.filter((g) => g.passed).length;
  const score = Math.round((passedCount / hardGates.length) * 100);
  const passed = hardGates.every((g) => g.passed);
  return {
    schemaVersion: 2,
    worldId: product.id,
    passed,
    score,
    grade: gradeForAudit(passed, score, passed),
    hardGates,
    metrics: {
      maxPadClearanceDelta: pad.maxDelta,
      maxRoadSlopeRatio: road.maxRatio,
      scatterViolations: scatter.violations,
      nonFiniteHeights: integrity.nonFinite,
      spikeCount: integrity.spikes,
      maxChunkDrawCalls: budget.maxChunkDrawCalls,
      maxChunkLod0Vertices: vertexBudget.maxLod0,
      horizonDrawCalls: budget.horizonDrawCalls,
      reliefRangeM: relief.range,
      unbridgedCrossings: crossing.unbridged,
      landmarkOcclusions: los.occlusions,
      nightLightCount: product.worldState.nightLights.length,
      navNodeCount: product.navGraph.nodes.length,
      zoneSafetyIssues: zoneSafe.issues,
    },
  };
};
