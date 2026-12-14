import { pickAsset, type TagQuery } from '../../assets/tagQuery';
import { qualifyCustomAssetKey, type StructureRoomMeta } from '../contract';
import { voxelAt } from '../gridQuery';
import { resolvePaletteEntry } from '../ops/jigsaw';
import { describeBlockState, resolveGridState } from '../tiles/blocks';
import { failEval, type EvalState } from '../weather/weathering';
import type { InteriorPropSpec } from './contract';

const chooseModel = (state: EvalState, owner: string, query: TagQuery, site: string) => {
  const prefix = qualifyCustomAssetKey(owner, '');
  const aliases = new Map<string, string>();
  const pool = [];
  for (const [key, profile] of state.catalog.profiles ?? []) {
    if (!key.startsWith(prefix)) continue;
    const alias = key.slice(prefix.length);
    state.usedImports.get(owner)?.add(alias);
    if (!aliases.has(profile.id)) pool.push({ profile, weight: 1 });
    if (alias < (aliases.get(profile.id) ?? alias) || !aliases.has(profile.id))
      aliases.set(profile.id, alias);
  }
  const picked = pickAsset(query, pool, state.seed, site, true);
  if (!picked.ok) return failEval(owner, picked.diagnostic.code, picked.diagnostic.message);
  return aliases.get(picked.asset.id)!;
};

export const bindPlacement = (
  state: EvalState,
  ownerPath: string,
  spec: InteriorPropSpec,
  room: StructureRoomMeta,
): InteriorPropSpec => {
  const model =
    spec.model ??
    (spec.query && chooseModel(state, ownerPath, spec.query, room.name + '.' + spec.id));
  if (!model && !spec.asset_alias) return spec;
  const entry = spec.asset_alias
    ? resolvePaletteEntry(state, spec.asset_alias, ownerPath)
    : undefined;
  const asset_alias =
    entry?.assetAlias ?? qualifyCustomAssetKey(ownerPath, model ?? spec.asset_alias!);
  const profile = state.catalog.profiles?.get(asset_alias);
  if (!profile && entry) return { ...spec, asset_alias };
  if (!profile)
    return failEval(
      ownerPath,
      'structure.missing-model',
      'Missing model ' + asset_alias + ' for ' + spec.id,
    );
  if (model) state.usedImports.get(ownerPath)?.add(model);
  const { min, max } = profile.bounds;
  const size = [
    Math.max(1, Math.ceil(max[0] - min[0])),
    Math.max(1, Math.ceil(max[2] - min[2])),
  ] as const;
  const mount_on =
    profile.mount === 'wall' || profile.mount === 'ceiling' ? profile.mount : spec.mount_on;
  const material = entry
    ? resolveGridState(state.catalog.blocks, entry.state).descriptor.material
    : describeBlockState(
        state.states[voxelAt(state, room.from[0] + 1, room.from[1], room.from[2] + 1)]!,
      ).material;
  return { ...spec, asset_alias, profile, material, size, ...(mount_on ? { mount_on } : {}) };
};
