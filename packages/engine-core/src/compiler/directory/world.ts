import { evaluateWorldAudit, type WorldAuditReport } from '../../audit/world';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../export/targets/gltf/world/worldGltf';
import type { DirectoryFile } from '../../project/directory/contract';
import { inspectNativeSource } from '../../project/directory/source';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { parseWorldSource, WorldInputError, type WorldSourceUnit } from '../../project/world';
import { compileWorld, type WorldProduct } from '../world';

export interface DirectoryWorldCompiled {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly bundle: WorldGltfBundle;
  readonly audit: WorldAuditReport;
  readonly paths: ReadonlySet<string>;
}

export interface DirectoryWorldPrepared {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly paths: ReadonlySet<string>;
}

const collectWorldImportPaths = (
  entryPath: string,
  rootImports: WorldSourceUnit['imports'],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): ReadonlySet<string> => {
  const paths = new Set<string>([entryPath]);
  const queue = rootImports.map((imp) => ({ owner: entryPath, spec: imp.path }));
  while (queue.length > 0) {
    const { owner, spec } = queue.pop()!;
    const depPath = resolveImportPath(owner, spec);
    if (depPath && paths.has(depPath)) continue;
    const depFile = depPath ? filesByPath.get(depPath) : undefined;
    if (!depPath || !depFile) {
      throw new WorldInputError({
        code: 'world.import',
        file: owner,
        pointer: spec,
        expected: 'existing imported module file',
        actual: 'missing',
      });
    }
    paths.add(depPath);
    const meta = inspectNativeSource(depFile.source, depPath);
    for (const nextSpec of meta.imports) queue.push({ owner: depPath, spec: nextSpec });
  }
  return paths;
};

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
): DirectoryWorldPrepared => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const paths = collectWorldImportPaths(entryPath, unit.imports, filesByPath);
  const world = compileWorld(unit);
  return { unit, world, paths };
};

/** Compiles a directory-workspace `world` entry into its voxel terrain product, GLB bundle, and audit. */
export const compileDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
): DirectoryWorldCompiled => {
  const { unit, world, paths } = prepareDirectoryWorld(filesByPath, entryPath);
  const bundle = buildWorldGltfBundle(world);
  const audit = evaluateWorldAudit(world, bundle);
  return {
    unit,
    world,
    bundle,
    audit,
    paths,
  };
};
