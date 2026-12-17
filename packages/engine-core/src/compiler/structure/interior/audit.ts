import { openingInwardCell } from './zoneMask';
import { effectivePropFacing, propCellRect } from './propFootprint';
import { type CirculationSnapshot } from './circulationSnapshot';
import { regionAt } from './circulation';
import {
  type CellRect,
  FacingIndex,
  findFocalAlongRay,
  frontCellsOfRect,
  type InteriorAccessContext,
  isFocalProp,
  isSeat,
  isWalkableForAccess,
  isWallBackedFrontBlockedWithOpenBack,
  isWallOrPartitionCell,
} from './facingSolver';
import { matchingPlacements } from './placementAssets';
import { countFloatingBoxes } from './support';
import { deepFreeze } from '../../../immutable';
import { type CardinalFacing, type IntVec3 } from '../../../project/structure/contract';
import {
  auditSubmetric,
  type AuditSubmetricShape,
  clamp01,
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  ramp,
  round4,
} from '@ashfox/internal-contracts';
import { tagMatcher } from '../../assets/tagQuery';
import {
  type CustomPropMount,
  type InteriorAuditGate,
  type InteriorAuditMetrics,
  type InteriorAuditReport,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type InteriorSunShaftQuad,
  MIN_VANILLA_HEADROOM_BLOCKS,
  type PlayableInteriorMeta,
  type VanillaNbtLoweringIR,
} from '../contract';
import { type CellSolids } from '../meta/physics';
import { type StructureCatalog } from '../tiles';

export const SEMANTIC_INTERIOR_GATE_IDS = [
  'chair_facing_wall',
  'backwards_wall_furniture',
  'blocked_seat_entry',
  'blocked_station_access',
  'unpaired_seat_misaligned',
] as const;

interface InteriorAuditInput {
  readonly room: InteriorRoomInput;
  readonly ir: InteriorSubVoxelIR;
  readonly circulation: CirculationSnapshot;
  readonly solids: CellSolids;
  readonly sunShafts: readonly InteriorSunShaftQuad[];
  readonly playableMeta: PlayableInteriorMeta;
  readonly surfaceItems?: InteriorRoomInput['props'];
  readonly mounts?: readonly CustomPropMount[];
  readonly nbt?: VanillaNbtLoweringIR;
}

const makeGate = (
  id: string,
  passed: boolean,
  message: string,
  fix: string,
  targets?: readonly string[],
): InteriorAuditGate => ({ id, passed, message, fix, ...(targets ? { targets } : {}) });

const countShellLayers = ({ architecture: a }: InteriorRoomInput): number =>
  1 +
  (a.baseboard !== 'none' ? 1 : 0) +
  (a.wainscot !== 'none' ? 1 : 0) +
  (a.molding && a.molding !== 'none' ? 1 : 0) +
  (a.ceiling !== 'flat' ? 1 : 0);

const computeClearPathRatio = (room: InteriorRoomInput, snapshot: CirculationSnapshot): number => {
  const w = Math.max(1, room.bounds_to[0] - room.bounds_from[0] + 1);
  const d = Math.max(1, room.bounds_to[2] - room.bounds_from[2] + 1);
  return round4(clamp01(snapshot.clear_path_cells.length / Math.max(1, w * d * 0.45)));
};

const computeOrganicDelta = (catalog: StructureCatalog, room: InteriorRoomInput): number =>
  round4(
    Math.abs(
      room.style_dna.organic -
        0.5 *
          (catalog.style(room.style_dna.arch).organic + catalog.style(room.style_dna.furn).organic),
    ),
  );

const hookDiversityRatio = (meta: PlayableInteriorMeta): number =>
  clamp01(new Set(meta.hooks.map((h) => (h.kind === 'slide' ? 'hinge' : h.kind))).size / 4);

const computeClutterMatchRatio = ({ surfaceItems, mounts }: InteriorAuditInput): number => {
  const requested = surfaceItems?.filter((p) => p.scatter);
  if (!requested?.length) return 1;
  const byId = new Map(mounts?.map((m) => [m.id, m]));
  const matched = requested.filter(({ id, profile, asset_alias, query, scatter }) => {
    const placed = byId.get(id);
    return (
      placed?.mount_on === 'counter_top' &&
      placed.asset_alias === asset_alias &&
      byId.has(scatter!.on) &&
      profile &&
      query &&
      tagMatcher(query)(profile.tags)
    );
  });
  return round4(matched.length / requested.length);
};

const checkStairSideGate = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
  kind: 'entry' | 'exit',
): InteriorAuditGate => {
  const blocked: string[] = [];
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of kind === 'entry' ? st.entry_cells : st.exit_cells) {
      if (y === snapshot.bounds.floorY && regionAt(snapshot, x, z) === 0)
        blocked.push(`${st.id}@(${x},${y},${z})`);
    }
  }
  const label = kind === 'entry' ? 'bottom entry' : 'top exit';
  return makeGate(
    kind === 'entry' ? 'stair_entry_blocked' : 'stair_exit_blocked',
    blocked.length === 0,
    blocked.length === 0
      ? `All staircase ${label} landings are clear and inside walkable room bounds.`
      : `Blocked staircase ${label}: ${blocked.join(', ')}.`,
    `Keep >= 2 walkable blocks clear in front of every staircase ${label}.`,
    blocked,
  );
};

const checkDoorToStairGate = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
): InteriorAuditGate => {
  const { floorY } = snapshot.bounds;
  const doors = room.openings.filter(
    (o) =>
      (o.kind === 'door' || o.kind === 'arch' || o.kind === 'arcade') && o.from[1] <= floorY + 1,
  );
  const stairTargets: { readonly id: string; readonly cell: IntVec3 }[] = [];
  for (const st of room.stairs ?? []) {
    const c =
      st.entry_cells.find((p) => p[1] === floorY) ?? st.exit_cells.find((p) => p[1] === floorY);
    if (c) stairTargets.push({ id: st.id, cell: c });
  }
  const broken: string[] = [];
  for (const op of doors) {
    const [dx, , dz] = openingInwardCell(op);
    const doorRegion = regionAt(snapshot, dx, dz);
    for (const st of stairTargets) {
      if (doorRegion === 0 || regionAt(snapshot, st.cell[0], st.cell[2]) !== doorRegion)
        broken.push(`${op.id}->${st.id}`);
    }
  }
  return makeGate(
    'door_to_stair_disconnected',
    broken.length === 0,
    broken.length === 0
      ? 'All room doorways connect cleanly to staircase landings.'
      : `Disconnected door-to-stair paths: ${broken.join(', ')}.`,
    'Ensure the Circulation Spine connects every doorway to every staircase without furniture obstruction.',
    broken,
  );
};

/** Evaluates stair entry/exit clearance and door-to-stair connectivity hard gates for one room. */
const evaluateInteriorCirculationGates = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
): readonly InteriorAuditGate[] => [
  checkStairSideGate(room, snapshot, 'entry'),
  checkStairSideGate(room, snapshot, 'exit'),
  checkDoorToStairGate(room, snapshot),
];

const findAdjacentFocal = (
  rect: CellRect,
  y: number,
  selfId: string,
  index: FacingIndex,
): InteriorPropSpec | undefined => {
  for (const side of ['north', 'south', 'east', 'west'] as const) {
    for (const [x, z] of frontCellsOfRect(rect, side)) {
      const hit = index.atCell(x, z, y, selfId);
      if (hit && isFocalProp(hit)) return hit;
    }
  }
  return undefined;
};

const directionTowardTarget = (from: CellRect, to: CellRect): CardinalFacing => {
  const dx = (to.x0 + to.x1) * 0.5 - (from.x0 + from.x1) * 0.5;
  const dz = (to.z0 + to.z1) * 0.5 - (from.z0 + from.z1) * 0.5;
  return Math.abs(dx) >= Math.abs(dz) ? (dx >= 0 ? 'east' : 'west') : dz >= 0 ? 'south' : 'north';
};

const indexGroupFocals = (props: readonly InteriorPropSpec[]) => {
  const groups = new Map<string, { readonly first: InteriorPropSpec; second?: InteriorPropSpec }>();
  for (const p of props) {
    if (!p.group_id || !isFocalProp(p)) continue;
    const g = groups.get(p.group_id);
    if (!g) groups.set(p.group_id, { first: p });
    else if (!g.second && g.first.id !== p.id) g.second = p;
  }
  return groups;
};

const checkSeatAlignment = (ctx: InteriorAccessContext): InteriorAuditGate => {
  const groups = indexGroupFocals(ctx.props);
  const targets: string[] = [];
  const hints: string[] = [];
  for (const p of ctx.props) {
    if (!isSeat(p)) continue;
    const rect = propCellRect(p);
    if (findFocalAlongRay(rect, effectivePropFacing(p), p.at[1], p.id, ctx.env, ctx.index, 2))
      continue;
    const g = p.group_id ? groups.get(p.group_id) : undefined;
    const expected =
      findAdjacentFocal(rect, p.at[1], p.id, ctx.index) ??
      (g?.first.id === p.id ? g.second : g?.first);
    if (!expected) continue;
    targets.push(p.id);
    hints.push(
      `set ${p.id} facing=${directionTowardTarget(rect, propCellRect(expected))} toward ${expected.id}`,
    );
  }
  return makeGate(
    'unpaired_seat_misaligned',
    targets.length === 0,
    targets.length === 0
      ? 'All paired/adjacent seats are aligned toward their focal table, terminal, or hearth.'
      : `Misaligned seat(s): ${hints.join('; ')}.`,
    targets.length === 0
      ? 'Keep seats oriented toward adjacent tables, counters, terminals, and fireplaces.'
      : `Reorient misaligned seat(s): ${hints.join('; ')}.`,
    targets,
  );
};

const collectWallFacingIssues = (ctx: InteriorAccessContext) => {
  const wallSeatTargets: string[] = [];
  const wallSeatDetails: string[] = [];
  const backTargets: string[] = [];
  const backDetails: string[] = [];
  for (const p of ctx.props) {
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    const frontHitsWall = frontCellsOfRect(rect, f).some(([x, z]) =>
      isWallOrPartitionCell(ctx.env, x, z, p.at[1], p.zone_id),
    );
    if (isSeat(p) && frontHitsWall) {
      wallSeatTargets.push(p.id);
      wallSeatDetails.push(`${p.id} (facing ${f} at ${p.at.join(',')})`);
    }
    if (
      p.against === 'wall' &&
      (frontHitsWall ||
        isWallBackedFrontBlockedWithOpenBack(p, rect, f, (x, z) =>
          isWalkableForAccess(ctx, x, z, p.at[1], p.zone_id),
        ))
    ) {
      backTargets.push(p.id);
      backDetails.push(`${p.id} (facing ${f} at ${p.at.join(',')})`);
    }
  }
  return { wallSeatTargets, wallSeatDetails, backTargets, backDetails };
};

/** Evaluates semantic facing, wall-backing, entry/station clearance, and seat alignment hard gates. */
const evaluateInteriorSemanticGates = (
  room: InteriorRoomInput,
  snapshot: CirculationSnapshot,
): readonly InteriorAuditGate[] => {
  const ctx: InteriorAccessContext = {
    env: { room, ...snapshot },
    props: room.props ?? [],
    index: snapshot.propIndex,
    reachable: snapshot.reachable,
    surface_y_b: snapshot.surface_y_b,
    elevated_reachable: snapshot.elevated_reachable,
  };
  const { wallSeatTargets, wallSeatDetails, backTargets, backDetails } =
    collectWallFacingIssues(ctx);
  const stationTargets = [
    ...snapshot.blocked_station_ids,
    ...snapshot.blocked_story_ids,
    ...snapshot.blocked_door_ids,
  ];
  return [
    makeGate(
      'chair_facing_wall',
      wallSeatTargets.length === 0,
      wallSeatTargets.length === 0
        ? 'All seats orient away from adjacent solid walls with knee/entry clearance.'
        : `Seat(s) facing directly into wall: ${wallSeatDetails.join('; ')}.`,
      wallSeatTargets.length === 0
        ? 'Keep seats oriented away from walls toward focal props or open interior space.'
        : `Rotate seat(s) [${wallSeatTargets.join(', ')}] away from the adjacent wall or move 1+ blocks inward.`,
      wallSeatTargets,
    ),
    makeGate(
      'backwards_wall_furniture',
      backTargets.length === 0,
      backTargets.length === 0
        ? 'All wall-backed furniture faces open interior space.'
        : `Backwards wall furniture detected: ${backDetails.join('; ')}.`,
      backTargets.length === 0
        ? 'Keep wall-backed shelving, cabinets, display cases, and fireplaces facing the room.'
        : `Flip facing on [${backTargets.join(', ')}] so back hugs the wall and front faces open space.`,
      backTargets,
    ),
    makeGate(
      'blocked_seat_entry',
      snapshot.blocked_seat_ids.length === 0,
      snapshot.blocked_seat_ids.length === 0
        ? 'All seats have >= 1 reachable walkable entry cell.'
        : `Seat(s) with blocked entry access: ${snapshot.blocked_seat_ids.join(', ')}.`,
      snapshot.blocked_seat_ids.length === 0
        ? 'Keep at least one walkable access cell adjacent to or in front of each seat.'
        : `Clear >= 1 walkable access cell for seat(s) [${snapshot.blocked_seat_ids.join(', ')}].`,
      snapshot.blocked_seat_ids,
    ),
    makeGate(
      'blocked_station_access',
      stationTargets.length === 0,
      stationTargets.length === 0
        ? 'All stations, counters, terminals, and doorways have walkable front access.'
        : `Blocked station or doorway access: ${stationTargets.join(', ')}.`,
      stationTargets.length === 0
        ? 'Keep >= 1 open walkable cell in front of stations and doorways.'
        : `Clear >= 1 walkable access cell in front of [${stationTargets.join(', ')}].`,
      stationTargets,
    ),
    checkSeatAlignment(ctx),
  ];
};

const buildVanillaGates = (nbt: VanillaNbtLoweringIR | undefined): readonly InteriorAuditGate[] => {
  if (!nbt) return [];
  const { clearance } = nbt;
  return [
    makeGate(
      'vanilla_headroom',
      clearance.min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS,
      `Vanilla NBT headroom is ${clearance.min_headroom_b.toFixed(2)}b (min ${MIN_VANILLA_HEADROOM_BLOCKS}b).`,
      'Keep at least 2 blocks clear in the lowered vanilla target.',
    ),
    makeGate(
      'vanilla_unblocked_openings',
      clearance.blocked_opening_count === 0,
      `Vanilla NBT: ${clearance.blocked_opening_count} blocked protected opening cell(s).`,
      'Keep the vanilla opening clearance cells clear.',
    ),
    makeGate(
      'vanilla_clearance',
      clearance.passed,
      `Vanilla NBT clearance ${clearance.passed ? 'passed' : 'failed'}.`,
      'Resolve clearance violations in the vanilla target.',
    ),
  ];
};

const buildGates = (
  metrics: InteriorAuditMetrics,
  input: InteriorAuditInput,
  finishCheck: { readonly passed: boolean; readonly reason: string },
): readonly InteriorAuditGate[] => {
  const { circulation } = input;
  return [
    makeGate(
      'no_floating_blocks',
      metrics.floating_block_count === 0,
      metrics.floating_block_count === 0
        ? 'All non-hanging interior props are grounded or supported.'
        : `Detected ${metrics.floating_block_count} floating interior box(es).`,
      'Seat all furniture, tabletop stories, and props onto floor or surface_y_16.',
    ),
    makeGate(
      'clear_path_bfs',
      metrics.clear_path_ratio >= 0.25 && circulation.blocked_door_count === 0,
      `BFS clear_path ratio is ${Math.round(metrics.clear_path_ratio * 100)}% (min 25%), ${circulation.blocked_door_count} blocked doorway(s).`,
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
      'Match the interior finishes to the declared room program.',
    ),
    makeGate(
      'canonical_headroom',
      circulation.min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS,
      `Canonical geometry headroom is ${circulation.min_headroom_b.toFixed(2)}b (min ${MIN_VANILLA_HEADROOM_BLOCKS}b).`,
      'Raise low beams, mezzanine soffits, or hanging props to keep >= 2 blocks of headroom.',
    ),
    makeGate(
      'unblocked_openings',
      circulation.blocked_opening_count === 0,
      circulation.blocked_opening_count === 0
        ? 'Canonical geometry: all doors, arches, and windows are unobstructed.'
        : `Canonical geometry: ${circulation.blocked_opening_count} blocked opening(s).`,
      'Keep furniture and counters clear of door/window opening spans.',
    ),
    makeGate(
      'canonical_clearance',
      circulation.passed,
      `Canonical geometry clearance: ${circulation.blocked_seat_count} blocked seat/station access(es), ${circulation.blocked_stair_count} blocked mezzanine stair(s), ${circulation.blocked_opening_count} blocked opening(s), ${circulation.min_headroom_b.toFixed(2)}b headroom (min ${MIN_VANILLA_HEADROOM_BLOCKS}b), ${circulation.clear_path_cells.length} reachable cell(s) (min 1).`,
      'Keep required circulation cells, openings, stairs, and seat/station access clear.',
    ),
    ...buildVanillaGates(input.nbt),
    ...evaluateInteriorCirculationGates(input.room, circulation),
    ...evaluateInteriorSemanticGates(input.room, circulation),
  ];
};

const buildSubmetrics = (
  m: InteriorAuditMetrics,
  hookDiv: number,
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
      0.65 * ramp(m.clear_path_ratio, 0.25, 0.65) +
        0.35 * ramp(m.comfortable_headroom_ratio, 0.6, 0.95),
      20,
      m.clear_path_ratio,
      0.6,
      `${Math.round(m.clear_path_ratio * 100)}% BFS clear_path, ${m.min_headroom_b.toFixed(1)}b min headroom, ${Math.round(m.comfortable_headroom_ratio * 100)}% with >= 3b headroom`,
    ),
    auditSubmetric(
      'interior.playable',
      'Playable & Spatial Audio Hooks',
      0.5 * ramp(m.playable_hook_count, 2, 5) + 0.5 * hookDiv,
      10,
      m.playable_hook_count,
      5,
      `${m.playable_hook_count} hook(s), ${Math.round(hookDiv * 100)}% kind diversity`,
    ),
    auditSubmetric(
      'interior.integrity',
      'Canonical Structural Integrity',
      (m.floating_block_count === 0 ? 0.5 : 0) + (m.blocked_opening_count === 0 ? 0.5 : 0),
      10,
      m.floating_block_count + m.blocked_opening_count,
      0,
      `${m.floating_block_count} floating, ${m.blocked_opening_count} blocked opening(s)`,
    ),
  ];
};

const activityCoverage = (room: InteriorRoomInput): number => {
  const required = room.program?.slots.filter((slot) => slot.required) ?? [];
  if (!required.length) return 1;
  const covered = required.filter(
    ({ query, count }) => matchingPlacements(room.props ?? [], query) >= (count?.[0] ?? 1),
  );
  return round4(covered.length / required.length);
};

const checkFinishAppropriateness = (
  arch: InteriorRoomInput['architecture'],
  finish: NonNullable<InteriorRoomInput['program']>['finish'],
) => {
  const mismatch = (['floor_pattern', 'baseboard', 'ceiling', 'molding'] as const).filter(
    (field) => finish?.[field] !== undefined && finish[field] !== arch[field],
  );
  const reasons: string[] = [...mismatch];
  if (finish?.wainscot !== undefined && finish.wainscot !== (arch.wainscot !== 'none'))
    reasons.push('wainscot');
  return {
    passed: !reasons.length,
    reason: reasons.length
      ? 'Conflicting program finishes: ' + reasons.join(', ')
      : 'No conflicting program finishes.',
  };
};

/** Evaluates interior quality audit across room activities, finishes, lighting, circulation, and hooks. */
export const evaluateInteriorAudit = (
  catalog: StructureCatalog,
  input: InteriorAuditInput,
): InteriorAuditReport => {
  const { room, ir, circulation, solids, sunShafts, playableMeta } = input;
  const finishCheck = checkFinishAppropriateness(room.architecture, room.program?.finish);
  const windowOpenings = room.openings.filter(
    (o) => o.kind === 'window' || o.kind === 'bay_window' || o.kind === 'arcade',
  ).length;
  const metrics: InteriorAuditMetrics = {
    volume_feature_count: room.volumes.length,
    shell_layer_count: countShellLayers(room),
    light_fixture_count: playableMeta.hooks.filter((h) => h.kind === 'toggle_light').length,
    sunlit_opening_count: new Set(sunShafts.map((s) => s.opening_id)).size,
    organic_calibration_delta: computeOrganicDelta(catalog, room),
    clear_path_ratio: computeClearPathRatio(room, circulation),
    min_headroom_b: circulation.min_headroom_b,
    comfortable_headroom_ratio: circulation.comfortable_headroom_ratio,
    floating_block_count: countFloatingBoxes(room, ir, solids, input.mounts),
    blocked_opening_count: circulation.blocked_opening_count,
    playable_hook_count: playableMeta.hooks.length,
    activity_completeness_ratio: activityCoverage(room),
    clutter_match_ratio: computeClutterMatchRatio(input),
    finish_appropriate: finishCheck.passed,
  };
  const hard_gates = buildGates(metrics, input, finishCheck);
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
