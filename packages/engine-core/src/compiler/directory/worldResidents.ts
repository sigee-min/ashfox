import type { RecordScope } from '../../project/stdlib/records';
import { isStdAssetPath, virtualLibrarySpecifierFromPath } from '../../project/stdlib/resolve';
import {
  WORLD_FAUNA_CLIPS,
  WORLD_FLOCK_MODEL,
  WORLD_VEHICLE_MODELS,
  worldLifeModels,
} from '../../../../../packages/library/sdk/spec/lifeModels';
import { WORLD_NPC_ARCHETYPES } from '../../../../../packages/library/sdk/spec/worldManifest';
import { entryBucketViolation } from '../../project/directory/canonicalLayout';
import { worldPropAssetOfModel, type WorldPropAsset } from '../../project/world/propIds';
import { inspectNativeSource, type NativeSourceMetadata } from '../../project/directory/source';
import type { WorldSourceUnit } from '../../project/world';
import { failWorldImport } from '../../project/world/parseSpec';
import { streetwallSettlementName } from '../world/streetwallStage';
import type { WorldProduct } from '../world';
import { resolveImportPath } from '../../project/stdlib/resolve';

import { validateEntryImports } from '../../project/world/validate';

type AssetImport = WorldSourceUnit['entryImports'][number];

const resolveAssetSource = (imp: AssetImport, file: string, scope: RecordScope): string => {
  const path = resolveImportPath(file, imp.path)!;
  const mod = scope.module(path);
  if (mod?.kind !== 'module') return path;
  const ref = scope.records.get('asset_ref', { id: imp.alias, file, target: path });
  const target = mod.aliases.get(ref.value.source);
  if (!target || !isStdAssetPath(target))
    return failWorldImport(path, mod.spans.get(ref.id)!, 'standard asset source', ref.value.source);
  return target;
};

export const classifyWorldAssets = (
  unit: WorldSourceUnit,
  file: string,
  read: (path: string) => string | undefined,
  scope: RecordScope,
): WorldSourceUnit => {
  if (!unit.entryImports.some((imp) => imp.kind === 'asset')) return unit;
  const entryImports = unit.entryImports.map((imp) => {
    if (imp.kind !== 'asset') return imp;
    const path = resolveAssetSource(imp, file, scope);
    const source = read(path);
    if (source === undefined) return failWorldImport(file, imp.span, 'standard asset', imp.path);
    const { kind } = inspectNativeSource(source, path);
    if (kind !== 'model' && kind !== 'structure')
      return failWorldImport(file, imp.span, 'model or structure', imp.path);
    return { ...imp, kind, path: virtualLibrarySpecifierFromPath(path)! };
  });
  validateEntryImports(entryImports, unit, file);
  return { ...unit, entryImports };
};

const ARCHETYPE_IDS: ReadonlySet<string> = new Set([
  ...WORLD_NPC_ARCHETYPES,
  ...Object.keys(WORLD_FAUNA_CLIPS),
  ...Object.values(WORLD_VEHICLE_MODELS),
]);

/** Resolved model source paths keyed by catalog prop or life archetype. */
interface WorldModelImports {
  readonly byProp: ReadonlyMap<WorldPropAsset, string>;
  readonly byArchetype: ReadonlyMap<string, string>;
  readonly paths: readonly string[];
}

const bindModelSource = (
  meta: NativeSourceMetadata,
  path: string,
  entryPath: string,
  span: WorldSourceUnit['entryImports'][number]['span'],
  byProp: Map<WorldPropAsset, string>,
  byArchetype: Map<string, string>,
): boolean => {
  if (meta.kind !== 'model') return false;
  let bound = false;
  for (const id of meta.variantIds ?? [meta.id]) {
    if (ARCHETYPE_IDS.has(id)) {
      if (byArchetype.has(id)) {
        return failWorldImport(entryPath, span, 'one model import per archetype', id);
      }
      byArchetype.set(id, path);
      bound = true;
    }
    const asset = worldPropAssetOfModel(id);
    if (!asset) continue;
    const existing = byProp.get(asset);
    if (existing && existing !== path) {
      failWorldImport(
        entryPath,
        span,
        'one model source per catalog prop',
        `${asset}: ${existing}, ${path}`,
      );
    }
    byProp.set(asset, path);
    bound = true;
  }
  return bound;
};

/**
 * Resolves the world’s explicit catalog props and life models. A life model provides
 * the archetype named by its id, which can only be imported once.
 */
export const resolveWorldModelImports = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  inspect: typeof inspectNativeSource = inspectNativeSource,
): WorldModelImports => {
  const byProp = new Map<WorldPropAsset, string>();
  const byArchetype = new Map<string, string>();
  const paths = new Set<string>();
  for (const imp of unit.entryImports) {
    if (imp.kind !== 'model') continue;
    const path = resolveImportPath(entryPath, imp.path);
    if (!path || entryBucketViolation(path, 'model')) {
      return failWorldImport(entryPath, imp.span, 'model source under assets/models/', imp.path);
    }
    const source = readSource(path);
    if (source === undefined) {
      return failWorldImport(entryPath, imp.span, 'workspace model source', imp.path);
    }
    const meta = inspect(source, path);
    paths.add(path);
    if (!bindModelSource(meta, path, entryPath, imp.span, byProp, byArchetype)) {
      return failWorldImport(
        entryPath,
        imp.span,
        'model providing a life archetype or a catalog prop',
        imp.path,
        [...ARCHETYPE_IDS],
      );
    }
  }
  return { byProp, byArchetype, paths: [...paths] };
};

/** Fails closed when settlements need models no world `model` import provides, naming each. */
export const assertWorldResidentModels = (
  unit: WorldSourceUnit,
  world: WorldProduct,
  entryPath: string,
  models: WorldModelImports,
): void => {
  const life = world.worldState.life;
  if (!life) return;
  const missing = worldLifeModels(life).filter((a) => !models.byArchetype.has(a));
  if (missing.length === 0) return;
  const settlement =
    life.residents.find((r) => r.archetype === missing[0])?.settlement ??
    life.animals.find((a) => a.species === missing[0])?.settlement ??
    (missing[0] === WORLD_FLOCK_MODEL
      ? life.flocks[0]?.settlement
      : life.vehicles?.find((v) => WORLD_VEHICLE_MODELS[v.kind] === missing[0])?.settlement);
  failWorldImport(
    entryPath,
    unit.settlements.find((s) => s.name === settlement)?.span ??
      unit.boulevards.find((b) => streetwallSettlementName(b.name) === settlement)?.streetwall
        ?.span ??
      unit.look.span,
    `model imports providing life models for world "${unit.id}"`,
    `missing ${missing.join(', ')}`,
  );
};
