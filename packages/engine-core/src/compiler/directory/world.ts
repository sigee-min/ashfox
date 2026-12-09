import type { DirectoryFile } from '../../project/directory/contract';
import type { SpriteSourceUnit } from '../../project/sprite/source';
import { inspectNativeSource } from '../../project/directory/source';
import { lexProgramSource } from '../../project/program/syntax/lex';
import {
  isVirtualLibrarySpecifier,
  resolveImportPath,
  virtualLibraryLogicalPath,
} from '../../project/stdlib/resolve';
import { parseStructureSource } from '../../project/structure';
import {
  evaluateExprVec2,
  evaluateExprVec3,
  evaluateScalarInt,
} from '../../project/structure/expr';
import type { CardinalFacing, StructureSourceUnit } from '../../project/structure/contract';
import { parseWorldSource, type WorldSourceUnit } from '../../project/world';
import { failWorldImport } from '../../project/world/parseSpec';
import type { AshfoxSettingsOverride } from '../../settings';
import type { EvaluatedStructureResult, StructureGrid } from '../structure/contract';
import { evaluateStructure } from '../structure/eval';
import { describeBlockState } from '../structure/tiles/blocks';
import type { SpriteProduct } from '../sprite/contract';
import {
  FLORA_CELL_IDS,
  compileWorld,
  type FloraCellId,
  type WorldProduct,
  type WorldStructureCatalog,
  type WorldStructureDoorThreshold,
  type WorldStructureInteriorProp,
  type WorldStructureRef,
} from '../world';
import { compileDirectorySprite } from './sprite';
import { resolveStructureImportPath } from './structureCustom';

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
  const blockDescriptors = grid.states.map(describeBlockState);
  const doorThresholds = extractDoorThresholds(grid);
  const interiorProps = extractInteriorProps(grid);
  return {
    ...declared,
    grid,
    blockDescriptors,
    ...(doorThresholds.length > 0 ? { doorThresholds } : {}),
    customPlacements: grid.customPlacements,
    interiorProps,
  };
};

interface DirectoryWorldPrepared {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly paths: ReadonlySet<string>;
}

/**
 * Resolves a world's structure imports to their compiled ids, declared sizes, and evaluated
 * `StructureGrid`s, the one authority for settlement footprints and block integration.
 */
export const resolveWorldStructures = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): {
  readonly structures: WorldStructureCatalog;
  readonly paths: readonly string[];
} => {
  const structures = new Map<string, WorldStructureRef>();
  const paths: string[] = [];
  for (const imp of unit.structureImports) {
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
    structures.set(
      imp.alias,
      buildWorldStructureRef(path, structure, readSource, evaluatedGridCache),
    );
    paths.push(path);
  }
  return { structures, paths };
};

const resolveDependencyImportPath = (cur: string, spec: string): string | null => {
  if (isVirtualLibrarySpecifier(spec)) return virtualLibraryLogicalPath(spec);
  if (spec.startsWith('./') || spec.startsWith('../')) return resolveImportPath(cur, spec);
  return null;
};

const collectStructureDependencyPaths = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  roots: readonly string[],
): Set<string> => {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const file = seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const spec of inspectNativeSource(file.source, cur).imports) {
      const target = resolveDependencyImportPath(cur, spec);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
};

const resolveWorldFloraSprites = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const parsed = new Map<string, SpriteSourceUnit>();
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  const paths: string[] = [];
  for (const id of FLORA_CELL_IDS) {
    const spritePath = `assets/sprites/flora/${id}.ashfox`;
    if (!filesByPath.has(spritePath)) continue;
    const compiled = compileDirectorySprite(filesByPath, spritePath, parsed);
    if (!compiled.result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${spritePath}: ${compiled.result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    floraSprites.set(id, compiled.result.products[0]!);
    paths.push(...compiled.paths);
  }
  return { floraSprites, paths };
};

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  settings?: AshfoxSettingsOverride,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): DirectoryWorldPrepared => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const resolved = resolveWorldStructures(
    unit,
    entryPath,
    (path) => filesByPath.get(path)?.source,
    evaluatedGridCache ?? new Map<string, EvaluatedStructureResult>(),
  );
  const flora = resolveWorldFloraSprites(filesByPath);
  const paths: ReadonlySet<string> = new Set([
    entryPath,
    ...collectStructureDependencyPaths(filesByPath, resolved.paths),
    ...flora.paths,
  ]);
  const world = compileWorld(unit, {
    structures: resolved.structures,
    ...(flora.floraSprites.size > 0 ? { floraSprites: flora.floraSprites } : {}),
    file: entryPath,
    ...(settings ? { settings } : {}),
  });
  return { unit, world, paths };
};
