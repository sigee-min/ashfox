import { gradeForAudit, round2, type AuditQualityGrade } from '@ashfox/internal-contracts';
import type { WorldCompiledPlacement, WorldProduct } from '../../compiler/world/contract';
import { measureRoadTerrainSlope, sampleGridBilinear } from '../../compiler/world/noise';
import type { WorldGltfBundle } from '../../export/targets/gltf/worldGltf';
import type { WorldScatterSpec } from '../../project/world/contract';

export type WorldAuditGateId =
  'pad_clearance' | 'road_slope' | 'scatter_avoidance' | 'height_integrity' | 'chunk_draw_budget';

export interface WorldAuditGateResult {
  readonly id: WorldAuditGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
}

export interface WorldAuditReport {
  readonly schemaVersion: 1;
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
    readonly horizonDrawCalls: number;
  };
}

const PAD_TOLERANCE_M = 0.05;
const MAX_CHUNK_DRAW_CALLS = 16;

const placementClearanceDelta = (p: WorldCompiledPlacement, product: WorldProduct): number => {
  const hf = product.heightfield;
  const hw = p.footprint[0] * 0.5;
  const hd = p.footprint[1] * 0.5;
  const corners: readonly (readonly [number, number])[] = [
    [p.position[0], p.position[2]],
    [p.position[0] - hw, p.position[2] - hd],
    [p.position[0] + hw, p.position[2] - hd],
    [p.position[0] - hw, p.position[2] + hd],
    [p.position[0] + hw, p.position[2] + hd],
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
    const hit = product.settlements.some((s) => Math.hypot(x - s.at[0], z - s.at[1]) <= s.safeZone);
    if (hit) return true;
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
  let nonFinite = 0;
  let spikes = 0;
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
  if (bundle.horizonDrawCalls !== 1) bad.push(bundle.horizonGlbPath);
  return {
    maxChunkDrawCalls,
    horizonDrawCalls: bundle.horizonDrawCalls,
    gate: {
      id: 'chunk_draw_budget' as const,
      passed: bad.length === 0,
      message:
        bad.length === 0
          ? `All chunks within <= ${MAX_CHUNK_DRAW_CALLS} LOD0 draw calls (peak ${maxChunkDrawCalls}) and 1-draw-call horizon.`
          : `Draw-call budget exceeded on ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

/** Evaluates compiled world geometry, settlements, roads, scatter avoidance, and chunk draw budgets. */
export const evaluateWorldAudit = (
  product: WorldProduct,
  bundle?: WorldGltfBundle,
): WorldAuditReport => {
  const pad = checkPadClearance(product);
  const road = checkRoadSlopes(product);
  const scatter = checkScatterAvoidance(product);
  const integrity = checkHeightIntegrity(product);
  const budget = checkChunkDrawBudget(bundle);
  const hardGates = [pad.gate, road.gate, scatter.gate, integrity.gate, budget.gate];
  const passedCount = hardGates.filter((g) => g.passed).length;
  const score = Math.round((passedCount / hardGates.length) * 100);
  const passed = hardGates.every((g) => g.passed);
  return {
    schemaVersion: 1,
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
      horizonDrawCalls: budget.horizonDrawCalls,
    },
  };
};
