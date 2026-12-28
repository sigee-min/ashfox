import { STRUCTURE_COORDINATE_LIMIT } from '../../../project/structure/bounds';
import { effectivePropYaw, effectivePropFacing, modelPivot } from './propFootprint';
import { propHeight } from './occupancy';
import { buildCustomMounts, resolveJoinEdges } from './support';
import { projectedSize, relativePlacement, resolveArrangement } from './arrange';
import type { Vec3 } from '../../../model/identity';
import { type CardinalFacing, MAX_SCATTER_COUNT } from '../../../project/structure/contract';
import { fnv1a32 } from '@ashfox/internal-contracts';
import { pickAsset, tagMatcher, type TagQuery } from '../../assets/tagQuery';
import {
  type CustomPropMount,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type JoinEdges,
  qualifyCustomAssetKey,
  type StructureOpeningMeta,
  type StructureRoomMeta,
  SUBVOXEL_UNITS_PER_BLOCK,
} from '../contract';
import type { InteriorPropAst } from '../../../project/structure/interiorDef';
import type { AssetProfile, CellMask } from '../../assets/contract';
import type { EvalState } from '../ops/evalState';
import { applyLinear, type FrameTransform } from '../ops/transform';
import { failEval } from '../spatial';

const MAX_PLACEMENTS = 16_384;
const matchingPlacements = (props: readonly InteriorPropSpec[], query: TagQuery) => {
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
    if (specs.reduce((sum, s) => sum + (s.scatter?.count ?? 1), 0) > MAX_PLACEMENTS)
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
  openings: readonly StructureOpeningMeta[],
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
    const limit = Math.min(total + MAX_SCATTER_COUNT, MAX_PLACEMENTS);
    for (const [row, item] of group.items.entries()) {
      if (item.facing && item.at !== 'around' && item.at !== 'beside')
        return failEval(
          owner,
          'structure.invalid-facing',
          'Only around and beside accept facing in ' + spec.arrangement,
        );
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
    if (placements.length + Math.max(0, count - existing) > MAX_PLACEMENTS)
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
    max > MAX_PLACEMENTS ||
    (slot.required && min === 0)
  )
    return failEval(
      owner,
      'structure.slot-count',
      'Invalid furniture count range (' + min + ', ' + max + ')',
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
  if (width > STRUCTURE_COORDINATE_LIMIT + 1 || depth > STRUCTURE_COORDINATE_LIMIT + 1) return [];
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

export interface CompiledPropSurfacePose {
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
export const compileInteriorProps = (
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
