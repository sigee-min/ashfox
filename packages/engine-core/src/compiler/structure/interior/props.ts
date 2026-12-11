import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import { diningChairPoses, snapRotateFacing } from './zoneRect';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type ConcretePropKind,
  type InteriorPropKind,
  type InteriorPropSpec,
  type MountSurface,
  type PlayableInteriorHook,
  type StyleDna,
  type StyleDnaArch,
  type SubVoxelBoxIR,
} from './contract';
import { hasPropRole, SEAT_PROP_KINDS } from './facingEnv';
import {
  NO_JOINS,
  box16,
  buildCounterBoxes,
  buildPewBoxes,
  buildSofaBoxes,
  buildTableBoxes,
  finalizeLocalBoxes,
  materialsForStyle,
  resolvePropPose,
  signedSeed,
  type JoinEdges,
  type LocalBoxDraft,
  type StyleMaterials,
} from './propsGeo';
import {
  buildAnvilBoxes,
  buildBenchBoxes,
  buildCookingStoveBoxes,
  buildFireplaceBoxes,
  buildGrainSacksBoxes,
  buildLinenBasketBoxes,
  buildLoomBoxes,
  buildPotRackBoxes,
  buildQuenchTroughBoxes,
  buildSpiceShelfBoxes,
  buildToolRackBoxes,
  buildWashstandBoxes,
  buildWoodpileBoxes,
} from './propsCraft';
import {
  buildBedBoxes,
  buildCeilingLightBoxes,
  buildChairBoxes,
  buildCushionBoxes,
  buildNightstandBoxes,
  buildRugBoxes,
  buildShelvingBoxes,
  buildStoolBoxes,
  buildStorageBoxes,
  buildTerminalBoxes,
} from './propsUnits';
import { resolveJoinEdges, type PropJoinGroup } from './propsJoin';
import type { CustomPropMount } from './types';

interface PropCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_16: number;
}

interface CompiledPropsBundle {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly surface_y_map: ReadonlyMap<string, number>;
}

/** Computes reciprocal neighbor join flags once across all props using a contacting-edge index. */
export const resolveInteriorPropJoins = (
  specs: readonly InteriorPropSpec[],
  defaultFurn: StyleDnaArch,
): readonly JoinEdges[] =>
  resolveJoinEdges(specs, (spec) => {
    const { variant, sizeB } = resolvePropGeometry(spec, defaultFurn);
    return variant.joinGroup ? { group: variant.joinGroup, sizeB } : undefined;
  });

interface OrganicTransform {
  readonly rotation_y_deg: number;
  readonly offset_x_16: number;
  readonly offset_z_16: number;
}

/** Deterministic organic micro-rotation and sub-voxel offset calibrated by organic in [0, 1]. */
export const computeOrganicTransform = (
  seed: number,
  id: string,
  organic: number,
  explicitDeg?: number,
  isMovableSeat = false,
  isCasualFloorProp = false,
): OrganicTransform => {
  const level = clamp01(organic);
  if (explicitDeg !== undefined) {
    return { rotation_y_deg: explicitDeg, offset_x_16: 0, offset_z_16: 0 };
  }
  if (level <= 0 || (!isMovableSeat && !isCasualFloorProp)) {
    return { rotation_y_deg: 0, offset_x_16: 0, offset_z_16: 0 };
  }
  const ampYaw = isMovableSeat ? 16 : 8;
  const ampOff = isMovableSeat ? 2 : 1.1;
  const yaw = Math.round(signedSeed(seed, `${id}:yaw`) * ampYaw * level * 10) / 10;
  const ox = Math.round(signedSeed(seed, `${id}:ox`) * ampOff * level * 10) / 10;
  const oz = Math.round(signedSeed(seed, `${id}:oz`) * ampOff * level * 10) / 10;
  return { rotation_y_deg: yaw, offset_x_16: ox, offset_z_16: oz };
};

interface DraftCtx {
  readonly spec: InteriorPropSpec;
  readonly w16: number;
  readonly d16: number;
  readonly mat: StyleMaterials;
  readonly joins: JoinEdges;
  readonly style: StyleDna['furn'];
  readonly seed: number;
}

interface PropGeometryVariant {
  readonly build: (c: DraftCtx) => readonly LocalBoxDraft[];
  readonly joinGroup?: PropJoinGroup;
}

interface PropDefinition {
  readonly variant: (style: StyleDnaArch) => PropGeometryVariant;
  readonly surfaceHeight16: number;
  readonly wallSurfaceHeight16?: number;
  readonly tagAll?: true;
  readonly fixedDepthB?: number;
}

const prop = (
  build: PropGeometryVariant['build'],
  surfaceHeight16: number,
  metadata: Omit<PropDefinition, 'variant' | 'surfaceHeight16'> & {
    readonly joinGroup?: PropJoinGroup;
  } = {},
): PropDefinition => {
  const { joinGroup, ...rest } = metadata;
  const fixedVariant: PropGeometryVariant = joinGroup ? { build, joinGroup } : { build };
  return { variant: () => fixedVariant, surfaceHeight16, ...rest };
};

const SOFA_PEW_VARIANT: PropGeometryVariant = {
  build: (c) => buildPewBoxes(c.w16, c.mat),
};

const SOFA_UPHOLSTERED_VARIANT: PropGeometryVariant = {
  build: (c) => buildSofaBoxes(c.w16, c.mat, c.joins),
  joinGroup: 'sofa',
};

/** Exhaustive concrete geometry and its local metadata; composite AST groupings expand separately. */
const PROP_DEFINITIONS: Readonly<Record<ConcretePropKind, PropDefinition>> = {
  table: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style), 16, {
    joinGroup: 'table',
  }),
  dining_set: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, false, c.style), 16),
  low_table: prop((c) => buildTableBoxes(c.w16, c.d16, c.mat, c.joins, true, c.style), 8),
  counter: prop((c) => buildCounterBoxes(c.w16, c.d16, c.mat, false, c.style), 14),
  l_counter: prop((c) => buildCounterBoxes(c.w16, c.d16, c.mat, true, c.style), 14),
  sofa: {
    variant: (style) => (style === 'gothic' ? SOFA_PEW_VARIANT : SOFA_UPHOLSTERED_VARIANT),
    surfaceHeight16: 8.5,
    fixedDepthB: 1,
  },
  chair: prop((c) => buildChairBoxes(c.mat, false), 8.5),
  swivel_chair: prop((c) => buildChairBoxes(c.mat, true), 9),
  stool: prop((c) => buildStoolBoxes(c.mat), 11.4),
  cushion: prop((c) => buildCushionBoxes(c.mat), 2.8),
  rug: prop((c) => buildRugBoxes(c.w16, c.d16, c.mat), 0.75, { tagAll: true }),
  bed: prop((c) => buildBedBoxes(c.w16, c.d16, c.mat), 9.4),
  nightstand: prop((c) => buildNightstandBoxes(c.mat), 12.4),
  shelving: prop((c) => buildShelvingBoxes(c.w16, c.mat, c.spec.mount_on === 'wall', c.seed), 28, {
    wallSurfaceHeight16: 1.5,
  }),
  wall_shelf: prop((c) => buildShelvingBoxes(c.w16, c.mat, true, c.seed), 1.5),
  terminal: prop((c) => buildTerminalBoxes(c.w16, c.mat, c.joins), 12, {
    joinGroup: 'terminal',
    fixedDepthB: 1,
  }),
  console_terminal: prop((c) => buildTerminalBoxes(c.w16, c.mat, c.joins), 12, {
    joinGroup: 'terminal',
    fixedDepthB: 1,
  }),
  fireplace: prop((c) => buildFireplaceBoxes(c.w16, c.mat), 25),
  barrel_rack: prop((c) => buildStorageBoxes('barrel_rack', c.w16, c.mat), 14),
  display_case: prop((c) => buildStorageBoxes('display_case', c.w16, c.mat), 25.5),
  cabinet: prop((c) => buildStorageBoxes('cabinet', c.w16, c.mat), 24),
  wardrobe: prop((c) => buildStorageBoxes('wardrobe', c.w16, c.mat), 30.5),
  holo_screen: prop((c) => buildStorageBoxes('holo_screen', c.w16, c.mat), 3),
  pendant: prop((c) => buildCeilingLightBoxes('pendant', c.mat, c.spec.drop_b), 12, {
    tagAll: true,
  }),
  chandelier: prop((c) => buildCeilingLightBoxes('chandelier', c.mat, c.spec.drop_b), 16, {
    tagAll: true,
  }),
  custom_prop: prop((c) => [box16('mount_base', 4, 0, 4, 12, 8, 12, c.mat.accent)], 8),
  cooking_stove: prop((c) => buildCookingStoveBoxes(c.w16, c.mat), 15.2),
  pot_rack: prop((c) => buildPotRackBoxes(c.w16, c.mat), 14, { tagAll: true }),
  washstand: prop((c) => buildWashstandBoxes(c.mat), 12.6),
  loom: prop((c) => buildLoomBoxes(c.w16, c.mat), 26.6),
  woodpile: prop((c) => buildWoodpileBoxes(c.mat), 9.4),
  grain_sacks: prop((c) => buildGrainSacksBoxes(c.mat), 10.2),
  linen_basket: prop((c) => buildLinenBasketBoxes(c.mat), 10.2),
  spice_shelf: prop((c) => buildSpiceShelfBoxes(c.w16, c.mat), 6.6, { tagAll: true }),
  tool_rack: prop((c) => buildToolRackBoxes(c.w16, c.mat), 18.4, { tagAll: true }),
  quench_trough: prop((c) => buildQuenchTroughBoxes(c.w16, c.mat), 11.2),
  anvil: prop((c) => buildAnvilBoxes(c.mat), 15),
  bench: prop((c) => buildBenchBoxes(c.w16, c.mat), 8.6),
};

const isConcretePropKind = (kind: InteriorPropKind): kind is ConcretePropKind =>
  Object.hasOwn(PROP_DEFINITIONS, kind);

const propDefinition = (kind: InteriorPropKind): PropDefinition => {
  if (!isConcretePropKind(kind)) throw new Error(`Unknown concrete interior prop: ${kind}`);
  return PROP_DEFINITIONS[kind];
};

const resolvePropGeometry = (spec: InteriorPropSpec, defaultFurn: StyleDnaArch) => {
  const definition = propDefinition(spec.kind);
  const style = spec.style_override ?? defaultFurn;
  const variant = definition.variant(style);
  const [wB, rawDB] = spec.size ?? [1, 1];
  const sizeB: readonly [number, number] = [wB, definition.fixedDepthB ?? rawDB];
  return { definition, style, variant, sizeB };
};

export const propSurfaceHeight16 = (kind: InteriorPropKind, mountOn?: MountSurface): number => {
  const definition = propDefinition(kind);
  return (
    (mountOn === 'wall' ? definition.wallSurfaceHeight16 : undefined) ?? definition.surfaceHeight16
  );
};

const buildOrganicDetailBoxes = (
  spec: InteriorPropSpec,
  origin16: Vec3,
  w16: number,
  mat: StyleMaterials,
  organic: number,
  seed: number,
): readonly SubVoxelBoxIR[] => {
  if (organic < 0.35) return [];
  if (spec.kind === 'fireplace') {
    const yaw = 14 + Math.round(signedSeed(seed, `${spec.id}:sword`) * 4);
    const lean = [box16('leaning_blade', w16 - 3, 0, 2, w16 - 1.5, 19, 3.5, mat.metal)];
    return finalizeLocalBoxes(
      `${spec.id}:organic`,
      lean,
      origin16,
      w16,
      16,
      spec.facing,
      yaw,
      spec.zone_id,
    );
  }
  if (spec.kind === 'shelving' && spec.mount_on !== 'wall') {
    const yaw = Math.round(7 * organic * 10) / 10;
    const stack = [box16('skew_books', 4, 28, 10, 8, 30.5, 14, mat.fabric)];
    return finalizeLocalBoxes(
      `${spec.id}:organic`,
      stack,
      origin16,
      w16,
      16,
      spec.facing,
      yaw,
      spec.zone_id,
    );
  }
  return [];
};

const buildDiningChairs = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  organic: number,
): { boxes: SubVoxelBoxIR[]; hooks: PlayableInteriorHook[] } => {
  const mat = materialsForStyle(spec.style_override ?? styleDna.furn, styleDna.mood);
  const boxes: SubVoxelBoxIR[] = [];
  const hooks: PlayableInteriorHook[] = [];
  diningChairPoses(spec).forEach((pose, idx) => {
    const chairId = `${spec.id}:chair_${idx}`;
    const j = computeOrganicTransform(seed, chairId, organic, undefined, true);
    const organicYaw =
      Math.abs(j.rotation_y_deg) < 4 && organic >= 0.5
        ? 12 * (idx % 2 === 0 ? 1 : -1)
        : j.rotation_y_deg;
    const resolved = resolvePropPose(
      [pose.cx - 0.5, spec.at[1], pose.cz - 0.5],
      SUBVOXEL_UNITS_PER_BLOCK,
      SUBVOXEL_UNITS_PER_BLOCK,
      pose.facing,
      j.offset_x_16,
      j.offset_z_16,
      pose.remDeg + organicYaw,
    );
    boxes.push(
      ...finalizeLocalBoxes(
        chairId,
        buildChairBoxes(mat, false),
        resolved.origin16,
        SUBVOXEL_UNITS_PER_BLOCK,
        SUBVOXEL_UNITS_PER_BLOCK,
        pose.facing,
        resolved.rotationYDeg,
        spec.zone_id,
      ),
    );
    hooks.push({
      kind: 'sit',
      id: `${chairId}:sit`,
      position: resolved.anchorPos,
      facing: pose.facing,
      seat_height_16: 8.5,
      prop_id: chairId,
    });
  });
  return { boxes, hooks };
};

const emitLitPropHooks = (
  spec: InteriorPropSpec,
  centerPos: Vec3,
  mat: StyleMaterials,
  hooks: PlayableInteriorHook[],
): void => {
  if (hasPropRole(spec.kind, 'ceiling_light_hook')) {
    hooks.push({
      kind: 'toggle_light',
      id: `${spec.id}:light`,
      position: centerPos,
      color: mat.emissiveColor,
      default_on: true,
      light_id: `${spec.id}:glow`,
    });
    return;
  }
  const isFire = hasPropRole(spec.kind, 'hearth_hooks');
  if (!isFire && !hasPropRole(spec.kind, 'tech_hooks')) return;
  hooks.push(
    {
      kind: 'toggle_light',
      id: `${spec.id}:light`,
      position: centerPos,
      color: isFire ? mat.emberCoreColor : mat.emissiveColor,
      default_on: true,
      light_id: `${spec.id}:glow`,
    },
    {
      kind: 'audio_emitter',
      id: `${spec.id}:audio`,
      cue_kind: isFire ? 'fire_loop' : 'tech_hum',
      sound_id: isFire ? 'hearth_fire_loop' : 'console_tech_hum',
      position: centerPos,
      radius: isFire ? 7 : 5,
      gain_db: isFire ? -12 : -18,
    },
  );
};

const collectPropHooks = (
  spec: InteriorPropSpec,
  centerPos: Vec3,
  mat: StyleMaterials,
): readonly PlayableInteriorHook[] => {
  const hookFacing =
    spec.rotation_deg !== undefined
      ? snapRotateFacing(spec.facing, spec.rotation_deg).facing
      : spec.facing;
  const hooks: PlayableInteriorHook[] = [];
  if (SEAT_PROP_KINDS.has(spec.kind)) {
    hooks.push({
      kind: 'sit',
      id: `${spec.id}:sit`,
      position: centerPos,
      facing: hookFacing,
      seat_height_16: propSurfaceHeight16(spec.kind),
      prop_id: spec.id,
    });
  }
  if (hasPropRole(spec.kind, 'station_hook')) {
    hooks.push({
      kind: 'station',
      id: `${spec.id}:station`,
      position: centerPos,
      facing: hookFacing,
      station_kind: spec.kind,
    });
  }
  if (hasPropRole(spec.kind, 'hinge_hook')) {
    hooks.push({
      kind: 'hinge',
      id: `hinge_${spec.id}`,
      position: centerPos,
      facing: hookFacing,
      pivot: centerPos,
      travel: 90,
      target_id: spec.id,
    });
  }
  emitLitPropHooks(spec, centerPos, mat, hooks);
  return hooks;
};

const buildCustomMounts = (
  spec: InteriorPropSpec,
  pivot16: Vec3,
  rotDeg: number,
): readonly CustomPropMount[] => {
  if (!spec.asset_alias && spec.kind !== 'custom_prop') return [];
  return [
    {
      id: spec.id,
      asset_alias: spec.asset_alias ?? spec.id,
      at_16: pivot16,
      mount_on: spec.mount_on ?? 'floor',
      facing: spec.facing,
      rotation_y_deg: rotDeg,
      ...(spec.zone_id ? { zone_id: spec.zone_id } : {}),
    },
  ];
};

/** Compiles a single parametric 1/16 interior prop with organic micro-jitter and mounts. */
export const compileInteriorProp = (
  spec: InteriorPropSpec,
  styleDna: StyleDna,
  seed: number,
  joins: JoinEdges = NO_JOINS,
): PropCompileResult => {
  const { definition, style: arch, variant, sizeB } = resolvePropGeometry(spec, styleDna.furn);
  const mat = materialsForStyle(arch, styleDna.mood);
  const organic = clamp01(spec.organic_jitter ?? styleDna.organic);
  const [wB, dB] = sizeB;
  const [w16, d16] = [wB * SUBVOXEL_UNITS_PER_BLOCK, dB * SUBVOXEL_UNITS_PER_BLOCK];
  const tr = computeOrganicTransform(
    seed,
    spec.id,
    organic,
    spec.rotation_deg,
    hasPropRole(spec.kind, 'movable_seat'),
    hasPropRole(spec.kind, 'casual_floor_jitter'),
  );
  const resolved = resolvePropPose(
    spec.at,
    w16,
    d16,
    spec.facing,
    tr.offset_x_16,
    tr.offset_z_16,
    tr.rotation_y_deg,
  );
  const drafts = variant.build({ spec, w16, d16, mat, joins, style: arch, seed });
  const boxes = [
    ...finalizeLocalBoxes(
      spec.id,
      drafts,
      resolved.origin16,
      w16,
      d16,
      spec.facing,
      resolved.rotationYDeg,
      spec.zone_id,
    ),
    ...buildOrganicDetailBoxes(spec, resolved.origin16, w16, mat, organic, seed),
  ].map((b) => (definition.tagAll ? { ...b, semantic_tag: spec.kind } : b));
  const hooks = [...collectPropHooks(spec, resolved.anchorPos, mat)];
  if (spec.kind === 'dining_set') {
    const chairs = buildDiningChairs(spec, styleDna, seed, organic);
    boxes.push(...chairs.boxes);
    hooks.push(...chairs.hooks);
  }
  return {
    boxes,
    custom_mounts: buildCustomMounts(spec, resolved.pivot16, resolved.rotationYDeg),
    hooks,
    surface_y_16: resolved.origin16[1] + propSurfaceHeight16(spec.kind, spec.mount_on),
  };
};

/** Compiles an entire list of room props with automatic neighbor joining and surface lookup. */
export const compileInteriorProps = (
  specs: readonly InteriorPropSpec[],
  styleDna: StyleDna,
  seed: number,
): CompiledPropsBundle => {
  const boxes: SubVoxelBoxIR[] = [];
  const custom_mounts: CustomPropMount[] = [];
  const hooks: PlayableInteriorHook[] = [];
  const surface_y_map = new Map<string, number>();
  const joinList = resolveInteriorPropJoins(specs, styleDna.furn);
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const res = compileInteriorProp(spec, styleDna, seed, joinList[i]);
    boxes.push(...res.boxes);
    custom_mounts.push(...res.custom_mounts);
    hooks.push(...res.hooks);
    surface_y_map.set(spec.id, res.surface_y_16);
  }
  return { boxes, custom_mounts, hooks, surface_y_map };
};
