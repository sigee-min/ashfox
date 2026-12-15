import type { InteriorPropAst } from '../../../project/structure/interiorDef';
import { fnv1a32 } from '@ashfox/internal-contracts';
import { propHeight } from './zoneRect';
import { modelMask } from './modelPlacement';
import type { AssetProfile } from '../../assets/contract';
import { MAX_STRUCTURE_DIM, MAX_STRUCTURE_OPS } from '../../../project/structure/contract';
import { effectivePropFacing } from './facingEnv';
import { projectedSize, relativePlacement, resolveArrangement } from './arrange/group';
import type { InteriorOpeningSpan, InteriorRoomInput, InteriorPropSpec } from './contract';
import { pickAsset, tagMatcher, type TagQuery } from '../../assets/tagQuery';
import { qualifyCustomAssetKey, type StructureRoomMeta } from '../contract';
import { applyLinear, type FrameTransform, failEval, type EvalState } from '../weather/weathering';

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
