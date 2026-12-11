import { createCameraResolver } from '../camera/resolve';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { inspectNativeSource } from '../../project/directory/source';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { parseStructureSource } from '../../project/structure';
import {
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarInt,
} from '../../project/structure/expr';
import type { CardinalFacing, StructureSourceUnit } from '../../project/structure/contract';
import { parseWorldSource, type WorldSourceUnit } from '../../project/world';
import { resolveWorldAmbience } from '../world/ambienceDesign';
import { resolveWorldAmbient } from '../world/ambientDesign';
import { resolveLook } from '../look/resolve';
import { resolveWorldWaterModule } from '../world/waterLook';
import { isWorldStampKitAlias } from '../../project/world/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import type { AshfoxSettingsOverride } from '../../settings';
import type { EvaluatedStructureResult, StructureGrid } from '../structure/contract';
import { evaluateStructureDesignGrids } from '../structure/designVariants';
import { evaluateStructure } from '../structure/eval';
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
  NATURAL_PROP_FAMILIES,
  NATURAL_PROP_META,
  type NaturalPropFamily,
  type WorldNaturalCatalog,
} from '../world/naturalCatalog';
import type { WorldTreeVariant } from '../world/treeVariant';
import { TREE_SPECIES_IDS, TREE_SPECIES_META, type TreeSpeciesId } from '../world/treeCatalog';
import { compileWorldPropVariant, compileWorldTreeVariant } from '../world/treeVariant';
import { resolveStructureImportPath } from './structureCustom';
import type { ModelCompileProduct } from './models';
import type { EntryProductBase, NonWorldDirectoryProduct } from './registry';
import { resolveWorldFloraSprites } from './worldFlora';
import { assertWorldResidentModels, resolveWorldModelImports } from './worldResidents';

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

const collectStructureUnits = (
  entryPath: string,
  rootUnit: StructureSourceUnit,
  readSource: (path: string) => string | undefined,
): ReadonlyMap<string, StructureSourceUnit> | null => {
  const units = new Map<string, StructureSourceUnit>([[entryPath, rootUnit]]);
  const queue: {
    readonly owner: string;
    readonly unit: StructureSourceUnit;
  }[] = [{ owner: entryPath, unit: rootUnit }];
  while (queue.length > 0) {
    const { owner, unit } = queue.pop()!;
    for (const imp of unit.imports) {
      const depPath = resolveStructureImportPath(owner, imp.path);
      if (units.has(depPath)) continue;
      const depSource = readSource(depPath);
      if (depSource === undefined) return null;
      if (lexProgramSource(depSource).tokens[2]?.value === 'model') continue;
      const parsed = parseStructureSource(depSource, depPath);
      units.set(depPath, parsed);
      queue.push({ owner: depPath, unit: parsed });
    }
  }
  return units;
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

const withEvaluatedGrid = (declared: WorldStructureRef, grid: StructureGrid): WorldStructureRef => {
  const doorThresholds = extractDoorThresholds(grid);
  return {
    ...declared,
    grid,
    blockDescriptors: grid.states.map(describeBlockState),
    ...(doorThresholds.length > 0 ? { doorThresholds } : {}),
    customPlacements: grid.customPlacements,
    interiorProps: extractInteriorProps(grid),
  };
};

const buildWorldStructureRef = (
  path: string,
  structure: StructureSourceUnit,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): WorldStructureRef => {
  const declared = {
    id: structure.id,
    size: structure.size!,
    ...(structure.role ? { role: structure.role } : {}),
    ...extractStructureSubterraneanMeta(structure, path),
  };
  const units = collectStructureUnits(path, structure, readSource);
  if (!units) return declared;
  const { grid } = evaluateStructure(path, units, resolveStructureImportPath, evaluatedGridCache);
  return withEvaluatedGrid(declared, grid);
};

/**
 * Own `export design` variants of a non-tree structure import, catalogued as
 * `<alias>.<design>` with compiled id `<id>.<design>` so a stacked `tower` module can name one.
 */
const buildWorldDesignRefs = (
  path: string,
  structure: StructureSourceUnit,
  readSource: (path: string) => string | undefined,
  base: WorldStructureRef,
): readonly (readonly [string, WorldStructureRef])[] => {
  if (Object.keys(structure.designs ?? {}).length === 0) return [];
  const units = collectStructureUnits(path, structure, readSource);
  if (!units) return [];
  const grids = evaluateStructureDesignGrids(path, units, resolveStructureImportPath);
  return [...grids].map(([design, grid]) => [
    design,
    withEvaluatedGrid({ ...base, id: `${base.id}.${design}` }, grid),
  ]);
};

interface DirectoryWorldPrepared {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly paths: ReadonlySet<string>;
}

type WorldStructureImport = WorldSourceUnit['entryImports'][number];

const TREE_SPECIES_ALIASES: ReadonlySet<string> = new Set(TREE_SPECIES_IDS);

/**
 * Compiles one imported `role = tree` species into its world stamping variants. The import
 * alias and structure id must name the same `TreeSpeciesMeta` species and its own designs must
 * match the registry's `variants` exactly, so stamping never meets an unregistered species or
 * design.
 */
const resolveTreeImport = (
  entryPath: string,
  imp: WorldStructureImport,
  path: string,
  structure: StructureSourceUnit,
  readSource: (path: string) => string | undefined,
): readonly [TreeSpeciesId, readonly WorldTreeVariant[]] => {
  const speciesId = TREE_SPECIES_IDS.find((id) => id === imp.alias);
  if (!speciesId || structure.role !== 'tree' || structure.id !== speciesId) {
    return failWorldImport(
      entryPath,
      imp.span,
      'role = tree structure whose id and import alias name the same catalog species',
      `${imp.alias} -> ${structure.id} (role ${structure.role ?? 'none'})`,
    );
  }
  const units = collectStructureUnits(path, structure, readSource);
  if (!units) return failWorldImport(entryPath, imp.span, 'tree structure imports', imp.path);
  const grids = evaluateStructureDesignGrids(path, units, resolveStructureImportPath);
  const expected = TREE_SPECIES_META[speciesId].variants;
  if ([...grids.keys()].join(',') !== expected.join(',')) {
    return failWorldImport(
      entryPath,
      imp.span,
      `${speciesId} designs ${expected.join(', ')}`,
      [...grids.keys()].join(', '),
    );
  }
  return [speciesId, [...grids].map(([design, grid]) => compileWorldTreeVariant(design, grid))];
};

/**
 * Compiles one imported `role = prop` natural family (boulders, fallen logs, shrubs/hedges)
 * into its stamping variants; alias, structure id and design names must match the
 * `NaturalPropMeta` registry exactly, like tree species imports.
 */
const resolveNaturalImport = (
  entryPath: string,
  imp: WorldStructureImport,
  path: string,
  structure: StructureSourceUnit,
  readSource: (path: string) => string | undefined,
): readonly [NaturalPropFamily, readonly WorldTreeVariant[]] => {
  const family = NATURAL_PROP_FAMILIES.find((id) => id === imp.alias);
  if (!family || structure.role !== 'prop' || structure.id !== family) {
    return failWorldImport(
      entryPath,
      imp.span,
      'role = prop structure whose id and import alias name the same natural family',
      `${imp.alias} -> ${structure.id} (role ${structure.role ?? 'none'})`,
    );
  }
  const units = collectStructureUnits(path, structure, readSource);
  if (!units) return failWorldImport(entryPath, imp.span, 'natural prop imports', imp.path);
  const grids = evaluateStructureDesignGrids(path, units, resolveStructureImportPath);
  const expected = NATURAL_PROP_META[family].variants;
  if ([...grids.keys()].join(',') !== expected.join(',')) {
    return failWorldImport(
      entryPath,
      imp.span,
      `${family} designs ${expected.join(', ')}`,
      [...grids.keys()].join(', '),
    );
  }
  return [family, [...grids].map(([design, grid]) => compileWorldPropVariant(design, grid))];
};

const NATURAL_ALIASES: ReadonlySet<string> = new Set(NATURAL_PROP_FAMILIES);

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

/**
 * Resolves a world's structure imports to their compiled ids, declared sizes, and evaluated
 * `StructureGrid`s, the one authority for settlement footprints and block integration.
 * `role = tree` species and `role = prop` natural family imports compile into the world's
 * tree and natural stamping catalogs instead.
 */
export const resolveWorldStructures = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): {
  readonly structures: WorldStructureCatalog;
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  readonly paths: readonly string[];
} => {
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
    const structure = parseStructureSource(source, path);
    if (structure.kind !== 'structure' || structure.size === null) {
      return failWorldImport(entryPath, imp.span, 'structure with a declared size', imp.path);
    }
    paths.push(path);
    if (structure.role === 'tree' || TREE_SPECIES_ALIASES.has(imp.alias)) {
      const [speciesId, variants] = resolveTreeImport(entryPath, imp, path, structure, readSource);
      trees[speciesId] = variants;
      continue;
    }
    if (NATURAL_ALIASES.has(imp.alias)) {
      const [family, variants] = resolveNaturalImport(entryPath, imp, path, structure, readSource);
      naturalProps[family] = variants;
      continue;
    }
    assertKitImport(entryPath, imp, structure);
    const base = buildWorldStructureRef(path, structure, readSource, evaluatedGridCache);
    structures.set(imp.alias, base);
    for (const [design, ref] of buildWorldDesignRefs(path, structure, readSource, base)) {
      structures.set(`${imp.alias}.${design}`, ref);
    }
  }
  return { structures, trees, naturalProps, paths };
};

/** Files the world's imports reach; package imports resolve inside imported model closures. */
const collectImportDependencyPaths = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  roots: readonly string[],
  packages: DirectoryWorkspace['packages'],
): Set<string> => {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const file = seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      const target = resolveWorkspaceImport(packages, cur, spec, true);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
};

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  packages: DirectoryWorkspace['packages'],
  settings?: AshfoxSettingsOverride,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  models?: ReadonlyMap<string, CompiledModel>,
): DirectoryWorldPrepared => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const readSource = (path: string): string | undefined => filesByPath.get(path)?.source;
  const resolved = resolveWorldStructures(
    unit,
    entryPath,
    readSource,
    evaluatedGridCache ?? new Map<string, EvaluatedStructureResult>(),
  );
  const residentModels = resolveWorldModelImports(unit, entryPath, readSource);
  const flora = resolveWorldFloraSprites(filesByPath);
  const { look, modulePath } = resolveLook(unit.look, entryPath, readSource);
  const cameraPath = virtualLibraryLogicalPath(CAMERA_STD_MODULE);
  const cameraResolver = createCameraResolver(readSource(cameraPath));
  const { ambient, modulePath: ambientModulePath } = resolveWorldAmbient(entryPath, readSource);
  const { water, modulePath: waterModulePath } = resolveWorldWaterModule(entryPath, readSource);
  const { ambience, modulePath: ambienceModulePath } = resolveWorldAmbience(entryPath, readSource);
  const paths: ReadonlySet<string> = new Set([
    entryPath,
    modulePath,
    ambientModulePath,
    cameraPath,
    waterModulePath,
    ...collectImportDependencyPaths(
      filesByPath,
      [ambienceModulePath, ...resolved.paths, ...residentModels.paths],
      packages,
    ),
    ...flora.paths,
  ]);
  const world = compileWorld(unit, {
    look,
    cameraResolver,
    ambient,
    water,
    ambience,
    structures: resolved.structures,
    trees: resolved.trees,
    naturalProps: resolved.naturalProps,
    ...(models && models.size > 0 ? { models } : {}),
    ...(flora.floraSprites.size > 0 ? { floraSprites: flora.floraSprites } : {}),
    file: entryPath,
    ...(settings ? { settings } : {}),
  });
  assertWorldResidentModels(unit, world, entryPath, residentModels);
  return { unit, world, paths };
};

export type WorldDirectoryProduct = EntryProductBase & {
  readonly kind: 'world';
  readonly world: WorldProduct;
};

/** Attaches directory-compiled `.ashfox` models to compiled world products without reparsing. */
export const attachDirectoryWorldModels = (
  products: (NonWorldDirectoryProduct | WorldDirectoryProduct)[],
  propModels: readonly ModelCompileProduct[],
): void => {
  const modelPairs: [string, CompiledModel][] = propModels.map((p) => [p.entry.entryName, p.model]);
  for (const product of products) {
    if (product.kind === 'model') {
      modelPairs.push([product.entry.entryName, product.model]);
    }
  }
  if (modelPairs.length === 0) return;
  modelPairs.sort(([a], [b]) => compareText(a, b));
  const models: ReadonlyMap<string, CompiledModel> = new Map(modelPairs);
  for (let i = 0; i < products.length; i += 1) {
    const product = products[i]!;
    if (product.kind === 'world') {
      products[i] = { ...product, world: { ...product.world, models } };
    }
  }
};
