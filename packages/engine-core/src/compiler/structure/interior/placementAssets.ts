import { modelMask } from './modelPlacement';
import type { AssetProfile } from '../../assets/contract';
import { MAX_STRUCTURE_OPS } from '../../../project/structure/contract';
import { pickAsset, type TagQuery } from '../../assets/tagQuery';
import { qualifyCustomAssetKey, type StructureRoomMeta } from '../contract';
import { resolvePaletteEntry } from '../ops/jigsaw';
import { resolveGridState } from '../tiles/blocks';
import { failEval, type EvalState } from '../weather/weathering';
import type { InteriorPropSpec } from './contract';

// Only the declaring unit's imports and their public asset_ref exports are visible.
const assetScope = (state: EvalState, owner: string) => {
  const keys = new Map<string, string>();
  for (const { alias, path } of state.units.get(owner)!.imports) {
    const direct = qualifyCustomAssetKey(owner, alias);
    if (state.catalog.profiles?.has(direct)) keys.set(alias, direct);
    else {
      const target = state.relative(owner, path);
      for (const [name, source] of Object.entries(state.units.get(target)?.assetExports ?? {}))
        keys.set(alias + '.' + name, qualifyCustomAssetKey(target, source));
    }
  }
  return keys;
};

const chooseModel = (
  state: EvalState,
  owner: string,
  query: TagQuery,
  site: string,
  surface: boolean,
  keys: ReadonlyMap<string, string>,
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
  const picked = pickAsset(query, pool, state.seed, site, true);
  if (!picked.ok) return failEval(owner, picked.diagnostic.code, picked.diagnostic.message);
  return selected.get(picked.asset.id)!;
};

export const bindPlacements = (
  state: EvalState,
  owner: string,
  room: StructureRoomMeta,
  specs: readonly InteriorPropSpec[],
) => {
  const keys = assetScope(state, owner);
  const profiles = new Map<string, AssetProfile>();
  if (specs.reduce((sum, s) => sum + (s.scatter?.count ?? 1), 0) > MAX_STRUCTURE_OPS)
    return failEval(owner, 'source.budget', 'Too many placements in ' + room.name);
  return specs.flatMap((input) =>
    Array.from({ length: input.scatter?.count ?? 1 }, (_, index) => {
      const spec = input.scatter ? { ...input, id: input.id + ':' + index } : input;
      if (spec.model) state.usedImports.get(owner)?.add(spec.model.split('.')[0]!);
      const key = spec.query
        ? chooseModel(
            state,
            owner,
            spec.query,
            room.name + '.' + spec.id,
            Boolean(spec.scatter),
            keys,
          )
        : keys.get(spec.model ?? '');
      return bindPlacement(state, owner, spec, key, profiles, room.to[1]);
    }),
  );
};

const bindPlacement = (
  state: EvalState,
  ownerPath: string,
  spec: InteriorPropSpec,
  key: string | undefined,
  profiles: Map<string, AssetProfile>,
  ceiling: number,
): InteriorPropSpec => {
  if (!spec.model && !spec.query && !spec.asset_alias) return spec;
  const entry = spec.asset_alias
    ? resolvePaletteEntry(state, spec.asset_alias, ownerPath)
    : undefined;
  const asset_alias =
    key ?? entry?.assetAlias ?? qualifyCustomAssetKey(ownerPath, spec.asset_alias ?? spec.model!);
  const model = state.catalog.profiles?.get(asset_alias);
  if (!model && entry) return { ...spec, asset_alias };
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
  const material =
    profile.contact ??
    (entry ? resolveGridState(state.catalog.blocks, entry.state).descriptor.material : 'stone');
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
  const { min, max } = profile.bounds;
  const size = [
    Math.max(1, Math.ceil(max[0] - min[0])),
    Math.max(1, Math.ceil(max[2] - min[2])),
  ] as const;
  const mount_on =
    profile.mount === 'wall' || profile.mount === 'ceiling' ? profile.mount : spec.mount_on;
  const at =
    mount_on === 'ceiling' && spec.drop_b === undefined && !spec.at_explicit
      ? ([spec.at[0], ceiling - (max[1] - min[1]), spec.at[2]] as const)
      : spec.at;
  return { ...spec, at, profile, size, ...(mount_on ? { mount_on } : {}) };
};
