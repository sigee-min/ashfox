import { WORLD_BIOME_IDS } from '../../project/world/contract';
import { leafBindings } from '../surface/surfaceLookup';
import { resolveWorldPreviews, type WorldPreviewRequest } from '../camera/observation';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { resolveStructureCatalog, type StructureCatalog } from '../structure/tiles/catalog';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { createRecordScope } from '../../project/stdlib/records';
import { createCameraLookup } from './resources';
import { resolveWorldCameraViews } from '../camera/views';
import type { WorldCompileInputs } from '../world/compileCatalogs';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { readUnit, type DirectoryWorkspaceCache } from './cache';
import { collectImportDependencyPaths, inspectCachedSource } from './layout';
import {
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarInt,
} from '../../project/structure/expr';
import type { CardinalFacing, StructureSourceUnit } from '../../project/structure/contract';
import { parseWorldSource, worldSourceImports, type WorldSourceUnit } from '../../project/world';
import { resolveWorldAmbience } from '../world/ambienceDesign';
import { resolveWorldAmbient } from '../world/ambientDesign';
import { resolveLook, createPresetLookResolver } from '../look/resolve';
import { resolveWorldWaterModule } from '../world/waterLook';
import { isWorldStampKitAlias } from '../../project/world/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import type { WorldPropAsset } from '../../project/world/propIds';
import type { AshfoxSettingsOverride } from '../../settings';
import type { EvaluatedStructureResult, StructureGrid } from '../structure/contract';
import { evaluateStructureDesigns } from '../structure/designVariants';
import { evaluateStructure } from '../structure/eval';
import { SourceFailureError } from '../../project/source/failure';
import { describeBlockState } from '../structure/tiles/blocks';
import {
  compileWorld,
  type WorldProduct,
  type WorldStructureCatalog,
  type WorldStructureDoorThreshold,
  type WorldStructureInteriorProp,
  type WorldStructureRef,
  type WorldTreeCatalog,
} from '../world';
import {
  NATURAL_PROP_META,
  type NaturalPropFamily,
  type WorldNaturalCatalog,
} from '../world/naturalCatalog';
import type { WorldTreeVariant } from '../world/treeVariant';
import { TREE_SPECIES_META, type TreeSpeciesId } from '../world/treeCatalog';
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
  assertWorldResidentModels,
  resolveWorldModelImports,
} from './worldResidents';
const FACING_DIR: Readonly<Record<CardinalFacing, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};
const appendFloorVolumes = (
  op: Extract<StructureSourceUnit['ops'][number], { op: 'floor' }>,
  params: StructureSourceUnit['params'],
  path: string,
  hw: number,
  hd: number,
  vols: {
    readonly id: string;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[],
): void => {
  const fy = evaluateScalarInt(op.y, params, path);
  const fh = evaluateScalarInt(op.height, params, path);
  if (fy >= 0) return;
  const rooms = op.ops.filter((c): c is Extract<typeof c, { op: 'room' }> => c.op === 'room');
  if (rooms.length === 0) {
    vols.push({
      id: op.name,
      min: [-hw, fy, -hd],
      max: [hw, Math.min(0, fy + fh), hd],
    });
    return;
  }
  for (const child of rooms) {
    const [rx, rz] = evaluateExprVec2(child.from, params, path);
    const [rw, rd] = evaluateExprVec2(child.size, params, path);
    vols.push({
      id: child.name,
      min: [rx - hw, fy, rz - hd],
      max: [rx + rw - hw, Math.min(0, fy + fh), rz + rd - hd],
    });
  }
};

const extractStructureSubterraneanMeta = (structure: StructureSourceUnit, path: string) => {
  const [w, _h, d] = structure.size!;
  const [hw, hd] = [w / 2, d / 2];
  const vols: {
    readonly id: string;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[] = [];
  const sockets: {
    readonly id: string;
    readonly position: readonly [number, number, number];
    readonly normal: readonly [number, number, number];
  }[] = [];
  for (const op of structure.ops) {
    if (op.op === 'floor') {
      appendFloorVolumes(op, structure.params, path, hw, hd, vols);
      continue;
    }
    if (op.op !== 'anchor' || op.schema !== 'std.entry' || !op.at) continue;
    const [ax, ay, az] = evaluateExprVec3(op.at, structure.params, path);
    if (ay < 0) {
      sockets.push({
        id: op.name,
        position: [ax - hw + 0.5, ay, az - hd + 0.5],
        normal: FACING_DIR[op.facing ?? op.wall ?? 'south'],
      });
    }
  }
  return {
    ...(vols.length > 0 ? { subterraneanVolumes: vols } : {}),
    ...(sockets.length > 0 ? { subterraneanSockets: sockets } : {}),
  };
};

const extractDoorThresholds = (grid: StructureGrid): readonly WorldStructureDoorThreshold[] => {
  const out: WorldStructureDoorThreshold[] = [];
  const baseY = grid.originY && grid.originY < 0 ? -grid.originY : 0;
  for (const op of grid.openings) {
    if (op.kind !== 'door' || op.from[1] > baseY + 2) continue;
    const midX = Math.floor((op.from[0] + op.to[0]) * 0.5);
    const midZ = Math.floor((op.from[2] + op.to[2]) * 0.5);
    const [ox, , oz] = FACING_DIR[op.wall];
    out.push({
      localBlock: [midX + ox, op.from[1] - 1, midZ + oz],
      wall: op.wall,
    });
  }
  return out;
};

const extractInteriorProps = (grid: StructureGrid): readonly WorldStructureInteriorProp[] => {
  const out: WorldStructureInteriorProp[] = [];
  for (const room of grid.interiors ?? []) {
    for (const m of room.custom_mounts) {
      out.push({
        roomId: room.room_id,
        propId: m.id,
        assetAlias: m.asset_alias,
        at16: m.at_16,
        facing: m.facing,
      });
    }
  }
  return out;
};

const worldStructureRef = (
  catalog: StructureCatalog,
  path: string,
  { unit, grid }: EvaluatedStructureResult,
  emissiveAliases: StructureDependencies['emissiveAliases'],
  design?: string,
): WorldStructureRef => {
  const doorThresholds = extractDoorThresholds(grid);
  return {
    id: design === undefined ? unit.id : `${unit.id}.${design}`,
    size: unit.size!,
    building: catalog.building(unit.traits.tags),
    ...extractStructureSubterraneanMeta(unit, path),
    grid,
    emissiveAliases,
    blockDescriptors: grid.states.map(describeBlockState),
    ...(doorThresholds.length > 0 ? { doorThresholds } : {}),
    customPlacements: grid.customPlacements,
    interiorProps: extractInteriorProps(grid),
  };
};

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

type WorldModels = Pick<WorldCompileInputs, 'models' | 'implicitModels'>;

export interface DirectoryWorldPlan {
  readonly ambience: WorldCompileInputs['ambience'];
  readonly previews?: AssetDeclarations;
  readonly unit: WorldSourceUnit;
  readonly build: (models?: WorldModels) => WorldProduct;
  readonly cameraViews: WorldProduct['cameraViews'];
  readonly paths: ReadonlySet<string>;
  readonly propModelSources: ReadonlyMap<WorldPropAsset, string>;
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

const TREES: StampCatalog<TreeSpeciesId> = {
  stamp: 'tree',
  name: 'catalog species',
  entries: TREE_SPECIES_META,
  compile: compileWorldTreeVariant,
};

const NATURALS: StampCatalog<NaturalPropFamily> = {
  stamp: 'prop',
  name: 'natural family',
  entries: NATURAL_PROP_META,
  compile: compileWorldPropVariant,
};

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
  const expected = catalog.entries[id].variants;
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

/** A fort or bridge kit alias must import the `stamp prop` kit structure of that same id. */
const assertKitImport = (
  catalog: StructureCatalog,
  entryPath: string,
  imp: WorldStructureImport,
  structure: StructureSourceUnit,
): void => {
  if (!isWorldStampKitAlias(imp.alias)) return;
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

const validateSurfaceBindings = ({ surfaces, blocks }: StructureCatalog) => {
  const biomes = new Set<string>(WORLD_BIOME_IDS);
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

/** Resolve world structure imports and bound tree and natural stamps. */
export const resolveWorldStructures = (
  catalog: StructureCatalog,
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  units?: Map<string, StructureSourceUnit>,
  packages: DirectoryWorkspace['packages'] = [],
  cache?: Pick<DirectoryWorkspaceCache, 'customModels' | 'assetUnits'>,
): {
  readonly structures: WorldStructureCatalog;
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  readonly paths: readonly string[];
} => {
  const leafBlocks = validateSurfaceBindings(catalog);
  const paths = new Set<string>();
  const sources = {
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
      hasStampAlias(TREES, imp.alias)
    ) {
      const [id, variants] = readStamp(catalog, TREES, ...args);
      trees[id] = variants;
      continue;
    }
    if (hasStampAlias(NATURALS, imp.alias)) {
      const [id, variants] = readStamp(catalog, NATURALS, ...args);
      naturalProps[id] = variants;
      continue;
    }
    assertKitImport(catalog, entryPath, imp, structure);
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
  const roots = worldSourceImports(parsed).flatMap(
    ({ path }) => resolveWorkspaceImport(packages, entryPath, path, false) ?? [],
  );
  const paths = collectImportDependencyPaths(filesByPath, roots, packages, cache);
  paths.add(entryPath);
  const scope = createRecordScope(paths, readSource, failWorld, cache?.recordModules, {
    file: entryPath,
    imports: parsed.presetImports,
  });
  const unit = classifyWorldAssets(parsed, entryPath, readSource, scope);
  const { look, paths: lookPaths } = resolveLook(unit.look, entryPath, readSource);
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
  const catalog = resolveStructureCatalog(scope.records);
  const { surfaces } = catalog;
  const resolved = resolveWorldStructures(
    catalog,
    unit,
    entryPath,
    readSource,
    new Map(),
    cache?.structureUnits,
    packages,
    cache,
  );
  const { ambient } = resolveWorldAmbient(entryPath, readSource, scope);
  const { water } = resolveWorldWaterModule(entryPath, readSource, scope);
  const { ambience } = resolveWorldAmbience(entryPath, readSource, scope, unit.ambienceRules);
  for (const path of lookPaths) paths.add(path);
  const inputs = { surfaces, ...viewContext, ambient, water, ambience };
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
  const modelImports = resolveWorldModelImports(unit, entryPath, readSource, (source, path) =>
    inspectCachedSource(source, path, cache),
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
    const world = compileWorld(unit, { ...inputs, ...models });
    assertWorldResidentModels(unit, world, entryPath, modelImports);
    return world;
  };
  return {
    unit,
    build,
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
  readonly propModelSources: ReadonlyMap<WorldPropAsset, string>;
};

export type PendingWorld = EntryProductBase & {
  readonly bindings?: WorldModels;
  readonly kind: 'world';
  readonly plan: DirectoryWorldPlan;
};
