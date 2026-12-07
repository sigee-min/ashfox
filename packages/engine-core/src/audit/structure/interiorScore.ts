import { auditSubmetric, ramp, round4, type AuditSubmetricShape } from '@ashfox/internal-contracts';
import type {
  StructureAuditDeduction,
  StructureAuditGate,
  StructureGrid,
  StructureLightingField,
} from '../../compiler/structure/contract';
import { SEMANTIC_INTERIOR_GATE_IDS } from '../../compiler/structure/interior/facingAudit';
import type { CirculationResult } from './circulation';
import type { PaletteStateMeta } from './paletteMeta';

const LIGHT_DIRS: readonly [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const seedInteriorLightHooks = (grid: StructureGrid, dist: Uint8Array, queue: number[]): void => {
  const [w, h, d] = grid.size;
  for (const interior of grid.interiors ?? []) {
    for (const hook of interior.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light') continue;
      const x = Math.min(w - 1, Math.max(0, Math.floor(hook.position[0])));
      const y = Math.min(h - 1, Math.max(0, Math.floor(hook.position[1])));
      const z = Math.min(d - 1, Math.max(0, Math.floor(hook.position[2])));
      const idx = (y * d + z) * w + x;
      if (dist[idx] === 255) {
        dist[idx] = 0;
        queue.push(idx);
      }
    }
  }
};

const seedLightSources = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  dist: Uint8Array,
): number[] => {
  const queue: number[] = [];
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
    const tag = grid.customTags[i];
    const isBlockLight = v > 0 && paletteMeta[v]!.descriptor.light;
    const isCustomLight = tag !== null && (tag.includes('lantern') || tag.includes('rune'));
    if (isBlockLight || isCustomLight) {
      dist[i] = 0;
      queue.push(i);
    }
  }
  seedInteriorLightHooks(grid, dist, queue);
  return queue;
};

const expandLightNeighbors = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  dist: Uint8Array,
  cur: number,
  queue: number[],
): void => {
  const nextDist = dist[cur]! + 1;
  if (nextDist > 7) return;
  const [w, h, d] = grid.size;
  const cx = cur % w;
  const cz = Math.floor(cur / w) % d;
  const cy = Math.floor(cur / (w * d));
  for (const [dx, dy, dz] of LIGHT_DIRS) {
    const nx = cx + dx;
    const ny = cy + dy;
    const nz = cz + dz;
    if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
    const nIdx = (ny * d + nz) * w + nx;
    const nSt = grid.voxels[nIdx]!;
    if (dist[nIdx] === 255 && (nSt <= 0 || paletteMeta[nSt]!.isPassable)) {
      dist[nIdx] = nextDist;
      queue.push(nIdx);
    }
  }
};

const computeApproxLightDist = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
): Uint8Array => {
  const dist = new Uint8Array(grid.voxels.length).fill(255);
  const queue = seedLightSources(grid, paletteMeta, dist);
  for (let head = 0; head < queue.length; head += 1) {
    expandLightNeighbors(grid, paletteMeta, dist, queue[head]!, queue);
  }
  return dist;
};

/** Computes fraction of interior cells within reach of a light source or open to the sky. */
export const computeLitInteriorRatio = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  lighting?: StructureLightingField,
): number => {
  const lightDist = computeApproxLightDist(grid, paletteMeta);
  let interior = 0;
  let lit = 0;
  for (let i = 0; i < interiorMask.length; i += 1) {
    if (interiorMask[i] !== 1) continue;
    interior += 1;
    if (lightDist[i]! <= 7 || (lighting !== undefined && lighting.sky[i]! >= 120)) lit += 1;
  }
  return interior > 0 ? round4(lit / interior) : 0;
};

const scoreInteriorSpecs = (
  specs: readonly {
    readonly metric: AuditSubmetricShape;
    readonly fix: string;
  }[],
) => {
  const metrics = specs.map((s) => s.metric);
  const deductions: StructureAuditDeduction[] = [];
  for (const s of specs) {
    const lost = Number((s.metric.maxScore - s.metric.score).toFixed(2));
    if (lost > 0.25) {
      deductions.push({
        metricId: s.metric.id,
        pillar: 'interior',
        lostPoints: lost,
        summary: `${s.metric.label}: ${s.metric.detail}`,
        targets: [],
        fix: s.fix,
      });
    }
  }
  return {
    score: Number(metrics.reduce((sum, m) => sum + m.score, 0).toFixed(2)),
    metrics,
    deductions,
  };
};

const interiorItem = (
  id: string,
  label: string,
  ratio: number,
  maxScore: number,
  val: number,
  target: number,
  detail: string,
  fix: string,
) => ({
  metric: auditSubmetric(id, label, ratio, maxScore, val, target, detail),
  fix,
});

const interiorRatios = (
  grid: StructureGrid,
  circ: CirculationResult,
  litInteriorRatio: number,
  lightSources: number,
  furnitureCount: number,
  furnitureKinds: number,
) => {
  const needsVertical = grid.floors.length >= 2 || grid.size[1] >= 14;
  const verticalScore = needsVertical ? ramp(circ.verticalConnectors, 1, 6) : 1;
  return {
    space: 0.55 * ramp(circ.walkableCells, 8, 52) + 0.45 * ramp(circ.avgInteriorHeadroom, 2.0, 3.4),
    circ:
      0.5 * ramp(circ.walkableReachRatio, 0.8, 1.0) +
      0.25 * (circ.accessibleDoorways >= 1 ? 1 : 0) +
      0.25 * verticalScore,
    light: 0.55 * ramp(litInteriorRatio, 0.35, 0.9) + 0.45 * ramp(lightSources, 1, 4),
    furnish: 0.55 * ramp(furnitureCount, 1, 8) + 0.45 * ramp(furnitureKinds, 1, 5),
    spaceDetail: `${circ.walkableCells} walkable cells, ${circ.avgInteriorHeadroom.toFixed(1)}m avg headroom`,
    circDetail: `${Math.round(circ.walkableReachRatio * 100)}% reachable, ${circ.accessibleDoorways} doorway(s)`,
    lightDetail: `${Math.round(litInteriorRatio * 100)}% lit interior, ${lightSources} light source(s)`,
  };
};

/** Aggregates per-room semantic interior gates into structure-level hard gates. */
export const buildInteriorSemanticGates = (grid: StructureGrid): readonly StructureAuditGate[] => {
  const interiors = grid.interiors ?? [];
  if (interiors.length === 0) return [];
  return SEMANTIC_INTERIOR_GATE_IDS.map((gateId) => {
    const failed = interiors
      .map((r) => ({
        roomId: r.room_id,
        gate: r.audit.hard_gates.find((g) => g.id === gateId),
      }))
      .filter((x): x is { roomId: string; gate: NonNullable<typeof x.gate> } =>
        Boolean(x.gate && !x.gate.passed),
      );
    if (failed.length === 0) {
      const sample = interiors[0]!.audit.hard_gates.find((g) => g.id === gateId);
      return {
        id: gateId,
        passed: true,
        message: sample?.message ?? `${gateId} passed.`,
        targets: [],
        fix: sample?.fix ?? 'Keep interior props oriented and accessible.',
      };
    }
    const targets = failed.flatMap((f) => (f.gate.targets ?? []).map((t) => `${f.roomId}:${t}`));
    const message = failed.map((f) => `[${f.roomId}] ${f.gate.message}`).join(' ');
    const fix = failed.map((f) => `[${f.roomId}] ${f.gate.fix}`).join(' ');
    return { id: gateId, passed: false, message, targets, fix };
  });
};

const countInteriorSemanticFailures = (grid: StructureGrid): number =>
  (grid.interiors ?? []).reduce(
    (sum, r) =>
      sum +
      r.audit.hard_gates.filter(
        (g) => !g.passed && (SEMANTIC_INTERIOR_GATE_IDS as readonly string[]).includes(g.id),
      ).length,
    0,
  );

const furnishingOverride = (
  grid: StructureGrid,
  baseRatio: number,
  furnitureCount: number,
  furnitureKinds: number,
): { readonly ratio: number; readonly detail: string } => {
  const fails = countInteriorSemanticFailures(grid);
  const interiors = grid.interiors ?? [];
  const baseDetail = `${furnitureCount} furniture blocks across ${furnitureKinds} types`;
  if (fails > 0) {
    return {
      ratio: Math.min(baseRatio, 0.35),
      detail: `${baseDetail} (${fails} semantic gate failure(s))`,
    };
  }
  if (interiors.length === 0) return { ratio: baseRatio, detail: baseDetail };
  const avgAct =
    interiors.reduce((sum, r) => sum + (r.audit.metrics.activity_completeness_ratio ?? 1), 0) /
    interiors.length;
  const finishFails = interiors.filter((r) => r.audit.metrics.finish_appropriate === false).length;
  const craftRatio =
    finishFails > 0 ? Math.min(baseRatio * 0.6, avgAct) : 0.55 * baseRatio + 0.45 * avgAct;
  const extra =
    finishFails > 0
      ? `, ${Math.round(avgAct * 100)}% activity, ${finishFails} finish mismatch(es)`
      : `, ${Math.round(avgAct * 100)}% room activities`;
  return { ratio: round4(craftRatio), detail: `${baseDetail}${extra}` };
};

/** Evaluates Pillar 3: Interior Circulation & Lighting (25 pts). */
export const evaluateInteriorPillar = (
  grid: StructureGrid,
  circ: CirculationResult,
  litInteriorRatio: number,
  lightSources: number,
  furnitureCount: number,
  furnitureKinds: number,
) => {
  const r = interiorRatios(
    grid,
    circ,
    litInteriorRatio,
    lightSources,
    furnitureCount,
    furnitureKinds,
  );
  const furn = furnishingOverride(grid, r.furnish, furnitureCount, furnitureKinds);
  return scoreInteriorSpecs([
    interiorItem(
      'interior.space',
      'Walkable Area & Headroom',
      r.space,
      6,
      circ.walkableCells,
      48,
      r.spaceDetail,
      'Provide >= 2.5m headroom and generous walkable room footprints.',
    ),
    interiorItem(
      'interior.circulation',
      'Capsule Connectivity & Doors',
      r.circ,
      6,
      circ.walkableReachRatio,
      1,
      r.circDetail,
      'Connect all rooms and upper floors via doors and navigable stairs.',
    ),
    interiorItem(
      'interior.lighting',
      'Warm Interior Lighting',
      r.light,
      7,
      litInteriorRatio,
      0.85,
      r.lightDetail,
      'Place lanterns, torches, or lit hearths across dark room corners.',
    ),
    interiorItem(
      'interior.furnishing',
      'Interior Furnishing & Props',
      furn.ratio,
      6,
      furnitureCount,
      8,
      furn.detail,
      'Furnish rooms with properly oriented beds, chests, hearths, tables, bookshelves, and rugs.',
    ),
  ]);
};
