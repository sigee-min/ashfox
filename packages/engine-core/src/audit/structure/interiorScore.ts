import { ramp, round4 } from '@ashfox/internal-contracts';
import type { StructureAuditGate, StructureGrid } from '../../compiler/structure/contract';
import { SEMANTIC_INTERIOR_GATE_IDS } from '../../compiler/structure/interior/audit';
import type { CirculationResult } from './circulation';
import { scoreStructureSpecs } from '../contract';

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

/** Share of compiled rooms whose geometry proves `proven`; no rooms means nothing contradicts it. */
const roomShare = (
  grid: StructureGrid,
  proven: (room: NonNullable<StructureGrid['interiors']>[number]) => boolean,
): number => {
  const rooms = grid.interiors ?? [];
  return rooms.length === 0 ? 1 : round4(rooms.filter(proven).length / rooms.length);
};

/** Evaluates Pillar 3: usable connected floor, reachability, obstruction and support (25 pts). */
export const evaluateInteriorPillar = (grid: StructureGrid, circ: CirculationResult) => {
  const needsVertical = grid.floors.length >= 2 || grid.size[1] >= 14;
  const usable = circ.walkableCells >= 6 ? 1 : 0;
  const unblocked = roomShare(grid, (r) => r.audit.metrics.blocked_opening_count === 0);
  const supported = roomShare(grid, (r) => r.audit.metrics.floating_block_count === 0);
  return scoreStructureSpecs('interior', [
    [
      'interior.space',
      'Usable Connected Floor',
      0.55 * ramp(circ.reachableCells, 6, 36) + 0.45 * ramp(circ.avgInteriorHeadroom, 2.0, 3.0),
      8,
      circ.reachableCells,
      48,
      `${circ.reachableCells} connected cells, ${circ.avgInteriorHeadroom.toFixed(1)}m avg headroom`,
      'Provide >= 2.5m headroom and generous connected room footprints.',
    ],
    [
      'interior.circulation',
      'Capsule Reachability',
      usable *
        (0.5 * ramp(circ.walkableReachRatio, 0.8, 1.0) +
          (circ.accessibleDoorways >= 1 ? 0.25 : 0) +
          (needsVertical && circ.unreachableFloors.length > 0 ? 0 : 0.25)),
      7,
      circ.walkableReachRatio,
      1,
      `${Math.round(circ.walkableReachRatio * 100)}% reachable, ${circ.accessibleDoorways} doorway(s)`,
      'Connect all rooms and upper floors via doors and navigable stairs.',
    ],
    [
      'interior.obstruction',
      'Unobstructed Openings',
      usable * unblocked,
      5,
      unblocked,
      1,
      `${Math.round(unblocked * 100)}% of rooms with clear openings`,
      'Keep props and finishes out of door and window openings.',
    ],
    [
      'interior.support',
      'Supported Contact',
      usable * supported,
      5,
      supported,
      1,
      `${Math.round(supported * 100)}% of rooms without floating geometry`,
      'Seat every prop and finish on a floor, wall or support surface.',
    ],
  ]);
};
