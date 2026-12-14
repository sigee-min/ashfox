import type { StructureCatalog } from '../tiles/catalog';
import type { CellSolids } from '../meta/blockPhysics';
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
import {
  MIN_VANILLA_HEADROOM_BLOCKS,
  type InteriorAuditGate,
  type InteriorAuditMetrics,
  type InteriorAuditReport,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type InteriorSunShaftQuad,
  type PlayableInteriorMeta,
  type VanillaNbtLoweringIR,
} from './contract';

import { evaluateInteriorCirculationGates } from './circulation';
import { tagMatcher } from '../../assets/tagQuery';
import type { CustomPropMount } from './types';
import { evaluateInteriorSemanticGates } from './facingAudit';
import { matchingPlacements } from './placementAssets';
import type { CirculationSnapshot } from './solverPath';
import { countFloatingBoxes } from './support';

interface InteriorAuditInput {
  readonly room: InteriorRoomInput;
  readonly ir: InteriorSubVoxelIR;
  /** Final walkability of `ir.boxes`, as validated by the layout solver. */
  readonly circulation: CirculationSnapshot;
  /** Final solid block geometry of the structure, after every room's carves. */
  readonly solids: CellSolids;
  readonly sunShafts: readonly InteriorSunShaftQuad[];
  readonly playableMeta: PlayableInteriorMeta;
  readonly surfaceItems?: InteriorRoomInput['props'];
  readonly mounts?: readonly CustomPropMount[];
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

/** Score normalization, distinct from the snapshot's raw walkable fraction. */
const computeClearPathRatio = (room: InteriorRoomInput, snapshot: CirculationSnapshot): number => {
  const w = Math.max(1, room.bounds_to[0] - room.bounds_from[0] + 1);
  const d = Math.max(1, room.bounds_to[2] - room.bounds_from[2] + 1);
  return round4(clamp01(snapshot.clear_path_cells.length / Math.max(1, w * d * 0.45)));
};

const computeOrganicDelta = (catalog: StructureCatalog, room: InteriorRoomInput): number => {
  const target =
    0.5 * (catalog.style(room.style_dna.arch).organic + catalog.style(room.style_dna.furn).organic);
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

/** The target lowering is separate evidence, never a replacement for canonical geometry. */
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

const buildCanonicalGates = (circulation: CirculationSnapshot): readonly InteriorAuditGate[] => [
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
];

const buildGates = (
  metrics: InteriorAuditMetrics,
  input: InteriorAuditInput,
  finishCheck: { readonly passed: boolean; readonly reason: string },
): readonly InteriorAuditGate[] => {
  const { circulation } = input;
  const semanticGates = evaluateInteriorSemanticGates(input.room, input.circulation).map((g) =>
    makeGate(g.id, g.passed, g.message, g.fix, g.targets),
  );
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
    ...buildCanonicalGates(circulation),
    ...buildVanillaGates(input.nbt),
    ...evaluateInteriorCirculationGates(input.room, circulation),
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

const activityCoverage = (room: InteriorRoomInput) => {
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
  const mismatch = ['floor_pattern', 'baseboard', 'ceiling', 'molding'].filter((key) => {
    const field = key as keyof Pick<
      typeof arch,
      'floor_pattern' | 'baseboard' | 'ceiling' | 'molding'
    >;
    return finish?.[field] !== undefined && finish[field] !== arch[field];
  });
  if (finish?.wainscot !== undefined && finish.wainscot !== (arch.wainscot !== 'none'))
    mismatch.push('wainscot');
  return {
    passed: !mismatch.length,
    reason: mismatch.length
      ? 'Conflicting program finishes: ' + mismatch.join(', ')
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
