import type { AssetProfile } from '../assets/contract';
import { pickAsset, tagMatcher, type AssetCandidate } from '../assets/tagQuery';
import { floraKey, type RecordScope } from '../../project/stdlib/records';
import { isStdAssetPath, virtualLibrarySpecifierFromPath } from '../../project/stdlib/resolve';
import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import { entryBucketViolation } from '../../project/directory/canonicalLayout';
import { inspectNativeSource, type NativeSourceMetadata } from '../../project/directory/source';
import { growthPath } from '../../project/world/contract';
import type { WorldSourceUnit } from '../../project/world';
import { failWorldImport } from '../../project/world/parseSpec';
import { streetwallSettlementName } from '../world/streetwallStage';
import type { WorldProduct } from '../world';
import { resolveImportPath } from '../../project/stdlib/resolve';

import type { StructureSourceUnit } from '../../project/structure/contract';
import { resolveNaturalPropAsset } from '../world/naturalCatalog';
import { importedTreeSpecies, resolveTreeUse } from '../world/treeImports';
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

import { plantSelector } from '../world/flora/product';
type Growth = WorldProduct['growth'];
const selectGrowth = (unit: WorldSourceUnit, file: string, growth: Growth) => {
  const selected = new Map<string, AssetImport>();
  for (const { kind, span, query } of unit.growthQueries ?? []) {
    const matches = tagMatcher(query);
    const pool = kind === 'trees' ? growth.species : growth.families;
    const hits = Object.entries(pool).filter(([, profile]) => matches(profile.tags));
    if (!hits.length)
      failWorldImport(file, span, 'matching ' + kind + ' record', JSON.stringify(query));
    for (const [alias] of hits)
      selected.set(alias, {
        kind: 'structure',
        alias,
        span,
        path: growthPath(kind, alias),
      });
  }
  return selected;
};
const withGrowthImports = (
  unit: WorldSourceUnit,
  file: string,
  scope: RecordScope,
  growth: Growth,
) => {
  const selected = selectGrowth(unit, file, growth);
  const used = new Set([...selected.keys(), ...unit.entryImports.map((i) => i.alias)]);
  const civilModules = new Set(
    [
      ...unit.caves.map((c) => c.profile),
      ...unit.bridges.map((b) => b.style),
      ...unit.settlements.map((s) => s.themeRef),
    ].map((ref) => ref?.split('.')[0]),
  );
  const selectors = unit.floraQueries?.map(plantSelector) ?? [];
  const imports = unit.entryImports.filter((imp) => {
    const path = resolveImportPath(file, imp.path);
    const mod = path && scope.module(path);
    if (!mod || mod.kind !== 'module') return true;

    return (
      !civilModules.has(imp.alias) &&
      ![...mod.typedDesigns].some(([id, d]) => {
        return (
          (d.schema === 'biome' && !!d.value.climate) ||
          (d.schema === 'flora' && selectors.some((match) => match(path, id, d.value.tags))) ||
          ((d.schema === 'tree_species' || d.schema === 'natural_family') && used.has(id))
        );
      })
    );
  });
  for (const imp of imports) {
    if (imp.kind !== 'structure' && selected.has(imp.alias))
      failWorldImport(file, imp.span, 'unique growth alias', imp.alias);
    selected.delete(imp.alias);
  }
  return [...imports, ...selected.values()];
};

const resolvePlantReferences = (
  unit: WorldSourceUnit,
  file: string,
  scope: RecordScope,
): WorldSourceUnit => {
  if (!unit.floraQueries) return unit;
  return {
    ...unit,
    floraQueries: unit.floraQueries.map((rule) => {
      if (rule.query) return rule;
      const row = scope.records.get('flora', { file, id: rule.asset });
      return { ...rule, asset: floraKey(row.file, row.id) };
    }),
  };
};
export const classifyWorldAssets = (
  unit: WorldSourceUnit,
  file: string,
  read: (path: string) => string | undefined,
  scope: RecordScope,
  growth: Growth,
): WorldSourceUnit => {
  unit = resolvePlantReferences(unit, file, scope);
  const candidates = new Set<string>();
  const entryImports = withGrowthImports(unit, file, scope, growth).map((imp) => {
    if (imp.kind === 'structure') {
      const path = resolveImportPath(file, imp.path);
      if (path && !entryBucketViolation(path, 'structure')) candidates.add(imp.alias);
    }
    if (imp.kind !== 'asset') return imp;
    const path = resolveAssetSource(imp, file, scope);
    const source = read(path);
    if (source === undefined) return failWorldImport(file, imp.span, 'standard asset', imp.path);
    const { kind } = inspectNativeSource(source, path);
    if (kind !== 'model' && kind !== 'structure')
      return failWorldImport(file, imp.span, 'model or structure', imp.path);
    if (kind === 'structure') candidates.add(imp.alias);
    return { ...imp, kind, path: virtualLibrarySpecifierFromPath(path)! };
  });
  validateEntryImports(entryImports, unit, file, candidates);
  return { ...unit, entryImports };
};

/** Resolved model source paths keyed by catalog prop or life archetype. */
interface WorldModelImports {
  readonly queryOnly: readonly AssetImport[];
  readonly byProp: ReadonlyMap<string, string>;
  readonly byArchetype: ReadonlyMap<string, string>;
  readonly paths: readonly string[];
}

const bindLifeModel = (
  entryPath: string,
  imp: AssetImport,
  models: Map<string, string>,
  id: string,
  path: string,
) => {
  if (models.has(id))
    return failWorldImport(entryPath, imp.span, 'one model import per archetype', id);
  models.set(id, path);
};

const bindModelSource = (
  meta: NativeSourceMetadata,
  path: string,
  entryPath: string,
  imp: AssetImport,
  used: ReadonlySet<string>,
  byProp: Map<string, string>,
  byArchetype: Map<string, string>,
  lifeModels: ReadonlySet<string>,
): boolean => {
  if (meta.kind !== 'model') return false;
  const { span, alias } = imp;
  let bound = false;
  for (const id of [meta.id, ...(meta.variantIds ?? [])]) {
    const ref = alias + '.' + id;
    if (lifeModels.has(id) || lifeModels.has(ref)) {
      bindLifeModel(entryPath, imp, byArchetype, id, path);
      bound = true;
    }
    if (used.has(ref)) {
      byProp.set(ref, path);
      bound = true;
      continue;
    }
    if (!used.has(id)) continue;
    const existing = byProp.get(id);
    if (existing && existing !== path) {
      failWorldImport(
        entryPath,
        span,
        'one model source per catalog prop',
        `${id}: ${existing}, ${path}`,
      );
    }
    byProp.set(id, path);
    bound = true;
  }
  return bound;
};

const readModelImport = (
  entryPath: string,
  imp: AssetImport,
  readSource: (path: string) => string | undefined,
) => {
  const path = resolveImportPath(entryPath, imp.path);
  if (!path || entryBucketViolation(path, 'model')) {
    return failWorldImport(entryPath, imp.span, 'model source under assets/models/', imp.path);
  }
  const source = readSource(path);
  if (source === undefined) {
    return failWorldImport(entryPath, imp.span, 'workspace model source', imp.path);
  }
  return { path, source };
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
  dressing: ReadonlySet<string> = new Set(),
  lifeModels: ReadonlySet<string> = new Set(),
): WorldModelImports => {
  const byProp = new Map<string, string>();
  const byArchetype = new Map<string, string>();
  const paths = new Set<string>();
  const queryOnly: AssetImport[] = [];
  const queries = unit.scatters.some((rule) => rule.query);

  const used = new Set([
    ...dressing,
    ...unit.pois.map((p) => p.asset),
    ...unit.scatters.map((s) => s.asset),
  ]);
  for (const imp of unit.entryImports) {
    if (imp.kind !== 'model') continue;
    const { path, source } = readModelImport(entryPath, imp, readSource);
    const meta = inspect(source, path);
    paths.add(path);
    const bound = bindModelSource(
      meta,
      path,
      entryPath,
      imp,
      used,
      byProp,
      byArchetype,
      lifeModels,
    );
    if (queries) {
      [meta.id, ...(meta.variantIds ?? [])].forEach((id) => byProp.set(imp.alias + '.' + id, path));
    }
    if (bound) continue;
    if (queries) queryOnly.push(imp);
    else {
      return failWorldImport(
        entryPath,
        imp.span,
        'model providing a life archetype or a referenced prop',
        imp.path,
        [...lifeModels],
      );
    }
  }
  for (const { asset, span } of [...unit.pois, ...unit.scatters]) {
    if (asset.includes('.') && !byProp.has(asset))
      failWorldImport(entryPath, span, 'imported model variant', asset);
  }
  return { byProp, byArchetype, paths: [...paths], queryOnly };
};

/** Fails closed when settlements need models no world `model` import provides, naming each. */
export const assertWorldResidentModels = (
  unit: WorldSourceUnit,
  world: WorldProduct,
  entryPath: string,
  models: WorldModelImports,
  kitStamps: ReadonlySet<string>,
): void => {
  validateEntryImports(unit.entryImports, unit, entryPath, consumedStamps(world, kitStamps));
  const life = world.worldState.life;
  if (!life) return;
  const owner = (id: string) => {
    const settlement =
      life.flocks.find((f) => f.model === id)?.settlement ??
      life.residents.find((r) => r.model === id)?.settlement ??
      life.animals.find((a) => a.species === id)?.settlement ??
      life.vehicles?.find((v) => v.model === id)?.settlement;
    return (
      unit.settlements.find((s) => s.name === settlement)?.span ??
      unit.boulevards.find((b) => streetwallSettlementName(b.name) === settlement)?.streetwall
        ?.span ??
      unit.look.span
    );
  };
  const bindings = worldModelBindings(life, (id) =>
    failWorldImport(
      entryPath,
      owner(id),
      'one compatible role per model',
      'Conflicting life model ' + id,
    ),
  );
  const missing = bindings.filter(({ id }) => !models.byArchetype.has(id)).map(({ id }) => id);
  if (missing.length === 0) return;
  failWorldImport(
    entryPath,
    owner(missing[0]!),
    `model imports providing life models for world "${unit.id}"`,
    `missing ${missing.join(', ')}`,
  );
};

const scatterPool = (imports: WorldModelImports, profiles?: ReadonlyMap<string, AssetProfile>) => {
  const refs = new Map<string, string>();
  const pool: AssetCandidate[] = [];
  for (const [ref, profile] of profiles ?? []) {
    if (!imports.byProp.has(ref) || profile.mount !== 'ground') continue;
    if (refs.has(profile.id) && refs.get(profile.id)! < ref) continue;
    if (!refs.has(profile.id)) pool.push({ profile, weight: 1 });
    refs.set(profile.id, ref);
  }
  return { pool, refs };
};

export const resolveScatterQueries = (
  unit: WorldSourceUnit,
  file: string,
  imports: WorldModelImports,
  profiles?: ReadonlyMap<string, AssetProfile>,
): WorldSourceUnit => {
  if (!unit.scatters.some((rule) => rule.query)) return unit;
  const { pool, refs } = scatterPool(imports, profiles);
  const used = new Set<string>();
  const scatters = unit.scatters.map((rule) => {
    if (!rule.query) return rule;
    const pick = pickAsset(rule.query, pool, unit.terrain.seed + rule.seedOffset, rule.name, true);
    if (!pick.ok)
      return failWorldImport(
        file,
        rule.span,
        'matching imported model',
        pick.diagnostic.message,
        pick.diagnostic.suggestions,
      );
    const matches = tagMatcher(rule.query);
    for (const { profile } of pool) {
      if (matches(profile.tags)) used.add(refs.get(profile.id)!.split('.')[0]!);
    }
    return { ...rule, asset: refs.get(pick.asset.id)! };
  });
  for (const imp of imports.queryOnly) {
    if (!used.has(imp.alias))
      failWorldImport(file, imp.span, 'model matching a scatter query', imp.path);
  }
  return { ...unit, scatters };
};

const consumedStamps = (world: WorldProduct, kitStamps: ReadonlySet<string>) => {
  const pieces = [
    ...world.bridges.flatMap((b) => b.kit ?? []),
    ...world.settlements.flatMap((s) => s.village?.fortification?.kit ?? []),
  ];
  const stamps = new Set(pieces.map((piece) => piece.structure.split('.')[0]!));
  const { pois, scatters } = world.source;
  const available = importedTreeSpecies(world.growth, world.trees ?? {});
  for (const id of kitStamps) stamps.add(id);
  for (const scatter of scatters) {
    const tree = resolveTreeUse(world.growth, { kind: 'scatter', ...scatter }, available);
    if (tree && 'species' in tree) for (const id of tree.species) stamps.add(id);
  }
  for (const { asset } of [...pois, ...scatters]) {
    const natural = resolveNaturalPropAsset(world.growth, asset);
    if (natural) stamps.add(natural.family);
  }
  return stamps;
};

/** A fort or bridge kit alias must import the `stamp prop` kit structure of that same id. */
export const assertKitImport = (
  catalog: import('../structure/tiles/catalog').StructureCatalog,
  entryPath: string,
  imp: AssetImport,
  structure: StructureSourceUnit,
  aliases: ReadonlySet<string>,
): void => {
  if (!aliases.has(imp.alias)) return;
  if (
    catalog.building(structure.traits.tags).policy?.stamp === 'prop' &&
    structure.id === imp.alias
  )
    return;
  failWorldImport(
    entryPath,
    imp.span,
    'stamp prop kit structure whose id matches its import alias',
    `${imp.alias} -> ${structure.id} (tags ${structure.traits.tags.join(',')})`,
  );
};
