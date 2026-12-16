import { resolveCivilProfiles } from '../world/civilProfiles';
import { resolveStampKits, stampAliases } from '../world/stampKits';
import { kitReferences } from '../world/dressing/kits';

import { leafBindings } from '../surface/surfaceLookup';
import { resolveWorldPreviews, type WorldPreviewRequest } from '../camera/observation';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { resolveStructureCatalog, type StructureCatalog } from '../structure/tiles/catalog';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { createRecordScope, type RecordRegistry } from '../../project/stdlib/records';
import { createCameraLookup } from './resources';
import { resolveWorldCameraViews } from '../camera/views';
import type { WorldCompileInputs } from '../world/compileCatalogs';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { readUnit, type DirectoryWorkspaceCache } from './cache';
import { collectImportDependencyPaths, inspectCachedSource } from './layout';
import type { StructureSourceUnit } from '../../project/structure/contract';
import { parseWorldSource, worldSourceImports, type WorldSourceUnit } from '../../project/world';
import { resolveWorldAmbience } from '../world/ambienceDesign';
import { resolveWorldAmbient } from '../world/ambientDesign';
import { resolveLook, createPresetLookResolver } from '../look/resolve';
import { resolveWorldWaterModule } from '../world/waterLook';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import type { AshfoxSettingsOverride } from '../../settings';
import type { EvaluatedStructureResult, StructureGrid } from '../structure/contract';
import { evaluateStructureDesigns } from '../structure/designVariants';
import { evaluateStructure } from '../structure/eval';
import { SourceFailureError } from '../../project/source/failure';
import {
  compileWorld,
  type WorldProduct,
  type WorldStructureCatalog,
  type WorldStructureRef,
  type WorldTreeCatalog,
} from '../world';
import { type NaturalPropFamily, type WorldNaturalCatalog } from '../world/naturalCatalog';
import type { WorldTreeVariant } from '../world/treeVariant';
import type { Growth } from '../world/growth';
import type { TreeSpeciesId } from '../world/treeCatalog';
import { compileWorldPropVariant, compileWorldTreeVariant } from '../world/treeVariant';
import { resolveStructureImportPath } from './structureCustom';
import type { EntryProductBase } from './registry';
import {
  readWorldStructure,
  collectStructureDependencies,
  type StructureSources,
  type StructureDependencies,
  worldModelResolver,
} from './worldDependencies';
import { resolveWorldFloraSprites } from './worldFlora';
import {
  classifyWorldAssets,
  resolveScatterQueries,
  assertWorldResidentModels,
  assertKitImport,
  resolveWorldModelImports,
} from './worldResidents';
import { worldStructureRef } from './worldStructureRef';
const addWorldStructureRefs = (
  records: StructureCatalog,
  structures: Map<string, WorldStructureRef>,
  alias: string,
  path: string,
  { units, profiles, emissiveAliases }: StructureDependencies,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): void => {
  const catalog = { ...records, profiles };
  const base = evaluateStructure(
    catalog,
    path,
    units,
    resolveStructureImportPath,
    evaluatedGridCache,
  );
  structures.set(alias, worldStructureRef(catalog, path, base, emissiveAliases));
  for (const [design, variant] of evaluateStructureDesigns(
    catalog,
    path,
    units,
    resolveStructureImportPath,
  )) {
    structures.set(
      `${alias}.${design}`,
      worldStructureRef(catalog, path, variant, emissiveAliases, design),
    );
  }
};

type WorldModels = Pick<WorldCompileInputs, 'models' | 'implicitModels' | 'profiles'>;

export interface DirectoryWorldPlan {
  readonly dressingAssets: ReadonlySet<string>;
  readonly fixtures: WorldCompileInputs['ambient']['fixtures'];
  readonly ambience: WorldCompileInputs['ambience'];
  readonly previews?: AssetDeclarations;
  readonly unit: WorldSourceUnit;
  readonly build: (models?: WorldModels) => WorldProduct;
  readonly cameraViews: WorldProduct['cameraViews'];
  readonly paths: ReadonlySet<string>;
  readonly propModelSources: ReadonlyMap<string, string>;
}

type WorldStructureImport = WorldSourceUnit['entryImports'][number];

interface StampCatalog<Id extends string> {
  readonly stamp: 'tree' | 'prop';
  readonly name: string;
  readonly entries: Readonly<Record<Id, { readonly variants: readonly string[] }>>;
  readonly compile: (
    design: string,
    grid: StructureGrid,
    leafBlocks: ReadonlyMap<string, string>,
  ) => WorldTreeVariant;
}

const hasStampAlias = <Id extends string>(catalog: StampCatalog<Id>, alias: string): alias is Id =>
  Object.hasOwn(catalog.entries, alias);

/** Validate the imported identity and ordered designs before compiling any stamping variants. */
const readStamp = <Id extends string>(
  records: StructureCatalog,
  catalog: StampCatalog<Id>,
  entryPath: string,
  imp: WorldStructureImport,
  path: string,
  structure: StructureSourceUnit,
  sources: StructureSources,
  leafBlocks: ReadonlyMap<string, string>,
): readonly [Id, readonly WorldTreeVariant[]] => {
  const id = imp.alias;
  if (
    !hasStampAlias(catalog, id) ||
    records.building(structure.traits.tags).policy?.stamp !== catalog.stamp ||
    structure.id !== id
  ) {
    return failWorldImport(
      entryPath,
      imp.span,
      `stamp ${catalog.stamp} structure whose id and import alias name the same ${catalog.name}`,
      `${imp.alias} -> ${structure.id} (tags ${structure.traits.tags.join(',')})`,
    );
  }
  const { units, profiles } = collectStructureDependencies(path, structure, sources);
  const variants = evaluateStructureDesigns(
    { ...records, profiles },
    path,
    units,
    resolveStructureImportPath,
  );
  const designs = [...variants.keys()];
  const expected = catalog.entries[id]!.variants;
  if (designs.length !== expected.length || designs.some((name, i) => name !== expected[i])) {
    return failWorldImport(
      entryPath,
      imp.span,
      `${id} designs ${expected.join(', ')}`,
      designs.join(', '),
    );
  }
  return [
    id,
    Array.from(variants, ([design, { grid }]) => catalog.compile(design, grid, leafBlocks)),
  ];
};

const validateSurfaceBindings = (
  { surfaces, blocks }: StructureCatalog,
  biomes: ReadonlySet<string>,
) => {
  for (const { value, id, file } of surfaces) {
    const invalid = value.hosts.find((name) => !biomes.has(name));
    if (invalid)
      throw new SourceFailureError([
        {
          file,
          code: 'surface.unknown',
          message: id + '.hosts references unknown biome ' + invalid,
        },
      ]);
  }
  const leafBlocks = leafBindings(surfaces);
  for (const [block, id] of leafBlocks) {
    if (!blocks.has(block))
      throw new SourceFailureError([
        {
          code: 'surface.leaf',
          file: surfaces.find((r) => r.id === id)!.file,
          message: id + '.leaf_blocks references unknown block ' + block,
        },
      ]);
  }
  return leafBlocks;
};

export const resolveWorldStructureCatalog = (records: RecordRegistry, growth: Growth) => ({
  ...resolveStructureCatalog(records),
  growth,
  biomeIds: new Set(records.all('biome').map((b) => b.id)),
});

export const resolveWorldStructures = (
  catalog: StructureCatalog & { growth: Growth; biomeIds: ReadonlySet<string> },
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  units?: Map<string, StructureSourceUnit>,
  packages: DirectoryWorkspace['packages'] = [],
  cache?: Pick<DirectoryWorkspaceCache, 'customModels' | 'assetUnits'>,
  civil: ReadonlySet<string> = new Set(),
): {
  readonly structures: WorldStructureCatalog;
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  readonly paths: readonly string[];
} => {
  const treesById: StampCatalog<string> = {
    stamp: 'tree',
    name: 'catalog species',
    entries: catalog.growth.species,
    compile: compileWorldTreeVariant,
  };
  const naturals: StampCatalog<string> = {
    stamp: 'prop',
    name: 'natural family',
    entries: catalog.growth.families,
    compile: compileWorldPropVariant,
  };
  const leafBlocks = validateSurfaceBindings(catalog, catalog.biomeIds);
  const paths = new Set<string>();
  const sources = {
    paths,
    readSource,
    units,
    resolveModel: worldModelResolver(readSource, packages, paths, cache),
  };
  const structures = new Map<string, WorldStructureRef>();
  const trees: Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>> = {};
  const naturalProps: Partial<Record<NaturalPropFamily, readonly WorldTreeVariant[]>> = {};
  for (const imp of unit.entryImports.filter((entry) => entry.kind === 'structure')) {
    const { path, structure } = readWorldStructure(entryPath, imp, sources);
    paths.add(path);
    const args = [entryPath, imp, path, structure, sources, leafBlocks] as const;
    if (
      catalog.building(structure.traits.tags).policy?.stamp === 'tree' ||
      hasStampAlias(treesById, imp.alias)
    ) {
      const [id, variants] = readStamp(catalog, treesById, ...args);
      trees[id] = variants;
      continue;
    }
    if (hasStampAlias(naturals, imp.alias)) {
      const [id, variants] = readStamp(catalog, naturals, ...args);
      naturalProps[id] = variants;
      continue;
    }
    assertKitImport(catalog, entryPath, imp, structure, civil);
    const closure = collectStructureDependencies(path, structure, sources);
    addWorldStructureRefs(catalog, structures, imp.alias, path, closure, evaluatedGridCache);
  }
  return { structures, trees, naturalProps, paths: [...paths] };
};

const readWorldEntry = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  cache: DirectoryWorkspaceCache | undefined,
  cameraFor: ReturnType<typeof createCameraLookup>,
  request: WorldPreviewRequest | undefined,
) => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const parsed = readUnit(cache?.worldUnits, parseWorldSource, file.source, entryPath);
  const readSource = (path: string): string | undefined => filesByPath.get(path)?.source;
  // Resolve look imports before generic layout inspection so errors retain world context.
  const { look, paths: lookPaths } = resolveLook(parsed.look, entryPath, readSource);
  const roots = worldSourceImports(parsed).flatMap(
    ({ path }) => resolveWorkspaceImport(packages, entryPath, path, false) ?? [],
  );
  const paths = collectImportDependencyPaths(filesByPath, roots, packages, cache);
  paths.add(entryPath);
  const scope = createRecordScope(paths, readSource, failWorld, cache?.recordModules, {
    file: entryPath,
    imports: [...parsed.entryImports, ...(parsed.presetImports ?? [])],
  });
  const { ambient } = resolveWorldAmbient(entryPath, readSource, scope);
  const { growth } = ambient;
  const unit = classifyWorldAssets(parsed, entryPath, readSource, scope, growth);
  const viewContext = {
    look,
    file: entryPath,
    cameraResolver: cameraFor(filesByPath, scope.records),
    resolvePreset: createPresetLookResolver(entryPath, readSource),
  };
  const previews =
    request &&
    resolveWorldPreviews(
      validateAssetDeclarations('world', unit.outputs, unit.previews, entryPath),
      request,
      { unit, ...viewContext },
    );
  const catalog = resolveWorldStructureCatalog(scope.records, growth);
  const stampKits = resolveStampKits(scope.records);
  const resolved = resolveWorldStructures(
    catalog,
    unit,
    entryPath,
    readSource,
    new Map(),
    cache?.structureUnits,
    packages,
    cache,
    stampAliases(stampKits),
  );

  const { water } = resolveWorldWaterModule(entryPath, readSource, scope);
  const { ambience } = resolveWorldAmbience(entryPath, readSource, scope, unit.ambienceRules);
  for (const path of lookPaths) paths.add(path);
  const { surfaces } = catalog;
  for (const path of resolved.paths) paths.add(path);
  const inputs = {
    civilProfiles: resolveCivilProfiles(scope.records),
    stampKits,
    surfaces,
    ...viewContext,
    ambient,
    water,
    ambience,
  };
  return { unit, readSource, previews, resolved, paths, inputs };
};

export const planDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  settings?: AshfoxSettingsOverride,
  cache?: DirectoryWorkspaceCache,
  cameraFor = createCameraLookup(),
  request?: WorldPreviewRequest,
): DirectoryWorldPlan => {
  const entry = readWorldEntry(filesByPath, entryPath, packages, cache, cameraFor, request);
  const { unit, readSource, previews, resolved, paths } = entry;
  const { fixtures, kits } = entry.inputs.ambient;
  const { themes } = entry.inputs.civilProfiles;
  const { dressing, lifeModels } = themes.imports(unit, entryPath);
  const { fixtures: dressingAssets, stamps } = kitReferences(kits, dressing);
  const modelImports = resolveWorldModelImports(
    unit,
    entryPath,
    readSource,
    (source, path) => inspectCachedSource(source, path, cache),
    dressingAssets,
    lifeModels,
  );
  const flora = resolveWorldFloraSprites(filesByPath, cache);
  for (const path of flora.paths) paths.add(path);
  const inputs = {
    ...entry.inputs,
    structures: resolved.structures,
    trees: resolved.trees,
    naturalProps: resolved.naturalProps,
    floraSprites: flora.floraSprites,
    ...(settings ? { settings } : {}),
  };
  const build: DirectoryWorldPlan['build'] = (models) => {
    const resolvedUnit = resolveScatterQueries(unit, entryPath, modelImports, models?.profiles);
    const world = compileWorld(resolvedUnit, { ...inputs, ...models });
    assertWorldResidentModels(unit, world, entryPath, modelImports, stamps);
    return world;
  };
  return {
    unit,
    build,
    fixtures,
    dressingAssets,
    ambience: inputs.ambience,
    previews,
    paths,
    cameraViews: resolveWorldCameraViews(unit, inputs),
    propModelSources: modelImports.byProp,
  };
};

export type WorldDirectoryProduct = EntryProductBase & {
  readonly kind: 'world';
  readonly world: WorldProduct;
  readonly propModelSources: ReadonlyMap<string, string>;
};

export type PendingWorld = EntryProductBase & {
  readonly bindings?: WorldModels;
  readonly kind: 'world';
  readonly plan: DirectoryWorldPlan;
};
