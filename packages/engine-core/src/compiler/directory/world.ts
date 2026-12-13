import { WORLD_BIOME_IDS } from '../../project/world/contract';
import { leafBindings, type WorldSurface } from '../surface/surfaceLookup';
import { resolveWorldPreviews, type WorldPreviewRequest } from '../camera/observation';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { resolveSurfaces } from '../surface/surfaces';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { createRecordScope } from '../../project/stdlib/records';
import { createCameraLookup } from './resources';
import { resolveWorldCameraViews } from '../camera/views';
import type { CompiledModel } from '../../model/compiled';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { readUnit, type DirectoryWorkspaceCache } from './cache';
import { collectImportDependencyPaths, inspectCachedSource } from './layout';
import { parseStructureSource } from '../../project/structure';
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
import { describeBlockState, isKnownBlockState } from '../structure/tiles/blocks';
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
  collectStructureUnits,
  type StructureSources,
  type StructureUnits,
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
  path: string,
  { unit, grid }: EvaluatedStructureResult,
  design?: string,
): WorldStructureRef => {
  const doorThresholds = extractDoorThresholds(grid);
  return {
    id: design === undefined ? unit.id : `${unit.id}.${design}`,
    size: unit.size!,
    ...(unit.role ? { role: unit.role } : {}),
    ...extractStructureSubterraneanMeta(unit, path),
    grid,
    blockDescriptors: grid.states.map(describeBlockState),
    ...(doorThresholds.length > 0 ? { doorThresholds } : {}),
    customPlacements: grid.customPlacements,
    interiorProps: extractInteriorProps(grid),
  };
};

const addWorldStructureRefs = (
  structures: Map<string, WorldStructureRef>,
  alias: string,
  path: string,
  units: StructureUnits,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): void => {
  const base = evaluateStructure(path, units, resolveStructureImportPath, evaluatedGridCache);
  structures.set(alias, worldStructureRef(path, base));
  for (const [design, variant] of evaluateStructureDesigns(
    path,
    units,
    resolveStructureImportPath,
  )) {
    structures.set(`${alias}.${design}`, worldStructureRef(path, variant, design));
  }
};

export interface DirectoryWorldPlan {
  readonly previews?: AssetDeclarations;
  readonly unit: WorldSourceUnit;
  readonly build: (models?: ReadonlyMap<string, CompiledModel>) => WorldProduct;
  readonly cameraViews: WorldProduct['cameraViews'];
  readonly paths: ReadonlySet<string>;
  readonly propModelSources: ReadonlyMap<WorldPropAsset, string>;
}

type WorldStructureImport = WorldSourceUnit['entryImports'][number];

interface StampCatalog<Id extends string> {
  readonly role: 'tree' | 'prop';
  readonly name: string;
  readonly entries: Readonly<Record<Id, { readonly variants: readonly string[] }>>;
  readonly compile: (
    design: string,
    grid: StructureGrid,
    leafBlocks: ReadonlyMap<string, string>,
  ) => WorldTreeVariant;
}

const TREES: StampCatalog<TreeSpeciesId> = {
  role: 'tree',
  name: 'catalog species',
  entries: TREE_SPECIES_META,
  compile: compileWorldTreeVariant,
};

const NATURALS: StampCatalog<NaturalPropFamily> = {
  role: 'prop',
  name: 'natural family',
  entries: NATURAL_PROP_META,
  compile: compileWorldPropVariant,
};

const hasStampAlias = <Id extends string>(catalog: StampCatalog<Id>, alias: string): alias is Id =>
  Object.hasOwn(catalog.entries, alias);

/** Validate the imported identity and ordered designs before compiling any stamping variants. */
const readStamp = <Id extends string>(
  catalog: StampCatalog<Id>,
  entryPath: string,
  imp: WorldStructureImport,
  path: string,
  structure: StructureSourceUnit,
  sources: StructureSources,
  leafBlocks: ReadonlyMap<string, string>,
): readonly [Id, readonly WorldTreeVariant[]] => {
  const id = imp.alias;
  if (!hasStampAlias(catalog, id) || structure.role !== catalog.role || structure.id !== id) {
    return failWorldImport(
      entryPath,
      imp.span,
      `role = ${catalog.role} structure whose id and import alias name the same ${catalog.name}`,
      `${imp.alias} -> ${structure.id} (role ${structure.role ?? 'none'})`,
    );
  }
  const units = collectStructureUnits(path, structure, sources);
  const variants = evaluateStructureDesigns(path, units, resolveStructureImportPath);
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

/** A fort or bridge kit alias must import the `role = prop` kit structure of that same id. */
const assertKitImport = (
  entryPath: string,
  imp: WorldStructureImport,
  structure: StructureSourceUnit,
): void => {
  if (!isWorldStampKitAlias(imp.alias)) return;
  if (structure.role === 'prop' && structure.id === imp.alias) return;
  failWorldImport(
    entryPath,
    imp.span,
    'role = prop kit structure whose id matches its import alias',
    `${imp.alias} -> ${structure.id} (role ${structure.role ?? 'none'})`,
  );
};

const validateSurfaceBindings = (surfaces: readonly WorldSurface[]) => {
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
    if (!isKnownBlockState(block))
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
  surfaces: readonly WorldSurface[],
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  units?: Map<string, StructureSourceUnit>,
): {
  readonly structures: WorldStructureCatalog;
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  readonly paths: readonly string[];
} => {
  const leafBlocks = validateSurfaceBindings(surfaces);
  const sources = { readSource, units };
  const structures = new Map<string, WorldStructureRef>();
  const trees: Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>> = {};
  const naturalProps: Partial<Record<NaturalPropFamily, readonly WorldTreeVariant[]>> = {};
  const paths: string[] = [];
  for (const imp of unit.entryImports.filter((entry) => entry.kind === 'structure')) {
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
    paths.push(path);
    if (structure.role === 'tree' || hasStampAlias(TREES, imp.alias)) {
      const [id, variants] = readStamp(TREES, entryPath, imp, path, structure, sources, leafBlocks);
      trees[id] = variants;
      continue;
    }
    if (hasStampAlias(NATURALS, imp.alias)) {
      const [id, variants] = readStamp(
        NATURALS,
        entryPath,
        imp,
        path,
        structure,
        sources,
        leafBlocks,
      );
      naturalProps[id] = variants;
      continue;
    }
    assertKitImport(entryPath, imp, structure);
    const closure = collectStructureUnits(path, structure, sources);
    addWorldStructureRefs(structures, imp.alias, path, closure, evaluatedGridCache);
  }
  return { structures, trees, naturalProps, paths };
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
  const scope = createRecordScope(paths, readSource, failWorld, cache?.recordModules);
  const unit = classifyWorldAssets(parsed, entryPath, readSource, scope);
  const { look, paths: lookPaths } = resolveLook(unit.look, entryPath, readSource);
  const viewContext = {
    look,
    file: entryPath,
    cameraResolver: cameraFor(filesByPath),
    resolvePreset: createPresetLookResolver(entryPath, readSource),
  };
  const previews =
    request &&
    resolveWorldPreviews(
      validateAssetDeclarations('world', unit.outputs, unit.previews, entryPath),
      request,
      { unit, ...viewContext },
    );
  const surfaces = resolveSurfaces(scope.records);
  const resolved = resolveWorldStructures(
    surfaces,
    unit,
    entryPath,
    readSource,
    new Map(),
    cache?.structureUnits,
  );
  return {
    unit,
    readSource,
    lookPaths,
    viewContext,
    previews,
    resolved,
    scope,
    surfaces,
    paths,
  };
};

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const planDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  settings?: AshfoxSettingsOverride,
  cache?: DirectoryWorkspaceCache,
  cameraFor = createCameraLookup(),
  request?: WorldPreviewRequest,
): DirectoryWorldPlan => {
  const { unit, readSource, lookPaths, viewContext, previews, resolved, scope, surfaces, paths } =
    readWorldEntry(filesByPath, entryPath, packages, cache, cameraFor, request);
  const modelImports = resolveWorldModelImports(unit, entryPath, readSource, (source, path) =>
    inspectCachedSource(source, path, cache),
  );
  const flora = resolveWorldFloraSprites(filesByPath, cache?.spriteUnits);
  const { ambient } = resolveWorldAmbient(entryPath, readSource);
  const { water } = resolveWorldWaterModule(entryPath, readSource);
  for (const path of [...lookPaths, ...flora.paths]) paths.add(path);
  const { ambience } = resolveWorldAmbience(entryPath, readSource, scope);
  const inputs = {
    surfaces,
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
  const build: DirectoryWorldPlan['build'] = (models) => {
    const world = compileWorld(unit, { ...inputs, ...(models?.size ? { models } : {}) });
    assertWorldResidentModels(unit, world, entryPath, modelImports);
    return world;
  };
  return {
    unit,
    build,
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

export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  settings?: AshfoxSettingsOverride,
  cache?: DirectoryWorkspaceCache,
  models?: ReadonlyMap<string, CompiledModel>,
  cameraFor = createCameraLookup(),
) => {
  const plan = planDirectoryWorld(filesByPath, entryPath, packages, settings, cache, cameraFor);
  return {
    unit: plan.unit,
    paths: plan.paths,
    propModelSources: plan.propModelSources,
    world: plan.build(models),
  };
};

export type PendingWorld = EntryProductBase & {
  readonly kind: 'world';
  readonly plan: DirectoryWorldPlan;
  readonly models: ReadonlyMap<string, CompiledModel>;
};
