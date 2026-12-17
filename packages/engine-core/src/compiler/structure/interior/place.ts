import type { Vec3 } from '../../../model/identity';
import {
  type CardinalFacing,
  type IntVec3,
  MAX_STRUCTURE_DIM,
  MAX_STRUCTURE_OPS,
} from '../../../project/structure/contract';
import { fnv1a32 } from '@ashfox/internal-contracts';
import { pickAsset, tagMatcher, type TagQuery } from '../../assets/tagQuery';
import {
  type ClearanceBox,
  type CustomPropMount,
  type InteriorOpeningSpan,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStorySpec,
  type InteriorSubVoxelIR,
  type JoinEdges,
  MIN_VANILLA_HEADROOM_BLOCKS,
  type PlayableInteriorHook,
  qualifyCustomAssetKey,
  STATION_HOOK,
  type StructureRoomMeta,
  type StyleDna,
  SUBVOXEL_UNITS_PER_BLOCK,
  type SubVoxelBoxIR,
  type TranslucentWindowPane,
} from '../contract';
export {
  effectiveFacingFor,
  effectivePropFacing,
  propCellRect,
  propFitsBounds,
  propFootprintCoords,
  walkingSurfaceY,
} from './volume';
import {
  effectiveFacingFor,
  effectivePropFacing,
  modelPivot,
  modelVolumes,
  orientedPropFootprint,
  orientLocalBox16,
  propCellRect,
  propFitsBounds,
  propFootprintCoords,
  walkingSurfaceY,
  boxCellRange16,
  boxYawCosSin,
  type CellSpan,
  DIRS_4,
  effectivePropYaw,
  hashSeed01,
  isCellBlockedAt,
  type OccupiedMap,
  openingInwardCell,
  propBoxRotation16,
  propHeight,
  propSpanY,
  type ReadonlyOccupiedMap,
  rectToFootprint,
  resolvePlatformRect,
  resolveZoneRect,
  rotateBoxCorner,
  rotatedBoxBounds16,
  type ZoneFootprint,
} from './volume';
import { type CellSolids } from '../meta';
import { northForwardInstanceYaw, OPPOSITE } from '../spatial';
import { defaultBlock, packCellKey, type StructureCatalog } from '../tiles';
import { add3, scale3 } from '../../../math/vec3';
import { canonicalRotatePoint } from '../../../model/transform';
import type { TypedDesign } from '../../../project/program/syntax/schemas';
import { CARDINAL_FACINGS, CLOCKWISE_FACING } from '../../../project/structure/facings';
import type { InteriorPropAst } from '../../../project/structure/interiorDef';
import type { AssetProfile, CellMask, SupportRect } from '../../assets/contract';
import { compileDrapery, generateTranslucentWindowPanes, resolveDraperyTiles } from './glazing';
import { buildInteriorWallDecor, type InteriorBounds, type StructuralOccupancy } from './shell';
import { applyLinear, type EvalState, failEval, type FrameTransform } from '../opsCore';
import { hangingEmissions } from '../../../../../library/sdk/language/interior';
import type { CompiledAnchor } from '../../../hooks/contract';
import {
  facingToNormal,
  transformAnchor as transformHookAnchor,
  transformPoint,
} from '../../../hooks/transform';
export type { InteriorBounds, StructuralOccupancy } from './shell';

const U = SUBVOXEL_UNITS_PER_BLOCK;
import {
  boundsDepth,
  boundsWidth,
  collectBoxFloorSupports,
  collectElevatedLevel,
  hasSurfaceSupport,
  isWindowOpening,
  labelRegions,
  rasterizeLevelHeadroom,
  regionAt,
  STEP_TOLERANCE_B,
  buildCirculationSpine,
  cellIndex,
  isGridAccessCell,
  isInsideBounds,
  isLowMount,
  isMounted,
  isPassable,
  MAX_STEP_OVER_16,
  mountIsBelowStepHeight,
  overlapsDoorway,
  propGridConflict,
  withShellSolids,
  type CirculationSpine,
} from './occupancy';

export const matchingPlacements = (props: readonly InteriorPropSpec[], query: TagQuery) => {
  const match = tagMatcher(query);
  return props.filter((prop) => prop.profile && match(prop.profile.tags)).length;
};

// Only the declaring unit's imports and their public asset_ref exports are visible.
const assetScope = (state: EvalState, owner: string, room: StructureRoomMeta) => {
  const keys = new Map<string, string>();
  for (const { alias, path } of state.units.get(owner)!.imports) {
    const direct = qualifyCustomAssetKey(owner, alias);
    if (state.catalog.profiles?.has(direct)) {
      keys.set(alias, direct);
      continue;
    }
    const target = state.relative(owner, path);
    for (const [name, record] of Object.entries(state.units.get(target)?.records ?? {}))
      if (record.schema === 'asset_ref')
        keys.set(alias + '.' + name, qualifyCustomAssetKey(target, record.value.source));
  }
  const selected = new Map<string, string>();
  const keyFor = (spec: Pick<InteriorPropSpec, 'id' | 'query' | 'scatter' | 'model'>) => {
    if (!spec.query) return keys.get(spec.model ?? '');
    const key =
      selected.get(spec.id) ??
      chooseModel(
        state,
        owner,
        spec.query,
        room.name + '.' + spec.id,
        Boolean(spec.scatter),
        keys,
      )!;
    selected.set(spec.id, key);
    return key;
  };
  return { keys, keyFor };
};

const chooseModel = (
  state: EvalState,
  owner: string,
  query: TagQuery,
  site: string,
  surface: boolean,
  keys: ReadonlyMap<string, string>,
  required = true,
) => {
  const pool = [];
  const selected = new Map<string, string>();
  for (const [ref, key] of keys) {
    const profile = state.catalog.profiles?.get(key);
    if (!profile) return failEval(owner, 'structure.missing-model', 'Missing model for ' + ref);
    state.usedImports.get(owner)?.add(ref.split('.')[0]!);
    if ((profile.mount === 'surface') !== surface) continue;
    const previous = selected.get(profile.id);
    if (!previous) pool.push({ profile, weight: 1 });
    if (!previous || key < previous) selected.set(profile.id, key);
  }
  const picked = pickAsset(query, pool, state.seed, site, required);
  if (!picked.ok && !required) return undefined;
  if (!picked.ok) return failEval(owner, picked.diagnostic.code, picked.diagnostic.message);
  return selected.get(picked.asset.id)!;
};

const placementSize = ({ bounds: { min, max } }: AssetProfile) =>
  [Math.max(1, Math.ceil(max[0] - min[0])), Math.max(1, Math.ceil(max[2] - min[2]))] as const;

export const placementResolver = (
  state: EvalState,
  owner: string,
  room: StructureRoomMeta,
  frame: FrameTransform,
) => {
  const { keys, keyFor } = assetScope(state, owner, room);
  const profiles = new Map<string, AssetProfile>();
  const measure = (ast: InteriorPropAst) => {
    const key = keyFor(ast);
    const profile = key && state.catalog.profiles?.get(key);
    return profile ? { ...ast, size: placementSize(profile) } : ast;
  };
  const bind = (spec: InteriorPropSpec) => {
    if (spec.model) state.usedImports.get(owner)?.add(spec.model.split('.')[0]!);
    return frameModel(bindPlacement(state, owner, spec, keyFor(spec), profiles, room.to[1]), frame);
  };
  const resolve = ({ props: specs = [], openings }: InteriorRoomInput) => {
    if (specs.reduce((sum, s) => sum + (s.scatter?.count ?? 1), 0) > MAX_STRUCTURE_OPS)
      return failEval(owner, 'source.budget', 'Too many placements in ' + room.name);
    const placements = specs.flatMap((input) =>
      input.scatter
        ? Array.from({ length: input.scatter.count }, (_, index) =>
            bind({ ...input, id: input.id + ':' + index }),
          )
        : bind(input),
    );
    fillSlots(state, owner, room, placements, keys, profiles);
    return expandGroups(placements, openings, state, owner, bind, frame.mirrorX);
  };
  return { measure, resolve };
};

// The prefab frame transforms the authored cell before asset resolution. Once
// the footprint is known, move to its lower corner on each reversed axis.
const frameModel = (spec: InteriorPropSpec, frame: FrameTransform): InteriorPropSpec => {
  if (!spec.profile) return spec;
  const { rotation_deg, ...rest } = spec;
  const facing = effectivePropFacing(spec);
  const placement = rotation_deg === undefined ? spec : { ...rest, facing };
  if (spec.group_id || !spec.at_explicit || (!frame.rotate && !frame.mirrorX)) return placement;
  const [dx, , dz] = applyLinear([1, 0, 1], frame);
  const [w, d] = projectedSize(spec, facing);
  const [x, y, z] = spec.at;
  return { ...placement, at: [dx < 0 ? x - w + 1 : x, y, dz < 0 ? z - d + 1 : z] };
};

const arrangementZone = (spec: InteriorPropSpec) => (spec.zone_id ? { zone_id: spec.zone_id } : {});

const expandGroups = (
  placements: InteriorPropSpec[],
  openings: readonly InteriorOpeningSpan[],
  state: EvalState,
  owner: string,
  bind: (input: InteriorPropSpec) => InteriorPropSpec,
  mirrored: boolean,
) => {
  let total = placements.length;
  const result: InteriorPropSpec[] = [];
  for (const spec of placements) {
    if (!spec.arrangement) {
      result.push(spec);
      continue;
    }
    const group = resolveArrangement(state, owner, spec, spec.arrangement);
    const anchor = { ...spec, group_id: spec.id, facing_explicit: true };
    result.push(anchor);
    const zone = arrangementZone(spec);
    const limit = Math.min(total + MAX_STRUCTURE_DIM, MAX_STRUCTURE_OPS);
    for (const [row, item] of group.items.entries()) {
      const id = spec.id + ':' + row;
      const count = slotCount(
        item,
        owner,
        fnv1a32(state.seed + id) >>> 0,
        anchor.size![0] * anchor.size![1],
      );
      total += count;
      if (total > limit)
        return failEval(owner, 'source.budget', 'Too many arrangement members for ' + spec.id);
      const member = {
        ...zone,
        at: spec.at,
        facing: spec.facing,
        query: item.query,
        ...(item.at === 'on_top' ? { scatter: { on: spec.id, count: 1 } } : {}),
      };
      for (let n = 0; n < count; n++) {
        const child = bind({ id: id + ':' + n, ...member });
        result.push(relativePlacement(anchor, child, item, n, openings, owner, mirrored));
      }
    }
  }
  return result;
};

const fillSlots = (
  state: EvalState,
  owner: string,
  room: StructureRoomMeta,
  placements: InteriorPropSpec[],
  keys: ReadonlyMap<string, string>,
  profiles: Map<string, AssetProfile>,
) => {
  for (const [index, slot] of (room.program?.slots ?? []).entries()) {
    const existing = matchingPlacements(placements, slot.query);
    const site = room.name + '.' + index;
    const count = slotCount(
      slot,
      owner,
      fnv1a32(state.seed + site) >>> 0,
      (room.to[0] - room.from[0] - 1) * (room.to[2] - room.from[2] - 1),
    );
    if (placements.length + Math.max(0, count - existing) > MAX_STRUCTURE_OPS)
      return failEval(owner, 'source.budget', 'Too many placements in ' + room.name);
    for (let n = existing; n < count; n++) {
      const id = 'slot:' + index + ':' + n;
      const key = chooseModel(state, owner, slot.query, site + '.' + n, false, keys, slot.required);
      if (!key) break;
      placements.push(
        bindPlacement(
          state,
          owner,
          {
            id,
            query: slot.query,
            ...(slot.group ? { arrangement: slot.group } : {}),
            at: [room.from[0] + 1, room.from[1] + 1, room.from[2] + 1],
            facing: 'north',
          },
          key,
          profiles,
          room.to[1],
        ),
      );
    }
  }
};

const slotCount = (
  slot: {
    count: readonly [number, number] | undefined;
    density: number | undefined;
    required?: boolean;
    activity?: string;
  },
  owner: string,
  hash: number,
  area: number,
) => {
  const [min, max] = slot.count ?? [slot.required ? 1 : 0, area];
  if (
    !Number.isInteger(min) ||
    !Number.isInteger(max) ||
    min < 0 ||
    max < min ||
    max > MAX_STRUCTURE_OPS ||
    (slot.required && min === 0)
  )
    return failEval(
      owner,
      'structure.slot-count',
      'Invalid count for ' + (slot.activity ?? 'arrangement item'),
    );
  if (slot.density !== undefined)
    return Math.max(min, Math.min(max, Math.round(area * slot.density)));
  return slot.count ? min + (hash % (max - min + 1)) : 1;
};

const bindPlacement = (
  state: EvalState,
  ownerPath: string,
  spec: InteriorPropSpec,
  key: string | undefined,
  profiles: Map<string, AssetProfile>,
  ceiling: number,
): InteriorPropSpec => {
  if (!spec.model && !spec.query) return spec;
  const asset_alias = key ?? qualifyCustomAssetKey(ownerPath, spec.model!);
  const model = state.catalog.profiles?.get(asset_alias);
  if (!model)
    return failEval(
      ownerPath,
      'structure.missing-model',
      'Missing model ' + asset_alias + ' for ' + spec.id,
    );
  let profile = profiles.get(asset_alias);
  if (!profile) {
    const footprint = modelMask(model);
    if (!footprint.length)
      return failEval(
        ownerPath,
        'structure.invalid-footprint',
        'Empty or oversized model footprint for ' + spec.id,
      );
    profile = { ...model, footprint };
    profiles.set(asset_alias, profile);
  }
  const material = profile.contact ?? 'stone';
  return placeModel({ ...spec, asset_alias, material }, profile, ownerPath, ceiling);
};

const placeModel = (
  spec: InteriorPropSpec,
  profile: AssetProfile,
  ownerPath: string,
  ceiling: number,
): InteriorPropSpec => {
  if (profile.mount === 'surface' && !spec.scatter)
    return failEval(
      ownerPath,
      'structure.unsupported-mount',
      spec.id + ' requires a support surface',
    );
  const size = placementSize(profile);
  const mount_on =
    profile.mount === 'wall' || profile.mount === 'ceiling' ? profile.mount : spec.mount_on;
  const at =
    mount_on === 'ceiling' && !spec.at_explicit
      ? ([spec.at[0], ceiling - propHeight(profile), spec.at[2]] as const)
      : spec.at;
  return { ...spec, at, profile, size, ...(mount_on ? { mount_on } : {}) };
};

// Placement type moved to volume.ts

const compressRows = (
  counts: Int32Array,
  stride: number,
  depth: number,
  x0: number,
  z0: number,
): [number, number, number, number][] => {
  const out: [number, number, number, number][] = [];
  const runs = new Map<number, [number, number, number, number]>();
  for (let i = stride; i < counts.length; i += 1) counts[i]! += counts[i - stride]!;
  for (let z = 0; z < depth; z += 1) {
    let active = 0;
    let first = 0;
    for (let x = 0; x < stride; x += 1) {
      if (!active) first = x;
      active += counts[z * stride + x]!;
      if (active || x === first) continue;
      const left = first + x0;
      const previous = runs.get(left);
      if (previous?.[2] === x + x0 && previous[3] === z + z0) {
        previous[3] += 1;
        continue;
      }
      const run: [number, number, number, number] = [left, z + z0, x + x0, z + z0 + 1];
      runs.set(left, run);
      out.push(run);
    }
  }
  return out;
};

/** Merges overlapping footprint strips once in model space. */
const modelMask = (profile: AssetProfile): CellMask => {
  const { min, max } = profile.bounds;
  const x0 = Math.floor(min[0]);
  const z0 = Math.floor(min[2]);
  const width = Math.ceil(max[0]) - x0;
  const depth = Math.ceil(max[2]) - z0;
  if (width > MAX_STRUCTURE_DIM + 1 || depth > MAX_STRUCTURE_DIM + 1) return [];
  if (profile.footprint.length === 1) return profile.footprint;
  const stride = width + 1;
  const counts = new Int32Array(stride * (depth + 1));
  for (const [a, b, c, d] of profile.footprint) {
    const start = (b - z0) * stride - x0;
    const end = (d - z0) * stride - x0;
    counts[start + a]! += 1;
    counts[start + c]! -= 1;
    counts[end + a]! -= 1;
    counts[end + c]! += 1;
  }
  return compressRows(counts, stride, depth, x0, z0);
};

interface CompiledPropSurfacePose {
  readonly surface_y_16: number;
  readonly pivot_16: Vec3;
  readonly facing: CardinalFacing;
  readonly rotation_y_deg: number;
}

const resolveInteriorPropJoins = (specs: readonly InteriorPropSpec[]): readonly JoinEdges[] =>
  resolveJoinEdges(specs, (spec) => {
    if (spec.profile) {
      const { join, id } = spec.profile;
      return join === 'none' ? undefined : { group: id, mode: join, localSizeB: spec.size! };
    }
    return undefined;
  });

const buildCustomMounts = (
  spec: InteriorPropSpec,
  pivot16: Vec3,
  rotDeg: number,
  joins: JoinEdges = NO_JOINS,
): readonly CustomPropMount[] => {
  if (!spec.asset_alias) return [];
  const at_16 = pivot16;
  const { profile, material } = spec;
  const colliders =
    profile && material && profile.collision !== 'none' && profile.collision !== 'flat'
      ? modelVolumes(profile, spec, at_16).map((box) => ({ ...box, material }))
      : undefined;
  return [
    {
      id: spec.id,
      asset_alias: spec.asset_alias,
      at_16,
      ...(Object.values(joins).some(Boolean) ? { joins } : {}),
      colliders: colliders ?? [],
      mount_on: spec.mount_on ?? 'floor',
      facing: spec.facing,
      rotation_y_deg: rotDeg,
      ...(spec.zone_id ? { zone_id: spec.zone_id } : {}),
    },
  ];
};

/** Resolves the canonical compiled surface pose (height, geometry pivot, effective facing, yaw). */
export const resolvePropSurfacePose = (spec: InteriorPropSpec): CompiledPropSurfacePose => {
  if (!spec.profile) throw new Error('Unresolved asset ' + spec.id);
  const pivot_16 = modelPivot(spec.profile, spec);
  return {
    pivot_16,
    surface_y_16: pivot_16[1] + spec.profile.bounds.max[1] * SUBVOXEL_UNITS_PER_BLOCK,
    facing: effectivePropFacing(spec),
    rotation_y_deg: effectivePropYaw(spec.rotation_deg),
  };
};

/** Compiles an entire list of room props with automatic neighbor joining and surface lookup. */
const compileInteriorProps = (
  specs: readonly InteriorPropSpec[],
): {
  readonly custom_mounts: readonly CustomPropMount[];
  readonly surface_poses: ReadonlyMap<string, CompiledPropSurfacePose>;
} => {
  const custom_mounts: CustomPropMount[] = [];
  const surface_poses = new Map<string, CompiledPropSurfacePose>();
  const joinList = resolveInteriorPropJoins(specs);
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const pose = resolvePropSurfacePose(spec);
    custom_mounts.push(...buildCustomMounts(spec, pose.pivot_16, pose.rotation_y_deg, joinList[i]));
    surface_poses.set(spec.id, pose);
  }
  return { custom_mounts, surface_poses };
};

const mountBoxes = (mounts: readonly CustomPropMount[]) =>
  mounts.flatMap((m) =>
    m.colliders.map((c) => ({
      from_16: scale3(c.from, SUBVOXEL_UNITS_PER_BLOCK),
      to_16: scale3(c.to, SUBVOXEL_UNITS_PER_BLOCK),
      collides: true,
    })),
  );

const topSurface = (profile: AssetProfile) => {
  let best: SupportRect | undefined;
  let area = 0;
  for (const rect of profile.supportSurfaces) {
    const size = (rect.maxX - rect.minX) * (rect.maxZ - rect.minZ);
    if (rect.y === profile.bounds.max[1] && size > area) {
      best = rect;
      area = size;
    }
  }
  return best;
};

const packRows = (surface: SupportRect) => {
  let x = surface.minX;
  let z = surface.minZ;
  let end = z;
  return ({ min, max }: AssetProfile['bounds']): Vec3 | undefined => {
    const width = max[0] - min[0];
    const depth = max[2] - min[2];
    if (x + width > surface.maxX) {
      x = surface.minX;
      z = end;
    }
    if (width <= 0 || depth <= 0 || x + width > surface.maxX || z + depth > surface.maxZ) return;
    const origin: Vec3 = [x - min[0], surface.y - min[1], z - min[2]];
    x += width;
    end = Math.max(end, z + depth);
    return origin;
  };
};

const scatterOnSupports = (
  room: InteriorRoomInput,
  specs: readonly InteriorPropSpec[],
  mounts: readonly CustomPropMount[],
  source: string,
) => {
  const items = room.props?.filter((s) => s.scatter);
  if (!items?.length) return mounts;
  const result = [...mounts];
  const models = new Map(specs.map((s) => [s.id, s.profile]));
  const parents = new Map(mounts.map((m) => [m.id, m]));
  const space = new Map<string, ReturnType<typeof packRows>>();
  for (const item of items) {
    const { on } = item.scatter!;
    const mount = parents.get(on);
    const profile = models.get(on);
    if (!profile || !mount || !item.profile)
      return failEval(
        source,
        'structure.missing-support',
        item.id + ' requires a placed asset named ' + on,
      );
    if (!space.has(on)) {
      const rect = topSurface(profile);
      if (rect) space.set(on, packRows(rect));
    }
    const local = space.get(on)?.(item.profile.bounds);
    if (!local)
      return failEval(source, 'structure.insufficient-support', item.id + ' cannot fit on ' + on);
    const yaw = northForwardInstanceYaw(mount.facing, mount.rotation_y_deg);
    const [rx, ry, rz] = canonicalRotatePoint(local, [0, yaw, 0]);
    const U = SUBVOXEL_UNITS_PER_BLOCK;
    const pivot: Vec3 = [mount.at_16[0] + rx * U, mount.at_16[1] + ry * U, mount.at_16[2] + rz * U];
    if (pivot[1] / U + item.profile.bounds.max[1] > room.bounds_to[1])
      return failEval(
        source,
        'structure.insufficient-support',
        item.id + ' exceeds the ceiling above ' + on,
      );
    result.push(
      ...buildCustomMounts(
        { ...item, mount_on: 'counter_top', facing: mount.facing },
        pivot,
        mount.rotation_y_deg,
      ),
    );
  }
  return result;
};

const CONTACT_EPS_16 = 1.5;

type PointXZ = readonly [number, number];

/** A vertical prism in room space, with the footprint that the GLB emitter draws. */
interface Prism16 {
  readonly y0: number;
  readonly y1: number;
  readonly corners: readonly PointXZ[];
  /** XZ bounds of `corners`: [minX, minZ, maxX, maxZ]. */
  readonly bounds: readonly [number, number, number, number];
  /** Unit X edge direction of the footprint; the Z edge is its perpendicular. */
  readonly axis: PointXZ;
}

type PrismSource = Pick<SubVoxelBoxIR, 'from_16' | 'to_16' | 'pivot_16' | 'rotation_y_deg'>;

const prismOf = (box: PrismSource): Prism16 => {
  const [x0, y0, z0] = box.from_16;
  const [x1, y1, z1] = box.to_16;
  const [cos, sin] = box.pivot_16 ? boxYawCosSin(box.rotation_y_deg) : [1, 0];
  const corner = (x: number, z: number): PointXZ => {
    const [rx, , rz] = rotateBoxCorner(x, y0, z, box.pivot_16, cos, sin);
    return [rx, rz];
  };
  const corners = [corner(x0, z0), corner(x1, z0), corner(x1, z1), corner(x0, z1)];
  return { y0, y1, corners, bounds: rotatedBoxBounds16(box), axis: [cos, sin] };
};

const gapAlong = (a: Prism16, b: Prism16, [ax, az]: PointXZ): number => {
  const project = (p: Prism16): readonly number[] => p.corners.map(([x, z]) => x * ax + z * az);
  const [pa, pb] = [project(a), project(b)];
  return Math.max(Math.min(...pa) - Math.max(...pb), Math.min(...pb) - Math.max(...pa));
};

/** Separating-axis contact test: no face normal may show a gap wider than the tolerance. */
const prismsTouch = (a: Prism16, b: Prism16): boolean => {
  if (Math.max(a.y0 - b.y1, b.y0 - a.y1) > CONTACT_EPS_16) return false;
  return [a, b].every(
    ({ axis: [x, z] }) =>
      gapAlong(a, b, [x, z]) <= CONTACT_EPS_16 && gapAlong(a, b, [-z, x]) <= CONTACT_EPS_16,
  );
};

const anchored = new Set([
  'trim',
  'overhead',
  'grate',
  'rail',
  'truss',
  'mounted',
  'recess',
  'curtain',
  'fabric',
  'pane',
  'door',
]);

const isSelfSupported = (box: SubVoxelBoxIR): boolean =>
  box.fixture !== undefined &&
  (anchored.has(box.fixture) || (box.fixture === 'divider' && box.layer === 'translucent'));

const cellOf = (v: number): number => Math.floor(v / SUBVOXEL_UNITS_PER_BLOCK);

/** Block columns overlapped by a prism footprint grown by `grow16`. */
const columnsOf = ({ bounds }: Prism16, grow16: number): readonly PointXZ[] => {
  const [x1, z1] = [cellOf(bounds[2] + grow16), cellOf(bounds[3] + grow16)];
  const columns: PointXZ[] = [];
  for (let z = cellOf(bounds[1] - grow16); z <= z1; z += 1) {
    for (let x = cellOf(bounds[0] - grow16); x <= x1; x += 1) columns.push([x, z]);
  }
  return columns;
};

const cellTouches = (
  solids: CellSolids,
  prism: Prism16,
  x: number,
  y: number,
  z: number,
): boolean => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  return solids(x, y, z).some(({ from, to }) =>
    prismsTouch(
      prism,
      prismOf({
        from_16: [x * u + from[0], y * u + from[1], z * u + from[2]],
        to_16: [x * u + to[0], y * u + to[1], z * u + to[2]],
      }),
    ),
  );
};

/** True when a prism meets a solid floor, wall or placed block; the ceiling layer carries nothing. */
const touchesSolidShell = (
  room: InteriorRoomInput,
  solids: CellSolids,
  prism: Prism16,
): boolean => {
  const y0 = cellOf(prism.y0 - CONTACT_EPS_16);
  const y1 = Math.min(cellOf(prism.y1 + CONTACT_EPS_16), room.bounds_to[1] - 1);
  return columnsOf(prism, CONTACT_EPS_16).some(([x, z]) => {
    for (let y = y0; y <= y1; y += 1) if (cellTouches(solids, prism, x, y, z)) return true;
    return false;
  });
};

const indexByColumn = (prisms: ReadonlySet<Prism16>): Map<number, Prism16[]> => {
  const index = new Map<number, Prism16[]>();
  for (const prism of prisms) {
    for (const [x, z] of columnsOf(prism, 0)) {
      const key = packCellKey(x, z);
      const column = index.get(key);
      if (column) column.push(prism);
      else index.set(key, [prism]);
    }
  }
  return index;
};

/**
 * Counts compiled boxes with no contact chain to the solid room shell or a self-supported fixture.
 * Boxes that only touch each other stay floating, so a raised multi-box prop cannot vouch for itself.
 */
export const countFloatingBoxes = (
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  solids: CellSolids,
  mounts: readonly CustomPropMount[] = [],
): number => {
  const supported: Prism16[] = [];
  const pending = new Set<Prism16>();
  const register = (box: PrismSource, anchored: boolean) => {
    const prism = prismOf(box);
    if (anchored || touchesSolidShell(room, solids, prism)) supported.push(prism);
    else pending.add(prism);
  };
  for (const box of ir.boxes) register(box, isSelfSupported(box));
  // Model colliders transmit support but are not themselves room boxes.
  const boxes = [...pending];
  for (const collider of mountBoxes(mounts)) register(collider, false);
  const index = indexByColumn(pending);
  for (let i = 0; i < supported.length && pending.size > 0; i += 1) {
    const support = supported[i]!;
    const nearby = columnsOf(support, CONTACT_EPS_16).flatMap(
      ([x, z]) => index.get(packCellKey(x, z)) ?? [],
    );
    for (const prism of nearby) {
      if (!pending.has(prism) || !prismsTouch(prism, support)) continue;
      pending.delete(prism);
      supported.push(prism);
    }
  }
  return boxes.filter((box) => pending.has(box)).length;
};

const NO_JOINS: JoinEdges = {
  left: false,
  right: false,
  front: false,
  back: false,
};

interface PropJoinTarget {
  readonly group: string;
  readonly mode: 'run' | 'corner';
  readonly localSizeB: readonly [number, number];
}

type LocalJoinEdge = keyof JoinEdges;

interface MutableJoinEdges {
  left: boolean;
  right: boolean;
  front: boolean;
  back: boolean;
}

interface IndexedJoinEdge {
  readonly propIndex: number;
  readonly propId: string;
  readonly group: string;
  readonly facing: CardinalFacing | undefined;
  readonly y: number;
  readonly dir: CardinalFacing;
  readonly side: LocalJoinEdge;
  readonly plane: number;
  readonly span0: number;
  readonly span1: number;
}

/** Flush contact roundoff tolerance in blocks (1e-4 sub-voxels, matching mesher flush epsilon). */
const CONTACT_EPS = 1e-4 / SUBVOXEL_UNITS_PER_BLOCK;

/** Probe adjacent sub-voxel bucket whenever a value sits near a half-subvoxel rounding boundary. */
const BUCKET_PROBE_HALF = 0.5 - CONTACT_EPS * SUBVOXEL_UNITS_PER_BLOCK * 4;

const CW_DIRS: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];

const EDGE_DIR_OFFSET: Readonly<Record<LocalJoinEdge, number>> = {
  front: 0,
  right: 1,
  back: 2,
  left: 3,
};

const joinEdges = { run: ['left', 'right'], corner: ['left', 'right', 'front', 'back'] } as const;

const subvoxelBucket = (value: number): number => Math.round(value * SUBVOXEL_UNITS_PER_BLOCK) || 0;

const nearbyBuckets = (value: number): readonly number[] => {
  const scaled = value * SUBVOXEL_UNITS_PER_BLOCK;
  const base = Math.round(scaled) || 0;
  const diff = scaled - base;
  if (Math.abs(diff) <= BUCKET_PROBE_HALF) return [base];
  return [base, base + (diff > 0 ? 1 : -1) || 0];
};

const edgeBucketKey = (
  group: string,
  facing: CardinalFacing | undefined,
  dir: CardinalFacing,
  levelB: number,
  planeB: number,
  span0B: number,
): string => `${group}|${facing}|${dir}|${levelB}|${planeB}|${span0B}`;

const edgePlaneSpan = (
  bounds: readonly [number, number, number, number],
  dir: CardinalFacing,
): readonly [number, number, number] => {
  const [x0, z0, x1, z1] = bounds;
  if (dir === 'west') return [x0, z0, z1];
  if (dir === 'east') return [x1, z0, z1];
  if (dir === 'north') return [z0, x0, x1];
  return [z1, x0, x1];
};

const edgesContact = (a: IndexedJoinEdge, b: IndexedJoinEdge): boolean =>
  a.propIndex !== b.propIndex &&
  a.propId !== b.propId &&
  Math.abs(a.y - b.y) <= CONTACT_EPS &&
  Math.abs(a.plane - b.plane) <= CONTACT_EPS &&
  Math.abs(a.span0 - b.span0) <= CONTACT_EPS &&
  Math.abs(a.span1 - b.span1) <= CONTACT_EPS;

const indexPropEdges = (
  spec: InteriorPropSpec,
  propIndex: number,
  target: PropJoinTarget | undefined,
  incoming: Map<string, IndexedJoinEdge[]>,
  outgoing: IndexedJoinEdge[],
): void => {
  if (!target) return;
  const fp = orientedPropFootprint(spec, target.localSizeB);
  if (!fp.cardinal || fp.bounds[2] <= fp.bounds[0] || fp.bounds[3] <= fp.bounds[1]) return;
  const facingIdx = CW_DIRS.indexOf(fp.facing);
  const orientation = spec.profile?.join === 'corner' ? undefined : fp.facing;
  for (const side of joinEdges[target.mode]) {
    const dir = CW_DIRS[(facingIdx + EDGE_DIR_OFFSET[side]) % 4]!;
    const [plane, span0, span1] = edgePlaneSpan(fp.bounds, dir);
    const entry: IndexedJoinEdge = {
      propIndex,
      propId: spec.id,
      group: target.group,
      facing: orientation,
      y: spec.at[1],
      dir,
      side,
      plane,
      span0,
      span1,
    };
    if (dir === 'east' || dir === 'south') {
      outgoing.push(entry);
      continue;
    }
    const key = edgeBucketKey(
      target.group,
      orientation,
      dir,
      subvoxelBucket(spec.at[1]),
      subvoxelBucket(plane),
      subvoxelBucket(span0),
    );
    const list = incoming.get(key);
    if (list) list.push(entry);
    else incoming.set(key, [entry]);
  }
};

const applyEdgeMatches = (
  edge: IndexedJoinEdge,
  bucket: readonly IndexedJoinEdge[] | undefined,
  joins: readonly MutableJoinEdges[],
): void => {
  if (!bucket) return;
  for (const other of bucket) {
    if (!edgesContact(edge, other)) continue;
    joins[edge.propIndex]![edge.side] = true;
    joins[other.propIndex]![other.side] = true;
  }
};

const matchOutgoingEdge = (
  edge: IndexedJoinEdge,
  incoming: ReadonlyMap<string, readonly IndexedJoinEdge[]>,
  joins: readonly MutableJoinEdges[],
): void => {
  const oppDir: CardinalFacing = edge.dir === 'east' ? 'west' : 'north';
  for (const lb of nearbyBuckets(edge.y)) {
    for (const pb of nearbyBuckets(edge.plane)) {
      for (const sb of nearbyBuckets(edge.span0)) {
        const key = edgeBucketKey(edge.group, edge.facing, oppDir, lb, pb, sb);
        applyEdgeMatches(edge, incoming.get(key), joins);
      }
    }
  }
};

/** Computes reciprocal neighbor join flags once across all props using a contacting-edge index. */
const resolveJoinEdges = (
  specs: readonly InteriorPropSpec[],
  joinTargetOf: (spec: InteriorPropSpec) => PropJoinTarget | undefined,
): readonly JoinEdges[] => {
  const joins: MutableJoinEdges[] = specs.map(() => ({ ...NO_JOINS }));
  const incoming = new Map<string, IndexedJoinEdge[]>();
  const outgoing: IndexedJoinEdge[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    indexPropEdges(spec, i, joinTargetOf(spec), incoming, outgoing);
  }
  for (const edge of outgoing) {
    matchOutgoingEdge(edge, incoming, joins);
  }
  return joins;
};

export type CellRect = ZoneFootprint;

const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

export const isSeat = (spec: InteriorPropSpec): boolean =>
  Boolean(spec.profile?.sockets.some((s) => s.schema === 'std.sit'));

export const isFocalProp = (spec: InteriorPropSpec): boolean =>
  Boolean(spec.profile?.sockets.some((s) => s.schema === 'std.station'));

export const frontCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  if (facing === 'north' || facing === 'south') {
    const z = facing === 'north' ? rect.z0 - 1 : rect.z1 + 1;
    for (let x = rect.x0; x <= rect.x1; x += 1) out.push([x, z]);
  } else {
    const x = facing === 'west' ? rect.x0 - 1 : rect.x1 + 1;
    for (let z = rect.z0; z <= rect.z1; z += 1) out.push([x, z]);
  }
  return out;
};

const backCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => frontCellsOfRect(rect, OPPOSITE[facing]);

const sideCellsOfRect = (
  rect: CellRect,
  facing: CardinalFacing,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = [];
  if (facing === 'north' || facing === 'south') {
    for (let z = rect.z0; z <= rect.z1; z += 1) out.push([rect.x0 - 1, z], [rect.x1 + 1, z]);
  } else {
    for (let x = rect.x0; x <= rect.x1; x += 1) out.push([x, rect.z0 - 1], [x, rect.z1 + 1]);
  }
  return out;
};

const profileAccessSides = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing = effectivePropFacing(spec),
) => {
  const turns = CLOCKWISE_FACING.indexOf(facing);
  return (spec.profile?.access ?? []).map((side) =>
    frontCellsOfRect(rect, CLOCKWISE_FACING[(CLOCKWISE_FACING.indexOf(side) + turns) % 4]!),
  );
};

/** Each declared approach side needs a reachable cell, including on a wide front. */
const blockedAccessSides = (
  spec: InteriorPropSpec,
  rect: CellRect,
  open: (x: number, z: number) => boolean,
  facing = effectivePropFacing(spec),
): number =>
  profileAccessSides(spec, rect, facing).filter((side) => !side.some(([x, z]) => open(x, z)))
    .length;

/** Walls and floor partitions a prop can face into or back onto. */
export interface InteriorEnv extends Pick<
  StructuralOccupancy,
  'bounds' | 'partitionCells' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
> {
  readonly room: InteriorRoomInput;
}

export const isWallOrPartitionCell = (
  env: InteriorEnv,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  if (!isInsideBounds(env.bounds, x, z)) return true;
  const onFloor = y <= env.bounds.floorY + 0.8;
  if (onFloor && env.partitionCells.has(packCellKey(x, z))) return true;
  if (zoneId && !onFloor) {
    const zr = resolveZoneRect(env.room, zoneId);
    return x < zr.x0 || x > zr.x1 || z < zr.z0 || z > zr.z1;
  }
  return false;
};

interface FacingEntry {
  readonly order: number;
  readonly y: number;
  readonly blocksRay: boolean;
  prop: InteriorPropSpec;
  rect: CellRect;
  cells: ReadonlySet<number>;
}

const propFootprintKeySet = (prop: InteriorPropSpec, rect: CellRect): ReadonlySet<number> =>
  new Set(
    propFootprintCoords(prop, prop.at[0], prop.at[2], undefined, rect).map(([x, z]) =>
      packCellKey(x, z),
    ),
  );

export class FacingIndex {
  private readonly cells = new Map<number, FacingEntry[]>();
  private readonly entries: readonly FacingEntry[];

  constructor(props: readonly InteriorPropSpec[] = []) {
    this.entries = props.map((prop, order) => {
      const rect = propCellRect(prop);
      const entry: FacingEntry = {
        order,
        y: prop.at[1],
        blocksRay: !isPassable(prop) && prop.mount_on !== 'ceiling',
        prop,
        rect,
        cells: propFootprintKeySet(prop, rect),
      };
      for (const key of entry.cells) this.addCell(key, entry);
      return entry;
    });
  }

  rectFor(prop: InteriorPropSpec, facing: CardinalFacing = prop.facing): CellRect {
    return propCellRect(prop, facing);
  }

  atCell(
    x: number,
    z: number,
    y: number,
    selfId: string,
    onVisit?: () => void,
  ): InteriorPropSpec | undefined {
    const bucket = this.cells.get(packCellKey(x, z));
    if (!bucket) return undefined;
    for (const entry of bucket) {
      onVisit?.();
      if (
        entry.blocksRay &&
        entry.prop.id !== selfId &&
        Math.abs(entry.y - y) <= 0.85 &&
        x >= entry.rect.x0 &&
        x <= entry.rect.x1 &&
        z >= entry.rect.z0 &&
        z <= entry.rect.z1
      ) {
        return entry.prop;
      }
    }
    return undefined;
  }

  private addCell(key: number, entry: FacingEntry): void {
    const bucket = this.cells.get(key);
    if (!bucket) {
      this.cells.set(key, [entry]);
      return;
    }
    if (bucket[bucket.length - 1]!.order < entry.order) {
      bucket.push(entry);
      return;
    }
    bucket.splice(
      bucket.findIndex((other) => other.order > entry.order),
      0,
      entry,
    );
  }

  replace(order: number, prop: InteriorPropSpec): void {
    const entry = this.entries[order]!;
    if (entry.prop === prop) return;
    const rect = propCellRect(prop);
    const nextCells = propFootprintKeySet(prop, rect);
    for (const key of entry.cells) {
      if (nextCells.has(key)) continue;
      const bucket = this.cells.get(key)!;
      bucket.splice(bucket.indexOf(entry), 1);
      if (bucket.length === 0) this.cells.delete(key);
    }
    for (const key of nextCells) {
      if (!entry.cells.has(key)) this.addCell(key, entry);
    }
    entry.prop = prop;
    entry.rect = rect;
    entry.cells = nextCells;
  }
}

export const findFocalAlongRay = (
  rect: CellRect,
  facing: CardinalFacing,
  y: number,
  selfId: string,
  env: InteriorEnv,
  index: FacingIndex,
  maxDist = 2,
): { readonly prop: InteriorPropSpec; readonly dist: number } | null => {
  const [dx, dz] = FACING_DIR[facing];
  let openRays = frontCellsOfRect(rect, facing);
  for (let dist = 1; dist <= maxDist && openRays.length > 0; dist += 1) {
    const step = dist - 1;
    const nextRays: (readonly [number, number])[] = [];
    for (const ray of openRays) {
      const [cx, cz] = [ray[0] + dx * step, ray[1] + dz * step];
      if (isWallOrPartitionCell(env, cx, cz, y)) continue;
      const hit = index.atCell(cx, cz, y, selfId);
      if (hit && isFocalProp(hit)) return { prop: hit, dist };
      if (!hit) nextRays.push(ray);
    }
    openRays = nextRays;
  }
  return null;
};

interface ReachabilityView {
  readonly bounds: StructuralOccupancy['bounds'];
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b?: Float64Array;
  readonly elevated_reachable?: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface InteriorAccessContext {
  readonly env: InteriorEnv;
  readonly props: readonly InteriorPropSpec[];
  readonly index: FacingIndex;
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b?: Float64Array;
  readonly elevated_reachable?: ReadonlyMap<string, ReadonlySet<number>>;
}

export interface InteriorAccessReport {
  readonly blocked_seat_ids: readonly string[];
  readonly blocked_station_ids: readonly string[];
  readonly blocked_story_ids: readonly string[];
}

const elevatedLevelKey = (y: number, zoneId?: string): string =>
  `${Math.round(y * SUBVOXEL_UNITS_PER_BLOCK)}:${zoneId ?? ''}`;

const storyAccessSurface = (room: InteriorRoomInput, target: string) => {
  const zone = room.volumes.find((v) => v.id === target);
  return { y: walkingSurfaceY(room, zone), zoneId: zone?.id };
};

/** Mounted stations are approached from their zone's walking surface, not their anchor height. */
const propAccessY = (room: InteriorRoomInput, spec: InteriorPropSpec): number => {
  if (spec.mount_on !== 'wall' && spec.mount_on !== 'ceiling') return spec.at[1];
  return walkingSurfaceY(
    room,
    room.volumes.find((v) => v.id === spec.zone_id),
  );
};

const isCellReachable = (
  grid: ReachabilityView,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  const b = grid.bounds;
  if (!isInsideBounds(b, x, z)) return false;
  const key = packCellKey(x, z);
  if (Math.abs(y - b.floorY) <= STEP_TOLERANCE_B) {
    if (!grid.reachable.has(key)) return false;
    if (!grid.surface_y_b) return true;
    const idx = (z - b.z0) * Math.max(0, b.x1 - b.x0 + 1) + (x - b.x0);
    return Math.abs(grid.surface_y_b[idx]! - y) <= STEP_TOLERANCE_B;
  }
  const elevated =
    grid.elevated_reachable?.get(elevatedLevelKey(y, zoneId)) ??
    (zoneId ? grid.elevated_reachable?.get(elevatedLevelKey(y)) : undefined);
  return elevated?.has(key) ?? false;
};

export const isWalkableForAccess = (
  ctx: InteriorAccessContext,
  x: number,
  z: number,
  y: number,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(ctx.env, x, z, y, zoneId)) return false;
  return isCellReachable(
    {
      bounds: ctx.env.bounds,
      reachable: ctx.reachable,
      ...(ctx.surface_y_b ? { surface_y_b: ctx.surface_y_b } : {}),
      ...(ctx.elevated_reachable ? { elevated_reachable: ctx.elevated_reachable } : {}),
    },
    x,
    z,
    y,
    zoneId,
  );
};

/** Pure seat entry-eligibility policy shared by facingSolver and final access audit. */
const hasSeatEntryAccess = (
  rect: CellRect,
  facing: CardinalFacing,
  hasAdjacentFocal: boolean,
  isCellOpen: (x: number, z: number) => boolean,
): boolean =>
  (hasAdjacentFocal
    ? [...backCellsOfRect(rect, facing), ...sideCellsOfRect(rect, facing)]
    : frontCellsOfRect(rect, facing)
  ).some(([x, z]) => isCellOpen(x, z));

/** Pure wall-backed orientation policy shared by facingSolver and backwards_wall_furniture audit. */
export const isWallBackedFrontBlockedWithOpenBack = (
  spec: InteriorPropSpec,
  rect: CellRect,
  facing: CardinalFacing,
  isCellOpen: (x: number, z: number) => boolean,
): boolean =>
  spec.against === 'wall' &&
  spec.mount_on !== 'wall' &&
  frontCellsOfRect(rect, facing).every(([x, z]) => !isCellOpen(x, z)) &&
  backCellsOfRect(rect, facing).some(([x, z]) => isCellOpen(x, z));

const isStoryBlocked = (
  ctx: InteriorAccessContext,
  stationAccess: ReadonlyMap<string, boolean>,
  story: NonNullable<InteriorRoomInput['stories']>[number],
): boolean => {
  const accessible = stationAccess.get(story.on_target);
  if (accessible !== undefined) return !accessible;
  const x = Math.floor(story.center_xz_16[0] / SUBVOXEL_UNITS_PER_BLOCK);
  const z = Math.floor(story.center_xz_16[1] / SUBVOXEL_UNITS_PER_BLOCK);
  const { y, zoneId } = storyAccessSurface(ctx.env.room, story.on_target);
  const open = (cx: number, cz: number): boolean => isWalkableForAccess(ctx, cx, cz, y, zoneId);
  return !open(x, z) && !DIRS_4.some(([dx, dz]) => open(x + dx, z + dz));
};

/** Seating uses the full resolved footprint; tabletop interactions inherit their support's access. */
const evaluateInteriorAccess = (ctx: InteriorAccessContext): InteriorAccessReport => {
  const stationAccess = new Map<string, boolean>();
  const blocked_station_ids: string[] = [];
  const blocked_seat_ids: string[] = [];
  const storySupports = new Set((ctx.env.room.stories ?? []).map((s) => s.on_target));
  for (const p of ctx.props) {
    const f = effectivePropFacing(p);
    const rect = propCellRect(p);
    if (isSeat(p)) {
      const hasAdjacentFocal =
        findFocalAlongRay(rect, f, p.at[1], p.id, ctx.env, ctx.index, 1) !== null;
      if (
        !hasSeatEntryAccess(rect, f, hasAdjacentFocal, (x, z) =>
          isWalkableForAccess(ctx, x, z, p.at[1], p.zone_id),
        )
      ) {
        blocked_seat_ids.push(p.id);
      }
    }
    const station = Boolean(p.profile?.access.length);
    if (!station && !storySupports.has(p.id)) continue;
    const accessible = !blockedAccessSides(
      p,
      rect,
      (x, z) => isWalkableForAccess(ctx, x, z, propAccessY(ctx.env.room, p), p.zone_id),
      f,
    );
    stationAccess.set(p.id, accessible);
    if (station && !accessible) blocked_station_ids.push(p.id);
  }
  const blocked_story_ids = (ctx.env.room.stories ?? [])
    .filter((story) => isStoryBlocked(ctx, stationAccess, story))
    .map((story) => story.id);
  return { blocked_seat_ids, blocked_station_ids, blocked_story_ids };
};

interface FacingSolveEnv extends InteriorEnv, StructuralOccupancy {
  readonly reachable: ReadonlySet<number>;
  readonly surface_y_b: Float64Array;
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
}

const isCellOpenForFacing = (
  env: FacingSolveEnv,
  x: number,
  z: number,
  y: number,
  selfId: string,
  index: FacingIndex,
  zoneId?: string,
): boolean => {
  if (isWallOrPartitionCell(env, x, z, y, zoneId) || !isGridAccessCell(env, x, z, y)) return false;
  if (index.atCell(x, z, y, selfId) || !isCellReachable(env, x, z, y, zoneId)) return false;
  if (y <= env.bounds.floorY + 0.8) {
    const k = packCellKey(x, z);
    const span = { y0: y, y1: y + 1.5 };
    if (isCellBlockedAt(env.solids, k, span) || isCellBlockedAt(env.stairClear, k, span)) {
      return false;
    }
  }
  return true;
};

const roomCenterDot = (rect: CellRect, facing: CardinalFacing, env: FacingSolveEnv): number => {
  const [dx, dz] = FACING_DIR[facing];
  return (
    (env.bounds.x0 + env.bounds.x1 - (rect.x0 + rect.x1)) * 0.5 * dx +
    (env.bounds.z0 + env.bounds.z1 - (rect.z0 + rect.z1)) * 0.5 * dz
  );
};

const scoreSeatFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  rect: CellRect,
  env: FacingSolveEnv,
  index: FacingIndex,
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const wallHits = frontCellsOfRect(rect, effFacing).filter(([x, z]) =>
    isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id),
  ).length;
  if (wallHits > 0) return -1000 * wallHits;
  const base =
    (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  const focal = findFocalAlongRay(rect, effFacing, spec.at[1], spec.id, env, index, 2);
  const open = (x: number, z: number): boolean =>
    isCellOpenForFacing(env, x, z, propAccessY(env.room, spec), spec.id, index, spec.zone_id);
  const access = hasSeatEntryAccess(rect, effFacing, focal?.dist === 1, open) ? 40 : -500;
  const sameGroup = Boolean(focal && spec.group_id && focal.prop.group_id === spec.group_id);
  const focalScore = !focal ? 0 : focal.dist === 1 ? (sameGroup ? 200 : 140) : sameGroup ? 130 : 90;
  return base + focalScore + access;
};

const scoreAnchoredFacing = (
  spec: InteriorPropSpec,
  facing: CardinalFacing,
  rect: CellRect,
  env: FacingSolveEnv,
  index: FacingIndex,
): number => {
  const effFacing = effectiveFacingFor(facing, spec.rotation_deg);
  const wallHits = frontCellsOfRect(rect, effFacing).filter(([x, z]) =>
    isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id),
  ).length;
  if (wallHits > 0) return -1000 * wallHits;
  const open = (x: number, z: number): boolean =>
    isCellOpenForFacing(env, x, z, propAccessY(env.room, spec), spec.id, index, spec.zone_id);
  let score = (roomCenterDot(rect, effFacing, env) > 0 ? 10 : 0) + (facing === spec.facing ? 4 : 0);
  if (
    backCellsOfRect(rect, effFacing).some(([x, z]) =>
      isWallOrPartitionCell(env, x, z, spec.at[1], spec.zone_id),
    )
  ) {
    score += 120;
  }
  if (isWallBackedFrontBlockedWithOpenBack(spec, rect, effFacing, open)) score -= 400;
  return score + (blockedAccessSides(spec, rect, open, effFacing) === 0 ? 80 : -400);
};

/** Only ranks legal poses. Committed positions replace authored hints in the ray index. */
const createFacingScorer = (
  room: InteriorRoomInput,
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
  buildReachability: () => Pick<FacingSolveEnv, 'reachable' | 'surface_y_b' | 'elevated_reachable'>,
) => {
  const index = new FacingIndex(props);
  const orders = new Map(props.map((prop, order) => [prop, order]));
  let env: FacingSolveEnv | undefined;
  return {
    score(spec: InteriorPropSpec, pose: InteriorPropSpec): number {
      if (!isSeat(spec) && !spec.profile?.access.length) return pose.facing === spec.facing ? 4 : 0;
      env ??= { room, ...structure, ...buildReachability() };
      const rect = propCellRect(pose);
      if (isSeat(spec)) return scoreSeatFacing(spec, pose.facing, rect, env, index);
      if (spec.profile?.access.length === 1 && spec.profile.access[0] === 'north') {
        return scoreAnchoredFacing(spec, pose.facing, rect, env, index);
      }
      const open = (x: number, z: number): boolean =>
        isCellOpenForFacing(env!, x, z, propAccessY(room, spec), spec.id, index, spec.zone_id);
      const blocked = blockedAccessSides(
        spec,
        rect,
        open,
        effectiveFacingFor(pose.facing, spec.rotation_deg),
      );
      return (pose.facing === spec.facing ? 4 : 0) - 400 * blocked;
    },
    commit(spec: InteriorPropSpec, pose: InteriorPropSpec): void {
      index.replace(orders.get(spec)!, pose);
    },
  };
};

type Item = Extract<TypedDesign, { schema: 'arrangement' }>['value']['items'][number];

const resolveArrangement = (
  state: EvalState,
  owner: string,
  spec: InteriorPropSpec,
  ref: string,
) => {
  const [alias, name, ...rest] = ref.split('.');
  const imp = name && state.units.get(owner)?.imports.find((i) => i.alias === alias);
  const file = imp ? state.relative(owner, imp.path) : owner;
  const record = state.units.get(file)?.records?.[imp ? name! : ref];
  if (rest.length || record?.schema !== 'arrangement')
    return failEval(owner, 'structure.unknown-arrangement', 'Unknown arrangement ' + ref);
  if (imp) state.usedImports.get(owner)?.add(imp.alias);
  if (!spec.profile || !tagMatcher(record.value.anchor.query)(spec.profile.tags))
    return failEval(owner, 'structure.invalid-anchor', spec.id + ' does not match ' + ref);
  return record.value;
};

const centered = (low: number, high: number, size: number) =>
  Math.floor((low + high + 1 - size) / 2);

const beside = (r: ZoneFootprint, w: number, d: number, side: CardinalFacing, n: number) => {
  const x = centered(r.x0, r.x1, w),
    z = centered(r.z0, r.z1, d);
  const offset = Math.ceil(n / 2) * (n % 2 ? 1 : -1);
  switch (side) {
    case 'north':
      return [x + offset * w, r.z0 - d] as const;
    case 'south':
      return [x + offset * w, r.z1 + 1] as const;
    case 'east':
      return [r.x1 + 1, z + offset * d] as const;
    case 'west':
      return [r.x0 - w, z + offset * d] as const;
  }
};

const projectedSize = (spec: InteriorPropSpec, facing: CardinalFacing) => {
  const [w, d] = spec.size!;
  return facing === 'east' || facing === 'west' ? ([d, w] as const) : ([w, d] as const);
};

const atOpening = (
  child: InteriorPropSpec,
  opening: InteriorOpeningSpan | undefined,
  owner: string,
): InteriorPropSpec => {
  if (!opening) return failEval(owner, 'structure.missing-opening', 'No opening for ' + child.id);
  const facing = OPPOSITE[opening.wall];
  const [w, d] = projectedSize(child, facing);
  const [x, y, z] = opening.from;
  const [u, , v] = opening.to;
  const at = [centered(x, u, w), y, centered(z, v, d)] as const;
  return { ...child, at, facing, facing_explicit: true, at_explicit: true };
};

const stacked = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  relation: 'above' | 'under',
  r: ZoneFootprint,
  owner: string,
): InteriorPropSpec => {
  const { facing } = anchor;
  const [w, d] = projectedSize(child, facing);
  const x = centered(r.x0, r.x1, w),
    z = centered(r.z0, r.z1, d);
  const member = { ...child, group_id: anchor.id, facing, facing_explicit: true };
  if (child.mount_on === 'ceiling') return { ...member, at: [x, child.at[1], z] };
  // Both poses translate together, so their footprint contact is invariant during search.
  const cells = propFootprintCoords(anchor, anchor.at[0], anchor.at[2], undefined, r);
  const support = new Set(cells.map((cell) => packCellKey(...cell)));
  if (!propFootprintCoords(member, x, z).some((cell) => support.has(packCellKey(...cell))))
    return failEval(owner, 'structure.interior-prop-unplaced', child.id + ' misses ' + anchor.id);
  const span = propSpanY(anchor);
  const y = relation === 'above' ? span.y1 : span.y0 - propHeight(child.profile);
  return { ...member, at: [x, y, z], group_support: true };
};

const relativePlacement = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  item: Item,
  index: number,
  openings: readonly InteriorOpeningSpan[],
  owner: string,
  mirrored: boolean,
): InteriorPropSpec => {
  if (item.at === 'on_top') return child;
  if (item.at === 'along_wall') return { ...child, against: 'wall', facing_explicit: false };
  if (item.at === 'in_opening') return atOpening(child, openings[index], owner);
  const r = propCellRect(anchor);
  if (item.at === 'under' || item.at === 'above') return stacked(anchor, child, item.at, r, owner);
  const sides = item.at === 'beside' ? [1, 3] : [0, 2, 1, 3];
  const offset = sides[index % sides.length]!;
  const side =
    CLOCKWISE_FACING[
      (CLOCKWISE_FACING.indexOf(anchor.facing) + (mirrored ? 4 - offset : offset)) % 4
    ]!;
  const facing =
    item.facing === 'parallel' ? anchor.facing : item.facing === 'outward' ? side : OPPOSITE[side];
  const [w, d] = projectedSize(child, facing);
  const [x, z] = beside(r, w, d, side, Math.floor(index / sides.length));
  return { ...child, group_id: anchor.id, at: [x, child.at[1], z], facing, facing_explicit: true };
};

interface StoryCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly hooks: readonly PlayableInteriorHook[];
}

const compileStoryVignette = (
  catalog: StructureCatalog,
  spec: InteriorStorySpec,
  styleDna: StyleDna,
  roomSeed: number,
  file = spec.id,
): StoryCompileResult => {
  const palette = catalog.style(styleDna.furn).furnishings;
  const mood = catalog.mood(styleDna.mood, file);
  const seed = spec.seed ?? roomSeed;
  const rotDeg = (hashSeed01(seed, `story:${spec.id}`) * 2 - 1) * 10 * styleDna.organic;
  const origin16: Vec3 = [spec.center_xz_16[0] - 8, spec.surface_y_16, spec.center_xz_16[1] - 8];
  const vignette = catalog.vignette(spec.kind, file);
  const rotation = propBoxRotation16([origin16[0] + 8, origin16[1], origin16[2] + 8], rotDeg);
  const boxes = vignette.parts.map(
    ({ name, from, to, role, surface, layer = 'opaque', glow, tint }, index): SubVoxelBoxIR => {
      const bounds = orientLocalBox16(from, to, origin16, 16, 16, spec.facing);
      const atBase = bounds.from_16[1] === origin16[1];
      const color = glow ? mood[glow] : tint;
      return {
        id: `${spec.id}:${name}:${index}`,
        ...bounds,
        collides: false,
        contactShade: atBase || vignette.contact_shade,
        lightSource: layer === 'emissive',
        tile_id: role ? palette[role] : surface!,
        layer,
        ...(color ? { color_tint: color } : {}),
        ...rotation,
        ...(atBase ? { contact_ao: 0.7 } : {}),
        semantic_tag: `story:${spec.kind}`,
        fixture: 'story',
      };
    },
  );
  const worldPos: Vec3 = [
    spec.center_xz_16[0] / 16,
    spec.surface_y_16 / 16,
    spec.center_xz_16[1] / 16,
  ];
  const hooks: PlayableInteriorHook[] = [
    {
      kind: STATION_HOOK,
      id: `${spec.id}:station`,
      position: worldPos,
      facing: spec.facing,
      station_kind: spec.kind,
    },
  ];
  return { boxes, hooks };
};

interface FrontSpan extends CellSpan {
  readonly owner?: string;
  readonly inferred: boolean;
}

type ReservationUndo = (() => void)[];

/** Bounded per-search reservation overlay over immutable StructuralOccupancy. */
interface PlacementSearch {
  readonly room: InteriorRoomInput;
  readonly structure: StructuralOccupancy;
  readonly clearanceOverlay: OccupiedMap;
  readonly bodiesOverlay: OccupiedMap;
  readonly reservedFront: Map<number, FrontSpan[]>;
  readonly spine: CirculationSpine;
}

interface PoseGeometry {
  readonly rect: ZoneFootprint;
  readonly coords: readonly (readonly [number, number])[];
  readonly cells: readonly number[];
  readonly span: CellSpan;
  readonly highMount: boolean;
}

const isClearanceBlocked = (search: PlacementSearch, key: number, span: CellSpan): boolean =>
  isCellBlockedAt(search.structure.solids, key, span) ||
  isCellBlockedAt(search.clearanceOverlay, key, span);

const isFrontBlockedAt = (
  map: ReadonlyMap<number, readonly FrontSpan[]>,
  k: number,
  span: CellSpan,
  owner: string | undefined,
  includeInferred: boolean,
): boolean =>
  (map.get(k) ?? []).some(
    (s) =>
      !(s.y1 <= span.y0 || s.y0 >= span.y1) &&
      (!owner || s.owner !== owner) &&
      (includeInferred || !s.inferred),
  );

const reserveSpan = <T extends CellSpan>(
  map: Map<number, T[]>,
  cell: number,
  span: T,
  undo: ReservationUndo | undefined,
): void => {
  const spans = map.get(cell) ?? [];
  const entry = { ...span };
  spans.push(entry);
  map.set(cell, spans);
  undo?.push(() => {
    spans.splice(spans.indexOf(entry), 1);
    if (!spans.length) map.delete(cell);
  });
};

const reservePropGeometry = (
  spec: InteriorPropSpec,
  geom: PoseGeometry,
  search: PlacementSearch,
  undo?: ReservationUndo,
): void => {
  if (isPassable(spec)) return;
  for (const cell of geom.cells) {
    reserveSpan(search.bodiesOverlay, cell, geom.span, undo);
    if (!geom.highMount) reserveSpan(search.clearanceOverlay, cell, geom.span, undo);
  }
  if (geom.highMount || !spec.profile?.access.length) return;
  const frontSpan: FrontSpan = {
    ...geom.span,
    owner: spec.group_id,
    inferred: spec.facing_explicit === false,
  };
  for (const [x, z] of profileAccessSides(spec, geom.rect).flat()) {
    reserveSpan(search.reservedFront, packCellKey(x, z), frontSpan, undo);
  }
};

const resolvePoseGeometry = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  structure: StructuralOccupancy,
): PoseGeometry => {
  const [x, , z] = spec.at;
  const rect = propCellRect(spec);
  const coords = propFootprintCoords(spec, x, z, bounds, rect);
  return {
    rect,
    coords,
    cells: coords.map(([cx, cz]) => packCellKey(cx, cz)),
    span: propSpanY(spec),
    highMount: isMounted(spec) && !isLowMount(structure, spec),
  };
};

const isCellFreeForProp = (
  search: PlacementSearch,
  cell: number,
  span: CellSpan,
  passable: boolean,
  highMount: boolean,
): boolean => {
  if (isCellBlockedAt(search.structure.stairClear, cell, span)) return false;
  if (passable) return true;
  if (!highMount && isClearanceBlocked(search, cell, span)) return false;
  return !isCellBlockedAt(search.bodiesOverlay, cell, span);
};

const legalPoseGeometry = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
): PoseGeometry | undefined => {
  const [x, , z] = spec.at;
  const rect = propCellRect(spec);
  if (!propFitsBounds(spec, x, z, bounds, rect)) return undefined;
  const coords = propFootprintCoords(spec, x, z, bounds, rect);
  const { structure } = search;
  if (propGridConflict(structure, spec, x, z, { rect, coords })) return undefined;
  const span = propSpanY(spec);
  if (overlapsDoorway(structure, spec, coords, span)) return undefined;
  const highMount = isMounted(spec) && !isLowMount(structure, spec);
  const passable = isPassable(spec);
  const cells = coords.map(([cx, cz]) => packCellKey(cx, cz));
  if (!cells.every((c) => isCellFreeForProp(search, c, span, passable, highMount)))
    return undefined;
  return { rect, coords, cells, span, highMount };
};

const reservationPenalty = (
  spec: InteriorPropSpec,
  geom: PoseGeometry,
  { structure, spine }: PlacementSearch,
): number => {
  if (mountIsBelowStepHeight(structure, spec, geom.span)) return 0;
  let penalty = 0;
  for (const cell of geom.cells) {
    if (!isPassable(spec) && isCellBlockedAt(spine.lockedMap, cell, geom.span)) penalty += 100000;
    if (spec.profile && isCellBlockedAt(structure.windowClear, cell, geom.span)) penalty += 100000;
  }
  return penalty;
};

const hasAdjacentOpenCell = (
  x: number,
  z: number,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  span: CellSpan,
): boolean => {
  const [ix, iz] = [Math.floor(x), Math.floor(z)];
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [ix + dx, iz + dz];
    if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) continue;
    if (
      isGridAccessCell(search.structure, nx, nz, span.y0) &&
      !isClearanceBlocked(search, packCellKey(nx, nz), span)
    )
      return true;
  }
  return false;
};

const criticalPenalty = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  geom: PoseGeometry,
  includeInferred: boolean,
): number => {
  const { span, cells, rect } = geom;
  if (spec.profile?.access.length && spec.mount_on !== 'ceiling') {
    const blocked = blockedAccessSides(
      spec,
      rect,
      (x, z) =>
        isGridAccessCell(search.structure, x, z, span.y0) &&
        !isClearanceBlocked(search, packCellKey(x, z), span),
    );
    const obstructs = cells.some((c) =>
      isFrontBlockedAt(search.reservedFront, c, span, spec.group_id, includeInferred),
    );
    return (blocked ? 120 : 0) + (obstructs ? 120 : 0);
  }
  let pen = hasAdjacentOpenCell(spec.at[0], spec.at[2], bounds, search, span) ? 0 : 25;
  for (const c of cells) {
    if (isFrontBlockedAt(search.reservedFront, c, span, spec.group_id, includeInferred)) pen += 120;
  }
  return pen;
};

const scorePose = (
  pose: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  phase: 'anchor' | 'candidate' = 'candidate',
): { readonly score: number; readonly geom: PoseGeometry } | undefined => {
  const geom = legalPoseGeometry(pose, bounds, search);
  if (!geom) return undefined;
  return {
    geom,
    score:
      criticalPenalty(pose, bounds, search, geom, phase !== 'anchor') +
      reservationPenalty(pose, geom, search),
  };
};

interface ScoredCandidate<T> {
  readonly score: number;
  readonly value: T;
}

const selectMinGridCandidate = <T>(
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  candidateAt: (x: number, z: number) => ScoredCandidate<T> | undefined,
): ScoredCandidate<T> | undefined => {
  let best: ScoredCandidate<T> | undefined;
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const candidate = candidateAt(x, z);
      if (candidate && (!best || candidate.score < best.score)) best = candidate;
    }
  }
  return best;
};

const poseOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  if (spec.facing_explicit !== false || isPassable(spec) || spec.mount_on === 'ceiling')
    return [spec];
  return (['north', 'south', 'east', 'west'] as const).map((facing) =>
    facing === spec.facing ? spec : { ...spec, facing },
  );
};

const anchorOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  const options = poseOptions(spec);
  return options[0] === spec ? options : [spec, ...options.filter((pose) => pose !== spec)];
};

const moveProp = (spec: InteriorPropSpec, x: number, z: number): InteriorPropSpec =>
  x === spec.at[0] && z === spec.at[2] ? spec : { ...spec, at: [x, spec.at[1], z] };

const findPosition = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  bounds: ZoneFootprint,
  anchored: number | undefined,
): ScoredCandidate<InteriorPropSpec> | undefined => {
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[2])];
  return selectMinGridCandidate(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
    const pose = moveProp(spec, x, z);
    const cost = pose === spec ? anchored : scorePose(pose, bounds, search)?.score;
    if (cost === undefined) return undefined;
    return {
      value: pose,
      score:
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        cost +
        hashSeed01(search.room.seed, `${spec.id}:${x},${z}`) * 0.1,
    };
  });
};

const findCandidatePlacement = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
): GroupPlacement => {
  const bounds = resolveZoneRect(search.room, spec.zone_id);
  const anchors: { readonly pose: InteriorPropSpec; readonly score: number | undefined }[] = [];
  for (const pose of anchorOptions(spec)) {
    const scored = scorePose(pose, bounds, search, 'anchor');
    if (scored?.score === 0) return { kind: 'placed', poses: [pose] };
    anchors.push({ pose, score: scored?.score });
  }
  let best: ScoredCandidate<InteriorPropSpec> | undefined;
  for (const { pose, score } of anchors) {
    const placed = findPosition(pose, search, bounds, score);
    if (
      placed &&
      (!best ||
        placed.score < (best.value.facing === spec.facing ? Math.floor(best.score) : best.score))
    )
      best = placed;
  }
  return best ? { kind: 'placed', poses: [best.value] } : { kind: 'unplaceable', prop: spec };
};

interface GroupMember {
  readonly spec: InteriorPropSpec;
  readonly bounds: ZoneFootprint;
}

interface GroupCandidate {
  readonly poses: InteriorPropSpec[];
  failedIndex: number;
}

const scoreGroupMembers = (
  members: readonly GroupMember[],
  [dx, dz]: readonly [number, number],
  search: PlacementSearch,
  candidate: GroupCandidate,
): number | undefined => {
  const index = candidate.poses.length;
  const member = members[index];
  if (!member) return 0;
  candidate.failedIndex = Math.max(candidate.failedIndex, index);
  const { spec, bounds } = member;
  const options = anchorOptions(moveProp(spec, spec.at[0] + dx, spec.at[2] + dz));
  const tried = options.length > 1 ? new Set<string>() : undefined;
  for (const pose of options) {
    const scored = scorePose(pose, bounds, search);
    if (!scored) continue;
    if (tried && !isPassable(pose)) {
      const signature = JSON.stringify([
        scored.geom.cells,
        scored.geom.span,
        scored.geom.highMount,
      ]);
      if (tried.has(signature)) continue;
      tried.add(signature);
    }
    const undo: ReservationUndo = [];
    reservePropGeometry(pose, scored.geom, search, undo);
    candidate.poses.push(pose);
    const remaining = scoreGroupMembers(members, [dx, dz], search, candidate);
    for (const restore of undo.reverse()) restore();
    if (remaining !== undefined) return scored.score + remaining;
    candidate.poses.pop();
  }
  return undefined;
};

const findGroupPlacement = (
  group: readonly InteriorPropSpec[],
  search: PlacementSearch,
): GroupPlacement => {
  const members = group.map((spec) => ({
    spec,
    bounds: resolveZoneRect(search.room, spec.zone_id),
  }));
  let failedIndex = 0;
  const evaluateOffset = (dx: number, dz: number) => {
    const candidate: GroupCandidate = { poses: [], failedIndex: 0 };
    const score = scoreGroupMembers(members, [dx, dz], search, candidate);
    failedIndex = Math.max(failedIndex, candidate.failedIndex);
    return score === undefined ? undefined : { value: candidate.poses, score };
  };
  const anchored = evaluateOffset(0, 0);
  if (anchored?.score === 0) return { kind: 'placed', poses: anchored.value };
  const { x0, x1, z0, z1 } = members[0]!.bounds;
  const [spanX, spanZ] = [x1 - x0, z1 - z0];
  const best = selectMinGridCandidate(-spanX, spanX, -spanZ, spanZ, (dx, dz) => {
    const candidate = dx === 0 && dz === 0 ? anchored : evaluateOffset(dx, dz);
    if (!candidate) return undefined;
    return {
      value: candidate.value,
      score:
        Math.abs(dx) +
        Math.abs(dz) +
        candidate.score +
        hashSeed01(search.room.seed, `${dx},${dz}`) * 0.1,
    };
  });
  return best
    ? { kind: 'placed', poses: best.value }
    : { kind: 'unplaceable', prop: group[failedIndex]! };
};

const indexGroups = (ordered: readonly InteriorPropSpec[]): Map<string, InteriorPropSpec[]> => {
  const groups = new Map<string, InteriorPropSpec[]>();
  for (const spec of ordered) {
    if (!spec.group_id) continue;
    const group = groups.get(spec.group_id);
    if (group) group.push(spec);
    else groups.set(spec.group_id, [spec]);
  }
  return groups;
};

const deferThinWallMounts = (
  ordered: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] => {
  const thinMounts = new Set(
    ordered.filter(
      (spec) =>
        spec.mount_on === 'wall' &&
        !isLowMount(structure, spec) &&
        propSpanY(spec).y0 <= structure.bounds.floorY,
    ),
  );
  return [...ordered.filter((spec) => !thinMounts.has(spec)), ...thinMounts];
};

const findAuthoredCollision = (
  props: readonly InteriorPropSpec[],
  structure: StructuralOccupancy,
): Extract<RoomPlacement, { kind: 'collision' }> | undefined => {
  for (const prop of props) {
    if (!prop.at_explicit) continue;
    const cell = propGridConflict(structure, prop);
    if (
      cell &&
      anchorOptions(prop).every((pose) => pose === prop || propGridConflict(structure, pose))
    )
      return { kind: 'collision', prop, cell };
  }
  return undefined;
};

const chooseBestFacing = (
  anchor: InteriorPropSpec,
  options: readonly InteriorPropSpec[],
  bounds: ZoneFootprint,
  search: PlacementSearch,
  facing: ReturnType<typeof createFacingScorer>,
): { readonly pose: InteriorPropSpec; readonly geom: PoseGeometry | undefined } => {
  let best = anchor;
  let bestGeom: PoseGeometry | undefined;
  let cost = Infinity;
  let preference = -Infinity;
  for (const pose of options) {
    const scored = scorePose(pose, bounds, search);
    if (!scored || scored.score > cost) continue;
    const rank = facing.score(anchor, pose);
    if (scored.score === cost && rank <= preference) continue;
    best = pose;
    bestGeom = scored.geom;
    cost = scored.score;
    preference = rank;
  }
  return { pose: best, geom: bestGeom };
};

const commitFacings = (
  specs: Map<InteriorPropSpec, InteriorPropSpec>,
  withdrawals: ReadonlyMap<InteriorPropSpec, ReservationUndo>,
  search: PlacementSearch,
): void => {
  const placedProps = [...specs.values()];
  const facing = createFacingScorer(search.room, placedProps, search.structure, () =>
    buildCirculationSnapshot(
      { ...search.room, props: [], stories: [] },
      search.structure,
      [...search.structure.shellBoxes, ...search.structure.volumeBoxes],
      compileInteriorProps(placedProps).custom_mounts,
    ),
  );
  for (const [source, anchor] of specs) {
    const options = poseOptions(anchor);
    if (options.length === 1) continue;
    for (const restore of withdrawals.get(source)!) restore();
    const bounds = resolveZoneRect(search.room, anchor.zone_id);
    const { pose: best, geom } = chooseBestFacing(anchor, options, bounds, search, facing);
    reservePropGeometry(best, geom ?? resolvePoseGeometry(best, bounds, search.structure), search);
    facing.commit(anchor, best);
    specs.set(source, best);
  }
};

type GroupPlacement =
  | { readonly kind: 'placed'; readonly poses: readonly InteriorPropSpec[] }
  | { readonly kind: 'unplaceable'; readonly prop: InteriorPropSpec };

type RoomPlacement =
  | {
      readonly kind: 'placed';
      readonly specs: ReadonlyMap<InteriorPropSpec, InteriorPropSpec>;
    }
  | {
      readonly kind: 'unplaceable';
      readonly prop: InteriorPropSpec;
      readonly group: readonly InteriorPropSpec[];
    }
  | {
      readonly kind: 'collision';
      readonly prop: InteriorPropSpec;
      readonly cell: readonly [number, number, number];
    };

/** Plans all room props and group members in one bounded reservation overlay. */
const planPropPlacements = (
  ordered: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  spine: CirculationSpine = buildCirculationSpine(room, structure),
): RoomPlacement => {
  const search: PlacementSearch = {
    room,
    structure,
    clearanceOverlay: new Map(),
    bodiesOverlay: new Map(),
    reservedFront: new Map(),
    spine,
  };
  const placementOrder = deferThinWallMounts(ordered, structure);
  const groups = indexGroups(placementOrder);
  const specs = new Map<InteriorPropSpec, InteriorPropSpec>();
  const withdrawals = new Map<InteriorPropSpec, ReservationUndo>();
  for (const prop of placementOrder) {
    if (specs.has(prop)) continue;
    const group = prop.group_id ? groups.get(prop.group_id) : undefined;
    const batch = group ?? [prop];
    const conflict = findAuthoredCollision(batch, structure);
    if (conflict) return conflict;
    const outcome =
      batch.length > 1
        ? findGroupPlacement(batch, search)
        : findCandidatePlacement(batch[0]!, search);
    if (outcome.kind === 'unplaceable') return { ...outcome, group: group ?? [] };
    outcome.poses.forEach((pose, index) => {
      const undo: ReservationUndo = [];
      const bounds = resolveZoneRect(room, pose.zone_id);
      reservePropGeometry(pose, resolvePoseGeometry(pose, bounds, structure), search, undo);
      withdrawals.set(batch[index]!, undo);
      specs.set(batch[index]!, pose);
    });
  }
  commitFacings(specs, withdrawals, search);
  return { kind: 'placed', specs };
};

interface ResolvedPropPlacement {
  readonly id: string;
  readonly original_at: Vec3;
  readonly resolved_at: Vec3;
  readonly nudged: boolean;
  readonly surface_y_16: number;
}

interface SolvedRoomLayout {
  /** Complete room geometry: shell, wall decor, sculpted volumes, furniture, drapery, then glazing. */
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly window_panes: readonly TranslucentWindowPane[];
  readonly circulation: CirculationSnapshot;
  readonly hangingLights: readonly import('../../../model/identity').Vec3[];
  readonly anchors: readonly import('../../../hooks/contract').CompiledAnchor[];
  readonly custom_mounts: readonly CustomPropMount[];
  readonly hooks: readonly PlayableInteriorHook[];
  readonly placed_props: readonly ResolvedPropPlacement[];
  readonly resolved_room: InteriorRoomInput;
}

const isWallPerimeterProp = (spec: InteriorPropSpec, room: InteriorRoomInput): boolean => {
  if (spec.mount_on === 'wall') return true;
  if (!spec.profile) {
    return false;
  }
  const b = resolveZoneRect(room, spec.zone_id);
  const [wB, dB] = spec.size ?? [1, 1];
  const [rw, rd] = spec.facing === 'east' || spec.facing === 'west' ? [dB, wB] : [wB, dB];
  return (
    spec.at[0] === b.x0 ||
    spec.at[0] + rw - 1 === b.x1 ||
    spec.at[2] === b.z0 ||
    spec.at[2] + rd - 1 === b.z1
  );
};

const propOrderTier = (
  spec: InteriorPropSpec,
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): number => {
  if (isPassable(spec)) return 4;
  if (isLowMount(structure, spec)) return 3;
  if (isWallPerimeterProp(spec, room)) return 0;
  if (spec.group_id) return 1;
  return 2;
};

const orderPropsArchitecturally = (
  props: readonly InteriorPropSpec[],
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
): readonly InteriorPropSpec[] =>
  props
    .map((spec, idx) => ({
      spec,
      idx,
      tier: propOrderTier(spec, room, structure),
    }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map((entry) => entry.spec);

const resolvePropSpecs = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  source: string,
): {
  resolvedSpecs: InteriorPropSpec[];
  placements: Omit<ResolvedPropPlacement, 'surface_y_16'>[];
} => {
  const ordered = orderPropsArchitecturally(
    room.props?.filter((s) => !s.scatter) ?? [],
    room,
    structure,
  );
  const outcome = planPropPlacements(ordered, room, structure);
  if (outcome.kind === 'collision')
    return failEval(
      source,
      'structure.interior-prop-collision',
      `Structure ${source}: Room ${room.room_id} prop ${outcome.prop.id} conflicts with real grid at (${outcome.cell.join(',')})`,
    );
  if (outcome.kind === 'unplaceable') {
    const { prop, group } = outcome;
    const context = prop.group_id
      ? ` in group ${prop.group_id} (${group.map(({ id }) => id).join(', ')})`
      : '';
    return failEval(
      source,
      'structure.interior-prop-unplaced',
      `Structure ${source}: Room ${room.room_id} prop ${prop.id}${context} has no free supported placement`,
    );
  }
  const resolvedSpecs = ordered.map((spec) => outcome.specs.get(spec)!);
  return {
    resolvedSpecs,
    placements: ordered.map(({ id, at }, i) => {
      const nextAt = resolvedSpecs[i]!.at;
      return {
        id,
        original_at: at,
        resolved_at: nextAt,
        nudged: at[0] !== nextAt[0] || at[2] !== nextAt[2],
      };
    }),
  };
};

const resolveStoryForPlacement = (
  story: InteriorStorySpec,
  surfacePoses: ReadonlyMap<string, CompiledPropSurfacePose>,
): InteriorStorySpec => {
  const pose = surfacePoses.get(story.on_target);
  if (!pose) return story;
  return {
    ...story,
    center_xz_16: [pose.pivot_16[0], pose.pivot_16[2]],
    surface_y_16: pose.surface_y_16,
    facing: story.facing_source === 'authored' ? story.facing : pose.facing,
  };
};

const compileStories = (
  catalog: StructureCatalog,
  file: string,
  room: InteriorRoomInput,
  surfacePoses: ReadonlyMap<string, CompiledPropSurfacePose>,
  boxes: SubVoxelBoxIR[],
  hooks: PlayableInteriorHook[],
): readonly InteriorStorySpec[] => {
  const resolvedStories: InteriorStorySpec[] = [];
  for (const story of room.stories ?? []) {
    const resolvedStory = resolveStoryForPlacement(story, surfacePoses);
    resolvedStories.push(resolvedStory);
    const res = compileStoryVignette(catalog, resolvedStory, room.style_dna, room.seed, file);
    boxes.push(...res.boxes);
    hooks.push(...res.hooks);
  }
  return resolvedStories;
};

/**
 * Deterministically resolves prop placements, composes furniture-aware wall decor, seats stories,
 * compiles drapery and glazing, then takes the one circulation snapshot of the finished room.
 */
export const solveInteriorLayout = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  baseStructure: StructuralOccupancy,
  shellBoxes: readonly SubVoxelBoxIR[],
  source = room.room_id,
): SolvedRoomLayout => {
  const structure = withShellSolids(baseStructure, shellBoxes);
  const { resolvedSpecs, placements } = resolvePropSpecs(room, structure, source);
  const wallDecorBoxes = buildInteriorWallDecor(catalog, room, structure, resolvedSpecs);
  const compiledProps = compileInteriorProps(resolvedSpecs);
  const placed_props: ResolvedPropPlacement[] = placements.map((p) => ({
    ...p,
    surface_y_16: compiledProps.surface_poses.get(p.id)?.surface_y_16 ?? 0,
  }));
  const boxes: SubVoxelBoxIR[] = [];
  const custom_mounts = scatterOnSupports(room, resolvedSpecs, compiledProps.custom_mounts, source);
  const { anchors, hangingLights } = mountAnchors(room, custom_mounts);
  const hooks: PlayableInteriorHook[] = [...anchors.flatMap(interactionForAnchor)];
  const resolvedStories = compileStories(
    catalog,
    source,
    room,
    compiledProps.surface_poses,
    boxes,
    hooks,
  );
  const draperyTiles = room.draperies?.length
    ? resolveDraperyTiles(catalog, room.style_dna.arch)
    : undefined;
  for (const box of (room.draperies ?? []).flatMap((d) => compileDrapery(d, draperyTiles!))) {
    boxes.push(box);
  }
  const glazingBlock = defaultBlock(catalog.blocks, 'glazing');
  const glazingTile = catalog.blocks.get(glazingBlock.block)?.value.surface;
  if (!glazingTile) {
    throw new Error(`Missing glazing surface for room "${room.room_id}".`);
  }
  const window_panes = generateTranslucentWindowPanes(room, glazingTile);
  boxes.push(...window_panes.map((w) => w.box));
  const finalBoxes = [...shellBoxes, ...wallDecorBoxes, ...structure.volumeBoxes, ...boxes];
  const resolved_room = {
    ...room,
    props: resolvedSpecs,
    stories: resolvedStories,
  };
  const circulation = buildCirculationSnapshot(resolved_room, structure, finalBoxes, custom_mounts);
  return {
    boxes: finalBoxes,
    window_panes,
    custom_mounts,
    anchors,
    hangingLights,
    hooks,
    circulation,
    placed_props,
    resolved_room,
  };
};

const mountAnchors = (room: InteriorRoomInput, mounts: readonly CustomPropMount[]) => {
  const profiles = new Map(room.props?.map((s) => [s.id, s.profile]));
  const anchors: CompiledAnchor[] = [];
  const hangingLights: Vec3[] = [];
  for (const mount of mounts) {
    const profile = profiles.get(mount.id);
    if (!profile) continue;
    const hanging = profile.mount === 'ceiling' && profile.activities.includes('illuminate');
    for (const socket of profile.sockets) {
      const anchor = mountAnchor(socket, mount, room.room_id);
      anchors.push(anchor);
      if (
        hanging &&
        socket.schema === 'std.toggle_light' &&
        (socket.props.emission === hangingEmissions.lantern ||
          socket.props.emission === hangingEmissions.soul)
      )
        hangingLights.push(anchor.position);
    }
  }
  return { anchors, hangingLights };
};

const sfxHook = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook[] =>
  props.loop && typeof props.cue_kind === 'string'
    ? [
        {
          kind: 'audio_emitter',
          id,
          position,
          cue_kind: props.cue_kind,
          sound_id: String(props.sound),
          radius: Number(props.radius),
          gain_db: Number(props.gain_db ?? 0),
        },
      ]
    : [];

const lightHook = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook => ({
  kind: 'toggle_light',
  id,
  position,
  color: String(props.color),
  default_on: Boolean(props.default_on),
  light_id: id,
  emission: {
    ...(typeof props.radius === 'number' ? { radius: props.radius } : {}),
    ...(typeof props.intensity === 'number' ? { intensity: props.intensity } : {}),
    ...(props.emission
      ? {
          kind: props.emission as import('../../../../../library/sdk/language/interior').LightEmission,
        }
      : {}),
  },
});

const interactionForAnchor = ({
  schema,
  id,
  position,
  normal,
  props,
}: CompiledAnchor): PlayableInteriorHook[] => {
  const facing =
    CARDINAL_FACINGS.find((dir) => facingToNormal(dir).every((v, i) => v === normal[i])) ?? 'south';
  switch (schema) {
    case 'std.door_hinge':
    case 'std.door_slide':
      return [
        {
          kind: schema === 'std.door_hinge' ? 'hinge' : 'slide',
          id,
          position,
          facing,
          pivot: props.pivot_offset ? add3(position, props.pivot_offset as Vec3) : position,
          travel: Number(schema === 'std.door_hinge' ? props.swing_deg : props.travel),
          target_id: String(props.target_id),
        },
      ];
    case 'std.toggle_light':
      return [lightHook(id, position, props)];
    case 'std.sit':
      return [
        {
          kind: 'sit',
          id,
          position,
          facing,
          seat_height_16: Number(props.height_offset) * U,
          prop_id: String(props.prop_id),
        },
      ];
    case 'std.sfx':
      return sfxHook(id, position, props);
    case 'std.station':
      return [
        { kind: STATION_HOOK, id, position, facing, station_kind: String(props.station_kind) },
      ];
    default:
      return [];
  }
};

const mountAnchor = (socket: CompiledAnchor, mount: CustomPropMount, room: string) => {
  const id = [room, mount.id, socket.id].join(':');
  const { schema, props, position, normal, rotation, space } = socket;
  const turn = {
    kind: 'rotate',
    degrees: [0, northForwardInstanceYaw(mount.facing, mount.rotation_y_deg), 0],
  } as const;
  const offset = props.pivot_offset as Vec3 | undefined;
  const nextProps =
    schema === 'std.toggle_light'
      ? { ...props, light_id: id }
      : schema === 'std.sit'
        ? { ...props, prop_id: mount.id }
        : schema === 'std.door_slide' || schema === 'std.door_hinge'
          ? {
              ...props,
              ...(offset ? { pivot_offset: transformPoint(offset, [turn]) } : {}),
              target_id: [room, mount.id, props.target_id ?? socket.id].join(':'),
            }
          : props;
  return transformHookAnchor(
    {
      id,
      schema,
      position: scale3(position, 1 / U),
      normal,
      rotation,
      space,
      room,
      parent: { kind: 'room', id: room },
      props: nextProps,
    },
    { postTransforms: [turn, { kind: 'translate', offset: scale3(mount.at_16, 1 / U) }] },
  );
};

const buildElevatedReachable = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
  boxes: readonly ClearanceBox[],
): ReadonlyMap<string, ReadonlySet<number>> => {
  const out = new Map<string, ReadonlySet<number>>();
  const visit = (y: number, zoneId?: string): void => {
    if (Math.abs(y - s.bounds.floorY) <= STEP_TOLERANCE_B) return;
    const key = elevatedLevelKey(y, zoneId);
    if (!out.has(key)) out.set(key, collectElevatedLevel(room, s, extra, boxes, y, zoneId));
  };
  for (const v of room.volumes) {
    if (v.kind !== 'mezzanine') continue;
    const y = walkingSurfaceY(room, v);
    visit(y, v.id);
    visit(y);
  }
  for (const p of room.props ?? []) {
    visit(p.at[1], p.zone_id);
    visit(propAccessY(room, p), p.zone_id);
  }
  for (const story of room.stories ?? []) {
    const { y, zoneId } = storyAccessSurface(room, story.on_target);
    visit(y, zoneId);
  }
  return out;
};

const resolveEntryRegion = (
  room: InteriorRoomInput,
  grid: { readonly bounds: InteriorBounds; readonly regions: Int32Array },
): number => {
  const entry = room.openings.find((o) => !isWindowOpening(o));
  if (entry) {
    const [x, , z] = openingInwardCell(entry);
    return regionAt(grid, x, z);
  }
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of [...st.exit_cells, ...st.entry_cells]) {
      const region = y === grid.bounds.floorY ? regionAt(grid, x, z) : 0;
      if (region !== 0) return region;
    }
  }
  return grid.regions.find((id) => id !== 0) ?? 0;
};

const openingBlocked = (op: InteriorOpeningSpan, boxes: readonly ClearanceBox[]): boolean => {
  const window = isWindowOpening(op);
  const [ix, , iz] = openingInwardCell(op);
  const bottomY16 = op.from[1] * U + (window ? 6 : MAX_STEP_OVER_16);
  const topY16 = (op.to[1] + 1) * U;
  return boxes.some((box) => {
    const permitted =
      box.fixture === 'trim' ||
      box.fixture === 'grate' ||
      box.fixture === 'curtain' ||
      (window ? box.layer === 'translucent' || box.fixture === 'pane' : box.fixture === 'door');
    if (permitted || box.to_16[1] <= bottomY16 || box.from_16[1] >= topY16) return false;
    const [bx0, bz0, bx1, bz1] = boxCellRange16(box);
    if (bx0 <= op.to[0] && bx1 >= op.from[0] && bz0 <= op.to[2] && bz1 >= op.from[2]) return true;
    if (!window || box.fixture === 'overhead' || box.fixture === 'truss') return false;
    return ix >= bx0 && ix <= bx1 && iz >= bz0 && iz <= bz1;
  });
};

const countBlockedOpenings = (
  room: InteriorRoomInput,
  reachable: ReadonlySet<number>,
  finalBoxes: readonly ClearanceBox[],
) => {
  const doors: string[] = [];
  let windows = 0;
  for (const op of room.openings) {
    const geometryBlocked = openingBlocked(op, finalBoxes);
    if (isWindowOpening(op)) {
      if (geometryBlocked) windows += 1;
    } else {
      const [x, , z] = openingInwardCell(op);
      if (geometryBlocked || !reachable.has(packCellKey(x, z))) doors.push(op.id);
    }
  }
  return { doors, windows };
};

const computeClearanceHeadroom = (room: InteriorRoomInput, grid: CirculationGrid) => {
  const { bounds: b, headroom_b, clear_path_cells } = grid;
  const heightAt = ([x, , z]: IntVec3): number =>
    isInsideBounds(b, x, z) ? headroom_b[cellIndex(b, x, z)]! : 0;
  let min = Number.POSITIVE_INFINITY;
  let comfortable = 0;
  for (const cell of clear_path_cells) {
    const h = heightAt(cell);
    min = Math.min(min, h);
    if (h >= 3) comfortable += 1;
  }
  const required: IntVec3[] = [
    ...room.openings.filter((op) => !isWindowOpening(op)).map(openingInwardCell),
    ...(room.stairs ?? []).flatMap((s) =>
      [...s.entry_cells, ...s.exit_cells].filter((p) => p[1] === b.floorY),
    ),
    ...room.volumes.flatMap((v): readonly IntVec3[] =>
      v.kind === 'mezzanine' && v.stair_at ? [[v.stair_at[0], b.floorY, v.stair_at[1]]] : [],
    ),
  ];
  for (const cell of required) min = Math.min(min, heightAt(cell));
  return {
    min_headroom_b: Number.isFinite(min) ? min : 0,
    comfortable_headroom_ratio: comfortable / Math.max(1, clear_path_cells.length),
  };
};

const countInteriorCells = (b: InteriorBounds): number => {
  if (b.shape !== 'octagon') return boundsWidth(b) * boundsDepth(b);
  let count = 0;
  for (let z = b.z0; z <= b.z1; z += 1)
    for (let x = b.x0; x <= b.x1; x += 1) if (isInsideBounds(b, x, z)) count += 1;
  return count;
};

const validateClearPath = (
  room: InteriorRoomInput,
  grid: CirculationGrid,
  finalBoxes: readonly ClearanceBox[],
): ClearPathReport => {
  const { clear_path_cells, elevated_reachable, reachable } = grid;
  const { doors, windows } = countBlockedOpenings(room, reachable, finalBoxes);
  const blockedOpenings = doors.length + windows;
  const blockedStairs = room.volumes.filter(
    (v) =>
      v.kind === 'mezzanine' &&
      v.stair_at !== undefined &&
      (!reachable.has(packCellKey(...v.stair_at)) ||
        !elevated_reachable.get(elevatedLevelKey(walkingSurfaceY(room, v), v.id))?.size),
  ).length;
  const access = evaluateInteriorAccess({
    env: { room, ...grid },
    props: room.props ?? [],
    index: grid.propIndex,
    reachable,
    surface_y_b: grid.surface_y_b,
    elevated_reachable,
  });
  const blockedSeats =
    access.blocked_seat_ids.length +
    access.blocked_station_ids.length +
    access.blocked_story_ids.length;
  const headroom = computeClearanceHeadroom(room, grid);
  return {
    walkable_ratio: clear_path_cells.length / Math.max(1, countInteriorCells(grid.bounds)),
    ...headroom,
    blocked_opening_count: blockedOpenings,
    blocked_door_count: doors.length,
    blocked_door_ids: doors,
    ...access,
    blocked_seat_count: blockedSeats,
    blocked_stair_count: blockedStairs,
    passed:
      blockedOpenings === 0 &&
      blockedSeats === 0 &&
      blockedStairs === 0 &&
      headroom.min_headroom_b >= MIN_VANILLA_HEADROOM_BLOCKS &&
      clear_path_cells.length > 0,
  };
};

const resolveGroundSurfaces = (
  room: InteriorRoomInput,
  s: StructuralOccupancy,
  extra: ReadonlyOccupiedMap,
): Float64Array => {
  const b = s.bounds;
  const surfaces = new Float64Array(boundsWidth(b) * boundsDepth(b)).fill(b.floorY);
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform' && vol.kind !== 'sunken') continue;
    const rect = rectToFootprint(resolvePlatformRect(room, vol));
    const volY = walkingSurfaceY(room, vol);
    for (let z = Math.max(b.z0, rect.z0); z <= Math.min(b.z1, rect.z1); z += 1)
      for (let x = Math.max(b.x0, rect.x0); x <= Math.min(b.x1, rect.x1); x += 1)
        if (hasSurfaceSupport(s, extra, x, volY, z)) surfaces[cellIndex(b, x, z)] = volY;
  }
  return surfaces;
};

/** Rasterizes and floods the final geometry, then seals its clearance verdict with the grid. */
const buildCirculationSnapshot = (
  room: InteriorRoomInput,
  structure: StructuralOccupancy,
  boxes: readonly ClearanceBox[],
  mounts: readonly CustomPropMount[] = [],
): CirculationSnapshot => {
  const finalBoxes = mounts.length ? boxes.concat(mountBoxes(mounts)) : boxes;
  const { bounds: b, partitionCells } = structure;
  const extraSupports = collectBoxFloorSupports(finalBoxes, b);
  const surface_y_b = resolveGroundSurfaces(room, structure, extraSupports);
  const headroom_b = rasterizeLevelHeadroom(
    structure,
    extraSupports,
    finalBoxes,
    b,
    (i) => surface_y_b[i]!,
    true,
  );
  const regions = labelRegions(b, headroom_b, surface_y_b);
  const entryRegion = resolveEntryRegion(room, { bounds: b, regions });
  const w = boundsWidth(b);
  const clear_path_cells: IntVec3[] = [];
  if (entryRegion !== 0) {
    regions.forEach((id, i) => {
      if (id === entryRegion)
        clear_path_cells.push([b.x0 + (i % w), b.floorY, b.z0 + Math.floor(i / w)]);
    });
  }
  const reachable = new Set(clear_path_cells.map(([x, , z]) => packCellKey(x, z)));
  const grid: CirculationGrid = {
    bounds: b,
    partitionCells,
    gridSolids: structure.gridSolids,
    unsupportedFloor: structure.unsupportedFloor,
    floorSupports: structure.floorSupports,
    regions,
    headroom_b,
    surface_y_b,
    clear_path_cells,
    reachable,
    elevated_reachable: buildElevatedReachable(room, structure, extraSupports, finalBoxes),
    propIndex: new FacingIndex(room.props),
  };
  return { ...grid, ...validateClearPath(room, grid, finalBoxes) };
};

export interface ClearPathReport extends InteriorAccessReport {
  readonly walkable_ratio: number;
  readonly min_headroom_b: number;
  readonly comfortable_headroom_ratio: number;
  readonly blocked_opening_count: number;
  readonly blocked_door_count: number;
  readonly blocked_door_ids: readonly string[];
  readonly blocked_seat_count: number;
  readonly blocked_stair_count: number;
  readonly passed: boolean;
}

export interface CirculationGrid extends Pick<
  StructuralOccupancy,
  'bounds' | 'partitionCells' | 'gridSolids' | 'unsupportedFloor' | 'floorSupports'
> {
  readonly regions: Int32Array;
  readonly headroom_b: Float64Array;
  readonly surface_y_b: Float64Array;
  readonly clear_path_cells: readonly IntVec3[];
  readonly reachable: ReadonlySet<number>;
  readonly elevated_reachable: ReadonlyMap<string, ReadonlySet<number>>;
  readonly propIndex: FacingIndex;
}

export interface CirculationSnapshot extends CirculationGrid, ClearPathReport {}
