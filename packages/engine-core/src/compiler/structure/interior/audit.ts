import {
  DEFAULT_AUDIT_THRESHOLD,
  auditSubmetric,
  clamp01,
  gradeForAudit,
  ramp,
  round4,
  type AuditSubmetricShape,
} from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import type { IntVec3 } from '../../../project/structure/contract';
import {
  DEFAULT_ORGANIC_BY_ARCH,
  MIN_VANILLA_HEADROOM_BLOCKS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorAuditGate,
  type InteriorAuditMetrics,
  type InteriorAuditReport,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type InteriorSunShaftQuad,
  type PlayableInteriorMeta,
  type SubVoxelBoxIR,
  type VanillaNbtLoweringIR,
} from './contract';

import { packCellKey } from '../tiles/voxelKey';
import { evaluateInteriorCirculationGates } from './circulation';
import { SURFACE_FUNCTION_POOLS, type SurfaceFunction } from './clutterItems';
import { evaluateInteriorSemanticGates } from './facingAudit';
import { evaluateRoomActivities } from './roomActivities';
import { checkFinishAppropriateness } from './roomProfile';
import type { CirculationSnapshot } from './solverPath';

export interface InteriorAuditInput {
  readonly room: InteriorRoomInput;
  readonly ir: InteriorSubVoxelIR;
  /** Final walkability of `ir.boxes`, as validated by the layout solver. */
  readonly circulation: CirculationSnapshot;
  readonly sunShafts: readonly InteriorSunShaftQuad[];
  readonly playableMeta: PlayableInteriorMeta;
  readonly nbt?: VanillaNbtLoweringIR;
}

const countShellLayers = (room: InteriorRoomInput): number => {
  const a = room.architecture;
  return (
    1 +
    (a.baseboard !== 'none' ? 1 : 0) +
    (a.wainscot !== 'none' ? 1 : 0) +
    (a.molding && a.molding !== 'none' ? 1 : 0) +
    (a.ceiling !== 'flat' ? 1 : 0)
  );
};

/** True when a reachable floor cell touches the opening's threshold or the step below it. */
const isOpeningReached = (op: InteriorOpeningSpan, snapshot: CirculationSnapshot): boolean => {
  const rise = snapshot.bounds.floorY - op.from[1];
  if (rise !== 0 && rise !== 1) return false;
  for (let z = op.from[2] - 1; z <= op.to[2] + 1; z += 1) {
    for (let x = op.from[0] - 1; x <= op.to[0] + 1; x += 1) {
      if (snapshot.reachable.has(packCellKey(x, z))) return true;
    }
  }
  return false;
};

const computeClearPathStats = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
): { readonly ratio: number; readonly doorsConnected: boolean } => {
  const cellCount = snapshot.clear_path_cells.length;
  const w = Math.max(1, room.bounds_to[0] - room.bounds_from[0] + 1);
  const d = Math.max(1, room.bounds_to[2] - room.bounds_from[2] + 1);
  return {
    ratio: round4(clamp01(cellCount / Math.max(1, w * d * 0.45))),
    doorsConnected:
      cellCount > 0 &&
      room.openings
        .filter(
          (o) =>
            (o.kind === 'door' || o.kind === 'arch') && o.from[1] <= snapshot.bounds.floorY + 1,
        )
        .every((o) => isOpeningReached(o, snapshot)),
  };
};

const NON_OVERHEAD_TAGS =
  'floor,carpet,rug,drapery,clutter,baseboard,wainscot,molding,railing,wall_sconce,wall_frame,wall_shelf,corner_post,pendant,chandelier,pot_rack,spice_shelf,tool_rack,volume_platform,volume_step,volume_sunken,partition_door,alcove_display,alcove_shrine,alcove_altar,alcove_tokonoma'.split(
    ',',
  );

const isOverheadObstruction = (box: SubVoxelBoxIR): boolean => {
  if (box.layer !== 'opaque') return false;
  const tag = (box.semantic_tag ?? '').toLowerCase();
  return !NON_OVERHEAD_TAGS.some((t) => tag.includes(t));
};

const cellHeadroom = (
  cell: IntVec3,
  overheadBoxes: readonly SubVoxelBoxIR[],
  ceilingY: number,
): number => {
  const [cx, cy, cz] = cell;
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  let localTop = ceilingY;
  for (const box of overheadBoxes) {
    if (box.to_16[1] <= cy * u + 3.5) continue;
    if (box.to_16[0] <= cx * u + 2 || box.from_16[0] >= (cx + 1) * u - 2) continue;
    if (box.to_16[2] <= cz * u + 2 || box.from_16[2] >= (cz + 1) * u - 2) continue;
    const bottomB = box.from_16[1] / u;
    if (bottomB > cy && bottomB < localTop) localTop = bottomB;
  }
  return localTop - cy;
};

const computeMinHeadroom = (
  room: InteriorRoomInput,
  boxes: readonly SubVoxelBoxIR[],
  clearCells: readonly IntVec3[],
): number => {
  if (clearCells.length === 0) return 0;
  const ceilingY = room.bounds_to[1] + 1;
  const overhead = boxes.filter(isOverheadObstruction);
  let minHeadroom = ceilingY - room.bounds_from[1];
  for (const cell of clearCells) {
    minHeadroom = Math.min(minHeadroom, cellHeadroom(cell, overhead, ceilingY));
  }
  return round4(Math.max(0, minHeadroom));
};

const EXEMPT_TAGS = [
  'floor',
  'wall',
  'wall_sconce',
  'wall_frame',
  'wall_shelf',
  'corner_post',
  'ceiling',
  'truss',
  'beam',
  'molding',
  'drape',
  'curtain',
  'noren',
  'banner',
  'cable',
  'pipe',
  'pendant',
  'chandelier',
  'pot_rack',
  'spice_shelf',
  'tool_rack',
  'shelf',
  'sconce',
  'alcove_display',
  'alcove_shrine',
  'alcove_altar',
  'alcove_tokonoma',
] as const;

const isSupportedExempt = (box: SubVoxelBoxIR): boolean => {
  if (box.layer === 'translucent') return true;
  const tag = (box.semantic_tag ?? '').toLowerCase();
  return EXEMPT_TAGS.some((t) => tag.includes(t));
};

const boxesTouchOrSupport = (upper: SubVoxelBoxIR, lower: SubVoxelBoxIR): boolean => {
  if (upper.id === lower.id) return false;
  const eps = 1.5;
  const overlapX =
    upper.to_16[0] >= lower.from_16[0] - eps && upper.from_16[0] <= lower.to_16[0] + eps;
  const overlapZ =
    upper.to_16[2] >= lower.from_16[2] - eps && upper.from_16[2] <= lower.to_16[2] + eps;
  return (
    overlapX &&
    overlapZ &&
    upper.from_16[1] <= lower.to_16[1] + eps &&
    upper.to_16[1] >= lower.from_16[1] - eps
  );
};

const countFloatingBoxes = (room: InteriorRoomInput, ir: InteriorSubVoxelIR): number => {
  const floor16 = (room.bounds_from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK;
  let floating = 0;
  for (const box of ir.boxes) {
    if (isSupportedExempt(box) || box.from_16[1] <= floor16 + 2) continue;
    if (!ir.boxes.some((other) => boxesTouchOrSupport(box, other))) floating += 1;
  }
  return floating;
};

const openingBlockedByBox = (op: InteriorOpeningSpan, box: SubVoxelBoxIR): boolean => {
  if (box.layer === 'translucent') return false;
  const tag = (box.semantic_tag ?? '').toLowerCase();
  if (
    tag.includes('door') ||
    tag.includes('pane') ||
    tag.includes('noren') ||
    tag.includes('curtain') ||
    tag.includes('frame') ||
    tag.includes('wall')
  ) {
    return false;
  }
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  return (
    box.to_16[0] > op.from[0] * u + 2 &&
    box.from_16[0] < (op.to[0] + 1) * u - 2 &&
    box.to_16[1] > op.from[1] * u + 2 &&
    box.from_16[1] < (op.to[1] + 1) * u - 2 &&
    box.to_16[2] > op.from[2] * u + 2 &&
    box.from_16[2] < (op.to[2] + 1) * u - 2
  );
};

const countBlockedOpenings = (room: InteriorRoomInput, ir: InteriorSubVoxelIR): number =>
  room.openings.filter((op) => ir.boxes.some((box) => openingBlockedByBox(op, box))).length;

const computeOrganicDelta = (room: InteriorRoomInput): number => {
  const target =
    0.5 *
    (DEFAULT_ORGANIC_BY_ARCH[room.style_dna.arch] + DEFAULT_ORGANIC_BY_ARCH[room.style_dna.furn]);
  return round4(Math.abs(room.style_dna.organic - target));
};

const hookDiversityRatio = (meta: PlayableInteriorMeta): number => {
  const kinds = new Set<string>();
  for (const h of meta.hooks) kinds.add(h.kind === 'slide' ? 'hinge' : h.kind);
  return clamp01(kinds.size / 4);
};

const makeGate = (
  id: string,
  passed: boolean,
  message: string,
  fix: string,
  targets?: readonly string[],
): InteriorAuditGate => ({
  id,
  passed,
  message,
  fix,
  ...(targets ? { targets } : {}),
});

const computeClutterMatchRatio = (ir: InteriorSubVoxelIR): number => {
  let total = 0;
  let matched = 0;
  for (const box of ir.boxes) {
    const tag = box.semantic_tag ?? '';
    if (!tag.startsWith('clutter:')) continue;
    total += 1;
    const parts = tag.split(':');
    if (parts.length === 3) {
      const pool = SURFACE_FUNCTION_POOLS[parts[1] as SurfaceFunction];
      if (pool && (pool as readonly string[]).includes(parts[2]!)) matched += 1;
    } else {
      matched += 1;
    }
  }
  return total === 0 ? 1 : round4(matched / total);
};

const buildGates = (
  metrics: InteriorAuditMetrics,
  input: InteriorAuditInput,
  doorsConnected: boolean,
  finishCheck: { readonly passed: boolean; readonly reason: string },
): readonly InteriorAuditGate[] => {
  const nbtOk = input.nbt ? input.nbt.clearance.passed : true;
  const semanticGates = evaluateInteriorSemanticGates(input.room, input.circulation).map((g) =>
    makeGate(g.id, g.passed, g.message, g.fix, g.targets),
  );
  return [
    makeGate(
      'vanilla_headroom',
      metrics.min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS && nbtOk,
      `Minimum interior headroom is ${metrics.min_headroom_b.toFixed(2)}b (min ${MIN_VANILLA_HEADROOM_BLOCKS}b).`,
      'Raise low beams, mezzanine soffits, or hanging props to keep >= 2 blocks of headroom.',
    ),
    makeGate(
      'no_floating_blocks',
      metrics.floating_block_count === 0,
      metrics.floating_block_count === 0
        ? 'All non-hanging interior props are grounded or supported.'
        : `Detected ${metrics.floating_block_count} floating interior box(es).`,
      'Seat all furniture, tabletop stories, and props onto floor or surface_y_16.',
    ),
    makeGate(
      'unblocked_openings',
      metrics.blocked_opening_count === 0,
      metrics.blocked_opening_count === 0
        ? 'All doors, arches, and windows are unobstructed.'
        : `Detected ${metrics.blocked_opening_count} blocked opening(s).`,
      'Keep furniture and counters clear of door/window opening spans.',
    ),
    makeGate(
      'clear_path_bfs',
      metrics.clear_path_ratio >= 0.25 && doorsConnected,
      `BFS clear_path ratio is ${Math.round(metrics.clear_path_ratio * 100)}%.`,
      'Maintain a continuous 1x2x1 BFS-reachable path between doors and room stations.',
    ),
    makeGate(
      'playable_hooks_present',
      metrics.playable_hook_count >= 1,
      `Emitted ${metrics.playable_hook_count} playable/audio interior hook(s).`,
      'Emit sit, hinge/slide, toggle_light, station, and spatial audio emitter hooks.',
    ),
    makeGate(
      'finish_appropriateness',
      finishCheck.passed,
      finishCheck.reason,
      'Match wainscot, baseboard, and floor finishes to the room role (no paneled wainscot in barns, tents, or smithies).',
    ),
    ...evaluateInteriorCirculationGates(input.room, input.circulation),
    ...semanticGates,
  ];
};

const buildCraftAndVolumeMetrics = (
  m: InteriorAuditMetrics,
  windowOpenings: number,
): readonly AuditSubmetricShape[] => {
  const actRatio = m.activity_completeness_ratio ?? 1;
  const clutterRatio = m.clutter_match_ratio ?? 1;
  return [
    auditSubmetric(
      'interior.craft',
      'Room Activity & Surface Craft',
      0.65 * actRatio + 0.35 * clutterRatio,
      20,
      actRatio,
      1,
      `${Math.round(actRatio * 100)}% room activities, ${Math.round(clutterRatio * 100)}% surface clutter match`,
    ),
    auditSubmetric(
      'interior.lighting',
      'Runtime Light Fixtures & Daylight Openings',
      0.7 * ramp(m.light_fixture_count, 0, 2) + 0.3 * ramp(windowOpenings, 0, 2),
      15,
      m.light_fixture_count,
      2,
      `${m.light_fixture_count} runtime light fixture(s), ${windowOpenings} window opening(s)`,
    ),
    auditSubmetric(
      'interior.volume',
      'Spatial Volume & Architectural Shell',
      0.5 * ramp(m.volume_feature_count, 0, 2) + 0.5 * ramp(m.shell_layer_count, 1, 4),
      15,
      m.volume_feature_count,
      2,
      `${m.volume_feature_count} volume feature(s), ${m.shell_layer_count}/5 shell layers`,
    ),
  ];
};

/** Scores room craft, runtime lighting, organic calibration, circulation, hooks, and integrity. */
const buildSubmetrics = (
  m: InteriorAuditMetrics,
  hookDiv: number,
  windowOpenings: number,
): readonly AuditSubmetricShape[] => [
  ...buildCraftAndVolumeMetrics(m, windowOpenings),
  auditSubmetric(
    'interior.organic',
    'Style DNA Organic Calibration',
    clamp01(1 - ramp(m.organic_calibration_delta, 0.1, 0.55)),
    10,
    m.organic_calibration_delta,
    0,
    `delta ${m.organic_calibration_delta.toFixed(2)} from style_dna target`,
  ),
  auditSubmetric(
    'interior.circulation',
    'BFS Clear Path & Headroom',
    0.65 * ramp(m.clear_path_ratio, 0.25, 0.65) + 0.35 * ramp(m.min_headroom_b, 2.0, 3.5),
    20,
    m.clear_path_ratio,
    0.6,
    `${Math.round(m.clear_path_ratio * 100)}% BFS clear_path, ${m.min_headroom_b.toFixed(1)}b headroom`,
  ),
  auditSubmetric(
    'interior.playable',
    'Playable & Spatial Audio Hooks',
    0.5 * ramp(m.playable_hook_count, 2, 6) + 0.5 * hookDiv,
    10,
    m.playable_hook_count,
    5,
    `${m.playable_hook_count} hook(s), ${Math.round(hookDiv * 100)}% kind diversity`,
  ),
  auditSubmetric(
    'interior.integrity',
    'Vanilla MC Structural Integrity',
    (m.floating_block_count === 0 ? 0.5 : 0) + (m.blocked_opening_count === 0 ? 0.5 : 0),
    10,
    m.floating_block_count + m.blocked_opening_count,
    0,
    `${m.floating_block_count} floating, ${m.blocked_opening_count} blocked opening(s)`,
  ),
];

/** Evaluates interior quality audit across room activities, finishes, lighting, circulation, and hooks. */
export const evaluateInteriorAudit = (input: InteriorAuditInput): InteriorAuditReport => {
  const { room, ir, circulation, sunShafts, playableMeta, nbt } = input;
  const clearStats = computeClearPathStats(room, circulation);
  const irHeadroom = computeMinHeadroom(room, ir.boxes, circulation.clear_path_cells);
  const area = Math.max(
    1,
    (room.bounds_to[0] - room.bounds_from[0] - 1) * (room.bounds_to[2] - room.bounds_from[2] - 1),
  );
  const activity = evaluateRoomActivities(room);
  const finishCheck = checkFinishAppropriateness(
    room.kind,
    room.room_id,
    room.architecture,
    room.room_palette,
    area,
  );
  const windowOpenings = room.openings.filter(
    (o) => o.kind === 'window' || o.kind === 'bay_window' || o.kind === 'arcade',
  ).length;
  const metrics: InteriorAuditMetrics = {
    volume_feature_count: room.volumes.length,
    shell_layer_count: countShellLayers(room),
    light_fixture_count: playableMeta.hooks.filter((h) => h.kind === 'toggle_light').length,
    sunlit_opening_count: new Set(sunShafts.map((s) => s.opening_id)).size,
    organic_calibration_delta: computeOrganicDelta(room),
    clear_path_ratio: clearStats.ratio,
    min_headroom_b: nbt ? Math.min(nbt.clearance.min_headroom_b, irHeadroom) : irHeadroom,
    floating_block_count: nbt ? nbt.clearance.floating_block_count : countFloatingBoxes(room, ir),
    blocked_opening_count: nbt
      ? nbt.clearance.blocked_opening_count
      : countBlockedOpenings(room, ir),
    playable_hook_count: playableMeta.hooks.length,
    activity_completeness_ratio: activity.ratio,
    clutter_match_ratio: computeClutterMatchRatio(ir),
    finish_appropriate: finishCheck.passed,
  };
  const hard_gates = buildGates(metrics, input, clearStats.doorsConnected, finishCheck);
  const submetrics = buildSubmetrics(metrics, hookDiversityRatio(playableMeta), windowOpenings);
  const allGatesPass = hard_gates.every((g) => g.passed);
  const rawScore = Math.round(submetrics.reduce((sum, s) => sum + s.score, 0));
  const score = Math.max(0, Math.min(allGatesPass ? 100 : 45, rawScore));
  const passed = allGatesPass && score >= DEFAULT_AUDIT_THRESHOLD;
  return deepFreeze({
    schema_version: 1 as const,
    passed,
    score,
    grade: gradeForAudit(allGatesPass, score, passed, DEFAULT_AUDIT_THRESHOLD),
    hard_gates,
    submetrics,
    metrics,
  });
};
