import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import type { NativeSourceMetadata } from '../../project/directory/source';
import { resolveNaturalPropAsset } from '../world/naturalCatalog';
import { streetwallSettlementName } from '../world/streetwallStage';
import { importedTreeSpecies, resolveTreeUse } from '../world/treeImports';
import type { NaturalPropFamily, WorldNaturalCatalog } from '../world/naturalCatalog';
import type { CompiledModel } from '../../model/compiled';
import { entryBucketViolation } from '../../project/directory/canonicalLayout';
import { joinPackagePath } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { withStandardAssets } from '../../project/directory/slice';
import { SourceFailureError } from '../../project/source/failure';
import { createRecordScope, floraKey, type RecordScope } from '../../project/stdlib/records';
import {
  isStdAssetPath,
  resolveImportPath,
  virtualLibrarySpecifierFromPath,
} from '../../project/stdlib/resolve';
import { parseStructureSource } from '../../project/structure';
import type { CardinalFacing, StructureSourceUnit } from '../../project/structure/contract';
import {
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarInt,
} from '../../project/structure/expr';
import { parseWorldSource, worldSourceImports, type WorldSourceUnit } from '../../project/world';
import { growthPath } from '../../project/world/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import { validateEntryImports } from '../../project/world/validate';
import type { AshfoxSettingsOverride } from '../../settings';
import type { AssetProfile } from '../assets/contract';
import { pickAsset, tagMatcher, type AssetCandidate } from '../assets/tagQuery';
import {
  resolveWorldCameraViews,
  resolveWorldPreviews,
  type WorldPreviewRequest,
} from '../camera/views';
import { createPresetLookResolver, resolveLook } from '../look/resolve';
import { type EmissiveAliases, type EvaluatedStructureResult } from '../structure/contract';
import { evaluateStructure, evaluateStructureDesigns } from '../structure/compile';
import { collectEmissiveAliases } from '../structure/mesh/lighting';
import {
  describeBlockState,
  resolveStructureCatalog,
  type StructureCatalog,
} from '../structure/tiles';
import { leafBindings } from '../surface/surfaceLookup';
import {
  compileWorld,
  type WorldProduct,
  type WorldStructureCatalog,
  type WorldStructureDoorThreshold,
  type WorldStructureRef,
  type WorldTreeCatalog,
} from '../world';
import { resolveWorldAmbience } from '../world/ambienceDesign';
import { resolveWorldAmbient } from '../world/ambientDesign';
import { resolveCivilProfiles } from '../world/civilProfiles';
import type { WorldCompileInputs } from '../world/compileCatalogs';
import { kitReferences } from '../world/dressing/kits';
import { plantSelector } from '../world/flora/product';
import type { Growth } from '../world/growth';
import { resolveStampKits, stampAliases } from '../world/stampKits';
import type { TreeSpeciesId } from '../world/treeCatalog';
import {
  compileWorldPropVariant,
  compileWorldTreeVariant,
  type WorldTreeVariant,
} from '../world/treeVariant';
import { resolveWorldWaterModule } from '../world/waterLook';
import {
  collectStructureGraph,
  compileModels,
  resolveStructureImportPath,
  resolveWorldFloraSprites,
  type ModelCompileFailure,
  type ModelCompileProduct,
  type StructureGraphOptions,
} from './models';
import {
  collectHookModuleClosure,
  collectImportDependencyPaths,
  createCameraLookup,
  inspectCachedSource,
  readTopKind,
  readUnit,
  resolveCachedImport,
  type DirectoryEntry,
  type DirectoryResources,
  type DirectoryWorkspaceCache,
  type EntryProductBase,
  type FilesByPath,
} from './workspace';

type AssetImport = WorldSourceUnit['entryImports'][number];
type WorldModels = Pick<WorldCompileInputs, 'models' | 'implicitModels' | 'profiles'>;
type PropModule = DirectoryEntry & { readonly relativePath: string };

interface DirectoryWorldPlan {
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

const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

const modelAssetIds = (meta: NativeSourceMetadata): readonly string[] =>
  meta.variantIds ? [meta.id, ...meta.variantIds] : [meta.id];

// --- World structure refs ---

const worldStructureRef = (
  catalog: StructureCatalog,
  path: string,
  { unit, grid }: EvaluatedStructureResult,
  emissiveAliases: EmissiveAliases,
  design?: string,
): WorldStructureRef => {
  const [w, , d] = unit.size!;
  const [hw, hd] = [w / 2, d / 2];
  const subterraneanVolumes: {
    readonly id: string;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[] = [];
  const subterraneanSockets: {
    readonly id: string;
    readonly position: readonly [number, number, number];
    readonly normal: readonly [number, number, number];
  }[] = [];
  for (const op of unit.ops) {
    if (op.op === 'floor') {
      const fy = evaluateScalarInt(op.y, unit.params, path);
      const fh = evaluateScalarInt(op.height, unit.params, path);
      if (fy >= 0) continue;
      const maxY = Math.min(0, fy + fh);
      const rooms = op.ops.filter((c): c is Extract<typeof c, { op: 'room' }> => c.op === 'room');
      if (rooms.length === 0) {
        subterraneanVolumes.push({ id: op.name, min: [-hw, fy, -hd], max: [hw, maxY, hd] });
        continue;
      }
      for (const child of rooms) {
        const [rx, rz] = evaluateExprVec2(child.from, unit.params, path);
        const [rw, rd] = evaluateExprVec2(child.size, unit.params, path);
        subterraneanVolumes.push({
          id: child.name,
          min: [rx - hw, fy, rz - hd],
          max: [rx + rw - hw, maxY, rz + rd - hd],
        });
      }
    } else if (op.op === 'anchor' && op.schema === 'std.entry' && op.at) {
      const [ax, ay, az] = evaluateExprVec3(op.at, unit.params, path);
      if (ay < 0) {
        subterraneanSockets.push({
          id: op.name,
          position: [ax - hw + 0.5, ay, az - hd + 0.5],
          normal: FACING_DIR[op.facing ?? op.wall ?? 'south'],
        });
      }
    }
  }
  const doorThresholds: WorldStructureDoorThreshold[] = [];
  const baseY = grid.originY && grid.originY < 0 ? -grid.originY : 0;
  for (const op of grid.openings) {
    if (op.kind !== 'door' || op.from[1] > baseY + 2) continue;
    const [ox, , oz] = FACING_DIR[op.wall];
    doorThresholds.push({
      localBlock: [
        Math.floor((op.from[0] + op.to[0]) * 0.5) + ox,
        op.from[1] - 1,
        Math.floor((op.from[2] + op.to[2]) * 0.5) + oz,
      ],
      wall: op.wall,
    });
  }
  const interiors = grid.interiors ?? [];
  return {
    id: design === undefined ? unit.id : `${unit.id}.${design}`,
    size: unit.size!,
    building: {
      ...catalog.building(unit.traits.tags),
      activities: [
        ...unit.traits.activities,
        ...interiors.flatMap((room) =>
          room.playable_meta.hooks.flatMap((hook) =>
            'station_kind' in hook ? [hook.station_kind] : [],
          ),
        ),
      ],
    },
    ...(subterraneanVolumes.length > 0 ? { subterraneanVolumes } : {}),
    ...(subterraneanSockets.length > 0 ? { subterraneanSockets } : {}),
    grid,
    emissiveAliases,
    blockDescriptors: grid.states.map(describeBlockState),
    ...(doorThresholds.length > 0 ? { doorThresholds } : {}),
    customPlacements: grid.customPlacements,
    interiorProps: interiors.flatMap((room) =>
      room.custom_mounts.map((m) => ({
        roomId: room.room_id,
        propId: m.id,
        assetAlias: m.asset_alias,
        at16: m.at_16,
        facing: m.facing,
      })),
    ),
  };
};

// --- World asset classification and scatter queries ---

const classifyEntryImport = (
  imp: AssetImport,
  file: string,
  read: (path: string) => string | undefined,
  scope: RecordScope,
  candidates: Set<string>,
  cache?: DirectoryWorkspaceCache,
): AssetImport => {
  if (imp.kind === 'structure') {
    const path = resolveImportPath(file, imp.path);
    if (path && !entryBucketViolation(path, 'structure')) candidates.add(imp.alias);
    return imp;
  }
  if (imp.kind !== 'asset') return imp;
  let path = resolveImportPath(file, imp.path)!;
  const mod = scope.module(path);
  if (mod?.kind === 'module') {
    const ref = scope.records.get('asset_ref', { id: imp.alias, file, target: path });
    const target = mod.aliases.get(ref.value.source);
    if (!target || !isStdAssetPath(target)) {
      return failWorldImport(
        path,
        mod.spans.get(ref.id)!,
        'standard asset source',
        ref.value.source,
      );
    }
    path = target;
  }
  const source = read(path);
  if (source === undefined) return failWorldImport(file, imp.span, 'standard asset', imp.path);
  const { kind } = inspectCachedSource(source, path, cache);
  if (kind !== 'model' && kind !== 'structure') {
    return failWorldImport(file, imp.span, 'model or structure', imp.path);
  }
  if (kind === 'structure') candidates.add(imp.alias);
  return { ...imp, kind, path: virtualLibrarySpecifierFromPath(path)! };
};

const classifyWorldAssets = (
  unit: WorldSourceUnit,
  file: string,
  read: (path: string) => string | undefined,
  scope: RecordScope,
  growth: Growth,
  cache?: DirectoryWorkspaceCache,
): WorldSourceUnit => {
  const resolvedUnit: WorldSourceUnit = !unit.floraQueries
    ? unit
    : {
        ...unit,
        floraQueries: unit.floraQueries.map((rule) => {
          if (rule.query) return rule;
          const row = scope.records.get('flora', { file, id: rule.asset });
          return { ...rule, asset: floraKey(row.file, row.id) };
        }),
      };
  const selected = new Map<string, AssetImport>();
  for (const { kind, span, query } of resolvedUnit.growthQueries ?? []) {
    const matches = tagMatcher(query);
    const hits = Object.entries(kind === 'trees' ? growth.species : growth.families).filter(
      ([, profile]) => matches(profile.tags),
    );
    if (!hits.length) {
      failWorldImport(file, span, 'matching ' + kind + ' record', JSON.stringify(query));
    }
    for (const [alias] of hits) {
      selected.set(alias, { kind: 'structure', alias, span, path: growthPath(kind, alias) });
    }
  }
  const used = new Set([...selected.keys(), ...resolvedUnit.entryImports.map((i) => i.alias)]);
  const civilModules = new Set(
    [
      ...resolvedUnit.caves.map((c) => c.profile),
      ...resolvedUnit.bridges.map((b) => b.style),
      ...resolvedUnit.settlements.map((s) => s.themeRef),
    ].map((ref) => ref?.split('.')[0]),
  );
  const selectors = resolvedUnit.floraQueries?.map(plantSelector) ?? [];
  const candidates = new Set<string>();
  const entryImports: AssetImport[] = [];
  for (const imp of resolvedUnit.entryImports) {
    const path = resolveImportPath(file, imp.path);
    const mod = path ? scope.module(path) : undefined;
    const isQueryMod =
      mod?.kind === 'module' &&
      (civilModules.has(imp.alias) ||
        [...mod.typedDesigns].some(
          ([id, d]) =>
            (d.schema === 'biome' && Boolean(d.value.climate)) ||
            (d.schema === 'flora' && selectors.some((match) => match(path!, id, d.value.tags))) ||
            ((d.schema === 'tree_species' || d.schema === 'natural_family') && used.has(id)),
        ));
    if (isQueryMod) continue;
    if (imp.kind !== 'structure' && selected.has(imp.alias)) {
      failWorldImport(file, imp.span, 'unique growth alias', imp.alias);
    }
    selected.delete(imp.alias);
    entryImports.push(classifyEntryImport(imp, file, read, scope, candidates, cache));
  }
  for (const imp of selected.values()) {
    entryImports.push(classifyEntryImport(imp, file, read, scope, candidates, cache));
  }
  validateEntryImports(entryImports, resolvedUnit, file, candidates);
  return { ...resolvedUnit, entryImports };
};

const resolveScatterQueries = (
  unit: WorldSourceUnit,
  file: string,
  imports: WorldModelImports,
  profiles?: ReadonlyMap<string, AssetProfile>,
): WorldSourceUnit => {
  if (!unit.scatters.some((rule) => rule.query)) return unit;
  const refs = new Map<string, string>();
  const pool: AssetCandidate[] = [];
  for (const [ref, profile] of profiles ?? []) {
    if (!imports.byProp.has(ref) || profile.mount !== 'ground') continue;
    if (refs.has(profile.id) && refs.get(profile.id)! < ref) continue;
    if (!refs.has(profile.id)) pool.push({ profile, weight: 1 });
    refs.set(profile.id, ref);
  }
  const used = new Set<string>();
  const scatters = unit.scatters.map((rule) => {
    if (!rule.query) return rule;
    const pick = pickAsset(rule.query, pool, unit.terrain.seed + rule.seedOffset, rule.name, true);
    if (!pick.ok) {
      return failWorldImport(
        file,
        rule.span,
        'matching imported model',
        pick.diagnostic.message,
        pick.diagnostic.suggestions,
      );
    }
    const matches = tagMatcher(rule.query);
    for (const { profile } of pool) {
      if (matches(profile.tags)) used.add(refs.get(profile.id)!.split('.')[0]!);
    }
    return { ...rule, asset: refs.get(pick.asset.id)! };
  });
  for (const imp of imports.queryOnly) {
    if (!used.has(imp.alias)) {
      failWorldImport(file, imp.span, 'model matching a scatter query', imp.path);
    }
  }
  return { ...unit, scatters };
};

// --- World structures, stamps and planning ---

const readWorldStructure = (
  entryPath: string,
  imp: AssetImport,
  readSource: (path: string) => string | undefined,
  units: Map<string, StructureSourceUnit> | undefined,
) => {
  let path: string;
  try {
    path = resolveStructureImportPath(entryPath, imp.path);
  } catch {
    return failWorldImport(entryPath, imp.span, 'relative .ashfox structure path', imp.path);
  }
  const source = readSource(path);
  if (source === undefined) {
    return failWorldImport(entryPath, imp.span, 'workspace structure source', imp.path);
  }
  const structure = readUnit(units, parseStructureSource, source, path);
  if (structure.kind !== 'structure' || structure.size === null) {
    return failWorldImport(entryPath, imp.span, 'structure with a declared size', imp.path);
  }
  return { path, structure };
};

const validateSurfaceBindings = (
  { surfaces, blocks }: StructureCatalog,
  biomes: ReadonlySet<string>,
) => {
  for (const { value, id, file } of surfaces) {
    const invalid = value.hosts.find((name) => !biomes.has(name));
    if (invalid) {
      throw new SourceFailureError([
        {
          file,
          code: 'surface.unknown',
          message: id + '.hosts references unknown biome ' + invalid,
        },
      ]);
    }
  }
  const leafBlocks = leafBindings(surfaces);
  for (const [block, id] of leafBlocks) {
    if (!blocks.has(block)) {
      throw new SourceFailureError([
        {
          code: 'surface.leaf',
          file: surfaces.find((r) => r.id === id)!.file,
          message: id + '.leaf_blocks references unknown block ' + block,
        },
      ]);
    }
  }
  return leafBlocks;
};

export const resolveWorldStructures = (
  catalog: StructureCatalog & { growth: Growth; biomeIds: ReadonlySet<string> },
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  units?: Map<string, StructureSourceUnit>,
  packages: DirectoryWorkspace['packages'] = [],
  cache?: Pick<DirectoryWorkspaceCache, 'customModels' | 'assetUnits'> &
    Partial<Pick<DirectoryWorkspaceCache, 'topKinds'>>,
  civil: ReadonlySet<string> = new Set(),
): {
  readonly structures: WorldStructureCatalog;
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  readonly paths: readonly string[];
} => {
  const leafBlocks = validateSurfaceBindings(catalog, catalog.biomeIds);
  const paths = new Set<string>();
  const graphOptions: StructureGraphOptions = {
    cache: {
      structureUnits: units,
      topKinds: cache?.topKinds,
      assetUnits: cache?.assetUnits ?? new Map(),
      customModels: cache?.customModels ?? new Map(),
    },
    customModelPaths: paths,
    visitedPaths: paths,
    onMissing: (owner, imp) =>
      failWorldImport(owner, imp.pathSpan, 'structure dependency', imp.path),
  };
  const structures = new Map<string, WorldStructureRef>();
  const trees: Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>> = {};
  const naturalProps: Partial<Record<NaturalPropFamily, readonly WorldTreeVariant[]>> = {};
  for (const imp of unit.entryImports.filter((e) => e.kind === 'structure')) {
    const { path, structure } = readWorldStructure(entryPath, imp, readSource, units);
    paths.add(path);
    const stampPolicy = catalog.building(structure.traits.tags).policy?.stamp;
    const isTree = stampPolicy === 'tree' || Object.hasOwn(catalog.growth.species, imp.alias);
    const isNatural = !isTree && Object.hasOwn(catalog.growth.families, imp.alias);
    if (isTree || isNatural) {
      const [entries, expectedStamp, label, targetMap, compile] = isTree
        ? ([
            catalog.growth.species,
            'tree',
            'catalog species',
            trees,
            compileWorldTreeVariant,
          ] as const)
        : ([
            catalog.growth.families,
            'prop',
            'natural family',
            naturalProps,
            compileWorldPropVariant,
          ] as const);
      if (
        !Object.hasOwn(entries, imp.alias) ||
        stampPolicy !== expectedStamp ||
        structure.id !== imp.alias
      ) {
        failWorldImport(
          entryPath,
          imp.span,
          `stamp ${expectedStamp} structure whose id and import alias name the same ${label}`,
          `${imp.alias} -> ${structure.id} (tags ${structure.traits.tags.join(',')})`,
        );
      }
      const { units: gUnits, profiles } = collectStructureGraph(path, readSource, packages, {
        ...graphOptions,
        rootUnit: structure,
      });
      const variants = evaluateStructureDesigns(
        { ...catalog, profiles },
        path,
        gUnits,
        resolveStructureImportPath,
      );
      const designs = [...variants.keys()];
      const expected = entries[imp.alias]!.variants;
      if (designs.length !== expected.length || designs.some((name, i) => name !== expected[i])) {
        failWorldImport(
          entryPath,
          imp.span,
          `${imp.alias} designs ${expected.join(', ')}`,
          designs.join(', '),
        );
      }
      targetMap[imp.alias as TreeSpeciesId] = Array.from(variants, ([design, { grid }]) =>
        compile(design, grid, leafBlocks),
      );
      continue;
    }
    if (civil.has(imp.alias) && (stampPolicy !== 'prop' || structure.id !== imp.alias)) {
      failWorldImport(
        entryPath,
        imp.span,
        'stamp prop kit structure whose id matches its import alias',
        `${imp.alias} -> ${structure.id} (tags ${structure.traits.tags.join(',')})`,
      );
    }
    const closure = collectStructureGraph(path, readSource, packages, {
      ...graphOptions,
      rootUnit: structure,
    });
    const emissiveAliases = collectEmissiveAliases(closure.customModels);
    const fullCatalog = { ...catalog, profiles: closure.profiles };
    const base = evaluateStructure(
      fullCatalog,
      path,
      closure.units,
      resolveStructureImportPath,
      evaluatedGridCache,
    );
    structures.set(imp.alias, worldStructureRef(fullCatalog, path, base, emissiveAliases));
    for (const [design, variant] of evaluateStructureDesigns(
      fullCatalog,
      path,
      closure.units,
      resolveStructureImportPath,
    )) {
      structures.set(
        `${imp.alias}.${design}`,
        worldStructureRef(fullCatalog, path, variant, emissiveAliases, design),
      );
    }
  }
  return { structures, trees, naturalProps, paths: [...paths] };
};

export const planDirectoryWorld = (
  filesByPath: FilesByPath,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  settings?: AshfoxSettingsOverride,
  cache?: DirectoryWorkspaceCache,
  cameraFor = createCameraLookup(),
  request?: WorldPreviewRequest,
): DirectoryWorldPlan => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const parsed = readUnit(cache?.worldUnits, parseWorldSource, file.source, entryPath);
  const readSource = (path: string): string | undefined => filesByPath.get(path)?.source;
  const { look, paths: lookPaths } = resolveLook(parsed.look, entryPath, readSource);
  const roots = worldSourceImports(parsed).flatMap(
    ({ path }) => resolveCachedImport(packages, entryPath, path, false) ?? [],
  );
  const paths = collectImportDependencyPaths(filesByPath, roots, packages, cache);
  paths.add(entryPath);
  const scope = createRecordScope(paths, readSource, failWorld, cache?.recordModules, {
    file: entryPath,
    imports: [...parsed.entryImports, ...(parsed.presetImports ?? [])],
  });
  const { ambient } = resolveWorldAmbient(entryPath, readSource, scope);
  const unit = classifyWorldAssets(parsed, entryPath, readSource, scope, ambient.growth, cache);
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
  const catalog = {
    ...resolveStructureCatalog(scope.records),
    growth: ambient.growth,
    biomeIds: new Set(scope.records.all('biome').map((b) => b.id)),
  };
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
  for (const path of resolved.paths) paths.add(path);
  const civilProfiles = resolveCivilProfiles(scope.records);
  const { dressing, lifeModels } = civilProfiles.themes.imports(unit, entryPath);
  const { fixtures: dressingAssets, stamps } = kitReferences(ambient.kits, dressing);
  const modelImports = resolveWorldModelImports(
    unit,
    entryPath,
    readSource,
    cache,
    dressingAssets,
    lifeModels,
  );
  const flora = resolveWorldFloraSprites(filesByPath, cache);
  for (const path of flora.paths) paths.add(path);
  const inputs = {
    civilProfiles,
    stampKits,
    surfaces: catalog.surfaces,
    ...viewContext,
    ambient,
    water,
    ambience,
    structures: resolved.structures,
    trees: resolved.trees,
    naturalProps: resolved.naturalProps,
    floraSprites: flora.floraSprites,
    ...(settings ? { settings } : {}),
  };
  return {
    unit,
    build: (models) => {
      const resolvedUnit = resolveScatterQueries(unit, entryPath, modelImports, models?.profiles);
      const world = compileWorld(resolvedUnit, { ...inputs, ...models });
      assertWorldResidentModels(unit, world, entryPath, modelImports, stamps);
      return world;
    },
    fixtures: ambient.fixtures,
    dressingAssets,
    ambience: inputs.ambience,
    previews,
    paths,
    cameraViews: resolveWorldCameraViews(unit, inputs),
    propModelSources: modelImports.byProp,
  };
};

// --- World prop model compilation and binding ---

const indexPropSources = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  entries: readonly DirectoryEntry[] = [],
  cache?: DirectoryWorkspaceCache,
) => {
  const providers = new Map<string, Set<string>>();
  const modules = new Map<string, PropModule>();
  const indexOne = (path: string): string | undefined => {
    const file = filesByPath.get(path);
    if (!file || readTopKind(path, file.source, cache?.topKinds) !== 'model') return undefined;
    const meta = inspectCachedSource(file.source, path, cache);
    for (const asset of modelAssetIds(meta)) {
      const paths = providers.get(asset) ?? new Set<string>();
      paths.add(path);
      providers.set(asset, paths);
    }
    return meta.id;
  };
  for (const { path } of entries) indexOne(path);
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const path = joinPackagePath(pkg.root, mod.path);
      const entryName = indexOne(path);
      if (entryName) {
        modules.set(path, {
          entry: { packageName: pkg.name, entryName },
          path,
          relativePath: mod.path,
        });
      }
    }
  }
  return { providers, modules };
};

const bindWorldPropModels = (
  target: DirectoryWorldPlan,
  sourcePath: string,
  providers: ReadonlyMap<string, ReadonlySet<string>>,
  load: (path: string) => readonly ModelCompileProduct[],
): WorldModels => {
  const required = new Set(target.propModelSources.keys());
  for (const { asset } of [...target.unit.pois, ...target.unit.scatters]) {
    if (Object.hasOwn(target.fixtures, asset)) required.add(asset);
  }
  const models = new Map<string, CompiledModel>();
  const profiles = new Map<string, ModelCompileProduct['assetProfile']>();
  const implicitModels = new Map<string, () => CompiledModel | undefined>();
  const bind = (asset: string): CompiledModel | undefined => {
    const explicit = target.propModelSources.get(asset);
    const paths = providers.get(asset);
    if (!explicit && paths && paths.size > 1) {
      failWorldImport(
        sourcePath,
        target.unit.look.span,
        `one implicit model provider or an explicit model import for "${asset}"`,
        `ambiguous providers: ${[...paths].sort().join(', ')}`,
      );
    }
    const path = explicit ?? paths?.values().next().value;
    if (!path) return undefined;
    const variants = new Set(target.fixtures[asset]?.paints);
    let first: CompiledModel | undefined;
    for (const { entry, model, assetProfile } of load(path)) {
      if (asset.endsWith('.' + entry.entryName)) {
        profiles.set(asset, assetProfile);
        models.set(asset, model);
        return model;
      }
      if (entry.entryName !== asset && !variants.has(entry.entryName)) continue;
      models.set(entry.entryName, model);
      first ??= model;
    }
    return first;
  };
  for (const asset of required) bind(asset);
  for (const asset of target.dressingAssets) {
    if (!required.has(asset) && providers.has(asset)) implicitModels.set(asset, () => bind(asset));
  }
  return { models, implicitModels, profiles };
};

const createPropLoader = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  modules: ReadonlyMap<string, PropModule>,
  products: readonly ModelCompileProduct[],
  resources: DirectoryResources,
) => {
  const compiled = new Map<string, ModelCompileProduct[]>();
  for (const product of products) {
    const list = compiled.get(product.sourcePath) ?? [];
    list.push(product);
    compiled.set(product.sourcePath, list);
  }
  const selectedConfig: DirectoryWorkspace = {
    ...config,
    packages: withStandardAssets(config.packages, filesByPath.keys()),
  };
  return (path: string): readonly ModelCompileProduct[] => {
    const hit = compiled.get(path);
    if (hit) return hit;
    let mod = modules.get(path);
    if (!mod && isStdAssetPath(path)) {
      const pkg = selectedConfig.packages.find((p) => p.name === 'std')!;
      mod = {
        entry: {
          packageName: pkg.name,
          entryName: inspectCachedSource(filesByPath.get(path)!.source, path, resources.cache).id,
        },
        path,
        relativePath: path.slice(pkg.root.length + 1),
      };
    }
    if (!mod) return [];
    const privateProducts: ModelCompileProduct[] = [];
    const closure = collectHookModuleClosure([path], filesByPath, selectedConfig.packages);
    const sources = new Map([...closure].map((file) => [file, filesByPath.get(file)!]));
    const promoted: DirectoryWorkspace = {
      ...selectedConfig,
      packages: selectedConfig.packages.map((pkg) =>
        pkg.name === mod!.entry.packageName
          ? {
              ...pkg,
              manifest: {
                ...pkg.manifest,
                entries: [{ name: mod!.entry.entryName, path: mod!.relativePath }],
                modules: pkg.manifest.modules.filter((m) => m.path !== mod!.relativePath),
              },
            }
          : pkg,
      ),
    };
    const failure = compileModels(
      promoted,
      [...sources.values()],
      sources,
      {
        products: privateProducts,
        nonModelPaths: new Set(closure),
        structureCustomPaths: new Set(),
        modelEntries: [mod],
      },
      resources,
    );
    if (failure) throw new SourceFailureError(failure.diagnostics);
    compiled.set(path, privateProducts);
    return privateProducts;
  };
};

export const compileDirectoryModelsWithWorlds = <TProduct extends EntryProductBase>(
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
  output: {
    readonly products: (TProduct | ModelCompileProduct | PendingWorld)[];
    readonly nonModelPaths: Set<string>;
    readonly structureCustomPaths: Set<string>;
    readonly modelEntries: DirectoryEntry[];
  },
  resources: DirectoryResources,
): ModelCompileFailure | null => {
  const worlds = output.products.flatMap((product, index) =>
    'kind' in product && product.kind === 'world'
      ? [{ product: product as PendingWorld, index }]
      : [],
  );
  if (worlds.length === 0) return compileModels(config, files, filesByPath, output, resources);
  const { providers, modules } = indexPropSources(
    config,
    filesByPath,
    output.modelEntries,
    resources.cache,
  );
  const privatePaths = collectHookModuleClosure([...modules.keys()], filesByPath, config.packages);
  const failure = compileModels(
    config,
    files,
    filesByPath,
    { ...output, nonModelPaths: new Set([...output.nonModelPaths, ...privatePaths]) },
    resources,
  );
  if (failure) return failure;
  const modelProducts = output.products.filter(
    (p): p is ModelCompileProduct => 'kind' in p && p.kind === 'model',
  );
  const load = createPropLoader(config, filesByPath, modules, modelProducts, resources);
  for (const { product, index } of worlds) {
    output.products[index] = {
      ...product,
      bindings: bindWorldPropModels(product.plan, product.sourcePath, providers, load),
    };
  }
  return null;
};

export const attachSingleWorldPropModels = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  sourcePath: string,
  target: DirectoryWorldPlan,
  resources: DirectoryResources,
): WorldProduct => {
  const { providers, modules } = indexPropSources(config, filesByPath, [], resources.cache);
  const load = createPropLoader(config, filesByPath, modules, [], resources);
  return target.build(bindWorldPropModels(target, sourcePath, providers, load));
};

interface WorldModelImports {
  readonly byProp: ReadonlyMap<string, string>;
  readonly byArchetype: ReadonlyMap<string, string>;
  readonly queryOnly: readonly AssetImport[];
}

const resolveWorldModelImports = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  cache?: DirectoryWorkspaceCache,
  dressing: ReadonlySet<string> = new Set(),
  lifeModels: ReadonlySet<string> = new Set(),
): WorldModelImports => {
  const byProp = new Map<string, string>();
  const byArchetype = new Map<string, string>();
  const queryOnly: AssetImport[] = [];
  const queries = unit.scatters.some((rule) => rule.query);
  const used = new Set([
    ...dressing,
    ...unit.pois.map((p) => p.asset),
    ...unit.scatters.map((s) => s.asset),
  ]);
  for (const imp of unit.entryImports.filter((i) => i.kind === 'model')) {
    const path = resolveImportPath(entryPath, imp.path);
    if (!path || entryBucketViolation(path, 'model')) {
      return failWorldImport(entryPath, imp.span, 'model source under assets/models/', imp.path);
    }
    const source = readSource(path);
    if (source === undefined) {
      return failWorldImport(entryPath, imp.span, 'workspace model source', imp.path);
    }
    const meta = inspectCachedSource(source, path, cache);
    const ids = meta.kind === 'model' ? modelAssetIds(meta) : [];
    const bound = bindModelIds(ids, imp, path, entryPath, used, lifeModels, byProp, byArchetype);
    if (queries) ids.forEach((id) => byProp.set(imp.alias + '.' + id, path));
    if (bound) continue;
    if (queries) queryOnly.push(imp);
    else {
      failWorldImport(
        entryPath,
        imp.span,
        'model providing a life archetype or a referenced prop',
        imp.path,
        [...lifeModels],
      );
    }
  }
  for (const { asset, span } of [...unit.pois, ...unit.scatters]) {
    if (asset.includes('.') && !byProp.has(asset)) {
      failWorldImport(entryPath, span, 'imported model variant', asset);
    }
  }
  return { byProp, byArchetype, queryOnly };
};

const bindModelIds = (
  ids: readonly string[],
  imp: AssetImport,
  path: string,
  entryPath: string,
  used: ReadonlySet<string>,
  lifeModels: ReadonlySet<string>,
  byProp: Map<string, string>,
  byArchetype: Map<string, string>,
): boolean => {
  let bound = false;
  for (const id of ids) {
    const ref = imp.alias + '.' + id;
    if (lifeModels.has(id) || lifeModels.has(ref)) {
      if (byArchetype.has(id)) {
        failWorldImport(entryPath, imp.span, 'one model import per archetype', id);
      }
      byArchetype.set(id, path);
      bound = true;
    }
    if (used.has(ref)) {
      byProp.set(ref, path);
      bound = true;
    } else if (used.has(id)) {
      const existing = byProp.get(id);
      if (existing && existing !== path) {
        failWorldImport(
          entryPath,
          imp.span,
          'one model source per catalog prop',
          `${id}: ${existing}, ${path}`,
        );
      }
      byProp.set(id, path);
      bound = true;
    }
  }
  return bound;
};

const assertWorldResidentModels = (
  unit: WorldSourceUnit,
  world: WorldProduct,
  entryPath: string,
  models: WorldModelImports,
  kitStamps: ReadonlySet<string>,
): void => {
  const pieces = [
    ...world.bridges.flatMap((b) => b.kit ?? []),
    ...world.settlements.flatMap((s) => s.village?.fortification?.kit ?? []),
  ];
  const stamps = new Set([...kitStamps, ...pieces.map((p) => p.structure.split('.')[0]!)]);
  const { pois, scatters } = world.source;
  const available = importedTreeSpecies(world.growth, world.trees ?? {});
  for (const scatter of scatters) {
    const tree = resolveTreeUse(world.growth, { kind: 'scatter', ...scatter }, available);
    if (tree && 'species' in tree) for (const id of tree.species) stamps.add(id);
  }
  for (const { asset } of [...pois, ...scatters]) {
    const natural = resolveNaturalPropAsset(world.growth, asset);
    if (natural) stamps.add(natural.family);
  }
  validateEntryImports(unit.entryImports, unit, entryPath, stamps);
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
  if (missing.length > 0) {
    failWorldImport(
      entryPath,
      owner(missing[0]!),
      `model imports providing life models for world "${unit.id}"`,
      `missing ${missing.join(', ')}`,
    );
  }
};
