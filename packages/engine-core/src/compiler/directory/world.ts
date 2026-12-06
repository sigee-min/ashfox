import type { DirectoryFile } from '../../project/directory/contract';
import { inspectNativeSource } from '../../project/directory/source';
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
import { compileWorld, type WorldProduct, type WorldStructureCatalog } from '../world';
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
    vols.push({ id: op.name, min: [-hw, fy, -hd], max: [hw, Math.min(0, fy + fh), hd] });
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

interface DirectoryWorldPrepared {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly paths: ReadonlySet<string>;
}

/**
 * Resolves a world's structure imports to their compiled ids and declared sizes, the one
 * authority for settlement footprints. `readSource` returns a workspace file or `undefined`.
 */
export const resolveWorldStructures = (
  unit: WorldSourceUnit,
  entryPath: string,
  readSource: (path: string) => string | undefined,
): { readonly structures: WorldStructureCatalog; readonly paths: readonly string[] } => {
  const structures = new Map<
    string,
    WorldStructureCatalog extends ReadonlyMap<string, infer V> ? V : never
  >();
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
    const sub = extractStructureSubterraneanMeta(structure, path);
    structures.set(imp.alias, { id: structure.id, size: structure.size, ...sub });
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

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  settings?: AshfoxSettingsOverride,
): DirectoryWorldPrepared => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const resolved = resolveWorldStructures(unit, entryPath, (path) => filesByPath.get(path)?.source);
  const paths: ReadonlySet<string> = new Set([
    entryPath,
    ...collectStructureDependencyPaths(filesByPath, resolved.paths),
  ]);
  const world = compileWorld(unit, {
    structures: resolved.structures,
    file: entryPath,
    ...(settings ? { settings } : {}),
  });
  return { unit, world, paths };
};
