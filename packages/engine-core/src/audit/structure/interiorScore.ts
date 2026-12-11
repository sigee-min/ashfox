import { ramp, round4 } from '@ashfox/internal-contracts';
import type {
  PlayableLight,
  StructureAuditGate,
  StructureGrid,
  StructureLightingField,
} from '../../compiler/structure/contract';
import { DIR_OFFSETS6 } from '../../compiler/structure/gridQuery';
import { SEMANTIC_INTERIOR_GATE_IDS } from '../../compiler/structure/interior/facingAudit';
import { structureFrameOffset } from '../../compiler/structure/meta/frame';
import type { CirculationResult } from './circulation';
import type { PaletteStateMeta } from './paletteMeta';
import { scoreStructureSpecs, structureScoreSpec } from './scoreSpec';

// Fixtures may lie on a grid boundary; assign their emitted position to the nearest grid cell.
const lightCellCoordinate = (point: number, offset: number, size: number): number =>
  Math.min(size - 1, Math.max(0, Math.floor(point - offset)));

const seedLightSources = (
  grid: StructureGrid,
  lights: readonly PlayableLight[],
  remaining: Int32Array,
): number[][] => {
  const buckets: number[][] = [];
  const [w, h, d] = grid.size;
  const [dx, dy, dz] = structureFrameOffset(grid);
  for (const light of lights) {
    const x = lightCellCoordinate(light.position[0], dx, w);
    const y = lightCellCoordinate(light.position[1], dy, h);
    const z = lightCellCoordinate(light.position[2], dz, d);
    const idx = (y * d + z) * w + x;
    // Store radius + 1 so zero denotes an unlit cell, including radius-zero sources.
    const reach = Math.min(Math.floor(light.radius) + 1, remaining.length);
    if (reach <= remaining[idx]!) continue;
    remaining[idx] = reach;
    (buckets[reach] ??= []).push(idx);
  }
  return buckets;
};

const expandLightNeighbors = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  remaining: Int32Array,
  cur: number,
  nextReach: number,
  queue: number[],
): void => {
  const [w, h, d] = grid.size;
  const cx = cur % w;
  const cz = Math.floor(cur / w) % d;
  const cy = Math.floor(cur / (w * d));
  for (const [dx, dy, dz] of DIR_OFFSETS6) {
    const nx = cx + dx;
    const ny = cy + dy;
    const nz = cz + dz;
    if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
    const nIdx = (ny * d + nz) * w + nx;
    const nSt = grid.voxels[nIdx]!;
    if (remaining[nIdx]! < nextReach && (nSt <= 0 || paletteMeta[nSt]!.isPassable)) {
      remaining[nIdx] = nextReach;
      queue.push(nIdx);
    }
  }
};

/** Approximate light reach by wall-aware Manhattan distance using each emitted radius.
 * Process greatest remaining reach first so a weaker overlapping source never masks a stronger
 * one. This is coverage evidence, not a simulation of intensity, falloff or bounced lighting.
 */
const computeApproxLightReach = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  lights: readonly PlayableLight[],
): Int32Array => {
  const remaining = new Int32Array(grid.voxels.length);
  const buckets = seedLightSources(grid, lights, remaining);
  for (let reach = buckets.length - 1; reach > 1; reach -= 1) {
    const queue = buckets[reach];
    if (!queue) continue;
    const next = (buckets[reach - 1] ??= []);
    for (const cur of queue) {
      if (remaining[cur] !== reach) continue;
      expandLightNeighbors(grid, paletteMeta, remaining, cur, reach - 1, next);
    }
  }
  return remaining;
};

/** Computes fraction of interior cells within reach of a light source or open to the sky. */
export const computeLitInteriorRatio = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  lighting: StructureLightingField,
  lights: readonly PlayableLight[],
): number => {
  const lightReach = computeApproxLightReach(grid, paletteMeta, lights);
  let interior = 0;
  let lit = 0;
  for (let i = 0; i < interiorMask.length; i += 1) {
    if (interiorMask[i] !== 1) continue;
    interior += 1;
    if (lightReach[i]! > 0 || lighting.sky[i]! >= 120) lit += 1;
  }
  return interior > 0 ? round4(lit / interior) : 0;
};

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
    space: 0.55 * ramp(circ.walkableCells, 6, 36) + 0.45 * ramp(circ.avgInteriorHeadroom, 2.0, 3.0),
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
  return scoreStructureSpecs('interior', [
    structureScoreSpec(
      'interior.space',
      'Walkable Area & Headroom',
      r.space,
      6,
      circ.walkableCells,
      48,
      r.spaceDetail,
      'Provide >= 2.5m headroom and generous walkable room footprints.',
    ),
    structureScoreSpec(
      'interior.circulation',
      'Capsule Connectivity & Doors',
      r.circ,
      6,
      circ.walkableReachRatio,
      1,
      r.circDetail,
      'Connect all rooms and upper floors via doors and navigable stairs.',
    ),
    structureScoreSpec(
      'interior.lighting',
      'Warm Interior Lighting',
      r.light,
      7,
      litInteriorRatio,
      0.85,
      r.lightDetail,
      'Place lanterns, torches, or lit hearths across dark room corners.',
    ),
    structureScoreSpec(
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
